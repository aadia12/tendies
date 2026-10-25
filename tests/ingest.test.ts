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

type Fact = {
  metric: string;
  period_type: string;
  period_start: string | null;
  period_end: string;
  fiscal_year: number;
  fiscal_period: string;
  value: number;
  source_tag: string;
  is_derived: boolean;
};
const fact = (ticker: string, metric: string, fy: number, fp: string) =>
  one<Fact>(
    "select * from financial_facts where ticker = $1 and metric = $2 and fiscal_year = $3 and fiscal_period = $4 and period_type <> 'instant'",
    [ticker, metric, fy, fp],
  );

describe("AAPL: late-September fiscal year", () => {
  it("labels fiscal years by the September year end", async () => {
    expect(await fact("AAPL", "revenue", 2025, "FY")).toMatchObject({ period_type: "annual", period_end: "2025-09-27" });
    expect(await fact("AAPL", "revenue", 2026, "Q1")).toMatchObject({ period_type: "quarter", period_end: "2025-12-27" });
    expect(await fact("AAPL", "revenue", 2026, "Q3")).toMatchObject({ period_end: "2026-06-27" });
    expect(await fact("AAPL", "revenue", 2023, "FY")).toMatchObject({ period_end: "2023-09-30" }); // 53-week year
  });

  it("derives Q4 revenue as FY minus Q1-Q3 and marks it derived", async () => {
    for (const fy of [2023, 2024, 2025]) {
      const [annual, q1, q2, q3, q4] = await Promise.all(
        ["FY", "Q1", "Q2", "Q3", "Q4"].map((fp) => fact("AAPL", "revenue", fy, fp)),
      );
      expect(q4, `FY${fy} Q4`).toMatchObject({ is_derived: true, period_end: annual!.period_end });
      expect(q4!.value).toBe(annual!.value - q1!.value - q2!.value - q3!.value);
      expect([q1, q2, q3].every((q) => !q!.is_derived)).toBe(true);
    }
    // Sanity: Apple's fiscal Q4 2025 revenue was about $102.5B.
    expect((await fact("AAPL", "revenue", 2025, "Q4"))!.value).toBeCloseTo(102.466e9, -8);
  });

  it("derives quarterly cash flow from YTD figures", async () => {
    const q2 = await fact("AAPL", "operating_cash_flow", 2025, "Q2");
    expect(q2).toMatchObject({ is_derived: true });
  });

  it("never derives share counts", async () => {
    const derivedShares = await one<{ n: number }>(
      "select count(*) as n from financial_facts where unit = 'shares' and is_derived",
    );
    expect(derivedShares?.n).toBe(0);
  });
});

describe("NVDA: late-January fiscal year", () => {
  it("the fiscal year ending January 2026 is FY2026", async () => {
    expect(await fact("NVDA", "revenue", 2026, "FY")).toMatchObject({ period_end: "2026-01-25", period_type: "annual" });
    expect(await fact("NVDA", "revenue", 2026, "Q4")).toMatchObject({ period_end: "2026-01-25", is_derived: true });
    expect(await fact("NVDA", "revenue", 2026, "Q1")).toMatchObject({ period_end: "2025-04-27" });
  });

  it("quarters after January belong to the next fiscal year", async () => {
    expect(await fact("NVDA", "revenue", 2027, "Q1")).toMatchObject({ period_end: "2026-04-26" });
    expect(await fact("NVDA", "revenue", 2027, "Q2")).toMatchObject({ period_end: "2026-07-26" });
  });
});

describe("GPRE: small cap", () => {
  it("has core metrics populated", async () => {
    const core = ["revenue", "net_income", "eps_diluted", "operating_income", "total_assets", "stockholders_equity", "operating_cash_flow", "cash_and_equivalents"];
    const rows = await db.query<{ metric: string }>(
      `select distinct metric from financial_facts where ticker = 'GPRE' and fiscal_year = 2025`,
    );
    expect(rows.map((r) => r.metric)).toEqual(expect.arrayContaining(core));
    expect(await fact("GPRE", "revenue", 2026, "Q2")).toBeDefined();
  });
});

describe("SPCX: recent IPO with short history", () => {
  it("has the two 2026 quarters it has reported", async () => {
    expect(await fact("SPCX", "revenue", 2026, "Q2")).toMatchObject({ period_end: "2026-06-30", is_derived: false });
    expect(await fact("SPCX", "revenue", 2026, "Q3")).toMatchObject({ period_end: "2026-09-30" });
  });

  it("missing periods are empty, not errors", async () => {
    expect(await fact("SPCX", "revenue", 2025, "FY")).toBeUndefined();
    expect(await fact("SPCX", "revenue", 2025, "Q4")).toBeUndefined(); // no FY2025 annual to derive from
    expect(await fact("SPCX", "revenue", 2026, "Q1")).toBeUndefined();
    const shares = await one<{ n: number }>("select count(*) as n from financial_facts where ticker = 'SPCX' and metric = 'shares_outstanding'");
    expect(shares?.n).toBe(0); // multi-class issuer: no non-dimensional share count in companyfacts
  });
});

describe("JPM: bank", () => {
  it("has bank metrics populated", async () => {
    for (const metric of ["net_interest_income", "noninterest_income", "total_net_revenue", "provision_for_credit_losses", "noninterest_expense"]) {
      expect(await fact("JPM", metric, 2025, "FY"), metric).toBeDefined();
    }
    const instants = await db.query<{ metric: string }>(
      "select distinct metric from financial_facts where ticker = 'JPM' and period_type = 'instant' and period_end = '2025-12-31'",
    );
    expect(instants.map((r) => r.metric)).toEqual(
      expect.arrayContaining(["stockholders_equity", "preferred_equity", "total_deposits", "loans_net", "total_assets"]),
    );
    expect(await fact("JPM", "net_income_to_common", 2025, "FY")).toBeDefined(); // ROE numerator
  });

  it("revenue falls back to total net revenue", async () => {
    const [rev, tnr] = await Promise.all([fact("JPM", "revenue", 2026, "Q2"), fact("JPM", "total_net_revenue", 2026, "Q2")]);
    expect(tnr).toBeDefined();
    expect(rev).toMatchObject({ value: tnr!.value, source_tag: "us-gaap:RevenuesNetOfInterestExpense" });
    // Where JPM tagged Revenues, it equals total net revenue.
    const [rev25, tnr25] = await Promise.all([fact("JPM", "revenue", 2025, "FY"), fact("JPM", "total_net_revenue", 2025, "FY")]);
    expect(rev25!.value).toBe(tnr25!.value);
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
