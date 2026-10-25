import "server-only";
import type { Queryable } from "../db/client";
import { planPriceFetch } from "../ingest/prices";
import { getRefreshEntry } from "../ingest/refresh-log";

/** Lazy-refresh thresholds from docs/spec.md ("Refresh rules and cache policy"). */
export const FILINGS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface Freshness {
  pricesStale: boolean;
  filingsStale: boolean;
  stale: boolean;
}

/**
 * Prices are stale when a newer session's bar should exist (1 trading day), using the same rule
 * ingestion uses to decide on a Marketstack call, so a stale flag always means a real refresh.
 * Filings and events are stale 24h after the last submissions fetch.
 */
export async function checkFreshness(
  q: Queryable,
  ticker: string,
  ipoDate: string | null,
  now: Date,
  historyDays: number,
): Promise<Freshness> {
  const [plan, submissions] = await Promise.all([
    planPriceFetch(q, ticker, now, historyDays, ipoDate),
    getRefreshEntry(q, "edgar", `submissions:${ticker}`),
  ]);
  const pricesStale = plan.fetch;
  const filingsStale = !submissions || now.getTime() - Date.parse(submissions.last_fetched_at) > FILINGS_MAX_AGE_MS;
  return { pricesStale, filingsStale, stale: pricesStale || filingsStale };
}
