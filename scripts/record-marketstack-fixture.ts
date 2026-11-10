/**
 * Makes ONE live Marketstack call and saves the response as fixtures/marketstack/<TICKER>.json.
 * Several tickers can share the call (rows across all symbols must fit in 1000, ~252 per year).
 * Each run spends one of the 100 monthly requests.
 *
 * Usage (live flag set for this command only):
 *   MARKETSTACK_LIVE=true pnpm record:marketstack AAPL,NVDA --confirm [--to YYYY-MM-DD]
 *   MARKETSTACK_LIVE=true pnpm record:marketstack --latest --confirm
 *     -> one /eod/latest call for every comps peer in lib/comps/manual-peers.ts,
 *        saved to fixtures/marketstack/_latest.json
 *   MARKETSTACK_LIVE=true pnpm record:marketstack --unpriced-peers 2026-10-23 --confirm [--max 15]
 *     -> one /eod call for that day's close of every stored comps peer with no price yet (such as
 *        new AI picks), added to fixtures/marketstack/_latest.json and to the local database.
 *        The date keeps them in step with the other fixtures' last close.
 *
 * Stop `pnpm dev` first: both use the local PGlite database (budget ledger), which allows one
 * process at a time.
 *
 * Guards: requires MARKETSTACK_LIVE=true and --confirm, refuses to overwrite existing fixtures,
 * refuses batches that could exceed 1000 rows, and goes through the provider_calls budget
 * (refuses at 90/month) in the local dev database. The raw body is written to .data/ before
 * anything is validated, so a paid response is never lost.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

try {
  process.loadEnvFile(".env.local");
} catch {
  // env may already be set
}

const TRADING_DAYS_PER_YEAR = 252;
/** Each peer is one monthly request, so a long list needs an explicit --max. */
const DEFAULT_MAX_UNPRICED = 15;

const argAfter = (flag: string): string | undefined => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

async function main() {
  const [{ getDb }, { getEnv }, client, { marketstackRequestsThisMonth }, { EodResponseSchema }] = await Promise.all([
    import("../lib/db"),
    import("../lib/env"),
    import("../lib/providers/marketstack/client"),
    import("../lib/providers/marketstack/budget"),
    import("../lib/providers/marketstack/types"),
  ]);

  if (!process.argv.includes("--confirm")) throw new Error("Refusing to spend a live call without --confirm");
  const env = getEnv();
  if (!env.MARKETSTACK_LIVE) throw new Error("MARKETSTACK_LIVE is not true; refusing to call the live API");

  if (process.argv.includes("--unpriced-peers")) {
    const date = argAfter("--unpriced-peers");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) throw new Error("Usage: --unpriced-peers YYYY-MM-DD --confirm [--max N]");
    const max = Number(argAfter("--max") ?? DEFAULT_MAX_UNPRICED);
    const { upsertPriceBars } = await import("../lib/ingest/prices");
    const db = await getDb();
    try {
      const rows = await db.query<{ peer: string }>(
        `select distinct p.peer from comp_sets c, unnest(c.peers) as p(peer)
         where not exists (select 1 from price_bars b where b.ticker = p.peer) order by 1`,
      );
      const peers = rows.map((r) => r.peer);
      console.log(`unpriced peers: ${peers.length ? peers.join(", ") : "none"}`);
      if (peers.length === 0) return;
      if (peers.length > max) throw new Error(`${peers.length} peers would use ${peers.length} requests (more than --max ${max}); not calling`);

      const file = path.join(client.FIXTURES_DIR, client.LATEST_FIXTURE);
      const fixture = EodResponseSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      mkdirSync(".data", { recursive: true });
      const backup = path.join(".data", `marketstack-raw-unpriced-${Date.now()}.json`);
      let raw: unknown;
      const live = client.createLiveMarketstackClient({
        apiKey: env.MARKETSTACK_API_KEY ?? "",
        db,
        onRawResponse: (json) => {
          raw = json;
          writeFileSync(backup, JSON.stringify(json));
        },
      });
      try {
        const res = await live.getEodBatch(peers, date!, date!);
        const parsed = EodResponseSchema.parse(raw);
        const added = new Set(parsed.data.map((r) => r.symbol.toUpperCase()));
        const data = [...fixture.data.filter((r) => !added.has(r.symbol.toUpperCase())), ...parsed.data];
        writeFileSync(file, JSON.stringify({ pagination: { ...fixture.pagination, count: data.length, total: data.length }, data }, null, 1) + "\n");
        let stored = 0;
        await db.tx(async (q) => {
          for (const t of peers) stored += await upsertPriceBars(q, t, res.barsByTicker.get(t) ?? [], res.source);
        });
        const missing = peers.filter((t) => !added.has(t));
        console.log(`${parsed.data.length} rows added to ${path.relative(process.cwd(), file)}, ${stored} bars stored; missing: ${missing.length ? missing.join(", ") : "none"}`);
      } finally {
        console.log(`raw response backup: ${raw === undefined ? "(none)" : backup}`);
      }
    } finally {
      console.log(`Marketstack requests this month (local ledger): ${await marketstackRequestsThisMonth(db, new Date())}`);
      await db.close();
    }
    return;
  }

  if (process.argv.includes("--latest")) {
    const { MANUAL_PEER_SETS } = await import("../lib/comps/manual-peers");
    const peers = [...new Set(Object.values(MANUAL_PEER_SETS).flatMap((s) => s.map((p) => p.ticker)))];
    const file = path.join(client.FIXTURES_DIR, client.LATEST_FIXTURE);
    if (existsSync(file)) throw new Error(`${file} already exists; not spending a call to overwrite it`);
    const db = await getDb();
    mkdirSync(".data", { recursive: true });
    const backup = path.join(".data", `marketstack-raw-latest-${Date.now()}.json`);
    let raw: unknown;
    const live = client.createLiveMarketstackClient({
      apiKey: env.MARKETSTACK_API_KEY ?? "",
      db,
      onRawResponse: (json) => {
        raw = json;
        writeFileSync(backup, JSON.stringify(json));
      },
    });
    try {
      const res = await live.getLatestBatch(peers);
      const parsed = EodResponseSchema.parse(raw);
      writeFileSync(file, JSON.stringify(parsed, null, 1) + "\n");
      const missing = peers.filter((t) => (res.barsByTicker.get(t) ?? []).length === 0);
      console.log(`${parsed.data.length} rows for ${peers.length} peers (pagination total ${parsed.pagination.total}) -> ${path.relative(process.cwd(), file)}`);
      console.log(`missing: ${missing.length ? missing.join(", ") : "none"}`);
    } finally {
      console.log(`raw response backup: ${raw === undefined ? "(none)" : backup}`);
      console.log(`Marketstack requests this month (local ledger): ${await marketstackRequestsThisMonth(db, new Date())}`);
      await db.close();
    }
    return;
  }

  const tickers = (process.argv[2] ?? "").toUpperCase().split(",").filter(Boolean);
  if (tickers.length === 0 || tickers.some((t) => !/^[A-Z.]{1,10}$/.test(t))) {
    throw new Error("Usage: record:marketstack <TICKER[,TICKER...]> --confirm | --latest --confirm");
  }

  const expectedRows = Math.ceil((env.MARKETSTACK_HISTORY_DAYS / 365) * TRADING_DAYS_PER_YEAR) * tickers.length;
  const allowShort = process.argv.includes("--short-history-ok");
  if (expectedRows > client.MAX_ROWS_PER_CALL && !allowShort) {
    throw new Error(
      `Batch could return ~${expectedRows} rows (> ${client.MAX_ROWS_PER_CALL}); split it, or pass --short-history-ok if some tickers have short histories`,
    );
  }

  const files = tickers.map((t) => path.join(client.FIXTURES_DIR, `${t}.json`));
  const existing = files.filter((f) => existsSync(f));
  if (existing.length) throw new Error(`Fixture already exists: ${existing.join(", ")}`);

  const now = new Date();
  // --to keeps a new ticker in step with the other fixtures' last close; the start stays a year
  // back from today, which is as far as the free tier reaches.
  const to = argAfter("--to") ?? now.toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new Error("--to takes a date: YYYY-MM-DD");
  const from = new Date(now.getTime() - env.MARKETSTACK_HISTORY_DAYS * 86_400_000).toISOString().slice(0, 10);

  const db = await getDb();
  mkdirSync(".data", { recursive: true });
  const backup = path.join(".data", `marketstack-raw-${tickers.join("_")}-${now.getTime()}.json`);
  let raw: unknown;
  const live = client.createLiveMarketstackClient({
    apiKey: env.MARKETSTACK_API_KEY ?? "",
    db,
    onRawResponse: (json) => {
      raw = json;
      writeFileSync(backup, JSON.stringify(json));
    },
  });

  try {
    const res = await live.getEodBatch(tickers, from, to);
    const parsed = EodResponseSchema.parse(raw);
    if (parsed.pagination.total > parsed.pagination.count) {
      console.warn(`WARNING: truncated (${parsed.pagination.count}/${parsed.pagination.total} rows)`);
    }

    mkdirSync(client.FIXTURES_DIR, { recursive: true });
    tickers.forEach((ticker, i) => {
      const data = parsed.data.filter((r) => r.symbol.toUpperCase() === ticker);
      const fixture = { pagination: { limit: client.MAX_ROWS_PER_CALL, offset: 0, count: data.length, total: data.length }, data };
      writeFileSync(files[i]!, JSON.stringify(fixture, null, 1) + "\n");
      const bars = res.barsByTicker.get(ticker) ?? [];
      console.log(
        `${ticker}: ${data.length} rows, ${bars.length} bars ${bars[0]?.date ?? "-"} .. ${bars.at(-1)?.date ?? "-"} -> ${path.relative(process.cwd(), files[i]!)}`,
      );
    });
  } finally {
    console.log(`raw response backup: ${raw === undefined ? "(none)" : backup}`);
    console.log(`Marketstack requests this month (local ledger): ${await marketstackRequestsThisMonth(db, now)}`);
    await db.close();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
