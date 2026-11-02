import "server-only";
import { after } from "next/server";
import { manualPeerSource, type PeerSource } from "../comps/peer-sources";
import { getDb } from "../db";
import { getEnv } from "../env";
import { buildComps } from "../ingest/comps";
import { compsAnalysisDue, generateCompsAnalysis, readCompsAnalysis } from "../ingest/comps-analysis";
import { ingestTicker, type IngestDeps } from "../ingest/ingest-ticker";
import { waitForIngest } from "../ingest/lock";
import { getLlmClient, isLlmLive, type LlmClient } from "../llm/client";
import { compsAnalyzable } from "../llm/prompts/comps";
import { logger } from "../log";
import { getEdgarClient } from "../providers/edgar/client";
import { getMarketstackClient } from "../providers/marketstack/client";
import { compsBuildError, compsNeedsBuild, readComps, type CompsAnalysisView, type CompsData, type CompsView } from "./comps";
import { checkFreshness } from "./freshness";
import { readOverview, type OverviewData } from "./read-overview";

const log = logger("data");

export type TickerOverview =
  | ({ ticker: string; status: "fresh" | "stale-refreshing" | "ingested"; warnings: string[]; comps: CompsView } & OverviewData)
  | { ticker: string; status: "unsupported"; reason: string; detail: string }
  | { ticker: string; status: "not_found"; detail: string };

export interface OverviewDeps extends IngestDeps {
  /** Runs work after the response is sent. Defaults to Next's `after()`. */
  schedule?: (task: () => Promise<unknown>) => void;
  /** Where comp sets come from. Defaults to the hand-picked table. */
  peerSource?: PeerSource;
  /** Absent when live AI calls are off: pages still work, without AI text. */
  llm?: LlmClient;
}

/**
 * Everything a research page needs, from the database.
 * - Never-seen ticker: ingests synchronously (the only time a user waits on providers).
 * - Past its lazy-refresh threshold: returns cached data now and refreshes in the background.
 * - Otherwise: pure database read, no provider calls.
 * Comps always build in the background; the card shows "building" until they land.
 */
export async function getTickerOverview(rawTicker: string, deps?: OverviewDeps): Promise<TickerOverview> {
  const d = deps ?? (await defaultDeps());
  const ticker = rawTicker.trim().toUpperCase();
  const now = d.now ?? (() => new Date());
  const historyDays = d.historyDays ?? 365;
  const schedule = d.schedule ?? after;

  let data = await readOverview(d.db, ticker);
  if (!data) {
    const result = await ingestTicker(ticker, d);
    if (result.status === "unsupported") return { ticker, status: "unsupported", reason: result.reason, detail: result.detail };
    if (result.status === "not_found") return { ticker, status: "not_found", detail: result.detail };
    if (result.status === "busy") await waitForIngest(d.db, ticker);
    data = await readOverview(d.db, ticker);
    if (!data) throw new Error(`Ingest of ${ticker} finished but no data was stored`);
    const comps = await compsFor(ticker, data, d, now(), schedule);
    return { ticker, status: "ingested", warnings: result.status === "ok" ? result.warnings : [], comps, ...data };
  }

  const freshness = await checkFreshness(d.db, ticker, data.company.ipoDate, now(), historyDays);
  let refreshDone = Promise.resolve();
  if (freshness.stale) {
    refreshDone = new Promise((resolve) => {
      schedule(async () => {
        try {
          const result = await ingestTicker(ticker, d);
          log.info("background refresh", { ticker, status: result.status });
        } catch (e) {
          log.error("background refresh failed", { ticker, error: e instanceof Error ? e.message : String(e) });
        } finally {
          resolve();
        }
      });
    });
  }
  const comps = await compsFor(ticker, data, d, now(), schedule, refreshDone);
  return { ticker, status: freshness.stale ? "stale-refreshing" : "fresh", warnings: [], comps, ...data };
}

/** Reads the comps table and schedules a background build when one is due (stale-while-revalidate). */
async function compsFor(
  ticker: string,
  data: OverviewData,
  d: OverviewDeps,
  now: Date,
  schedule: (task: () => Promise<unknown>) => void,
  /** Settles when this request's background refresh of the ticker itself is finished. */
  refreshDone: Promise<void> = Promise.resolve(),
): Promise<CompsView> {
  const source = d.peerSource ?? manualPeerSource;
  const { company } = data;
  const { needed, hasPeerSet } = await compsNeedsBuild(
    d.db,
    ticker,
    { name: company.name, sicCode: company.sicCode, isBank: company.isBank },
    source,
    now,
  );
  if (!hasPeerSet) return { status: "no_peer_set" };

  const comps = await readComps(d.db, ticker, company.name, company.isBank);
  const analysisDue = !!d.llm && !!comps && (await compsAnalysisDue(d.db, ticker, comps, now));

  if (needed || analysisDue) {
    schedule(async () => {
      let buildRunningElsewhere = false;
      if (needed) {
        try {
          const result = await buildComps(ticker, { ...d, peerSource: source });
          log.info("comps build", { ticker, status: result.status });
          buildRunningElsewhere = result.status === "busy";
        } catch (e) {
          log.error("comps build failed", { ticker, error: e instanceof Error ? e.message : String(e) });
        }
      }
      // Page polling can start this task mid-build, and mid-refresh figures would waste a paid call.
      // The task that owns the build writes the analysis when it finishes.
      if (d.llm && !buildRunningElsewhere) {
        try {
          await refreshDone;
          await generateCompsAnalysis(ticker, company, { db: d.db, llm: d.llm, now: d.now });
        } catch (e) {
          log.warn("comps analysis failed", { ticker, error: e instanceof Error ? e.message : String(e) });
        }
      }
    });
  }

  if (comps) return { status: "ready", refreshing: needed, data: comps, analysis: await analysisView(d, ticker, comps, analysisDue) };
  const error = await compsBuildError(d.db, ticker);
  return error ? { status: "error", detail: error } : { status: "building" };
}

async function analysisView(d: OverviewDeps, ticker: string, comps: CompsData, due: boolean): Promise<CompsAnalysisView> {
  const analysis = await readCompsAnalysis(d.db, ticker);
  if (analysis) return { status: "ready", analysis };
  if (!compsAnalyzable(comps)) return { status: "insufficient_data" };
  return due ? { status: "pending" } : { status: "unavailable" };
}

async function defaultDeps(): Promise<OverviewDeps> {
  const db = await getDb();
  return {
    db,
    edgar: getEdgarClient(),
    marketstack: getMarketstackClient(db),
    historyDays: getEnv().MARKETSTACK_HISTORY_DAYS,
    llm: isLlmLive() ? getLlmClient(db) : undefined,
  };
}
