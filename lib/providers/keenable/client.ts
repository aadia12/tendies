import "server-only";
import { z } from "zod";
import { logger } from "../../log";

const log = logger("keenable");

export const KEENABLE_SEARCH_URL = "https://api.keenable.ai/v1/search";
const TIMEOUT_MS = 30_000;

export interface KeenableSearch {
  query: string;
  maxResults: number;
  /** Characters of page text per result (Keenable allows 180-10000). */
  snippetMaxLength: number;
  excludeDomains?: readonly string[];
  /** YYYY-MM-DD, inclusive. */
  publishedAfter?: string;
  publishedBefore?: string;
}

export interface KeenableResult {
  title: string;
  url: string;
  snippet: string;
  /** YYYY-MM-DD, or null when Keenable doesn't know the publish date. */
  publishedOn: string | null;
}

export interface KeenableClient {
  search(req: KeenableSearch): Promise<KeenableResult[]>;
}

export class KeenableError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "KeenableError";
  }
}

const SearchResponseSchema = z.object({
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      snippet: z.string().optional(),
      published_at: z.string().optional(),
    }),
  ),
  usage: z.object({ credits: z.number(), paid: z.boolean() }).optional(),
});

const ErrorSchema = z.object({ code: z.string().optional(), message: z.string().optional(), retryable: z.boolean().optional() });

const dateOnly = (iso: string | undefined) => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : null);

type FetchFn = typeof fetch;

/** Live client. The key goes only in the X-API-Key header and is never logged. */
export function createKeenableClient(opts: { apiKey: string; fetch?: FetchFn }): KeenableClient {
  if (!opts.apiKey) throw new KeenableError("KEENABLE_API_KEY is not set", null, false);
  const fetchFn = opts.fetch ?? fetch;
  return {
    async search(req) {
      const body = {
        query: req.query,
        max_results: req.maxResults,
        snippet_max_length: req.snippetMaxLength,
        ...(req.excludeDomains?.length ? { exclude_domains: [...req.excludeDomains] } : {}),
        ...(req.publishedAfter ? { published_after: req.publishedAfter } : {}),
        ...(req.publishedBefore ? { published_before: req.publishedBefore } : {}),
      };
      const started = Date.now();
      const res = await fetchFn(KEENABLE_SEARCH_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": opts.apiKey, "X-Keenable-Title": "Tendies" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const json: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const err = ErrorSchema.safeParse(json);
        const detail = err.success ? `${err.data.code ?? ""} ${err.data.message ?? ""}`.trim() : "";
        log.warn("search failed", { status: res.status, detail });
        throw new KeenableError(`Keenable search failed (${res.status}${detail ? `: ${detail}` : ""})`, res.status, err.success ? (err.data.retryable ?? false) : res.status >= 500);
      }
      const parsed = SearchResponseSchema.safeParse(json);
      if (!parsed.success) throw new KeenableError("Keenable returned an unexpected response", res.status, false);
      log.info("search", { results: parsed.data.results.length, ms: Date.now() - started, credits: parsed.data.usage?.credits, paid: parsed.data.usage?.paid });
      return parsed.data.results.map((r) => ({ title: r.title, url: r.url, snippet: r.snippet ?? "", publishedOn: dateOnly(r.published_at) }));
    },
  };
}
