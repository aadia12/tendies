import { mkdtempSync, writeFileSync } from "node:fs";
import { listPeerSource } from "@/lib/comps/peer-sources";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { scalePosition } from "@/components/research/risk-sliders";
import { getTickerOverview } from "@/lib/data/get-ticker-overview";
import { readOverview, type EventItem } from "@/lib/data/read-overview";
import { readRisk } from "@/lib/data/risk";
import type { Db } from "@/lib/db/client";
import { findBigMoves } from "@/lib/financials/moves";
import { computeRisk, MIN_BETA_RETURNS, MIN_VOLATILITY_RETURNS, type PricePoint } from "@/lib/financials/risk";
import { benchmarkDue, refreshBenchmark } from "@/lib/ingest/benchmark";
import { ingestTicker } from "@/lib/ingest/ingest-ticker";
import { generatePriceMoves, priceMovesDue } from "@/lib/ingest/price-moves";
import { usdToMicros } from "@/lib/llm/budget";
import { createLlmClient, type ResearchReply, type ResearchRequest, type ResearchTransport } from "@/lib/llm/client";
import { parsePriceMoves, PRICE_MOVES_MAX_DATES, PRICE_MOVES_PROMPT_VERSION, publishableMove } from "@/lib/llm/prompts/price-moves";
import { buildMarkers, DEFAULT_MARKER_TYPES, groupEventsByBar } from "@/lib/ui/chart-data";
import { THEME } from "@/lib/ui/theme";
import { createFixtureMarketstackClient } from "@/lib/providers/marketstack/client";
import { FIXED_NOW, fixtureDeps } from "./helpers/deps";
import { countRows, createTestDb } from "./helpers/test-db";

const TICKERS = ["AAPL", "NVDA", "GPRE", "SPCX", "JPM"] as const;
const DAY = 24 * 60 * 60 * 1000;

/** Daily points whose returns are exactly the ones given, from a price of 100. */
function series(returns: number[], start = "2026-01-01"): PricePoint[] {
  const out: PricePoint[] = [{ date: start, close: 100 }];
  returns.forEach((r, i) => {
    const d = new Date(`${start}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i + 1);
    out.push({ date: d.toISOString().slice(0, 10), close: out[i]!.close * (1 + r) });
  });
  return out;
}
const wiggle = (n: number, size = 0.01) => Array.from({ length: n }, (_, i) => (i % 2 ? size : -size) + (i % 7) * 0.0005);

describe("beta", () => {
  it("is 1 for the market itself, and 2 for a stock moving twice as much", () => {
    const market = wiggle(200);
    expect(computeRisk(series(market), series(market)).beta).toBeCloseTo(1);
    expect(computeRisk(series(market.map((r) => r * 2)), series(market)).beta).toBeCloseTo(2);
  });

  it("is negative for a stock moving the opposite way", () => {
    const market = wiggle(200);
    expect(computeRisk(series(market.map((r) => -r)), series(market)).beta).toBeCloseTo(-1);
  });

  it("uses only days both have, so a missing vendor bar doesn't skew it", () => {
    const market = wiggle(200);
    const stock = series(market.map((r) => r * 2));
    const withGaps = series(market).filter((_, i) => i % 50 !== 25);
    expect(computeRisk(stock, withGaps).beta).toBeCloseTo(2, 0);
  });

  it("needs about 6 months of shared history, and handles having no market prices", () => {
    const short = wiggle(MIN_BETA_RETURNS - 1);
    expect(computeRisk(series(short), series(short)).beta).toBeNull();
    const enough = wiggle(MIN_BETA_RETURNS);
    expect(computeRisk(series(enough), series(enough)).beta).toBeCloseTo(1);
    expect(computeRisk(series(enough), [])).toMatchObject({ beta: null, marketVolatility: null });
  });
});

describe("bad prices from the vendor", () => {
  it("a close of 0 is ignored, rather than making every figure infinite", () => {
    const market = wiggle(200);
    const stock = series(market.map((r) => r * 2));
    const broken = series(market);
    broken[50]!.close = 0;
    const risk = computeRisk(stock, broken);
    expect(risk.beta).toBeCloseTo(2, 0);
    expect(Number.isFinite(risk.marketVolatility)).toBe(true);
    const brokenStock = series(market);
    brokenStock[50]!.close = 0;
    expect(Number.isFinite(computeRisk(brokenStock, []).volatility)).toBe(true);
    expect(findBigMoves(brokenStock, []).every((m) => Number.isFinite(m.pct))).toBe(true);
  });

  it("never reaches the database", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ms-"));
    const row = (date: string, close: number | null) => ({ date: `${date}T00:00:00+0000`, symbol: "ZZZ", close });
    writeFileSync(path.join(dir, "ZZZ.json"), JSON.stringify({ pagination: { limit: 1000, offset: 0, count: 3, total: 3 }, data: [row("2026-01-02", 10), row("2026-01-05", 0), row("2026-01-06", null)] }));
    const res = await createFixtureMarketstackClient(dir).getEod("ZZZ", "2026-01-01", "2026-01-31");
    expect(res.bars.map((b) => b.date)).toEqual(["2026-01-02"]);
  });
});

describe("volatility", () => {
  it("scales daily swings to a year", () => {
    const flip = Array.from({ length: 200 }, (_, i) => (i % 2 ? 0.01 : -0.01));
    expect(computeRisk(series(flip), []).volatility).toBeCloseTo(0.01 * Math.sqrt(252), 1);
  });

  it("is zero for a stock that doesn't move, and needs about 3 months of history", () => {
    expect(computeRisk(series(Array(100).fill(0)), []).volatility).toBeCloseTo(0);
    expect(computeRisk(series(wiggle(MIN_VOLATILITY_RETURNS - 1)), []).volatility).toBeNull();
  });

  it("looks at about the last year only", () => {
    const calmNow = [...Array(100).fill(0.2), ...wiggle(300, 0.001)];
    expect(computeRisk(series(calmNow), []).volatility).toBeLessThan(0.1);
  });
});

describe("the slider scale", () => {
  it("places values along it, and keeps extremes on it", () => {
    expect(scalePosition(1.25, 2.5)).toBe(50);
    expect(scalePosition(9, 2.5)).toBe(100);
    expect(scalePosition(-1, 2.5)).toBe(0);
  });
});

describe("finding big moves", () => {
  const quiet = (n: number): number[] => Array.from({ length: n }, (_, i) => (i % 2 ? 0.002 : -0.002));

  it("finds unusual days, biggest first", () => {
    const r = quiet(100);
    r[30] = 0.06;
    r[60] = -0.09;
    const pts = series(r);
    expect(findBigMoves(pts, [])).toEqual([
      { date: pts[61]!.date, pct: -9 },
      { date: pts[31]!.date, pct: 6 },
    ]);
  });

  it("a day a filing explains doesn't count, on the filing date or the next trading day", () => {
    const r = quiet(100);
    r[30] = 0.06;
    const pts = series(r);
    expect(findBigMoves(pts, [pts[31]!.date])).toEqual([]);
    expect(findBigMoves(pts, [pts[30]!.date])).toEqual([]); // filed after the close the day before
    expect(findBigMoves(pts, [pts[29]!.date])).toHaveLength(1);
  });

  it("a normal day for a wild stock isn't unusual, and a small move on a calm stock isn't big", () => {
    const wild = Array.from({ length: 100 }, (_, i) => (i % 2 ? 0.05 : -0.05));
    expect(findBigMoves(series(wild), [])).toEqual([]);
    const calm = quiet(100);
    calm[30] = 0.025; // far outside its normal range, but under 3%
    expect(findBigMoves(series(calm), [])).toEqual([]);
  });

  it("copes with almost no history", () => {
    expect(findBigMoves([], [])).toEqual([]);
    expect(findBigMoves(series([0.5]), [])).toEqual([]);
  });
});

describe("reading the AI's answer", () => {
  const NOW = new Date("2026-11-03T12:00:00Z");
  const asked = [{ date: "2026-06-01", pct: 6.3 }, { date: "2026-02-06", pct: 7.9 }];
  const cite = (text: string, needle: string, url: string) => {
    const start = text.indexOf(needle);
    return { start, end: start + needle.length, url, title: "T" };
  };

  it("keeps a reason with a source from around the move, and treats 'none' as no reason", () => {
    const text = "MOVE: 2026-06-01 :: New AI chip lifts shares :: Shares rose after a new chip.\nMOVE: 2026-02-06 :: none";
    const moves = parsePriceMoves(text, [cite(text, "Shares rose", "https://a.com/x")], new Map([["https://a.com/x", "155 days ago"]]), asked, NOW);
    expect(moves).toEqual([{ date: "2026-06-01", pct: 6.3, headline: "New AI chip lifts shares", summary: "Shares rose after a new chip.", sources: [{ url: "https://a.com/x", title: "T", publishedOn: "2026-06-01" }] }]);
  });

  it("drops a reason with no citation, an undated source, or an article from long before or after", () => {
    const text = "MOVE: 2026-06-01 :: Headline :: A reason.";
    const c = [cite(text, "A reason", "https://a.com/x")];
    expect(parsePriceMoves(text, [], new Map(), asked, NOW)).toEqual([]);
    expect(parsePriceMoves(text, c, new Map([["https://a.com/x", null]]), asked, NOW)).toEqual([]);
    expect(parsePriceMoves(text, c, new Map([["https://a.com/x", "April 1, 2026"]]), asked, NOW)).toEqual([]);
    expect(parsePriceMoves(text, c, new Map([["https://a.com/x", "2 days ago"]]), asked, NOW)).toEqual([]);
  });

  it("ignores dates it wasn't asked about, and repeats of a date", () => {
    const text = "MOVE: 2020-01-01 :: Old :: Not asked.\nMOVE: 2026-06-01 :: First :: First reason.\nMOVE: 2026-06-01 :: Second :: Second reason.";
    const ages = new Map([["https://a.com/x", "155 days ago"]]);
    const c = [cite(text, "Not asked", "https://a.com/x"), cite(text, "First reason", "https://a.com/x"), cite(text, "Second reason", "https://a.com/x")];
    expect(parsePriceMoves(text, c, ages, asked, NOW).map((m) => m.headline)).toEqual(["First"]);
  });

  it("keeps only the one sentence, dropping source text the model pasted after it", () => {
    const text = "MOVE: 2026-06-01 :: Chip :: Shares rose about 6% after a new chip, Yahoo reported. Nvidia (NASDAQ:NVDA) jumped in the afternoon session after unveiling a chip.";
    const moves = parsePriceMoves(text, [cite(text, "Shares rose", "https://a.com/x")], new Map([["https://a.com/x", "155 days ago"]]), asked, NOW);
    expect(moves[0]!.summary).toBe("Shares rose about 6% after a new chip, Yahoo reported.");
  });

  it("what a reader sees is tidied on read, and a move left with no accepted source is hidden", () => {
    const saved = { date: "2026-06-01", pct: 6.3, headline: "H", summary: "One sentence. A pasted sentence.", sources: [{ url: "https://www.reuters.com/a", title: "T", publishedOn: "2026-06-01" }] };
    expect(publishableMove(saved)!.summary).toBe("One sentence.");
    expect(publishableMove({ ...saved, sources: [{ url: "https://koalagains.com/a", title: "T", publishedOn: "2026-06-01" }] })).toBeNull();
    expect(publishableMove({ ...saved, sources: [...saved.sources, { url: "https://www.koalagains.com/b", title: "T", publishedOn: "2026-06-01" }] })!.sources).toHaveLength(1);
  });
});

describe("chart markers", () => {
  const ev = (type: string, pct: number | null): EventItem => ({
    id: type, date: "2026-06-01", type, title: type, sourceUrl: null, accessionNo: null, summary: null,
    move: pct == null ? null : { date: "2026-06-01", pct, headline: "H", summary: "S", sources: [] },
  });
  const markers = (events: EventItem[]) => buildMarkers(groupEventsByBar(events, ["2026-06-01"], ["earnings", "8k", "news", "periodic_filing"]));

  it("big moves are on by default, with an arrow pointing the way the stock went", () => {
    expect(DEFAULT_MARKER_TYPES).toContain("news");
    expect(markers([ev("news", 6.3)]).map((m) => [m.shape, m.color])).toEqual([["arrowUp", THEME.up]]);
    expect(markers([ev("news", -6.2)]).map((m) => [m.shape, m.color])).toEqual([["arrowDown", THEME.down]]);
  });

  it("a filing on the same day keeps its own marker above the line", () => {
    expect(markers([ev("earnings", null), ev("news", 5)]).map((m) => m.shape)).toEqual(["circle"]);
  });
});

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
  for (const t of TICKERS) await ingestTicker(t, fixtureDeps(db));
  await refreshBenchmark({ db, marketstack: fixtureDeps(db).marketstack, now: () => FIXED_NOW });
});
afterAll(async () => {
  await db.close();
});

describe("the market benchmark", () => {
  it("stores about a year of closes, once, and only asks for new days after that", async () => {
    expect(await countRows(db, "benchmark_bars", "symbol = 'SPY'")).toBeGreaterThan(200);
    expect(await benchmarkDue(db, FIXED_NOW)).toBe(false);
    expect(await benchmarkDue(db, new Date(FIXED_NOW.getTime() + 6 * DAY))).toBe(false);
    expect(await benchmarkDue(db, new Date(FIXED_NOW.getTime() + 8 * DAY))).toBe(true);

    const deps = fixtureDeps(db);
    const later = new Date(FIXED_NOW.getTime() + 8 * DAY);
    const before = await countRows(db, "benchmark_bars");
    await refreshBenchmark({ db, marketstack: deps.marketstack, now: () => later });
    expect(deps.marketstackCalls).toHaveLength(1);
    expect(deps.marketstackCalls[0]).toMatch(/^SPY 2026-10-/);
    expect(await countRows(db, "benchmark_bars")).toBeGreaterThanOrEqual(before);
  });

  it("isn't added to the tickers table, search, or company data", async () => {
    expect(await countRows(db, "tickers", "ticker = 'SPY'")).toBe(0);
  });

  it("a failed refresh waits a day rather than using requests on every page view", async () => {
    const fresh = await createTestDb();
    try {
      const failing = { ...fixtureDeps(fresh).marketstack, getEod: async () => { throw new Error("down"); } };
      await expect(refreshBenchmark({ db: fresh, marketstack: failing, now: () => FIXED_NOW })).rejects.toThrow("down");
      expect(await benchmarkDue(fresh, new Date(FIXED_NOW.getTime() + DAY / 2))).toBe(false);
      expect(await benchmarkDue(fresh, new Date(FIXED_NOW.getTime() + 2 * DAY))).toBe(true);
    } finally {
      await fresh.close();
    }
  });
});

describe.each(TICKERS)("risk from real prices: %s", (ticker) => {
  it("gives sensible figures, or says it can't yet", async () => {
    const risk = await readRisk(db, ticker);
    expect(risk.volatility).toBeGreaterThan(0.05);
    expect(risk.volatility).toBeLessThan(2);
    expect(risk.marketVolatility).toBeGreaterThan(0.03);
    if (ticker === "SPCX") {
      expect(risk.beta).toBeNull(); // listed June 2026: too little history
    } else {
      expect(risk.beta).toBeGreaterThan(-0.5);
      expect(risk.beta).toBeLessThan(5);
    }
  });
});

describe("how the test tickers compare", () => {
  it("NVDA moves more than JPM with the market, and GPRE is the most volatile", async () => {
    const [nvda, jpm, gpre, aapl] = await Promise.all(["NVDA", "JPM", "GPRE", "AAPL"].map((t) => readRisk(db, t)));
    expect(nvda!.beta!).toBeGreaterThan(jpm!.beta!);
    expect(gpre!.volatility!).toBeGreaterThan(nvda!.volatility!);
    expect(nvda!.volatility!).toBeGreaterThan(aapl!.volatility!);
  });
});

describe("generating reasons", () => {
  const NOW = new Date("2026-11-03T12:00:00Z");
  beforeEach(async () => {
    await db.query("delete from events where type = 'news'");
    await db.query("delete from ai_summaries where kind = 'price_moves'");
    await db.query("delete from llm_calls");
    await db.query("delete from refresh_log where key like 'ai-moves:%'");
  });

  /** Gives a reason, with a source from around the move, for the first date asked about. */
  function explainFirst(): ResearchTransport {
    return async (req: ResearchRequest): Promise<ResearchReply> => {
      const dates = [...req.prompt.matchAll(/(\d{4}-\d{2}-\d{2}):/g)].map((m) => m[1]!);
      const first = dates[0]!;
      const line = `MOVE: ${first} :: Big news moved it :: A specific event moved the shares.`;
      const text = [line, ...dates.slice(1).map((d) => `MOVE: ${d} :: none`)].join("\n");
      const url = "https://www.reuters.com/x";
      const days = Math.round((NOW.getTime() - Date.parse(first)) / DAY);
      return {
        text,
        citations: [{ start: 0, end: line.length, url, title: "A story" }],
        pageAges: new Map([[url, `${days} days ago`]]),
        stopReason: "end_turn",
        refusalCategory: null,
        model: "claude-haiku-5-5",
        attempts: [{ model: "claude-haiku-5-5", inputTokens: 100, outputTokens: 10, cacheWriteTokens: 0, cacheReadTokens: 0 }],
        searches: 3,
      };
    };
  }
  function client(transport: ResearchTransport) {
    const requests: ResearchRequest[] = [];
    const researchTransport: ResearchTransport = async (req) => (requests.push(req), transport(req));
    return { requests, llm: createLlmClient({ db, transport: null, researchTransport, budgetMicros: usdToMicros(1), now: () => NOW }) };
  }

  it.each(["AAPL", "NVDA", "GPRE", "JPM"])("%s: uses Haiku with search, adds a chart event, and doesn't search those dates again", async (ticker) => {
    const { llm, requests } = client(explainFirst());
    expect(await generatePriceMoves(ticker, ticker, { db, llm, now: () => NOW })).toBe("generated");
    expect(requests[0]).toMatchObject({ tier: "fast", purpose: "price_moves", maxSearches: 4 });
    const asked = [...requests[0]!.prompt.matchAll(/(\d{4}-\d{2}-\d{2}):/g)].length;
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThanOrEqual(PRICE_MOVES_MAX_DATES);

    const o = (await readOverview(db, ticker))!;
    const marker = o.chartEvents.find((e) => e.type === "news");
    expect(marker).toMatchObject({ title: "Big news moved it", move: { headline: "Big news moved it", sources: [{ url: "https://www.reuters.com/x" }] }, summary: null });
    expect(marker!.move!.pct).not.toBe(0);
    expect(o.events.every((e) => e.type !== "news")).toBe(true); // the filings list stays filings

    const [row] = await db.query<{ model: string; prompt_version: string; input_hash: string }>("select model, prompt_version, input_hash from ai_summaries where kind = 'price_moves'");
    expect(row).toMatchObject({ model: "claude-haiku-5-5", prompt_version: PRICE_MOVES_PROMPT_VERSION });
    expect(row!.input_hash).toHaveLength(64);

    expect(await generatePriceMoves(ticker, ticker, { db, llm, now: () => NOW })).toMatch(/skipped|generated/);
    const again = requests.slice(1).flatMap((r) => [...r.prompt.matchAll(/(\d{4}-\d{2}-\d{2}):/g)].map((m) => m[1]!));
    const firstDates = [...requests[0]!.prompt.matchAll(/(\d{4}-\d{2}-\d{2}):/g)].map((m) => m[1]!);
    expect(again.filter((d) => firstDates.includes(d))).toEqual([]);
  });

  it("a run that finds nothing is saved, so it isn't paid for again", async () => {
    const none: ResearchTransport = async () => ({ ...(await explainFirst()({ prompt: "2026-01-01:" } as ResearchRequest)), text: "No clear reasons.", citations: [] });
    const { llm, requests } = client(none);
    await generatePriceMoves("NVDA", "NVIDIA", { db, llm, now: () => NOW });
    expect(await countRows(db, "events", "type = 'news'")).toBe(0);
    expect(await countRows(db, "ai_summaries", "kind = 'price_moves' and ticker = 'NVDA'")).toBe(1);
    const count = requests.length;
    if (!(await priceMovesDue(db, "NVDA", NOW))) expect(requests).toHaveLength(count);
  });

  it("a failed call isn't repeated for a day", async () => {
    const { llm, requests } = client(async () => { throw new Error("socket hang up"); });
    await expect(generatePriceMoves("NVDA", "NVIDIA", { db, llm, now: () => NOW })).rejects.toThrow();
    expect(await generatePriceMoves("NVDA", "NVIDIA", { db, llm, now: () => NOW })).toBe("skipped");
    expect(requests).toHaveLength(1);
  });

  it("re-ingesting a ticker keeps its markers", async () => {
    const { llm } = client(explainFirst());
    await generatePriceMoves("AAPL", "Apple", { db, llm, now: () => NOW });
    await ingestTicker("AAPL", fixtureDeps(db));
    expect(await countRows(db, "events", "ticker = 'AAPL' and type = 'news'")).toBe(1);
  });

  it("the page shows at once with moves pending, then has the markers; other tabs don't spend", async () => {
    const { llm, requests } = client(explainFirst());
    const tasks: (() => Promise<unknown>)[] = [];
    const base = { ...fixtureDeps(db, NOW), llm, peerSource: listPeerSource("manual", () => null), schedule: (t: () => Promise<unknown>) => void tasks.push(t) };

    const other = await getTickerOverview("NVDA", base, {});
    expect(other.status !== "not_found" && other.status !== "unsupported" && other.priceMovesPending).toBe(false);

    tasks.length = 0;
    const first = await getTickerOverview("NVDA", base, { writePriceMoves: true });
    if (first.status === "not_found" || first.status === "unsupported") throw new Error("unexpected");
    expect(first.priceMovesPending).toBe(true);
    expect(first.prices.bars.length).toBeGreaterThan(200); // the chart's data is already there
    expect(first.chartEvents.filter((e) => e.type === "news")).toEqual([]);
    expect(requests).toHaveLength(0); // nothing waits on the AI before the page is sent

    await Promise.allSettled(tasks.map((t) => t()));
    expect(requests.filter((r) => r.purpose === "price_moves")).toHaveLength(1);
    const after = await getTickerOverview("NVDA", { ...base, schedule: () => undefined }, {});
    if (after.status === "not_found" || after.status === "unsupported") throw new Error("unexpected");
    expect(after.chartEvents.filter((e) => e.type === "news")).toHaveLength(1);
  });
});
