import { describe, expect, it } from "vitest";
import { parseFiscalYearEnd } from "@/lib/calendar/fiscal";
import { normalizeFacts, type MetricMapRow } from "@/lib/ingest/facts";
import type { CompanyFacts } from "@/lib/providers/edgar/types";

const MAP: MetricMapRow[] = [
  { source_tag: "us-gaap:DepreciationAndAmortization", metric: "depreciation_amortization", priority: 1, period_kind: "duration", unit: "USD", statement: "cash_flow" },
];

const fact = (start: string, end: string, val: number, form = "10-Q") => ({
  start, end, val, accn: `0000000000-25-${String(val).padStart(6, "0")}`, form, filed: "2025-11-01",
});

/** Calendar-year company whose Q3 10-Q also reports a trailing-twelve-month column (like Amazon's). */
const cf: CompanyFacts = {
  cik: 1,
  entityName: "TTM Co",
  facts: {
    "us-gaap": {
      DepreciationAndAmortization: {
        units: {
          USD: [
            fact("2024-01-01", "2024-12-31", 400, "10-K"), // FY2024
            fact("2025-01-01", "2025-03-31", 100), // Q1
            fact("2025-01-01", "2025-06-30", 210), // H1 YTD
            fact("2025-01-01", "2025-09-30", 330), // 9M YTD
            fact("2024-10-01", "2025-09-30", 440), // trailing twelve months: NOT a fiscal year
            fact("2025-01-01", "2025-12-31", 450, "10-K"), // FY2025
          ],
        },
      },
    },
  },
};

describe("normalizeFacts: fiscal alignment", () => {
  const rows = normalizeFacts(cf, MAP, parseFiscalYearEnd("1231"));

  it("ignores trailing-twelve-month columns that don't end at a fiscal year end", () => {
    expect(rows.filter((r) => r.periodType === "annual").map((r) => r.periodEnd)).toEqual(["2024-12-31", "2025-12-31"]);
  });

  it("produces one row per (metric, period type, period end): no upsert collisions", () => {
    const keys = rows.map((r) => `${r.metric}|${r.periodType}|${r.periodEnd}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("derives Q2-Q4 from the real fiscal-year and YTD figures", () => {
    const q = Object.fromEntries(rows.filter((r) => r.periodType === "quarter").map((r) => [r.fiscalPeriod + r.fiscalYear, [r.value, r.isDerived, r.periodEnd]]));
    expect(q).toEqual({
      Q12025: [100, false, "2025-03-31"],
      Q22025: [110, true, "2025-06-30"], // 210 - 100
      Q32025: [120, true, "2025-09-30"], // 330 - 210
      Q42025: [120, true, "2025-12-31"], // 450 - (100 + 110 + 120)
    });
  });

  it("YTD figures must start at the fiscal year start", () => {
    const shifted: CompanyFacts = structuredClone(cf);
    const usd = shifted.facts["us-gaap"]!.DepreciationAndAmortization!.units.USD!;
    usd.push(fact("2025-02-01", "2025-07-31", 999)); // a 6-month span that isn't H1 of this fiscal year
    const out = normalizeFacts(shifted, MAP, parseFiscalYearEnd("1231"));
    expect(out.some((r) => r.value === 999 || r.periodEnd === "2025-07-31")).toBe(false);
  });
});
