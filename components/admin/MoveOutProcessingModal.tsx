"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { Modal } from "@/components/ui/Modal";
import { buttonClasses } from "@/components/ui/Button";
import { ConfirmActionModal } from "@/components/ui/ConfirmActionModal";
import { LogOut } from "lucide-react";
import { createClient } from "@/lib/supabase-client";
import { MoveOutWizard, lateFeesBlockConfirm } from "./MoveOutWizard";
import type { MoveOutWizardForm, MoveOutLateFeeItem, MoveOutLateFeeVoidState, MoveOutLateFeesUi } from "./MoveOutWizard";
import type { MoveOutFeeLine } from "@/types";
import { toNumber } from "@/lib/format";
import { getInvoiceOwnOutstanding } from "@/lib/invoice-ledger";
import { planMoveOutSettlement } from "@/lib/money/settlement";
import {
  buildMoveOutPlanInput,
  computeMoveOutRentPeriod,
  prorateOpenDrafts,
  resolveHeldCredit,
} from "@/lib/money/move-out-settlement-input";
import { forfeitReasonMissing, type ForfeitState } from "./MoveOutSettlementBreakdown";

type MoveOutProcessingModalProps = {
  isOpen: boolean;
  onClose: () => void;
  tenantId: string | null;
  /** `settled` is set after a final settlement that leaves a refund to pay out. */
  onSuccess?: (settled?: { tenantId: string; tenantName: string; refundDue: number }) => void;
};

export function MoveOutProcessingModal({
  isOpen,
  onClose,
  tenantId,
  onSuccess,
}: MoveOutProcessingModalProps) {
  const supabase = createClient();
  const [form, setForm] = useState<MoveOutWizardForm>({
    full_name: "",
    advance_rent_amount: 0,
    security_deposit_amount: 0,
    final_electricity_reading: 0,
    final_water_reading: 0,
    final_move_out_date: new Date().toISOString().slice(0, 10),
    manual_prev_electricity: null,
    manual_prev_water: null,
  });

  const [forfeit, setForfeit] = useState<ForfeitState>({ enabled: false, amount: 0, reason: "" });
  const forfeitDeposit = forfeit.enabled && forfeit.amount > 0;
  // One key per opened settlement: a double click or retried request replays
  // the original settlement instead of settling twice.
  const idempotencyKeyRef = useRef<string>("");
  const [useProrate, setUseProrate] = useState(true);
  const [moveOutFeeLines, setMoveOutFeeLines] = useState<MoveOutFeeLine[]>([]);
  // Unbilled late fees on older invoices (loaded once per tenant). Each is billed on the final
  // invoice unless the admin voids it with a reason.
  const [lateFeeItems, setLateFeeItems] = useState<MoveOutLateFeeItem[]>([]);
  const [lateFeeStatus, setLateFeeStatus] = useState<"loading" | "ready" | "error">("loading");
  const [lateFeeError, setLateFeeError] = useState<string | undefined>(undefined);
  const [lateFeeVoids, setLateFeeVoids] = useState<MoveOutLateFeeVoidState>({});
  const [isMovingOut, setIsMovingOut] = useState(false);
  const [isCancellingMoveOut, setIsCancellingMoveOut] = useState(false);
  const [isQuickVacating, setIsQuickVacating] = useState(false);
  const [quickVacateConfirmOpen, setQuickVacateConfirmOpen] = useState(false);
  const [autosaveStatus, setAutosaveStatus] = useState<"idle" | "saving" | "saved">("idle");
  // Snapshot of the last known-persisted draft values, so the autosave effect
  // can tell "the admin changed something" apart from "the fetcher just
  // hydrated the form with what's already in the database" and skip a
  // pointless save on open.
  const draftHydratedRef = useRef<{
    final_electricity_reading: number;
    final_water_reading: number;
    advance_rent_amount: number;
    security_deposit_amount: number;
    forfeit_security_deposit: boolean;
  } | null>(null);

  // ── Data fetching ──────────────────────────────────────────────────────────

  const fetcher = async () => {
    if (!tenantId) return null;

    // Moved server-side (finding C1) — this used to be 5 parallel
    // direct-anon-key reads plus a follow-up meter_readings read, straight
    // from the browser. See get_move_out_data in
    // app/api/admin/tenants/actions/route.ts.
    const result = await callTenantsAction("get_move_out_data", { tenantId });
    const tenant = result.tenant;
    const meterData = result.meterReading;

    const prevElec =
      meterData?.current_electricity ??
      tenant.initial_electricity_reading ??
      0;
    const prevWater =
      meterData?.current_water ??
      tenant.initial_water_reading ??
      0;

    // A previously autosaved draft (tenant.final_electricity_reading/final_water_reading)
    // takes priority over the previous meter reading, so reopening the wizard
    // picks up where the admin left off instead of resetting usage to 0.
    setForm((prev) => ({
      ...prev,
      full_name: tenant.full_name,
      advance_rent_amount: tenant.advance_rent_amount || 0,
      security_deposit_amount: tenant.security_deposit_amount || 0,
      final_electricity_reading:
        tenant.final_electricity_reading ?? (prev.final_electricity_reading || prevElec),
      final_water_reading: tenant.final_water_reading ?? (prev.final_water_reading || prevWater),
    }));
    setForfeit((prev) => ({
      enabled: Boolean(tenant.forfeit_security_deposit),
      amount: prev.amount || Number(result.heldCredit?.deposit ?? tenant.security_deposit_amount ?? 0),
      reason: prev.reason,
    }));
    draftHydratedRef.current = {
      final_electricity_reading:
        tenant.final_electricity_reading ?? (prevElec || 0),
      final_water_reading: tenant.final_water_reading ?? (prevWater || 0),
      advance_rent_amount: tenant.advance_rent_amount || 0,
      security_deposit_amount: tenant.security_deposit_amount || 0,
      forfeit_security_deposit: tenant.forfeit_security_deposit || false,
    };

    return {
      tenant,
      unpaidInvoices: result.unpaidInvoices || [],
      rates: result.rates || { electricity_rate: 0, water_rate: 0 },
      moveOutRequests: result.moveOutRequests || [],
      invoiceHistory: result.invoiceHistory || [],
      heldCredit: result.heldCredit ?? resolveHeldCredit(tenant, []),
      existingSettlement: result.existingSettlement ?? null,
      prevElec,
      prevWater,
    };
  };

  const { data, error, isLoading, mutate } = useSWR(
    isOpen && tenantId ? `move-out-processing-${tenantId}` : null,
    fetcher,
    { revalidateOnFocus: false }
  );

  // ── API helpers ───────────────────────────────────────────────────────────

  const callTenantsAction = async (action: string, body: any = {}) => {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new Error("เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่");

    const res = await fetch("/api/admin/tenants/actions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ action, ...body }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data?.error ?? `Action ${action} failed`);
    }
    return res.json();
  };

  useEffect(() => {
    if (!isOpen || !tenantId) return;
    let cancelled = false;
    setLateFeeStatus("loading");
    setLateFeeError(undefined);
    setLateFeeItems([]);
    setLateFeeVoids({});
    callTenantsAction("get_move_out_late_fees", { tenantId })
      .then((res) => {
        if (cancelled) return;
        setLateFeeItems(Array.isArray(res?.lateFees) ? res.lateFees : []);
        setLateFeeStatus("ready");
      })
      .catch((e: any) => {
        if (cancelled) return;
        setLateFeeError(e?.message ?? "โหลดไม่สำเร็จ");
        setLateFeeStatus("error");
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, tenantId]);

  const lateFees: MoveOutLateFeesUi = {
    status: lateFeeStatus,
    error: lateFeeError,
    items: lateFeeItems,
    voids: lateFeeVoids,
    setVoid: (invoiceId, patch) =>
      setLateFeeVoids((prev) => ({
        ...prev,
        [invoiceId]: { ...(prev[invoiceId] ?? { voided: false, reason: "" }), ...patch },
      })),
  };
  const billedLateFeeLines = lateFeeItems
    .filter((i) => !lateFeeVoids[i.invoiceId]?.voided)
    .map((i) => ({ invoiceId: i.invoiceId, label: i.label, amount: i.amount }));

  // ── Autosave ──────────────────────────────────────────────────────────────
  // Resets the "known persisted" snapshot whenever the modal opens/switches
  // tenant, so the debounce effect below doesn't compare against a previous
  // tenant's values while this tenant's data is still loading.
  useEffect(() => {
    draftHydratedRef.current = null;
    setAutosaveStatus("idle");
    idempotencyKeyRef.current = crypto.randomUUID();
    setForfeit({ enabled: false, amount: 0, reason: "" });
    setForm((prev) => ({ ...prev, manual_prev_electricity: null, manual_prev_water: null }));
  }, [isOpen, tenantId]);

  useEffect(() => {
    if (!isOpen || !tenantId) return;
    const lastSaved = draftHydratedRef.current;
    if (!lastSaved) return; // still hydrating from the initial fetch
    if (isMovingOut || isQuickVacating || isCancellingMoveOut) return; // an explicit action owns the save right now

    const current = {
      final_electricity_reading: form.final_electricity_reading,
      final_water_reading: form.final_water_reading,
      advance_rent_amount: form.advance_rent_amount,
      security_deposit_amount: form.security_deposit_amount,
      forfeit_security_deposit: forfeitDeposit,
    };
    const changed =
      current.final_electricity_reading !== lastSaved.final_electricity_reading ||
      current.final_water_reading !== lastSaved.final_water_reading ||
      current.advance_rent_amount !== lastSaved.advance_rent_amount ||
      current.security_deposit_amount !== lastSaved.security_deposit_amount ||
      current.forfeit_security_deposit !== lastSaved.forfeit_security_deposit;
    if (!changed) return;

    setAutosaveStatus("saving");
    const timeout = setTimeout(() => {
      void callTenantsAction("autosave_move_out_draft", { tenantId, payload: current })
        .then(() => {
          draftHydratedRef.current = current;
          setAutosaveStatus("saved");
        })
        .catch(() => setAutosaveStatus("idle"));
    }, 900);
    return () => clearTimeout(timeout);
  }, [
    isOpen,
    tenantId,
    form.final_electricity_reading,
    form.final_water_reading,
    form.advance_rent_amount,
    form.security_deposit_amount,
    forfeitDeposit,
    isMovingOut,
    isQuickVacating,
    isCancellingMoveOut,
  ]);

  // ── Actions ───────────────────────────────────────────────────────────────

  const manageMoveOutRequest = async (requestStatus: "approved" | "rejected") => {
    if (!data?.moveOutRequests?.[0]) return;
    try {
      await callTenantsAction("manage_move_out_request", {
        requestId: data.moveOutRequests[0].id,
        requestStatus,
        adminNote: data.moveOutRequests[0].admin_note ?? null,
      });
      toast.success(
        requestStatus === "approved"
          ? "อนุมัติคำขอย้ายออกเรียบร้อย"
          : "ปฏิเสธคำขอย้ายออกเรียบร้อย"
      );
      mutate();
      if (onSuccess) onSuccess();
    } catch (error: any) {
      toast.error(error?.message ?? "จัดการคำขอย้ายออกไม่สำเร็จ");
    }
  };

  const cancelMoveOutProcess = async () => {
    setIsCancellingMoveOut(true);
    try {
      await callTenantsAction("cancel_move_out_process", { tenantId });
      toast.success("ยกเลิกกระบวนการย้ายออกแล้ว");
      mutate();
      if (onSuccess) onSuccess();
      onClose();
    } catch (error: any) {
      toast.error(error?.message ?? "ยกเลิกกระบวนการย้ายออกไม่สำเร็จ");
    } finally {
      setIsCancellingMoveOut(false);
    }
  };

  /**
   * Frees the room immediately without running the settlement wizard — for when the
   * tenant has already physically left but the final invoice isn't ready yet. The
   * settlement invoice can still be completed later via "confirmMoveOut" below, since
   * that action now resolves its room from this modal's tenantId/roomId rather than
   * the tenant's (by-then-cleared) room_id.
   */
  const quickVacate = async () => {
    if (!data?.tenant?.room_id) return;
    setIsQuickVacating(true);
    const moveOutDate = form.final_move_out_date || new Date().toISOString().slice(0, 10);
    try {
      await callTenantsAction("move_out", {
        tenantId,
        roomId: data.tenant.room_id,
        payload: { move_out_date: moveOutDate },
      });
      toast.success("ปลดล็อกห้องเรียบร้อย — ผู้เช่าใหม่สามารถลงทะเบียนได้ทันที");
      if (onSuccess) onSuccess();
      onClose();
    } catch (error: any) {
      toast.error(error?.message ?? "ปลดล็อกห้องไม่สำเร็จ");
    } finally {
      setIsQuickVacating(false);
      setQuickVacateConfirmOpen(false);
    }
  };

  const confirmMoveOut = async () => {
    if (forfeitReasonMissing(forfeit)) {
      toast.error("กรุณาระบุเหตุผลการริบเงินประกัน");
      return;
    }
    if (lateFeesBlockConfirm(lateFees)) {
      toast.error(
        lateFeeStatus === "ready"
          ? "กรุณาระบุเหตุผลที่ยกเลิกค่าปรับล่าช้า"
          : "ยังโหลดค่าปรับล่าช้าจากบิลเก่าไม่สำเร็จ"
      );
      return;
    }
    if (settlementPlan && settlementPlan.errors.length > 0) {
      toast.error(settlementPlan.errors.join("; "));
      return;
    }
    setIsMovingOut(true);
    const moveOutDate =
      form.final_move_out_date || new Date().toISOString().slice(0, 10);
    try {
      // Previous meter readings: MUST match data.prevElec/prevWater exactly —
      // those are the same values shown on screen as "ก่อนหน้า X" (sourced from
      // the latest meter_readings row for this room, the authoritative record).
      // This used to recompute a SEPARATE value here from invoiceHistory, which
      // is almost always empty for this purpose (regular monthly invoices never
      // populate electricity_reading_end/water_reading_end — only a prior
      // final_move_out invoice would), so it silently fell back to the tenant's
      // original move-in reading — stale for anyone who'd lived there more than
      // one billing cycle, producing a wildly inflated "usage" on the final bill.
      const prevElec = data?.prevElec ?? 0;
      const prevWater = data?.prevWater ?? 0;

      // ── FIX: nest meterData inside `payload` so the API handler can read it ──
      await callTenantsAction("final_move_out", {
        tenantId,
        roomId: data?.tenant?.room_id,
        payload: {
          forfeitAmount: forfeitDeposit ? forfeit.amount : 0,
          forfeitReason: forfeitDeposit ? forfeit.reason : null,
          idempotencyKey: idempotencyKeyRef.current,
          useProrate,
          move_out_date: moveOutDate,
          meterData: {
            initial_electricity: prevElec,
            initial_water: prevWater,
            final_electricity: form.final_electricity_reading,
            final_water: form.final_water_reading,
            // Admin-typed previous readings override the values above for this
            // settlement only; null means use meter_readings.
            manual_previous_electricity: form.manual_prev_electricity ?? null,
            manual_previous_water: form.manual_prev_water ?? null,
          },
          moveOutFeeLines,
          voidedLateFees: lateFeeItems
            .filter((i) => lateFeeVoids[i.invoiceId]?.voided)
            .map((i) => ({ invoiceId: i.invoiceId, reason: (lateFeeVoids[i.invoiceId]?.reason ?? "").trim() })),
        },
      });
      toast.success("บันทึกการย้ายออกเรียบร้อย");
      const refundDue = Number(settlementPlan?.refundDue ?? 0);
      if (onSuccess) {
        onSuccess(
          refundDue > 0 && tenantId
            ? { tenantId, tenantName: form.full_name || "ผู้เช่า", refundDue }
            : undefined
        );
      }
      onClose();
    } catch (error: any) {
      toast.error(error?.message ?? "ยืนยันการย้ายออกไม่สำเร็จ");
    } finally {
      setIsMovingOut(false);
    }
  };

  const abandonRoom = async (_isForfeit: boolean, moveOutDate: string) => {
    if (forfeitReasonMissing(forfeit)) {
      toast.error("กรุณาระบุเหตุผลการริบเงินประกัน");
      return;
    }
    try {
      const result = await callTenantsAction("abandon_room", {
        tenantId,
        forfeitAmount: forfeitDeposit ? forfeit.amount : 0,
        forfeitReason: forfeitDeposit ? forfeit.reason : null,
        idempotencyKey: idempotencyKeyRef.current,
        useProrate,
        moveOutDate,
      });
      const summary = result?.summary ?? {};
      const baht = (value: unknown) => Number(value ?? 0).toLocaleString("th-TH");
      const parts = [
        `ตัดชำระ ฿${baht(summary.creditApplied)}`,
        Number(summary.balanceStillOwed ?? summary.writtenOff ?? 0) > 0
          ? `ยังค้างชำระ ฿${baht(summary.balanceStillOwed ?? summary.writtenOff)} (ไม่ตัดหนี้สูญ)`
          : "",
        Number(summary.advanceRentAbsorbed ?? 0) > 0
          ? `ค่าเช่าล่วงหน้าไม่คืน ฿${baht(summary.advanceRentAbsorbed)}`
          : "",
        Number(summary.refundableCredit ?? 0) > 0
          ? `ยอดคืนผู้เช่า (ค้างจ่าย) ฿${baht(summary.refundableCredit)}`
          : "",
      ].filter(Boolean);
      toast.success(
        `ดำเนินการผู้เช่าทิ้งห้องเรียบร้อยแล้ว - ${parts.join(" · ")}`,
        { duration: 10000 }
      );
      if (onSuccess) onSuccess();
      onClose();
    } catch (error: any) {
      toast.error(error?.message ?? "ดำเนินการทิ้งห้องไม่สำเร็จ");
    }
  };

  // ── Settlement preview: the same planner + inputs the server uses ─────────
  const lastBilledEndYmd = (() => {
    // Same rule as the server: the latest non-cancelled invoice (a draft included) ends the billed period.
    const lastBilled = (data?.invoiceHistory ?? []).find((inv: any) => inv.status !== "cancelled");
    return lastBilled?.end_date ? String(lastBilled.end_date).slice(0, 10) : null;
  })();
  const roomPrice = Array.isArray(data?.tenant?.rooms)
    ? toNumber(data?.tenant?.rooms[0]?.price_month)
    : toNumber(data?.tenant?.rooms?.price_month);
  const moveOutYmd = form.final_move_out_date || new Date().toISOString().slice(0, 10);

  const rentPeriod = useMemo(
    () =>
      computeMoveOutRentPeriod({
        lastBilledEndDate: lastBilledEndYmd,
        moveOutDate: moveOutYmd,
        billingDay: Number(data?.rates?.billing_day) || 25,
        monthlyRent: roomPrice,
        useProrate,
      }),
    [lastBilledEndYmd, moveOutYmd, data?.rates?.billing_day, roomPrice, useProrate]
  );

  const held = useMemo(
    () => data?.heldCredit ?? { deposit: 0, advance: 0, unapplied: 0 },
    [data?.heldCredit]
  );
  const forfeitAmount = forfeitDeposit ? forfeit.amount : 0;

  const effectivePrevElec = form.manual_prev_electricity ?? data?.prevElec ?? 0;
  const effectivePrevWater = form.manual_prev_water ?? data?.prevWater ?? 0;

  // Draft rent is cut to the days stayed, by the same function the server uses.
  const openInvoices = useMemo(
    () => prorateOpenDrafts<any>(data?.unpaidInvoices ?? [], moveOutYmd, roomPrice, useProrate).openInvoices,
    [data?.unpaidInvoices, moveOutYmd, roomPrice, useProrate]
  );

  const settlementPlan = useMemo(() => {
    if (!data) return null;
    return planMoveOutSettlement(
      buildMoveOutPlanInput({
        period: rentPeriod,
        previousElectricity: effectivePrevElec,
        currentElectricity: toNumber(form.final_electricity_reading),
        previousWater: effectivePrevWater,
        currentWater: toNumber(form.final_water_reading),
        electricityRate: toNumber(data.rates?.electricity_rate),
        waterRate: toNumber(data.rates?.water_rate),
        feeLines: moveOutFeeLines.map((l) => ({ label: l.label, amount: toNumber(l.amount) })),
        lateFeeLines: billedLateFeeLines,
        openInvoices,
        held,
        forfeitAmount,
        forfeitReason: forfeit.reason,
      })
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, openInvoices, rentPeriod, effectivePrevElec, effectivePrevWater, form.final_electricity_reading, form.final_water_reading, moveOutFeeLines, lateFeeItems, lateFeeVoids, held, forfeitAmount, forfeit.reason]);

  const abandonPlan = useMemo(() => {
    if (!data) return null;
    return planMoveOutSettlement(
      buildMoveOutPlanInput({
        period: rentPeriod,
        previousElectricity: 0,
        currentElectricity: 0,
        previousWater: 0,
        currentWater: 0,
        electricityRate: 0,
        waterRate: 0,
        feeLines: [],
        openInvoices,
        held,
        forfeitAmount,
        forfeitReason: forfeit.reason,
        debtOnly: true,
      })
    );
  }, [data, openInvoices, rentPeriod, held, forfeitAmount, forfeit.reason]);

  if (!isOpen) return null;

  const prevElec = data?.prevElec ?? 0;
  const prevWater = data?.prevWater ?? 0;
  const tailDaysAfterBilledPeriod = rentPeriod.prorateDays;
  const appliedMoveOutRentBase = rentPeriod.fullMonthRent + rentPeriod.proratedRent;
  const latestBilledEndYmd = lastBilledEndYmd;

  const roomNumber = Array.isArray(data?.tenant?.rooms)
    ? data?.tenant?.rooms[0]?.room_number
    : data?.tenant?.rooms?.room_number || "";

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="ดำเนินการย้ายออก"
      size="2xl"
    >
      <div className="p-4 md:p-6">
        {isLoading && (
          <div className="flex flex-col gap-4 animate-pulse">
            <div className="h-6 w-48 rounded-lg bg-slate-200" />
            <div className="h-32 w-full rounded-card bg-slate-100" />
            <div className="h-48 w-full rounded-card bg-slate-100" />
          </div>
        )}
        {error && (
          <div className="rounded-card bg-danger-50 border border-danger-200 p-4 text-danger-600 text-sm">
            เกิดข้อผิดพลาด: {error.message}
          </div>
        )}
        {data && autosaveStatus !== "idle" && (
          <p className="mb-3 text-right text-2xs text-slate-400">
            {autosaveStatus === "saving" ? "กำลังบันทึกอัตโนมัติ..." : "บันทึกอัตโนมัติแล้ว"}
          </p>
        )}
        {data && data.tenant?.status === "active" && (
          <div className="mb-4 flex items-start justify-between gap-3 rounded-card border border-slate-200 bg-slate-50 p-4">
            <div className="text-xs text-slate-600">
              <p className="font-semibold text-slate-800">ผู้เช่าย้ายออกไปแล้วแต่ยังไม่พร้อมสรุปยอด?</p>
              <p className="mt-0.5">
                ปลดล็อกห้องได้ทันทีโดยไม่ต้องรอทำใบแจ้งหนี้สรุปยอด — กลับมาทำสรุปยอดภายหลังได้จากหน้านี้อีกครั้ง
              </p>
            </div>
            <button
              type="button"
              onClick={() => setQuickVacateConfirmOpen(true)}
              disabled={isQuickVacating}
              className={buttonClasses({ variant: "secondary" })}
            >
              <LogOut size={14} />
              ปลดล็อกห้องทันที
            </button>
          </div>
        )}
        {data && (
          <MoveOutWizard
            lateFees={lateFees}
            activeTenant={data.tenant}
            activeMoveOutRequest={data.moveOutRequests?.[0] || null}
            rates={data.rates}
            form={form}
            setForm={setForm}
            forfeitDeposit={forfeitDeposit}
            forfeit={forfeit}
            setForfeit={setForfeit}
            heldCredit={held}
            settlementPlan={settlementPlan}
            abandonPlan={abandonPlan}
            rentPeriod={rentPeriod}
            existingSettlement={data.existingSettlement}
            useProrate={useProrate}
            setUseProrate={setUseProrate}
            moveOutFeeLines={moveOutFeeLines}
            setMoveOutFeeLines={setMoveOutFeeLines}
            latestPrevElectricity={effectivePrevElec}
            latestPrevWater={effectivePrevWater}
            autoPrevElectricity={prevElec}
            autoPrevWater={prevWater}
            tenantInvoiceHistory={data.invoiceHistory}
            outstandingMoveOutInvoices={openInvoices}
            unpaidInvoicesSubtotal={
              openInvoices.reduce((sum: number, inv: any) => sum + getInvoiceOwnOutstanding(inv), 0)
            }
            latestBilledEndYmd={latestBilledEndYmd}
            tailDaysAfterBilledPeriod={tailDaysAfterBilledPeriod}
            appliedMoveOutRentBase={appliedMoveOutRentBase}
            roomNumber={roomNumber}
            canEditTenant={true}
            isMovingOut={isMovingOut}
            isCancellingMoveOut={isCancellingMoveOut}
            onApprove={() => manageMoveOutRequest("approved")}
            onDecline={() => manageMoveOutRequest("rejected")}
            onCancelMoveOut={cancelMoveOutProcess}
            onConfirmMoveOut={confirmMoveOut}
            onAbandonRoom={abandonRoom}
          />
        )}
      </div>

      <ConfirmActionModal
        isOpen={quickVacateConfirmOpen}
        onCancel={() => setQuickVacateConfirmOpen(false)}
        onConfirm={quickVacate}
        title="ปลดล็อกห้องทันที"
        message={`ยืนยันว่า ${data?.tenant?.full_name ?? "ผู้เช่า"} ย้ายออกจากห้อง ${roomNumber} แล้ว? สถานะผู้เช่าจะเปลี่ยนเป็น "ย้ายออกแล้ว" และห้องจะว่างทันทีสำหรับผู้เช่าใหม่ ยอดค่าใช้จ่ายสรุปย้ายออกยังไม่ถูกสร้าง — กลับมาทำสรุปยอดให้ผู้เช่ารายนี้ภายหลังได้จากหน้าย้ายออก`}
        confirmLabel="ยืนยันปลดล็อกห้อง"
        loading={isQuickVacating}
      />
    </Modal>
  );
}
