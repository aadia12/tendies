import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Db } from "../../db/client";
import { getEnv } from "../../env";
import { logger } from "../../log";
import { MARKETSTACK_MONTHLY_LIMIT, reserveMarketstackCall, settleMarketstackCall } from "./budget";
import {
  EodResponseSchema,
  ErrorResponseSchema,
  type EodBatchResult,
  type EodResponse,
  type EodResult,
  type PriceBar,
} from "./types";

const log = logger("marketstack");

export const MARKETSTACK_BASE_URL = "https://api.marketstack.com/v2";
export const FIXTURES_DIR = path.join(process.cwd(), "fixtures", "marketstack");
/** Marketstack's max rows per request. */
export const MAX_ROWS_PER_CALL = 1000;

export interface MarketstackClient {
  readonly mode: "fixture" | "live";
  /** End-of-day bars for [from, to] inclusive (YYYY-MM-DD), ascending. One live call. */
  getEod(ticker: string, from: string, to: string): Promise<EodResult>;
  /** Several tickers in one HTTP call (rows across all symbols must fit in 1000). Each ticker uses one monthly request. */
  getEodBatch(tickers: string[], from: string, to: string): Promise<EodBatchResult>;
  /** The latest end-of-day bar for each ticker, in one HTTP call (/eod/latest). Each ticker uses one monthly request. Used for comps peers. */
  getLatestBatch(tickers: string[]): Promise<EodBatchResult>;
}

/** Fixture of one raw /eod/latest response covering every recorded comps peer. */
export const LATEST_FIXTURE = "_latest.json";

export class MarketstackError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "MarketstackError";
  }
}

/**
 * Tickers are stored as EDGAR writes them, with a dash before a share class (BRK-B). Marketstack
 * writes the class with a dot (BRK.B).
 */
export const toMarketstackSymbol = (ticker: string) => ticker.trim().toUpperCase().replace(/-/g, ".");
export const fromMarketstackSymbol = (symbol: string) => symbol.trim().toUpperCase().replace(/\./g, "-");

/** Path + non-secret params. The access key is added only at request time and never stored. */
export function eodEndpoint(tickers: string | string[], from: string, to: string): string {
  const symbols = (Array.isArray(tickers) ? tickers : [tickers]).map(toMarketstackSymbol).join(",");
  const qs = new URLSearchParams({ symbols, date_from: from, date_to: to, limit: String(MAX_ROWS_PER_CALL), sort: "ASC" });
  return `/eod?${qs.toString()}`;
}

export function eodLatestEndpoint(tickers: string[]): string {
  const qs = new URLSearchParams({ symbols: tickers.map(toMarketstackSymbol).join(","), limit: String(MAX_ROWS_PER_CALL) });
  return `/eod/latest?${qs.toString()}`;
}

/** Keep only each symbol's most recent bar. */
function latestOnly(map: Map<string, PriceBar[]>): Map<string, PriceBar[]> {
  return new Map([...map].map(([t, bars]) => [t, bars.length ? [bars[bars.length - 1]!] : []]));
}

/** Response rows -> bars per symbol, within [from, to], ascending. Rows without a real close are dropped: the vendor sometimes sends null or 0. */
export function toBarsBySymbol(res: EodResponse, from: string, to: string): Map<string, PriceBar[]> {
  const out = new Map<string, PriceBar[]>();
  for (const r of res.data) {
    const date = r.date.slice(0, 10);
    if (r.close == null || r.close <= 0 || date < from || date > to) continue;
    const symbol = fromMarketstackSymbol(r.symbol);
    const list = out.get(symbol) ?? [];
    list.push({
      date,
      open: r.open ?? null,
      high: r.high ?? null,
      low: r.low ?? null,
      close: r.close,
      adjClose: r.adj_close ?? null,
      volume: r.volume ?? null,
      currency: r.price_currency?.toUpperCase() ?? "USD",
    });
    out.set(symbol, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

function pick(map: Map<string, PriceBar[]>, tickers: string[]): Map<string, PriceBar[]> {
  return new Map(tickers.map((t) => [t.toUpperCase(), map.get(t.toUpperCase()) ?? []]));
}

// ---------------------------------------------------------------------------------------------
// Fixture mode (dev + tests): fixtures/marketstack/<TICKER>.json holds a raw /eod response.
// ---------------------------------------------------------------------------------------------

export function createFixtureMarketstackClient(dir: string = FIXTURES_DIR): MarketstackClient {
  async function load(ticker: string): Promise<Map<string, PriceBar[]>> {
    const file = path.join(dir, `${ticker.toUpperCase()}.json`);
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      throw new MarketstackError(
        `No Marketstack fixture for ${ticker} (${file}). Live calls need MARKETSTACK_LIVE=true.`,
        "fixture_missing",
      );
    }
    return toBarsBySymbol(EodResponseSchema.parse(JSON.parse(raw)), "0000-00-00", "9999-99-99");
  }

  const client: MarketstackClient = {
    mode: "fixture",
    async getEod(ticker, from, to) {
      const { barsByTicker, endpoint } = await client.getEodBatch([ticker], from, to);
      return { bars: barsByTicker.get(ticker.toUpperCase()) ?? [], source: "fixture", endpoint };
    },
    async getEodBatch(tickers, from, to) {
      const barsByTicker = new Map<string, PriceBar[]>();
      for (const t of tickers) {
        const bars = (await load(t)).get(t.toUpperCase()) ?? [];
        barsByTicker.set(t.toUpperCase(), bars.filter((b) => b.date >= from && b.date <= to));
      }
      return { barsByTicker, source: "fixture", endpoint: eodEndpoint(tickers, from, to) };
    },
    async getLatestBatch(tickers) {
      const file = path.join(dir, LATEST_FIXTURE);
      let raw: string;
      try {
        raw = await readFile(file, "utf8");
      } catch {
        throw new MarketstackError(`No Marketstack latest-price fixture (${file}).`, "fixture_missing");
      }
      const all = toBarsBySymbol(EodResponseSchema.parse(JSON.parse(raw)), "0000-00-00", "9999-99-99");
      return { barsByTicker: pick(latestOnly(all), tickers), source: "fixture", endpoint: eodLatestEndpoint(tickers) };
    },
  };
  return client;
}

// ---------------------------------------------------------------------------------------------
// Live mode: every call is budgeted against provider_calls and logged with the running count.
// ---------------------------------------------------------------------------------------------

export interface LiveOptions {
  apiKey: string;
  db: Db;
  fetch?: (url: string) => Promise<Response>;
  now?: () => Date;
  monthlyLimit?: number;
  /** Receives the raw JSON body of every response, BEFORE validation, so a paid call is never lost. */
  onRawResponse?: (json: unknown) => Promise<void> | void;
}

export function createLiveMarketstackClient(opts: LiveOptions): MarketstackClient {
  if (!opts.apiKey) throw new MarketstackError("MARKETSTACK_API_KEY is not set", "missing_key");
  const fetchFn = opts.fetch ?? ((url: string) => fetch(url));
  const now = opts.now ?? (() => new Date());
  const limit = opts.monthlyLimit ?? MARKETSTACK_MONTHLY_LIMIT;

  /** One metered call: reserve in the budget ledger, fetch, hand over the raw body, validate. */
  async function call(endpoint: string, tickers: string[]): Promise<EodResponse> {
    const label = tickers.join(",");
    const reservation = await reserveMarketstackCall(opts.db, { endpoint, tickers, now: now(), limit });
    log.info(`live call: ${reservation.usedAfter}/${limit} requests used (${reservation.monthKey}) ${label}`, { endpoint });

    try {
      const url = `${MARKETSTACK_BASE_URL}${endpoint}&access_key=${encodeURIComponent(opts.apiKey)}`;
      const res = await fetchFn(url);
      const json: unknown = await res.json();
      await opts.onRawResponse?.(json);
      const err = ErrorResponseSchema.safeParse(json);
      if (!res.ok || err.success) {
        const code = err.success ? err.data.error.code : `http_${res.status}`;
        throw new MarketstackError(`Marketstack error for ${label}: ${code}`, code);
      }
      const parsed = EodResponseSchema.parse(json);
      if (parsed.pagination.total > parsed.pagination.count) {
        // Never page automatically: each page is another metered call.
        log.warn("response truncated; not paging", { tickers: label, count: parsed.pagination.count, total: parsed.pagination.total });
      }
      await settleMarketstackCall(opts.db, reservation.id, "ok");
      return parsed;
    } catch (e) {
      await settleMarketstackCall(opts.db, reservation.id, "error");
      throw e;
    }
  }

  const client: MarketstackClient = {
    mode: "live",
    async getEod(ticker, from, to) {
      const { barsByTicker, endpoint } = await client.getEodBatch([ticker], from, to);
      return { bars: barsByTicker.get(ticker.toUpperCase()) ?? [], source: "live", endpoint };
    },
    async getEodBatch(tickers, from, to) {
      const endpoint = eodEndpoint(tickers, from, to);
      const parsed = await call(endpoint, tickers);
      return { barsByTicker: pick(toBarsBySymbol(parsed, from, to), tickers), source: "live", endpoint };
    },
    async getLatestBatch(tickers) {
      const endpoint = eodLatestEndpoint(tickers);
      const parsed = await call(endpoint, tickers);
      const all = toBarsBySymbol(parsed, "0000-00-00", "9999-99-99");
      return { barsByTicker: pick(latestOnly(all), tickers), source: "live", endpoint };
    },
  };
  return client;
}

/** Fixture client unless MARKETSTACK_LIVE=true. */
export function getMarketstackClient(db: Db): MarketstackClient {
  const env = getEnv();
  if (!env.MARKETSTACK_LIVE) return createFixtureMarketstackClient();
  return createLiveMarketstackClient({ apiKey: env.MARKETSTACK_API_KEY ?? "", db, monthlyLimit: env.MARKETSTACK_MONTHLY_LIMIT });
}
