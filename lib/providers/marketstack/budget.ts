import "server-only";
import type { Queryable } from "../../db/client";

/** Hard stop below the free tier's 100/month so manual tests and retries keep headroom. */
export const MARKETSTACK_MONTHLY_LIMIT = 90;
const PROVIDER = "marketstack";

export class MarketstackBudgetError extends Error {
  constructor(
    readonly used: number,
    readonly limit: number,
    readonly monthKey: string,
  ) {
    super(`Marketstack budget exhausted: ${used}/${limit} live calls used in ${monthKey}`);
    this.name = "MarketstackBudgetError";
  }
}

export const monthKey = (now: Date) => now.toISOString().slice(0, 7);

export interface Reservation {
  id: number;
  /** 1-based number of this call within the month. */
  callNumber: number;
  monthKey: string;
}

/**
 * Reserves one live call before it is made. The count and insert run under a transaction-scoped
 * advisory lock, so concurrent jobs can't both take the last slot. A reserved call counts even if
 * the request later fails, since Marketstack may bill it anyway.
 */
export async function reserveMarketstackCall(
  db: { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> },
  opts: { endpoint: string; ticker: string | null; now: Date; limit?: number },
): Promise<Reservation> {
  const limit = opts.limit ?? MARKETSTACK_MONTHLY_LIMIT;
  const key = monthKey(opts.now);
  return db.tx(async (q) => {
    await q.query("select pg_advisory_xact_lock(hashtext('provider_calls:marketstack'))");
    const [row] = await q.query<{ n: number }>(
      "select count(*) as n from provider_calls where provider = $1 and month_key = $2",
      [PROVIDER, key],
    );
    const used = row?.n ?? 0;
    if (used >= limit) throw new MarketstackBudgetError(used, limit, key);
    const [inserted] = await q.query<{ id: number }>(
      `insert into provider_calls (provider, month_key, called_at, endpoint, ticker, status)
       values ($1, $2, $3, $4, $5, 'reserved') returning id`,
      [PROVIDER, key, opts.now.toISOString(), opts.endpoint, opts.ticker],
    );
    return { id: inserted!.id, callNumber: used + 1, monthKey: key };
  });
}

export async function settleMarketstackCall(db: Queryable, id: number, status: "ok" | "error"): Promise<void> {
  await db.query("update provider_calls set status = $2 where id = $1", [id, status]);
}

export async function marketstackCallsThisMonth(db: Queryable, now: Date): Promise<number> {
  const [row] = await db.query<{ n: number }>(
    "select count(*) as n from provider_calls where provider = $1 and month_key = $2",
    [PROVIDER, monthKey(now)],
  );
  return row?.n ?? 0;
}
