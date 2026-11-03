import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getEnv } from "@/lib/env";
import { llmSpendThisMonth, microsToUsd } from "@/lib/llm/budget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/debug/spend: this month's Claude spend and latest calls, from the llm_calls ledger. Same guard as /api/debug/[ticker]. */
export async function GET() {
  const env = getEnv();
  if (process.env.NODE_ENV === "production" && !env.DEBUG_ROUTES) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const db = await getDb();
  const now = new Date();
  const calls = await db.query<{ called_at: string; purpose: string; ticker: string | null; model: string; status: string; input_tokens: number; output_tokens: number; cost_micros: number }>(
    "select called_at, purpose, ticker, model, status, input_tokens, output_tokens, cost_micros from llm_calls order by id desc limit 25",
  );
  return NextResponse.json({
    month_usd: microsToUsd(await llmSpendThisMonth(db, now)),
    budget_usd: env.LLM_MONTHLY_BUDGET_USD,
    latest: calls.map((c) => ({ ...c, cost_usd: microsToUsd(c.cost_micros) })),
  });
}
