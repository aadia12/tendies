import "server-only";
import { parse } from "node-html-parser";
import type { Queryable } from "../db/client";
import { hashLlmInput, type LlmClient } from "../llm/client";
import { headingList, SECTIONS_MAX_TOKENS, SECTIONS_PROMPT_VERSION, SECTIONS_SYSTEM, SectionSpansSchema, sectionsPrompt, type SectionSpans } from "../llm/prompts/sections";
import { logger } from "../log";
import type { SectionSourceKind } from "./forms";
import { upsertRows } from "./upsert";

const log = logger("sections");

export interface ExtractedSection {
  section: string;
  text: string;
  tokenCount: number;
}

/** Rough token estimate (about 4 chars/token for English prose) until lib/llm can count exactly. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

/** Sections shorter than this are table-of-contents entries or cross-references, not content. */
const MIN_SECTION_CHARS = 2_000;

// ---------------------------------------------------------------------------------------------
// HTML -> lines of text
// ---------------------------------------------------------------------------------------------

export function htmlToLines(html: string): string[] {
  const cleaned = html
    .replace(/<ix:header[\s\S]*?<\/ix:header>/gi, " ") // inline-XBRL contexts (hidden)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ");
  const root = parse(cleaned, { blockTextElements: { script: false, style: false, pre: true } });
  return root.structuredText
    .split("\n")
    .map((l) =>
      l
        .replace(/[  -​  　]/g, " ")
        .replace(/[‘’ʼ]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((l) => l.length > 0);
}

// ---------------------------------------------------------------------------------------------
// Heading-based splitting
// ---------------------------------------------------------------------------------------------

interface Heading {
  id: string;
  line: number;
}

/**
 * Picks, for each wanted heading id, the occurrence whose span to the next *different* heading
 * is longest. Table-of-contents entries sit right next to each other, so the body wins.
 */
function longestSpans(lines: string[], headings: Heading[], wanted: Record<string, string>): ExtractedSection[] {
  const sorted = [...headings].sort((a, b) => a.line - b.line);
  const out: ExtractedSection[] = [];
  for (const [id, section] of Object.entries(wanted)) {
    let best: string | null = null;
    sorted.forEach((h, i) => {
      if (h.id !== id) return;
      const next = sorted.slice(i + 1).find((n) => n.id !== id);
      const text = lines.slice(h.line + 1, next ? next.line : lines.length).join("\n");
      if (!best || text.length > best.length) best = text;
    });
    const text = best as string | null;
    if (text && text.length >= MIN_SECTION_CHARS) out.push({ section, text, tokenCount: estimateTokens(text) });
  }
  return out;
}

const TEN_K_ITEM = /^item\s*(\d{1,2}[a-c]?)\s*[.:\-–—]?\s*(.*)$/i;

/** A heading's trailing note, such as COST's "(amounts in millions, except per share ...)". */
const TRAILING_NOTE = /\s*\([^()]*\)$/;

/** 10-K Items 1 (Business), 1A (Risk Factors), 7 (MD&A). */
export function extractTenKSections(lines: string[]): ExtractedSection[] {
  const headings: Heading[] = [];
  lines.forEach((raw, i) => {
    const line = raw.replace(TRAILING_NOTE, "");
    if (line.length > 160) return;
    const m = TEN_K_ITEM.exec(line);
    if (!m) return;
    const title = m[2] ?? "";
    // "Item 1." alone on a line, with the title on the next line, is common in table layouts.
    if (title.length === 0 || title.length < 120) headings.push({ id: m[1]!.toUpperCase(), line: i });
  });
  const sections = longestSpans(lines, headings, { "1": "10K_1_business", "1A": "10K_1A_risk", "7": "10K_7_mdna" });
  if (!sections.some((s) => s.section === "10K_7_mdna")) {
    const mdna = annualReportMdna(lines);
    if (mdna) sections.push(mdna);
  }
  const found = new Set(sections.map((s) => s.section));
  for (const s of namedHeadingSections(lines)) if (!found.has(s.section)) sections.push(s);
  return sections;
}

/** Plain top-level headings, used both as targets and as section boundaries. */
const TEN_K_NAMED: Record<string, RegExp> = {
  business: /^our business$/i,
  risk: /^risk factors$/i,
  mdna: /^management's discussion and analysis( of financial condition and results of operations)?:?$/i,
  boundary:
    /^(other key information|properties|quantitative and qualitative disclosures about market risk|financial statements and supplement(al details|ary data)|unresolved staff comments|legal proceedings|cybersecurity)$/i,
};

/**
 * Some filers (INTC) lay the 10-K out under their own headings, with the Item numbers only in a
 * cross-reference index at the end. Repeated page headers share the section's id, so the span still
 * runs from the first body heading to the next different one.
 */
function namedHeadingSections(lines: string[]): ExtractedSection[] {
  const headings: Heading[] = [];
  lines.forEach((line, i) => {
    if (line.length > 120) return;
    const id = Object.entries(TEN_K_NAMED).find(([, re]) => re.test(line))?.[0];
    if (id) headings.push({ id, line: i });
  });
  return longestSpans(lines, headings, { business: "10K_1_business", risk: "10K_1A_risk", mdna: "10K_7_mdna" });
}

/** 10-Q Part I Item 2 (MD&A). Part II also has an Item 2, but it's short, so the longest span wins. */
export function extractTenQMdna(lines: string[]): ExtractedSection | null {
  const headings: Heading[] = [];
  lines.forEach((line, i) => {
    const m = line.length <= 160 ? TEN_K_ITEM.exec(line) : null;
    if (m) headings.push({ id: m[1]!.toUpperCase(), line: i });
  });
  return longestSpans(lines, headings, { "2": "10Q_2_mdna" })[0] ?? overviewToForwardLooking(lines);
}

/** Some large filers (JPM) list Item 2 only in the table of contents; MD&A runs under its own headings. */
function overviewToForwardLooking(lines: string[]): ExtractedSection | null {
  let best = "";
  lines.forEach((line, i) => {
    if (!/^executive overview$/i.test(line)) return;
    const end = lines.findIndex((l, j) => j > i && /^forward-looking statements$/i.test(l));
    const text = lines.slice(i + 1, end > 0 ? end : lines.length).join("\n");
    if (text.length > best.length) best = text;
  });
  return best.length >= MIN_SECTION_CHARS ? { section: "10Q_2_mdna", text: best, tokenCount: estimateTokens(best) } : null;
}

const AR_MDNA_START = /^management's discussion and analysis:?$/i;
const AR_MDNA_FIRST_SUBHEAD = /^executive overview$/i;
const AR_MDNA_END = /^(forward-looking statements|management's report on internal control over financial reporting)$/i;

/**
 * Some large filers (JPM) put MD&A in the annual-report portion of the 10-K, where Item 7 is only
 * a cross-reference. There it starts at "Management's discussion and analysis" followed by
 * "Executive Overview" and runs to Forward-Looking Statements. The longest span skips the TOC.
 */
function annualReportMdna(lines: string[]): ExtractedSection | null {
  let best = "";
  lines.forEach((line, i) => {
    if (!AR_MDNA_START.test(line)) return;
    if (!lines.slice(i + 1, i + 15).some((l) => AR_MDNA_FIRST_SUBHEAD.test(l))) return;
    const end = lines.findIndex((l, j) => j > i && AR_MDNA_END.test(l));
    const text = lines.slice(i + 1, end > 0 ? end : lines.length).join("\n");
    if (text.length > best.length) best = text;
  });
  return best.length >= MIN_SECTION_CHARS ? { section: "10K_7_mdna", text: best, tokenCount: estimateTokens(best) } : null;
}

/** Top-level prospectus headings, used both as targets and as section boundaries. */
const S1_HEADINGS: Record<string, RegExp> = {
  summary: /^prospectus summary$/i,
  risk: /^risk factors$/i,
  forward: /^(special note regarding|cautionary note regarding) forward-looking statements$/i,
  proceeds: /^use of proceeds$/i,
  dividend: /^dividend policy$/i,
  capitalization: /^capitalization$/i,
  dilution: /^dilution$/i,
  // Long headings wrap: "...AND RESULTS OF" / "OPERATIONS" can land on separate lines.
  mdna: /^management's discussion and analysis of financial condition and results( of( operations)?)?$/i,
  business: /^(our )?business$/i,
  management: /^management$/i,
  compensation: /^executive compensation$/i,
  related: /^certain relationships and related(-| )(party|person) transactions$/i,
  holders: /^principal (and selling )?(stockholders|shareholders)$/i,
  capital: /^description of capital stock$/i,
  underwriting: /^underwriting( \(conflicts of interest\))?$/i,
  legal: /^legal matters$/i,
  experts: /^experts$/i,
  financials: /^index to (consolidated )?financial statements$/i,
};

/** S-1 / 424B4: Business, Risk Factors, MD&A. */
export function extractS1Sections(lines: string[]): ExtractedSection[] {
  const headings: Heading[] = [];
  lines.forEach((line, i) => {
    if (line.length > 120) return;
    for (const [id, re] of Object.entries(S1_HEADINGS)) {
      if (re.test(line)) {
        // Skip the wrapped tail of a split heading so it isn't counted as body text.
        const wrapped = /^(of )?operations$/i.test(lines[i + 1] ?? "");
        headings.push({ id, line: wrapped ? i + 1 : i });
        break;
      }
    }
  });
  return longestSpans(lines, headings, { business: "S1_business", risk: "S1_risk", mdna: "S1_mdna" });
}

export function extractSections(html: string, kind: SectionSourceKind): ExtractedSection[] {
  const lines = htmlToLines(html);
  return kind === "10K" ? extractTenKSections(lines) : extractS1Sections(lines);
}

const SECTION_NAMES: Record<SectionSourceKind, Record<keyof SectionSpans, string>> = {
  "10K": { business: "10K_1_business", risk: "10K_1A_risk", mdna: "10K_7_mdna" },
  S1: { business: "S1_business", risk: "S1_risk", mdna: "S1_mdna" },
};
/** A located section longer than this share of the filing is a misread (e.g. it ran to the end). */
const MAX_SECTION_SHARE = 0.6;

/**
 * Turns the model's line numbers into sections, keeping only spans that start and end on a listed
 * heading and hold a plausible amount of text.
 */
export function sectionsFromSpans(lines: string[], spans: SectionSpans, candidates: Set<number>, kind: SectionSourceKind): ExtractedSection[] {
  const total = lines.reduce((n, l) => n + l.length + 1, 0);
  const out: ExtractedSection[] = [];
  for (const key of ["business", "risk", "mdna"] as const) {
    const span = spans[key];
    if (!span) continue;
    const { start_line: start, end_line: end } = span;
    if (!candidates.has(start) || !(end === lines.length || candidates.has(end)) || end <= start) continue;
    const text = lines.slice(start + 1, end).join("\n");
    if (text.length < MIN_SECTION_CHARS || text.length > total * MAX_SECTION_SHARE) continue;
    out.push({ section: SECTION_NAMES[kind][key], text, tokenCount: estimateTokens(text) });
  }
  return out;
}

/**
 * The automatic reader first; when it misses a section, Claude reads the filing's heading list and
 * says where each section starts and ends. That handles layouts the rules don't know, which matters
 * more once foreign filers (20-F) are in scope. Without AI, or if the call fails, the automatic
 * result stands.
 */
export async function extractSectionsWithFallback(
  html: string,
  source: { kind: SectionSourceKind; form: string; accessionNo: string; ticker: string },
  llm: LlmClient | undefined,
): Promise<{ sections: ExtractedSection[]; byAi: string[] }> {
  const lines = htmlToLines(html);
  const sections = source.kind === "10K" ? extractTenKSections(lines) : extractS1Sections(lines);
  if (sections.length >= 3 || !llm) return { sections, byAi: [] };
  try {
    const { text, candidates } = headingList(lines);
    const reply = await llm.generate({
      purpose: "sections",
      ticker: source.ticker,
      tier: "fast",
      system: SECTIONS_SYSTEM,
      prompt: sectionsPrompt(source.form, text),
      schema: SectionSpansSchema,
      maxTokens: SECTIONS_MAX_TOKENS,
      promptVersion: SECTIONS_PROMPT_VERSION,
      inputHash: hashLlmInput({ accessionNo: source.accessionNo, text }),
    });
    const have = new Set(sections.map((s) => s.section));
    const added = sectionsFromSpans(lines, reply.data, candidates, source.kind).filter((s) => !have.has(s.section));
    return { sections: [...sections, ...added], byAi: added.map((s) => s.section) };
  } catch (e) {
    log.warn("AI section reading failed", { ticker: source.ticker, accession: source.accessionNo, error: e instanceof Error ? e.message : String(e) });
    return { sections, byAi: [] };
  }
}

// ---------------------------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------------------------

export async function isTextExtracted(q: Queryable, accessionNo: string): Promise<boolean> {
  const [row] = await q.query<{ text_extracted: boolean }>("select text_extracted from filings where accession_no = $1", [accessionNo]);
  return row?.text_extracted ?? false;
}

export async function saveSections(q: Queryable, accessionNo: string, sections: ExtractedSection[]): Promise<number> {
  const changed = await upsertRows(
    q,
    { table: "filing_sections", columns: ["accession_no", "section", "text", "token_count"], conflict: ["accession_no", "section"] },
    sections.map((s) => [accessionNo, s.section, s.text, s.tokenCount]),
  );
  await q.query("update filings set text_extracted = true where accession_no = $1 and not text_extracted", [accessionNo]);
  return changed;
}
