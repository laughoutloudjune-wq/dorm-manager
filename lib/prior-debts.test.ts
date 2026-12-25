import { describe, expect, it } from "vitest";
import { buildPriorDebts } from "./prior-debts";

const inv = (o: any) => ({ tenant_id: "t1", status: "pending", total_amount: 1000, paid_amount: 0, carry_forward_amount: 0, start_date: "2026-10-01", tenants: { full_name: "A", status: "active" }, rooms: { room_number: "101" }, ...o });

describe("buildPriorDebts", () => {
  it("counts a carried debt once and skips the current month", () => {
    const r = buildPriorDebts([inv({ id: "1" }), inv({ id: "2", start_date: "2026-11-01", total_amount: 1500, carry_forward_amount: 1000 }), inv({ id: "3", start_date: "2026-12-01" })], "2026-12-01");
    expect(r).toHaveLength(1);
    expect(r[0].total).toBe(1500);
  });
  it("flags verifying and moved-out, skips cancelled", () => {
    const r = buildPriorDebts([inv({ id: "1", status: "verifying", tenants: { full_name: "A", status: "inactive" } }), inv({ id: "2", status: "cancelled" })], "2026-12-01");
    expect(r[0].movedOut).toBe(true);
    expect(r[0].verifyingTotal).toBe(1000);
    expect(r[0].total).toBe(1000);
  });
});
