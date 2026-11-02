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

export function costMicros(model: string, inputTokens: number, outputTokens: number): number {
  const price = PRICES[model] ?? UNKNOWN_MODEL_PRICE;
  const rates = price.long && inputTokens > price.long.threshold ? price.long : price;
  return Math.ceil(inputTokens * rates.input + outputTokens * rates.output);
}

/** Deliberately pessimistic: English prose averages closer to 4 characters per token. */
const CHARS_PER_TOKEN = 3;

export const estimateInputTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);
