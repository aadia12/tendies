import "server-only";
import { getEnv } from "../env";
import type { ResearchSearchFn, ResearchSearchResult } from "../llm/client";
import { createKeenableClient, type KeenableClient } from "../providers/keenable/client";

/** Results per search. Claude's built-in search returns about 10 pages of full text. */
export const KEENABLE_MAX_RESULTS = 8;
/** Asked for so that, after capping each site, a search still has a full set. */
const KEENABLE_FETCH_RESULTS = 14;
/** One outlet can't fill a search: at most this many results from the same site. */
export const MAX_RESULTS_PER_SITE = 2;
/**
 * Page text per result. This is what keeps a Keenable run cheaper in tokens: about 4k tokens a
 * search, against roughly 15k for Claude's built-in search.
 */
export const KEENABLE_SNIPPET_CHARS = 2_000;

const site = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** Keeps the best-ranked results, at most MAX_RESULTS_PER_SITE from any one site, so the model sees a mix. */
export function mixSites<T extends { url: string }>(results: T[], max = KEENABLE_MAX_RESULTS): T[] {
  const perSite = new Map<string, number>();
  const out: T[] = [];
  for (const r of results) {
    const n = perSite.get(site(r.url)) ?? 0;
    if (n >= MAX_RESULTS_PER_SITE) continue;
    perSite.set(site(r.url), n + 1);
    out.push(r);
    if (out.length === max) break;
  }
  return out;
}

/** Keenable as the search behind a research call. The blocked domains become exclude_domains. */
export function keenableResearchSearch(client: KeenableClient): ResearchSearchFn {
  return async (q) => {
    const results = await client.search({
      query: q.query,
      maxResults: KEENABLE_FETCH_RESULTS,
      snippetMaxLength: KEENABLE_SNIPPET_CHARS,
      excludeDomains: q.blockedDomains,
      publishedAfter: q.publishedAfter,
      publishedBefore: q.publishedBefore,
    });
    return mixSites(results).map((r): ResearchSearchResult => ({ title: r.title, url: r.url, text: r.snippet, publishedOn: r.publishedOn }));
  };
}

/** The app's search for Bull & Bear and big moves: Keenable when its key is set, else Claude's built-in web search (null). */
export function defaultResearchSearch(): ResearchSearchFn | null {
  const key = getEnv().KEENABLE_API_KEY;
  return key ? keenableResearchSearch(createKeenableClient({ apiKey: key })) : null;
}
