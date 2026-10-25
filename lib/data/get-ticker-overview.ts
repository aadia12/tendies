import "server-only";
import { after } from "next/server";
import { getDb } from "../db";
import { getEnv } from "../env";
import { ingestTicker, type IngestDeps } from "../ingest/ingest-ticker";
import { waitForIngest } from "../ingest/lock";
import { logger } from "../log";
import { getEdgarClient } from "../providers/edgar/client";
import { getMarketstackClient } from "../providers/marketstack/client";
import { checkFreshness } from "./freshness";
import { readOverview, type OverviewData } from "./read-overview";

const log = logger("data");

export type TickerOverview =
  | ({ ticker: string; status: "fresh" | "stale-refreshing" | "ingested"; warnings: string[] } & OverviewData)
  | { ticker: string; status: "unsupported"; reason: string; detail: string }
  | { ticker: string; status: "not_found"; detail: string };

export interface OverviewDeps extends IngestDeps {
  /** Runs work after the response is sent. Defaults to Next's `after()`. */
  schedule?: (task: () => Promise<unknown>) => void;
}

/**
 * Everything a research page needs, from the database.
 * - Never-seen ticker: ingests synchronously (the only time a user waits on providers).
 * - Past its lazy-refresh threshold: returns cached data now and refreshes in the background.
 * - Otherwise: pure database read, no provider calls.
 */
export async function getTickerOverview(rawTicker: string, deps?: OverviewDeps): Promise<TickerOverview> {
  const d = deps ?? (await defaultDeps());
  const ticker = rawTicker.trim().toUpperCase();
  const now = d.now ?? (() => new Date());
  const historyDays = d.historyDays ?? 365;

  let data = await readOverview(d.db, ticker);
  if (!data) {
    const result = await ingestTicker(ticker, d);
    if (result.status === "unsupported") return { ticker, status: "unsupported", reason: result.reason, detail: result.detail };
    if (result.status === "not_found") return { ticker, status: "not_found", detail: result.detail };
    if (result.status === "busy") await waitForIngest(d.db, ticker);
    data = await readOverview(d.db, ticker);
    if (!data) throw new Error(`Ingest of ${ticker} finished but no data was stored`);
    return { ticker, status: "ingested", warnings: result.status === "ok" ? result.warnings : [], ...data };
  }

  const freshness = await checkFreshness(d.db, ticker, data.company.ipoDate, now(), historyDays);
  if (!freshness.stale) return { ticker, status: "fresh", warnings: [], ...data };

  const schedule = d.schedule ?? after;
  schedule(async () => {
    try {
      const result = await ingestTicker(ticker, d);
      log.info("background refresh", { ticker, status: result.status });
    } catch (e) {
      log.error("background refresh failed", { ticker, error: e instanceof Error ? e.message : String(e) });
    }
  });
  return { ticker, status: "stale-refreshing", warnings: [], ...data };
}

async function defaultDeps(): Promise<OverviewDeps> {
  const db = await getDb();
  return {
    db,
    edgar: getEdgarClient(),
    marketstack: getMarketstackClient(db),
    historyDays: getEnv().MARKETSTACK_HISTORY_DAYS,
  };
}
