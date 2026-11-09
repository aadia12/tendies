import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeMultiples, type CompanyInputs, type CompanyMultiples } from "@/lib/comps/multiples";
import { parsePeerParam, readComps, readCustomComps, type CompsView } from "@/lib/data/comps";
import { readFullFinancials } from "@/lib/data/financials";
import { readOverview, type PeriodValues } from "@/lib/data/read-overview";
import type { Db } from "@/lib/db/client";
import { keyMetricPeriods, keyMetricsFor, trimLeadingEmpty, withMargins } from "@/lib/financials/periods";
import { aboutSummaryDue, generateAboutSummary, readAboutSummary } from "@/lib/ingest/about-summary";
import { businessMetricsDue, generateBusinessMetrics, readBusinessMetrics } from "@/lib/ingest/business-metrics";
import { addPeer } from "@/lib/ingest/comps";
import { ingestTicker } from "@/lib/ingest/ingest-ticker";
import { usdToMicros } from "@/lib/llm/budget";
import { createLlmClient, type LlmRequest, type LlmTransport } from "@/lib/llm/client";
import { mdnaExcerpt, type RevenuePeriod } from "@/lib/llm/prompts/about";
import { MAX_BUSINESS_METRICS, verifiedMetrics, type BusinessMetric } from "@/lib/llm/prompts/business-metrics";
import { nextSort, sortCompanies } from "@/lib/ui/comps-columns";
import { companyName, formatChange, formatMetric, formatMoney, formatPerShare, oneDecimal, tidyNumbers } from "@/lib/ui/format";
import { FIXED_NOW, fixtureDeps } from "./helpers/deps";
import { countRows, createTestDb } from "./helpers/test-db";

const TICKERS = ["AAPL", "NVDA", "GPRE", "SPCX", "JPM"] as const;

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
  for (const t of TICKERS) await ingestTicker(t, fixtureDeps(db));
});
afterAll(async () => {
  await db.close();
});

function fakeLlm(text: string) {
  const requests: LlmRequest<unknown>[] = [];
  const transport: LlmTransport = async (req) => {
    requests.push(req);
    return { text, stopReason: "end_turn", refusalCategory: null, model: "claude-haiku-5-5", attempts: [{ model: "claude-haiku-5-5", inputTokens: 100, outputTokens: 10 }] };
  };
  return { llm: createLlmClient({ db, transport, budgetMicros: usdToMicros(1), now: () => FIXED_NOW }), requests };
}

const period = (values: Record<string, number | null>): PeriodValues => ({ fiscalYear: 2026, fiscalPeriod: "Q1", periodEnd: "2026-03-31", derived: [], values });

describe("EV / EBITDA", () => {
  const quarter = (metric: string, q: number, value: number) => ({ metric, fiscalYear: 2026, fiscalPeriod: `Q${q}`, periodEnd: `2026-0${q * 2}-28`, value });
  const inputs = (operatingIncome: number, depreciation: number | null): CompanyInputs => ({
    ticker: "X",
    name: "X",
    price: 10,
    priceDate: "2026-12-31",
    quarters: [1, 2, 3, 4].flatMap((q) => [
      quarter("revenue", q, 100),
      quarter("operating_income", q, operatingIncome),
      ...(depreciation == null ? [] : [quarter("depreciation_amortization", q, depreciation)]),
    ]),
    annual: [],
    instants: [
      { metric: "shares_outstanding", periodEnd: "2026-08-28", value: 100 },
      { metric: "long_term_debt", periodEnd: "2026-08-28", value: 500 },
      { metric: "cash_and_equivalents", periodEnd: "2026-08-28", value: 300 },
    ],
  });

  it("is enterprise value over operating income plus depreciation and amortization", () => {
    const m = computeMultiples(inputs(20, 5), "standard");
    expect(m.enterpriseValue).toBe(1200); // 1000 + 500 - 300
    expect(m.evEbitda).toBeCloseTo(1200 / 100); // (20 + 5) * 4
  });

  it("adds separately reported depreciation and amortization when there's no combined line", () => {
    const base = inputs(20, null);
    const parts = (metric: string, value: number) => [1, 2, 3, 4].map((q) => quarter(metric, q, value));
    const both = computeMultiples({ ...base, quarters: [...base.quarters, ...parts("depreciation", 4), ...parts("amortization_intangibles", 1)] }, "standard");
    expect(both.evEbitda).toBeCloseTo(1200 / 100); // (20 + 4 + 1) * 4
    const depreciationOnly = computeMultiples({ ...base, quarters: [...base.quarters, ...parts("depreciation", 5)] }, "standard");
    expect(depreciationOnly.evEbitda).toBeCloseTo(1200 / 100);
  });

  it("is blank without depreciation data, and flagged when EBITDA isn't positive", () => {
    expect(computeMultiples(inputs(20, null), "standard").evEbitda).toBeNull();
    const loss = computeMultiples(inputs(-20, 5), "standard");
    expect(loss.evEbitda).toBeNull();
    expect(loss.notes).toContain("ebitda_not_positive");
  });

  it("doesn't apply to banks", () => {
    expect(computeMultiples(inputs(20, 5), "bank").evEbitda).toBeNull();
  });
});

describe("margins and periods", () => {
  it("calculates margins, with gross profit from cost of sales when it isn't reported", () => {
    const { values } = withMargins(period({ revenue: 200, cost_of_revenue: 150, gross_profit: null, operating_income: 20, net_income: 10 }));
    expect(values).toMatchObject({ gross_margin: 0.25, operating_margin: 0.1, net_margin: 0.05 });
  });

  it("leaves margins blank rather than dividing by missing or zero revenue", () => {
    expect(withMargins(period({ revenue: 0, net_income: 5 })).values.net_margin).toBeNull();
    expect(withMargins(period({ revenue: null, net_income: 5 })).values.net_margin).toBeNull();
  });

  it("trims leading periods with no data, and formats margins as percentages", () => {
    expect(trimLeadingEmpty([period({ revenue: null }), period({ revenue: 1 }), period({ revenue: null })])).toHaveLength(2);
    expect(formatMetric("gross_margin", 0.487)).toBe("48.7%");
  });

  it("tidies all-caps SEC names and leaves mixed-case ones alone", () => {
    expect(companyName("MICROSOFT CORP")).toBe("Microsoft Corp");
    expect(companyName("Apple Inc.")).toBe("Apple Inc.");
    expect(companyName("AMD")).toBe("AMD");
    expect(companyName("HP INC")).toBe("HP Inc");
    expect(companyName("AT&T INC")).toBe("AT&T Inc");
    expect(companyName("3M CO")).toBe("3M Co");
    expect(companyName("JPMORGAN CHASE & CO")).toBe("Jpmorgan Chase & Co");
  });
});

describe.each(TICKERS)("Key Metrics and Financials: %s", (ticker) => {
  it("has 5 to 8 key metrics' worth of rows, using reported periods only", async () => {
    const o = (await readOverview(db, ticker))!;
    const periods = keyMetricPeriods(o.financials.quarters, o.financials.annual);
    expect(periods.length).toBeGreaterThan(0);
    expect(periods.length).toBeLessThanOrEqual(4);
    expect(periods.every((p) => p.periodEnd != null)).toBe(true);
    const rows = keyMetricsFor(o.company.isBank).filter((m) => periods.some((p) => p.values[m] != null));
    expect(rows.length).toBeGreaterThanOrEqual(ticker === "SPCX" ? 3 : 5);
    expect(rows.length).toBeLessThanOrEqual(8);
    expect(rows).toContain("revenue");
  });

  it("the full financials go deeper, and every shown metric has data", async () => {
    const o = (await readOverview(db, ticker))!;
    const full = await readFullFinancials(db, ticker, o.company.isBank);
    const metrics = full.groups.flatMap((g) => g.metrics);
    expect(metrics).toContain("revenue");
    expect(metrics.length).toBeGreaterThan(keyMetricsFor(o.company.isBank).length);
    const all = [...full.quarters, ...full.annual];
    for (const m of metrics) expect(all.some((p) => p.values[m] != null)).toBe(true);
    expect(all.some((p) => p.values.net_margin != null)).toBe(true);
  });
});

describe("banks vs. other companies", () => {
  it("JPM's key metrics skip gross margin and capex; AAPL's include them", () => {
    expect(keyMetricsFor(true)).not.toContain("gross_margin");
    expect(keyMetricsFor(true)).toContain("total_deposits");
    expect(keyMetricsFor(false)).toEqual(expect.arrayContaining(["gross_margin", "operating_margin", "net_margin", "operating_cash_flow", "capex"]));
  });
});

describe("a change to the metric map", () => {
  const facts = (requests: string[]) => requests.filter((u) => u.includes("companyfacts"));

  it("re-pulls a company's facts once, without waiting for its next filing", async () => {
    const unchanged = fixtureDeps(db);
    await ingestTicker("NVDA", unchanged);
    expect(facts(unchanged.edgarRequests)).toEqual([]);

    await db.query("insert into metric_map (source_tag, metric, priority, period_kind, unit, statement) values ('us-gaap:TestNewTag', 'test_metric', 1, 'duration', 'USD', 'income')");
    try {
      const changed = fixtureDeps(db);
      await ingestTicker("NVDA", changed);
      expect(facts(changed.edgarRequests)).toHaveLength(1);
      const again = fixtureDeps(db);
      await ingestTicker("NVDA", again);
      expect(facts(again.edgarRequests)).toEqual([]);
    } finally {
      await db.query("delete from metric_map where source_tag = 'us-gaap:TestNewTag'");
      await ingestTicker("NVDA", fixtureDeps(db));
    }
  });
});

describe("sorting the comps table", () => {
  const row = (ticker: string, pe: number | null) => ({ ticker, pe }) as CompanyMultiples;
  const tickers = (rows: CompanyMultiples[]) => rows.map((r) => r.ticker);
  const rows = [row("A", 20), row("B", null), row("C", 40), row("D", 10)];

  it("orders by a column either way, with missing figures always last", () => {
    expect(tickers(sortCompanies(rows, { key: "pe", direction: "desc" }))).toEqual(["C", "A", "D", "B"]);
    expect(tickers(sortCompanies(rows, { key: "pe", direction: "asc" }))).toEqual(["D", "A", "C", "B"]);
  });

  it("keeps the original order with no sort, and doesn't change the list it's given", () => {
    expect(tickers(sortCompanies(rows, null))).toEqual(["A", "B", "C", "D"]);
    sortCompanies(rows, { key: "pe", direction: "desc" });
    expect(tickers(rows)).toEqual(["A", "B", "C", "D"]);
  });

  it("clicks cycle highest first, lowest first, then original; another column starts over", () => {
    const first = nextSort(null, "pe");
    expect(first).toEqual({ key: "pe", direction: "desc" });
    const second = nextSort(first, "pe");
    expect(second).toEqual({ key: "pe", direction: "asc" });
    expect(nextSort(second, "pe")).toBeNull();
    expect(nextSort(second, "evSales")).toEqual({ key: "evSales", direction: "desc" });
  });
});

describe("custom comps", () => {
  const empty: CompsView = { status: "no_peer_set" };

  it("cleans the peers in the link", () => {
    expect(parsePeerParam(undefined, "AAPL")).toBeNull();
    expect(parsePeerParam("msft, GOOGL,MSFT,AAPL,<script>,", "AAPL")).toEqual(["MSFT", "GOOGL"]);
    expect(parsePeerParam(Array.from({ length: 20 }, (_, i) => `T${String.fromCharCode(65 + i)}`).join(","), "AAPL")).toHaveLength(10);
  });

  it("builds a table from any stored tickers without touching the stored comp set", async () => {
    const before = await countRows(db, "comp_sets");
    const { view, peers } = await readCustomComps(db, "AAPL", "Apple Inc.", false, ["NVDA", "GPRE", "NOTSTORED"], empty);
    expect(peers).toEqual(["NVDA", "GPRE"]);
    expect(view).toMatchObject({ status: "ready", analysis: { status: "custom" }, data: { method: "custom" } });
    if (view.status === "ready") expect(view.data.peers.map((p) => p.ticker)).toEqual(["NVDA", "GPRE"]);
    expect(await countRows(db, "comp_sets")).toBe(before);
  });

  it("works with no peers at all, for a company we haven't chosen peers for", async () => {
    const data = await readComps(db, "NVDA", "NVIDIA", false, []);
    expect(data!.peers).toEqual([]);
    expect(data!.target.ticker).toBe("NVDA");
  });

  it("adds a valid peer, and rejects foreign and unknown tickers with a reason", async () => {
    const deps = { ...fixtureDeps(db) };
    expect(await addPeer("cdlr", deps)).toMatchObject({ status: "rejected", reason: expect.stringContaining("foreign") });
    expect(await addPeer("ZZZZZ", deps)).toMatchObject({ status: "rejected", reason: expect.stringContaining("EDGAR") });
    expect(await addPeer(" msft ", deps)).toMatchObject({ status: "ok", ticker: "MSFT", hasPrice: true });
    expect(deps.marketstackCalls).toEqual(["latest MSFT"]);

    // Adding it again is free: its filings and price are already fresh.
    const again = { ...fixtureDeps(db) };
    expect(await addPeer("MSFT", again)).toMatchObject({ status: "ok" });
    expect(again.marketstackCalls).toEqual([]);
    expect(again.edgarRequests).toEqual([]);
  });
});

describe("the MD&A excerpt behind a company description", () => {
  const filler = (n: number) => "Discussion of results continues here.\n".repeat(Math.ceil(n / 38));

  it("leaves a short section whole", () => {
    expect(mdnaExcerpt("Short section.")).toBe("Short section.");
  });

  it("keeps the opening and finds a revenue breakdown deep in a long section", () => {
    const text = `${filler(60_000)}Revenue by Reportable Segments\nData Center 193,000\n${filler(60_000)}`;
    const excerpt = mdnaExcerpt(text);
    expect(excerpt).toContain("Data Center 193,000");
    expect(excerpt.startsWith("Discussion of results")).toBe(true);
    expect(excerpt.length).toBeLessThan(16_000);
  });

  it("stays the same size however many headings there are", () => {
    const text = Array.from({ length: 30 }, (_, i) => `${filler(5_000)}Net sales by category ${i}\n`).join("");
    expect(mdnaExcerpt(text).length).toBeLessThan(16_000);
  });
});

describe("plain-English company description", () => {
  it("is written once from the business section, and again only if the filing changes", async () => {
    const { llm, requests } = fakeLlm(JSON.stringify({ description: "It makes phones.\n\nPeople buy them." }));
    expect(await generateAboutSummary("AAPL", "Apple Inc.", { db, llm, now: () => FIXED_NOW })).toBe("generated");
    expect(requests[0]).toMatchObject({ tier: "deep", purpose: "business_model" });
    expect(requests[0]!.prompt).toContain("<business>");
    expect(requests[0]!.prompt).toContain("<results_discussion>");
    const revenue = JSON.parse(/<revenue>\n(.*)\n<\/revenue>/.exec(requests[0]!.prompt)![1]!) as RevenuePeriod[];
    expect(revenue.map((r) => r.period)).toEqual(["FY2025", "Q3 FY26"]);
    expect(revenue[0]!.revenue_usd_billions).toBeGreaterThan(300);
    expect(revenue[1]!.change_vs_year_earlier_pct).toBeCloseTo(16.3, 0); // $109.4B vs. $94.0B
    expect(await readAboutSummary(db, "AAPL")).toMatchObject({ description: expect.stringContaining("phones") });

    expect(await generateAboutSummary("AAPL", "Apple Inc.", { db, llm, now: () => FIXED_NOW })).toBe("skipped");
    expect(requests).toHaveLength(1);

    await db.query("update ai_summaries set input_hash = 'older-filing' where ticker = 'AAPL' and kind = 'business_model'");
    await db.query("update llm_calls set input_hash = 'older-filing' where ticker = 'AAPL' and purpose = 'business_model'");
    expect(await aboutSummaryDue(db, "AAPL", FIXED_NOW)).toBe(true);
  });

  it("isn't due for a ticker with no business section on file", async () => {
    expect(await aboutSummaryDue(db, "NOTATICKER", FIXED_NOW)).toBe(false);
  });
});

describe("a paid call whose result can't be saved", () => {
  it("isn't paid for again on the next page load", async () => {
    const { llm, requests } = fakeLlm(JSON.stringify({ metrics: [] }));
    const deps = { db, edgar: fixtureDeps(db).edgar, llm, now: () => FIXED_NOW };
    await db.query("alter table ai_summaries drop constraint ai_summaries_kind_check");
    await db.query("alter table ai_summaries add constraint ai_summaries_kind_check check (kind <> 'key_metrics')");
    try {
      await expect(generateBusinessMetrics("JPM", "JPMorgan", deps)).rejects.toThrow();
      expect(requests).toHaveLength(1);
      expect(await generateBusinessMetrics("JPM", "JPMorgan", deps)).toBe("skipped");
      expect(requests).toHaveLength(1);
    } finally {
      await db.query("alter table ai_summaries drop constraint ai_summaries_kind_check");
      await db.query("alter table ai_summaries add constraint ai_summaries_kind_check check (kind in ('business_model', 'long_short', 'earnings', 'event', 'comps', 'key_metrics'))");
      await db.query("delete from llm_calls where ticker = 'JPM'");
    }
  });
});

describe("business metrics", () => {
  const metric = (over: Partial<BusinessMetric>): BusinessMetric => ({ name: "Stores", latest: "1,234", year_ago: null, period: "Q1", quote: "we operated 1,234 stores", ...over });
  const source = "In the quarter\n we operated   1,234 stores across the country, serving 5.2 million customers.";

  it("keeps a metric only when its quote is in the report and contains the value", () => {
    expect(verifiedMetrics([metric({})], source)).toHaveLength(1);
    expect(verifiedMetrics([metric({ quote: "we operated 9,999 stores" })], source)).toHaveLength(0); // not in the report
    expect(verifiedMetrics([metric({ latest: "2,000" })], source)).toHaveLength(0); // quote lacks the value
    expect(verifiedMetrics([metric({ latest: "about a lot" })], source)).toHaveLength(0); // no number
  });

  it("caps how many it keeps", () => {
    const many = Array.from({ length: 5 }, () => metric({}));
    expect(verifiedMetrics(many, source)).toHaveLength(MAX_BUSINESS_METRICS);
  });

  it("drops invented figures, saves the result, and doesn't call again for the same report", async () => {
    const reply = {
      metrics: [
        { name: "Made up", latest: "42 million", year_ago: null, period: "Q2", quote: "we sold 42 million made-up units" },
      ],
    };
    const { llm, requests } = fakeLlm(JSON.stringify(reply));
    const deps = { db, edgar: fixtureDeps(db).edgar, llm, now: () => FIXED_NOW };
    expect(await businessMetricsDue(db, "GPRE", FIXED_NOW)).toBe(true);
    expect(await generateBusinessMetrics("GPRE", "Green Plains", deps)).toBe("generated");
    expect(requests[0]).toMatchObject({ tier: "fast", purpose: "business_metrics" });
    expect(await readBusinessMetrics(db, "GPRE")).toMatchObject({ metrics: [], form: "10-Q" });

    expect(await generateBusinessMetrics("GPRE", "Green Plains", deps)).toBe("skipped");
    expect(requests).toHaveLength(1);
  });
});

describe("one decimal throughout", () => {
  it("AI text: long decimals, percentages, and big millions", () => {
    expect(tidyNumbers("operating margin (33% vs. 5.45%) and growth (15.1% vs. 8.14%)")).toBe("operating margin (33% vs. 5.5%) and growth (15.1% vs. 8.1%)");
    expect(tidyNumbers("enterprise value to EBITDA (4.62 vs. 6.12)")).toBe("enterprise value to EBITDA (4.6 vs. 6.1)");
    expect(tidyNumbers("Services brought in $123,301 million in FY2026")).toBe("Services brought in $123.3 billion in FY2026");
    expect(tidyNumbers("a market value of $1.84 trillion")).toBe("a market value of $1.8 trillion");
    expect(tidyNumbers("price-to-book (2.51 vs. 1.95)")).toBe("price-to-book (2.5 vs. 2.0)");
  });

  it("keeps cents on dollar amounts, small millions, and plain numbers", () => {
    for (const text of ["earnings of $0.35 a share", "a $450 million charge", "33 launches in Q3 FY26", "about 10.3 million subscribers", "$5.2 billion"]) {
      expect(tidyNumbers(text)).toBe(text);
    }
  });

  it("formatters", () => {
    expect(formatMoney(1.2e9)).toBe("$1.2B");
    expect(formatMoney(5.084e12)).toBe("$5.1T");
    expect(formatChange(210.96, 212.21).pct).toBe("−0.6%");
    expect(formatChange(210.96, 212.21).abs).toBe("−1.25");
    expect(formatPerShare(0.35)).toBe("$0.35");
    expect(oneDecimal(1.89)).toBe("1.9");
  });
});
