import "server-only";
import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import type { Db } from "../db/client";
import { getEnv } from "../env";
import { logger } from "../log";
import { llmSpendThisMonth, microsToUsd, reserveLlmCall, settleLlmCall, usdToMicros } from "./budget";
import { costMicros, estimateInputTokens, FALLBACK_BETA, LLM_MAX_RETRIES, LLM_TIERS, LLM_TIMEOUT_MS, type LlmTier } from "./config";
import { LlmError } from "./errors";

const log = logger("llm");

/** Stable hash of the source data behind a summary. Unchanged hash = skip regeneration. */
export function hashLlmInput(source: unknown): string {
  return createHash("sha256").update(JSON.stringify(source)).digest("hex");
}

export interface LlmRequest<T> {
  /** Short label for the spend ledger, e.g. "long_short". */
  purpose: string;
  ticker?: string | null;
  tier: LlmTier;
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  /** Hard ceiling on output (thinking included), and what the budget check reserves. */
  maxTokens: number;
  promptVersion: string;
  inputHash: string;
}

export interface LlmResult<T> {
  data: T;
  /** The model that served the response, which a fallback can make differ from the tier's. */
  model: string;
  promptVersion: string;
  inputHash: string;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
}

export interface LlmAttempt {
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export interface LlmReply {
  text: string;
  stopReason: string | null;
  refusalCategory: string | null;
  model: string;
  /** Every billed attempt, including one a fallback replaced. */
  attempts: LlmAttempt[];
}

/** The one seam that reaches the network, so tests can never spend credits. */
export type LlmTransport = (req: LlmRequest<unknown>) => Promise<LlmReply>;

export interface LlmClient {
  generate<T>(req: LlmRequest<T>): Promise<LlmResult<T>>;
}

/** Cached prompt tokens aren't used yet, but count them at the full rate so they can't go unbilled here. */
const billedInput = (u: { input_tokens: number; cache_creation_input_tokens: number | null; cache_read_input_tokens: number | null }) =>
  u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);

export function anthropicTransport(apiKey: string): LlmTransport {
  const client = new Anthropic({ apiKey, maxRetries: LLM_MAX_RETRIES, timeout: LLM_TIMEOUT_MS });
  return async (req) => {
    const tier = LLM_TIERS[req.tier];
    // create(), not parse(): parse() throws on truncated JSON, which would lose the usage we were billed for.
    const res = await client.beta.messages.create({
      model: tier.model,
      max_tokens: req.maxTokens,
      system: req.system,
      messages: [{ role: "user", content: req.prompt }],
      output_config: { effort: tier.effort, format: betaZodOutputFormat(req.schema) },
      ...(tier.fallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
    });
    const iterations = res.usage.iterations ?? [];
    const attempts: LlmAttempt[] =
      iterations.length > 0
        ? iterations.map((i) => ({ model: ("model" in i ? i.model : null) ?? tier.model, inputTokens: billedInput(i), outputTokens: i.output_tokens }))
        : [{ model: res.model, inputTokens: billedInput(res.usage), outputTokens: res.usage.output_tokens }];
    return {
      text: res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""),
      stopReason: res.stop_reason,
      refusalCategory: res.stop_details?.category ?? null,
      model: res.model,
      attempts,
    };
  };
}

function parseReply<T>(req: LlmRequest<T>, reply: LlmReply): T {
  if (reply.stopReason === "refusal") throw new LlmError("refused", `Model declined (${reply.refusalCategory ?? "no category"}) for ${req.purpose}`);
  if (reply.stopReason === "max_tokens") throw new LlmError("truncated", `Output hit max_tokens=${req.maxTokens} for ${req.purpose}`);
  let json: unknown;
  try {
    json = JSON.parse(reply.text);
  } catch {
    throw new LlmError("invalid_output", `Output wasn't JSON for ${req.purpose}`);
  }
  const parsed = req.schema.safeParse(json);
  if (!parsed.success) throw new LlmError("invalid_output", `Output didn't match the schema for ${req.purpose}`);
  return parsed.data;
}

/** An HTTP error response means the request was rejected, not billed. A lost connection may have been billed. */
const wasRejected = (e: unknown) => e instanceof Anthropic.APIError && typeof e.status === "number";

export interface LlmClientDeps {
  db: Db;
  /** Null means live calls are off: generate() refuses before writing or sending anything. */
  transport: LlmTransport | null;
  budgetMicros: number;
  now?: () => Date;
}

export function createLlmClient(deps: LlmClientDeps): LlmClient {
  const now = deps.now ?? (() => new Date());
  return {
    async generate<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
      if (!deps.transport) throw new LlmError("disabled", "LLM_LIVE is not true (or ANTHROPIC_API_KEY is unset); refusing to call the API");
      const model = LLM_TIERS[req.tier].model;
      const estimateMicros = costMicros(model, estimateInputTokens(req.system + req.prompt), req.maxTokens);
      const id = await reserveLlmCall(deps.db, {
        purpose: req.purpose,
        ticker: req.ticker ?? null,
        model,
        promptVersion: req.promptVersion,
        inputHash: req.inputHash,
        estimateMicros,
        budgetMicros: deps.budgetMicros,
        now: now(),
      });

      let reply: LlmReply;
      try {
        reply = await deps.transport(req as LlmRequest<unknown>);
      } catch (e) {
        await settleLlmCall(deps.db, id, { status: "error", costMicros: wasRejected(e) ? 0 : null });
        throw e;
      }

      const cost = reply.attempts.reduce((sum, a) => sum + costMicros(a.model, a.inputTokens, a.outputTokens), 0);
      const inputTokens = reply.attempts.reduce((sum, a) => sum + a.inputTokens, 0);
      const outputTokens = reply.attempts.reduce((sum, a) => sum + a.outputTokens, 0);
      const usage = { costMicros: cost, model: reply.model, inputTokens, outputTokens };
      try {
        const data = parseReply(req, reply);
        await settleLlmCall(deps.db, id, { status: "ok", ...usage });
        const spent = await llmSpendThisMonth(deps.db, now());
        log.info("call", { purpose: req.purpose, ticker: req.ticker, model: reply.model, inputTokens, outputTokens, cost_usd: microsToUsd(cost), month_usd: microsToUsd(spent) });
        return { data, model: reply.model, promptVersion: req.promptVersion, inputHash: req.inputHash, inputTokens, outputTokens, costMicros: cost };
      } catch (e) {
        const status = e instanceof LlmError && e.code === "refused" ? "refused" : "error";
        await settleLlmCall(deps.db, id, { status, ...usage });
        log.warn("call failed", { purpose: req.purpose, ticker: req.ticker, model: reply.model, stop: reply.stopReason, cost_usd: microsToUsd(cost) });
        throw e;
      }
    },
  };
}

export function isLlmLive(): boolean {
  const env = getEnv();
  return env.LLM_LIVE && !!env.ANTHROPIC_API_KEY;
}

/** The app's client: live only when LLM_LIVE=true and a key is set. */
export function getLlmClient(db: Db): LlmClient {
  const env = getEnv();
  return createLlmClient({
    db,
    transport: isLlmLive() ? anthropicTransport(env.ANTHROPIC_API_KEY!) : null,
    budgetMicros: usdToMicros(env.LLM_MONTHLY_BUDGET_USD),
  });
}
