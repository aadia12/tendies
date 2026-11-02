/**
 * Makes ONE live Marketstack call and saves the response as fixtures/marketstack/<TICKER>.json.
 * Several tickers can share the call (rows across all symbols must fit in 1000, ~252 per year).
 * Each run spends one of the 100 monthly requests.
 *
 * Usage (live flag set for this command only):
 *   MARKETSTACK_LIVE=true pnpm record:marketstack AAPL,NVDA --confirm
 *   MARKETSTACK_LIVE=true pnpm record:marketstack --latest --confirm
 *     -> one /eod/latest call for every comps peer in lib/comps/manual-peers.ts,
 *        saved to fixtures/marketstack/_latest.json
 *
 * Stop `pnpm dev` first: both use the local PGlite database (budget ledger), which allows one
 * process at a time.
 *
 * Guards: requires MARKETSTACK_LIVE=true and --confirm, refuses to overwrite existing fixtures,
 * refuses batches that could exceed 1000 rows, and goes through the provider_calls budget
 * (refuses at 90/month) in the local dev database. The raw body is written to .data/ before
 * anything is validated, so a paid response is never lost.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

try {
  process.loadEnvFile(".env.local");
} catch {
  // env may already be set
}

const TRADING_DAYS_PER_YEAR = 252;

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
  const to = now.toISOString().slice(0, 10);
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
