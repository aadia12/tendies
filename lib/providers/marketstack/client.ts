import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Db } from "../../db/client";
import { getEnv } from "../../env";
import { logger } from "../../log";
import { MARKETSTACK_MONTHLY_LIMIT, reserveMarketstackCall, settleMarketstackCall } from "./budget";
import { EodResponseSchema, ErrorResponseSchema, type EodResponse, type EodResult, type PriceBar } from "./types";

const log = logger("marketstack");

export const MARKETSTACK_BASE_URL = "https://api.marketstack.com/v2";
export const FIXTURES_DIR = path.join(process.cwd(), "fixtures", "marketstack");

export interface MarketstackClient {
  readonly mode: "fixture" | "live";
  /** End-of-day bars for [from, to] inclusive (YYYY-MM-DD), ascending. One live call, max 1000 rows. */
  getEod(ticker: string, from: string, to: string): Promise<EodResult>;
}

export class MarketstackError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "MarketstackError";
  }
}

/** Path + non-secret params. The access key is added only at request time and never stored. */
export function eodEndpoint(ticker: string, from: string, to: string): string {
  const qs = new URLSearchParams({ symbols: ticker, date_from: from, date_to: to, limit: "1000", sort: "ASC" });
  return `/eod?${qs.toString()}`;
}

export function toPriceBars(res: EodResponse, from: string, to: string): PriceBar[] {
  return res.data
    .map((r) => ({
      date: r.date.slice(0, 10),
      open: r.open ?? null,
      high: r.high ?? null,
      low: r.low ?? null,
      close: r.close,
      adjClose: r.adj_close ?? null,
      volume: r.volume ?? null,
      currency: r.price_currency?.toUpperCase() ?? "USD",
    }))
    .filter((b) => b.date >= from && b.date <= to)
    .sort((a, b) => a.date.localeCompare(b.date));
}

// ---------------------------------------------------------------------------------------------
// Fixture mode (dev + tests): fixtures/marketstack/<TICKER>.json holds a raw /eod response.
// ---------------------------------------------------------------------------------------------

export function createFixtureMarketstackClient(dir: string = FIXTURES_DIR): MarketstackClient {
  return {
    mode: "fixture",
    async getEod(ticker, from, to) {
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
      const parsed = EodResponseSchema.parse(JSON.parse(raw));
      return { bars: toPriceBars(parsed, from, to), source: "fixture", endpoint: eodEndpoint(ticker, from, to) };
    },
  };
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
  /** Called with the raw JSON of each successful response (used by the fixture recorder). */
  onRawResponse?: (ticker: string, json: unknown) => Promise<void> | void;
}

export function createLiveMarketstackClient(opts: LiveOptions): MarketstackClient {
  if (!opts.apiKey) throw new MarketstackError("MARKETSTACK_API_KEY is not set", "missing_key");
  const fetchFn = opts.fetch ?? ((url: string) => fetch(url));
  const now = opts.now ?? (() => new Date());
  const limit = opts.monthlyLimit ?? MARKETSTACK_MONTHLY_LIMIT;

  return {
    mode: "live",
    async getEod(ticker, from, to) {
      const endpoint = eodEndpoint(ticker, from, to);
      const reservation = await reserveMarketstackCall(opts.db, { endpoint, ticker, now: now(), limit });
      log.info(`live call ${reservation.callNumber}/${limit} (${reservation.monthKey}) ${ticker}`, { endpoint });

      try {
        const url = `${MARKETSTACK_BASE_URL}${endpoint}&access_key=${encodeURIComponent(opts.apiKey)}`;
        const res = await fetchFn(url);
        const json: unknown = await res.json();
        const err = ErrorResponseSchema.safeParse(json);
        if (!res.ok || err.success) {
          const code = err.success ? err.data.error.code : `http_${res.status}`;
          throw new MarketstackError(`Marketstack error for ${ticker}: ${code}`, code);
        }
        const parsed = EodResponseSchema.parse(json);
        if (parsed.pagination.total > parsed.pagination.count) {
          // Never page automatically: each page is another metered call.
          log.warn("response truncated; not paging", { ticker, count: parsed.pagination.count, total: parsed.pagination.total });
        }
        await opts.onRawResponse?.(ticker, json);
        await settleMarketstackCall(opts.db, reservation.id, "ok");
        return { bars: toPriceBars(parsed, from, to), source: "live", endpoint };
      } catch (e) {
        await settleMarketstackCall(opts.db, reservation.id, "error");
        throw e;
      }
    },
  };
}

/** Fixture client unless MARKETSTACK_LIVE=true. */
export function getMarketstackClient(db: Db): MarketstackClient {
  const env = getEnv();
  if (!env.MARKETSTACK_LIVE) return createFixtureMarketstackClient();
  return createLiveMarketstackClient({ apiKey: env.MARKETSTACK_API_KEY ?? "", db });
}
