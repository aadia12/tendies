/**
 * Makes ONE live Marketstack call and saves the response as fixtures/marketstack/<TICKER>.json.
 * Several tickers can share the call (rows across all symbols must fit in 1000, ~252 per year).
 * Each run spends one of the 100 monthly requests.
 *
 * Usage (live flag set for this command only):
 *   MARKETSTACK_LIVE=true pnpm record:marketstack AAPL,NVDA --confirm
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
  const [{ getDb }, { getEnv }, client, { marketstackCallsThisMonth }, { EodResponseSchema }] = await Promise.all([
    import("../lib/db"),
    import("../lib/env"),
    import("../lib/providers/marketstack/client"),
    import("../lib/providers/marketstack/budget"),
    import("../lib/providers/marketstack/types"),
  ]);

  const tickers = (process.argv[2] ?? "").toUpperCase().split(",").filter(Boolean);
  if (tickers.length === 0 || tickers.some((t) => !/^[A-Z.]{1,10}$/.test(t))) {
    throw new Error("Usage: record:marketstack <TICKER[,TICKER...]> --confirm");
  }
  if (!process.argv.includes("--confirm")) throw new Error("Refusing to spend a live call without --confirm");

  const env = getEnv();
  if (!env.MARKETSTACK_LIVE) throw new Error("MARKETSTACK_LIVE is not true; refusing to call the live API");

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
    console.log(`Marketstack live calls this month (local ledger): ${await marketstackCallsThisMonth(db, now)}`);
    await db.close();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
