import "server-only";
import { z } from "zod";

export const SECTIONS_PROMPT_VERSION = "sections-1";
/** The answer is a few numbers, but this ceiling includes the model's thinking. */
export const SECTIONS_MAX_TOKENS = 2_000;
/** Heading-like lines are at most this long; longer lines are body text. */
export const SECTION_HEADING_MAX_CHARS = 120;
/** Each listed line is cut to this, which keeps even a long filing's list near 30K tokens. */
const LISTED_LINE_CHARS = 90;
const MAX_LISTED_LINES = 2_500;

const Span = z.object({ start_line: z.number().int(), end_line: z.number().int() });
export const SectionSpansSchema = z.object({ business: Span.nullable(), risk: Span.nullable(), mdna: Span.nullable() });
export type SectionSpans = z.infer<typeof SectionSpansSchema>;

export const SECTIONS_SYSTEM = `You find sections in the text of an SEC filing whose layout an automatic reader couldn't follow.

You get the filing's heading-like lines. Each row is: line number, how many characters of text follow before the next listed line, and the line itself.

Find where each of these sections starts and ends:
- business: what the company does. 10-K Item 1 "Business"; 20-F Item 4 "Information on the Company"; in a prospectus, "Business". Some companies use their own headings, such as "Our Business" or "Overview".
- risk: "Risk Factors". 10-K Item 1A; 20-F Item 3.D; in a prospectus, "Risk Factors".
- mdna: management's discussion and analysis of results. 10-K Item 7; 20-F Item 5 "Operating and Financial Review and Prospects"; in a prospectus, "Management's Discussion and Analysis".

How to read the list:
- Skip the table of contents and any cross-reference index: their entries sit close together, with few characters between them.
- Running page headers repeat a section's name on every page. The section starts at the first one in the body, not in the table of contents.
- start_line is the line of the section's own heading. end_line is the line of the heading of whatever comes right after the section ends (the next section at the same level), not a subheading inside it.
- Use null for a section the filing doesn't have, or one that only refers the reader to another document.

Answer with the line numbers only.`;

/** The lines a model needs to find sections: short lines that could be headings, with the size of what follows each. */
export function headingList(lines: string[]): { text: string; candidates: Set<number> } {
  // Page numbers, "Table of Contents" footers, and table cells of figures are never section headings.
  const isCandidate = (l: string) =>
    l.length <= SECTION_HEADING_MAX_CHARS && /[a-z]{3}/i.test(l) && !/^(page \d+|table of contents)$/i.test(l);
  const picked: number[] = [];
  lines.forEach((l, i) => {
    if (isCandidate(l)) picked.push(i);
  });
  const rows: string[] = [];
  const candidates = new Set<number>();
  for (let k = 0; k < picked.length && rows.length < MAX_LISTED_LINES; k++) {
    const i = picked[k]!;
    const next = picked[k + 1] ?? lines.length;
    let chars = 0;
    for (let j = i + 1; j < next; j++) chars += lines[j]!.length + 1;
    candidates.add(i);
    rows.push(`${i}\t${chars}\t${lines[i]!.slice(0, LISTED_LINE_CHARS)}`);
  }
  return { text: rows.join("\n"), candidates };
}

export function sectionsPrompt(form: string, list: string): string {
  return `Form: ${form}\nline\tchars after\ttext\n${list}`;
}
