import "server-only";
import type { Queryable } from "../db/client";
import { upsertRows } from "./upsert";

export type RefreshSource = "edgar" | "marketstack" | "ingest";
export type RefreshStatus = "ok" | "error" | "running" | "not_modified" | "skipped";

export interface FetchRecord {
  source: RefreshSource;
  key: string;
  at: string;
  status: RefreshStatus;
  etag: string | null;
  error: string | null;
}

/**
 * Collects one record per provider fetch during an ingest run. Records are written to refresh_log
 * only once the ticker is known to be in scope, so an unsupported ticker leaves no rows behind.
 */
export class FetchTracker {
  readonly records: FetchRecord[] = [];

  constructor(private readonly now: () => Date) {}

  async track<T>(
    source: RefreshSource,
    key: string,
    fn: () => Promise<T>,
    etagOf: (result: T) => string | null = () => null,
  ): Promise<T> {
    try {
      const result = await fn();
      this.record(source, key, "ok", etagOf(result), null);
      return result;
    } catch (e) {
      this.record(source, key, "error", null, e instanceof Error ? e.message : String(e));
      throw e;
    }
  }

  record(source: RefreshSource, key: string, status: RefreshStatus, etag: string | null, error: string | null): void {
    this.records.push({ source, key, at: this.now().toISOString(), status, etag, error });
  }

  async flush(q: Queryable): Promise<void> {
    // Last record per (source, key) wins.
    const latest = new Map(this.records.map((r) => [`${r.source}\u0000${r.key}`, r]));
    await upsertRows(
      q,
      {
        table: "refresh_log",
        columns: ["source", "key", "last_fetched_at", "status", "etag", "error"],
        conflict: ["source", "key"],
      },
      [...latest.values()].map((r) => [r.source, r.key, r.at, r.status, r.etag, r.error]),
    );
    this.records.length = 0;
  }
}

export async function getRefreshEntry(
  q: Queryable,
  source: RefreshSource,
  key: string,
): Promise<{ last_fetched_at: string; status: RefreshStatus; etag: string | null } | null> {
  const [row] = await q.query<{ last_fetched_at: string; status: RefreshStatus; etag: string | null }>(
    "select last_fetched_at, status, etag from refresh_log where source = $1 and key = $2",
    [source, key],
  );
  return row ?? null;
}
