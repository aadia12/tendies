import "server-only";
import { parse } from "node-html-parser";
import type { Queryable } from "../db/client";
import type { EdgarClient } from "../providers/edgar/client";
import { ANNUAL_FORMS, CURRENT_REPORT_FORMS, INSIDER_FORMS, QUARTERLY_FORMS } from "./forms";
import { extractTenKSections, extractTenQMdna, htmlToLines } from "./sections";

/** About 15K tokens. Long enough for a press release or most MD&As, and under a fifth of a cent on Haiku. */
export const MAX_EVENT_TEXT_CHARS = 60_000;

export interface FilingRef {
  accessionNo: string;
  form: string;
  primaryDocument: string;
  cik: string;
}

export interface EventText {
  text: string;
  /** True when the source ran past the cap, so the reader can be told it covers only the start. */
  partial: boolean;
}

/** EX-99 exhibits (press releases, shareholder letters) from a filing's -index.htm page. */
export function parseExhibitNames(indexHtml: string): string[] {
  const names: string[] = [];
  for (const row of parse(indexHtml).querySelectorAll("table.tableFile tr")) {
    const cells = row.querySelectorAll("td");
    const name = cells[2]?.text.trim().split(/\s+/)[0] ?? "";
    const type = cells[3]?.text.trim() ?? "";
    if (/^EX-99/i.test(type) && /^[\w.-]+\.(htm|html|txt)$/i.test(name)) names.push(name);
  }
  return names;
}

const htmlToText = (html: string) => htmlToLines(html).join("\n");

async function currentReportText(f: FilingRef, edgar: EdgarClient): Promise<string> {
  const doc = await edgar.getFilingDocument(f.cik, f.accessionNo, f.primaryDocument);
  const index = await edgar.getFilingDocument(f.cik, f.accessionNo, `${f.accessionNo}-index.htm`);
  const parts = [htmlToText(doc.data)];
  for (const name of parseExhibitNames(index.data)) {
    const exhibit = await edgar.getFilingDocument(f.cik, f.accessionNo, name);
    parts.push(`[Exhibit ${name}]\n${htmlToText(exhibit.data)}`);
  }
  return parts.join("\n\n");
}

/** A periodic report is summarized from its MD&A: the rest is mostly financial statements and boilerplate. */
async function periodicReportText(q: Queryable, f: FilingRef, edgar: EdgarClient): Promise<string | null> {
  const [stored] = await q.query<{ text: string }>(
    "select text from filing_sections where accession_no = $1 and section in ('10K_7_mdna', '10Q_2_mdna')",
    [f.accessionNo],
  );
  if (stored) return stored.text;
  const doc = await edgar.getFilingDocument(f.cik, f.accessionNo, f.primaryDocument);
  const lines = htmlToLines(doc.data);
  if (QUARTERLY_FORMS.has(f.form)) return extractTenQMdna(lines)?.text ?? null;
  return extractTenKSections(lines).find((s) => s.section === "10K_7_mdna")?.text ?? null;
}

/** The text an event's summary is written from, or null if this filing has none we can read. */
export async function loadEventText(q: Queryable, f: FilingRef, edgar: EdgarClient): Promise<EventText | null> {
  let text: string | null = null;
  if (CURRENT_REPORT_FORMS.has(f.form)) text = await currentReportText(f, edgar);
  else if (ANNUAL_FORMS.has(f.form) || QUARTERLY_FORMS.has(f.form)) text = await periodicReportText(q, f, edgar);
  else if (INSIDER_FORMS.has(f.form)) text = htmlToText((await edgar.getFilingDocument(f.cik, f.accessionNo, f.primaryDocument)).data);
  if (!text?.trim()) return null;
  return text.length > MAX_EVENT_TEXT_CHARS ? { text: text.slice(0, MAX_EVENT_TEXT_CHARS), partial: true } : { text, partial: false };
}
