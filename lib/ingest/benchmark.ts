import "server-only";
import { addDays, toYmd } from "../calendar/dates";
import type { Db, Queryable } from "../db/client";
import type { MarketstackClient } from "../providers/marketstack/client";
import { claimIngest, releaseIngest } from "./lock";
import { FetchTracker, getRefreshEntry } from "./refresh-log";
import { upsertRows } from "./upsert";

/** An ETF that tracks the S&P 500. Index data itself needs a paid Marketstack plan. */
export const BENCHMARK_SYMBOL = "SPY";
const REFRESH_KEY = `eod:${BENCHMARK_SYMBOL}`;
const LOCK_KEY = "benchmark";
/** Beta barely changes in a week, and each refresh uses one of the month's Marketstack requests. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const FAILURE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export async function benchmarkDue(q: Queryable, now: Date): Promise<boolean> {
  const entry = await getRefreshEntry(q, "marketstack", REFRESH_KEY);
  if (!entry) return true;
  const age = now.getTime() - Date.parse(entry.last_fetched_at);
  return age > (entry.status === "ok" ? MAX_AGE_MS : FAILURE_COOLDOWN_MS);
}

/** A year of closes the first time; after that, only the days since the last stored bar. */
export async function refreshBenchmark(deps: { db: Db; marketstack: MarketstackClient; historyDays?: number; now?: () => Date }): Promise<"refreshed" | "busy"> {
  const now = deps.now ?? (() => new Date());
  const { db } = deps;
  if (!(await claimIngest(db, LOCK_KEY, now()))) return "busy";
  const tracker = new FetchTracker(now);
  try {
    const [row] = await db.query<{ d: string | null }>("select max(date) as d from benchmark_bars where symbol = $1", [BENCHMARK_SYMBOL]);
    const to = toYmd(now());
    const from = row?.d ? addDays(row.d, 1) : addDays(to, -(deps.historyDays ?? 365));
    const res = await tracker.track("marketstack", REFRESH_KEY, () => deps.marketstack.getEod(BENCHMARK_SYMBOL, from, to));
    await upsertRows(
      db,
      { table: "benchmark_bars", columns: ["symbol", "date", "close", "adj_close", "source"], conflict: ["symbol", "date"] },
      res.bars.map((b) => [BENCHMARK_SYMBOL, b.date, b.close, b.adjClose, res.source]),
    );
    await tracker.flush(db);
    await releaseIngest(db, LOCK_KEY, now(), { status: "ok" });
    return "refreshed";
  } catch (e) {
    await tracker.flush(db).catch(() => undefined);
    await releaseIngest(db, LOCK_KEY, now(), { status: "error", error: e instanceof Error ? e.message : String(e) }).catch(() => undefined);
    throw e;
  }
}
