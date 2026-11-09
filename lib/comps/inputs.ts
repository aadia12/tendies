import "server-only";
import type { Queryable } from "../db/client";
import type { CompanyInputs } from "./multiples";

const FLOW_METRICS = [
  "revenue", "eps_diluted", "gross_profit", "cost_of_revenue", "operating_income", "net_income",
  "net_income_to_common", "shares_diluted_weighted", "depreciation_amortization", "depreciation", "amortization_intangibles",
];
const INSTANT_METRICS = ["shares_outstanding", "long_term_debt", "cash_and_equivalents", "short_term_investments", "stockholders_equity", "preferred_equity"];

/** Each company's latest close and the stored facts its multiples are computed from. */
export async function loadCompsInputs(q: Queryable, tickers: string[], names: Map<string, string>): Promise<Map<string, CompanyInputs>> {
  const [prices, flows, instants] = await Promise.all([
    q.query<{ ticker: string; date: string; close: number }>(
      "select distinct on (ticker) ticker, date, close from price_bars where ticker = any($1::text[]) order by ticker, date desc",
      [tickers],
    ),
    q.query<{ ticker: string; metric: string; period_type: string; fiscal_year: number; fiscal_period: string; period_end: string; value: number }>(
      `select ticker, metric, period_type, fiscal_year, fiscal_period, period_end, value from financial_facts
       where ticker = any($1::text[]) and metric = any($2::text[]) and period_type in ('quarter', 'annual')`,
      [tickers, FLOW_METRICS],
    ),
    q.query<{ ticker: string; metric: string; period_end: string; value: number }>(
      `select ticker, metric, period_end, value from financial_facts
       where ticker = any($1::text[]) and metric = any($2::text[]) and period_type = 'instant'`,
      [tickers, INSTANT_METRICS],
    ),
  ]);
  const out = new Map<string, CompanyInputs>();
  for (const t of tickers) {
    const price = prices.find((p) => p.ticker === t);
    out.set(t, {
      ticker: t,
      name: names.get(t) ?? t,
      price: price?.close ?? null,
      priceDate: price?.date ?? null,
      quarters: flows
        .filter((f) => f.ticker === t && f.period_type === "quarter")
        .map((f) => ({ metric: f.metric, fiscalYear: f.fiscal_year, fiscalPeriod: f.fiscal_period, periodEnd: f.period_end, value: f.value })),
      annual: flows
        .filter((f) => f.ticker === t && f.period_type === "annual")
        .map((f) => ({ metric: f.metric, fiscalYear: f.fiscal_year, periodEnd: f.period_end, value: f.value })),
      instants: instants.filter((f) => f.ticker === t).map((f) => ({ metric: f.metric, periodEnd: f.period_end, value: f.value })),
    });
  }
  return out;
}
