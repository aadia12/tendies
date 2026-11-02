"use client";

import { useEffect, useState } from "react";
import { AI_DISCLAIMER } from "@/lib/disclaimer";
import type { EventSummary as Summary, EventSummaryResult } from "@/lib/ingest/event-summary";
import { formatDate } from "@/lib/ui/format";

const BUSY_RETRY_MS = 3000;
const MAX_BUSY_RETRIES = 10;

type State = { kind: "loading" } | { kind: "ready"; summary: Summary } | { kind: "unavailable"; detail: string };

/** Shows an event's saved summary, or asks the server to write it the first time it's opened. */
export function EventSummary({ eventId, initial }: { eventId: string; initial: Summary | null }) {
  const [state, setState] = useState<State>(initial ? { kind: "ready", summary: initial } : { kind: "loading" });

  useEffect(() => {
    if (initial) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function load(retries: number) {
      try {
        const res = await fetch(`/api/events/${eventId}/summary`, { method: "POST" });
        const result = (await res.json()) as EventSummaryResult;
        if (cancelled) return;
        if (result.status === "ready") setState({ kind: "ready", summary: result.summary });
        else if (result.status === "busy" && retries > 0) timer = setTimeout(() => void load(retries - 1), BUSY_RETRY_MS);
        else setState({ kind: "unavailable", detail: result.status === "unavailable" ? result.detail : "This summary isn't available." });
      } catch {
        if (!cancelled) setState({ kind: "unavailable", detail: "This summary isn't available right now." });
      }
    }
    void load(MAX_BUSY_RETRIES);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [eventId, initial]);

  if (state.kind === "loading") return <p className="mt-2 text-xs text-muted">Reading the filing…</p>;
  if (state.kind === "unavailable") return <p className="mt-2 text-xs text-muted">{state.detail}</p>;

  const { summary } = state;
  return (
    <div className="mt-2 border-l border-line pl-3">
      <p className="text-sm font-medium text-ink">{summary.headline}</p>
      <p className="mt-1 text-sm text-body">{summary.summary}</p>
      {summary.keyPoints.length > 0 && (
        <ul className="mt-2 list-disc space-y-1 pl-4 text-sm text-body">
          {summary.keyPoints.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-xs text-muted">
        AI summary of the filing, as of {formatDate(summary.generatedAt)}.
        {summary.partial && " The filing is long, so this covers only its first part."} {AI_DISCLAIMER}
      </p>
    </div>
  );
}
