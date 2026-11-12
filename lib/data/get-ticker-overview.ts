import "server-only";
import { after } from "next/server";
import { manualPeerSource, type PeerSource } from "../comps/peer-sources";
import { getDb } from "../db";
import { getEnv } from "../env";
import { buildComps, compsLockKey } from "../ingest/comps";
import { benchmarkDue, refreshBenchmark } from "../ingest/benchmark";
import { aboutLockKey, aboutSummaryDue, generateAboutSummary, readAboutSummary } from "../ingest/about-summary";
import { bullBearDue, generateBullBear, readBullBear, type BullBear } from "../ingest/bull-bear";
import { businessMetricsDue, businessMetricsLockKey, generateBusinessMetrics, readBusinessMetrics, type BusinessMetrics } from "../ingest/business-metrics";
import { compsAnalysisDue, compsAnalysisLockKey, generateCompsAnalysis, readCompsAnalysis } from "../ingest/comps-analysis";
import { ingestTicker, type IngestDeps } from "../ingest/ingest-ticker";
import { createLlmPeerSource } from "../ingest/peer-picker";
import { generatePriceMoves, priceMovesDue, priceMovesLockKey } from "../ingest/price-moves";
import { defaultResearchSearch } from "../ingest/web-search";
import { waitForIngest } from "../ingest/lock";
import { getLlmClient, isLlmLive, type LlmClient } from "../llm/client";
import { aiCovered } from "../coverage";
import { compsAnalyzable } from "../llm/prompts/comps";
import { logger } from "../log";
import { getEdgarClient } from "../providers/edgar/client";
import { getMarketstackClient } from "../providers/marketstack/client";
import { compsBuildError, compsNeedsBuild, readComps, type CompsAnalysisView, type CompsData, type CompsView } from "./comps";
import type { RiskMeasures } from "../financials/risk";
import { checkFreshness } from "./freshness";
import { readRisk } from "./risk";
import { readOverview, type OverviewData } from "./read-overview";

const log = logger("data");

/** Roughly what a job reserves against the monthly budget before it runs. */
const SHORT_TEXT_RESERVE_USD = 0.05;
const RESEARCH_RESERVE_USD = 0.3;
const MOVES_RESERVE_USD = 0.1;

export type AboutAiView = { status: "ready"; description: string; generatedAt: string } | { status: "pending" } | { status: "unavailable" };
export type BusinessMetricsView = { status: "ready"; data: BusinessMetrics } | { status: "pending" } | { status: "unavailable" };

export type BullBearView = { status: "ready"; data: BullBear; refreshing: boolean } | { status: "pending" } | { status: "unavailable" } | { status: "not_covered" };

interface AiExtras {
  aboutAi: AboutAiView;
  businessMetrics: BusinessMetricsView;
}

export interface OverviewOptions {
  /** Web research is the most expensive AI text, so only the pages that show it ask for it. */
  writeBullBear?: boolean;
  /** Looking into big price moves is web research too, and only the chart shows it. */
  writePriceMoves?: boolean;
  /** Keeps the market's closes current, which uses a Marketstack request. Only the sliders need it. */
  refreshMarketPrices?: boolean;
}

export type TickerOverview =
  | ({
      ticker: string;
      status: "fresh" | "stale-refreshing" | "ingested";
      /** Whether this ticker gets new AI text (S&P 500 plus the test tickers). */
      aiCovered: boolean;
      warnings: string[];
      comps: CompsView;
      bullBear: BullBearView;
      risk: RiskMeasures;
      marketPricesLoading: boolean;
      priceMovesPending: boolean;
    } & AiExtras &
      OverviewData)
  | { ticker: string; status: "unsupported"; reason: string; detail: string }
  | { ticker: string; status: "not_found"; detail: string };

export interface OverviewDeps extends IngestDeps {
  /** Runs work after the response is sent. Defaults to Next's `after()`. */
  schedule?: (task: () => Promise<unknown>) => void;
  /** Where comp sets come from. Defaults to the AI picker when AI is on, else the hand-picked table. */
  peerSource?: PeerSource;
  /** Absent when live AI calls are off: pages still work, without AI text. */
  llm?: LlmClient;
  /** Which tickers get new AI text. Defaults to lib/coverage (S&P 500 plus the test tickers). */
  aiCovered?: (ticker: string) => boolean;
}

/**
 * Everything a research page needs, from the database.
 * - Never-seen ticker: ingests synchronously (the only time a user waits on providers).
 * - Past its lazy-refresh threshold: returns cached data now and refreshes in the background.
 * - Otherwise: pure database read, no provider calls.
 * Comps always build in the background; the card shows "building" until they land.
 */
export async function getTickerOverview(rawTicker: string, deps?: OverviewDeps, options: OverviewOptions = {}): Promise<TickerOverview> {
  const base = deps ?? (await defaultOverviewDeps());
  const ticker = rawTicker.trim().toUpperCase();
  // Outside AI coverage, every job runs as if AI were off: nothing new is paid for, and text
  // already written stays readable.
  const covered = (base.aiCovered ?? aiCovered)(ticker);
  const d: OverviewDeps = covered ? base : { ...base, llm: undefined };
  const notCovered = <V extends { status: string }>(view: V, when: V["status"]): V | { status: "not_covered" } =>
    !covered && view.status === when ? { status: "not_covered" } : view;
  const now = d.now ?? (() => new Date());
  const historyDays = d.historyDays ?? 365;
  const runAfterResponse = d.schedule ?? after;
  // Tracked so the bull and bear research can wait for everything scheduled before it.
  const earlier: Promise<void>[] = [];
  const schedule = (task: () => Promise<unknown>) => {
    earlier.push(
      new Promise((resolve) => {
        runAfterResponse(async () => {
          try {
            await task();
          } finally {
            resolve();
          }
        });
      }),
    );
  };

  let data = await readOverview(d.db, ticker);
  if (!data) {
    const result = await ingestTicker(ticker, d);
    if (result.status === "unsupported") return { ticker, status: "unsupported", reason: result.reason, detail: result.detail };
    if (result.status === "not_found") return { ticker, status: "not_found", detail: result.detail };
    if (result.status === "busy") await waitForIngest(d.db, ticker);
    data = await readOverview(d.db, ticker);
    if (!data) throw new Error(`Ingest of ${ticker} finished but no data was stored`);
    const comps = await compsFor(ticker, data, d, now(), schedule);
    const extras = await aiExtrasFor(ticker, data, d, now(), schedule);
    const risk = await riskFor(ticker, d, now(), schedule, options);
    const priceMovesPending = await priceMovesFor(ticker, data, d, now(), schedule, options);
    const bullBear = await bullBearFor(ticker, data, d, now(), runAfterResponse, options, earlier);
    return {
      ticker,
      status: "ingested",
      aiCovered: covered,
      warnings: result.status === "ok" ? result.warnings : [],
      comps: notCovered(comps, "no_peer_set"),
      bullBear: notCovered(bullBear, "unavailable"),
      ...risk,
      priceMovesPending,
      ...extras,
      ...data,
    };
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
  const extras = await aiExtrasFor(ticker, data, d, now(), schedule, refreshDone);
  const risk = await riskFor(ticker, d, now(), schedule, options);
  const priceMovesPending = await priceMovesFor(ticker, data, d, now(), schedule, options, refreshDone);
  const bullBear = await bullBearFor(ticker, data, d, now(), runAfterResponse, options, earlier);
  return {
    ticker,
    status: freshness.stale ? "stale-refreshing" : "fresh",
    aiCovered: covered,
    warnings: [],
    comps: notCovered(comps, "no_peer_set"),
    bullBear: notCovered(bullBear, "unavailable"),
    ...risk,
    priceMovesPending,
    ...extras,
    ...data,
  };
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
  const source = d.peerSource ?? (d.llm ? createLlmPeerSource({ db: d.db, llm: d.llm, now: d.now }) : manualPeerSource);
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
  const analysisDue = !!d.llm && !!comps && (await d.llm.hasBudgetFor(SHORT_TEXT_RESERVE_USD)) && (await compsAnalysisDue(d.db, ticker, comps, now));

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

/** The plain-English description and business metrics: read what's stored, and write what's due in the background. */
async function aiExtrasFor(
  ticker: string,
  data: OverviewData,
  d: OverviewDeps,
  now: Date,
  schedule: (task: () => Promise<unknown>) => void,
  refreshDone: Promise<void> = Promise.resolve(),
): Promise<AiExtras> {
  const { llm } = d;
  const name = data.company.name;
  const canSpend = !!llm && (await llm.hasBudgetFor(SHORT_TEXT_RESERVE_USD));
  const aboutDue = canSpend && (await aboutSummaryDue(d.db, ticker, now));
  const metricsDue = canSpend && (await businessMetricsDue(d.db, ticker, now));

  if (llm && (aboutDue || metricsDue)) {
    schedule(async () => {
      await refreshDone;
      const jobs = [
        { job: "about", run: () => generateAboutSummary(ticker, name, { db: d.db, llm, now: d.now }) },
        { job: "business metrics", run: () => generateBusinessMetrics(ticker, name, { db: d.db, edgar: d.edgar, llm, now: d.now }) },
      ];
      for (const { job, run } of jobs) {
        try {
          await run();
        } catch (e) {
          log.warn("AI job failed", { ticker, job, error: e instanceof Error ? e.message : String(e) });
        }
      }
    });
  }

  const about = await readAboutSummary(d.db, ticker);
  const metrics = await readBusinessMetrics(d.db, ticker);
  return {
    aboutAi: about ? { status: "ready", ...about } : aboutDue ? { status: "pending" } : { status: "unavailable" },
    businessMetrics: metrics ? { status: "ready", data: metrics } : metricsDue ? { status: "pending" } : { status: "unavailable" },
  };
}

/** Beta and volatility from stored closes, keeping the market's closes current in the background. */
async function riskFor(ticker: string, d: OverviewDeps, now: Date, schedule: (task: () => Promise<unknown>) => void, options: OverviewOptions): Promise<{ risk: RiskMeasures; marketPricesLoading: boolean }> {
  const due = !!options.refreshMarketPrices && (await benchmarkDue(d.db, now));
  if (due) {
    schedule(async () => {
      try {
        await refreshBenchmark({ db: d.db, marketstack: d.marketstack, historyDays: d.historyDays, now: d.now });
      } catch (e) {
        log.warn("benchmark refresh failed", { error: e instanceof Error ? e.message : String(e) });
      }
    });
  }
  const risk = await readRisk(d.db, ticker);
  return { risk, marketPricesLoading: due && risk.marketVolatility == null };
}

/** Looks into new big moves in the background. The chart shows at once, and its markers join it when this lands. */
async function priceMovesFor(
  ticker: string,
  data: OverviewData,
  d: OverviewDeps,
  now: Date,
  schedule: (task: () => Promise<unknown>) => void,
  options: OverviewOptions,
  refreshDone: Promise<void> = Promise.resolve(),
): Promise<boolean> {
  const { llm } = d;
  const due = !!llm && !!options.writePriceMoves && (await llm.hasBudgetFor(MOVES_RESERVE_USD)) && (await priceMovesDue(d.db, ticker, now));
  if (llm && due) {
    schedule(async () => {
      await refreshDone;
      await waitForIngest(d.db, ticker);
      try {
        await generatePriceMoves(ticker, data.company.name, { db: d.db, llm, now: d.now });
      } catch (e) {
        log.warn("price move research failed", { ticker, error: e instanceof Error ? e.message : String(e) });
      }
    });
  }
  return due;
}

/**
 * The bull and bear research goes last, so the page fills in from top to bottom. It waits for this
 * request's work and for jobs other requests started, including any refresh that could land a new
 * filing and mean paying for the research twice. The waits time out, so a stuck job can't block it.
 */
async function bullBearFor(
  ticker: string,
  data: OverviewData,
  d: OverviewDeps,
  now: Date,
  schedule: (task: () => Promise<unknown>) => void,
  options: OverviewOptions,
  earlier: Promise<void>[],
): Promise<BullBearView> {
  const { llm } = d;
  const due = !!llm && !!options.writeBullBear && (await llm.hasBudgetFor(RESEARCH_RESERVE_USD)) && (await bullBearDue(d.db, ticker, now));
  if (llm && due) {
    const before = [...earlier];
    schedule(async () => {
      await Promise.all(before);
      for (const key of [ticker, compsLockKey(ticker), compsAnalysisLockKey(ticker), aboutLockKey(ticker), businessMetricsLockKey(ticker), priceMovesLockKey(ticker)]) await waitForIngest(d.db, key);
      try {
        await generateBullBear(ticker, { name: data.company.name, isBank: data.company.isBank }, { db: d.db, llm, now: d.now });
      } catch (e) {
        log.warn("bull and bear research failed", { ticker, error: e instanceof Error ? e.message : String(e) });
      }
    });
  }
  const saved = await readBullBear(d.db, ticker);
  if (saved) return { status: "ready", data: saved, refreshing: due };
  return due ? { status: "pending" } : { status: "unavailable" };
}

async function analysisView(d: OverviewDeps, ticker: string, comps: CompsData, due: boolean): Promise<CompsAnalysisView> {
  const analysis = await readCompsAnalysis(d.db, ticker);
  if (analysis) return { status: "ready", analysis };
  if (!compsAnalyzable(comps)) return { status: "insufficient_data" };
  return due ? { status: "pending" } : { status: "unavailable" };
}

export async function defaultOverviewDeps(): Promise<OverviewDeps> {
  const db = await getDb();
  return {
    db,
    edgar: getEdgarClient(),
    marketstack: getMarketstackClient(db),
    historyDays: getEnv().MARKETSTACK_HISTORY_DAYS,
    llm: isLlmLive() ? getLlmClient(db, { search: defaultResearchSearch() }) : undefined,
  };
}
