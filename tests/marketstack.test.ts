import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { MarketstackBudgetError, marketstackRequestsThisMonth } from "@/lib/providers/marketstack/budget";
import {
  LATEST_FIXTURE,
  MarketstackError,
  createFixtureMarketstackClient,
  createLiveMarketstackClient,
} from "@/lib/providers/marketstack/client";
import { countRows, createTestDb } from "./helpers/test-db";

const KEY = "sk_test_secret_123";
const NOW = new Date("2026-10-24T22:00:00Z");

const eodBody = (dates: string[]) => ({
  pagination: { limit: 1000, offset: 0, count: dates.length, total: dates.length },
  data: dates.map((d, i) => ({
    date: `${d}T00:00:00+0000`,
    symbol: "TEST",
    exchange: "XNAS",
    open: 10 + i,
    high: 11 + i,
    low: 9 + i,
    close: 10.5 + i,
    volume: 1000 + i,
    adj_close: 10.5 + i,
  })),
});

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.query("delete from provider_calls");
});

describe("Marketstack fixture mode", () => {
  it("reads fixtures, filters the date range, and never touches the budget", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ms-"));
    writeFileSync(path.join(dir, "TEST.json"), JSON.stringify(eodBody(["2026-10-23", "2026-10-21", "2026-10-22"])));
    const client = createFixtureMarketstackClient(dir);

    const res = await client.getEod("TEST", "2026-10-22", "2026-10-23");
    expect(res.source).toBe("fixture");
    expect(res.bars.map((b) => b.date)).toEqual(["2026-10-22", "2026-10-23"]);
    // 2026-10-22 is index 2 in the shuffled input.
    expect(res.bars[0]).toMatchObject({ close: 12.5, adjClose: 12.5, volume: 1002, currency: "USD" });
    expect(await countRows(db, "provider_calls")).toBe(0);
  });

  it("serves latest prices from the shared latest-price fixture", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ms-"));
    const body = eodBody(["2026-10-22", "2026-10-23"]);
    writeFileSync(path.join(dir, LATEST_FIXTURE), JSON.stringify(body));
    const res = await createFixtureMarketstackClient(dir).getLatestBatch(["TEST", "NOPE"]);
    expect(res.barsByTicker.get("TEST")!.map((b) => b.date)).toEqual(["2026-10-23"]);
    expect(res.barsByTicker.get("NOPE")).toEqual([]);
    expect(await countRows(db, "provider_calls")).toBe(0);
  });

  it("fails clearly when a fixture is missing", async () => {
    const client = createFixtureMarketstackClient(mkdtempSync(path.join(tmpdir(), "ms-")));
    await expect(client.getEod("ZZZZ", "2026-01-01", "2026-02-01")).rejects.toThrow(/No Marketstack fixture/);
  });
});

describe("Marketstack live mode", () => {
  it("records each call, logs the running count, and keeps the key out of logs and the DB", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
    const fetchFn = vi.fn(async (url: string) => {
      expect(url).toContain(`access_key=${KEY}`);
      return Response.json(eodBody(["2026-10-23"]));
    });
    const client = createLiveMarketstackClient({ apiKey: KEY, db, fetch: fetchFn, now: () => NOW });

    await client.getEod("TEST", "2026-10-01", "2026-10-23");
    await client.getEod("TEST", "2026-10-24", "2026-10-24");
    spy.mockRestore();

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(await marketstackRequestsThisMonth(db, NOW)).toBe(2);
    expect(lines.some((l) => l.includes("1/90 requests used (2026-10) TEST"))).toBe(true);
    expect(lines.some((l) => l.includes("2/90 requests used (2026-10) TEST"))).toBe(true);
    expect(lines.join("\n")).not.toContain(KEY);
    const stored = await db.query<{ endpoint: string; status: string }>("select endpoint, status from provider_calls");
    expect(stored.every((r) => !r.endpoint.includes(KEY) && r.status === "ok")).toBe(true);
  });

  it("refuses to call once the month reaches 90, without hitting the network", async () => {
    await db.query(
      `insert into provider_calls (provider, month_key, endpoint, status)
       select 'marketstack', '2026-10', '/eod?seed', 'ok' from generate_series(1, 89)`,
    );
    const fetchFn = vi.fn(async () => Response.json(eodBody(["2026-10-23"])));
    const client = createLiveMarketstackClient({ apiKey: KEY, db, fetch: fetchFn, now: () => NOW });

    await client.getEod("TEST", "2026-10-23", "2026-10-23"); // call #90 is allowed
    await expect(client.getEod("TEST", "2026-10-23", "2026-10-23")).rejects.toBeInstanceOf(MarketstackBudgetError);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(await marketstackRequestsThisMonth(db, NOW)).toBe(90);
  });

  it("counts one request per ticker, because that's how Marketstack bills", async () => {
    const fetchFn = vi.fn(async () => Response.json(eodBody(["2026-10-23"])));
    const client = createLiveMarketstackClient({ apiKey: KEY, db, fetch: fetchFn, now: () => NOW });
    await client.getLatestBatch(["AAA", "BBB", "CCC", "DDD", "EEE"]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(await marketstackRequestsThisMonth(db, NOW)).toBe(5);
    await client.getEodBatch(["AAA", "BBB"], "2026-10-01", "2026-10-23");
    expect(await marketstackRequestsThisMonth(db, NOW)).toBe(7);
  });

  it("refuses a whole batch that won't fit in what's left, without hitting the network", async () => {
    const fetchFn = vi.fn(async () => Response.json(eodBody(["2026-10-23"])));
    const client = createLiveMarketstackClient({ apiKey: KEY, db, fetch: fetchFn, now: () => NOW, monthlyLimit: 3 });
    await client.getLatestBatch(["AAA", "BBB"]);
    await expect(client.getLatestBatch(["CCC", "DDD"])).rejects.toBeInstanceOf(MarketstackBudgetError);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(await marketstackRequestsThisMonth(db, NOW)).toBe(2);
    await client.getLatestBatch(["CCC"]); // one request still fits
    expect(await marketstackRequestsThisMonth(db, NOW)).toBe(3);
  });

  it("the migration corrects past batched calls from their stored endpoint", async () => {
    const sql = readFileSync(path.join("supabase", "migrations", "20261103000100_provider_calls_requests.sql"), "utf8");
    await db.query(
      `insert into provider_calls (provider, month_key, endpoint, status) values
         ('marketstack', '2026-10', '/eod/latest?symbols=AAA%2CBBB%2CCCC&limit=1000', 'ok'),
         ('marketstack', '2026-10', '/eod?symbols=AAPL&date_from=x', 'ok'),
         ('marketstack', '2026-10', '/eod?seed', 'ok')`,
    );
    await db.exec(sql.slice(sql.indexOf("update public.provider_calls")));
    const rows = await db.query<{ requests: number }>("select requests from provider_calls order by id");
    expect(rows.map((r) => r.requests)).toEqual([3, 1, 1]);
  });

  it("budgets concurrent callers so they can't overshoot the limit", async () => {
    const fetchFn = vi.fn(async () => Response.json(eodBody(["2026-10-23"])));
    const client = createLiveMarketstackClient({ apiKey: KEY, db, fetch: fetchFn, now: () => NOW, monthlyLimit: 3 });
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => client.getEod("TEST", "2026-10-23", "2026-10-23")),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("counts failed calls and surfaces Marketstack error codes", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({ error: { code: "usage_limit_reached", message: "limit" } }, { status: 429 }),
    );
    const client = createLiveMarketstackClient({ apiKey: KEY, db, fetch: fetchFn, now: () => NOW });
    await expect(client.getEod("TEST", "2026-10-23", "2026-10-23")).rejects.toMatchObject({
      name: MarketstackError.name,
      code: "usage_limit_reached",
    });
    const [row] = await db.query<{ status: string }>("select status from provider_calls");
    expect(row?.status).toBe("error");
  });

  it("sends several tickers in one call, drops null-close rows, and hands over the raw body first", async () => {
    const body = {
      pagination: { limit: 1000, offset: 0, count: 3, total: 3 },
      data: [
        { date: "2026-10-23T00:00:00+0000", symbol: "AAA", close: 1 },
        { date: "2026-10-24T00:00:00+0000", symbol: "AAA", close: null },
        { date: "2026-10-23T00:00:00+0000", symbol: "BBB", close: 2 },
      ],
    };
    const raws: unknown[] = [];
    const fetchFn = vi.fn(async () => Response.json(body));
    const client = createLiveMarketstackClient({
      apiKey: KEY,
      db,
      fetch: fetchFn,
      now: () => NOW,
      onRawResponse: (j) => void raws.push(j),
    });

    const res = await client.getEodBatch(["AAA", "BBB", "CCC"], "2026-10-01", "2026-10-24");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(await marketstackRequestsThisMonth(db, NOW)).toBe(3);
    expect(raws).toEqual([body]);
    expect(res.barsByTicker.get("AAA")!.map((b) => b.date)).toEqual(["2026-10-23"]);
    expect(res.barsByTicker.get("BBB")!.map((b) => b.close)).toEqual([2]);
    expect(res.barsByTicker.get("CCC")).toEqual([]);
  });

  it("saves the raw body even when validation fails", async () => {
    const bad = { pagination: { limit: 1000 }, data: "nope" };
    const raws: unknown[] = [];
    const client = createLiveMarketstackClient({
      apiKey: KEY,
      db,
      fetch: async () => Response.json(bad),
      now: () => NOW,
      onRawResponse: (j) => void raws.push(j),
    });
    await expect(client.getEod("TEST", "2026-10-23", "2026-10-23")).rejects.toThrow();
    expect(raws).toEqual([bad]);
  });

  it("latest prices for many tickers take one HTTP call, one request and one bar per ticker", async () => {
    const body = {
      pagination: { limit: 1000, offset: 0, count: 3, total: 3 },
      data: [
        { date: "2026-10-23T00:00:00+0000", symbol: "MSFT", close: 500 },
        { date: "2026-10-22T00:00:00+0000", symbol: "MSFT", close: 495 },
        { date: "2026-10-23T00:00:00+0000", symbol: "DELL", close: 150 },
      ],
    };
    const urls: string[] = [];
    const client = createLiveMarketstackClient({
      apiKey: KEY,
      db,
      fetch: async (u) => (urls.push(u), Response.json(body)),
      now: () => NOW,
    });
    const res = await client.getLatestBatch(["MSFT", "DELL", "HPQ"]);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/v2/eod/latest?symbols=MSFT%2CDELL%2CHPQ");
    expect(await marketstackRequestsThisMonth(db, NOW)).toBe(3);
    expect(res.barsByTicker.get("MSFT")!.map((b) => [b.date, b.close])).toEqual([["2026-10-23", 500]]);
    expect(res.barsByTicker.get("DELL")).toHaveLength(1);
    expect(res.barsByTicker.get("HPQ")).toEqual([]);
  });

  it("refuses to start without an API key", () => {
    expect(() => createLiveMarketstackClient({ apiKey: "", db })).toThrow(/MARKETSTACK_API_KEY/);
  });
});
