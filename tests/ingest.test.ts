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
      expect(keys).toContain(`edgar:companyfacts:${t}`);
      expect(keys).toContain(`marketstack:eod:${t}`);
      expect(keys).toContain(`ingest:${t}`);
    }
    expect(keys.filter((k) => k.startsWith("edgar:doc:"))).toHaveLength(5);
    expect(rows.every((r) => r.status === "ok")).toBe(true);
  });

  it("finishes without warnings", () => {
    for (const t of TICKERS) {
      const r = firstRun.get(t)!;
      if (r.status === "ok") expect(r.warnings, t).toEqual([]);
    }
  });
});

describe("filing sections", () => {
  const sections = (ticker: string) =>
    db.query<{ section: string; form: string; token_count: number; head: string }>(
      `select s.section, f.form, s.token_count, left(s.text, 200) as head
       from filing_sections s join filings f using (accession_no) where f.ticker = $1 order by s.section`,
      [ticker],
    );

  it.each(["AAPL", "NVDA", "GPRE", "JPM"])("%s: 10-K Items 1, 1A, and 7 from the latest 10-K", async (t) => {
    const rows = await sections(t);
    expect(rows.map((r) => r.section)).toEqual(["10K_1A_risk", "10K_1_business", "10K_7_mdna"]);
    expect(rows.every((r) => r.form === "10-K" && r.token_count > 1000)).toBe(true);
  });

  it("AAPL sections start where the items do", async () => {
    const rows = Object.fromEntries((await sections("AAPL")).map((r) => [r.section, r.head]));
    expect(rows["10K_1_business"]).toMatch(/^Company Background/);
    expect(rows["10K_1A_risk"]).toMatch(/^The following summarizes factors/);
    expect(rows["10K_7_mdna"]).toMatch(/^The following discussion should be read/);
  });

  it("SPCX: no 10-K, so business text comes from the S-1 family (final 424B4 prospectus)", async () => {
    const rows = await sections("SPCX");
    expect(rows.map((r) => r.section)).toEqual(["S1_business", "S1_mdna", "S1_risk"]);
    expect(rows.every((r) => r.form === "424B4")).toBe(true);
    expect(rows.find((r) => r.section === "S1_mdna")!.head).toMatch(/^The following discussion and analysis/);
  });

  it("marks the source filing as extracted", async () => {
    const extracted = await db.query<{ ticker: string; form: string }>(
      "select ticker, form from filings where text_extracted order by ticker",
    );
    expect(extracted).toEqual([
      { ticker: "AAPL", form: "10-K" }, { ticker: "GPRE", form: "10-K" }, { ticker: "JPM", form: "10-K" },
      { ticker: "NVDA", form: "10-K" }, { ticker: "SPCX", form: "424B4" },
    ]);
  });
});

describe("earnings", () => {
  type E = { fiscal_year: number; fiscal_period: string; period_end: string | null; report_date: string; is_estimated_date: boolean; revenue: number | null; eps_diluted: number | null };
  const earnings = (t: string) =>
    db.query<E>("select fiscal_year, fiscal_period, period_end, report_date, is_estimated_date, revenue, eps_diluted from earnings where ticker = $1 order by report_date", [t]);

  it("AAPL: each release maps to its fiscal quarter, with derived Q4 revenue", async () => {
    const rows = await earnings("AAPL");
    const q4 = rows.find((r) => r.fiscal_year === 2025 && r.fiscal_period === "Q4");
    const derived = await fact("AAPL", "revenue", 2025, "Q4");
    expect(q4).toMatchObject({ period_end: "2025-09-27", revenue: derived!.value, is_estimated_date: false });
    expect(q4!.report_date).toBe("2025-10-30");
    expect(rows.find((r) => r.fiscal_year === 2026 && r.fiscal_period === "Q3")).toMatchObject({ report_date: "2026-07-30" });
  });

  it("estimates the next report date and labels it", async () => {
    const rows = await earnings("AAPL");
    const est = rows.filter((r) => r.is_estimated_date);
    expect(est).toHaveLength(1);
    expect(est[0]).toMatchObject({ fiscal_year: 2026, fiscal_period: "Q4", revenue: null });
    expect(est[0]!.report_date > "2026-10-20" && est[0]!.report_date < "2026-11-10").toBe(true);
  });

  it("NVDA: Q2 FY2027 release (Aug 2026) has revenue and EPS", async () => {
    const r = (await earnings("NVDA")).find((x) => x.fiscal_year === 2027 && x.fiscal_period === "Q2");
    expect(r).toMatchObject({ period_end: "2026-07-26", is_estimated_date: false });
    expect(r!.revenue).toBeGreaterThan(0);
    expect(r!.eps_diluted).toBeGreaterThan(0);
  });

  it("JPM: a release before its 10-Q exists keeps empty values instead of failing", async () => {
    const r = (await earnings("JPM")).find((x) => x.fiscal_year === 2026 && x.fiscal_period === "Q3");
    expect(r).toMatchObject({ report_date: "2026-10-13", period_end: null, revenue: null, eps_diluted: null, is_estimated_date: false });
  });

  it("SPCX: short history still produces its two releases", async () => {
    const rows = (await earnings("SPCX")).filter((r) => !r.is_estimated_date);
    expect(rows.map((r) => `${r.fiscal_year}${r.fiscal_period}`)).toEqual(["2026Q2", "2026Q3"]);
  });
});

describe("prices", () => {
  const bars = (t: string) =>
    one<{ n: number; first: string; last: string }>(
      "select count(*) as n, min(date) as first, max(date) as last from price_bars where ticker = $1",
      [t],
    );

  it.each(["AAPL", "NVDA", "GPRE", "JPM"])("%s: one year of daily bars from one call", async (t) => {
    expect(await bars(t)).toMatchObject({ first: "2025-10-27", last: "2026-10-23" });
    expect((await bars(t))!.n).toBeGreaterThan(240);
  });

  it("SPCX: drops the ticker's previous owner (an ETF) and starts at the IPO", async () => {
    const b = await bars("SPCX");
    expect(b!.first).toBe("2026-06-12");
    const first = await one<{ close: number }>("select close from price_bars where ticker = 'SPCX' order by date limit 1");
    expect(first!.close).toBeGreaterThan(100); // the ETF traded near $25
  });

  it("drops vendor rows without a close", async () => {
    const gap = await one<{ n: number }>("select count(*) as n from price_bars where ticker = 'AAPL' and date in ('2026-06-09', '2026-06-10')");
    expect(gap!.n).toBe(0);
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
    expect(types.insider).toBeGreaterThan(50); // the last 2 years (spec: Data retention)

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

describe("data retention (spec: Data retention)", () => {
  // fixtureDeps runs at FIXED_NOW, 2026-10-24.
  it("stores 2 years of insider trades, 10 of reports and figures, 5 of everything else, and IPO filings always", async () => {
    for (const t of TICKERS) {
      const oldest = await one<{ insider: string | null; periodic: string | null; other: string | null; fact: string | null; earnings: string | null }>(
        `select
           (select min(filing_date)::text from filings where ticker = $1 and form in ('4', '4/A')) as insider,
           (select min(filing_date)::text from filings where ticker = $1 and form in ('10-K', '10-Q', '10-K/A', '10-Q/A')) as periodic,
           (select min(filing_date)::text from filings where ticker = $1 and form in ('8-K', '8-K/A') and not ('2.02' = any(items))) as other,
           (select min(period_end)::text from financial_facts where ticker = $1) as fact,
           (select min(report_date)::text from earnings where ticker = $1) as earnings`,
        [t],
      );
      if (oldest?.insider) expect(oldest.insider >= "2024-10-24").toBe(true);
      if (oldest?.periodic) expect(oldest.periodic >= "2016-10-24").toBe(true);
      if (oldest?.other) expect(oldest.other >= "2021-10-24").toBe(true);
      if (oldest?.fact) expect(oldest.fact >= "2016-10-24").toBe(true);
      if (oldest?.earnings) expect(oldest.earnings >= "2016-10-24").toBe(true);
    }
    // Enough is kept for the pages: 8 annual periods and the whole chart year of markers.
    const years = await one<{ n: number }>("select count(distinct fiscal_year)::int as n from financial_facts where ticker = 'AAPL' and period_type = 'annual' and metric = 'revenue'");
    expect(years!.n).toBeGreaterThanOrEqual(9);
    const s1 = await one<{ n: number }>("select count(*)::int as n from filings where ticker = 'SPCX' and form in ('S-1', 'S-1/A', '424B4')");
    expect(s1!.n).toBeGreaterThan(0);
  });

  it("prunes rows that have aged out, with their events and sections", async () => {
    const { pruneTicker } = await import("@/lib/ingest/retention");
    const before = await one<{ f: number; e: number }>("select (select count(*)::int from filings where ticker = 'GPRE') as f, (select count(*)::int from events where ticker = 'GPRE') as e");
    // A year later, the oldest kept insider trades and 8-Ks fall out of the window.
    const pruned = await db.tx((q) => pruneTicker(q, "GPRE", new Date("2027-10-24T00:00:00Z")));
    const after = await one<{ f: number; e: number; orphans: number }>(
      "select (select count(*)::int from filings where ticker = 'GPRE') as f, (select count(*)::int from events where ticker = 'GPRE') as e, (select count(*)::int from events v where v.accession_no is not null and not exists (select 1 from filings f where f.accession_no = v.accession_no)) as orphans",
    );
    expect(pruned.filings).toBeGreaterThan(0);
    expect(after!.f).toBe(before!.f - pruned.filings);
    expect(after!.e).toBeLessThan(before!.e);
    expect(after!.orphans).toBe(0);
  });
});
