import "server-only";
import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";

/**
 * The one database interface the data layer uses. Two adapters share it:
 *  - postgres.js over DATABASE_URL (Supabase Postgres in deployed environments)
 *  - PGlite, in-process Postgres, for tests and local dev when DATABASE_URL is unset
 * Both run the same SQL migrations from supabase/migrations/.
 *
 * Value conventions, the same for both adapters:
 *  - int8 (bigint, count(*)) -> number
 *  - date -> 'YYYY-MM-DD' string
 *  - timestamptz -> ISO-8601 UTC string
 */
export type Row = Record<string, unknown>;

export interface Queryable {
  /** One parameterized statement. */
  query<T extends Row = Row>(text: string, params?: readonly unknown[]): Promise<T[]>;
  /** A multi-statement script with no parameters (migrations). */
  exec(text: string): Promise<void>;
}

export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const OID = { INT8: 20, JSON: 114, DATE: 1082, TIMESTAMP: 1114, TIMESTAMPTZ: 1184, JSONB: 3802 } as const;

/** Postgres text timestamp ('2026-10-24 16:00:00.123+00') -> ISO string. */
export function pgTimestampToIso(raw: string): string {
  let s = raw.replace(" ", "T");
  if (/[+-]\d{2}$/.test(s)) s += ":00";
  else if (!/(Z|[+-]\d{2}:?\d{2})$/.test(s)) s += "Z";
  return new Date(s).toISOString();
}

// ---------------------------------------------------------------------------------------------
// PGlite
// ---------------------------------------------------------------------------------------------

export async function createPgliteDb(dataDir?: string): Promise<Db> {
  const pg = await PGlite.create({
    dataDir,
    parsers: {
      [OID.INT8]: (v: string) => Number(v),
      [OID.DATE]: (v: string) => v,
      [OID.TIMESTAMP]: (v: string) => pgTimestampToIso(v),
      [OID.TIMESTAMPTZ]: (v: string) => pgTimestampToIso(v),
    },
  });
  await pg.exec("set time zone 'UTC'");

  return {
    async query<T extends Row>(text: string, params?: readonly unknown[]) {
      const res = await pg.query<T>(text, params ? [...params] : undefined);
      return res.rows;
    },
    async exec(text: string) {
      await pg.exec(text);
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      return pg.transaction(async (t) =>
        fn({
          async query<R extends Row>(text: string, params?: readonly unknown[]) {
            const res = await t.query<R>(text, params ? [...params] : undefined);
            return res.rows;
          },
          async exec(text: string) {
            await t.exec(text);
          },
        }),
      );
    },
    async close() {
      await pg.close();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// postgres.js (Supabase)
// ---------------------------------------------------------------------------------------------

type PgParams = Parameters<postgres.Sql["unsafe"]>[1];

export function createPostgresDb(url: string): Db {
  const sql = postgres(url, {
    // Supabase's transaction pooler doesn't support prepared statements.
    prepare: false,
    max: 5,
    connection: { TimeZone: "UTC" },
    types: {
      int8: { to: OID.INT8, from: [OID.INT8], serialize: (v: number) => String(v), parse: (v: string) => Number(v) },
      // Callers pass JSON already stringified (as PGlite expects); stringifying again would store a
      // JSON string instead of the array or object.
      json: {
        to: OID.JSON,
        from: [OID.JSON, OID.JSONB],
        serialize: (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v)),
        parse: (v: string) => JSON.parse(v) as unknown,
      },
      date: { to: OID.DATE, from: [OID.DATE], serialize: (v: string) => v, parse: (v: string) => v },
      timestamptz: {
        to: OID.TIMESTAMPTZ,
        from: [OID.TIMESTAMP, OID.TIMESTAMPTZ],
        serialize: (v: string | Date) => (v instanceof Date ? v.toISOString() : v),
        parse: (v: string) => pgTimestampToIso(v),
      },
    },
  });

  const run = async <T extends Row>(s: postgres.Sql | postgres.TransactionSql, text: string, params?: readonly unknown[]) =>
    [...(await s.unsafe(text, (params ?? []) as PgParams))] as unknown as T[];

  // unsafe() without parameters uses the simple query protocol, which allows multiple statements.
  const exec = async (s: postgres.Sql | postgres.TransactionSql, text: string) => {
    await s.unsafe(text);
  };

  return {
    query: (text, params) => run(sql, text, params),
    exec: (text) => exec(sql, text),
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      const result = await sql.begin((t) =>
        fn({ query: (text, params) => run(t, text, params), exec: (text) => exec(t, text) }),
      );
      return result as T;
    },
    async close() {
      await sql.end({ timeout: 5 });
    },
  };
}
