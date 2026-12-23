import { describe, expect, it } from "vitest";
import {
  accruedLateFee,
  billedElsewhere,
  latePaidDate,
  LATE_FEE_RULE_FROM,
  ownLateFee,
  planLateFeeTrueUp,
  type LateFeeBill,
  type LateFeeSource,
} from "./late-fee-rule";

/** October 2026 bill: 100 baht a day from 11 November, billed once on 25 November for 15 days. */
const source = (paidAt: string, extra: Partial<LateFeeSource> = {}): LateFeeSource => ({
  id: "oct",
  start_date: "2026-10-01",
  late_fee_start_date: "2026-11-11",
  late_fee_per_day: 100,
  waived_late_fee_amount: 0,
  locked_late_fee_amount: 1500,
  payment_history: [{ amount: 1, paid_at: `${paidAt}T05:00:00.000Z` }],
  ...extra,
});

const line = (amount: number, asOf: string | null, extra: object = {}) => ({
  item_type: "late_fee_line",
  source_invoice_id: "oct",
  total_amount: amount,
  amount,
  snapshot_as_of: asOf,
  ...extra,
});

const bill = (id: string, status: string, start: string, rows: object[] = []): LateFeeBill => ({
  id,
  status,
  start_date: start,
  additional_fees_breakdown: rows,
});

const nov = (status: string, rows: object[] = [line(1500, "2026-11-25")]) => bill("nov", status, "2026-11-01", rows);
const dec = (status: string, rows: object[] = []) => bill("dec", status, "2026-12-01", rows);

describe("the one late-fee rule", () => {
  it("counts the start day and the payment day, less anything waived", () => {
    const terms = { late_fee_start_date: "2026-11-11", late_fee_per_day: 100 };
    expect(accruedLateFee(terms, "2026-11-10")).toBe(0);
    expect(accruedLateFee(terms, "2026-11-11")).toBe(100);
    expect(accruedLateFee(terms, "2026-12-09")).toBe(2900);
    expect(accruedLateFee({ ...terms, waived_late_fee_amount: 400 }, "2026-12-09")).toBe(2500);
    expect(accruedLateFee({ late_fee_per_day: 100 }, "2026-12-09")).toBe(0);
  });

  it("takes the latest payment that was not voided", () => {
    expect(
      latePaidDate([
        { amount: 100, paid_at: "2026-12-01T05:00:00Z" },
        { amount: 100, paid_at: "2026-12-20T05:00:00Z", payment_batch_id: "b2" },
        { type: "void", payment_batch_id: "b2", created_at: "2026-12-22T05:00:00Z" },
      ]),
    ).toBe("2026-12-01");
    expect(latePaidDate([])).toBeNull();
  });

  it("keeps a bill's own late fee apart from the lines carried onto it", () => {
    expect(ownLateFee({ late_fee_amount: 1500, additional_fees_breakdown: [line(1500, "2026-11-25")] })).toBe(0);
    expect(ownLateFee({ late_fee_amount: 1800, additional_fees_breakdown: [line(1500, "2026-11-25")] })).toBe(300);
  });

  it("does not offer a fee again on a bill other than the one charging it", () => {
    const bills = [nov("partial"), dec("draft")];
    expect(billedElsewhere("oct", bills, "dec")).toBe(1500);
    expect(billedElsewhere("oct", bills, "nov")).toBe(0);
    expect(billedElsewhere("oct", [nov("cancelled")], "dec")).toBe(0);
  });
});

describe("planLateFeeTrueUp", () => {
  it("raises the open bill's line to the payment date", () => {
    const plan = planLateFeeTrueUp(source("2026-12-30"), [nov("partial")])!;
    expect(plan.changes).toMatchObject([{ billId: "nov", amount: 5000, days: 50, asOf: "2026-12-30", added: false }]);
    expect(plan.lock).toBe(5000);
  });

  it("raises it even when the frozen figure already equals the rule (the figure billed is what counts)", () => {
    const plan = planLateFeeTrueUp(source("2026-12-30", { locked_late_fee_amount: 5000 }), [nov("overdue")])!;
    expect(plan.changes[0].amount).toBe(5000);
  });

  it("puts the difference on the next open bill when the first one is already paid", () => {
    const bills = [nov("paid"), dec("draft")];
    const plan = planLateFeeTrueUp(source("2026-12-30"), bills)!;
    expect(plan.changes).toMatchObject([{ billId: "dec", amount: 3500, days: 35, added: true }]);
    expect(plan.breakdowns.get("dec")).toHaveLength(1);
    expect(plan.breakdowns.has("nov")).toBe(false);
    expect(plan.lock).toBe(5000);
    // Running it again on the result changes nothing.
    bills[1].additional_fees_breakdown = plan.breakdowns.get("dec");
    expect(planLateFeeTrueUp(source("2026-12-30", { locked_late_fee_amount: 5000 }), bills)).toBeNull();
  });

  it("lowers the line when the tenant had in fact paid earlier, and removes it when no fee is due", () => {
    const earlier = planLateFeeTrueUp(source("2026-11-20"), [nov("pending")])!;
    expect(earlier.changes[0]).toMatchObject({ amount: 1000, days: 10 });
    const none = planLateFeeTrueUp(source("2026-11-05"), [nov("pending")])!;
    expect(none.breakdowns.get("nov")).toEqual([]);
    expect(none.lock).toBe(0);
  });

  it("leaves a source paid before the rule date as it was billed", () => {
    // The live case: billed 1,500, frozen 2,900 = the rule. Nothing changes without the owner's say-so.
    const old = source("2026-12-09", { locked_late_fee_amount: 2900 });
    expect("2026-12-09" < LATE_FEE_RULE_FROM).toBe(true);
    expect(planLateFeeTrueUp(old, [nov("partial")])).toBeNull();
    expect(planLateFeeTrueUp(old, [nov("paid"), dec("draft")])).toBeNull();
  });

  it("does not rewrite the frozen figure of an old source whose bill already agrees", () => {
    // Live case: billed 1,500 on a paid bill, frozen figure 0 after an earlier cleanup.
    const old = source("2026-11-25", { locked_late_fee_amount: 0 });
    expect(planLateFeeTrueUp(old, [nov("paid")])).toBeNull();
  });

  it("leaves a hand-set figure alone", () => {
    expect(planLateFeeTrueUp(source("2026-12-30"), [nov("partial", [line(500, "2026-11-25")])])).toBeNull();
    expect(planLateFeeTrueUp(source("2026-12-30"), [nov("partial", [line(1500, null)])])).toBeNull();
  });

  it("never re-bills a fee with no line (voided at move-out or removed), or an approval-flow line", () => {
    expect(planLateFeeTrueUp(source("2026-12-30"), [nov("partial", []), dec("draft")])).toBeNull();
    const approved = nov("partial", [line(1500, "2026-11-25", { late_fee_charge_id: "c1" })]);
    expect(planLateFeeTrueUp(source("2026-12-30"), [approved])).toBeNull();
  });
});
