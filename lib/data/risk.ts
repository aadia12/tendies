import "server-only";
import type { Queryable } from "../db/client";
import { computeRisk, type RiskMeasures } from "../financials/risk";
import { BENCHMARK_SYMBOL } from "../ingest/benchmark";

/** Beta and volatility, calculated on read from stored closes, so they cost no AI credits or API requests. */
export async function readRisk(q: Queryable, ticker: string): Promise<RiskMeasures> {
  const [stock, market] = await Promise.all([
    q.query<{ date: string; close: number }>("select date, coalesce(adj_close, close) as close from price_bars where ticker = $1 order by date", [ticker]),
    q.query<{ date: string; close: number }>("select date, close from benchmark_bars where symbol = $1 order by date", [BENCHMARK_SYMBOL]),
  ]);
  return computeRisk(stock, market);
}
