import { describe, expect, it } from "vitest";
import { leadMeasures } from "@/lib/comps/lead-measure";
import { columnsFor, summarize, type CompanyMultiples, type CompsKind } from "@/lib/comps/multiples";
import type { CompsData } from "@/lib/data/comps";
import { compsAnalysisInput, compsAnalyzable, difference } from "@/lib/llm/prompts/comps";

function company(ticker: string, over: Partial<CompanyMultiples> = {}): CompanyMultiples {
  return {
    ticker, name: `${ticker} Inc.`, price: 100, priceDate: "2026-10-23", shares: 1e9, marketCap: 1e11, enterpriseValue: 1e11,
    ttmRevenue: 2e10, ttmEps: 5, ttmEnd: "2026-09-30", ttmBasis: "quarters",
    pe: 20, evSales: 5, evEbitda: 15, grossMargin: 0.5, operatingMargin: 0.3, revenueGrowth: 0.1, pb: null, roe: null, notes: [],
    ...over,
  };
}

/** A comps table built the way readComps builds one, from hand-made rows. */
function table(target: CompanyMultiples, peers: CompanyMultiples[], kind: CompsKind = "standard"): CompsData {
  const { medians, vsMedian } = summarize(target, peers, kind);
  return {
    method: "llm", updatedAt: "2026-10-24T00:00:00Z", kind, columns: columnsFor(kind), target,
    peers: peers.map((p) => ({ ...p, rationale: "", line: null, alsoLines: [] })), lines: [], chosenAt: null, otherCompetitors: [],
    medians, vsMedian, asOf: "2026-10-23",
  };
}

describe("leadMeasures: the valuation measure that matters most", () => {
  it("P/E for a profitable company among profitable peers, with EV/EBITDA as the cross-check", () => {
    const t = table(company("AAPL", { pe: 40 }), [company("A"), company("B"), company("C")]);
    expect(leadMeasures(t)).toEqual({ keys: ["pe", "evEbitda"], reason: "standard" });
  });

  it("EV/EBITDA when a third of peers have a very high or not meaningful P/E (NVIDIA's set)", () => {
    const peers = [company("AVGO", { pe: 42 }), company("AMD", { pe: 115 }), company("MRVL", { pe: 77 }), company("INTC", { pe: null, notes: ["eps_not_positive"] }), company("QCOM", { pe: 14 })];
    expect(leadMeasures(table(company("NVDA", { pe: 27 }), peers)).keys[0]).toBe("evEbitda");
  });

  it("EV measures when the company's own P/E is not meaningful, falling back to sales when EBITDA is negative", () => {
    const own = company("GPRE", { pe: null, evEbitda: null, notes: ["eps_not_positive", "ebitda_not_positive"] });
    expect(leadMeasures(table(own, [company("A"), company("B"), company("C")])).keys).toEqual(["evSales"]);
  });

  it("EV measures for thin-margin businesses", () => {
    const thin = (t: string) => company(t, { operatingMargin: 0.04 });
    expect(leadMeasures(table(thin("ADM"), [thin("A"), thin("B"), thin("C")])).reason).toBe("thin_margins");
  });

  it("price-to-book first for banks", () => {
    const bank = (t: string, pb: number) => company(t, { pb, roe: 0.15, evSales: null, evEbitda: null, grossMargin: null, operatingMargin: null });
    expect(leadMeasures(table(bank("JPM", 2.4), [bank("BAC", 1.3), bank("WFC", 1.6), bank("C", 0.9)], "bank"))).toEqual({ keys: ["pb", "pe"], reason: "bank" });
  });
});

describe("difference labels", () => {
  it("a 1.7-point margin gap is similar, so it can't be called a reason (Apple's 33% vs 31.3%)", () => {
    expect(difference("operatingMargin", 0.33, 0.313)).toBe("similar");
    expect(difference("operatingMargin", 0.652, 0.165)).toBe("far higher");
    expect(difference("operatingMargin", 0.25, 0.3)).toBe("lower");
    expect(difference("revenueGrowth", 0.12, 0.1)).toBe("similar");
  });
});

describe("compsAnalysisInput", () => {
  it("sends the lead measure and labeled comparisons, with no peer names or figures", () => {
    const peers = [company("AVGO", { pe: 42 }), company("AMD", { pe: 115 }), company("MRVL", { pe: 77 }), company("INTC", { pe: null, notes: ["eps_not_positive"] })];
    const input = compsAnalysisInput(table(company("NVDA", { pe: 27, operatingMargin: 0.65, evEbitda: 25 }), peers));
    expect(input.lead_measure).toMatchObject({ name: "enterprise value to EBITDA", company: 25, peer_median: 15 });
    expect(input.why_this_measure).toMatch(/Several peers/);
    expect(input.comparisons).toContainEqual({ measure: "operating margin", company_pct: 65, peer_median_pct: 30, difference: "far higher" });
    expect(JSON.stringify(input)).not.toMatch(/AVGO|AMD|MRVL|INTC/);
  });

  it("nothing to lead with means nothing to analyze", () => {
    const bare = company("SPCX", { pe: null, evSales: null, evEbitda: null });
    expect(compsAnalyzable(table(bare, [company("A"), company("B"), company("C")]))).toBe(false);
  });
});
