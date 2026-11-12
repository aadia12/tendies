import "server-only";
import { addDays, daysBetween } from "../calendar/dates";
import {
  classifyDuration,
  fiscalLabel,
  fiscalYearFor,
  nominalYearEnd,
  type DurationKind,
  type FiscalYearEnd,
} from "../calendar/fiscal";
import type { Queryable } from "../db/client";
import type { CompanyFacts } from "../providers/edgar/types";
import { upsertRows } from "./upsert";

export interface MetricMapRow {
  source_tag: string;
  metric: string;
  priority: number;
  period_kind: "duration" | "instant";
  unit: string;
  statement: string;
}

export type PeriodType = "annual" | "quarter" | "instant";

export interface FactRow {
  metric: string;
  periodType: PeriodType;
  periodStart: string | null;
  periodEnd: string;
  fiscalYear: number;
  fiscalPeriod: "FY" | "Q1" | "Q2" | "Q3" | "Q4";
  value: number;
  unit: string;
  sourceTag: string;
  accessionNo: string | null;
  filedDate: string | null;
  isDerived: boolean;
}

/** Facts are read only from periodic reports (amendments included). */
const ACCEPTED_FORMS = new Set(["10-K", "10-K/A", "10-Q", "10-Q/A"]);

/**
 * A metric a filer doesn't report, taken from a close equivalent for the same period: bank revenue
 * from total net revenue, and net income from income available to common (Booking Holdings reports
 * only the latter; the two are equal without preferred stock).
 */
const METRIC_FALLBACKS: Record<string, string> = { revenue: "total_net_revenue", net_income: "net_income_to_common" };

interface Candidate {
  metric: string;
  kind: DurationKind | "instant";
  start: string | null;
  end: string;
  value: number;
  unit: string;
  tag: string;
  priority: number;
  filed: string;
  accn: string;
}

const isBetter = (a: Candidate, b: Candidate) =>
  a.priority !== b.priority ? a.priority < b.priority : a.filed !== b.filed ? a.filed > b.filed : a.accn > b.accn;

/** 52/53-week years can start or end a couple of weeks off the nominal fiscal year end. */
const FISCAL_ALIGNMENT_DAYS = 14;

/**
 * Full-year and year-to-date durations must line up with the company's fiscal calendar:
 * a ~12-month period must END at a fiscal year end, and 6- or 9-month periods must START at a
 * fiscal year start. Some 10-Qs also report trailing-twelve-month columns (Amazon's cash-flow
 * statement does); those would otherwise pass for a fiscal year and corrupt derived quarters.
 * Quarters (~3 months) can fall anywhere.
 */
function alignedToFiscalYear(start: string, end: string, fye: FiscalYearEnd): boolean {
  const kind = classifyDuration(start, end);
  if (kind === "annual") {
    const fy = fiscalYearFor(end, fye);
    return Math.abs(daysBetween(nominalYearEnd(fye, fy), end)) <= FISCAL_ALIGNMENT_DAYS;
  }
  if (kind === "ytd_h1" || kind === "ytd_9m") {
    const fy = fiscalYearFor(end, fye);
    return Math.abs(daysBetween(nominalYearEnd(fye, fy - 1), start) - 1) <= FISCAL_ALIGNMENT_DAYS;
  }
  return true;
}

/** Weighted-average share counts aren't additive, so quarters can't be derived by subtraction. */
const isAdditive = (unit: string) => unit !== "shares";

const roundFor = (unit: string, v: number) => (unit.includes("/") ? Math.round(v * 1e6) / 1e6 : v);

/**
 * companyfacts + metric_map -> normalized rows. For each (metric, period) the best-priority tag
 * with a value wins, then the most recently filed fact (picks up restatements). Fiscal labels
 * come from the period dates and the company's fiscal year end, never from XBRL fy/fp.
 */
export function normalizeFacts(cf: CompanyFacts, map: MetricMapRow[], fye: FiscalYearEnd): FactRow[] {
  const best = new Map<string, Candidate>();

  for (const m of map) {
    const [ns, tag] = m.source_tag.split(":") as [string, string];
    const facts = cf.facts[ns]?.[tag]?.units[m.unit] ?? [];
    for (const f of facts) {
      if (!ACCEPTED_FORMS.has(f.form)) continue;
      let kind: Candidate["kind"] | null;
      if (m.period_kind === "instant") kind = f.start ? null : "instant";
      else kind = f.start && alignedToFiscalYear(f.start, f.end, fye) ? classifyDuration(f.start, f.end) : null;
      if (!kind) continue;

      const c: Candidate = {
        metric: m.metric,
        kind,
        start: f.start ?? null,
        end: f.end,
        value: f.val,
        unit: m.unit,
        tag: m.source_tag,
        priority: m.priority,
        filed: f.filed,
        accn: f.accn,
      };
      const key = `${c.metric}|${c.kind}|${c.end}`;
      const cur = best.get(key);
      if (!cur || isBetter(c, cur)) best.set(key, c);
    }
  }

  const rows: FactRow[] = [];
  const toRow = (c: Candidate, periodType: PeriodType, isDerived = false): FactRow => {
    const label = fiscalLabel(c.end, fye);
    return {
      metric: c.metric,
      periodType,
      periodStart: c.start,
      periodEnd: c.end,
      fiscalYear: label.fiscalYear,
      fiscalPeriod: periodType === "annual" ? "FY" : label.fiscalPeriod,
      value: roundFor(c.unit, c.value),
      unit: c.unit,
      sourceTag: c.tag,
      accessionNo: c.accn,
      filedDate: c.filed,
      isDerived,
    };
  };

  // Group durations by metric and fiscal year for derivation.
  type Slots = { q: (Candidate | undefined)[]; h1?: Candidate; m9?: Candidate; fy?: Candidate };
  const byMetricYear = new Map<string, Slots>();
  const slots = (metric: string, fy: number) => {
    const k = `${metric}|${fy}`;
    let s = byMetricYear.get(k);
    if (!s) byMetricYear.set(k, (s = { q: [undefined, undefined, undefined, undefined] }));
    return s;
  };

  for (const c of best.values()) {
    if (c.kind === "instant") {
      rows.push(toRow(c, "instant"));
      continue;
    }
    const { fiscalYear, fiscalPeriod } = fiscalLabel(c.end, fye);
    const s = slots(c.metric, fiscalYear);
    if (c.kind === "annual") {
      rows.push(toRow(c, "annual"));
      s.fy = c;
    } else if (c.kind === "quarter") {
      rows.push(toRow(c, "quarter"));
      s.q[Number(fiscalPeriod.slice(1)) - 1] = c;
    } else if (c.kind === "ytd_h1") {
      s.h1 = c;
    } else {
      s.m9 = c;
    }
  }

  // Derive missing quarters: Q2 = H1 - Q1, Q3 = 9M - H1 (or 9M - Q1 - Q2), Q4 = FY - (Q1 + Q2 + Q3).
  const derived = (from: Candidate, start: string, value: number): Candidate => ({ ...from, kind: "quarter", start, value });
  for (const s of byMetricYear.values()) {
    const sample = s.fy ?? s.h1 ?? s.m9 ?? s.q.find(Boolean);
    if (!sample || !isAdditive(sample.unit)) continue;
    const [q1] = s.q;
    if (!s.q[1] && s.h1 && q1) {
      s.q[1] = derived(s.h1, addDays(q1.end, 1), s.h1.value - q1.value);
      rows.push(toRow(s.q[1], "quarter", true));
    }
    if (!s.q[2] && s.m9) {
      const prior = s.h1 ?? (q1 && s.q[1] ? { end: s.q[1].end, value: q1.value + s.q[1].value } : undefined);
      if (prior) {
        s.q[2] = derived(s.m9, addDays(prior.end, 1), s.m9.value - prior.value);
        rows.push(toRow(s.q[2], "quarter", true));
      }
    }
    const [a, b, c] = s.q;
    if (!s.q[3] && s.fy && a && b && c) {
      s.q[3] = derived(s.fy, addDays(c.end, 1), s.fy.value - (a.value + b.value + c.value));
      rows.push(toRow(s.q[3], "quarter", true));
    }
  }

  // Metric fallbacks (bank revenue).
  const have = new Set(rows.map((r) => `${r.metric}|${r.periodType}|${r.periodEnd}`));
  for (const [metric, fallback] of Object.entries(METRIC_FALLBACKS)) {
    for (const r of rows.filter((x) => x.metric === fallback)) {
      if (!have.has(`${metric}|${r.periodType}|${r.periodEnd}`)) rows.push({ ...r, metric });
    }
  }

  return rows.sort(
    (x, y) => x.metric.localeCompare(y.metric) || x.periodType.localeCompare(y.periodType) || x.periodEnd.localeCompare(y.periodEnd),
  );
}

export async function loadMetricMap(q: Queryable): Promise<MetricMapRow[]> {
  return q.query<MetricMapRow & Record<string, unknown>>(
    "select source_tag, metric, priority, period_kind, unit, statement from metric_map order by metric, priority",
  );
}

export async function upsertFacts(q: Queryable, ticker: string, rows: FactRow[]): Promise<number> {
  return upsertRows(
    q,
    {
      table: "financial_facts",
      columns: [
        "ticker", "metric", "period_type", "period_start", "period_end", "fiscal_year", "fiscal_period",
        "value", "unit", "source_tag", "accession_no", "filed_date", "is_derived",
      ],
      conflict: ["ticker", "metric", "period_type", "period_end"],
    },
    rows.map((r) => [
      ticker, r.metric, r.periodType, r.periodStart, r.periodEnd, r.fiscalYear, r.fiscalPeriod,
      r.value, r.unit, r.sourceTag, r.accessionNo, r.filedDate, r.isDerived,
    ]),
  );
}

export async function hasFacts(q: Queryable, ticker: string): Promise<boolean> {
  const rows = await q.query("select 1 from financial_facts where ticker = $1 limit 1", [ticker]);
  return rows.length > 0;
}
