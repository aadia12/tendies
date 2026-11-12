/**
 * Display formatting for the UI layer. The data layer stores raw numbers with units and never
 * formats; everything human-readable is produced here. One decimal throughout ($102.5B, 48.7%,
 * 15.9×), except share prices and per-share figures, which keep cents.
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
      return `${n.toFixed(1)}${suffix}`;
    }
  }
  return abs.toFixed(0);
}

/** $102.5B, −$1.2B, $950.0K */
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

/** Change from `prev` to `cur`: { abs: "+2.10", pct: "+0.6%" }. The price change keeps cents. */
export function formatChange(cur: number, prev: number): { abs: string; pct: string; direction: "up" | "down" | "flat" } {
  const d = cur - prev;
  const pct = prev === 0 ? 0 : (d / prev) * 100;
  const s = d > 0 ? "+" : d < 0 ? MINUS : "";
  return {
    abs: `${s}${Math.abs(d).toFixed(2)}`,
    pct: `${s}${Math.abs(pct).toFixed(1)}%`,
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

/** 1.89 -> "1.9". Rounds half up, which toFixed doesn't always do (1.95 -> "1.9"). */
export const oneDecimal = (v: number) => (Math.round(v * 10) / 10).toFixed(1);

const MILLIONS_OVER_A_BILLION = /\$(\d{1,3}(?:,\d{3})+|\d{4,})(\.\d+)? million\b/g;
const LONG_SCALED_MONEY = /\$(\d+\.\d{2,}) (thousand|million|billion|trillion)\b/g;
const LONG_DECIMAL = /(?<![$\d.,])(\d+\.\d{2,})(?![\d.])/g;

/**
 * Brings numbers in AI-written text in line with the rest of the page: one decimal ("5.45%" ->
 * "5.5%", "4.62 vs. 6.12" -> "4.6 vs. 6.1"), and large millions as billions ("$123,301 million" ->
 * "$123.3 billion"). Dollar amounts on their own, like "$0.35" a share, keep their cents. Applied
 * when shown, so saved text benefits without being rewritten.
 */
export function tidyNumbers(text: string): string {
  return text
    .replace(MILLIONS_OVER_A_BILLION, (_, whole: string, frac: string | undefined) => `$${oneDecimal(Number(whole.replace(/,/g, "") + (frac ?? "")) / 1000)} billion`)
    .replace(LONG_SCALED_MONEY, (_, n: string, unit: string) => `$${oneDecimal(Number(n))} ${unit}`)
    .replace(LONG_DECIMAL, (n: string) => oneDecimal(Number(n)));
}

/** "Q4 FY25", "FY2025" */
export function periodLabel(fiscalYear: number, fiscalPeriod: string): string {
  if (fiscalPeriod === "FY") return `FY${fiscalYear}`;
  return `${fiscalPeriod} FY${String(fiscalYear).slice(-2)}`;
}

const PER_SHARE = new Set(["eps_diluted", "eps_basic", "dividends_per_share"]);
const SHARE_COUNTS = new Set(["shares_outstanding", "shares_basic_weighted", "shares_diluted_weighted"]);

const PERCENTAGES = new Set(["gross_margin", "operating_margin", "net_margin"]);

export function formatMetric(metric: string, v: number | null | undefined): string {
  if (PERCENTAGES.has(metric)) return formatPercent(v);
  if (PER_SHARE.has(metric)) return formatPerShare(v);
  if (SHARE_COUNTS.has(metric)) return formatShares(v);
  return formatMoney(v);
}

export const METRIC_LABELS: Record<string, string> = {
  revenue: "Revenue",
  cost_of_revenue: "Cost of sales",
  gross_profit: "Gross profit",
  gross_margin: "Gross margin",
  research_and_development: "Research and development",
  sga: "Sales, general and admin costs",
  operating_expenses: "Operating expenses",
  operating_income: "Operating income",
  operating_margin: "Operating margin",
  interest_expense: "Interest paid on debt",
  income_tax: "Income tax",
  net_income: "Net income",
  net_margin: "Net margin",
  eps_diluted: "Earnings per share",
  eps_basic: "Earnings per share (basic)",
  shares_diluted_weighted: "Average shares (diluted)",
  shares_basic_weighted: "Average shares (basic)",
  operating_cash_flow: "Operating cash flow",
  capex: "Capital expenditures",
  depreciation_amortization: "Depreciation and amortization",
  stock_based_comp: "Stock-based pay",
  share_repurchases: "Share buybacks",
  dividends_paid: "Dividends paid",
  dividends_per_share: "Dividends per share",
  cash_and_equivalents: "Cash",
  short_term_investments: "Short-term investments",
  total_current_assets: "Current assets",
  total_assets: "Total assets",
  total_current_liabilities: "Current liabilities",
  total_liabilities: "Total liabilities",
  stockholders_equity: "Shareholders' equity",
  long_term_debt: "Long-term debt",
  shares_outstanding: "Shares outstanding",
  total_net_revenue: "Total revenue",
  net_interest_income: "Net interest income",
  noninterest_income: "Fee and other income",
  provision_for_credit_losses: "Set aside for bad loans",
  noninterest_expense: "Operating costs",
  net_income_to_common: "Net income to common shareholders",
  total_deposits: "Deposits",
  loans_net: "Loans",
  preferred_equity: "Preferred stock",
};

/** One plain-English line shown with a metric. */
export const METRIC_HELP: Record<string, string> = {
  revenue: "The money the company brought in from customers.",
  cost_of_revenue: "What it cost to make or deliver what the company sold.",
  gross_profit: "Revenue left after the direct cost of what was sold.",
  gross_margin: "The share of each sales dollar left after the direct cost of what was sold.",
  operating_income: "Profit from running the business, before interest and taxes.",
  operating_margin: "The share of each sales dollar left after the costs of running the business.",
  net_income: "The profit left after all costs, interest, and taxes.",
  net_margin: "The share of each sales dollar kept as profit after everything.",
  eps_diluted: "Net income divided by the number of shares, counting shares that could be issued.",
  operating_cash_flow: "Cash the business actually generated from its day-to-day operations.",
  capex: "Cash spent on long-term assets like buildings and equipment.",
  depreciation_amortization: "The cost of long-term assets, spread out over the years they're used.",
  long_term_debt: "Money the company owes that's due more than a year from now.",
  stockholders_equity: "What would be left for shareholders if the company paid off everything it owes.",
  net_interest_income: "What a bank earns on loans minus what it pays on deposits.",
  noninterest_income: "What a bank earns outside of lending, such as fees and trading.",
  provision_for_credit_losses: "Money a bank sets aside for loans it expects won't be repaid.",
  total_deposits: "Money customers keep at the bank.",
  loans_net: "Money the bank has lent out, less what it expects to lose.",
};

/** Initials and names like "HP", "AT&T", and "3M". */
const KEEP_IN_CAPITALS = /^(?:[A-Z]{1,2}|.*[&\d].*)$/;
const COMMON_SHORT_WORDS = new Set(["CO", "OF", "DE", "IN", "AN", "AS", "AT", "BY", "ON", "OR", "TO"]);

/** "MICROSOFT CORP" -> "Microsoft Corp". SEC names are often all caps; mixed-case names stay as they are. */
export function companyName(name: string): string {
  if (name !== name.toUpperCase()) return name;
  if (/^\S{1,5}$/.test(name)) return name; // "AMD" is a name, not a word in capitals
  return name
    .split(" ")
    .map((word) => (KEEP_IN_CAPITALS.test(word) && !COMMON_SHORT_WORDS.has(word) ? word : word.charAt(0) + word.slice(1).toLowerCase()))
    .join(" ");
}

export const metricLabel = (metric: string) => METRIC_LABELS[metric] ?? metric.replace(/_/g, " ");

export const EVENT_TYPE_LABELS: Record<string, string> = {
  earnings: "Earnings",
  "8k": "8-K",
  periodic_filing: "10-K / 10-Q",
  insider: "Insider",
  press_release: "Press release",
  news: "Big moves",
};

/** "Also competes with Samsung Electronics (South Korea) and OpenAI (private), which don't report to the SEC, so they aren't in the table." */
export function otherCompetitorsNote(others: { name: string; home: string }[]): string | null {
  if (others.length === 0) return null;
  const names = others.map((o) => `${o.name} (${o.home})`);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `Also competes with ${list}, which ${others.length === 1 ? "doesn't" : "don't"} report to the SEC, so ${others.length === 1 ? "it isn't" : "they aren't"} in the table.`;
}

/** A line whose peers are already listed under a bigger line: "AMD and Intel, listed above." */
export function alsoListedNote(tickers: string[]): string | null {
  if (tickers.length === 0) return null;
  const list = tickers.length === 1 ? tickers[0] : `${tickers.slice(0, -1).join(", ")} and ${tickers.at(-1)}`;
  return `${list}, listed above.`;
}

/** What a business line with no peer in the table says instead. */
export const noPeerForLine = (line: { seats?: number }) =>
  line.seats === 0 ? "Too small a part of revenue for a peer of its own." : "No comparable U.S.-listed company found.";

/** "Starlink internet, about 55% of revenue". An estimated split says "roughly". */
export function businessLineLabel(line: { name: string; sharePct: number; basis: "reported" | "estimated" }): string {
  const share = line.sharePct < 1 ? "under 1%" : `${Math.round(line.sharePct)}%`;
  return `${line.name}, ${line.basis === "estimated" ? "roughly" : "about"} ${share} of revenue`;
}

/** Shown when this month's price-data requests are used up (MARKETSTACK_MONTHLY_LIMIT). */
export const PRICE_LIMIT_NOTE = "New prices are paused until next month: this month's price-data allowance is used up. Stored prices are still shown.";

/** Shown where AI text would be, for a company outside AI coverage (lib/coverage). */
export const NOT_COVERED_NOTE = "AI analysis covers S&P 500 companies for now.";
