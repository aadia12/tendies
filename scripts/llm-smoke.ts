/**
 * Makes ONE tiny live Claude call to check the key, the model, and the spend ledger. Costs well
 * under a cent. Prints tokens and cost only, never the key.
 *
 * Usage (live flag set for this command only):
 *   LLM_LIVE=true pnpm llm:smoke fast --confirm
 *   LLM_LIVE=true pnpm llm:smoke deep --confirm
 *
 * Stop `pnpm dev` first: both use the local PGlite database (spend ledger), which allows one
 * process at a time.
 */
import { z } from "zod";

try {
  process.loadEnvFile(".env.local");
} catch {
  // env may already be set
}

async function main() {
  const [{ getDb }, { getEnv }, { getLlmClient, hashLlmInput }, { llmSpendThisMonth, microsToUsd }] = await Promise.all([
    import("../lib/db"),
    import("../lib/env"),
    import("../lib/llm/client"),
    import("../lib/llm/budget"),
  ]);

  if (!process.argv.includes("--confirm")) throw new Error("Refusing to spend credits without --confirm");
  const tier = process.argv[2];
  if (tier !== "fast" && tier !== "deep") throw new Error("Usage: llm:smoke fast|deep --confirm");

  const db = await getDb();
  const prompt = "What is 2 + 2?";
  const result = await getLlmClient(db).generate({
    purpose: "smoke",
    tier,
    system: "Answer with the requested JSON only.",
    prompt,
    schema: z.object({ answer: z.number() }),
    maxTokens: 512,
    promptVersion: "smoke-1",
    inputHash: hashLlmInput(prompt),
  });

  const spent = await llmSpendThisMonth(db, new Date());
  console.log(`answer: ${result.data.answer}`);
  console.log(`model: ${result.model}, tokens: ${result.inputTokens} in / ${result.outputTokens} out`);
  console.log(`cost: $${microsToUsd(result.costMicros).toFixed(6)}`);
  console.log(`spent this month: $${microsToUsd(spent).toFixed(6)} of $${getEnv().LLM_MONTHLY_BUDGET_USD}`);
  await db.close();
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
  process.exit(1);
});
