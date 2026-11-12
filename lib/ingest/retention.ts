import "server-only";
import type { Queryable } from "../db/client";
import type { EdgarFiling } from "../providers/edgar/types";
import { EARNINGS_ITEM, INSIDER_FORMS, PERIODIC_FORMS, REGISTRATION_FORMS } from "./forms";

/**
 * How much history is stored per company. The pages read 8 years of annual figures and a year of
 * chart markers, and keeping everything EDGAR has (decades of Form 4s) would fill the database at a
 * few hundred companies. Spec: "Data retention".
 */
export const RETENTION = {
  /** Insider trades: markers on a 1-year chart. */
  insiderYears: 2,
  /** 10-K/10-Q, earnings releases, and the figures and earnings built from them. */
  reportYears: 10,
  /** Every other filing (other 8-Ks and the like). */
  otherYears: 5,
} as const;

const yearsBefore = (now: Date, years: number) => {
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.toISOString().slice(0, 10);
};

export interface Cutoffs {
  insider: string;
  report: string;
  other: string;
}

export const retentionCutoffs = (now: Date): Cutoffs => ({
  insider: yearsBefore(now, RETENTION.insiderYears),
  report: yearsBefore(now, RETENTION.reportYears),
  other: yearsBefore(now, RETENTION.otherYears),
});

const isEarningsRelease = (f: Pick<EdgarFiling, "form" | "items">) => (f.form === "8-K" || f.form === "8-K/A") && f.items.includes(EARNINGS_ITEM);

/** Whether a filing is recent enough to store. IPO registration filings are always kept (they date the IPO). */
export function keepFiling(f: Pick<EdgarFiling, "form" | "filingDate" | "items">, cut: Cutoffs): boolean {
  if (REGISTRATION_FORMS.has(f.form)) return true;
  if (INSIDER_FORMS.has(f.form)) return f.filingDate >= cut.insider;
  if (PERIODIC_FORMS.has(f.form) || isEarningsRelease(f)) return f.filingDate >= cut.report;
  return f.filingDate >= cut.other;
}

/**
 * Deletes what has aged out for one company, so the window rolls forward as it's refreshed.
 * Events and filing sections go with their filing (on delete cascade).
 */
export async function pruneTicker(q: Queryable, ticker: string, now: Date): Promise<{ filings: number; facts: number; earnings: number }> {
  const cut = retentionCutoffs(now);
  const registration = [...REGISTRATION_FORMS];
  const insider = [...INSIDER_FORMS];
  const periodic = [...PERIODIC_FORMS];
  const filings = await q.query(
    `delete from filings where ticker = $1 and not (form = any($2::text[])) and filing_date < case
       when form = any($3::text[]) then $5::date
       when form = any($4::text[]) or (form in ('8-K', '8-K/A') and $8 = any(items)) then $6::date
       else $7::date end
     returning 1`,
    [ticker, registration, insider, periodic, cut.insider, cut.report, cut.other, EARNINGS_ITEM],
  );
  const facts = await q.query("delete from financial_facts where ticker = $1 and period_end < $2::date returning 1", [ticker, cut.report]);
  const earnings = await q.query("delete from earnings where ticker = $1 and report_date < $2::date returning 1", [ticker, cut.report]);
  return { filings: filings.length, facts: facts.length, earnings: earnings.length };
}
