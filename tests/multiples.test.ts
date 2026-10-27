import { describe, expect, it } from "vitest";
import { computeMultiples, median, summarize, type CompanyInputs, type QuarterFact } from "@/lib/comps/multiples";

const q = (metric: string, fy: number, n: number, end: string, value: number): QuarterFact => ({
  metric, fiscalYear: fy, fiscalPeriod: `Q${n}`, periodEnd: end, value,
});

/** Calendar-year company with 8 quarters of revenue and the latest 4 of everything else. */
function company(over: Partial<CompanyInputs> = {}): CompanyInputs {
  const ends = ["2024-09-30", "2024-12-31", "2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31", "2026-03-31", "2026-06-30"];
  const label = (i: number) => ({ fy: 2024 + Math.floor((i + 2) / 4), n: ((i + 2) % 4) + 1 });
  const quarters: QuarterFact[] = [];
  ends.forEach((end, i) => {
    const { fy, n } = label(i);
    quarters.push(q("revenue", fy, n, end, i < 4 ? 80 : 100)); // TTM 400 vs prior 320
    if (i >= 4) {
      quarters.push(q("eps_diluted", fy, n, end, 0.5)); // TTM EPS 2
      quarters.push(q("gross_profit", fy, n, end, 40));
      quarters.push(q("operating_income", fy, n, end, 25));
      quarters.push(q("net_income", fy, n, end, 10));
      quarters.push(q("shares_diluted_weighted", fy, n, end, 21));
    }
  });
  return {
    ticker: "TEST",
    name: "Test Co",
    price: 30,
    priceDate: "2026-10-23",
    quarters,
    annual: [],
    instants: [
      { metric: "shares_outstanding", periodEnd: "2026-07-20", value: 20 },
      { metric: "long_term_debt", periodEnd: "2026-06-30", value: 100 },
      { metric: "cash_and_equivalents", periodEnd: "2026-06-30", value: 50 },
      { metric: "short_term_investments", periodEnd: "2026-06-30", value: 10 },
    ],
    ...over,
  };
}

describe("computeMultiples (standard)", () => {
  it("TTM from four consecutive quarters, EV, margins, growth", () => {
    const m = computeMultiples(company(), "standard");
    expect(m).toMatchObject({
      shares: 20,
      marketCap: 600,
      enterpriseValue: 640, // 600 + 100 debt - 50 cash - 10 ST investments
      ttmRevenue: 400,
      ttmEps: 2,
      ttmBasis: "quarters",
      ttmEnd: "2026-06-30",
      pe: 15,
      evSales: 1.6,
      grossMargin: 0.4,
      operatingMargin: 0.25,
    });
    expect(m.revenueGrowth).toBeCloseTo(0.25);
    expect(m.notes).toEqual([]);
  });

  it("a gap in the quarters falls back to a recent fiscal year, else no TTM", () => {
    const gappy = company();
    gappy.quarters = gappy.quarters.filter((x) => x.periodEnd !== "2025-12-31");
    expect(computeMultiples(gappy, "standard")).toMatchObject({ ttmBasis: null, pe: null, notes: expect.arrayContaining(["ttm_unavailable"]) });

    gappy.annual = [
      { metric: "revenue", fiscalYear: 2025, periodEnd: "2025-12-31", value: 380 },
      { metric: "eps_diluted", fiscalYear: 2025, periodEnd: "2025-12-31", value: 1.5 },
    ];
    expect(computeMultiples(gappy, "standard")).toMatchObject({ ttmBasis: "annual", ttmRevenue: 380, pe: 20, notes: expect.arrayContaining(["ttm_annual"]) });
  });

  it("no reported share count: weighted diluted shares, flagged approx.", () => {
    const c = company();
    c.instants = c.instants.filter((i) => i.metric !== "shares_outstanding");
    expect(computeMultiples(c, "standard")).toMatchObject({ shares: 21, marketCap: 630, notes: expect.arrayContaining(["shares_approx"]) });
  });

  it("no gross-profit line: gross margin from revenue minus cost of revenue", () => {
    const c = company();
    c.quarters = c.quarters.flatMap((x) =>
      x.metric === "gross_profit" ? [{ ...x, metric: "cost_of_revenue", value: 70 }] : [x],
    );
    expect(computeMultiples(c, "standard").grossMargin).toBeCloseTo(0.3); // (400 - 280) / 400
  });

  it("losses: P/E is not meaningful, not negative", () => {
    const c = company();
    c.quarters = c.quarters.map((x) => (x.metric === "eps_diluted" ? { ...x, value: -0.2 } : x));
    const m = computeMultiples(c, "standard");
    expect(m.pe).toBeNull();
    expect(m.notes).toContain("eps_not_positive");
  });

  it("missing debt or cash: EV still computed, flagged partial", () => {
    const c = company();
    c.instants = c.instants.filter((i) => i.metric !== "long_term_debt");
    expect(computeMultiples(c, "standard")).toMatchObject({ enterpriseValue: 540, notes: expect.arrayContaining(["ev_partial"]) });
  });

  it("no price: everything price-based is null", () => {
    expect(computeMultiples(company({ price: null, priceDate: null }), "standard")).toMatchObject({
      marketCap: null, pe: null, evSales: null, notes: expect.arrayContaining(["no_price"]),
    });
  });
});

describe("computeMultiples (bank)", () => {
  it("P/B on common equity and ROE on average common equity; no EV metrics", () => {
    const c = company();
    c.quarters.push(...["2025-09-30", "2025-12-31", "2026-03-31", "2026-06-30"].map((end, i) =>
      q("net_income_to_common", i === 0 ? 2025 : 2026 - (i === 1 ? 1 : 0), [3, 4, 1, 2][i]!, end, 9)));
    c.instants.push(
      { metric: "stockholders_equity", periodEnd: "2026-06-30", value: 330 },
      { metric: "preferred_equity", periodEnd: "2026-06-30", value: 30 },
      { metric: "stockholders_equity", periodEnd: "2025-06-30", value: 300 },
      { metric: "preferred_equity", periodEnd: "2025-06-30", value: 30 },
    );
    const m = computeMultiples(c, "bank");
    expect(m.pb).toBeCloseTo(600 / 300);
    expect(m.roe).toBeCloseTo(36 / ((300 + 270) / 2));
    expect(m.pe).toBe(15);
    expect(m.evSales).toBeNull();
    expect(m.enterpriseValue).toBeNull();
  });
});

describe("summary", () => {
  it("median ignores missing values", () => {
    expect(median([3, null, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([null])).toBeNull();
  });

  it("target premium / discount to the peer median", () => {
    const target = computeMultiples(company(), "standard"); // P/E 15
    const peers = [10, 20, 30].map((price) => computeMultiples(company({ price }), "standard")); // P/E 5, 10, 15
    const { medians, vsMedian } = summarize(target, peers, "standard");
    expect(medians.pe).toBe(10);
    expect(vsMedian.pe).toBeCloseTo(0.5);
  });
});
