"use client";

import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase-client";
import { buildPriorDebts } from "@/lib/prior-debts";

/** Open invoices from billing periods before `selectedMonth`, grouped by tenant. Display only. */
export function usePriorDebts(selectedMonth: string, refreshKey: unknown) {
  const [rows, setRows] = useState<any[]>([]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data } = await createClient().auth.getSession();
        const token = data.session?.access_token;
        if (!token) return;
        const res = await fetch("/api/admin/invoices/actions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ action: "get_overdue_invoices" }),
        });
        const json = await res.json().catch(() => ({}));
        if (!cancelled && res.ok) setRows(json.invoices ?? []);
      } catch {
        /* informational: stay silent on failure */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);
  const tenants = useMemo(() => buildPriorDebts(rows, `${selectedMonth}-01`), [rows, selectedMonth]);
  const byTenantId = useMemo(() => new Map(tenants.map((t) => [t.tenantId, t])), [tenants]);
  return { tenants, byTenantId };
}
