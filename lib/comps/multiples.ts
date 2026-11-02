/**
 * Comps multiples, computed from stored facts and the latest stored close. Pure: no I/O, no
 * formatting. Missing inputs give null plus a note, never an error.
 *
 * TTM uses one basis for every metric: the latest four consecutive fiscal quarters of revenue
 * (net income for banks), so margins and P/E never mix periods. Without four consecutive
 * quarters, the latest fiscal year counts if it ended within 15 months; otherwise TTM is null.
 */

export interface QuarterFact {
  metric: string;
  fiscalYear: number;
  fiscalPeriod: string; // Q1..Q4
  periodEnd: string;
  value: number;
}
export interface AnnualFact {
  metric: string;
  fiscalYear: number;
  periodEnd: string;
  value: number;
}
export interface InstantFact {
  metric: string;
  periodEnd: string;
  value: number;
}

export interface CompanyInputs {
  ticker: string;
  name: string;
  price: number | null;
  priceDate: string | null;
  quarters: QuarterFact[];
  annual: AnnualFact[];
  instants: InstantFact[];
}

export type CompsKind = "standard" | "bank";

export const STANDARD_COLUMNS = ["marketCap", "evSales", "evEbitda", "pe", "grossMargin", "operatingMargin", "revenueGrowth"] as const;
export const BANK_COLUMNS = ["marketCap", "pe", "pb", "roe"] as const;
export type MultipleKey = (typeof STANDARD_COLUMNS)[number] | (typeof BANK_COLUMNS)[number];

export type Note =
  | "no_price"
  | "no_shares"
  | "shares_approx"
  | "ttm_annual"
  | "ttm_unavailable"
  | "eps_not_positive"
  | "ebitda_not_positive"
  | "ev_partial"
  | "roe_point_in_time"
  | "growth_unavailable";

export interface CompanyMultiples {
  ticker: string;
  name: string;
  price: number | null;
  priceDate: string | null;
  shares: number | null;
  marketCap: number | null;
  enterpriseValue: number | null;
  ttmRevenue: number | null;
  ttmEps: number | null;
  /** Fiscal end of the TTM basis and how it was built. */
  ttmEnd: string | null;
  ttmBasis: "quarters" | "annual" | null;
  pe: number | null;
  evSales: number | null;
  evEbitda: number | null;
  grossMargin: number | null;
  operatingMargin: number | null;
  revenueGrowth: number | null;
  pb: number | null;
  roe: number | null;
  notes: Note[];
}

const MAX_ANNUAL_AGE_DAYS = 456; // ~15 months
const MAX_SHARE_AGE_DAYS = 400;

const days = (a: string, b: string) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;
const nextQuarter = (fy: number, fp: string): string => {
  const q = Number(fp.slice(1));
  return q === 4 ? `${fy + 1}Q1` : `${fy}Q${q + 1}`;
};
const label = (fy: number, fp: string) => `${fy}${fp}`;
const ratio = (num: number | null, den: number | null): number | null =>
  num == null || den == null || den === 0 ? null : num / den;

/** Latest instant value for a metric on or before `asOf`. */
function latestInstant(instants: InstantFact[], metric: string, asOf: string): InstantFact | null {
  return (
    instants
      .filter((f) => f.metric === metric && f.periodEnd <= asOf)
      .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd))
      .at(-1) ?? null
  );
}

/** The latest run of four consecutive quarters for `metric`, newest last. */
function lastFourConsecutive(quarters: QuarterFact[], metric: string, asOf: string): QuarterFact[] | null {
  const series = quarters
    .filter((q) => q.metric === metric && q.periodEnd <= asOf)
    .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
  const last4 = series.slice(-4);
  if (last4.length < 4) return null;
  for (let i = 1; i < 4; i++) {
    const prev = last4[i - 1]!;
    if (nextQuarter(prev.fiscalYear, prev.fiscalPeriod) !== label(last4[i]!.fiscalYear, last4[i]!.fiscalPeriod)) return null;
  }
  return last4;
}

interface Basis {
  kind: "quarters" | "annual";
  end: string;
  /** Sum (quarters) or annual value of a metric on this basis; null if any piece is missing. */
  value(metric: string): number | null;
  /** The same basis one year earlier, for growth. */
  prior(): Basis | null;
}

function quarterBasis(c: CompanyInputs, run: QuarterFact[]): Basis {
  const labels = run.map((q) => label(q.fiscalYear, q.fiscalPeriod));
  const sum = (metric: string, wanted: string[]) => {
    let total = 0;
    for (const l of wanted) {
      const f = c.quarters.find((q) => q.metric === metric && label(q.fiscalYear, q.fiscalPeriod) === l);
      if (!f) return null;
      total += f.value;
    }
    return total;
  };
  return {
    kind: "quarters",
    end: run.at(-1)!.periodEnd,
    value: (metric) => sum(metric, labels),
    prior: () => {
      const priorLabels = run.map((q) => label(q.fiscalYear - 1, q.fiscalPeriod));
      const end = c.quarters.find((q) => label(q.fiscalYear, q.fiscalPeriod) === priorLabels[3])?.periodEnd;
      if (!end) return null;
      return { kind: "quarters", end, value: (m) => sum(m, priorLabels), prior: () => null };
    },
  };
}

function annualBasis(c: CompanyInputs, fy: number): Basis | null {
  const rows = c.annual.filter((a) => a.fiscalYear === fy);
  if (rows.length === 0) return null;
  return {
    kind: "annual",
    end: rows[0]!.periodEnd,
    value: (metric) => rows.find((a) => a.metric === metric)?.value ?? null,
    prior: () => annualBasis(c, fy - 1),
  };
}

function ttmBasis(c: CompanyInputs, anchorMetric: string, asOf: string): Basis | null {
  const run = lastFourConsecutive(c.quarters, anchorMetric, asOf);
  if (run) return quarterBasis(c, run);
  const latest = c.annual
    .filter((a) => a.metric === anchorMetric && a.periodEnd <= asOf)
    .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd))
    .at(-1);
  if (latest && days(latest.periodEnd, asOf) <= MAX_ANNUAL_AGE_DAYS) return annualBasis(c, latest.fiscalYear);
  return null;
}

/** Shares: latest reported shares outstanding; else latest quarter's diluted weighted shares (approx.). */
function sharesFor(c: CompanyInputs, asOf: string, notes: Note[]): number | null {
  const reported = latestInstant(c.instants, "shares_outstanding", asOf);
  if (reported && days(reported.periodEnd, asOf) <= MAX_SHARE_AGE_DAYS) return reported.value;
  const weighted = c.quarters
    .filter((q) => q.metric === "shares_diluted_weighted" && q.periodEnd <= asOf)
    .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd))
    .at(-1);
  if (weighted) {
    notes.push("shares_approx");
    return weighted.value;
  }
  notes.push("no_shares");
  return null;
}

export function computeMultiples(c: CompanyInputs, kind: CompsKind): CompanyMultiples {
  const notes: Note[] = [];
  const asOf = c.priceDate ?? "9999-12-31";
  if (c.price == null) notes.push("no_price");

  const shares = sharesFor(c, asOf, notes);
  const marketCap = c.price != null && shares != null ? c.price * shares : null;

  const basis = ttmBasis(c, kind === "bank" ? "net_income" : "revenue", asOf);
  if (!basis) notes.push("ttm_unavailable");
  else if (basis.kind === "annual") notes.push("ttm_annual");

  const ttmRevenue = basis?.value("revenue") ?? null;
  const ttmEps = basis?.value("eps_diluted") ?? null;
  let pe: number | null = null;
  if (ttmEps != null && c.price != null) {
    if (ttmEps > 0) pe = c.price / ttmEps;
    else notes.push("eps_not_positive");
  }

  const out: CompanyMultiples = {
    ticker: c.ticker,
    name: c.name,
    price: c.price,
    priceDate: c.priceDate,
    shares,
    marketCap,
    enterpriseValue: null,
    ttmRevenue,
    ttmEps,
    ttmEnd: basis?.end ?? null,
    ttmBasis: basis?.kind ?? null,
    pe,
    evSales: null,
    evEbitda: null,
    grossMargin: null,
    operatingMargin: null,
    revenueGrowth: null,
    pb: null,
    roe: null,
    notes,
  };

  const inst = (m: string) => latestInstant(c.instants, m, asOf);

  if (kind === "standard") {
    if (marketCap != null) {
      const debt = inst("long_term_debt")?.value;
      const cash = inst("cash_and_equivalents")?.value;
      const sti = inst("short_term_investments")?.value ?? 0;
      if (debt == null || cash == null) notes.push("ev_partial");
      out.enterpriseValue = marketCap + (debt ?? 0) - (cash ?? 0) - sti;
    }
    out.evSales = ttmRevenue != null && ttmRevenue > 0 ? ratio(out.enterpriseValue, ttmRevenue) : null;
    // EBITDA = operating income + depreciation and amortization. Some filers report those two
    // separately, with no combined line; a missing amortization line just means there's little of it.
    const operatingIncome = basis?.value("operating_income") ?? null;
    const depreciationOnly = basis?.value("depreciation") ?? null;
    const depreciation =
      basis?.value("depreciation_amortization") ??
      (depreciationOnly != null ? depreciationOnly + (basis?.value("amortization_intangibles") ?? 0) : null);
    if (operatingIncome != null && depreciation != null) {
      const ebitda = operatingIncome + depreciation;
      if (ebitda > 0) out.evEbitda = ratio(out.enterpriseValue, ebitda);
      else notes.push("ebitda_not_positive");
    }
    // Many filers (Alphabet, Amazon, Qualcomm) report cost of revenue but no gross-profit line.
    const costOfRevenue = basis?.value("cost_of_revenue") ?? null;
    const grossProfit =
      basis?.value("gross_profit") ?? (ttmRevenue != null && costOfRevenue != null ? ttmRevenue - costOfRevenue : null);
    out.grossMargin = ttmRevenue != null && ttmRevenue > 0 ? ratio(grossProfit, ttmRevenue) : null;
    out.operatingMargin = ttmRevenue != null && ttmRevenue > 0 ? ratio(basis?.value("operating_income") ?? null, ttmRevenue) : null;
    const priorRevenue = basis?.prior()?.value("revenue") ?? null;
    if (ttmRevenue != null && priorRevenue != null && priorRevenue > 0) out.revenueGrowth = ttmRevenue / priorRevenue - 1;
    else notes.push("growth_unavailable");
  } else {
    // Banks: book value is common equity (total equity less preferred).
    const equity = inst("stockholders_equity");
    const preferred = inst("preferred_equity")?.value ?? 0;
    const common = equity ? equity.value - preferred : null;
    out.pb = common != null && common > 0 ? ratio(marketCap, common) : null;

    const ni = basis?.value("net_income_to_common") ?? basis?.value("net_income") ?? null;
    if (ni != null && common != null && equity) {
      const yearAgo = c.instants
        .filter((f) => f.metric === "stockholders_equity" && Math.abs(days(f.periodEnd, equity.periodEnd) - 365) <= 45)
        .at(-1);
      const yearAgoPreferred =
        yearAgo && latestInstant(c.instants, "preferred_equity", yearAgo.periodEnd)?.value;
      const commonYearAgo = yearAgo ? yearAgo.value - (yearAgoPreferred ?? 0) : null;
      if (commonYearAgo == null) notes.push("roe_point_in_time");
      out.roe = ratio(ni, commonYearAgo != null ? (common + commonYearAgo) / 2 : common);
    }
  }
  return out;
}

export function median(values: (number | null)[]): number | null {
  const v = values.filter((x): x is number => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

export const columnsFor = (kind: CompsKind): readonly MultipleKey[] => (kind === "bank" ? BANK_COLUMNS : STANDARD_COLUMNS);

/** Peer median per column, and the target's premium (+) or discount (−) to it for valuation multiples. */
export function summarize(target: CompanyMultiples, peers: CompanyMultiples[], kind: CompsKind) {
  const cols = columnsFor(kind);
  const medians = Object.fromEntries(cols.map((k) => [k, median(peers.map((p) => p[k]))])) as Record<MultipleKey, number | null>;
  const valuation: MultipleKey[] = kind === "bank" ? ["pe", "pb"] : ["evSales", "evEbitda", "pe"];
  const vsMedian = Object.fromEntries(
    valuation.map((k) => {
      const t = target[k];
      const m = medians[k];
      return [k, t != null && m != null && m !== 0 ? t / m - 1 : null];
    }),
  ) as Partial<Record<MultipleKey, number | null>>;
  return { medians, vsMedian };
}
