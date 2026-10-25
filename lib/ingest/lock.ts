import "server-only";
import type { Queryable } from "../db/client";

/** A running ingest older than this is presumed dead (crashed process) and can be taken over. */
const STALE_LOCK_MS = 10 * 60 * 1000;

/**
 * Claims the per-ticker ingest lock (refresh_log row source='ingest'), so two cold-start requests
 * for the same ticker can't both pull EDGAR and spend Marketstack calls. Returns false if another
 * live ingest holds it.
 */
export async function claimIngest(q: Queryable, ticker: string, now: Date): Promise<boolean> {
  const rows = await q.query(
    `insert into refresh_log (source, key, last_fetched_at, status)
     values ('ingest', $1, $2, 'running')
     on conflict (source, key) do update
       set status = 'running', last_fetched_at = excluded.last_fetched_at, error = null
       where refresh_log.status <> 'running' or refresh_log.last_fetched_at < $3
     returning 1`,
    [ticker, now.toISOString(), new Date(now.getTime() - STALE_LOCK_MS).toISOString()],
  );
  return rows.length > 0;
}

export async function releaseIngest(
  q: Queryable,
  ticker: string,
  now: Date,
  outcome: { status: "ok" } | { status: "error"; error: string },
): Promise<void> {
  await q.query(
    "update refresh_log set status = $2, last_fetched_at = $3, error = $4 where source = 'ingest' and key = $1",
    [ticker, outcome.status, now.toISOString(), outcome.status === "error" ? outcome.error : null],
  );
}

/** Polls until no live ingest holds the lock for `ticker` (or the timeout passes). */
export async function waitForIngest(q: Queryable, ticker: string, timeoutMs = 60_000, pollMs = 500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [row] = await q.query<{ status: string; last_fetched_at: string }>(
      "select status, last_fetched_at from refresh_log where source = 'ingest' and key = $1",
      [ticker],
    );
    const running = row?.status === "running" && Date.now() - Date.parse(row.last_fetched_at) < STALE_LOCK_MS;
    if (!running) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
