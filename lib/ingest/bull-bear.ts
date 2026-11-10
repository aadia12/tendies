import "server-only";
import { readComps } from "../data/comps";
import type { Db, Queryable } from "../db/client";
import { hashLlmInput, type LlmClient, type LlmResult, type ResearchAnswer } from "../llm/client";
import { LlmError } from "../llm/errors";
import { mdnaExcerpt } from "../llm/prompts/about";
import {
  BLOCKED_DOMAINS,
  BULL_BEAR_MAX_SEARCHES,
  BULL_BEAR_MAX_TOKENS,
  BULL_BEAR_PROMPT_VERSION,
  BULL_BEAR_RISK_CHARS,
  bullBearPrompt,
  bullBearSystem,
  parseBullBear,
  shortenPoint,
  supportedArguments,
  withoutLabelEcho,
  type BullBearContent,
} from "../llm/prompts/bull-bear";
import { compsAnalysisInput } from "../llm/prompts/comps";
import { logger } from "../log";
import { revenueFigures } from "./about-summary";
import { claimIngest, releaseIngest } from "./lock";
import { failedRecently, insertSummary } from "./summaries";

const log = logger("bull-bear");
const PURPOSE = "bull_bear";
/**
 * Web searches make a full refresh about 5 times the cost of the other AI text, and a search's
 * results can't be hashed to see if anything changed. So: on new results or filings, or monthly.
 */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const MIN_ARGUMENTS_PER_SIDE = 2;
const INCOMPLETE_RETRY_MS = 24 * 60 * 60 * 1000;

const lockKey = (ticker: string) => `ai-bull-bear:${ticker}`;

export interface BullBear extends BullBearContent {
  generatedAt: string;
}

type Stored = { content_json: BullBearContent & { basis: string | null }; prompt_version: string; generated_at: string };

async function latestStored(q: Queryable, ticker: string): Promise<Stored | null> {
  const [row] = await q.query<Stored>(
    "select content_json, prompt_version, generated_at from ai_summaries where ticker = $1 and kind = 'long_short' order by generated_at desc limit 1",
    [ticker],
  );
  return row ?? null;
}

export async function readBullBear(q: Queryable, ticker: string): Promise<BullBear | null> {
  const row = await latestStored(q, ticker);
  if (!row) return null;
  const { coverage, bulls, bears } = row.content_json;
  const tidy = (list: BullBearContent["bulls"]) => list.map((a) => ({ ...a, point: shortenPoint(withoutLabelEcho(a.point, a.label)) }));
  return { coverage, bulls: tidy(bulls), bears: tidy(bears), generatedAt: row.generated_at };
}

/** The latest 10-K, 10-Q, or earnings release. When this changes, the debate has new material. */
async function latestBasis(q: Queryable, ticker: string): Promise<string | null> {
  const [row] = await q.query<{ accession_no: string }>(
    `select accession_no from filings
     where ticker = $1 and (form in ('10-K', '10-K/A', '10-Q', '10-Q/A') or (form in ('8-K', '8-K/A') and '2.02' = any(items)))
     order by filing_date desc, accession_no desc limit 1`,
    [ticker],
  );
  return row?.accession_no ?? null;
}

export async function bullBearDue(q: Queryable, ticker: string, now: Date): Promise<boolean> {
  if (await failedRecently(q, { purpose: PURPOSE, ticker }, now)) return false;
  const prev = await latestStored(q, ticker);
  if (!prev || prev.prompt_version !== BULL_BEAR_PROMPT_VERSION) return true;
  if (prev.content_json.basis !== (await latestBasis(q, ticker))) return true;
  const age = now.getTime() - Date.parse(prev.generated_at);
  // Checks can drop web arguments that came back without a citation. A run that lost too many gets another try.
  const incomplete = prev.content_json.bulls.length < MIN_ARGUMENTS_PER_SIDE || prev.content_json.bears.length < MIN_ARGUMENTS_PER_SIDE;
  return age > (incomplete ? INCOMPLETE_RETRY_MS : MAX_AGE_MS);
}

async function ownData(q: Queryable, ticker: string, company: { name: string; isBank: boolean }) {
  const [comps, revenue, sections] = await Promise.all([
    readComps(q, ticker, company.name, company.isBank),
    revenueFigures(q, ticker),
    q.query<{ section: string; text: string }>(
      `select s.section, s.text from filing_sections s join filings f using (accession_no)
       where f.ticker = $1 and s.section in ('10K_1A_risk', 'S1_risk', '10K_7_mdna', 'S1_mdna') order by f.filing_date desc`,
      [ticker],
    ),
  ]);
  const find = (re: RegExp) => sections.find((s) => re.test(s.section))?.text ?? "";
  return {
    facts: { revenue, comps: comps ? compsAnalysisInput(comps) : null },
    risk: find(/risk/i).slice(0, BULL_BEAR_RISK_CHARS),
    mdna: mdnaExcerpt(find(/mdna/)),
  };
}

/**
 * The research step alone: one web-search call, then the checks that drop unsupported arguments.
 * Writes nothing but the spend ledger, so a trial can compare search back ends side by side.
 */
export async function researchBullBear(
  ticker: string,
  company: { name: string; isBank: boolean },
  deps: { db: Queryable; llm: LlmClient; now: () => Date; purpose?: string },
): Promise<{ reply: LlmResult<ResearchAnswer>; content: BullBearContent; dropped: string[] }> {
  const { db, now } = deps;
  const { facts, risk, mdna } = await ownData(db, ticker, company);
  const reply = await deps.llm.research({
    purpose: deps.purpose ?? PURPOSE,
    ticker,
    tier: "deep",
    system: bullBearSystem(now().toISOString().slice(0, 10)),
    prompt: bullBearPrompt({ company: company.name, ticker, facts, risk, mdna }),
    maxTokens: BULL_BEAR_MAX_TOKENS,
    maxSearches: BULL_BEAR_MAX_SEARCHES,
    blockedDomains: BLOCKED_DOMAINS,
    promptVersion: BULL_BEAR_PROMPT_VERSION,
    inputHash: hashLlmInput({ facts, risk, mdna }),
  });

  const parsed = parseBullBear(reply.data.text, reply.data.citations, reply.data.pageAges, now());
  const known = { figures: JSON.stringify(facts), filings: `${risk} ${mdna}` };
  const bulls = supportedArguments(parsed.bulls, known, now());
  const bears = supportedArguments(parsed.bears, known, now());
  const kept = new Set([...bulls, ...bears].map((a) => a.label));
  const dropped = [...parsed.bulls, ...parsed.bears].filter((a) => !kept.has(a.label)).map((a) => a.label);
  return { reply, content: { coverage: parsed.coverage, bulls, bears }, dropped };
}

export async function generateBullBear(ticker: string, company: { name: string; isBank: boolean }, deps: { db: Db; llm: LlmClient; now?: () => Date }): Promise<"generated" | "skipped"> {
  const now = deps.now ?? (() => new Date());
  const { db } = deps;
  if (!(await bullBearDue(db, ticker, now()))) return "skipped";
  if (!(await claimIngest(db, lockKey(ticker), now()))) return "skipped";
  try {
    const { reply, content, dropped } = await researchBullBear(ticker, company, { db, llm: deps.llm, now });
    if (content.bulls.length === 0 || content.bears.length === 0) throw new LlmError("invalid_output", `No usable arguments for ${ticker}`);
    if (dropped.length > 0) log.warn("dropped unsupported arguments", { ticker, dropped: dropped.length, labels: dropped.join("; ") });

    await insertSummary(db, {
      ticker,
      kind: "long_short",
      result: reply,
      content: { ...content, basis: await latestBasis(db, ticker) },
      generatedAt: now(),
      expiresAt: new Date(now().getTime() + MAX_AGE_MS),
    });
    await releaseIngest(db, lockKey(ticker), now(), { status: "ok" });
    return "generated";
  } catch (e) {
    await releaseIngest(db, lockKey(ticker), now(), { status: "error", error: e instanceof Error ? e.message : String(e) }).catch(() => undefined);
    throw e;
  }
}
