"use client";

import Link from "next/link";
import { useState } from "react";
import type { CompsData } from "@/lib/data/comps";
import { COLUMN_LABELS, compsCell, formatColumn, nextSort, sortCompanies, type CompsSort } from "@/lib/ui/comps-columns";
import { companyName } from "@/lib/ui/format";

/** The comps table. Clicking a column header reorders the companies by it; the peer median stays last. */
export function CompsTable({ data }: { data: CompsData }) {
  const [sort, setSort] = useState<CompsSort | null>(null);
  const rows = sortCompanies([data.target, ...data.peers], sort);

  return (
    <div className="-mx-4 overflow-x-auto sm:-mx-5">
      <table className="w-full min-w-[640px] border-collapse text-right text-sm tabular-nums">
        <thead>
          <tr className="border-b border-line text-xs text-muted">
            <th className="sticky left-0 bg-surface px-4 py-2 text-left font-normal sm:px-5">Company</th>
            {data.columns.map((k) => {
              const active = sort?.key === k;
              return (
                <th key={k} aria-sort={active ? (sort.direction === "desc" ? "descending" : "ascending") : "none"} className="px-3 py-2 font-normal" title={COLUMN_LABELS[k].title}>
                  <button type="button" onClick={() => setSort((s) => nextSort(s, k))} className={`whitespace-nowrap hover:text-accent ${active ? "font-medium text-ink" : ""}`}>
                    {COLUMN_LABELS[k].label}
                    {active && <span className="ml-1 text-accent">{sort.direction === "desc" ? "↓" : "↑"}</span>}
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const isTarget = row.ticker === data.target.ticker;
            return (
              <tr key={row.ticker} className={`border-b border-line ${isTarget ? "bg-subtle font-medium" : ""}`}>
                <th scope="row" className={`sticky left-0 px-4 py-2 text-left font-normal sm:px-5 ${isTarget ? "bg-subtle" : "bg-surface"}`}>
                  {isTarget ? (
                    <span className="font-semibold text-ink">{row.ticker}</span>
                  ) : (
                    <Link href={`/stock/${row.ticker}`} className="font-semibold text-ink hover:text-accent">
                      {row.ticker}
                    </Link>
                  )}
                  <span className="ml-2 text-xs text-muted">{isTarget ? "This company" : companyName(row.name)}</span>
                </th>
                {data.columns.map((k) => {
                  const c = compsCell(row, k);
                  return (
                    <td key={k} title={c.title} className={`px-3 py-2 ${c.text === "—" ? "text-faint" : "text-ink"}`}>
                      {c.text}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          <tr className="text-muted">
            <th scope="row" className="sticky left-0 bg-surface px-4 py-2 text-left text-xs font-normal uppercase tracking-wide sm:px-5">
              Peer median
            </th>
            {data.columns.map((k) => (
              <td key={k} className="px-3 py-2">
                {formatColumn(k, data.medians[k])}
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  );
}
