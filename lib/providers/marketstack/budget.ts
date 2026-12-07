import "server-only";
import type { Queryable } from "../../db/client";

/** Default hard stop, below the free tier's 100/month so manual tests and retries keep headroom. MARKETSTACK_MONTHLY_LIMIT overrides it for a paid plan. */
export const MARKETSTACK_MONTHLY_LIMIT = 90;
const PROVIDER = "marketstack";

export class MarketstackBudgetError extends Error {
  constructor(
    readonly used: number,
    readonly wanted: number,
    readonly limit: number,
    readonly monthKey: string,
  ) {
    super(`Marketstack budget exhausted: ${used}/${limit} requests used in ${monthKey}, and this call needs ${wanted}`);
    this.name = "MarketstackBudgetError";
  }
}

export const monthKey = (now: Date) => now.toISOString().slice(0, 7);

export interface Reservation {
  id: number;
  /** Requests used this month, including this call. */
  usedAfter: number;
  monthKey: string;
}

const SUM_REQUESTS = "select coalesce(sum(requests), 0)::bigint as n from provider_calls where provider = $1 and month_key = $2";

/**
 * Reserves a live call before it is made. Marketstack bills one request per ticker, so a call for
 * five tickers reserves five, and a batch that won't fit in what's left is refused whole. The sum
 * and insert run under a transaction-scoped advisory lock, so concurrent jobs can't both take the
 * last requests. A reserved call stays counted even if the request later fails: Marketstack says
 * errors aren't billed, but counting them only errs toward stopping early.
 */
export async function reserveMarketstackCall(
  db: { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> },
  opts: { endpoint: string; tickers: readonly string[]; now: Date; limit?: number },
): Promise<Reservation> {
  const limit = opts.limit ?? MARKETSTACK_MONTHLY_LIMIT;
  const key = monthKey(opts.now);
  const wanted = opts.tickers.length;
  return db.tx(async (q) => {
    await q.query("select pg_advisory_xact_lock(hashtext('provider_calls:marketstack'))");
    const [row] = await q.query<{ n: number }>(SUM_REQUESTS, [PROVIDER, key]);
    const used = row?.n ?? 0;
    if (used + wanted > limit) throw new MarketstackBudgetError(used, wanted, limit, key);
    const [inserted] = await q.query<{ id: number }>(
      `insert into provider_calls (provider, month_key, called_at, endpoint, ticker, status, requests)
       values ($1, $2, $3, $4, $5, 'reserved', $6) returning id`,
      [PROVIDER, key, opts.now.toISOString(), opts.endpoint, opts.tickers.join(","), wanted],
    );
    return { id: inserted!.id, usedAfter: used + wanted, monthKey: key };
  });
}

export async function settleMarketstackCall(db: Queryable, id: number, status: "ok" | "error"): Promise<void> {
  await db.query("update provider_calls set status = $2 where id = $1", [id, status]);
}

/** Requests used this month, which is what Marketstack's quota counts. */
export async function marketstackRequestsThisMonth(db: Queryable, now: Date): Promise<number> {
  const [row] = await db.query<{ n: number }>(SUM_REQUESTS, [PROVIDER, monthKey(now)]);
  return row?.n ?? 0;
}
