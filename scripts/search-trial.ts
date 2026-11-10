/**
 * Side-by-side trial of the two web searches behind Bull & Bear and big-move reasons: Claude's
 * built-in web search, and Keenable results fed to the same prompt through a search tool.
 * Each run spends Claude credits (both arms) and is recorded in llm_calls under a "trial:" purpose,
 * so it never counts as the page's own job. Nothing else is written to the database: results go to
 * .data/search-trial/results.json for review.
 *
 * Usage:
 *   pnpm search:trial INTC,ALAB --confirm [--arm claude|keenable] [--feature bull_bear|price_moves]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

try {
  process.loadEnvFile(".env.local");
} catch {
  // env may already be set
}

const OUT_DIR = path.join(".data", "search-trial");
const OUT_FILE = path.join(OUT_DIR, "results.json");

type Arm = "claude" | "keenable";
type Feature = "bull_bear" | "price_moves";

const argAfter = (flag: string): string | undefined => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

async function main() {
  const [{ getDb }, { getEnv }, llmClient, { usdToMicros, llmSpendThisMonth, microsToUsd }, { createKeenableClient }, { keenableResearchSearch }, { researchBullBear }, { researchPriceMoves }] =
    await Promise.all([
      import("../lib/db"),
      import("../lib/env"),
      import("../lib/llm/client"),
      import("../lib/llm/budget"),
      import("../lib/providers/keenable/client"),
      import("../lib/ingest/web-search"),
      import("../lib/ingest/bull-bear"),
      import("../lib/ingest/price-moves"),
    ]);

  if (!process.argv.includes("--confirm")) throw new Error("Refusing to spend Claude credits without --confirm");
  const tickers = (process.argv[2] ?? "").toUpperCase().split(",").filter(Boolean);
  if (tickers.length === 0) throw new Error("Usage: search:trial <TICKER[,TICKER...]> --confirm [--arm claude|keenable] [--feature bull_bear|price_moves]");
  const arms: Arm[] = argAfter("--arm") ? [argAfter("--arm") as Arm] : ["claude", "keenable"];
  const features: Feature[] = argAfter("--feature") ? [argAfter("--feature") as Feature] : ["bull_bear", "price_moves"];

  const env = getEnv();
  if (!llmClient.isLlmLive()) throw new Error("LLM_LIVE is not true (or ANTHROPIC_API_KEY is unset)");
  const db = await getDb();
  const budgetMicros = usdToMicros(env.LLM_MONTHLY_BUDGET_USD);
  const clients: Record<Arm, ReturnType<typeof llmClient.getLlmClient>> = {
    claude: llmClient.getLlmClient(db),
    keenable: llmClient.createLlmClient({
      db,
      transport: null,
      researchTransport: llmClient.toolSearchResearchTransport(env.ANTHROPIC_API_KEY!, keenableResearchSearch(createKeenableClient({ apiKey: env.KEENABLE_API_KEY ?? "" }))),
      budgetMicros,
    }),
  };

  mkdirSync(OUT_DIR, { recursive: true });
  let saved: Record<string, unknown> = {};
  try {
    saved = JSON.parse(readFileSync(OUT_FILE, "utf8")) as Record<string, unknown>;
  } catch {
    // first run
  }

  const now = () => new Date();
  try {
    for (const ticker of tickers) {
      const [company] = await db.query<{ name: string; is_bank: boolean }>("select name, is_bank from tickers where ticker = $1", [ticker]);
      if (!company) throw new Error(`${ticker} isn't ingested`);
      for (const feature of features) {
        for (const arm of arms) {
          const purpose = `trial:${feature}:${arm}`;
          const started = Date.now();
          const key = `${ticker}/${feature}/${arm}`;
          try {
            const run =
              feature === "bull_bear"
                ? await researchBullBear(ticker, { name: company.name, isBank: company.is_bank }, { db, llm: clients[arm], now, purpose })
                : await researchPriceMoves(ticker, company.name, { db, llm: clients[arm], now, purpose });
            const { reply } = run;
            saved[key] = {
              ticker,
              feature,
              arm,
              ranAt: now().toISOString(),
              ms: Date.now() - started,
              costUsd: microsToUsd(reply.costMicros),
              inputTokens: reply.inputTokens,
              outputTokens: reply.outputTokens,
              model: reply.model,
              citations: reply.data.citations.length,
              searches: reply.searches ?? 0,
              text: reply.data.text,
              ...("content" in run ? { content: run.content, dropped: run.dropped } : { asked: run.asked, moves: run.moves }),
            };
            console.log(`${key}: $${microsToUsd(reply.costMicros).toFixed(3)}, ${reply.searches ?? 0} searches, ${reply.inputTokens} in / ${reply.outputTokens} out, ${((Date.now() - started) / 1000).toFixed(0)} s`);
          } catch (e) {
            saved[key] = { ticker, feature, arm, ranAt: now().toISOString(), ms: Date.now() - started, error: e instanceof Error ? e.message : String(e) };
            console.log(`${key}: FAILED ${e instanceof Error ? e.message : String(e)}`);
          }
          writeFileSync(OUT_FILE, JSON.stringify(saved, null, 1));
        }
      }
    }
  } finally {
    console.log(`Claude spend this month (ledger): $${microsToUsd(await llmSpendThisMonth(db, now())).toFixed(2)}`);
    console.log(`results: ${OUT_FILE}`);
    await db.close();
  }
}

main().catch((e: unknown) => {
  console.error((e instanceof Error ? e.message : String(e)).replace(/postgres(ql)?:\/\/\S+/g, "<url>"));
  process.exit(1);
});
