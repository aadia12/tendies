import { addDays, daysBetween, ymdClamped } from "./dates";

/**
 * Fiscal labels come from period dates plus the company's nominal fiscal year end (EDGAR's
 * `fiscalYearEnd`, MMDD). XBRL `fy`/`fp` describe the filing a fact appeared in, not the fact's own
 * period, so a FY2022 comparative in the FY2024 10-K would be mislabeled if we trusted them.
 */
export interface FiscalYearEnd {
  month: number; // 1-12
  day: number;
}

/** 52/53-week years can end a few days after the nominal date (e.g. Saturday nearest Jan 31). */
const YEAR_END_TOLERANCE_DAYS = 14;

export type FiscalPeriod = "Q1" | "Q2" | "Q3" | "Q4";

export function parseFiscalYearEnd(mmdd: string | null | undefined): FiscalYearEnd {
  if (!mmdd || !/^\d{4}$/.test(mmdd)) return { month: 12, day: 31 };
  const month = Number(mmdd.slice(0, 2));
  const day = Number(mmdd.slice(2, 4));
  // 52/53-week calendar-year filers whose latest year happened to end in early January
  // (EDGAR reports e.g. Darling Ingredients as "0102") label that year by the prior December.
  if (month === 1 && day <= 7) return { month: 12, day: 31 };
  return { month, day };
}

/** Days apart within a year, either way round (Dec 28 and Jan 3 are 6 days apart). */
function daysApartInYear(a: FiscalYearEnd, b: FiscalYearEnd): number {
  const day = (f: FiscalYearEnd) => (f.month - 1) * 30.44 + f.day;
  const d = Math.abs(day(a) - day(b));
  return Math.min(d, 365.25 - d);
}

/**
 * EDGAR's `fiscalYearEnd`, unless the company's latest annual report ends on a different date.
 * EDGAR is sometimes wrong (Brown & Brown shows "0119" for a December year), and a company that
 * changed its year (Amcor, Ferguson) shows the new date before any report uses it. The latest
 * 10-K's period end describes the reports actually on file.
 */
export function effectiveFiscalYearEnd(mmdd: string | null | undefined, latestAnnualPeriodEnd: string | null | undefined): FiscalYearEnd {
  const stated = parseFiscalYearEnd(mmdd);
  if (!latestAnnualPeriodEnd || !/^\d{4}-\d{2}-\d{2}$/.test(latestAnnualPeriodEnd)) return stated;
  const reported = parseFiscalYearEnd(latestAnnualPeriodEnd.slice(5, 7) + latestAnnualPeriodEnd.slice(8, 10));
  return daysApartInYear(stated, reported) <= YEAR_END_TOLERANCE_DAYS ? stated : reported;
}

export const nominalYearEnd = (fye: FiscalYearEnd, year: number) => ymdClamped(year, fye.month, fye.day);

/**
 * Fiscal year label for a period ending on `end`: the year of the first nominal fiscal year end F
 * with end <= F + tolerance.
 *   AAPL (0926): 2025-09-27 -> FY2025, 2025-12-27 -> FY2026
 *   NVDA (0131): 2026-01-25 -> FY2026, 2026-04-26 -> FY2027
 *   Dec FYE, 52/53-week year ending 2021-01-02 -> FY2020
 */
export function fiscalYearFor(end: string, fye: FiscalYearEnd): number {
  const year = Number(end.slice(0, 4));
  for (const candidate of [year - 1, year, year + 1]) {
    if (end <= addDays(nominalYearEnd(fye, candidate), YEAR_END_TOLERANCE_DAYS)) return candidate;
  }
  return year + 1;
}

/** Quarter (1-4) in which a date falls: whole quarters elapsed since the prior fiscal year end. */
export function fiscalQuarterFor(end: string, fye: FiscalYearEnd): FiscalPeriod {
  const fy = fiscalYearFor(end, fye);
  const days = daysBetween(nominalYearEnd(fye, fy - 1), end);
  const q = Math.min(4, Math.max(1, Math.round(days / 91.31)));
  return `Q${q}` as FiscalPeriod;
}

export function fiscalLabel(end: string, fye: FiscalYearEnd): { fiscalYear: number; fiscalPeriod: FiscalPeriod } {
  return { fiscalYear: fiscalYearFor(end, fye), fiscalPeriod: fiscalQuarterFor(end, fye) };
}

export type DurationKind = "quarter" | "ytd_h1" | "ytd_9m" | "annual";

/** Classify an XBRL duration by length. Anything else (stubs, transition periods) is ignored. */
export function classifyDuration(start: string, end: string): DurationKind | null {
  const days = daysBetween(start, end) + 1;
  if (days >= 80 && days <= 100) return "quarter";
  if (days >= 170 && days <= 195) return "ytd_h1";
  if (days >= 260 && days <= 285) return "ytd_9m";
  if (days >= 350 && days <= 380) return "annual";
  return null;
}

/** Nominal quarter-end dates of a fiscal year (Q1..Q4), used when no reported period exists yet. */
export function nominalQuarterEnds(fy: number, fye: FiscalYearEnd): string[] {
  const end = nominalYearEnd(fye, fy);
  return [9, 6, 3, 0].map((monthsBack) => {
    const m = fye.month - monthsBack;
    const year = m <= 0 ? fy - 1 : fy;
    const month = m <= 0 ? m + 12 : m;
    return monthsBack === 0 ? end : ymdClamped(year, month, fye.day);
  });
}
