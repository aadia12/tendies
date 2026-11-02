"use client";

import { useState } from "react";
import { ToggleGroup } from "@/components/ui/controls";
import type { EventItem } from "@/lib/data/read-overview";
import { EVENT_TYPE_LABELS, formatDate } from "@/lib/ui/format";

type Filter = "all" | "earnings" | "8k" | "periodic_filing" | "insider";
const FILTERS: { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "earnings", label: "Earnings" },
  { value: "8k", label: "8-K" },
  { value: "periodic_filing", label: "10-K / 10-Q" },
  { value: "insider", label: "Insider" },
];

/** Latest filing-driven events. v1 has no licensed news feed, so "news" means SEC filings. */
export function FilingsList({ events }: { events: EventItem[] }) {
  const [filter, setFilter] = useState<Filter>("all");
  const shown = filter === "all" ? events : events.filter((e) => e.type === filter);

  return (
    <div>
      <div className="mb-2">
        <ToggleGroup label="Filter filings" options={FILTERS} isOn={(v) => v === filter} onToggle={setFilter} />
      </div>
      {shown.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted">No recent filings of this type.</p>
      ) : (
        <ul className="divide-y divide-line">
          {shown.map((e) => (
            <li key={e.id} className="grid grid-cols-[6.5rem_1fr] gap-x-3 gap-y-0.5 py-2.5 sm:grid-cols-[7rem_7rem_1fr_auto]">
              <span className="text-xs tabular-nums text-muted sm:text-sm">{formatDate(e.date)}</span>
              <span className="text-xs text-muted sm:text-sm">{EVENT_TYPE_LABELS[e.type] ?? e.type}</span>
              <span className="col-span-2 text-sm text-ink sm:col-span-1">{e.title}</span>
              {e.sourceUrl ? (
                <a
                  href={e.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="col-span-2 text-xs text-accent hover:underline sm:col-span-1 sm:text-right"
                >
                  SEC.gov ↗
                </a>
              ) : (
                <span />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
