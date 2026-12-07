import { SP500_AS_OF, SP500_MEMBERS } from "./sp500-list";

export { SP500_AS_OF };

/**
 * The test tickers (CLAUDE.md) always get the full analysis, including the two outside the index
 * (GPRE, SPCX), so every data-layer change keeps running on all five.
 */
const TEST_TICKERS = ["AAPL", "NVDA", "GPRE", "SPCX", "JPM"] as const;

const COVERED = new Set<string>([...SP500_MEMBERS.map(([t]) => t), ...TEST_TICKERS]);

/**
 * Whether a ticker gets AI analysis (description, peer pick, comps explanation, Bull & Bear,
 * big-move reasons, event summaries). Others still get filings, financials, and prices. Text
 * already written for a ticker stays readable either way: this only decides what new text is paid for.
 */
export function aiCovered(ticker: string): boolean {
  return COVERED.has(ticker.trim().toUpperCase());
}

export const sp500Count = SP500_MEMBERS.length;
