/**
 * Applies the retention rules (lib/ingest/retention.ts) to every stored company at once. Ingest
 * prunes each company as it refreshes; this catches up the ones nobody has opened since.
 * Everything removed can be fetched again from EDGAR.
 *
 * Usage:
 *   pnpm db:prune            -> counts what would go, changes nothing
 *   pnpm db:prune --confirm  -> deletes it, one company per transaction
 */
try {
  process.loadEnvFile(".env.local");
} catch {
  // env may already be set
}

async function main() {
  const [{ getDb }, { pruneTicker }] = await Promise.all([import("../lib/db"), import("../lib/ingest/retention")]);
  const confirm = process.argv.includes("--confirm");
  const db = await getDb();
  const now = new Date();
  const totals = { filings: 0, facts: 0, earnings: 0 };
  try {
    const tickers = (await db.query<{ ticker: string }>("select ticker from tickers order by ticker")).map((r) => r.ticker);
    for (const ticker of tickers) {
      // A dry run deletes inside a transaction and rolls it back, so the counts are exact.
      const pruned = await db
        .tx(async (q) => {
          const n = await pruneTicker(q, ticker, now);
          if (!confirm) throw Object.assign(new Error("dry run"), { counts: n });
          return n;
        })
        .catch((e: unknown) => {
          if (e instanceof Error && "counts" in e) return (e as Error & { counts: typeof totals }).counts;
          throw e;
        });
      totals.filings += pruned.filings;
      totals.facts += pruned.facts;
      totals.earnings += pruned.earnings;
    }
    console.log(`${confirm ? "deleted" : "would delete"} across ${tickers.length} companies: ${totals.filings} filings (with their events), ${totals.facts} financial facts, ${totals.earnings} earnings rows`);
    if (!confirm) console.log("Run again with --confirm to delete.");
  } finally {
    await db.close();
  }
}

main().catch((e: unknown) => {
  console.error((e instanceof Error ? e.message : String(e)).replace(/postgres(ql)?:\/\/\S+/g, "<url>"));
  process.exit(1);
});
