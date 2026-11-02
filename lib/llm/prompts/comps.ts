import "server-only";
import { z } from "zod";
import type { CompanyMultiples, MultipleKey } from "../../comps/multiples";
import type { CompsData } from "../../data/comps";

export const COMPS_PROMPT_VERSION = "comps-2";
/** Output ceiling, thinking included. */
export const COMPS_MAX_TOKENS = 2_000;

export const CompsAnalysisSchema = z.object({
  summary: z.string(),
  bulls: z.string(),
  bears: z.string(),
});
export type CompsAnalysisContent = z.infer<typeof CompsAnalysisSchema>;

export const COMPS_SYSTEM = `You write the short comps analysis on a stock research page for retail investors. You get a table of valuation and profitability figures for one company and its peers.

Return:
- summary: at most 2 sentences and 60 words on where the company sits against its peers and what stands out.
- bulls: one sentence of at most 35 words starting exactly "Bulls argue", giving the case investors make for the company's position.
- bears: one sentence of at most 35 words starting exactly "Bears point to", giving the case against.

Rules:
- Use only the figures provided. Compare them directly and pick the two or three that matter most rather than listing many.
- Don't calculate new ratios or invent combined metrics. Write large dollar amounts as a reader would, such as $5.07 trillion.
- A null value means the figure isn't available. Don't guess it, and don't read meaning into its absence. pe_not_meaningful means losses over the last twelve months.
- Don't bring in news, products, management, or events from outside these figures.
- Write for the reader of a research page. Don't mention a table, data fields, or nulls. Name metrics in plain terms, such as "price-to-earnings" or "return on equity".
- Attribute views to investors. Never recommend buying or selling, and never state as your own conclusion that a stock is cheap, expensive, or mispriced.
- Plain text only, with no markdown.`;

const sig = (v: number | null) => (v == null ? null : Number(v.toPrecision(3)));
const pct = (v: number | null) => (v == null ? null : sig(v * 100));

const FIELD: Record<MultipleKey, { name: string; value: (v: number | null) => number | null }> = {
  marketCap: { name: "market_cap_usd_billions", value: (v) => (v == null ? null : sig(v / 1e9)) },
  evSales: { name: "ev_to_sales", value: sig },
  pe: { name: "pe", value: sig },
  pb: { name: "price_to_book", value: sig },
  roe: { name: "roe_pct", value: pct },
  grossMargin: { name: "gross_margin_pct", value: pct },
  operatingMargin: { name: "operating_margin_pct", value: pct },
  revenueGrowth: { name: "revenue_growth_pct", value: pct },
};

function figures(columns: readonly MultipleKey[], values: Partial<Record<MultipleKey, number | null>>): Record<string, number | null> {
  return Object.fromEntries(columns.map((k) => [FIELD[k].name, FIELD[k].value(values[k] ?? null)]));
}

function row(data: CompsData, r: CompanyMultiples) {
  return {
    ticker: r.ticker,
    name: r.name,
    ...figures(data.columns, r),
    ...(r.notes.includes("eps_not_positive") ? { pe_not_meaningful: true } : {}),
    ...(r.notes.includes("shares_approx") ? { market_cap_approximate: true } : {}),
  };
}

/** The source data behind an analysis. Three significant digits, so tiny price moves aren't a change. */
export function compsAnalysisInput(data: CompsData) {
  return {
    kind: data.kind,
    prices_as_of: data.asOf,
    figures_are_trailing_twelve_months: true,
    company: row(data, data.target),
    peers: data.peers.map((p) => ({ ...row(data, p), why_a_peer: p.rationale })),
    peer_median: figures(data.columns, data.medians),
    premium_or_discount_to_median_pct: Object.fromEntries(
      data.columns.filter((k) => k !== "marketCap").map((k) => [FIELD[k].name, pct(data.vsMedian[k] ?? null)]),
    ),
  };
}

export const compsPrompt = (input: ReturnType<typeof compsAnalysisInput>) => JSON.stringify(input, null, 1);

/** What a new filing or peer change alters: if this differs, the analysis is out of date right away. */
export function compsAnalysisBasis(data: CompsData): string {
  return [data.target, ...data.peers].map((r) => `${r.ticker}:${r.ttmEnd ?? ""}`).join(",");
}

const hasFigure = (data: CompsData, r: CompanyMultiples) => data.columns.some((k) => k !== "marketCap" && r[k] != null);

/** A table with only market caps (e.g. a recent IPO) has nothing to analyze, so no credits are spent on it. */
export function compsAnalyzable(data: CompsData): boolean {
  return hasFigure(data, data.target) && data.peers.filter((p) => hasFigure(data, p)).length >= 2;
}
