import "server-only";

/**
 * `fast`: extraction and event/earnings summaries. `deep`: business-model, long/short, and comps
 * narratives. Call sites pick a tier, never a model.
 */
export type LlmTier = "fast" | "deep";

export const LLM_TIERS = {
  fast: { model: "claude-haiku-5-5", effort: "low", fallbacks: false },
  deep: { model: "claude-sonnet-5-5", effort: "medium", fallbacks: true },
} as const satisfies Record<LlmTier, { model: string; effort: "low" | "medium"; fallbacks: boolean }>;

/** Enables Sonnet's server-side fallback when its classifiers decline. Haiku has no fallback. */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** Requests are not free to retry, so the SDK gets one retry rather than its default two. */
export const LLM_MAX_RETRIES = 1;
export const LLM_TIMEOUT_MS = 120_000;
/** A web research turn can take minutes. It's never retried automatically: searches already ran are billed. */
export const LLM_RESEARCH_TIMEOUT_MS = 270_000;
/** The API may pause a long search turn; this many continuations before giving up. */
export const LLM_RESEARCH_MAX_TURNS = 3;

interface Price {
  /** Micro-dollars per token, which equals dollars per million tokens. */
  input: number;
  output: number;
  /** Rates once the prompt passes `threshold` input tokens. */
  long?: { threshold: number; input: number; output: number };
}

/** First-party API rates. Update alongside LLM_TIERS. */
const PRICES: Record<string, Price> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, long: { threshold: 100_000, input: 0.5, output: 2.5 } },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-opus-5-5": { input: 4, output: 20 },
};
/** A model missing from the table (e.g. a server-side fallback) is priced high, never at zero. */
const UNKNOWN_MODEL_PRICE: Price = { input: 5, output: 25 };

const CACHE_WRITE_MULTIPLIER = 1.25;
const CACHE_READ_MULTIPLIER = 0.1;
/** $10 per 1,000 searches, on top of tokens. */
export const WEB_SEARCH_MICROS = 10_000;
/** Roughly what one search adds to a prompt, from measured runs. Used only to reserve budget. */
export const WEB_SEARCH_RESULT_TOKENS = 15_000;

export function costMicros(model: string, inputTokens: number, outputTokens: number, cache?: { write: number; read: number }): number {
  const price = PRICES[model] ?? UNKNOWN_MODEL_PRICE;
  const rates = price.long && inputTokens > price.long.threshold ? price.long : price;
  const cached = cache ? cache.write * rates.input * CACHE_WRITE_MULTIPLIER + cache.read * rates.input * CACHE_READ_MULTIPLIER : 0;
  return Math.ceil(inputTokens * rates.input + outputTokens * rates.output + cached);
}

/** Deliberately pessimistic: English prose averages closer to 4 characters per token. */
const CHARS_PER_TOKEN = 3;

export const estimateInputTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);
