/**
 * How much a stock moves, from daily closes. Pure: no I/O, no formatting. Past movement only.
 *
 * Volatility is the yearly-scaled standard deviation of daily returns. Beta is how much the stock
 * tends to move when the market moves 1%: the covariance of its daily returns with the market's,
 * over the variance of the market's.
 */
export interface PricePoint {
  date: string;
  close: number;
}

export interface RiskMeasures {
  /** Null when the stock's history overlaps the market's too little to be reliable. */
  beta: number | null;
  /** Null when the stock has too little history. As a ratio: 0.37 means 37% a year. */
  volatility: number | null;
  /** The market's own volatility over the same days, for comparison. */
  marketVolatility: number | null;
  /** First and last dates the figures cover. */
  from: string | null;
  to: string | null;
}

const TRADING_DAYS_PER_YEAR = 252;
/** About a year of daily returns. */
const WINDOW_RETURNS = 252;
/** About 6 months. Less than this and a beta swings too much to mean anything. */
export const MIN_BETA_RETURNS = 120;
/** About 3 months. */
export const MIN_VOLATILITY_RETURNS = 60;

const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;

function covariance(a: number[], b: number[]): number {
  const [ma, mb] = [mean(a), mean(b)];
  return a.reduce((s, x, i) => s + (x - ma) * (b[i]! - mb), 0) / (a.length - 1);
}

const annualized = (returns: number[]) => Math.sqrt(covariance(returns, returns) * TRADING_DAYS_PER_YEAR);

function dailyReturns(points: PricePoint[]): number[] {
  return points.slice(1).map((p, i) => p.close / points[i]!.close - 1);
}

export function computeRisk(allStock: PricePoint[], allMarket: PricePoint[]): RiskMeasures {
  // A close of 0 from the vendor would make a return infinite and ruin every figure.
  const stock = allStock.filter((p) => p.close > 0);
  const market = allMarket.filter((p) => p.close > 0);
  const recentStock = stock.slice(-(WINDOW_RETURNS + 1));
  const stockReturns = dailyReturns(recentStock);
  const volatility = stockReturns.length >= MIN_VOLATILITY_RETURNS ? annualized(stockReturns) : null;

  // Only days both have, so a missing vendor bar spans the same dates on each side.
  const marketByDate = new Map(market.map((p) => [p.date, p.close]));
  const shared = stock.filter((p) => marketByDate.has(p.date)).slice(-(WINDOW_RETURNS + 1));
  const sharedStock = dailyReturns(shared);
  const sharedMarket = dailyReturns(shared.map((p) => ({ date: p.date, close: marketByDate.get(p.date)! })));
  const enough = sharedStock.length >= MIN_BETA_RETURNS;
  const marketVariance = enough ? covariance(sharedMarket, sharedMarket) : 0;

  return {
    beta: enough && marketVariance > 0 ? covariance(sharedStock, sharedMarket) / marketVariance : null,
    volatility,
    marketVolatility: sharedMarket.length >= MIN_VOLATILITY_RETURNS ? annualized(sharedMarket) : null,
    from: recentStock[0]?.date ?? null,
    to: recentStock.at(-1)?.date ?? null,
  };
}
