import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { migratePglite } from "@/lib/db/migrate";
import { createTestDb } from "./helpers/test-db";

const SPEC_TABLES = [
  // shared market data
  "tickers", "price_bars", "filings", "filing_sections", "financial_facts", "metric_map",
  "events", "earnings", "comp_sets", "ai_summaries", "refresh_log",
  // per-user records
  "profiles", "unlocks", "credit_ledger", "follows", "alert_deliveries",
  // added: Marketstack call budget
  "provider_calls",
  // added: Claude API spend ledger
  "llm_calls",
  // added: company name search
  "ticker_directory",
  // added: market benchmark for beta
  "benchmark_bars",
];

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});

describe("schema", () => {
  it("creates every table in the spec, with RLS enabled", async () => {
    const rows = await db.query<{ tablename: string; rowsecurity: boolean }>(
      "select tablename, rowsecurity from pg_tables where schemaname = 'public' and tablename <> 'schema_migrations'",
    );
    expect(rows.map((r) => r.tablename).sort()).toEqual([...SPEC_TABLES].sort());
    expect(rows.filter((r) => !r.rowsecurity)).toEqual([]);
  });

  it("re-running migrations is a no-op", async () => {
    expect(await migratePglite(db)).toEqual([]);
  });

  it("seeds metric_map with a priority-1 tag for every metric, including bank metrics", async () => {
    const metrics = await db.query<{ metric: string; best: number }>(
      "select metric, min(priority) as best from metric_map group by metric order by metric",
    );
    expect(metrics.length).toBeGreaterThanOrEqual(30);
    expect(metrics.filter((m) => m.best !== 1)).toEqual([]);
    const names = metrics.map((m) => m.metric);
    for (const m of ["revenue", "net_income", "eps_diluted", "net_interest_income", "total_net_revenue", "stockholders_equity", "preferred_equity", "net_income_to_common"]) {
      expect(names).toContain(m);
    }
  });

  it("returns int8 as number, date as YYYY-MM-DD, timestamptz as ISO UTC", async () => {
    const [row] = await db.query<{ n: unknown; d: unknown; ts: unknown }>(
      "select count(*) as n, date '2026-01-26' as d, timestamptz '2026-10-24 16:30:00-04' as ts",
    );
    expect(row).toEqual({ n: 1, d: "2026-01-26", ts: "2026-10-24T20:30:00.000Z" });
  });

  it("comp_sets carries peer details as a JSON array", async () => {
    const [col] = await db.query<{ data_type: string; column_default: string }>(
      "select data_type, column_default from information_schema.columns where table_name = 'comp_sets' and column_name = 'peer_details'",
    );
    expect(col).toMatchObject({ data_type: "jsonb" });
    await db.query("insert into tickers (ticker, cik, name, filer_type) values ('ZZT', '0000000009', 'Z', 'domestic')");
    await expect(
      db.query(`insert into comp_sets (ticker, peers, method, peer_details) values ('ZZT', '{}', 'manual', '{"a":1}')`),
    ).rejects.toThrow();
    await db.query("delete from tickers where ticker = 'ZZT'");
  });

  it("enforces foreign keys and checks", async () => {
    await expect(
      db.query("insert into price_bars (ticker, date, close, source) values ('NOPE', '2026-01-02', 1, 'test')"),
    ).rejects.toThrow();
    await expect(
      db.query(
        "insert into tickers (ticker, cik, name, filer_type) values ('CDLR', '0001978867', 'Cadeler', 'foreign')",
      ),
    ).rejects.toThrow();
  });

  it("scopes per-user rows to auth.uid() under RLS", async () => {
    const policies = await db.query<{ tablename: string }>(
      "select tablename from pg_policies where schemaname = 'public' order by tablename",
    );
    expect(policies.map((p) => p.tablename)).toEqual([
      "alert_deliveries", "credit_ledger", "follows", "profiles", "unlocks",
    ]);
  });
});
