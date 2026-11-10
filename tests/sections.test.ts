import { describe, expect, it } from "vitest";
import { extractTenKSections } from "@/lib/ingest/sections";

const prose = (word: string) => Array.from({ length: 30 }, (_, i) => `${word} paragraph ${i} `.repeat(12).trim());
const sectionsOf = (lines: string[]) => Object.fromEntries(extractTenKSections(lines).map((s) => [s.section, s.text]));

describe("10-K sections", () => {
  it("reads an Item heading that ends in a long note (COST)", () => {
    const lines = [
      "Item 1—Business", ...prose("business"),
      "Item 1A—Risk Factors", ...prose("risk"),
      "Item 7—Management's Discussion and Analysis of Financial Condition and Results of Operations (amounts in millions, except per share, share, percentages and warehouse count data)",
      ...prose("mdna"),
      "Item 7A—Quantitative and Qualitative Disclosures About Market Risk (amounts in millions)", ...prose("market"),
    ];
    const s = sectionsOf(lines);
    expect(Object.keys(s).sort()).toEqual(["10K_1A_risk", "10K_1_business", "10K_7_mdna"]);
    expect(s["10K_7_mdna"]).toContain("mdna paragraph 0");
    expect(s["10K_7_mdna"]).not.toContain("market paragraph");
  });

  it("falls back to plain headings when Items appear only in an end index (INTC)", () => {
    const toc = ["Our Business", "6", "Management's Discussion and Analysis", "21", "Risk Factors", "37", "Other Key Information", "52"];
    const lines = [
      ...toc,
      "Our Business", ...prose("business").slice(0, 15), "Our Business", "7", ...prose("business").slice(15),
      "Management's Discussion and Analysis", ...prose("mdna"),
      "Risk Factors", ...prose("risk").slice(0, 15), "Risk Factors", "38", ...prose("risk").slice(15),
      "Other Key Information", ...prose("other"),
      "Item Number", "Item 1A.", "Risk Factors", "Item 7.", "Management's Discussion and Analysis of Financial Condition and Results of Operations:",
    ];
    const s = sectionsOf(lines);
    expect(Object.keys(s).sort()).toEqual(["10K_1A_risk", "10K_1_business", "10K_7_mdna"]);
    expect(s["10K_1A_risk"]).toContain("risk paragraph 29");
    expect(s["10K_1A_risk"]).not.toContain("other paragraph");
    expect(s["10K_7_mdna"]).not.toContain("risk paragraph");
  });
});
