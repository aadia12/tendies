import { createPgliteDb, type Db } from "@/lib/db/client";
import { migratePglite } from "@/lib/db/migrate";

/** Fresh in-memory Postgres with every migration applied. One per test file (about 1s). */
export async function createTestDb(): Promise<Db> {
  const db = await createPgliteDb();
  await migratePglite(db);
  return db;
}

/** Data tables an ingest run writes, used for idempotency snapshots (refresh_log excluded). */
export const DATA_TABLES = [
  "tickers",
  "price_bars",
  "filings",
  "filing_sections",
  "financial_facts",
  "events",
  "earnings",
] as const;

/** Deterministic dump of each data table, so two snapshots can be compared with toEqual. */
export async function snapshotTables(
  db: Db,
  tables: readonly string[] = DATA_TABLES,
): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of tables) {
    out[table] = await db.query(`select * from public.${table} t order by (t.*)::text`);
  }
  return out;
}

export async function countRows(db: Db, table: string, where = "true", params: unknown[] = []): Promise<number> {
  const [row] = await db.query<{ n: number }>(`select count(*) as n from public.${table} where ${where}`, params);
  return row?.n ?? 0;
}
