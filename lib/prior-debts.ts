import { getChainOwnOutstanding } from "@/lib/invoice-ledger";

type Rel<T> = T | T[] | null | undefined;
const one = <T,>(v: Rel<T>): T | undefined => (Array.isArray(v) ? v[0] : v ?? undefined);

export type PriorDebtInvoice = {
  id: string;
  start_date: string;
  status: string;
  /** What this invoice itself still owes (carried-in debt excluded, so it counts once). */
  outstanding: number;
  raw: any;
};

export type PriorDebtTenant = {
  tenantId: string;
  tenantName: string;
  roomNumber: string;
  buildingName: string;
  movedOut: boolean;
  total: number;
  /** Part of `total` sitting on invoices whose slip awaits admin confirmation. */
  verifyingTotal: number;
  invoices: PriorDebtInvoice[];
};

/**
 * Display only. Groups open invoices from billing periods BEFORE `monthStart`
 * (YYYY-MM-01) by tenant. Amounts use the ledger's own-outstanding rule
 * (getChainOwnOutstanding), never a fresh sum. Statuses outside the open list
 * (draft, cancelled, written_off, paid) are not expected here, but are skipped anyway.
 */
export function buildPriorDebts(rows: any[], monthStart: string): PriorDebtTenant[] {
  const open = new Set(["pending", "partial", "overdue", "verifying"]);
  const map = new Map<string, PriorDebtTenant>();
  for (const inv of rows ?? []) {
    if (!open.has(String(inv.status))) continue;
    if (String(inv.start_date ?? "") >= monthStart) continue;
    const outstanding = getChainOwnOutstanding({
      id: String(inv.id),
      total_amount: inv.total_amount,
      paid_amount: inv.paid_amount,
      carry_forward_amount: inv.carry_forward_amount,
    } as any);
    if (outstanding <= 0) continue;
    const tenant = one<any>(inv.tenants);
    const room = one<any>(inv.rooms);
    const building = one<any>(room?.buildings);
    const key = String(inv.tenant_id ?? `room:${inv.room_id}`);
    let g = map.get(key);
    if (!g) {
      g = {
        tenantId: key,
        tenantName: tenant?.full_name ?? "ไม่มีผู้เช่า",
        roomNumber: room?.room_number ?? "-",
        buildingName: building?.name ?? "",
        movedOut: tenant?.status === "inactive",
        total: 0,
        verifyingTotal: 0,
        invoices: [],
      };
      map.set(key, g);
    }
    g.total += outstanding;
    if (inv.status === "verifying") g.verifyingTotal += outstanding;
    g.invoices.push({ id: String(inv.id), start_date: String(inv.start_date), status: inv.status, outstanding, raw: inv });
  }
  const out = Array.from(map.values());
  for (const g of out) g.invoices.sort((a, b) => a.start_date.localeCompare(b.start_date));
  return out.sort((a, b) => b.total - a.total);
}
