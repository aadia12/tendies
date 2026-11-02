import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MANUAL_PEER_SETS } from "@/lib/comps/manual-peers";
import type { Db } from "@/lib/db/client";
import { readComps, type CompsData } from "@/lib/data/comps";
import { buildComps, type BuildCompsResult } from "@/lib/ingest/comps";
import { ingestTicker } from "@/lib/ingest/ingest-ticker";
import { fixtureDeps } from "./helpers/deps";
import { createTestDb } from "./helpers/test-db";

/** Real comp sets: the hand-picked table + recorded EDGAR and Marketstack fixtures. */
const TICKERS = ["AAPL", "NVDA", "GPRE", "SPCX", "JPM"] as const;
const NAMES: Record<string, [string, boolean]> = {
  AAPL: ["Apple Inc.", false],
  NVDA: ["NVIDIA CORP", false],
  GPRE: ["Green Plains Inc.", false],
  SPCX: ["SPACE EXPLORATION TECHNOLOGIES CORP", false],
  JPM: ["JPMORGAN CHASE & CO", true],
};

let db: Db;
const built = new Map<string, BuildCompsResult>();
const comps = new Map<string, CompsData>();
const marketstackCalls: string[] = [];

beforeAll(async () => {
  db = await createTestDb();
  for (const t of TICKERS) {
    await ingestTicker(t, fixtureDeps(db));
    const d = fixtureDeps(db);
    built.set(t, await buildComps(t, d));
    marketstackCalls.push(...d.marketstackCalls);
    const [name, isBank] = NAMES[t]!;
    comps.set(t, (await readComps(db, t, name, isBank))!);
  }
}, 180_000);
afterAll(async () => {
  await db.close();
});

describe("real comp sets", () => {
  it.each(TICKERS)("%s: every hand-picked peer passes validation", (t) => {
    const r = built.get(t)!;
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.peers).toEqual(MANUAL_PEER_SETS[t]!.map((p) => p.ticker));
    expect(r.dropped).toEqual([]);
  });

  it("each comp set prices its peers with one batched call", () => {
    expect(marketstackCalls.filter((c) => c.startsWith("latest "))).toHaveLength(5);
    expect(marketstackCalls.filter((c) => !c.startsWith("latest "))).toEqual([]);
  });

  it.each(TICKERS)("%s: every peer row has a price and a market cap", (t) => {
    for (const p of comps.get(t)!.peers) {
      expect(p.price, p.ticker).toBeGreaterThan(0);
      expect(p.marketCap, p.ticker).toBeGreaterThan(1e8);
    }
  });

  it("a second build calls nothing", async () => {
    const d = fixtureDeps(db);
    for (const t of TICKERS) expect(await buildComps(t, d)).toMatchObject({ status: "ok", priced: 0 });
    expect(d.marketstackCalls).toEqual([]);
    expect(d.edgarRequests).toEqual([]);
  });
});

describe("AAPL vs. devices and ecosystem peers", () => {
  it("standard metrics, with a sane P/E range for mega-cap tech", () => {
    const c = comps.get("AAPL")!;
    expect(c.kind).toBe("standard");
    expect(c.columns).toEqual(["marketCap", "evSales", "evEbitda", "pe", "grossMargin", "operatingMargin", "revenueGrowth"]);
    expect(c.target.pe).toBeGreaterThan(15);
    expect(c.target.pe).toBeLessThan(80);
    const msft = c.peers.find((p) => p.ticker === "MSFT")!;
    expect(msft.pe).toBeGreaterThan(15);
    expect(msft.grossMargin).toBeGreaterThan(0.5);
    expect(c.medians.pe).not.toBeNull();
    expect(c.vsMedian.pe).not.toBeNull();
  });
});

describe("JPM vs. banks", () => {
  it("bank metrics: P/E, P/B, ROE; no EV multiples", () => {
    const c = comps.get("JPM")!;
    expect(c.kind).toBe("bank");
    expect(c.columns).toEqual(["marketCap", "pe", "pb", "roe"]);
    expect(c.target.pb).toBeGreaterThan(1);
    expect(c.target.roe).toBeGreaterThan(0.08);
    expect(c.target.roe).toBeLessThan(0.3);
    expect(c.target.evSales).toBeNull();
    for (const p of c.peers) expect(p.pb, p.ticker).toBeGreaterThan(0);
  });
});

describe("SPCX: short history degrades gracefully", () => {
  it("no full TTM yet, so P/E is empty with a reason; shares fall back to weighted", () => {
    const t = comps.get("SPCX")!.target;
    expect(t.notes).toEqual(expect.arrayContaining(["shares_approx", "ttm_unavailable"]));
    expect(t.pe).toBeNull();
    expect(t.marketCap).toBeGreaterThan(1e11);
  });

  it("loss-making peers get 'not meaningful' P/E, not a negative one", () => {
    const peers = comps.get("SPCX")!.peers;
    for (const p of peers) if (p.ttmEps != null && p.ttmEps <= 0) expect(p.notes, p.ticker).toContain("eps_not_positive");
    expect(peers.every((p) => p.pe == null || p.pe > 0)).toBe(true);
  });
});
