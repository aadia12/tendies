import "server-only";
import type { Queryable } from "../db/client";
import { toEventSummary, type EventSummary } from "../ingest/event-summary";
import { getRefreshEntry } from "../ingest/refresh-log";
import { EVENT_PROMPT_VERSION } from "../llm/prompts/event";
import { publishableMove, type PriceMove } from "../llm/prompts/price-moves";

/** Metrics shown on the research page. Banks get P/B and ROE inputs instead of EV-style lines. */
const CORE_METRICS = [
  "revenue", "cost_of_revenue", "gross_profit", "operating_income", "net_income", "eps_diluted",
  "operating_cash_flow", "capex", "cash_and_equivalents", "total_assets", "total_liabilities",
  "stockholders_equity", "long_term_debt", "shares_outstanding",
];
const BANK_METRICS = [
  "revenue", "total_net_revenue", "net_interest_income", "noninterest_income", "provision_for_credit_losses",
  "noninterest_expense", "net_income", "net_income_to_common", "eps_diluted", "total_assets",
  "total_deposits", "loans_net", "stockholders_equity", "preferred_equity", "shares_outstanding",
];

const QUARTERS_SHOWN = 8;
const YEARS_SHOWN = 5;
const EVENTS_SHOWN = 50;
const EXCERPT_CHARS = 500;
const ABOUT_SOURCE_CHARS = 6_000;
const ABOUT_TARGET_CHARS = 900;
const ABOUT_MAX_CHARS = 1_400;

export interface Company {
  ticker: string;
  cik: string;
  name: string;
  exchange: string | null;
  sicCode: string | null;
  fiscalYearEnd: string | null;
  filerType: string;
  ipoDate: string | null;
  isBank: boolean;
}

export interface PeriodValues {
  fiscalYear: number;
  fiscalPeriod: string;
  /** null when the company hasn't reported this period (shown as an empty column). */
  periodEnd: string | null;
  /** Metrics in this period that were derived (e.g. Q4 = FY - Q1..Q3). */
  derived: string[];
  values: Record<string, number | null>;
}

export interface EventItem {
  id: string;
  date: string;
  type: string;
  title: string;
  sourceUrl: string | null;
  accessionNo: string | null;
  /** Null until someone first opens this event. */
  summary: EventSummary | null;
  /** For a big-move marker (type "news"): the move and the reason reported for it. */
  move: PriceMove | null;
}

export interface OverviewData {
  company: Company;
  asOf: {
    prices: string | null;
    financials: string | null;
    events: string | null;
    earnings: string | null;
    sections: string | null;
  };
  prices: {
    currency: string;
    latest: { date: string; close: number; adjClose: number | null } | null;
    bars: { date: string; open: number | null; high: number | null; low: number | null; close: number; adjClose: number | null; volume: number | null }[];
  };
  financials: {
    unit: string;
    metrics: string[];
    quarters: PeriodValues[];
    annual: PeriodValues[];
  };
  /** Latest events, newest first (filings/news list). */
  events: EventItem[];
  /** Every event inside the price window, oldest first (chart markers). */
  chartEvents: EventItem[];
  /** Opening paragraphs of the business section, quoted verbatim from the filing. */
  about: { text: string; form: string; filingDate: string; docUrl: string | null } | null;
  earnings: {
    past: { fiscalYear: number; fiscalPeriod: string; periodEnd: string | null; reportDate: string; revenue: number | null; epsDiluted: number | null }[];
    next: { fiscalYear: number; fiscalPeriod: string; reportDate: string; isEstimated: true } | null;
  };
  sections: { section: string; form: string; accessionNo: string; filingDate: string; tokenCount: number; excerpt: string }[];
  aiSummaries: [];
  compSet: null;
}

export type FactRow = {
  metric: string;
  period_type: string;
  period_end: string;
  fiscal_year: number;
  fiscal_period: string;
  value: number;
  is_derived: boolean;
  filed_date: string | null;
};

const prevQuarter = (fy: number, q: number) => (q === 1 ? [fy - 1, 4] : [fy, q - 1]) as [number, number];

/**
 * Pivots facts into a continuous run of periods ending at the latest reported one. Periods the
 * company hasn't reported come back with null values, not as errors or gaps.
 */
export function pivot(facts: FactRow[], metrics: string[], kind: "quarter" | "annual", count = kind === "annual" ? YEARS_SHOWN : QUARTERS_SHOWN): PeriodValues[] {
  const flows = facts.filter((f) => f.period_type === kind);
  const instantsByEnd = new Map<string, FactRow[]>();
  for (const f of facts) if (f.period_type === "instant") instantsByEnd.set(f.period_end, [...(instantsByEnd.get(f.period_end) ?? []), f]);

  const byLabel = new Map<string, FactRow[]>();
  for (const f of flows) byLabel.set(`${f.fiscal_year}${f.fiscal_period}`, [...(byLabel.get(`${f.fiscal_year}${f.fiscal_period}`) ?? []), f]);
  const latest = [...flows].sort((a, b) => a.period_end.localeCompare(b.period_end)).at(-1);
  if (!latest) return [];

  const labels: [number, string][] = [];
  if (kind === "annual") {
    for (let i = count - 1; i >= 0; i--) labels.push([latest.fiscal_year - i, "FY"]);
  } else {
    let [fy, q] = [latest.fiscal_year, Number(latest.fiscal_period.slice(1))];
    const run: [number, number][] = [];
    for (let i = 0; i < count; i++) {
      run.unshift([fy, q]);
      [fy, q] = prevQuarter(fy, q);
    }
    labels.push(...run.map(([y, n]) => [y, `Q${n}`] as [number, string]));
  }

  return labels.map(([fy, fp]) => {
    const rows = byLabel.get(`${fy}${fp}`) ?? [];
    const periodEnd = rows[0]?.period_end ?? null;
    const instants = periodEnd ? (instantsByEnd.get(periodEnd) ?? []) : [];
    const values: Record<string, number | null> = {};
    for (const m of metrics) values[m] = [...rows, ...instants].find((r) => r.metric === m)?.value ?? null;
    return {
      fiscalYear: fy,
      fiscalPeriod: fp,
      periodEnd,
      derived: rows.filter((r) => r.is_derived && metrics.includes(r.metric)).map((r) => r.metric).sort(),
      values,
    };
  });
}

type EventRow = {
  id: string; date: string; type: string; title: string; source_url: string | null; accession_no: string | null;
  summary_content: { headline: string; summary: string; partial?: boolean; moves?: PriceMove[] } | null;
  summary_generated_at: string | null;
  summary_prompt_version: string | null;
};

const EVENT_COLUMNS = `e.id, e.date, e.type, e.title, e.source_url, e.accession_no,
  s.content_json as summary_content, s.generated_at as summary_generated_at, s.prompt_version as summary_prompt_version`;

function movedOn(e: EventRow): PriceMove | null {
  const move = e.summary_content?.moves?.find((m) => m.date === e.date);
  return move ? publishableMove(move) : null;
}

const toEventItem = (e: EventRow): EventItem => ({
  id: e.id,
  date: e.date,
  type: e.type,
  title: e.title,
  sourceUrl: e.source_url,
  accessionNo: e.accession_no,
  summary: e.summary_content && e.summary_prompt_version === EVENT_PROMPT_VERSION ? toEventSummary(e.summary_content, e.summary_generated_at!) : null,
  move: movedOn(e),
});

/**
 * The opening paragraphs of a business section: whole paragraphs (short heading lines dropped)
 * until about ABOUT_TARGET_CHARS, cut at a sentence end. Quoted verbatim, never rewritten.
 */
export function aboutExcerpt(text: string): string | null {
  const paragraphs = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 80 && /[.!?"]$/.test(l));
  let out = "";
  for (const p of paragraphs) {
    if (out.length >= ABOUT_TARGET_CHARS) break;
    out += (out ? "\n\n" : "") + p;
  }
  if (out.length > ABOUT_MAX_CHARS) {
    const cut = out.slice(0, ABOUT_MAX_CHARS);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(".\n"));
    out = end > ABOUT_TARGET_CHARS / 2 ? cut.slice(0, end + 1) : cut;
  }
  return out || null;
}

/** Everything a research page needs, read only from the database. Returns null for an unknown ticker. */
export async function readOverview(q: Queryable, ticker: string): Promise<OverviewData | null> {
  const [t] = await q.query<{
    ticker: string; cik: string; name: string; exchange: string | null; sic_code: string | null;
    fiscal_year_end: string | null; filer_type: string; ipo_date: string | null; is_bank: boolean;
  }>("select ticker, cik, name, exchange, sic_code, fiscal_year_end, filer_type, ipo_date, is_bank from tickers where ticker = $1", [ticker]);
  if (!t) return null;
  const metrics = t.is_bank ? BANK_METRICS : CORE_METRICS;

  const [bars, facts, events, earnings, sections, submissions, business] = await Promise.all([
    q.query<{ date: string; open: number | null; high: number | null; low: number | null; close: number; adj_close: number | null; volume: number | null; currency: string }>(
      "select date, open, high, low, close, adj_close, volume, currency from price_bars where ticker = $1 order by date",
      [ticker],
    ),
    q.query<FactRow>(
      `select metric, period_type, period_end, fiscal_year, fiscal_period, value, is_derived, filed_date
       from financial_facts where ticker = $1 and metric = any($2::text[]) order by period_end`,
      [ticker, metrics],
    ),
    q.query<EventRow>(
      `select ${EVENT_COLUMNS} from events e left join ai_summaries s on s.id = e.summary_id
       where e.ticker = $1 and e.type <> 'news' order by e.date desc, e.accession_no desc limit $2`,
      [ticker, EVENTS_SHOWN],
    ),
    q.query<{ fiscal_year: number; fiscal_period: string; period_end: string | null; report_date: string; is_estimated_date: boolean; revenue: number | null; eps_diluted: number | null }>(
      "select fiscal_year, fiscal_period, period_end, report_date, is_estimated_date, revenue, eps_diluted from earnings where ticker = $1 order by report_date desc",
      [ticker],
    ),
    q.query<{ section: string; form: string; accession_no: string; filing_date: string; token_count: number; excerpt: string }>(
      `select s.section, f.form, s.accession_no, f.filing_date, s.token_count, left(s.text, $2) as excerpt
       from filing_sections s join filings f using (accession_no) where f.ticker = $1 order by s.section`,
      [ticker, EXCERPT_CHARS],
    ),
    getRefreshEntry(q, "edgar", `submissions:${ticker}`),
    q.query<{ form: string; filing_date: string; doc_url: string | null; text: string }>(
      `select f.form, f.filing_date, f.doc_url, left(s.text, $2) as text
       from filing_sections s join filings f using (accession_no)
       where f.ticker = $1 and s.section in ('10K_1_business', 'S1_business')
       order by f.filing_date desc limit 1`,
      [ticker, ABOUT_SOURCE_CHARS],
    ),
  ]);

  const firstBar = bars[0]?.date;
  const chartEvents = firstBar
    ? await q.query<EventRow>(
        `select ${EVENT_COLUMNS} from events e left join ai_summaries s on s.id = e.summary_id
         where e.ticker = $1 and e.date >= $2 order by e.date, e.accession_no`,
        [ticker, firstBar],
      )
    : [];
  const about = business[0] ? aboutExcerpt(business[0].text) : null;

  const latestBar = bars.at(-1);
  const past = earnings.filter((e) => !e.is_estimated_date);
  const next = earnings.find((e) => e.is_estimated_date);
  const latestFiled = facts.map((f) => f.filed_date).filter((d): d is string => !!d).sort().at(-1) ?? null;

  return {
    company: {
      ticker: t.ticker, cik: t.cik, name: t.name, exchange: t.exchange, sicCode: t.sic_code,
      fiscalYearEnd: t.fiscal_year_end, filerType: t.filer_type, ipoDate: t.ipo_date, isBank: t.is_bank,
    },
    asOf: {
      prices: latestBar?.date ?? null,
      financials: latestFiled,
      events: submissions?.last_fetched_at ?? null,
      earnings: past[0]?.report_date ?? null,
      sections: sections[0]?.filing_date ?? null,
    },
    prices: {
      currency: latestBar?.currency ?? "USD",
      latest: latestBar ? { date: latestBar.date, close: latestBar.close, adjClose: latestBar.adj_close } : null,
      bars: bars.map((b) => ({ date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, adjClose: b.adj_close, volume: b.volume })),
    },
    financials: { unit: "USD", metrics, quarters: pivot(facts, metrics, "quarter"), annual: pivot(facts, metrics, "annual") },
    events: events.map(toEventItem),
    chartEvents: chartEvents.map(toEventItem).filter((e) => e.type !== "news" || e.move),
    about:
      about && business[0]
        ? { text: about, form: business[0].form, filingDate: business[0].filing_date, docUrl: business[0].doc_url }
        : null,
    earnings: {
      past: past.map((e) => ({ fiscalYear: e.fiscal_year, fiscalPeriod: e.fiscal_period, periodEnd: e.period_end, reportDate: e.report_date, revenue: e.revenue, epsDiluted: e.eps_diluted })),
      next: next ? { fiscalYear: next.fiscal_year, fiscalPeriod: next.fiscal_period, reportDate: next.report_date, isEstimated: true } : null,
    },
    sections: sections.map((s) => ({ section: s.section, form: s.form, accessionNo: s.accession_no, filingDate: s.filing_date, tokenCount: s.token_count, excerpt: s.excerpt })),
    aiSummaries: [],
    compSet: null,
  };
}
