import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { ingestTicker, type IngestResult } from "@/lib/ingest/ingest-ticker";
import { fixtureDeps, type TestDeps } from "./helpers/deps";
import { createTestDb, snapshotTables } from "./helpers/test-db";

const TICKERS = ["AAPL", "NVDA", "GPRE", "SPCX", "JPM"] as const;
type Ticker = (typeof TICKERS)[number];

let db: Db;
const firstRun = new Map<Ticker, IngestResult>();
const secondRun = new Map<Ticker, { result: IngestResult; deps: TestDeps }>();
let snapshotAfterFirst: Record<string, unknown[]>;
let snapshotAfterSecond: Record<string, unknown[]>;

beforeAll(async () => {
  db = await createTestDb();
  for (const t of TICKERS) firstRun.set(t, await ingestTicker(t, fixtureDeps(db)));
  snapshotAfterFirst = await snapshotTables(db);
  for (const t of TICKERS) {
    const deps = fixtureDeps(db);
    secondRun.set(t, { result: await ingestTicker(t, deps), deps });
  }
  snapshotAfterSecond = await snapshotTables(db);
});
afterAll(async () => {
  await db.close();
});

const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params))[0];

describe("all five tickers", () => {
  it.each(TICKERS)("%s ingests without errors", (t) => {
    expect(firstRun.get(t)?.status).toBe("ok");
  });

  it("a second run changes nothing", () => {
    for (const t of TICKERS) {
      const run = secondRun.get(t)!;
      expect(run.result.status, t).toBe("ok");
      if (run.result.status !== "ok") continue;
      expect(Object.values(run.result.changes).every((n) => n === 0), `${t} ${JSON.stringify(run.result.changes)}`).toBe(true);
    }
    expect(snapshotAfterSecond).toEqual(snapshotAfterFirst);
  });

  it("second runs don't refetch companyfacts or documents, and don't call Marketstack", () => {
    for (const t of TICKERS) {
      const { deps } = secondRun.get(t)!;
      const paths = deps.edgarRequests.map((u) => new URL(u).pathname);
      expect(paths.filter((p) => p.includes("companyfacts") || p.includes("/Archives/")), t).toEqual([]);
      expect(deps.marketstackCalls, t).toEqual([]);
    }
  });

  it("writes a refresh_log row for every fetch", async () => {
    const rows = await db.query<{ source: string; key: string; status: string }>(
      "select source, key, status from refresh_log order by source, key",
    );
    const keys = rows.map((r) => `${r.source}:${r.key}`);
    for (const t of TICKERS) {
      expect(keys).toContain(`edgar:submissions:${t}`);
      expect(keys).toContain(`ingest:${t}`);
    }
    expect(rows.every((r) => r.status === "ok")).toBe(true);
  });
});

describe("tickers and events", () => {
  it("records filer type, fiscal year end, bank flag, and IPO date", async () => {
    const rows = await db.query<Record<string, unknown>>(
      "select ticker, cik, fiscal_year_end, filer_type, is_bank, ipo_date, sic_code from tickers order by ticker",
    );
    expect(rows).toEqual([
      { ticker: "AAPL", cik: "0000320193", fiscal_year_end: "0926", filer_type: "domestic", is_bank: false, ipo_date: null, sic_code: "3571" },
      { ticker: "GPRE", cik: "0001309402", fiscal_year_end: "1231", filer_type: "domestic", is_bank: false, ipo_date: null, sic_code: "2860" },
      { ticker: "JPM", cik: "0000019617", fiscal_year_end: "1231", filer_type: "domestic", is_bank: true, ipo_date: null, sic_code: "6021" },
      { ticker: "NVDA", cik: "0001045810", fiscal_year_end: "0131", filer_type: "domestic", is_bank: false, ipo_date: null, sic_code: "3674" },
      { ticker: "SPCX", cik: "0001181412", fiscal_year_end: "1231", filer_type: "recent_ipo", is_bank: false, ipo_date: "2026-06-12", sic_code: "7370" },
    ]);
  });

  it("builds events from 8-K items, earnings releases, 10-K/10-Q, and Form 4", async () => {
    const byType = await db.query<{ type: string; n: number }>(
      "select type, count(*) as n from events where ticker = 'AAPL' group by type order by type",
    );
    const types = Object.fromEntries(byType.map((r) => [r.type, r.n]));
    expect(types.earnings).toBeGreaterThan(30); // quarterly since 2015
    expect(types["8k"]).toBeGreaterThan(10);
    expect(types.periodic_filing).toBeGreaterThan(30);
    expect(types.insider).toBeGreaterThan(100);

    const release = await one<{ title: string; date: string; source_url: string }>(
      "select title, date, source_url from events where ticker = 'AAPL' and type = 'earnings' order by date desc limit 1",
    );
    expect(release).toMatchObject({ title: "Earnings release (8-K)", date: "2026-07-30" });
    expect(release?.source_url).toMatch(/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/320193\/\d{18}\/[\d-]+-index\.htm$/);
  });

  it("stores S-1 family filings for SPCX but doesn't turn them into markers", async () => {
    const forms = await db.query<{ form: string }>("select distinct form from filings where ticker = 'SPCX' order by form");
    expect(forms.map((f) => f.form)).toEqual(expect.arrayContaining(["10-Q", "424B4", "8-K", "S-1", "S-1/A"]));
    const markers = await one<{ n: number }>(
      "select count(*) as n from events e join filings f using (accession_no) where f.form in ('S-1','S-1/A','424B4')",
    );
    expect(markers?.n).toBe(0);
  });
});
