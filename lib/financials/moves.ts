import type { PricePoint } from "./risk";

export interface BigMove {
  date: string;
  /** Percent change from the previous close: 6.3 means up 6.3%. */
  pct: number;
}

/** A move counts when it's unusual for this stock, and large enough to matter on any stock. */
const UNUSUAL_MULTIPLE = 2.5;
const MIN_MOVE = 0.03;

/**
 * A stock's biggest one-day moves, largest first, leaving out days a filing already explains. A
 * filing can drive the move on its own date or, when filed after the close, on the next trading
 * day, so anything filed from the previous bar through this one counts.
 */
export function findBigMoves(allPoints: PricePoint[], filingDates: string[]): BigMove[] {
  const points = allPoints.filter((p) => p.close > 0);
  const returns = points.slice(1).map((p, i) => ({ date: p.date, prev: points[i]!.date, change: p.close / points[i]!.close - 1 }));
  if (returns.length < 2) return [];
  const average = returns.reduce((s, r) => s + r.change, 0) / returns.length;
  const deviation = Math.sqrt(returns.reduce((s, r) => s + (r.change - average) ** 2, 0) / returns.length);
  const threshold = Math.max(UNUSUAL_MULTIPLE * deviation, MIN_MOVE);
  return returns
    .filter((r) => Math.abs(r.change) >= threshold)
    .filter((r) => !filingDates.some((d) => d >= r.prev && d <= r.date))
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
    .map((r) => ({ date: r.date, pct: Number((r.change * 100).toFixed(1)) }));
}
