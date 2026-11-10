import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { extractSectionsWithFallback, extractTenKSections, sectionsFromSpans } from "@/lib/ingest/sections";
import { usdToMicros } from "@/lib/llm/budget";
import { createLlmClient, type LlmRequest } from "@/lib/llm/client";
import { headingList } from "@/lib/llm/prompts/sections";
import { createTestDb } from "./helpers/test-db";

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

describe("AI section reading (backup for layouts the rules miss)", () => {
  // A layout the rules can't read: no Item headings and no known section names.
  const lines = [
    "Contents", "Who we are", "3", "What could go wrong", "9", "How the year went", "20",
    "Who we are", ...prose("business"),
    "What could go wrong", ...prose("risk"),
    "How the year went", ...prose("mdna"),
    "Signatures", "Signed by the board.",
  ];
  const at = (text: string) => lines.lastIndexOf(text);
  const html = `<html><body>${lines.map((l) => `<p>${l}</p>`).join("")}</body></html>`;
  const source = { kind: "10K" as const, form: "10-K", accessionNo: "0000000000-26-000001", ticker: "TEST" };

  let db: Db;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.close();
  });

  const llmReplying = (spans: unknown) => {
    const requests: LlmRequest<unknown>[] = [];
    const llm = createLlmClient({
      db,
      budgetMicros: usdToMicros(1),
      transport: async (req) => {
        requests.push(req);
        return { text: JSON.stringify(spans), stopReason: "end_turn", refusalCategory: null, model: "claude-haiku-5-5", attempts: [{ model: "claude-haiku-5-5", inputTokens: 1000, outputTokens: 50 }] };
      },
    });
    return { llm, requests };
  };

  it("lists heading-like lines with how much text follows, skipping page numbers", () => {
    const { text, candidates } = headingList(lines);
    expect(candidates.has(at("What could go wrong"))).toBe(true);
    expect(candidates.has(lines.indexOf("9"))).toBe(false);
    expect(text).toContain(`${at("Who we are")}\t`);
  });

  it("asks the model only when the rules miss a section, and keeps the spans it finds", async () => {
    const spans = {
      business: { start_line: at("Who we are"), end_line: at("What could go wrong") },
      risk: { start_line: at("What could go wrong"), end_line: at("How the year went") },
      mdna: { start_line: at("How the year went"), end_line: at("Signatures") },
    };
    const { llm, requests } = llmReplying(spans);
    const { sections, byAi } = await extractSectionsWithFallback(html, source, llm);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.tier).toBe("fast");
    expect(byAi.sort()).toEqual(["10K_1A_risk", "10K_1_business", "10K_7_mdna"]);
    const risk = sections.find((s) => s.section === "10K_1A_risk")!.text;
    expect(risk).toContain("risk paragraph 0");
    expect(risk).not.toContain("mdna paragraph");
  });

  it("drops spans that don't start on a listed heading, run backwards, or are too short", () => {
    const { candidates } = headingList(lines);
    const bad = sectionsFromSpans(
      lines,
      {
        business: { start_line: at("Who we are") + 1, end_line: at("What could go wrong") },
        risk: { start_line: at("How the year went"), end_line: at("What could go wrong") },
        mdna: { start_line: lines.indexOf("Who we are"), end_line: lines.indexOf("What could go wrong") },
      },
      candidates,
      "10K",
    );
    expect(bad).toEqual([]);
  });

  it("makes no call when the rules found everything, and keeps the rules' result if the call fails", async () => {
    const full = `<html><body>${["Item 1. Business", ...prose("b"), "Item 1A. Risk Factors", ...prose("r"), "Item 7. Management's Discussion and Analysis", ...prose("m"), "Item 8. Financial Statements"].map((l) => `<p>${l}</p>`).join("")}</body></html>`;
    const { llm, requests } = llmReplying({});
    expect((await extractSectionsWithFallback(full, source, llm)).sections).toHaveLength(3);
    expect(requests).toHaveLength(0);

    const failing = llmReplying("not spans");
    const result = await extractSectionsWithFallback(html, source, failing.llm);
    expect(result).toEqual({ sections: [], byAi: [] });
  });
});
