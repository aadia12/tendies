import "server-only";
import type { Db, Queryable } from "../db/client";
import { findBigMoves, type BigMove } from "../financials/moves";
import { hashLlmInput, type LlmClient, type LlmResult, type ResearchAnswer } from "../llm/client";
import { BLOCKED_DOMAINS } from "../llm/prompts/bull-bear";
import {
  parsePriceMoves,
  type PriceMove,
  PRICE_MOVES_MAX_DATES,
  PRICE_MOVES_MAX_SEARCHES,
  PRICE_MOVES_MAX_TOKENS,
  PRICE_MOVES_PROMPT_VERSION,
  PRICE_MOVES_SYSTEM,
  priceMovesPrompt,
} from "../llm/prompts/price-moves";
import { claimIngest, releaseIngest } from "./lock";
import { failedRecently, insertSummary } from "./summaries";

const PURPOSE = "price_moves";

export const priceMovesLockKey = (ticker: string) => `ai-moves:${ticker}`;

/** Big moves not yet looked into, biggest first. Each date is searched once, whatever it found. */
async function unexplainedMoves(q: Queryable, ticker: string): Promise<BigMove[]> {
  const [bars, filings, runs] = await Promise.all([
    q.query<{ date: string; close: number }>("select date, coalesce(adj_close, close) as close from price_bars where ticker = $1 order by date", [ticker]),
    q.query<{ date: string }>("select distinct date from events where ticker = $1 and type in ('earnings', '8k', 'periodic_filing')", [ticker]),
    q.query<{ checked: string[] | null }>("select content_json->'checked' as checked from ai_summaries where ticker = $1 and kind = 'price_moves'", [ticker]),
  ]);
  const checked = new Set(runs.flatMap((r) => r.checked ?? []));
  return findBigMoves(bars, filings.map((f) => f.date)).filter((m) => !checked.has(m.date));
}

export async function priceMovesDue(q: Queryable, ticker: string, now: Date): Promise<boolean> {
  if (await failedRecently(q, { purpose: PURPOSE, ticker }, now)) return false;
  return (await unexplainedMoves(q, ticker)).length > 0;
}

/**
 * The research step alone: one web-search call for the biggest unexplained moves. Writes nothing
 * but the spend ledger, so a trial can compare search back ends side by side.
 */
export async function researchPriceMoves(
  ticker: string,
  companyName: string,
  deps: { db: Queryable; llm: LlmClient; now: () => Date; purpose?: string },
): Promise<{ reply: LlmResult<ResearchAnswer>; asked: BigMove[]; moves: PriceMove[] }> {
  const asked = (await unexplainedMoves(deps.db, ticker)).slice(0, PRICE_MOVES_MAX_DATES);
  const reply = await deps.llm.research({
    purpose: deps.purpose ?? PURPOSE,
    ticker,
    tier: "fast",
    system: PRICE_MOVES_SYSTEM,
    prompt: priceMovesPrompt(companyName, ticker, asked),
    maxTokens: PRICE_MOVES_MAX_TOKENS,
    maxSearches: PRICE_MOVES_MAX_SEARCHES,
    blockedDomains: BLOCKED_DOMAINS,
    promptVersion: PRICE_MOVES_PROMPT_VERSION,
    inputHash: hashLlmInput(asked),
  });
  return { reply, asked, moves: parsePriceMoves(reply.data.text, reply.data.citations, reply.data.pageAges, asked, deps.now()) };
}

/**
 * Looks into a ticker's unexplained big moves with web search, and adds a chart event for each one
 * with a clear, sourced reason. The run is saved even if it found nothing, so those dates aren't
 * paid for again.
 */
export async function generatePriceMoves(ticker: string, companyName: string, deps: { db: Db; llm: LlmClient; now?: () => Date }): Promise<"generated" | "skipped"> {
  const now = deps.now ?? (() => new Date());
  const { db } = deps;
  if (!(await priceMovesDue(db, ticker, now()))) return "skipped";
  if (!(await claimIngest(db, priceMovesLockKey(ticker), now()))) return "skipped";
  try {
    const { reply, asked, moves } = await researchPriceMoves(ticker, companyName, { db, llm: deps.llm, now });

    await db.tx(async (q) => {
      const summaryId = await insertSummary(q, {
        ticker,
        kind: "price_moves",
        result: reply,
        content: { checked: asked.map((m) => m.date), moves },
        generatedAt: now(),
        expiresAt: null,
      });
      for (const m of moves) {
        await q.query(
          `insert into events (ticker, date, type, title, source_url, summary_id) values ($1, $2, 'news', $3, $4, $5)
           on conflict (ticker, date) where type = 'news' do nothing`,
          [ticker, m.date, m.headline, m.sources[0]!.url, summaryId],
        );
      }
    });
    await releaseIngest(db, priceMovesLockKey(ticker), now(), { status: "ok" });
    return "generated";
  } catch (e) {
    await releaseIngest(db, priceMovesLockKey(ticker), now(), { status: "error", error: e instanceof Error ? e.message : String(e) }).catch(() => undefined);
    throw e;
  }
}
