/**
 * The ONE late-fee rule.
 *
 *   fee = the invoice's own daily rate
 *         x days from its late_fee_start_date through the day it was paid in full (both counted)
 *         - anything waived
 *
 * While the invoice is unpaid the fee is still running. A bill generated before it is paid charges it
 * up to that day, and the rest is added once the real payment date is known (planLateFeeTrueUp).
 * It is always charged on a LATER bill, never added to the late invoice's own total.
 *
 * Every screen and writer gets its figure from here. `money_late_fee_amount` in SQL is the twin of
 * `accruedLateFee` plus the frozen-amount rule in `calculateLateFeeAmount` (lib/invoice-ledger.ts).
 */
import { toNumber } from "@/lib/format";
import { buildLateFeeLineDetail, isInvoiceDetailEditable, isLateFeeBreakdownRow } from "@/lib/invoice-utils";

/**
 * Sources paid on or after this date are kept at exactly the rule: any difference between what was
 * billed and what is due is charged, on a new bill if need be. Sources paid before it are left as they
 * were billed unless their frozen figure already disagrees with the payment date, so introducing the
 * rule does not by itself change what anyone owes.
 */
export const LATE_FEE_RULE_FROM = "2026-12-23";

export type LateFeeTerms = {
  late_fee_start_date?: string | null;
  late_fee_per_day?: number | string | null;
  waived_late_fee_amount?: number | string | null;
};

export type LateFeeSource = LateFeeTerms & {
  id: string;
  start_date?: string | null;
  locked_late_fee_amount?: number | string | null;
  payment_history?: unknown;
};

/** An invoice that may carry late-fee lines for earlier ones. */
export type LateFeeBill = {
  id: string;
  status?: string | null;
  start_date?: string | null;
  additional_fees_breakdown?: unknown;
};

export type LateFeeLineChange = {
  billId: string;
  /** New amount of this bill's line for the source; 0 means the line was removed. */
  amount: number;
  days: number;
  dailyRate: number;
  asOf: string;
  detail: string;
  /** The line did not exist on this bill before. */
  added: boolean;
};

export type LateFeeTrueUpPlan = {
  /** New breakdown for every bill that changes. */
  breakdowns: Map<string, any[]>;
  changes: LateFeeLineChange[];
  /** New frozen amount for the source, or null to leave it as it is. */
  lock: number | null;
};

const DAY_MS = 86400000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const round2 = (value: number) => Math.round(value * 100) / 100;

const dayText = (value: unknown): string | null => {
  const text = String(value ?? "").slice(0, 10);
  return ISO_DAY.test(text) ? text : null;
};
const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);
const addDays = (day: string, days: number) => new Date(utc(day) + days * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (later: string, earlier: string) => Math.round((utc(later) - utc(earlier)) / DAY_MS);

/** Days charged when the fee runs from `startDate` through `asOf`, both counted. */
export const lateFeeDays = (startDate: string | null | undefined, asOf: string | null | undefined): number => {
  const start = dayText(startDate);
  const end = dayText(asOf);
  if (!start || !end) return 0;
  return Math.max(0, daysBetween(end, start) + 1);
};

/** The rule itself, ignoring any frozen figure. */
export const accruedLateFee = (terms: LateFeeTerms, asOf: string): number => {
  const rate = Math.max(0, toNumber(terms.late_fee_per_day));
  const raw = lateFeeDays(terms.late_fee_start_date, asOf) * rate;
  return Math.max(0, round2(raw - Math.max(0, toNumber(terms.waived_late_fee_amount))));
};

/** The day the source was paid in full: its latest payment that has not been voided. */
export const latePaidDate = (history: unknown): string | null => {
  const rows: any[] = Array.isArray(history) ? history : [];
  const voided = new Set(
    rows.filter((r) => r?.type === "void" && r.payment_batch_id).map((r) => String(r.payment_batch_id)),
  );
  const days = rows
    .filter((r) => r?.type !== "void" && !(r?.payment_batch_id && voided.has(String(r.payment_batch_id))))
    .map((r) => dayText(r?.paid_at || r?.created_at))
    .filter((d): d is string => d !== null)
    .sort();
  return days.length > 0 ? days[days.length - 1] : null;
};

const breakdownOf = (bill: LateFeeBill): any[] =>
  Array.isArray(bill.additional_fees_breakdown) ? (bill.additional_fees_breakdown as any[]) : [];

const lineAmount = (row: any) => toNumber(row?.total_amount ?? row?.amount);

/** Sum of every late-fee line in a breakdown. */
export const sumLateFeeRows = (breakdown: unknown): number =>
  round2(
    (Array.isArray(breakdown) ? breakdown : [])
      .filter(isLateFeeBreakdownRow)
      .reduce((sum: number, row: any) => sum + lineAmount(row), 0),
  );

/**
 * A stored invoice's OWN late fee: its late_fee_amount without the lines carried in from earlier
 * invoices. Writers that add or change a line must keep this figure as stored and never re-derive it
 * from the frozen amount, which may belong to a line already billed elsewhere.
 */
export const ownLateFee = (row: { late_fee_amount?: number | string | null; additional_fees_breakdown?: unknown }) =>
  Math.max(0, round2(toNumber(row.late_fee_amount) - sumLateFeeRows(row.additional_fees_breakdown)));

type BilledLine = { bill: LateFeeBill; row: any; amount: number };

const billedLines = (sourceId: string, bills: LateFeeBill[]): BilledLine[] =>
  bills
    .filter((bill) => String(bill.status ?? "") !== "cancelled")
    .flatMap((bill) =>
      breakdownOf(bill)
        .filter((row) => isLateFeeBreakdownRow(row) && String(row?.source_invoice_id ?? "") === sourceId)
        .map((row) => ({ bill, row, amount: lineAmount(row) })),
    );

/** How much of a source's late fee already sits on bills other than `exceptBillId`. */
export const billedElsewhere = (sourceId: string, bills: LateFeeBill[], exceptBillId?: string | null): number =>
  round2(
    billedLines(sourceId, bills)
      .filter((line) => String(line.bill.id) !== String(exceptBillId ?? ""))
      .reduce((sum, line) => sum + line.amount, 0),
  );

const byAsOf = (a: BilledLine, b: BilledLine) =>
  String(a.row.snapshot_as_of ?? "").localeCompare(String(b.row.snapshot_as_of ?? ""));

/**
 * True when every line is still the figure the system wrote: each covers the days after the previous
 * one up to its own snapshot_as_of, at the daily rate. A hand-edited or hand-typed line fails this,
 * and the admin's figure then stands.
 */
const isSystemPriced = (source: LateFeeSource, lines: BilledLine[]): boolean => {
  const rate = toNumber(source.late_fee_per_day);
  const waived = Math.max(0, toNumber(source.waived_late_fee_amount));
  let covered = addDays(String(source.late_fee_start_date).slice(0, 10), -1);
  return [...lines].sort(byAsOf).every((line, index) => {
    const asOf = dayText(line.row.snapshot_as_of);
    if (!asOf) return false;
    const days = daysBetween(asOf, covered);
    covered = asOf;
    if (days <= 0) return false;
    const full = days * rate;
    return (
      Math.abs(line.amount - full) < 0.005 ||
      (index === 0 && Math.abs(line.amount - Math.max(0, full - waived)) < 0.005)
    );
  });
};

/**
 * What has to change so that a PAID source's late fee on later bills matches the rule. Pure: the
 * caller writes the result. Returns null when there is nothing to do.
 *
 * Only open bills are edited. When every bill holding the fee is already closed, the missing part goes
 * on the tenant's next open bill (rule-date sources only). Nothing is billed for a source with no line
 * at all: its fee was voided at move-out or removed by the admin.
 */
export const planLateFeeTrueUp = (source: LateFeeSource, bills: LateFeeBill[]): LateFeeTrueUpPlan | null => {
  const sourceId = String(source.id);
  const rate = Math.max(0, toNumber(source.late_fee_per_day));
  const start = dayText(source.late_fee_start_date);
  const paid = latePaidDate(source.payment_history);
  if (rate <= 0 || !start || !paid) return null;

  const lines = billedLines(sourceId, bills).sort(byAsOf);
  // Approval-flow lines mirror a late_fee_charges row and are never re-priced here.
  if (lines.length === 0 || lines.some((l) => l.row.late_fee_charge_id)) return null;
  if (!isSystemPriced(source, lines)) return null;

  const locked =
    source.locked_late_fee_amount === null || source.locked_late_fee_amount === undefined
      ? null
      : toNumber(source.locked_late_fee_amount);
  const due = accruedLateFee(source, paid);
  const underRule = paid >= LATE_FEE_RULE_FROM;
  if (!underRule && (locked === null || locked === due)) return null;

  let missing = round2(due - lines.reduce((sum, l) => sum + l.amount, 0));
  const breakdowns = new Map<string, any[]>();
  const changes: LateFeeLineChange[] = [];
  const rowsOf = (bill: LateFeeBill) => breakdowns.get(String(bill.id)) ?? breakdownOf(bill);

  const priced = (amount: number, asOf: string, days: number, extra: boolean) => {
    const base = buildLateFeeLineDetail(String(source.start_date ?? ""), days, rate, asOf);
    const detail = extra ? `${base} (ส่วนเพิ่มตามวันที่ชำระ)` : base;
    return {
      detail,
      label: detail,
      unit: days,
      price_per_unit: rate,
      total_amount: amount,
      amount,
      days_overdue: days,
      daily_rate: rate,
      snapshot_as_of: asOf,
      original_amount: amount,
    };
  };

  if (missing !== 0) {
    const open = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => isInvoiceDetailEditable(String(line.bill.status ?? "")))
      .reverse();

    for (const { line, index } of open) {
      if (missing === 0) break;
      const amount = Math.max(0, round2(line.amount + missing));
      missing = round2(missing - (amount - line.amount));
      const covered = index > 0 ? String(lines[index - 1].row.snapshot_as_of).slice(0, 10) : addDays(start, -1);
      const isLast = index === lines.length - 1;
      const days = isLast ? Math.max(0, daysBetween(paid, covered)) : Math.round(amount / rate);
      const asOf = isLast ? paid : addDays(covered, days);
      const next = amount > 0 ? { ...line.row, ...priced(amount, asOf, days, index > 0) } : null;
      breakdowns.set(
        String(line.bill.id),
        rowsOf(line.bill).flatMap((row) => (row === line.row ? (next ? [next] : []) : [row])),
      );
      changes.push({
        billId: String(line.bill.id),
        amount,
        days,
        dailyRate: rate,
        asOf,
        detail: next?.detail ?? "",
        added: false,
      });
    }

    if (missing > 0 && underRule && open.length === 0) {
      const target = bills
        .filter(
          (bill) =>
            isInvoiceDetailEditable(String(bill.status ?? "")) &&
            String(bill.start_date ?? "") > String(source.start_date ?? ""),
        )
        .sort((a, b) => String(a.start_date).localeCompare(String(b.start_date)))[0];
      if (target) {
        const covered = String(lines[lines.length - 1].row.snapshot_as_of).slice(0, 10);
        const days = Math.max(0, daysBetween(paid, covered));
        const row = {
          item_type: "late_fee_line",
          source_invoice_id: sourceId,
          waived_amount: 0,
          ...priced(missing, paid, days, true),
        };
        breakdowns.set(String(target.id), [...rowsOf(target), row]);
        changes.push({
          billId: String(target.id),
          amount: missing,
          days,
          dailyRate: rate,
          asOf: paid,
          detail: row.detail,
          added: true,
        });
        missing = 0;
      }
    }
  }

  // The frozen figure always equals what is really on bills, so the two can never disagree.
  const billedNow = round2(due - missing);
  const lock = changes.length > 0 ? billedNow : underRule && missing === 0 && locked !== due ? due : null;
  return changes.length > 0 || lock !== null ? { breakdowns, changes, lock } : null;
};
