import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { ingestTicker } from "@/lib/ingest/ingest-ticker";
import { fixtureDeps } from "./helpers/deps";
import { countRows, createTestDb } from "./helpers/test-db";

const ALL_TABLES = [
  "tickers", "price_bars", "filings", "filing_sections", "financial_facts", "events", "earnings",
  "comp_sets", "ai_summaries", "refresh_log", "provider_calls",
];

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});

describe("scope guard", () => {
  it("CDLR: detects a 20-F filer and returns 'not supported yet' with no writes and no Marketstack call", async () => {
    const deps = fixtureDeps(db);
    const result = await ingestTicker("CDLR", deps);

    expect(result).toMatchObject({ status: "unsupported", ticker: "CDLR", reason: "foreign_filer" });
    if (result.status !== "unsupported") throw new Error("unreachable");
    expect(result.forms).toEqual(expect.arrayContaining(["20-F", "6-K"]));
    expect(result.detail).toMatch(/aren't supported yet/);

    expect(deps.marketstackCalls).toEqual([]);
    // Only the ticker directory and submissions were read: no companyfacts, no documents.
    expect(deps.edgarRequests.map((u) => new URL(u).pathname)).toEqual([
      "/files/company_tickers.json",
      "/submissions/CIK0001978867.json",
    ]);
    for (const table of ALL_TABLES) expect(await countRows(db, table), table).toBe(0);
  });

  it("returns not_found for a ticker EDGAR doesn't list", async () => {
    const result = await ingestTicker("ZZZZZ", fixtureDeps(db));
    expect(result.status).toBe("not_found");
    expect(await countRows(db, "tickers")).toBe(0);
  });
});
