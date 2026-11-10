import "server-only";
import type { ResearchSearchFn } from "../llm/client";
import type { KeenableClient } from "../providers/keenable/client";

/** Results per search. Claude's built-in search returns about 10 pages of full text. */
export const KEENABLE_MAX_RESULTS = 8;
/**
 * Page text per result. This is what keeps a Keenable run cheaper in tokens: about 4k tokens a
 * search, against roughly 15k for Claude's built-in search.
 */
export const KEENABLE_SNIPPET_CHARS = 2_000;

/** Keenable as the search behind a research call. The blocked domains become exclude_domains. */
export function keenableResearchSearch(client: KeenableClient): ResearchSearchFn {
  return async (q) => {
    const results = await client.search({
      query: q.query,
      maxResults: KEENABLE_MAX_RESULTS,
      snippetMaxLength: KEENABLE_SNIPPET_CHARS,
      excludeDomains: q.blockedDomains,
      publishedAfter: q.publishedAfter,
      publishedBefore: q.publishedBefore,
    });
    return results.map((r) => ({ title: r.title, url: r.url, text: r.snippet, publishedOn: r.publishedOn }));
  };
}
