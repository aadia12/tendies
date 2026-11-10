import "server-only";
import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { Db } from "../db/client";
import { getEnv } from "../env";
import { logger } from "../log";
import { llmSpendThisMonth, microsToUsd, reserveLlmCall, settleLlmCall, usdToMicros } from "./budget";
import {
  costMicros,
  estimateInputTokens,
  FALLBACK_BETA,
  LLM_MAX_RETRIES,
  LLM_RESEARCH_MAX_TURNS,
  LLM_RESEARCH_TIMEOUT_MS,
  LLM_TIERS,
  LLM_TIMEOUT_MS,
  WEB_SEARCH_MICROS,
  WEB_SEARCH_RESULT_TOKENS,
  type LlmTier,
} from "./config";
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
  /** Web searches run, for research calls. */
  searches?: number;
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

/**
 * A question answered with web search. Plain text rather than a schema, because the API can't
 * combine structured output with the citations search results come with.
 */
export interface ResearchRequest {
  purpose: string;
  ticker?: string | null;
  tier: LlmTier;
  system: string;
  prompt: string;
  /** Hard ceiling on output (thinking included). */
  maxTokens: number;
  maxSearches: number;
  blockedDomains: readonly string[];
  promptVersion: string;
  inputHash: string;
}

export interface ResearchAnswer {
  text: string;
  /** Character ranges of `text` and the source each one cites. */
  citations: { start: number; end: number; url: string; title: string }[];
  /** How old each result page was, as the search reported it. */
  pageAges: Map<string, string | null>;
}

export interface ResearchAttempt extends LlmAttempt {
  cacheWriteTokens: number;
  cacheReadTokens: number;
}

export interface ResearchReply extends ResearchAnswer {
  stopReason: string | null;
  refusalCategory: string | null;
  model: string;
  attempts: ResearchAttempt[];
  searches: number;
  /** What Anthropic bills per search. Claude's own web search when omitted; a search we run ourselves is 0. */
  searchMicros?: number;
}

export type ResearchTransport = (req: ResearchRequest) => Promise<ResearchReply>;

export interface LlmClient {
  generate<T>(req: LlmRequest<T>): Promise<LlmResult<T>>;
  research(req: ResearchRequest): Promise<LlmResult<ResearchAnswer>>;
  /** Whether this month's budget has room, so a page can say "unavailable" rather than wait on a refused call. */
  hasBudgetFor(usd: number): Promise<boolean>;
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

type ResearchBlock = {
  type: string;
  text?: string;
  /** Web search results cite `url`; search_result blocks we supply cite `source`, which we set to the URL. */
  citations?: { type?: string; url?: string; source?: string; title?: string | null }[] | null;
  content?: unknown;
};

/** Joins an answer's text blocks, keeping each block's citations against its place in the text. */
export function joinResearchBlocks(blocks: ResearchBlock[]): ResearchAnswer {
  const answer: ResearchAnswer = { text: "", citations: [], pageAges: new Map() };
  for (const block of blocks) {
    if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const r of block.content as { url?: string; page_age?: string | null }[]) if (r.url) answer.pageAges.set(r.url, r.page_age ?? null);
    }
    if (block.type !== "text" || !block.text) continue;
    const start = answer.text.length;
    answer.text += block.text;
    for (const c of block.citations ?? []) {
      const url = c.url ?? c.source;
      if (url) answer.citations.push({ start, end: answer.text.length, url, title: c.title ?? url });
    }
  }
  return answer;
}

/** A web search the app runs itself, for a model that asks for one through a tool. */
export interface ResearchSearchQuery {
  query: string;
  /** YYYY-MM-DD, inclusive. */
  publishedAfter?: string;
  publishedBefore?: string;
  blockedDomains: readonly string[];
}

export interface ResearchSearchResult {
  title: string;
  url: string;
  text: string;
  /** YYYY-MM-DD, or null when the search doesn't know. */
  publishedOn: string | null;
}

export type ResearchSearchFn = (q: ResearchSearchQuery) => Promise<ResearchSearchResult[]>;

const SEARCH_TOOL_INPUT = z.object({
  query: z.string().min(1),
  published_after: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  published_before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const SEARCH_TOOL: Anthropic.Beta.Messages.BetaTool = {
  name: "web_search",
  description:
    "Searches the web and returns matching pages with their text and publish date. Cite the pages you use. " +
    "To find coverage from a specific window, such as the days around a price move, set published_after and published_before.",
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "What to search for, in plain words." },
      published_after: { type: "string", description: "Only pages published on or after this date (YYYY-MM-DD)." },
      published_before: { type: "string", description: "Only pages published on or before this date (YYYY-MM-DD)." },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

/** The one network call in the tool-search loop, so tests can stand in for it. */
export type CreateMessage = (params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming) => Promise<Anthropic.Beta.Messages.BetaMessage>;

const SEARCH_LIMIT_REACHED ="Search limit reached. Write your answer now from the results you already have.";

/**
 * Research with a search the app runs (e.g. Keenable) instead of Claude's built-in web search.
 * Results go back as search_result blocks, so the model cites them the same way, and their
 * publish dates fill pageAges. Anthropic bills only the tokens.
 */
export function toolSearchResearchTransport(apiKey: string, search: ResearchSearchFn, create?: CreateMessage): ResearchTransport {
  const send: CreateMessage = create ?? ((params) => new Anthropic({ apiKey, maxRetries: 0, timeout: LLM_RESEARCH_TIMEOUT_MS }).beta.messages.create(params));
  return async (req) => {
    const tier = LLM_TIERS[req.tier];
    const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [{ role: "user", content: req.prompt }];
    const blocks: ResearchBlock[] = [];
    const attempts: ResearchAttempt[] = [];
    const pageAges = new Map<string, string | null>();
    let searches = 0;
    let res: Anthropic.Beta.Messages.BetaMessage | undefined;

    const runSearch = async (block: Anthropic.Beta.Messages.BetaToolUseBlock): Promise<Anthropic.Beta.Messages.BetaToolResultBlockParam> => {
      const input = SEARCH_TOOL_INPUT.safeParse(block.input);
      if (!input.success) return { type: "tool_result", tool_use_id: block.id, is_error: true, content: "Invalid input: query is required; dates are YYYY-MM-DD." };
      if (searches >= req.maxSearches) return { type: "tool_result", tool_use_id: block.id, is_error: true, content: SEARCH_LIMIT_REACHED };
      searches++;
      try {
        const results = await search({
          query: input.data.query,
          publishedAfter: input.data.published_after,
          publishedBefore: input.data.published_before,
          blockedDomains: req.blockedDomains,
        });
        for (const r of results) pageAges.set(r.url, r.publishedOn);
        if (results.length === 0) return { type: "tool_result", tool_use_id: block.id, content: "No results." };
        return {
          type: "tool_result",
          tool_use_id: block.id,
          content: results.map((r) => ({
            type: "search_result" as const,
            source: r.url,
            title: r.title,
            content: [
              { type: "text" as const, text: `Published: ${r.publishedOn ?? "unknown"}` },
              { type: "text" as const, text: r.text },
            ],
            citations: { enabled: true },
          })),
        };
      } catch (e) {
        log.warn("search failed", { purpose: req.purpose, ticker: req.ticker, error: e instanceof Error ? e.message : String(e) });
        return { type: "tool_result", tool_use_id: block.id, is_error: true, content: "The search failed. Try a different query, or answer from what you have." };
      }
    };

    // Each search is a turn; two more cover the first request and an answer after the last search.
    for (let turn = 0; turn < req.maxSearches + 2; turn++) {
      res = await send({
        model: tier.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages,
        output_config: { effort: tier.effort },
        cache_control: { type: "ephemeral" },
        tools: [SEARCH_TOOL],
      });
      blocks.push(...(res.content as ResearchBlock[]));
      attempts.push({
        model: res.model,
        inputTokens: res.usage.input_tokens,
        outputTokens: res.usage.output_tokens,
        cacheWriteTokens: res.usage.cache_creation_input_tokens ?? 0,
        cacheReadTokens: res.usage.cache_read_input_tokens ?? 0,
      });
      if (res.stop_reason !== "tool_use") break;
      messages.push({ role: "assistant", content: res.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });
      const results: Anthropic.Beta.Messages.BetaToolResultBlockParam[] = [];
      for (const b of res.content) if (b.type === "tool_use") results.push(await runSearch(b));
      messages.push({ role: "user", content: results });
    }
    return {
      ...joinResearchBlocks(blocks),
      pageAges,
      stopReason: res?.stop_reason ?? null,
      refusalCategory: res?.stop_details?.category ?? null,
      model: res?.model ?? tier.model,
      attempts,
      searches,
      searchMicros: 0,
    };
  };
}

export function anthropicResearchTransport(apiKey: string): ResearchTransport {
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: LLM_RESEARCH_TIMEOUT_MS });
  return async (req) => {
    const tier = LLM_TIERS[req.tier];
    const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [{ role: "user", content: req.prompt }];
    const blocks: ResearchBlock[] = [];
    const attempts: ResearchAttempt[] = [];
    let searches = 0;
    let res: Anthropic.Beta.Messages.BetaMessage | undefined;
    for (let turn = 0; turn < LLM_RESEARCH_MAX_TURNS; turn++) {
      res = await client.beta.messages.create({
        model: tier.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages,
        output_config: { effort: tier.effort },
        // Each search step resends everything before it, so caching pays for itself.
        cache_control: { type: "ephemeral" },
        tools: [
          // "direct": from inside generated code, a batch of searches can use up the whole limit at once.
          { type: "web_search_20260318", name: "web_search", allowed_callers: ["direct"], max_uses: req.maxSearches, blocked_domains: [...req.blockedDomains] },
        ],
      });
      blocks.push(...(res.content as ResearchBlock[]));
      searches += res.usage.server_tool_use?.web_search_requests ?? 0;
      attempts.push({
        model: res.model,
        inputTokens: res.usage.input_tokens,
        outputTokens: res.usage.output_tokens,
        cacheWriteTokens: res.usage.cache_creation_input_tokens ?? 0,
        cacheReadTokens: res.usage.cache_read_input_tokens ?? 0,
      });
      if (res.stop_reason !== "pause_turn") break;
      messages.push({ role: "assistant", content: res.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });
    }
    return {
      ...joinResearchBlocks(blocks),
      stopReason: res?.stop_reason ?? null,
      refusalCategory: res?.stop_details?.category ?? null,
      model: res?.model ?? tier.model,
      attempts,
      searches,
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
  /** Null means web research is off, as with `transport`. */
  researchTransport?: ResearchTransport | null;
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

    async hasBudgetFor(usd: number): Promise<boolean> {
      return (await llmSpendThisMonth(deps.db, now())) + usdToMicros(usd) <= deps.budgetMicros;
    },

    async research(req: ResearchRequest): Promise<LlmResult<ResearchAnswer>> {
      if (!deps.researchTransport) throw new LlmError("disabled", "LLM_LIVE is not true (or ANTHROPIC_API_KEY is unset); refusing to call the API");
      const model = LLM_TIERS[req.tier].model;
      // Worst case: everything sent again at each search step, with no cache hits counted.
      const promptTokens = estimateInputTokens(req.system + req.prompt) * (req.maxSearches + 1);
      const estimateMicros = costMicros(model, promptTokens + WEB_SEARCH_RESULT_TOKENS * req.maxSearches, req.maxTokens) + req.maxSearches * WEB_SEARCH_MICROS;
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

      let reply: ResearchReply;
      try {
        reply = await deps.researchTransport(req);
      } catch (e) {
        await settleLlmCall(deps.db, id, { status: "error", costMicros: wasRejected(e) ? 0 : null });
        throw e;
      }

      const tokens = reply.attempts.reduce((sum, a) => sum + costMicros(a.model, a.inputTokens, a.outputTokens, { write: a.cacheWriteTokens, read: a.cacheReadTokens }), 0);
      const cost = tokens + reply.searches * (reply.searchMicros ?? WEB_SEARCH_MICROS);
      const inputTokens = reply.attempts.reduce((sum, a) => sum + a.inputTokens + a.cacheWriteTokens + a.cacheReadTokens, 0);
      const outputTokens = reply.attempts.reduce((sum, a) => sum + a.outputTokens, 0);
      const usage = { costMicros: cost, model: reply.model, inputTokens, outputTokens };
      const stop = reply.stopReason;
      // "tool_use": the model still wanted to search when the turn limit ran out.
      if (stop === "refusal" || stop === "max_tokens" || stop === "pause_turn" || stop === "tool_use") {
        await settleLlmCall(deps.db, id, { status: stop === "refusal" ? "refused" : "error", ...usage });
        log.warn("research failed", { purpose: req.purpose, ticker: req.ticker, stop, cost_usd: microsToUsd(cost) });
        if (stop === "refusal") throw new LlmError("refused", `Model declined (${reply.refusalCategory ?? "no category"}) for ${req.purpose}`);
        throw new LlmError("truncated", `Research stopped early (${stop}) for ${req.purpose}`);
      }
      await settleLlmCall(deps.db, id, { status: "ok", ...usage });
      log.info("research", { purpose: req.purpose, ticker: req.ticker, model: reply.model, inputTokens, outputTokens, searches: reply.searches, cost_usd: microsToUsd(cost) });
      return {
        data: { text: reply.text, citations: reply.citations, pageAges: reply.pageAges },
        model: reply.model,
        promptVersion: req.promptVersion,
        inputHash: req.inputHash,
        inputTokens,
        outputTokens,
        costMicros: cost,
        searches: reply.searches,
      };
    },
  };
}

export function isLlmLive(): boolean {
  const env = getEnv();
  return env.LLM_LIVE && !!env.ANTHROPIC_API_KEY;
}

/**
 * The app's client: live only when LLM_LIVE=true and a key is set. Research uses `search` when given
 * (the app passes Keenable), else Claude's built-in web search.
 */
export function getLlmClient(db: Db, opts: { search?: ResearchSearchFn | null } = {}): LlmClient {
  const env = getEnv();
  const live = isLlmLive();
  const key = env.ANTHROPIC_API_KEY!;
  return createLlmClient({
    db,
    transport: live ? anthropicTransport(key) : null,
    researchTransport: live ? (opts.search ? toolSearchResearchTransport(key, opts.search) : anthropicResearchTransport(key)) : null,
    budgetMicros: usdToMicros(env.LLM_MONTHLY_BUDGET_USD),
  });
}
