import "server-only";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { getEnv } from "../env";
import { createPgliteDb, createPostgresDb, type Db } from "./client";
import { migratePglite } from "./migrate";

export type { Db, Queryable, Row } from "./client";

// Survives Next dev hot reloads, so we keep one connection pool / one PGlite instance per process.
const globalForDb = globalThis as unknown as { __tendiesDb?: Promise<Db> };

/**
 * The process-wide database.
 * - DATABASE_URL set: Supabase Postgres via postgres.js (migrations applied with `supabase db push`).
 * - DATABASE_URL unset (local dev only): persistent PGlite in .data/pglite, migrated on first use.
 */
export function getDb(): Promise<Db> {
  globalForDb.__tendiesDb ??= open();
  return globalForDb.__tendiesDb;
}

async function open(): Promise<Db> {
  const { DATABASE_URL } = getEnv();
  if (DATABASE_URL) return createPostgresDb(DATABASE_URL);
  if (process.env.NODE_ENV === "production") {
    throw new Error("DATABASE_URL is required in production");
  }
  const dataDir = path.join(process.cwd(), ".data", "pglite");
  mkdirSync(path.dirname(dataDir), { recursive: true });
  const db = await createPgliteDb(dataDir);
  await migratePglite(db);
  return db;
}
