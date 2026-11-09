import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listPeerSource, type PeerPick, type PeerSource } from "@/lib/comps/peer-sources";
import type { Db } from "@/lib/db/client";
import { compsNeedsBuild, readComps } from "@/lib/data/comps";
import { getTickerOverview } from "@/lib/data/get-ticker-overview";
import { buildComps } from "@/lib/ingest/comps";
import { ingestTicker } from "@/lib/ingest/ingest-ticker";
import { createFixtureMarketstackClient, type MarketstackClient } from "@/lib/providers/marketstack/client";
import { FIXED_NOW, fixtureDeps } from "./helpers/deps";
import { countRows, createTestDb, snapshotTables } from "./helpers/test-db";

/**
 * Comps machinery against the existing test-ticker fixtures: AAPL's "peers" here are other test
 * tickers plus deliberately bad picks. Real comp sets are covered in comps.test.ts.
 */
const pick = (ticker: string): PeerPick => ({ ticker, name: `${ticker} Co`, rationale: `why ${ticker}` });
const testSource = (tickers: string[]): PeerSource => listPeerSource("manual", (s) => (s.ticker === "AAPL" ? tickers.map(pick) : null));
const SOURCE = testSource(["NVDA", "GPRE", "CDLR", "ZZZZZ", "AAPL", "JPM", "nvda"]);

/** Latest-price batch served from each ticker's own /eod fixture (no _latest.json needed). */
function latestFromEodFixtures(): MarketstackClient & { calls: string[] } {
  const inner = createFixtureMarketstackClient();
  const calls: string[] = [];
  return {
    mode: "fixture",
    calls,
    getEod: (t, f, to) => (calls.push(`eod ${t}`), inner.getEod(t, f, to)),
    getEodBatch: (ts, f, to) => (calls.push(`eod ${ts.join(",")}`), inner.getEodBatch(ts, f, to)),
    async getLatestBatch(ts) {
      calls.push(`latest ${ts.join(",")}`);
      const res = await inner.getEodBatch(ts, "0000-00-00", "9999-99-99");
      return { ...res, barsByTicker: new Map([...res.barsByTicker].map(([t, bars]) => [t, bars.slice(-1)])) };
    },
  };
}

function deps(now: Date = FIXED_NOW) {
  const base = fixtureDeps(db, now);
  const marketstack = latestFromEodFixtures();
  return { ...base, marketstack, peerSource: SOURCE };
}

let db: Db;
let first: Awaited<ReturnType<typeof buildComps>>;
let firstDeps: ReturnType<typeof deps>;
beforeAll(async () => {
  db = await createTestDb();
  await ingestTicker("AAPL", fixtureDeps(db));
  firstDeps = deps();
  first = await buildComps("AAPL", firstDeps);
});
afterAll(async () => {
  await db.close();
});

describe("buildComps", () => {
  it("keeps valid U.S. 10-K peers and drops foreign, unknown, duplicate, and self picks", () => {
    expect(first).toMatchObject({ status: "ok", peers: ["NVDA", "GPRE", "JPM"] });
    if (first.status !== "ok") return;
    expect(first.dropped).toEqual([
      { ticker: "CDLR", reason: "foreign filer (not supported yet)" },
      { ticker: "ZZZZZ", reason: "not in EDGAR's ticker list" },
      { ticker: "AAPL", reason: "the company itself" },
    ]);
  });

  it("stores the comp set with peer details and what the source asked for", async () => {
    const [row] = await db.query<{ peers: string[]; requested_peers: string[]; method: string; peer_details: PeerPick[] }>(
      "select peers, requested_peers, method, peer_details from comp_sets where ticker = 'AAPL'",
    );
    expect(row).toMatchObject({ peers: ["NVDA", "GPRE", "JPM"], method: "manual" });
    expect(row!.requested_peers).toEqual(["NVDA", "GPRE", "CDLR", "ZZZZZ", "AAPL", "JPM", "NVDA"]);
    expect(row!.peer_details.map((p) => p.ticker)).toEqual(["NVDA", "GPRE", "JPM"]);
    expect(row!.peer_details[0]).toEqual(pick("NVDA"));
  });

  it("light-ingests peers: facts yes, business text and price history no", async () => {
    expect(await countRows(db, "financial_facts", "ticker = 'NVDA'")).toBeGreaterThan(100);
    expect(await countRows(db, "filing_sections s join filings f using (accession_no)", "f.ticker = 'NVDA'")).toBe(0);
    expect(await countRows(db, "price_bars", "ticker = 'NVDA'")).toBe(1);
    expect(await countRows(db, "tickers", "ticker = 'CDLR'")).toBe(0); // scope guard: nothing written
  });

  it("prices every peer with ONE batched call", () => {
    expect(firstDeps.marketstack.calls).toEqual(["latest NVDA,GPRE,JPM"]);
  });

  it("a second build changes nothing and calls nothing", async () => {
    const before = await snapshotTables(db, ["comp_sets", "tickers", "financial_facts", "price_bars", "filings"]);
    const d = deps();
    expect(await buildComps("AAPL", d)).toMatchObject({ status: "ok", priced: 0 });
    expect(d.marketstack.calls).toEqual([]);
    expect(d.edgarRequests).toEqual([]); // peers' filings were checked < 24h ago
    expect(await snapshotTables(db, ["comp_sets", "tickers", "financial_facts", "price_bars", "filings"])).toEqual(before);
  });
});

describe("a peer whose data fails to load", () => {
  it("is dropped from this build without failing it, and retried on the next", async () => {
    const fresh = await createTestDb();
    try {
      await ingestTicker("AAPL", fixtureDeps(fresh));
      const source = testSource(["NVDA", "GPRE"]);
      const base = fixtureDeps(fresh);
      let failNext = true;
      const flaky = {
        ...base,
        marketstack: latestFromEodFixtures(),
        peerSource: source,
        edgar: {
          ...base.edgar,
          getCompanyFacts: async (cik: string) => {
            if (cik === "0001045810" && failNext) {
              failNext = false;
              throw new Error("EDGAR 503");
            }
            return base.edgar.getCompanyFacts(cik);
          },
        },
      };
      const r1 = await buildComps("AAPL", flaky);
      expect(r1).toMatchObject({ status: "ok", peers: ["GPRE"], dropped: [{ ticker: "NVDA", reason: "data couldn't be loaded (will retry)" }] });

      const subject = { name: "Apple Inc.", sicCode: "3571", isBank: false };
      expect((await compsNeedsBuild(fresh, "AAPL", subject, source, FIXED_NOW)).needed).toBe(true);

      const r2 = await buildComps("AAPL", flaky);
      expect(r2).toMatchObject({ status: "ok", peers: ["NVDA", "GPRE"], dropped: [] });
      expect(await countRows(fresh, "financial_facts", "ticker = 'NVDA'")).toBeGreaterThan(100);
    } finally {
      await fresh.close();
    }
  });
});

describe("compsNeedsBuild", () => {
  const subject = { name: "Apple Inc.", sicCode: "3571", isBank: false };

  it("not needed right after a build, even though some requested peers were rejected", async () => {
    expect(await compsNeedsBuild(db, "AAPL", subject, SOURCE, FIXED_NOW)).toEqual({ needed: false, hasPeerSet: true });
  });

  it("needed when the source's list changes", async () => {
    expect((await compsNeedsBuild(db, "AAPL", subject, testSource(["NVDA", "GPRE"]), FIXED_NOW)).needed).toBe(true);
  });

  it("needed when a peer's close is due (next session complete)", async () => {
    expect((await compsNeedsBuild(db, "AAPL", subject, SOURCE, new Date("2026-10-26T23:00:00Z"))).needed).toBe(true);
  });

  it("no peer set for tickers the source doesn't cover", async () => {
    expect(await compsNeedsBuild(db, "MSFT", subject, SOURCE, FIXED_NOW)).toEqual({ needed: false, hasPeerSet: false });
  });
});

describe("readComps", () => {
  it("AAPL: P/E is the latest close over TTM diluted EPS (derived Q4 included)", async () => {
    const comps = (await readComps(db, "AAPL", "Apple Inc.", false))!;
    expect(comps.kind).toBe("standard");
    expect(comps.peers.map((p) => p.ticker)).toEqual(["NVDA", "GPRE", "JPM"]);

    const eps = await db.query<{ value: number }>(
      `select value from financial_facts where ticker = 'AAPL' and metric = 'eps_diluted' and period_type = 'quarter'
       order by period_end desc limit 4`,
    );
    const ttmEps = eps.reduce((s, r) => s + r.value, 0);
    expect(comps.target.ttmEps).toBeCloseTo(ttmEps);
    expect(comps.target.pe).toBeCloseTo(comps.target.price! / ttmEps);
    expect(comps.target).toMatchObject({ ttmBasis: "quarters", ttmEnd: "2026-06-27", priceDate: "2026-10-23" });
    expect(comps.target.marketCap).toBeGreaterThan(1e12);
    expect(comps.peers[0]!.rationale).toBe("why NVDA");
  });

  it("the median ignores peers with missing values", async () => {
    const comps = (await readComps(db, "AAPL", "Apple Inc.", false))!;
    const pes = comps.peers.map((p) => p.pe).filter((v): v is number => v != null).sort((a, b) => a - b);
    expect(pes.length).toBeGreaterThan(0);
    const mid = pes.length % 2 ? pes[(pes.length - 1) / 2]! : (pes[pes.length / 2 - 1]! + pes[pes.length / 2]!) / 2;
    expect(comps.medians.pe).toBeCloseTo(mid);
  });
});

describe("overview + peer pages", () => {
  it("first view shows comps building and schedules the job; afterwards they're ready", async () => {
    const fresh = await createTestDb();
    try {
      const tasks: (() => Promise<unknown>)[] = [];
      const d = { ...fixtureDeps(fresh), marketstack: latestFromEodFixtures(), peerSource: SOURCE, schedule: (t: () => Promise<unknown>) => void tasks.push(t) };
      const o1 = await getTickerOverview("AAPL", d);
      expect(o1.status === "ingested" && o1.comps.status).toBe("building");
      expect(tasks).toHaveLength(1);
      await tasks[0]!();
      const o2 = await getTickerOverview("AAPL", { ...d, schedule: (t) => void tasks.push(t) });
      expect(o2.status === "fresh" && o2.comps.status).toBe("ready");
      expect(tasks).toHaveLength(1); // nothing new to do
    } finally {
      await fresh.close();
    }
  });

  it("opening a peer's own page backfills its full price history and business text", async () => {
    const d = deps();
    const result = await ingestTicker("NVDA", d);
    expect(result.status).toBe("ok");
    expect(d.marketstack.calls).toEqual(["eod NVDA"]);
    expect(await countRows(db, "price_bars", "ticker = 'NVDA'")).toBeGreaterThan(240);
    expect(await countRows(db, "filing_sections s join filings f using (accession_no)", "f.ticker = 'NVDA'")).toBe(3);
  });
});
