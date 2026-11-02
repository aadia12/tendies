import type { PeriodValues } from "../data/read-overview";

export const MARGIN_METRICS = ["gross_margin", "operating_margin", "net_margin"] as const;

const ratio = (num: number | null | undefined, den: number | null | undefined) => (num == null || den == null || den <= 0 ? null : num / den);

/** Adds margins to a period's values, as raw ratios. Gross profit falls back to revenue less cost of sales. */
export function withMargins(p: PeriodValues): PeriodValues {
  const v = p.values;
  const revenue = v.revenue;
  const grossProfit = v.gross_profit ?? (revenue != null && v.cost_of_revenue != null ? revenue - v.cost_of_revenue : null);
  return {
    ...p,
    values: {
      ...v,
      gross_margin: ratio(grossProfit, revenue),
      operating_margin: ratio(v.operating_income, revenue),
      net_margin: ratio(v.net_income, revenue),
    },
  };
}

/** Drops periods before the first one with any data, so a short history isn't padded with blanks. */
export function trimLeadingEmpty(periods: PeriodValues[]): PeriodValues[] {
  const first = periods.findIndex((p) => Object.values(p.values).some((v) => v != null));
  return first < 0 ? [] : periods.slice(first);
}

const STANDARD_KEY_METRICS = ["revenue", "gross_margin", "operating_margin", "net_margin", "operating_cash_flow", "capex"];
/** Banks have no gross margin or capital spending to speak of; these are what drive them. */
const BANK_KEY_METRICS = ["revenue", "net_income", "net_margin", "net_interest_income", "total_deposits", "loans_net"];

export const keyMetricsFor = (isBank: boolean) => (isBank ? BANK_KEY_METRICS : STANDARD_KEY_METRICS);

/** The latest reported quarters for Key Metrics, oldest first. Annual figures if no quarters exist. */
export function keyMetricPeriods(quarters: PeriodValues[], annual: PeriodValues[], count = 4): PeriodValues[] {
  const reported = (list: PeriodValues[]) => list.filter((p) => p.periodEnd != null);
  const source = reported(quarters).length > 0 ? reported(quarters) : reported(annual);
  return source.slice(-count).map(withMargins);
}
