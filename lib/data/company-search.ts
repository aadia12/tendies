import "server-only";
import { after } from "next/server";
import type { Db, Queryable } from "../db/client";
import { directoryIsStale, normalizeName, refreshTickerDirectory } from "../ingest/ticker-directory";
import { logger } from "../log";
import type { EdgarClient } from "../providers/edgar/client";

const log = logger("search");

export const MAX_SEARCH_CHARS = 60;
const MAX_RESULTS = 8;
/** Shorter queries would match a whole word or sit inside too many names to be useful. */
const MIN_CHARS_FOR_WORD_MATCH = 3;

/** Names people search for that aren't in the SEC's company name. */
const BRAND_ALIASES: Record<string, string> = {
  google: "GOOGL",
  youtube: "GOOGL",
  facebook: "META",
  instagram: "META",
  whatsapp: "META",
  chase: "JPM",
  snapchat: "SNAP",
  spacex: "SPCX",
};

export interface SearchResult {
  ticker: string;
  name: string;
}

/**
 * Best match first. The top tier is an exact ticker or a name's whole first word, whichever company
 * is larger, so "ford" finds Ford Motor (F) ahead of a small company whose ticker happens to be FORD.
 * Next come ticker and name prefixes, then a later word in the name, then a match ignoring spaces
 * ("jp morgan" finds JPMORGAN). Ties go to the larger company, using the SEC list's order.
 */
export async function searchDirectory(q: Queryable, raw: string, limit = MAX_RESULTS): Promise<SearchResult[]> {
  const query = raw.slice(0, MAX_SEARCH_CHARS);
  const words = normalizeName(query);
  if (!words) return [];
  const asTicker = query.trim().toUpperCase().replace(/\./g, "-").replace(/[^A-Z0-9-]/g, "");
  const compact = words.replace(/ /g, "");

  const rows = await q.query<SearchResult & Record<string, unknown>>(
    `select ticker, name from (
       select ticker, name, position, case
         when ticker = $1 or (length($2) >= $4 and (search_name = $2 or search_name like $2 || ' %')) then 0
         when ($1 <> '' and ticker like $1 || '%') or search_name like $2 || '%' then 1
         when search_name like '% ' || $2 || '%' then 2
         when length($3) >= $4 and replace(search_name, ' ', '') like '%' || $3 || '%' then 3
       end as tier
       from ticker_directory
     ) ranked
     where tier is not null
     order by tier, position
     limit $5`,
    [asTicker, words, compact, MIN_CHARS_FOR_WORD_MATCH, limit],
  );

  const aliased = compact.length >= MIN_CHARS_FOR_WORD_MATCH ? Object.keys(BRAND_ALIASES).filter((b) => b.startsWith(compact)).map((b) => BRAND_ALIASES[b]!) : [];
  if (aliased.length === 0) return rows.map(toResult);
  const brands = await q.query<SearchResult & Record<string, unknown>>("select ticker, name from ticker_directory where ticker = any($1::text[]) order by position", [aliased]);
  const seen = new Set(brands.map((b) => b.ticker));
  return [...brands, ...rows.filter((r) => !seen.has(r.ticker))].slice(0, limit).map(toResult);
}

const toResult = (r: SearchResult): SearchResult => ({ ticker: r.ticker, name: r.name });

export interface CompanySearchDeps {
  db: Db;
  edgar: EdgarClient;
  now?: () => Date;
  /** Runs work after the response is sent. Defaults to Next's `after()`. */
  schedule?: (task: () => Promise<unknown>) => void;
}

/**
 * Keeps the list current (stale-while-revalidate): an old list is served now and refreshed in the
 * background. Only a never-filled list makes the reader wait.
 */
async function ensureDirectory(deps: CompanySearchDeps): Promise<void> {
  const now = deps.now ?? (() => new Date());
  if (!(await directoryIsStale(deps.db, now()))) return;
  const [row] = await deps.db.query<{ filled: boolean }>("select exists (select 1 from ticker_directory) as filled");
  if (!row?.filled) {
    await refreshTickerDirectory(deps);
    return;
  }
  (deps.schedule ?? after)(async () => {
    try {
      await refreshTickerDirectory(deps);
    } catch (e) {
      log.warn("directory refresh failed", { error: e instanceof Error ? e.message : String(e) });
    }
  });
}

export async function searchCompanies(raw: string, deps: CompanySearchDeps): Promise<SearchResult[]> {
  await ensureDirectory(deps);
  return searchDirectory(deps.db, raw);
}

/** Which ticker pressing Enter on this text should open: its top match, or null if there's none. */
export async function resolveSearch(raw: string, deps: CompanySearchDeps): Promise<string | null> {
  await ensureDirectory(deps);
  return (await searchDirectory(deps.db, raw, 1))[0]?.ticker ?? null;
}
