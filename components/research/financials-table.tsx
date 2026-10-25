"use client";

import { useState } from "react";
import { ToggleGroup } from "@/components/ui/controls";
import type { PeriodValues } from "@/lib/data/read-overview";
import { formatDate, formatMetric, metricLabel, periodLabel } from "@/lib/ui/format";

type View = "quarters" | "annual";

export function FinancialsTable({
  quarters,
  annual,
  metrics,
  isBank,
}: {
  quarters: PeriodValues[];
  annual: PeriodValues[];
  metrics: string[];
  isBank: boolean;
}) {
  const [view, setView] = useState<View>(quarters.length > 0 ? "quarters" : "annual");
  const periods = view === "quarters" ? quarters : annual;
  // Banks: "revenue" is total net revenue, so show it once under the bank label.
  const rows = isBank ? metrics.filter((m) => m !== "total_net_revenue") : metrics;
  const label = (m: string) => (isBank && m === "revenue" ? "Total net revenue" : metricLabel(m));
  const anyDerived = periods.some((p) => p.derived.length > 0);

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-3">
        <ToggleGroup
          label="Period"
          options={[
            { value: "quarters", label: "Quarterly" },
            { value: "annual", label: "Annual" },
          ]}
          isOn={(v) => v === view}
          onToggle={setView}
        />
        <span className="text-xs text-muted">USD</span>
      </div>

      {periods.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted">
          {view === "annual" ? "No annual report filed yet." : "No quarterly reports filed yet."}
        </p>
      ) : (
        <div className="-mx-4 overflow-x-auto sm:-mx-5">
          <table className="w-full min-w-[640px] border-collapse text-right text-sm tabular-nums">
            <thead>
              <tr className="border-b border-line">
                <th className="sticky left-0 bg-surface px-4 py-2 text-left font-normal sm:px-5" />
                {periods.map((p) => (
                  <th key={`${p.fiscalYear}${p.fiscalPeriod}`} className="px-3 py-2 align-bottom font-normal">
                    <div className="text-xs font-semibold text-ink">{periodLabel(p.fiscalYear, p.fiscalPeriod)}</div>
                    <div className="text-[11px] text-muted">{p.periodEnd ? formatDate(p.periodEnd) : "Not reported"}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m} className="border-b border-line last:border-b-0">
                  <th scope="row" className="sticky left-0 bg-surface px-4 py-2 text-left font-normal text-body sm:px-5">
                    {label(m)}
                  </th>
                  {periods.map((p) => {
                    const v = p.values[m] ?? null;
                    const derived = p.derived.includes(m);
                    return (
                      <td key={`${p.fiscalYear}${p.fiscalPeriod}`} className={`px-3 py-2 ${v == null ? "text-faint" : "text-ink"}`}>
                        {formatMetric(m, v)}
                        {derived && <sup className="ml-0.5 text-muted" title="Derived">†</sup>}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {anyDerived && (
        <p className="mt-3 text-xs text-muted">
          † Derived from reported figures: fourth-quarter values are the full year minus Q1–Q3, and some quarterly
          cash-flow values are differences of year-to-date totals. Derived EPS is approximate.
        </p>
      )}
      <p className="mt-1 text-xs text-muted">Source: SEC EDGAR XBRL financial data. — means not reported.</p>
    </div>
  );
}
