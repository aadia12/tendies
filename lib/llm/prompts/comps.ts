import "server-only";
import { z } from "zod";
import { leadMeasures, type LeadReason } from "../../comps/lead-measure";
import type { CompanyMultiples, MultipleKey } from "../../comps/multiples";
import type { CompsData } from "../../data/comps";

export const COMPS_PROMPT_VERSION = "comps-7";
/** Output ceiling, thinking included. */
export const COMPS_MAX_TOKENS = 1_500;

export const CompsAnalysisSchema = z.object({ summary: z.string() });
export type CompsAnalysisContent = z.infer<typeof CompsAnalysisSchema>;

export const COMPS_SYSTEM = `You explain how a company is valued against its peers to someone new to investing, on a stock research page. You get the valuation measure that matters most for this company, and how its business compares with its peers'.

Return summary: 2 or 3 short sentences, at most 60 words, all about this company.
- First, say whether it trades at a premium or discount to its peers on lead_measure, using the percentage and both figures given, such as "Apple trades at about a 98% premium to its peers on price-to-earnings (39.9 vs. 20.1)." If why_this_measure is given, you may add a few words on it, such as "a better guide than price-to-earnings when profits are thin". Mention second_measure only if it points the other way.
- Then compare its business with its peers', using only comparisons whose difference isn't "similar":
  - If they point the same way as its valuation (stronger figures with a premium, weaker with a discount), give them as the reason, stated directly: "Investors pay more in part because its operating margin is far higher (33.2% vs. 13.1%)."
  - If they point the other way, state them plainly without inventing a reason: "That is even though its operating margin (65.2% vs. 16.5%) and revenue growth (83.4% vs. 30.6%) are far higher."
  - If there are both kinds, lead with the stronger and add the other with "despite".
  - If every comparison is "similar", say its margins and growth are close to its peers'.

Rules:
- Write about this company only. Never name or discuss individual peers, and never explain its valuation with other companies' multiples.
- Use each difference label as given. Never call a "far higher" gap small, and never call a "similar" figure higher or lower.
- Use everyday words. Write out measures in plain terms, such as "price-to-earnings", "price-to-book", or "enterprise value to EBITDA". The first time you use an enterprise value measure, add a few words on what it means, such as "what the whole business is worth against its operating profit".
- Use only the figures provided, and don't calculate new ones. A null value means the figure isn't available, so don't mention it.
- Don't bring in news, products, management, or events from outside these figures.
- Be direct. Never use "may", "might", "could", "likely", "perhaps", or "appears", and never say the figures don't explain the gap. Each figure appears once. Read the summary back and make sure no sentence contradicts another.
- Never recommend buying or selling, and never say that a stock is cheap, expensive, or mispriced.
- Plain text only, with no markdown.`;

/** One decimal, as the page shows them, so the explanation quotes the same figures as the table. */
const round1 = (v: number | null) => (v == null ? null : Math.round(v * 10) / 10);
const pct = (v: number | null) => round1(v == null ? null : v * 100);


const MEASURE_NAMES: Record<MultipleKey, string> = {
  marketCap: "market value",
  evSales: "enterprise value to sales",
  evEbitda: "enterprise value to EBITDA",
  pe: "price-to-earnings",
  pb: "price-to-book",
  roe: "return on equity",
  grossMargin: "gross margin",
  operatingMargin: "operating margin",
  revenueGrowth: "revenue growth",
};

const WHY_THIS_MEASURE: Record<LeadReason, string | null> = {
  standard: null,
  bank: "Banks are usually compared on price-to-book, since their assets are mostly loans and securities.",
  own_pe_distorted: "Its own price-to-earnings is very high or not meaningful, so it says little about value.",
  peer_pe_distorted: "Several peers have very high or not meaningful price-to-earnings, so enterprise value measures compare these companies more fairly.",
  thin_margins: "Profit margins here are thin, so small swings in profit move price-to-earnings a lot.",
};

/**
 * How far apart two percentages must be, in percentage points, to count as a real difference and as
 * a big one. Smaller gaps are "similar", so the explanation never leans on a gap that doesn't matter.
 */
const GAP_POINTS: Partial<Record<MultipleKey, { real: number; big: number }>> = {
  grossMargin: { real: 3, big: 10 },
  operatingMargin: { real: 3, big: 10 },
  revenueGrowth: { real: 5, big: 15 },
  roe: { real: 2, big: 6 },
};

type Difference = "far higher" | "higher" | "similar" | "lower" | "far lower";

export function difference(key: MultipleKey, company: number, median: number): Difference {
  const gap = GAP_POINTS[key]!;
  const points = (company - median) * 100;
  if (Math.abs(points) < gap.real) return "similar";
  if (points > 0) return points >= gap.big ? "far higher" : "higher";
  return points <= -gap.big ? "far lower" : "lower";
}

function measure(data: CompsData, key: MultipleKey) {
  return {
    name: MEASURE_NAMES[key],
    company: round1(data.target[key]),
    peer_median: round1(data.medians[key]),
    premium_or_discount_pct: pct(data.vsMedian[key] ?? null),
  };
}

/**
 * The source data behind an analysis: the measure that matters most (chosen in code, so it's always
 * the right one for the industry) and how the company's business compares. No peer-by-peer figures,
 * so the explanation stays about the company. One decimal, so tiny moves aren't a change.
 */
export function compsAnalysisInput(data: CompsData) {
  const { keys, reason } = leadMeasures(data);
  const compared: MultipleKey[] = data.kind === "bank" ? ["roe"] : ["operatingMargin", "grossMargin", "revenueGrowth"];
  return {
    company: data.target.name,
    ticker: data.target.ticker,
    prices_as_of: data.asOf,
    figures_are_trailing_twelve_months: true,
    lead_measure: keys[0] ? measure(data, keys[0]) : null,
    why_this_measure: WHY_THIS_MEASURE[reason],
    second_measure: keys[1] ? measure(data, keys[1]) : null,
    comparisons: compared
      .filter((k) => data.target[k] != null && data.medians[k] != null)
      .map((k) => ({
        measure: MEASURE_NAMES[k],
        company_pct: pct(data.target[k]),
        peer_median_pct: pct(data.medians[k]),
        difference: difference(k, data.target[k]!, data.medians[k]!),
      })),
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
  return hasFigure(data, data.target) && data.peers.filter((p) => hasFigure(data, p)).length >= 2 && leadMeasures(data).keys.length > 0;
}
