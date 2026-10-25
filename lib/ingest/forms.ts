import type { EdgarFiling } from "../providers/edgar/types";

export const ANNUAL_FORMS = new Set(["10-K", "10-K/A"]);
export const QUARTERLY_FORMS = new Set(["10-Q", "10-Q/A"]);
export const PERIODIC_FORMS = new Set([...ANNUAL_FORMS, ...QUARTERLY_FORMS]);
export const CURRENT_REPORT_FORMS = new Set(["8-K", "8-K/A"]);
export const INSIDER_FORMS = new Set(["4", "4/A"]);
/** Registration statement family for recent IPOs; 424B4 is the final prospectus. */
export const REGISTRATION_FORMS = new Set(["S-1", "S-1/A", "424B4"]);
/** Foreign private issuer forms (out of scope until v2). */
export const FOREIGN_FORMS = new Set(["20-F", "20-F/A", "40-F", "40-F/A", "6-K", "6-K/A"]);

/** Forms we persist to `filings`. Everything else in submissions is ignored. */
export const STORED_FORMS = new Set([
  ...PERIODIC_FORMS,
  ...CURRENT_REPORT_FORMS,
  ...INSIDER_FORMS,
  ...REGISTRATION_FORMS,
]);

/** 8-K Item 2.02: Results of Operations and Financial Condition (earnings release). */
export const EARNINGS_ITEM = "2.02";

const byNewest = (a: EdgarFiling, b: EdgarFiling) =>
  b.filingDate.localeCompare(a.filingDate) || b.accessionNo.localeCompare(a.accessionNo);

export type SectionSourceKind = "10K" | "S1";

/**
 * The filing whose text feeds business/risk/MD&A summaries: the latest original 10-K, or, for a
 * recent IPO with no 10-K yet, the S-1 family in order 424B4 (final prospectus) > latest S-1/A > S-1.
 */
export function selectSectionSource(filings: EdgarFiling[]): { filing: EdgarFiling; kind: SectionSourceKind } | null {
  const tenK = filings.filter((f) => f.form === "10-K").sort(byNewest)[0];
  if (tenK) return { filing: tenK, kind: "10K" };
  for (const form of ["424B4", "S-1/A", "S-1"]) {
    const f = filings.filter((x) => x.form === form).sort(byNewest)[0];
    if (f) return { filing: f, kind: "S1" };
  }
  return null;
}
