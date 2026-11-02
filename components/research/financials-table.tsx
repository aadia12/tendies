"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import { MetricChart } from "@/components/research/metric-chart";
import { ToggleGroup } from "@/components/ui/controls";
import type { FullFinancials } from "@/lib/data/financials";
import { formatDate, formatMetric, METRIC_HELP, metricLabel, periodLabel } from "@/lib/ui/format";

type View = "quarters" | "annual";

/** The full financials: click any metric to see it as a line over the periods shown. */
export function FinancialsExplorer({ data, isBank, initialMetric }: { data: FullFinancials; isBank: boolean; initialMetric: string | null }) {
  const [view, setView] = useState<View>(data.quarters.length > 0 ? "quarters" : "annual");
  const all = data.groups.flatMap((g) => g.metrics);
  const [selected, setSelected] = useState(initialMetric && all.includes(initialMetric) ? initialMetric : (all[0] ?? "revenue"));
  const periods = view === "quarters" ? data.quarters : data.annual;
  const label = (m: string) => (isBank && m === "revenue" ? "Total revenue" : metricLabel(m));
  const anyDerived = periods.some((p) => p.derived.length > 0);

  // Newest periods are on the right, so start there on narrow screens.
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (scroller.current) scroller.current.scrollLeft = scroller.current.scrollWidth;
  }, [view]);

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
        <span className="text-xs text-muted">{data.unit}</span>
      </div>

      {periods.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted">
          {view === "annual" ? "No annual report filed yet." : "No quarterly reports filed yet."}
        </p>
      ) : (
        <>
          <div className="mb-4 border border-line p-3">
            <p className="text-sm font-medium text-ink">{label(selected)}</p>
            {METRIC_HELP[selected] && <p className="mt-0.5 text-xs text-muted">{METRIC_HELP[selected]}</p>}
            <div className="mt-2">
              <MetricChart metric={selected} periods={periods} />
            </div>
          </div>

          <div ref={scroller} className="-mx-4 overflow-x-auto sm:-mx-5">
            <table className="w-full min-w-[640px] border-collapse text-right text-sm tabular-nums">
              <thead>
                <tr className="border-b border-line">
                  <th className="sticky left-0 z-10 bg-surface px-4 py-2 text-left text-xs font-normal text-muted sm:px-5">Click a row to chart it</th>
                  {periods.map((p) => (
                    <th key={`${p.fiscalYear}${p.fiscalPeriod}`} className="whitespace-nowrap px-3 py-2 align-bottom font-normal">
                      <div className="text-xs font-semibold text-ink">{periodLabel(p.fiscalYear, p.fiscalPeriod)}</div>
                      <div className="text-[11px] text-muted">{p.periodEnd ? formatDate(p.periodEnd) : "Not reported"}</div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.groups.map((g) => (
                  <Fragment key={g.title}>
                    <tr className="border-b border-line">
                      <th scope="rowgroup" className="sticky left-0 z-10 bg-subtle px-4 py-1.5 text-left text-xs font-semibold text-ink sm:px-5">
                        {g.title}
                      </th>
                      <td colSpan={periods.length} className="bg-subtle" />
                    </tr>
                    {g.metrics.map((m) => {
                      const isSelected = m === selected;
                      return (
                        <tr key={m} onClick={() => setSelected(m)} className={`cursor-pointer border-b border-line ${isSelected ? "bg-subtle" : "hover:bg-subtle"}`}>
                          <th scope="row" className={`sticky left-0 z-10 whitespace-nowrap px-4 py-2 text-left font-normal sm:px-5 ${isSelected ? "bg-subtle font-medium text-accent" : "bg-surface text-body"}`}>
                            <button type="button" onClick={() => setSelected(m)} className="text-left hover:text-accent">
                              {label(m)}
                            </button>
                          </th>
                          {periods.map((p) => {
                            const v = p.values[m] ?? null;
                            return (
                              <td key={`${p.fiscalYear}${p.fiscalPeriod}`} className={`px-3 py-2 ${v == null ? "text-faint" : "text-ink"}`}>
                                {formatMetric(m, v)}
                                {p.derived.includes(m) && <sup className="ml-0.5 text-muted" title="Calculated from other reported figures">†</sup>}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {anyDerived && (
        <p className="mt-3 text-xs text-muted">
          † Calculated from reported figures. Companies don&apos;t report some quarters on their own, so a fourth quarter is the full year minus the first three.
        </p>
      )}
      <p className="mt-1 text-xs text-muted">Source: SEC filings. — means not reported. Margins are calculated from the figures shown.</p>
    </div>
  );
}
