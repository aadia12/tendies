import "server-only";
import { addDays, daysBetween } from "../calendar/dates";
import { fiscalLabel, nominalQuarterEnds, type FiscalPeriod, type FiscalYearEnd } from "../calendar/fiscal";
import type { Queryable } from "../db/client";
import type { EdgarFiling } from "../providers/edgar/types";
import { EARNINGS_ITEM } from "./forms";
import { upsertRows } from "./upsert";

/** A release more than this long after its quarter end isn't a regular quarterly earnings release. */
const MAX_REPORT_LAG_DAYS = 120;

export interface EarningsRow {
  fiscalYear: number;
  fiscalPeriod: FiscalPeriod;
  periodEnd: string | null;
  reportDate: string;
  isEstimatedDate: boolean;
  releaseAccession: string | null;
  revenue: number | null;
  epsDiluted: number | null;
  currency: string | null;
}

interface QuarterFact {
  metric: string;
  period_end: string;
  value: number;
}

/**
 * Earnings records from 8-K Item 2.02 releases. Each release maps to the latest fiscal quarter
 * that ended before it was filed. Revenue and diluted EPS come from financial_facts (derived Q4
 * included). If the 10-Q/10-K isn't out yet, the values stay null and fill in on a later run.
 * Also adds one estimated row for the next quarter, labeled is_estimated_date.
 */
export function buildEarnings(filings: EdgarFiling[], quarterFacts: QuarterFact[], fye: FiscalYearEnd): EarningsRow[] {
  const valueAt = new Map(quarterFacts.map((f) => [`${f.metric}|${f.period_end}`, f.value]));
  const reportedEnds = [...new Set(quarterFacts.map((f) => f.period_end))].sort();

  const releases = filings
    .filter((f) => f.form === "8-K" && f.items.includes(EARNINGS_ITEM))
    .sort((a, b) => a.filingDate.localeCompare(b.filingDate) || a.accessionNo.localeCompare(b.accessionNo));

  const byPeriod = new Map<string, EarningsRow>();
  for (const r of releases) {
    const end = latestQuarterEndBefore(r.filingDate, reportedEnds, fye);
    if (!end || daysBetween(end.date, r.filingDate) > MAX_REPORT_LAG_DAYS) continue;
    const { fiscalYear, fiscalPeriod } = fiscalLabel(end.date, fye);
    const key = `${fiscalYear}${fiscalPeriod}`;
    if (byPeriod.has(key)) continue; // keep the first release for a period
    const periodEnd = end.reported ? end.date : null;
    byPeriod.set(key, {
      fiscalYear,
      fiscalPeriod,
      periodEnd,
      reportDate: r.filingDate,
      isEstimatedDate: false,
      releaseAccession: r.accessionNo,
      revenue: periodEnd ? (valueAt.get(`revenue|${periodEnd}`) ?? null) : null,
      epsDiluted: periodEnd ? (valueAt.get(`eps_diluted|${periodEnd}`) ?? null) : null,
      currency: "USD",
    });
  }

  const rows = [...byPeriod.values()];
  const next = estimateNext(rows);
  if (next) rows.push(next);
  return rows;
}

/** Latest quarter end before `date`: a reported period end if one is recent, else the nominal one. */
function latestQuarterEndBefore(
  date: string,
  reportedEnds: string[],
  fye: FiscalYearEnd,
): { date: string; reported: boolean } | null {
  const reported = reportedEnds.filter((e) => e < date).at(-1);
  const fy = Number(date.slice(0, 4));
  const nominal = [fy - 1, fy, fy + 1]
    .flatMap((y) => nominalQuarterEnds(y, fye))
    .filter((e) => e < date)
    .sort()
    .at(-1);
  if (reported && (!nominal || daysBetween(reported, nominal) < 45)) return { date: reported, reported: true };
  return nominal ? { date: nominal, reported: false } : null;
}

const nextPeriod = (fy: number, fp: FiscalPeriod): { fiscalYear: number; fiscalPeriod: FiscalPeriod } =>
  fp === "Q4" ? { fiscalYear: fy + 1, fiscalPeriod: "Q1" } : { fiscalYear: fy, fiscalPeriod: `Q${Number(fp[1]) + 1}` as FiscalPeriod };

/**
 * Next report date from cadence: same quarter last year + 364 days, else last report + 91 days.
 * The estimate can be in the past when a company reports late; it's always labeled "est.".
 */
function estimateNext(actuals: EarningsRow[]): EarningsRow | null {
  const last = [...actuals].sort((a, b) => a.reportDate.localeCompare(b.reportDate)).at(-1);
  if (!last) return null;
  const target = nextPeriod(last.fiscalYear, last.fiscalPeriod);
  const yearAgo = actuals.find((r) => r.fiscalYear === target.fiscalYear - 1 && r.fiscalPeriod === target.fiscalPeriod);
  let date = yearAgo ? addDays(yearAgo.reportDate, 364) : addDays(last.reportDate, 91);
  if (date <= last.reportDate) date = addDays(last.reportDate, 91);
  return {
    ...target,
    periodEnd: null,
    reportDate: date,
    isEstimatedDate: true,
    releaseAccession: null,
    revenue: null,
    epsDiluted: null,
    currency: null,
  };
}

export async function loadQuarterFacts(q: Queryable, ticker: string): Promise<QuarterFact[]> {
  return q.query<QuarterFact & Record<string, unknown>>(
    `select metric, period_end, value from financial_facts
     where ticker = $1 and period_type = 'quarter' and metric in ('revenue', 'eps_diluted')`,
    [ticker],
  );
}

export async function upsertEarnings(q: Queryable, ticker: string, rows: EarningsRow[]): Promise<number> {
  // Only one estimated row may exist: drop stale estimates for periods that aren't next anymore.
  const estimate = rows.find((r) => r.isEstimatedDate);
  const removed = await q.query(
    `delete from earnings where ticker = $1 and is_estimated_date
       and not (fiscal_year = $2 and fiscal_period = $3)
     returning 1`,
    [ticker, estimate?.fiscalYear ?? -1, estimate?.fiscalPeriod ?? ""],
  );
  const changed = await upsertRows(
    q,
    {
      table: "earnings",
      columns: [
        "ticker", "fiscal_year", "fiscal_period", "period_end", "report_date", "is_estimated_date",
        "release_accession", "revenue", "eps_diluted", "currency",
      ],
      conflict: ["ticker", "fiscal_year", "fiscal_period"],
    },
    rows.map((r) => [
      ticker, r.fiscalYear, r.fiscalPeriod, r.periodEnd, r.reportDate, r.isEstimatedDate,
      r.releaseAccession, r.revenue, r.epsDiluted, r.currency,
    ]),
  );
  return changed + removed.length;
}
