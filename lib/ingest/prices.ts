import "server-only";
import { addDays, toYmd } from "../calendar/dates";
import { eodAvailableAt, lastCompletedSession } from "../calendar/market";
import type { Queryable } from "../db/client";
import type { PriceBar } from "../providers/marketstack/types";
import { getRefreshEntry } from "./refresh-log";
import { upsertRows } from "./upsert";

export interface PricePlan {
  fetch: boolean;
  from: string;
  to: string;
  reason: string;
}

export async function lastBarDate(q: Queryable, ticker: string): Promise<string | null> {
  const [row] = await q.query<{ d: string | null }>("select max(date) as d from price_bars where ticker = $1", [ticker]);
  return row?.d ?? null;
}

/**
 * Decides whether to spend a Marketstack call. First fetch: the full history window in one call.
 * Later: only days after the last stored bar, and only once a newer session's bar is available.
 * A fetch that already ran after that availability time isn't repeated, even if it returned
 * nothing (holiday, vendor lag), so a quiet ticker can't burn the monthly budget.
 *
 * "Backfilled" means a full-history fetch (refresh_log marketstack/eod:<T>) has run and bars
 * exist. A comps peer that only has its latest close (eod-latest:<T>) still gets the backfill
 * the first time its own page is opened.
 */
export async function planPriceFetch(
  q: Queryable,
  ticker: string,
  now: Date,
  historyDays: number,
  ipoDate: string | null,
): Promise<PricePlan> {
  const to = toYmd(now);
  const [last, prior] = await Promise.all([lastBarDate(q, ticker), getRefreshEntry(q, "marketstack", `eod:${ticker}`)]);
  if (!last || !prior) {
    let from = addDays(to, -historyDays);
    if (ipoDate && ipoDate > from) from = ipoDate;
    return { fetch: true, from, to, reason: "backfill" };
  }
  const session = lastCompletedSession(now);
  if (last >= session) return { fetch: false, from: addDays(last, 1), to, reason: "current" };
  if (prior.status === "ok" && Date.parse(prior.last_fetched_at) >= eodAvailableAt(session).getTime()) {
    return { fetch: false, from: addDays(last, 1), to, reason: "already-fetched-for-session" };
  }
  return { fetch: true, from: addDays(last, 1), to, reason: "new-session" };
}

/**
 * Drops rows that don't belong to this listing. Ticker symbols get reused: Marketstack's SPCX was
 * "The SPAC and New Issue ETF" until SpaceX listed, so recent IPOs keep only bars from the IPO date.
 */
export function filterBars(bars: PriceBar[], ipoDate: string | null): PriceBar[] {
  return bars.filter((b) => !ipoDate || b.date >= ipoDate);
}

export async function upsertPriceBars(q: Queryable, ticker: string, bars: PriceBar[], source: string): Promise<number> {
  return upsertRows(
    q,
    {
      table: "price_bars",
      columns: ["ticker", "date", "open", "high", "low", "close", "adj_close", "volume", "currency", "source"],
      conflict: ["ticker", "date"],
    },
    bars.map((b) => [ticker, b.date, b.open, b.high, b.low, b.close, b.adjClose, b.volume, b.currency, source]),
  );
}
