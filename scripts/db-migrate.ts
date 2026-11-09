/**
 * Applies pending migrations from supabase/migrations to the Supabase database.
 *
 * Usage:
 *   pnpm db:migrate                              -> the database in DATABASE_URL
 *   pnpm db:migrate --url-from SUPABASE_DB_URL   -> a database whose URL is in another variable
 *
 * Runs over Supabase's session pooler (port 5432 on the pooler host), which suits schema changes
 * better than the transaction pooler the app uses. Never prints the connection string.
 */
try {
  process.loadEnvFile(".env.local");
} catch {
  // env may already be set
}

/** The pooler's session mode lives on port 5432 of the same host as the transaction pooler. */
export function sessionPoolerUrl(url: string): string {
  const u = new URL(url);
  if (u.hostname.endsWith(".pooler.supabase.com") && u.port === "6543") u.port = "5432";
  return u.toString();
}

export function targetUrl(): string {
  const i = process.argv.indexOf("--url-from");
  const name = i >= 0 ? process.argv[i + 1]! : "DATABASE_URL";
  const url = process.env[name];
  if (!url) throw new Error(`${name} is not set in .env.local`);
  return sessionPoolerUrl(url);
}

async function main() {
  const [{ createPostgresDb }, { migrateSupabase }] = await Promise.all([import("../lib/db/client"), import("../lib/db/migrate")]);
  const db = createPostgresDb(targetUrl());
  try {
    const ran = await migrateSupabase(db);
    console.log(ran.length ? `applied ${ran.length} migrations:\n  ${ran.join("\n  ")}` : "already up to date");
  } finally {
    await db.close();
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/db-migrate.ts")) {
  main().catch((e: unknown) => {
    console.error((e instanceof Error ? e.message : String(e)).replace(/postgres(ql)?:\/\/\S+/g, "<url>"));
    process.exit(1);
  });
}
