-- Move-out settlement: two corrections.
--
-- 1. A PAID bill whose late fee was never frozen carries no late fee. Before this,
--    the fee was recomputed up to the day of settlement, so bills paid on time were
--    charged months of late fees. Same rule as computeLateFeeSnapshot
--    (lib/invoice-ledger.ts), which the monthly bill run already follows.
--
-- 2. An unsent (draft) monthly bill that runs past the move-out date is cut to the
--    days stayed, in the same transaction as the settlement. Same rule as
--    prorateOpenDrafts (lib/money/move-out-settlement-input.ts).

CREATE OR REPLACE FUNCTION public.move_out_late_fee_candidates(p_tenant uuid, p_as_of date)
 RETURNS TABLE(invoice_id uuid, period_start date, period_end date, late_fee_start_date date, daily_rate numeric, days_overdue integer, amount numeric, locked boolean, prev_locked numeric, prev_waived numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
    SELECT i.id, i.start_date, i.end_date, i.late_fee_start_date, COALESCE(i.late_fee_per_day, 0),
           CASE WHEN i.locked_late_fee_amount IS NOT NULL THEN NULL
                ELSE GREATEST(0, (p_as_of - i.late_fee_start_date) + 1) END,
           public.money_late_fee_amount(i.late_fee_start_date, i.late_fee_per_day, i.waived_late_fee_amount, i.locked_late_fee_amount, p_as_of),
           i.locked_late_fee_amount IS NOT NULL, i.locked_late_fee_amount, COALESCE(i.waived_late_fee_amount, 0)
    FROM public.invoices i
    WHERE i.tenant_id = p_tenant
      AND i.late_fee_billed_at IS NULL
      AND i.status::text IN ('pending', 'partial', 'overdue', 'verifying', 'paid')
      -- paid with nothing frozen: there is no late fee to carry
      AND NOT (i.status::text = 'paid' AND i.locked_late_fee_amount IS NULL)
      AND NOT EXISTS (SELECT 1 FROM public.late_fee_policies)
      AND public.money_late_fee_amount(i.late_fee_start_date, i.late_fee_per_day, i.waived_late_fee_amount, i.locked_late_fee_amount, p_as_of) > 0
    ORDER BY i.start_date, i.id
$function$;

-- Cuts the draft rent listed in p->'draft_rent', then runs final_settle_move_out.
-- One transaction: if the settlement is refused, the drafts are left as they were.
CREATE OR REPLACE FUNCTION public.final_settle_move_out_prorated(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_tenant uuid := NULLIF(p->>'tenant_id', '')::uuid;
    v_room uuid := NULLIF(p->>'room_id', '')::uuid;
    v_key text := NULLIF(btrim(COALESCE(p->>'idempotency_key', '')), '');
    v_date date := COALESCE(NULLIF(p->>'move_out_date', '')::date, (now() AT TIME ZONE 'Asia/Bangkok')::date);
    v_adj jsonb;
    v_row public.invoices%ROWTYPE;
    v_daily numeric;
    v_owed numeric;
    v_cut numeric;
    v_done jsonb := '[]'::jsonb;
BEGIN
    IF jsonb_array_length(COALESCE(p->'draft_rent', '[]'::jsonb)) = 0 THEN
        RETURN public.final_settle_move_out(p);
    END IF;

    -- same lock order as final_settle_move_out: tenant, room, invoices by id
    PERFORM 1 FROM public.tenants WHERE id = v_tenant FOR UPDATE;
    -- a replay (or an existing settlement) must not cut the rent a second time
    IF EXISTS (SELECT 1 FROM public.move_out_settlements
               WHERE tenant_id = v_tenant AND (idempotency_key = v_key OR voided_at IS NULL)) THEN
        RETURN public.final_settle_move_out(p);
    END IF;
    PERFORM 1 FROM public.rooms WHERE id = v_room FOR UPDATE;
    PERFORM 1 FROM public.invoices WHERE tenant_id = v_tenant ORDER BY id FOR UPDATE;

    SELECT floor(COALESCE(price_month, 0) / 30) INTO v_daily FROM public.rooms WHERE id = v_room;
    IF COALESCE(v_daily, 0) <= 0 THEN
        RAISE EXCEPTION 'STALE_DRAFT: room % has no monthly rent to pro-rate by', v_room;
    END IF;

    FOR v_adj IN SELECT value FROM jsonb_array_elements(p->'draft_rent') LOOP
        SELECT * INTO v_row FROM public.invoices
        WHERE id = (v_adj->>'invoice_id')::uuid AND tenant_id = v_tenant;
        IF NOT FOUND OR v_row.status::text <> 'draft' OR v_row.end_date IS NULL OR v_row.end_date <= v_date THEN
            RAISE EXCEPTION 'STALE_DRAFT: bill % is no longer a draft running past the move-out date', v_adj->>'invoice_id';
        END IF;
        v_owed := GREATEST(0, COALESCE(v_row.total_amount, 0) - GREATEST(0, COALESCE(v_row.carry_forward_amount, 0))
                              - COALESCE(v_row.paid_amount, 0));
        v_cut := round(LEAST(
            COALESCE(v_row.rent_amount, 0)
              - LEAST(COALESCE(v_row.rent_amount, 0), v_daily * GREATEST(0, (v_date - v_row.start_date) + 1)),
            v_owed), 2);
        IF v_cut <= 0
           OR round(COALESCE(v_row.total_amount, 0), 2) <> round((v_adj->>'total_before')::numeric, 2)
           OR round(COALESCE(v_row.rent_amount, 0) - v_cut, 2) <> round((v_adj->>'rent_after')::numeric, 2) THEN
            RAISE EXCEPTION 'STALE_DRAFT: bill % changed since the preview, reload and try again', v_row.id;
        END IF;

        UPDATE public.invoices
        SET rent_amount = v_row.rent_amount - v_cut, total_amount = v_row.total_amount - v_cut
        WHERE id = v_row.id;

        INSERT INTO public.money_events (action, actor_user_id, tenant_id, invoice_id, room_id, before, after, source)
        VALUES ('settlement.draft_rent_prorated', p->>'created_by', v_tenant, v_row.id, v_room,
                jsonb_build_object('rent_amount', v_row.rent_amount, 'total_amount', v_row.total_amount),
                jsonb_build_object('rent_amount', v_row.rent_amount - v_cut, 'total_amount', v_row.total_amount - v_cut,
                                   'move_out_date', v_date),
                'final_settle_move_out_prorated');

        v_done := v_done || jsonb_build_array(jsonb_build_object(
            'invoice_id', v_row.id,
            'rent_before', v_row.rent_amount, 'rent_after', v_row.rent_amount - v_cut,
            'total_before', v_row.total_amount, 'total_after', v_row.total_amount - v_cut,
            'paid_before', COALESCE(v_row.paid_amount, 0)));
    END LOOP;

    RETURN public.final_settle_move_out(jsonb_set(p, '{settlement,draftRent}', v_done));
END;
$function$;

-- Voids a settlement and puts any draft it cut back the way it was.
CREATE OR REPLACE FUNCTION public.void_move_out_settlement_prorated(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_id uuid := NULLIF(p->>'settlement_id', '')::uuid;
    v_tenant uuid;
    v_room uuid;
    v_drafts jsonb;
    v_result jsonb;
    v_d jsonb;
    v_cnt int;
BEGIN
    SELECT tenant_id, room_id, settlement->'draftRent' INTO v_tenant, v_room, v_drafts
    FROM public.move_out_settlements WHERE id = v_id;

    -- runs every guard and reverses the settlement first
    v_result := public.void_move_out_settlement(p);

    FOR v_d IN SELECT value FROM jsonb_array_elements(COALESCE(v_drafts, '[]'::jsonb)) LOOP
        UPDATE public.invoices
        SET rent_amount = (v_d->>'rent_before')::numeric,
            total_amount = (v_d->>'total_before')::numeric,
            status = 'draft'
        WHERE id = (v_d->>'invoice_id')::uuid
          AND rent_amount = (v_d->>'rent_after')::numeric
          AND total_amount = (v_d->>'total_after')::numeric
          AND COALESCE(paid_amount, 0) = (v_d->>'paid_before')::numeric;
        GET DIAGNOSTICS v_cnt = ROW_COUNT;
        IF v_cnt <> 1 THEN
            RAISE EXCEPTION 'TENANT_STATE_CHANGED bill % is no longer as the settlement left it', v_d->>'invoice_id';
        END IF;
        INSERT INTO public.money_events (action, actor_user_id, tenant_id, invoice_id, room_id, after, reason, source)
        VALUES ('settlement.void_draft_rent', p->>'actor', v_tenant, (v_d->>'invoice_id')::uuid, v_room,
                jsonb_build_object('rent_amount', (v_d->>'rent_before')::numeric,
                                   'total_amount', (v_d->>'total_before')::numeric),
                p->>'reason', 'void_move_out_settlement_prorated');
    END LOOP;

    RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.move_out_late_fee_candidates(uuid, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.final_settle_move_out_prorated(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.void_move_out_settlement_prorated(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.move_out_late_fee_candidates(uuid, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.final_settle_move_out_prorated(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.void_move_out_settlement_prorated(jsonb) TO service_role;
