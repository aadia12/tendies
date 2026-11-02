import "server-only";
import type { Queryable } from "../db/client";
import { LlmError } from "./errors";

const monthKey = (now: Date) => now.toISOString().slice(0, 7);

export const usdToMicros = (usd: number) => Math.round(usd * 1_000_000);
export const microsToUsd = (micros: number) => micros / 1_000_000;

export interface ReserveInput {
  purpose: string;
  ticker: string | null;
  model: string;
  promptVersion: string;
  inputHash: string;
  estimateMicros: number;
  budgetMicros: number;
  now: Date;
}

/**
 * Records a call's worst-case cost before it is made. The sum and insert run under a
 * transaction-scoped advisory lock, so concurrent jobs can't both spend the last of the budget.
 */
export async function reserveLlmCall(db: { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> }, input: ReserveInput): Promise<number> {
  const key = monthKey(input.now);
  return db.tx(async (q) => {
    await q.query("select pg_advisory_xact_lock(hashtext('llm_calls'))");
    const spent = await llmSpendThisMonth(q, input.now);
    if (spent + input.estimateMicros > input.budgetMicros) {
      throw new LlmError(
        "budget",
        `LLM budget would be exceeded: $${microsToUsd(spent).toFixed(4)} spent + $${microsToUsd(input.estimateMicros).toFixed(4)} estimated > $${microsToUsd(input.budgetMicros).toFixed(2)} for ${key}`,
      );
    }
    const [row] = await q.query<{ id: number }>(
      `insert into llm_calls (month_key, called_at, purpose, ticker, model, prompt_version, input_hash, cost_micros)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [key, input.now.toISOString(), input.purpose, input.ticker, input.model, input.promptVersion, input.inputHash, input.estimateMicros],
    );
    return row!.id;
  });
}

export interface Settlement {
  status: "ok" | "refused" | "error";
  /** Null keeps the reserved estimate: the request may have been billed, but we can't see for how much. */
  costMicros: number | null;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
}

export async function settleLlmCall(db: Queryable, id: number, s: Settlement): Promise<void> {
  await db.query(
    `update llm_calls set status = $2, cost_micros = coalesce($3, cost_micros), model = coalesce($4, model),
       input_tokens = $5, output_tokens = $6 where id = $1`,
    [id, s.status, s.costMicros, s.model ?? null, s.inputTokens ?? 0, s.outputTokens ?? 0],
  );
}

export async function llmSpendThisMonth(db: Queryable, now: Date): Promise<number> {
  const [row] = await db.query<{ micros: number }>(
    "select coalesce(sum(cost_micros), 0)::bigint as micros from llm_calls where month_key = $1",
    [monthKey(now)],
  );
  return row?.micros ?? 0;
}
