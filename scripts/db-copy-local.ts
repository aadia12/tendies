/**
 * Copies everything in the local dev database (.data/pglite) into an empty Supabase database:
 * market data, filings, and the AI text already paid for. One transaction, so a failure leaves
 * Supabase empty, and row counts are checked table by table afterwards.
 *
 * Usage:
 *   pnpm db:migrate --url-from SUPABASE_DB_URL       (first: create the tables)
 *   pnpm db:copy-local --url-from SUPABASE_DB_URL
 *
 * Stop `pnpm dev` first: only one process may open .data/pglite. Refuses if the dev server is
 * answering on port 3000, if the two databases' migrations differ, or if Supabase already has data.
 * Never prints the connection string.
 */
import net from "node:net";
import path from "node:path";
import { targetUrl } from "./db-migrate";

try {
  process.loadEnvFile(".env.local");
} catch {
  // env may already be set
}

/** Rows per insert statement, sent as one JSON parameter. */
const BATCH_ROWS = 2_000;

function devServerRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: 3000 });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}

/** Parents before children, so every foreign key points at a row that's already there. */
function inDependencyOrder(tables: string[], refs: { child: string; parent: string }[]): string[] {
  const out: string[] = [];
  const visit = (t: string, seen: Set<string>) => {
    if (out.includes(t) || seen.has(t)) return;
    seen.add(t);
    for (const r of refs) if (r.child === t && r.parent !== t && tables.includes(r.parent)) visit(r.parent, seen);
    out.push(t);
  };
  for (const t of tables) visit(t, new Set());
  return out;
}

async function main() {
  const [{ createPgliteDb, createPostgresDb }] = await Promise.all([import("../lib/db/client")]);
  if (await devServerRunning()) throw new Error("The dev server is running on port 3000. Stop it first: only one process may open .data/pglite.");

  const local = await createPgliteDb(path.join(process.cwd(), ".data", "pglite"));
  const remote = createPostgresDb(targetUrl());
  try {
    const migrations = async (db: typeof local) => (await db.query<{ name: string }>("select name from public.schema_migrations order by name")).map((r) => r.name).join(",");
    if ((await migrations(local)) !== (await migrations(remote))) throw new Error("Local and Supabase migrations differ. Run pnpm db:migrate first.");

    const tables = (
      await local.query<{ t: string }>("select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> 'schema_migrations'")
    ).map((r) => r.t);
    const refs = await local.query<{ child: string; parent: string }>(
      `select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent from pg_constraint c
       join pg_namespace n on n.oid = c.connamespace where c.contype = 'f' and n.nspname = 'public'`,
    );
    const order = inDependencyOrder(tables, refs.map((r) => ({ child: r.child.replace(/^public\./, ""), parent: r.parent.replace(/^public\./, "") })));

    // Tables that migrations seed (metric_map) already match; anything else must be empty.
    const seeded = new Set<string>();
    for (const t of order) {
      const [r] = await remote.query<{ n: number }>(`select count(*)::int as n from public.${t}`);
      if (r!.n === 0) continue;
      // Byte order: PGlite and Supabase sort text with different collations.
      const same = `select md5(string_agg(to_jsonb(t)::text, ',' order by to_jsonb(t)::text collate "C")) as h from public.${t} t`;
      const [[a], [b]] = await Promise.all([local.query<{ h: string }>(same), remote.query<{ h: string }>(same)]);
      if (a!.h !== b!.h) throw new Error(`Supabase already has different rows in ${t}; refusing to copy over them.`);
      seeded.add(t);
    }

    await remote.tx(async (q) => {
      for (const t of order) {
        if (seeded.has(t)) {
          console.log(`skipped ${t}: already identical (seeded by migrations)`);
          continue;
        }
        const cols = await q.query<{ column_name: string; is_identity: string }>(
          "select column_name, is_identity from information_schema.columns where table_schema = 'public' and table_name = $1 and is_generated <> 'ALWAYS' order by ordinal_position",
          [t],
        );
        const list = cols.map((c) => `"${c.column_name}"`).join(", ");
        const identity = cols.filter((c) => c.is_identity === "YES").map((c) => c.column_name);
        // Raw JSON text from Postgres itself, so dates, arrays, and jsonb survive unchanged.
        const rows = (await local.query<{ j: string }>(`select to_jsonb(t)::text as j from public.${t} t`)).map((r) => JSON.parse(r.j) as unknown);
        for (let i = 0; i < rows.length; i += BATCH_ROWS) {
          await q.query(
            `insert into public.${t} (${list}) ${identity.length ? "overriding system value " : ""}
             select ${list} from jsonb_populate_recordset(null::public.${t}, $1::text::jsonb)`,
            [JSON.stringify(rows.slice(i, i + BATCH_ROWS))],
          );
        }
        // Identity columns continue after the copied rows.
        for (const c of identity) {
          await q.query(`select setval(pg_get_serial_sequence('public.${t}', '${c}'), coalesce(max("${c}"), 1), max("${c}") is not null) from public.${t}`);
        }
        console.log(`copied ${t}: ${rows.length} rows`);
      }
    });

    let mismatches = 0;
    for (const t of order) {
      const [[a], [b]] = await Promise.all([
        local.query<{ n: number }>(`select count(*)::int as n from public.${t}`),
        remote.query<{ n: number }>(`select count(*)::int as n from public.${t}`),
      ]);
      if (a!.n !== b!.n) {
        mismatches++;
        console.log(`MISMATCH ${t}: local ${a!.n}, Supabase ${b!.n}`);
      }
    }
    console.log(mismatches === 0 ? `all ${order.length} tables match` : `${mismatches} tables don't match`);
    if (mismatches) process.exitCode = 1;
  } finally {
    await local.close();
    await remote.close();
  }
}

main().catch((e: unknown) => {
  console.error((e instanceof Error ? e.message : String(e)).replace(/postgres(ql)?:\/\/\S+/g, "<url>"));
  process.exit(1);
});
