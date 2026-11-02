import type { Db } from "@/lib/db/client";
import type { IngestDeps } from "@/lib/ingest/ingest-ticker";
import { createEdgarClient } from "@/lib/providers/edgar/client";
import { createEdgarFixtureFetch } from "@/lib/providers/edgar/fixtures";
import { EdgarQueue } from "@/lib/providers/edgar/queue";
import { createFixtureMarketstackClient, type MarketstackClient } from "@/lib/providers/marketstack/client";

/** Saturday 2026-10-24, 6 p.m. ET: the fixtures' last complete session is Fri 2026-10-23. */
export const FIXED_NOW = new Date("2026-10-24T22:00:00Z");

export interface TestDeps extends IngestDeps {
  /** Every EDGAR URL requested (served from fixtures). */
  edgarRequests: string[];
  /** Every Marketstack call, as "TICKER from..to". */
  marketstackCalls: string[];
}

/** Fixture-backed EDGAR + Marketstack with call recording. No network access is possible. */
export function fixtureDeps(db: Db, now: Date = FIXED_NOW): TestDeps {
  const fetch = createEdgarFixtureFetch();
  const queue = new EdgarQueue({ userAgent: "Tendies test@example.com", fetch, maxRetries: 0 });
  const inner = createFixtureMarketstackClient();
  const marketstackCalls: string[] = [];
  const marketstack: MarketstackClient = {
    mode: inner.mode,
    getEod: (t, from, to) => {
      marketstackCalls.push(`${t} ${from}..${to}`);
      return inner.getEod(t, from, to);
    },
    getEodBatch: (ts, from, to) => {
      marketstackCalls.push(`${ts.join(",")} ${from}..${to}`);
      return inner.getEodBatch(ts, from, to);
    },
    getLatestBatch: (ts) => {
      marketstackCalls.push(`latest ${ts.join(",")}`);
      return inner.getLatestBatch(ts);
    },
  };
  return {
    db,
    edgar: createEdgarClient(queue),
    marketstack,
    now: () => now,
    historyDays: 365,
    edgarRequests: fetch.requests,
    marketstackCalls,
  };
}
