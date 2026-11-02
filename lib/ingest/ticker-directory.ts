import "server-only";
import type { Db, Queryable } from "../db/client";
import type { EdgarClient } from "../providers/edgar/client";
import { claimIngest, releaseIngest } from "./lock";
import { FetchTracker, getRefreshEntry } from "./refresh-log";
import { upsertRows } from "./upsert";

const LOCK_KEY = "ticker-directory";
const REFRESH_KEY = "company_tickers";
/** Spec: the ticker list refreshes daily. */
export const DIRECTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** "Macy's, Inc." -> "macys inc", so searches ignore case and punctuation. */
export function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export async function directoryIsStale(q: Queryable, now: Date): Promise<boolean> {
  const entry = await getRefreshEntry(q, "edgar", REFRESH_KEY);
  return entry?.status !== "ok" || now.getTime() - Date.parse(entry.last_fetched_at) > DIRECTORY_MAX_AGE_MS;
}

export type RefreshDirectoryResult = "refreshed" | "busy" | "empty";

/** Mirrors the SEC's ticker list into ticker_directory. Idempotent. An empty response never wipes the table. */
export async function refreshTickerDirectory(deps: { db: Db; edgar: EdgarClient; now?: () => Date }): Promise<RefreshDirectoryResult> {
  const now = deps.now ?? (() => new Date());
  const { db } = deps;
  if (!(await claimIngest(db, LOCK_KEY, now()))) return "busy";
  try {
    const entries = await deps.edgar.listTickers();
    if (entries.length === 0) {
      await releaseIngest(db, LOCK_KEY, now(), { status: "error", error: "SEC ticker list came back empty" });
      return "empty";
    }
    await db.tx(async (q) => {
      await upsertRows(
        q,
        { table: "ticker_directory", columns: ["ticker", "cik", "name", "search_name", "position"], conflict: ["ticker"] },
        entries.map((e, i) => [e.ticker, e.cik, e.name, normalizeName(e.name), i]),
      );
      await q.query("delete from ticker_directory where not (ticker = any($1::text[]))", [entries.map((e) => e.ticker)]);
    });
    const tracker = new FetchTracker(now);
    tracker.record("edgar", REFRESH_KEY, "ok", null, null);
    await tracker.flush(db);
    await releaseIngest(db, LOCK_KEY, now(), { status: "ok" });
    return "refreshed";
  } catch (e) {
    await releaseIngest(db, LOCK_KEY, now(), { status: "error", error: e instanceof Error ? e.message : String(e) }).catch(() => undefined);
    throw e;
  }
}
