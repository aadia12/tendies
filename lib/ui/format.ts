/**
 * Display formatting for the UI layer. The data layer stores raw numbers with units and never
 * formats; everything human-readable is produced here.
 */

const MINUS = "−";

const sign = (v: number) => (v < 0 ? MINUS : "");

function compact(abs: number): string {
  const units: [number, string][] = [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ];
  for (const [size, suffix] of units) {
    if (abs >= size) {
      const n = abs / size;
      return `${n >= 10 ? n.toFixed(1) : n.toFixed(2)}${suffix}`;
    }
  }
  return abs.toFixed(0);
}

/** $102.5B, −$1.20B, $950K */
export function formatMoney(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${sign(v)}$${compact(Math.abs(v))}`;
}

/** $1.84, −$0.12 */
export function formatPerShare(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${sign(v)}$${Math.abs(v).toFixed(2)}`;
}

/** 15.1B shares */
export function formatShares(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return compact(Math.abs(v));
}

/** $347.73 */
export function formatPrice(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Change from `prev` to `cur`: { abs: "+2.10", pct: "+0.61%" }. */
export function formatChange(cur: number, prev: number): { abs: string; pct: string; direction: "up" | "down" | "flat" } {
  const d = cur - prev;
  const pct = prev === 0 ? 0 : (d / prev) * 100;
  const s = d > 0 ? "+" : d < 0 ? MINUS : "";
  return {
    abs: `${s}${Math.abs(d).toFixed(2)}`,
    pct: `${s}${Math.abs(pct).toFixed(2)}%`,
    direction: d > 0 ? "up" : d < 0 ? "down" : "flat",
  };
}

/** 'YYYY-MM-DD' -> "Oct 23, 2026". Calendar dates are rendered in UTC so they never shift a day. */
export function formatDate(ymd: string | null | undefined): string {
  if (!ymd) return "—";
  return new Date(`${ymd.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** ISO timestamp -> "Oct 24, 2026, 8:18 PM ET" (market time for display only). */
export function formatTimestampEt(iso: string | null | undefined): string {
  if (!iso) return "—";
  const s = new Date(iso).toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  });
  return `${s} ET`;
}

/** 15.9× */
export function formatMultiple(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)}×`;
}

/** 0.487 -> "48.7%", −0.237 -> "−23.7%" */
export function formatPercent(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const pct = Math.abs(v * 100);
  return `${sign(v)}${pct >= 1000 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

/** "Q4 FY25", "FY2025" */
export function periodLabel(fiscalYear: number, fiscalPeriod: string): string {
  if (fiscalPeriod === "FY") return `FY${fiscalYear}`;
  return `${fiscalPeriod} FY${String(fiscalYear).slice(-2)}`;
}

const PER_SHARE = new Set(["eps_diluted", "eps_basic", "dividends_per_share"]);
const SHARE_COUNTS = new Set(["shares_outstanding", "shares_basic_weighted", "shares_diluted_weighted"]);

export function formatMetric(metric: string, v: number | null | undefined): string {
  if (PER_SHARE.has(metric)) return formatPerShare(v);
  if (SHARE_COUNTS.has(metric)) return formatShares(v);
  return formatMoney(v);
}

export const METRIC_LABELS: Record<string, string> = {
  revenue: "Revenue",
  gross_profit: "Gross profit",
  operating_income: "Operating income",
  net_income: "Net income",
  eps_diluted: "EPS (diluted)",
  operating_cash_flow: "Operating cash flow",
  capex: "Capital expenditures",
  cash_and_equivalents: "Cash & equivalents",
  total_assets: "Total assets",
  total_liabilities: "Total liabilities",
  stockholders_equity: "Shareholders' equity",
  long_term_debt: "Long-term debt",
  shares_outstanding: "Shares outstanding",
  total_net_revenue: "Total net revenue",
  net_interest_income: "Net interest income",
  noninterest_income: "Noninterest income",
  provision_for_credit_losses: "Provision for credit losses",
  noninterest_expense: "Noninterest expense",
  net_income_to_common: "Net income to common",
  total_deposits: "Deposits",
  loans_net: "Loans, net",
  preferred_equity: "Preferred equity",
};

export const metricLabel = (metric: string) => METRIC_LABELS[metric] ?? metric.replace(/_/g, " ");

export const EVENT_TYPE_LABELS: Record<string, string> = {
  earnings: "Earnings",
  "8k": "8-K",
  periodic_filing: "10-K / 10-Q",
  insider: "Insider",
  press_release: "Press release",
  news: "News",
};
