import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listPeerSource } from "@/lib/comps/peer-sources";
import { aiCovered, sp500Count } from "@/lib/coverage";
import type { Db } from "@/lib/db/client";
import { getTickerOverview } from "@/lib/data/get-ticker-overview";
import { usdToMicros } from "@/lib/llm/budget";
import { createLlmClient, type ResearchTransport } from "@/lib/llm/client";
import { eodEndpoint, fromMarketstackSymbol, toMarketstackSymbol } from "@/lib/providers/marketstack/client";
import { FIXED_NOW, fixtureDeps } from "./helpers/deps";
import { createTestDb } from "./helpers/test-db";

describe("AI coverage", () => {
  it("covers the S&P 500, written as EDGAR writes tickers, plus all five test tickers", () => {
    expect(sp500Count).toBeGreaterThan(490);
    for (const t of ["MSFT", "BRK-B", "BF-B", "COST", "aapl"]) expect(aiCovered(t)).toBe(true);
    for (const t of ["GPRE", "SPCX", "JPM", "NVDA"]) expect(aiCovered(t)).toBe(true);
    for (const t of ["BRK.B", "ZZZZ", "KOSS"]) expect(aiCovered(t)).toBe(false);
  });
});

describe("a company outside AI coverage", () => {
  let db: Db;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.close();
  });

  it("gets filings, financials, and prices, but no AI call and no new AI text", async () => {
    let calls = 0;
    const count = async () => {
      calls++;
      throw new Error("no AI call should be made");
    };
    const llm = createLlmClient({ db, transport: count, researchTransport: count as unknown as ResearchTransport, budgetMicros: usdToMicros(5), now: () => FIXED_NOW });
    const tasks: (() => Promise<unknown>)[] = [];
    // A real uncovered company has no hand-picked peers either.
    const deps = { ...fixtureDeps(db), llm, aiCovered: () => false, peerSource: listPeerSource("manual", () => null), schedule: (t: () => Promise<unknown>) => void tasks.push(t) };
    const o = await getTickerOverview("AAPL", deps, { writeBullBear: true, writePriceMoves: true });
    for (const t of tasks) await t();
    if (o.status === "not_found" || o.status === "unsupported") throw new Error("unexpected");

    expect(o.aiCovered).toBe(false);
    expect(o.prices.bars.length).toBeGreaterThan(200);
    expect(o.financials.annual.length).toBeGreaterThan(0);
    expect(o.comps.status).toBe("not_covered");
    expect(o.bullBear.status).toBe("not_covered");
    expect(o.aboutAi.status).toBe("unavailable");
    expect(o.priceMovesPending).toBe(false);
    expect(calls).toBe(0);
  });
});

describe("Marketstack symbols", () => {
  it("writes a share class with a dot for Marketstack and a dash for us", () => {
    expect(toMarketstackSymbol("BRK-B")).toBe("BRK.B");
    expect(fromMarketstackSymbol("brk.b")).toBe("BRK-B");
    expect(fromMarketstackSymbol("AAPL")).toBe("AAPL");
    expect(eodEndpoint(["BRK-B", "AAPL"], "2026-01-01", "2026-01-31")).toContain("symbols=BRK.B%2CAAPL");
  });
});
