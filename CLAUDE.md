# dorm-manager

Next.js + Supabase dorm/apartment management app. Two audiences: an admin web dashboard
(`app/(admin)/*`) and tenant-facing LINE mini-apps (`app/(public)/*`, `app/api/payment-liff/*`,
`app/api/register/*`, `app/api/line/*`). Admin mutations go through `app/api/admin/*/actions`
routes gated by `requireAdminPermission()` (lib/admin-api-auth.ts) against a role/permission
matrix in `lib/permissions.ts`. Tenant-facing routes authenticate via a LINE access token
verified against `tenants.line_user_id`.

## Design system — admin app

Light, floating surfaces. White cards with a hairline edge, lifted off a soft grey-blue canvas
by a shadow rather than boxed in by a border. Apple-adjacent, not an Apple clone.

**Everything visual comes from `components/ui/`. Do not hand-roll a button, input, card, badge,
table or modal in a page.** That is exactly how this codebase drifted before: ~100 inline
buttons in a dozen padding/weight combos, 281 raw `blue-*` against 40 `primary-*`, three
different maps deciding what colour an invoice status is, and seven radius values.

- **Button** (`ui/Button.tsx`) — the only button. Variants `primary | secondary | ghost |
  subtle | danger | success`, sizes `sm | md | lg | icon`. For a `<Link>` styled as a button,
  or an existing `<button>` you don't want to restructure, use `buttonClasses({...})`.
- **Card / SectionCard** (`ui/Card.tsx`) — the floating surface. `interactive` adds the hover
  lift; `raised` starts a step higher.
- **Input / Select / Textarea / Field** (`ui/Input.tsx`) — all share `controlClasses()`, so a
  text field and a dropdown side by side match. Need a bespoke-sized control (e.g. the dense
  meter grid)? Call `controlClasses({ className })`, don't restate the border/focus styles.
- **Badge** (`ui/Badge.tsx`), **Table** (`ui/Table.tsx`), **Modal** (`ui/Modal.tsx`),
  **PageHeader / Tabs / EmptyState / Notice / Skeleton** (`ui/Page.tsx`).

Tokens (tailwind.config.ts):

- **Colour** — `primary` (Apple systemBlue #007AFF) is the one accent. One ramp per meaning:
  `success`, `warning`, `danger`. Never reach for `blue`/`indigo`/`emerald`/`rose`/`amber`/
  `orange` directly; that is the drift this replaced. `apple-*` is reserved for the dashboard
  KPI tints, where each hue carries a documented meaning. `cyan` survives only as the
  water-utility domain tint in the meters table.
- **Radius** — `rounded-control` (12px: buttons, inputs, chips), `rounded-card` (18px: cards,
  panels), `rounded-panel` (24px: modals).
- **Elevation** — `shadow-float` (resting) → `float-md` (hover, sticky headers) → `float-lg`
  (popovers, the sidebar) → `float-xl` (modals). Pick by role, not by taste. Coloured "glow"
  shadows were deliberately removed: they are a different visual language from the neutral
  float scale.
- **Motion** — `ease-float` on every hover/enter transition.

`AdminShell` owns the page title (derived from `components/admin-nav.ts`), so a page should
**not** render its own `<h1>`. `PageHeader` takes an optional description and an actions row;
omit `title` inside the admin shell or you get two titles.

Invoice status colour resolves through `statusVariant` in `lib/invoice-utils.ts`;
`statusPillClass` and `statusRowClass` derive from it. Add a status in one place, not three.

## Invoice lifecycle

Statuses: `draft` → `pending`/`overdue`/`partial` → `paid`, or `cancelled` at any point before
paid. `verifying` means a payment slip was uploaded and is awaiting admin confirmation —
`syncInvoiceLedger` (lib/invoice-ledger.ts) will not auto-change status out of `verifying`.

Late fees, one rule (`lib/money/late-fee-rule.ts`, December 2026): the invoice's own
`late_fee_per_day` x days from `late_fee_start_date` through the day it was paid in full (both
counted), less `waived_late_fee_amount`. It is never added to the late invoice's own total: it is a
line on a **later** bill. An unpaid invoice billed forward is charged up to the billing day, and
`resyncBilledLateFees` adds the rest once the payment date is known (on the open bill holding the
line, or as an extra line on the next open one). Sources paid before `LATE_FEE_RULE_FROM`
(2026-12-23) are only re-priced when their frozen figure disagrees with the payment date; hand-edited
lines and fees with no line (voided or removed) are never re-billed. Known limit: at move-out a fee
already billed on a still-unpaid bill stays at the billed amount (`move_out_late_fee_candidates`
skips billed sources). Creating a late-fee policy (approval mode, a second rule set) is switched off
by `LATE_FEE_POLICIES_ENABLED` in `lib/money/late-fee-flow.ts`.

Carry-forward: an unpaid invoice can be linked to a newer invoice via `invoice_carry_forwards`
(source → target). `getCarryForwardCandidatesForTarget` computes what's eligible; a source
invoice's own `total_amount`/`paid_amount` is authoritative for whether it's still outstanding,
regardless of whether it's linked to a carry-forward target.

Payments: always go through `applyInvoicePaymentAllocation` (lib/invoice-ledger.ts), never a
raw `paid_amount` update. It resolves the full carry-forward chain for the target invoice,
allocates the payment oldest-first, and supports an idempotency key so a retried request replays
the original result instead of double-charging.

**Changing an invoice's status never moves money — no status, including `paid`.**
`update_status` (both `app/api/admin/invoices/actions/route.ts` and the LIFF equivalent) only
writes `status`. Every status is freely selectable; none of them call
`applyInvoicePaymentAllocation`. Money is recorded in exactly two places: `record_payment`,
where an admin enters a real amount through the Payments tab, and `approve_paid` in
`app/api/admin-liff/invoices/actions/route.ts`, which confirms a tenant-uploaded slip and is
guarded on `status === "verifying"` **and** a non-empty `slip_url`.

Before this, picking "paid" from the status dropdown called
`applyInvoicePaymentAllocation` with the entire outstanding balance — inventing a
`payment_batches` row for money nobody had received, and copying the invoice's existing slip
image onto the fabricated batch so it looked backed by evidence. Repeatedly flipping an invoice
away from paid and back minted a fresh fake batch each time. This produced ฿150,000+ of fake
receipts in production before it was caught (cleaned up 2026-08-20; see
`payment_batches_backup_20260820` and `realloc_backup_212_2_20260821` in Supabase).

Setting status to `paid` still re-freezes `locked_late_fee_amount` when it is null, via
`resolveFullyPaidAtDate` — flipping away from paid clears the freeze, and `syncInvoiceLedger`
skips invoices already marked paid so it cannot recover it afterwards. Freezing a fee is
bookkeeping, not a payment.

Recording a payment is never capped by the open invoice's own balance. `submitPayment`
(lib/hooks/use-invoices-state.ts) uses `total_amount - paid_amount` as a *default* for the
amount field only. A payment is allocated across the whole carry-forward chain oldest-first, so
an invoice reading fully paid on its own row can still legitimately receive money for the
invoices carried into it (212/2's May invoice reads 7,594/7,594 while April, carried into it,
still owed 1,400). `applyInvoicePaymentAllocation` caps at the chain's real outstanding and
rejects the payment when nothing is owed anywhere, so the server stays the authority.

Every payment carries a `source` naming its origin, rendered on each payment card via
`paymentSourceLabel` (lib/invoice-utils.ts). `isNonCashPaymentSource` marks the ones where no
money reached a bank account (`abandon_room`, `credit`) — those render as "หักเครดิต" and
suppress the receiving-account control, since there is no account to assign.

## Money received — batches, allocations, and frozen accounts

A payment is three rows, not one. `applyInvoicePaymentAllocation` writes:

1. **`payment_batches`** — one row per real money-in event (the transfer the tenant actually
   made), holding the amount received, `paid_at`, slip, source, and the receiving account.
2. **`invoice_payment_allocations`** — one row per invoice that batch was split across.
3. A `payment_history` entry on each affected invoice — a *display cache*, not the record.

Reporting reads 1 and 2. `invoices.paid_amount` is a running balance, not an income figure:
it says how much an invoice has received in total, never *when* the money arrived. A tenant
paying three months of arrears in one transfer moves `paid_amount` on three invoices across
three billing periods while the bank saw one deposit on one day.

The income report has two views over the same allocation data, both filed under the
**invoice's own billing period** (not the calendar month the money happened to arrive in —
invoices here are issued the 25th with a due date early the *following* month, so grouping by
receipt date instead would put most on-time rent one tab away from the period it belongs to).
**Billing** shows one aggregated row per invoice (billed vs. paid). **Cash** shows one row per
individual allocation — the actual amount, `paid_at`, and receiving account for that specific
payment — so a July invoice paid in August still shows under July, with August visible as the
date on the row. Because grouping follows the invoice's period rather than the deposit date, a
given period's cash total is not necessarily what the bank statement shows for that same
calendar month; check the row-level `paid_at` for that. The per-account breakdown is always
cash basis, summed from `invoice_payment_allocations.amount`. A payment counts as *late*
(`ชำระเกินกำหนด`) when its `paid_at` is after that invoice's own `due_date` — never by
comparing calendar months, which routinely flags normal on-time rent under this billing cycle.

**The receiving account is frozen at payment time and never re-resolved.**
`payment_method_snapshot` (a full JSONB copy, on both the batch and every allocation) is the
only valid source when describing a payment that already happened. Do not derive it from
`tenants.custom_payment_method` or from the default `payment_methods` row at read time: both
are mutable, so re-assigning a room's account silently rewrote the attribution of every past
month. `resolvePaymentMethodForTenant` (lib/invoice-ledger.ts) is the *only* place that
resolution happens, called once while recording the payment. Allocations written before this
existed have `payment_method_snapshot = NULL` — report those as unknown; the real account is
unrecoverable and the current tenant column is precisely the wrong answer.

**`invoices.slip_url` belongs to the invoice the slip was submitted against — only.**
`applyInvoicePaymentAllocation` writes it solely for the trigger invoice, and only when a slip
is actually supplied. It used to stamp the trigger's slip onto every invoice in the chain,
which is why settling a chain made older invoices sprout a slip and a `slip_uploaded_at` from
months later — the main reason old invoices looked like they were being rewritten. It also
wrote `slip_url: null` unconditionally, so a later cash payment wiped a slip the tenant had
already uploaded. Per-payment evidence lives on the `payment_history` entry and the allocation
row; `extractAllSlipUrls` is the helper for gathering every slip attached to an invoice.

Idempotency lives on `payment_batches(trigger_invoice_id, idempotency_key)` as a partial
unique index. The older `payment_history` JSON scan is still consulted as a fallback so keys
issued before the table existed keep replaying instead of double-charging.

## Invoice totals — one engine

**`lib/invoice-total.ts` is the only place an invoice total is calculated.** Never add up
charges inline. `computeInvoiceTotal(charges)` takes an `InvoiceCharges` object in which every
component is a **required field** — rent, water, electricity, commonFee, nativeLateFee,
lateFeeItems, fees, carryForward, discount. That is deliberate: omitting a term used to be
invisible and merely produce a wrong number; it is now a compile error.

This replaced ten hand-written copies of the same sum that had drifted apart, each forgetting
something different: `updateUtilityUnits` omitted carry-forward (so editing a meter reading
erased a tenant's carried debt), `toggleProrateInModal` omitted carry-forward *and* carried
late-fee lines, `applyRoundDownTotal` omitted the invoice's own late fee, `saveInvoice`'s
`paid_amount` cap double-counted late-fee lines (letting `paid_amount` exceed the real total),
and `syncMonthInvoicesWithSettings` added `late_fee_amount` to `additional_fees_total` — which
double-charged the late fee on **every invoice-list load**, silently re-inflating invoices
moments after they were saved (212/2 April: saved 4,490, reappeared as 5,890).

**The two money columns overlap, and only the engine knows it.** `late_fee_amount` is the
invoice's own penalty *plus* carried late-fee lines; `additional_fees_total` is other fees
*plus those same lines*. Adding both columns charges the late fee twice.
`chargesFromInvoiceRow(row)` is the single place that overlap is unpacked — it subtracts the
shared figure to recover `nativeLateFee` and `fees` separately, after which nothing overlaps.
Read a stored invoice through it; never add the raw columns yourself.
`toInvoiceMoneyColumns(charges)` derives all five stored columns back from one set of charges,
so they cannot disagree with the total or with each other.

## Rent proration — one canonical rule

**Daily rate = `dailyRentRate(monthlyRent)` = `Math.floor(monthlyRent / 30)`** — a fixed 30-day
cycle, rounded DOWN to a whole baht, defined once in `lib/invoice-utils.ts`. Every proration
calculation (move-in, room transfer, move-out) must use this helper for the daily rate. This
used to be reimplemented three-to-five times across the codebase with inconsistent rounding
(some divided unrounded, one used `Math.round` on the final product) — those all produced
different bills for what should've been the same math. If you're adding a new proration path,
import `dailyRentRate` rather than writing `rate / 30` again.

## Move-out flow

Two decoupled steps, not one:

1. **Vacate** (`move_out` action in `app/api/admin/tenants/actions/route.ts`, exposed as
   "ปลดล็อกห้องทันที" in the move-out UI): marks the tenant inactive and frees the room
   immediately. No settlement math, no invoice. `room_id` is deliberately left set on the
   tenant row — that's how the "pending settlement" list on the move-outs page finds tenants
   who were vacated but not yet settled (`status='inactive' AND room_id IS NOT NULL`).
2. **Settle** (`final_move_out` action): computes prorated rent, utilities, deposit
   forfeiture, and creates the final invoice, then clears `room_id`. Can run any time after
   step 1, independently of room occupancy — it takes `roomId` explicitly in the request body
   rather than reading it off the tenant row, precisely because step 1 may have already
   started clearing tenant state.

**The unsent monthly bill at settlement** (migration `20261223071130`). A `draft` bill is counted as
debt, so it also ends the billed period: the final invoice starts after it (never
`.neq("status", "draft")` when looking for the last billed end date, which charged that month twice).
If the draft runs past the move-out date its rent is cut to `dailyRentRate` x days stayed
(`prorateOpenDrafts`; the database applies the same rule in `final_settle_move_out_prorated` and
refuses a disagreeing request). Undo through `void_move_out_settlement_prorated`, which puts the
draft back. A PAID bill with no frozen `locked_late_fee_amount` carries no late fee at move-out.

The self-service room "takeover" flow (a stranger claiming an occupied room via LINE
registration) is only permitted when the current active tenant already has a `move_out_date`
set — enforced server-side in `app/api/register/route.ts` and `app/api/register/takeover/route.ts`.
Without that check anyone could claim any occupied room by guessing its room number.

## Meter readings — single source of truth, two writers only

`meter_readings` (room_id + reading_month → previous/current electricity & water) is written
ONLY by `app/api/admin/meters/actions/route.ts` (Meters page save button) and
`app/api/admin-liff/meters/actions/route.ts` (LINE meter-staff LIFF). Every other file that
touches this table — move-out settlement, reports, receipts, dashboard stats — must only
`select` from it, never insert/update/upsert. This can't be enforced with Postgres RLS here:
every server route uses the service-role key, which bypasses RLS uniformly, so the DB can't
tell "the Meters page" apart from any other route. The only real enforcement is code review —
if you're adding a write to `meter_readings` anywhere other than those two files, stop and
reconsider.

Anything that needs a tenant's/room's last known reading (e.g. move-out settlement computing
usage as current − previous) must read the latest `meter_readings` row for that room, not
reconstruct it from invoice history or a tenant's original move-in reading. A past bug in
`MoveOutProcessingModal.tsx` did exactly that: the on-screen "previous reading" was correctly
sourced from `meter_readings`, but the value actually submitted to `final_move_out` was
separately (and wrongly) derived from `invoiceHistory[0].electricity_reading_end` — a field
regular monthly invoices never populate — falling through to the tenant's original move-in
reading. For a long-tenured tenant this produced a massively inflated "usage" on their final
bill. Both values must come from the same place.

The one exception: in the move-out wizard's meter step the admin may type the previous reading
(`PrevReadingField` in `MoveOutWizard.tsx`, sent as `meterData.manual_previous_electricity` /
`manual_previous_water` to `final_move_out`). Blank means the `meter_readings` value. A typed
value overrides it for that settlement only — usage in the preview and on the server, and the
final invoice's meter start — skips the stale-reading 409 for that utility, and is never
written to `meter_readings`.

## Known intentional duplication

`resolveElectricityUsage`/`resolveWaterUsage` exist in both `lib/invoice-utils.ts` and
`app/api/receipt/[token]/route.ts`. They look like accidental copies but aren't quite identical
on purpose: the receipt route's version returns `null` for missing data (rendered as `-` on the
printed receipt), while the shared version returns `0` (needed for sums elsewhere). Don't merge
these without auditing every caller's null-handling first.

## Testing

`npx vitest run` — proration and invoice-ledger math have test coverage in `lib/*.test.ts`.
There is no test coverage for the API routes themselves; changes there should be verified
manually against the actual admin UI / LIFF flows.

## Money rules as implemented (October 2026)

Corrections to older statements above. Feature branch; nothing applied to production; UI not run in a
browser; two-session concurrency untested. Details: `docs/MONEY-LIFECYCLE.md`.

- **Migrations** in filename order: `20261002000000` (money_events, void, carry-forward helpers
  `money_carried_in_settled`, `money_downstream_ids`, `money_rederive_downstream`, `money_late_fee_amount`,
  `money_derive_invoice_status_cf`), `0100` adjustments, `0200` tenant_credits, `0300` refund_payouts + view,
  `0400` late-fee tables, `0500` record_payment_batch, `0600` final_settle_move_out + move_out_settlements,
  `0650` record/void refund payout + void_move_out_settlement, `0700` points, `0800` late-fee actions.
  `0900` is test-only, never for production. Go-live: backup, read-only prechecks
  (`docs/PRODUCTION-PRECHECKS.sql`), migrations one at a time with `SET lock_timeout`, verify function
  permissions, then deploy code.
- **Carry-forward** (supersedes "source invoice's own paid_amount is authoritative"): an invoice is paid iff own
  paid > 0 and own paid + carried-in from SETTLED sources >= total. A source is settled when paid >= total, or
  recursively own paid > 0, not legacy-shaped (`paid_amount > total - carry`) and own paid + its settled
  carried-in >= total. Owed on a row = max(0, total - carry - paid); legacy-shaped rows owe total - paid.
  TS twin `lib/money/carry-in.ts`, SQL `money_carried_in_settled`. Payments, voids and move-out settlement
  re-derive every downstream carry-forward invoice in the same transaction (`invoice.status_rederive`); a late
  fee is frozen on a downstream invoice that becomes paid with the same rule and date as the normal path
  (`money_late_fee_amount` mirrors `calculateLateFeeAmount`).
- **Display**: per-invoice remaining is 0 when paid/cancelled, else total - paid; any sum across invoices uses
  the own-outstanding rule so a carried debt counts once.
- **Refunds**: advance rent is never refundable (applied as credit at move-out, the rest absorbed); refund due =
  deposit left + unapplied credit. `record_refund_payout` only after a live settlement, capped at refund due,
  needs method, recipient and reference/evidence, idempotent per key, owner-only `refund.record`.
  `void_refund_payout` needs a reason. `void_move_out_settlement` (`settlement.void`, owner-only) reverses a
  wrong settlement atomically and refuses if a payout is live, the room is re-let, the final invoice was paid,
  or an invoice would go negative. UI `app/(admin)/credits-refunds/page.tsx`, `components/admin/refunds/*`;
  API `app/api/admin/refunds/actions/route.ts`.
- **Edits and errors**: move-out credit on the final bill is a protected `discount_breakdown` line (source
  `move_out_credit`); invoice edits cannot erase approved late-fee lines or protected discount lines
  (`lib/money/save-details-guard.ts`); post-commit steps cannot turn a recorded payment into a 500; expected
  refusals map to 409/400 (`lib/money/payment-errors.ts`); a typed amount above the invoice's remaining asks
  for confirmation.
- **Late fees at move-out** (global-setting mode): unbilled late fees on the tenant's older invoices become `late_fee_line`s on the final invoice; the admin can void each one (reason required). `move_out_late_fee_candidates(tenant, as_of)` is the single source of the amounts; `final_settle_move_out` recomputes them and refuses a mismatching request (`LATE_FEE_MISMATCH`). Billed or voided, the source invoice is marked `late_fee_billed_at`, so a fee is never billed twice; `void_move_out_settlement` restores each source exactly. Approval mode (a `late_fee_policies` row exists) offers none.
- **Tests**: SQL `supabase/tests/01-11` run rollback-wrapped on dorm-test only (`supabase/tests/RESULTS.md`);
  unit tests `npx vitest run`; types `npx tsc --noEmit -p .`. The "no test coverage for API routes" note still holds.
