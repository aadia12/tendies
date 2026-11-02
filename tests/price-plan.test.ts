import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { planPriceFetch } from "@/lib/ingest/prices";
import { createTestDb } from "./helpers/test-db";

// Tue 2026-10-27, 7 p.m. ET: the 10/27 session is complete.
const NOW = new Date("2026-10-27T23:00:00Z");

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec("delete from price_bars; delete from refresh_log; delete from tickers;");
  await db.query("insert into tickers (ticker, cik, name, filer_type) values ('PEER', '0000000001', 'Peer Co', 'domestic')");
});

const bar = (date: string) =>
  db.query("insert into price_bars (ticker, date, close, source) values ('PEER', $1, 10, 'test')", [date]);
const log = (key: string, status: string, at: string) =>
  db.query("insert into refresh_log (source, key, last_fetched_at, status) values ('marketstack', $1, $2, $3)", [key, at, status]);

describe("planPriceFetch", () => {
  it("never-seen ticker: full one-year backfill", async () => {
    expect(await planPriceFetch(db, "PEER", NOW, 365, null)).toMatchObject({ fetch: true, reason: "backfill", from: "2025-10-27" });
  });

  it("recent IPO: backfill starts at the IPO date", async () => {
    expect(await planPriceFetch(db, "PEER", NOW, 365, "2026-06-12")).toMatchObject({ from: "2026-06-12" });
  });

  it("comps peer with only its latest close still gets the backfill on its own page", async () => {
    await bar("2026-10-27");
    await log("eod-latest:PEER", "ok", NOW.toISOString());
    expect(await planPriceFetch(db, "PEER", NOW, 365, null)).toMatchObject({ fetch: true, reason: "backfill" });
  });

  it("backfilled and current: no call", async () => {
    await bar("2026-10-27");
    await log("eod:PEER", "ok", NOW.toISOString());
    expect(await planPriceFetch(db, "PEER", NOW, 365, null)).toMatchObject({ fetch: false, reason: "current" });
  });

  it("backfilled and behind: only the new days", async () => {
    await bar("2026-10-23");
    await log("eod:PEER", "ok", "2026-10-23T23:00:00Z");
    expect(await planPriceFetch(db, "PEER", NOW, 365, null)).toMatchObject({ fetch: true, reason: "new-session", from: "2026-10-24" });
  });

  it("a failed incremental fetch doesn't trigger a full re-backfill", async () => {
    await bar("2026-10-23");
    await log("eod:PEER", "error", "2026-10-26T23:00:00Z");
    expect(await planPriceFetch(db, "PEER", NOW, 365, null)).toMatchObject({ fetch: true, reason: "new-session" });
  });

  it("already asked after this session's bar was due: no repeat call", async () => {
    await bar("2026-10-23");
    await log("eod:PEER", "ok", "2026-10-27T22:45:00Z");
    expect(await planPriceFetch(db, "PEER", NOW, 365, null)).toMatchObject({ fetch: false, reason: "already-fetched-for-session" });
  });
});
