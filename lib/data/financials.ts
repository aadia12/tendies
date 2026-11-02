import "server-only";
import type { Queryable } from "../db/client";
import { trimLeadingEmpty, withMargins } from "../financials/periods";
import { pivot, type FactRow, type PeriodValues } from "./read-overview";

const QUARTERS_FULL = 16;
const YEARS_FULL = 8;

export interface MetricGroup {
  title: string;
  metrics: string[];
}

const STANDARD_GROUPS: MetricGroup[] = [
  {
    title: "What it earned",
    metrics: [
      "revenue", "cost_of_revenue", "gross_profit", "gross_margin", "research_and_development", "sga", "operating_expenses",
      "operating_income", "operating_margin", "interest_expense", "income_tax", "net_income", "net_margin", "eps_diluted",
      "eps_basic", "shares_diluted_weighted",
    ],
  },
  {
    title: "Cash in and out",
    metrics: ["operating_cash_flow", "capex", "depreciation_amortization", "stock_based_comp", "share_repurchases", "dividends_paid", "dividends_per_share"],
  },
  {
    title: "What it owns and owes",
    metrics: [
      "cash_and_equivalents", "short_term_investments", "total_current_assets", "total_assets", "total_current_liabilities",
      "long_term_debt", "total_liabilities", "stockholders_equity", "shares_outstanding",
    ],
  },
];

const BANK_GROUPS: MetricGroup[] = [
  {
    title: "What it earned",
    metrics: [
      "revenue", "net_interest_income", "noninterest_income", "provision_for_credit_losses", "noninterest_expense", "net_income",
      "net_income_to_common", "net_margin", "eps_diluted",
    ],
  },
  { title: "Cash returned to shareholders", metrics: ["share_repurchases", "dividends_paid", "dividends_per_share"] },
  {
    title: "What it owns and owes",
    metrics: ["total_deposits", "loans_net", "cash_and_equivalents", "total_assets", "long_term_debt", "total_liabilities", "stockholders_equity", "preferred_equity", "shares_outstanding"],
  },
];

export interface FullFinancials {
  unit: string;
  groups: MetricGroup[];
  quarters: PeriodValues[];
  annual: PeriodValues[];
}

/** Every stored metric for the Financials tab, with margins, grouped in plain terms. Empty rows are dropped. */
export async function readFullFinancials(q: Queryable, ticker: string, isBank: boolean): Promise<FullFinancials> {
  const facts = await q.query<FactRow>(
    `select metric, period_type, period_end, fiscal_year, fiscal_period, value, is_derived, filed_date
     from financial_facts where ticker = $1 order by period_end`,
    [ticker],
  );
  const stored = [...new Set(facts.map((f) => f.metric))];
  const periods = (kind: "quarter" | "annual", count: number) => trimLeadingEmpty(pivot(facts, stored, kind, count)).map(withMargins);
  const quarters = periods("quarter", QUARTERS_FULL);
  const annual = periods("annual", YEARS_FULL);

  const hasData = (m: string) => [...quarters, ...annual].some((p) => p.values[m] != null);
  const groups = (isBank ? BANK_GROUPS : STANDARD_GROUPS)
    .map((g) => ({ ...g, metrics: g.metrics.filter(hasData) }))
    .filter((g) => g.metrics.length > 0);
  return { unit: "USD", groups, quarters, annual };
}
