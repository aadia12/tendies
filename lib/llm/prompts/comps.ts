import "server-only";
import { z } from "zod";
import type { CompanyMultiples, MultipleKey } from "../../comps/multiples";
import type { CompsData } from "../../data/comps";

export const COMPS_PROMPT_VERSION = "comps-6";
/** Output ceiling, thinking included. */
export const COMPS_MAX_TOKENS = 1_500;

export const CompsAnalysisSchema = z.object({ summary: z.string() });
export type CompsAnalysisContent = z.infer<typeof CompsAnalysisSchema>;

export const COMPS_SYSTEM = `You explain how a company is valued against its peers to someone new to investing, on a stock research page. You get valuation and profitability figures for the company and its peers.

Return summary: 2 or 3 short sentences, at most 60 words.
- First, say whether it trades at a premium or discount to its peers on its most telling valuation measure, using the percentage given, such as "Apple trades at about a 98% premium to its peers on price-to-earnings (39.9 vs. 20.1)." Mention a second measure only if it tells a different story.
- Then give the reason in one clean sentence, stated directly, such as "Investors pay more in part because its operating margin is far higher (33.2% vs. 13.1%), despite slower revenue growth (14.2% vs. 17.9%)." or "It trades lower in part due to falling revenue (down 23.7% vs. peers up 1.3%)." Use one main reason, and add one "despite" clause only if a figure cuts the other way. If the company's own figures beat its peers yet it trades at a discount (or the reverse), the reason is that some peers' multiples are unusually high (or low), so name those peers, such as "It trades lower in part because AMD (92.1) and Marvell (88.3) have very high price-to-earnings, which lifts the peer median." Never explain a multiple with itself, such as "it trades lower because it has a lower multiple".

Rules:
- Use everyday words. Write out measures in plain terms, such as "price-to-earnings" or "price-to-book". For an enterprise value measure, say "enterprise value to EBITDA, a measure of what the whole business is worth against its operating profit".
- Use only the figures provided, and don't calculate new ones. A null value means the figure isn't available, so don't mention it. pe_not_meaningful means losses over the last twelve months.
- Don't bring in news, products, management, or events from outside these figures.
- Be direct. Never use "may", "might", "could", "likely", "perhaps", or "appears", and never say the figures don't explain the gap. Pick the figures that best support the reason. Each figure appears once. Read the sentence back and make sure it makes sense.
- Never recommend buying or selling, and never say that a stock is cheap, expensive, or mispriced.
- Plain text only, with no markdown.`;

const sig = (v: number | null) => (v == null ? null : Number(v.toPrecision(3)));
const pct = (v: number | null) => (v == null ? null : sig(v * 100));

const FIELD: Record<MultipleKey, { name: string; value: (v: number | null) => number | null }> = {
  marketCap: { name: "market_cap_usd_billions", value: (v) => (v == null ? null : sig(v / 1e9)) },
  evSales: { name: "ev_to_sales", value: sig },
  evEbitda: { name: "ev_to_ebitda", value: sig },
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
      (Object.keys(data.vsMedian) as MultipleKey[]).map((k) => [FIELD[k].name, pct(data.vsMedian[k] ?? null)]),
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
