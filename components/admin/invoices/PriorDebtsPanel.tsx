"use client";

import { useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { formatMoney } from "@/lib/format";
import { formatPeriodLabel, normalizeInvoice } from "@/lib/invoice-utils";
import type { PriorDebtTenant } from "@/lib/prior-debts";
import { Badge } from "@/components/ui/Badge";
import { useInvoiceContext } from "./InvoiceContext";

/** Who still owes from billing periods before the month on screen. Read-only. */
export function PriorDebtsPanel({ selectedMonth, tenants }: { selectedMonth: string; tenants: PriorDebtTenant[] }) {
  const { openInvoice } = useInvoiceContext();
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  if (tenants.length === 0) return null;
  const grand = tenants.reduce((s, t) => s + t.total, 0);

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="rounded-card border border-warning-200 bg-warning-50 shadow-float">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
      >
        <div>
          <p className="text-sm font-semibold text-warning-900">
            ค้างชำระจากเดือนก่อน {tenants.length} ราย
          </p>
          <p className="text-xs text-warning-900/80">ก่อนเดือน {formatPeriodLabel(`${selectedMonth}-01`)}</p>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-base font-bold text-warning-900">฿{formatMoney(grand)}</span>
          {open ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
        </div>
      </button>
      {open && (
        <div className="space-y-2 border-t border-warning-200 bg-white p-3">
          {tenants.map((t) => (
            <div key={t.tenantId} className="rounded-control border border-slate-200">
              <button
                type="button"
                onClick={() => toggle(t.tenantId)}
                className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left"
              >
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-900">
                    ห้อง {t.roomNumber} · {t.tenantName}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    {t.movedOut && <Badge variant="default">ย้ายออกแล้ว</Badge>}
                    {t.verifyingTotal > 0 && (
                      <Badge variant="warning">รอตรวจสลิป ฿{formatMoney(t.verifyingTotal)}</Badge>
                    )}
                    <span className="text-xs text-slate-500">
                      {t.invoices.map((i) => formatPeriodLabel(i.start_date)).join(", ")}
                    </span>
                  </div>
                </div>
                <span className="shrink-0 text-sm font-bold text-danger-700">฿{formatMoney(t.total)}</span>
              </button>
              {expanded.has(t.tenantId) && (
                <div className="space-y-1 border-t border-slate-100 bg-slate-50 p-2">
                  {t.invoices.map((i) => (
                    <button
                      type="button"
                      key={i.id}
                      onClick={() => openInvoice(normalizeInvoice(i.raw))}
                      className="flex w-full items-center justify-between rounded-control bg-white px-3 py-2 text-xs hover:bg-primary-50"
                    >
                      <span className="text-slate-700">
                        งวด {formatPeriodLabel(i.start_date)}
                        {i.status === "verifying" && " · รอตรวจสลิป"}
                        {i.status === "partial" && " · ชำระบางส่วน"}
                      </span>
                      <span className="font-semibold text-danger-700">ค้าง ฿{formatMoney(i.outstanding)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
