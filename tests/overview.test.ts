import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listPeerSource, type PeerSource } from "@/lib/comps/peer-sources";
import type { Db } from "@/lib/db/client";
import { getTickerOverview, type OverviewDeps, type TickerOverview } from "@/lib/data/get-ticker-overview";
import { FIXED_NOW, fixtureDeps } from "./helpers/deps";
import { countRows, createTestDb } from "./helpers/test-db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});

/** These tests cover ingest freshness; comps scheduling has its own tests (comps.test.ts). */
const noPeers: PeerSource = listPeerSource("manual", () => null);

function deps(now: Date = FIXED_NOW) {
  const tasks: (() => Promise<unknown>)[] = [];
  const base = fixtureDeps(db, now);
  const d: OverviewDeps = { ...base, peerSource: noPeers, schedule: (t) => void tasks.push(t) };
  return { d, tasks, base };
}

type Ok = Extract<TickerOverview, { status: "fresh" | "stale-refreshing" | "ingested" }>;
function ok(o: TickerOverview): Ok {
  if (o.status !== "fresh" && o.status !== "stale-refreshing" && o.status !== "ingested") throw new Error(`status ${o.status}`);
  return o;
}

describe("getTickerOverview", () => {
  it("ingests a never-seen ticker synchronously", async () => {
    const { d, tasks } = deps();
    const o = ok(await getTickerOverview("aapl", d));
    expect(o.status).toBe("ingested");
    expect(tasks).toHaveLength(0);
    expect(o.company).toMatchObject({ ticker: "AAPL", name: "Apple Inc.", fiscalYearEnd: "0926", isBank: false });
    expect(o.prices.latest).toMatchObject({ date: "2026-10-23" });
    expect(o.prices.bars.length).toBeGreaterThan(240);
    expect(o.events).toHaveLength(50);
    expect(o.sections.map((s) => s.section)).toEqual(["10K_1A_risk", "10K_1_business", "10K_7_mdna"]);
    expect(o.earnings.next).toMatchObject({ fiscalYear: 2026, fiscalPeriod: "Q4", isEstimated: true });
  });

  it("returns every event in the price window for chart markers, oldest first", async () => {
    const o = ok(await getTickerOverview("AAPL", deps().d));
    const dates = o.chartEvents.map((e) => e.date);
    expect(dates[0]! >= o.prices.bars[0]!.date).toBe(true);
    expect([...dates].sort()).toEqual(dates);
    const types = new Set(o.chartEvents.map((e) => e.type));
    expect([...types].sort()).toEqual(["8k", "earnings", "insider", "periodic_filing"]);
    // Bars start 2025-10-27, so the FY2025 Q4 release (Oct 30) is inside the window.
    expect(o.chartEvents.filter((e) => e.type === "earnings").map((e) => e.date)).toEqual([
      "2025-10-30", "2026-01-29", "2026-04-30", "2026-07-30",
    ]);
  });

  it("quotes the opening of the 10-K business section for the About card", async () => {
    const o = ok(await getTickerOverview("AAPL", deps().d));
    expect(o.about).toMatchObject({ form: "10-K", filingDate: "2025-10-31" });
    expect(o.about!.text).toMatch(/^The Company designs, manufactures and markets smartphones/);
    expect(o.about!.text.length).toBeGreaterThan(400);
    expect(o.about!.text.length).toBeLessThanOrEqual(1400);
    expect(o.about!.docUrl).toMatch(/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/320193\//);
  });

  it("has an as-of date for every card", async () => {
    const o = ok(await getTickerOverview("AAPL", deps().d));
    expect(o.asOf).toEqual({
      prices: "2026-10-23",
      financials: expect.stringMatching(/^2026-/),
      events: FIXED_NOW.toISOString(),
      earnings: "2026-07-30",
      sections: "2025-10-31",
    });
  });

  it("serves fresh data straight from the database with no provider calls", async () => {
    const { d, tasks, base } = deps();
    const o = await getTickerOverview("AAPL", d);
    expect(o.status).toBe("fresh");
    expect(base.edgarRequests).toEqual([]);
    expect(base.marketstackCalls).toEqual([]);
    expect(tasks).toHaveLength(0);
  });

  // Runs before the price test below, whose refresh stamps submissions with a later clock.
  it("past the 24h filings threshold on a weekend: refreshes filings without a Marketstack call", async () => {
    const { d, tasks, base } = deps(new Date("2026-10-25T23:00:00Z")); // Sunday, 25h later
    expect((await getTickerOverview("AAPL", d)).status).toBe("stale-refreshing");
    await tasks[0]!();
    expect(base.marketstackCalls).toEqual([]);
  });

  it("past the price threshold: returns cached data now and refreshes in the background", async () => {
    // Tue 2026-10-27, 7 p.m. ET: Mon and Tue sessions are newer than the stored Fri 10/23 bar.
    const later = new Date("2026-10-27T23:00:00Z");
    const { d, tasks, base } = deps(later);
    const o = ok(await getTickerOverview("AAPL", d));
    expect(o.status).toBe("stale-refreshing");
    expect(o.prices.latest?.date).toBe("2026-10-23"); // cached, not waited on
    expect(base.edgarRequests).toEqual([]);
    expect(tasks).toHaveLength(1);

    await tasks[0]!();
    expect(base.marketstackCalls).toEqual(["AAPL 2026-10-24..2026-10-27"]);
    expect(base.edgarRequests.map((u) => new URL(u).pathname)).toContain("/submissions/CIK0000320193.json");
  });

  it("returns 'not supported yet' for a foreign filer without storing anything", async () => {
    const before = await countRows(db, "tickers");
    const o = await getTickerOverview("CDLR", deps().d);
    expect(o).toMatchObject({ status: "unsupported", reason: "foreign_filer" });
    expect(await countRows(db, "tickers")).toBe(before);
  });

  it("SPCX: missing periods come back as empty values", async () => {
    const o = ok(await getTickerOverview("SPCX", deps().d));
    expect(o.company.filerType).toBe("recent_ipo");
    const labels = o.financials.quarters.map((q) => `${q.fiscalYear}${q.fiscalPeriod}`);
    expect(labels).toEqual(["2024Q4", "2025Q1", "2025Q2", "2025Q3", "2025Q4", "2026Q1", "2026Q2", "2026Q3"]);
    const q4 = o.financials.quarters.find((q) => q.fiscalYear === 2025 && q.fiscalPeriod === "Q4")!;
    expect(q4.periodEnd).toBeNull();
    expect(Object.values(q4.values).every((v) => v === null)).toBe(true);
    expect(o.financials.quarters.at(-1)!.values.revenue).toBeGreaterThan(0);
    expect(o.financials.annual).toEqual([]);
    expect(o.sections.every((s) => s.form === "424B4")).toBe(true);
    expect(o.prices.bars[0]!.date).toBe("2026-06-12");
    expect(o.about).toMatchObject({ form: "424B4", filingDate: "2026-06-12" });
    expect(o.about!.text.length).toBeGreaterThan(400);
  });

  it("JPM: bank metrics in the financials", async () => {
    const o = ok(await getTickerOverview("JPM", deps().d));
    expect(o.company.isBank).toBe(true);
    expect(o.financials.metrics).toEqual(expect.arrayContaining(["net_interest_income", "total_net_revenue", "total_deposits", "preferred_equity"]));
    const fy25 = o.financials.annual.find((a) => a.fiscalYear === 2025)!;
    expect(fy25.values.revenue).toBe(fy25.values.total_net_revenue);
    expect(fy25.values.stockholders_equity).toBeGreaterThan(0);
  });
});
