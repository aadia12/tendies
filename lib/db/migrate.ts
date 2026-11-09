import "server-only";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Db } from "./client";

export const MIGRATIONS_DIR = path.join(process.cwd(), "supabase", "migrations");

/**
 * Supabase provides the `auth` schema (auth.users, auth.uid()). Plain Postgres (PGlite) doesn't,
 * so local dev and tests create a minimal stand-in before running the real migrations.
 * Never applied to Supabase.
 */
const SUPABASE_AUTH_SHIM = `
create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text
);
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
`;

/** Applies pending migrations to local dev and test databases, with the auth stand-in. */
export async function migratePglite(db: Db): Promise<string[]> {
  await db.exec(SUPABASE_AUTH_SHIM);
  return applyMigrations(db);
}

/** Applies pending migrations to Supabase (`pnpm db:migrate`), which has its own auth schema. */
export async function migrateSupabase(db: Db): Promise<string[]> {
  return applyMigrations(db);
}

/**
 * Applies pending migrations from supabase/migrations. Each migration runs in its own transaction
 * and is recorded in public.schema_migrations, the same way everywhere.
 */
async function applyMigrations(db: Db): Promise<string[]> {
  await db.query(
    "create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())",
  );
  const applied = new Set(
    (await db.query<{ name: string }>("select name from public.schema_migrations")).map((r) => r.name),
  );
  // Paths stay statically scoped to supabase/migrations so the Next build doesn't trace the whole repo.
  const files = readdirSync(path.join(process.cwd(), "supabase", "migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const ran: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(path.join(process.cwd(), "supabase", "migrations", file), "utf8");
    await db.tx(async (q) => {
      await q.exec(sql);
      await q.query("insert into public.schema_migrations (name) values ($1)", [file]);
    });
    ran.push(file);
  }
  return ran;
}
