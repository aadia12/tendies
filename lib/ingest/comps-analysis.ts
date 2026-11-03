import "server-only";
import type { Db, Queryable } from "../db/client";
import { readComps, type CompsData } from "../data/comps";
import { hashLlmInput, type LlmClient } from "../llm/client";
import { COMPS_MAX_TOKENS, COMPS_PROMPT_VERSION, COMPS_SYSTEM, compsAnalysisBasis, compsAnalysisInput, compsAnalyzable, CompsAnalysisSchema, compsPrompt, type CompsAnalysisContent } from "../llm/prompts/comps";
import { logger } from "../log";
import { claimIngest, releaseIngest } from "./lock";
import { failedRecently, insertSummary } from "./summaries";

const log = logger("comps-analysis");
const PURPOSE = "comps_analysis";
/** Spec: comps narrative refreshes weekly, and only if its source data changed. */
const ANALYSIS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const compsAnalysisLockKey = (ticker: string) => `ai-comps:${ticker}`;

export interface CompsAnalysis extends CompsAnalysisContent {
  generatedAt: string;
}

type StoredAnalysis = { content_json: CompsAnalysisContent & { basis: string }; input_hash: string; prompt_version: string; generated_at: string };

async function latestAnalysis(q: Queryable, ticker: string): Promise<StoredAnalysis | null> {
  const [row] = await q.query<StoredAnalysis>(
    "select content_json, input_hash, prompt_version, generated_at from ai_summaries where ticker = $1 and kind = 'comps' order by generated_at desc limit 1",
    [ticker],
  );
  return row ?? null;
}

export async function readCompsAnalysis(q: Queryable, ticker: string): Promise<CompsAnalysis | null> {
  const row = await latestAnalysis(q, ticker);
  if (!row) return null;
  return { summary: row.content_json.summary, generatedAt: row.generated_at };
}

/**
 * Due when there's no analysis, the prompt changed, a filing or peer change altered the basis, or
 * it's past 7 days and the figures moved. A recent failure holds off retries so reloads can't spend.
 */
export async function compsAnalysisDue(q: Queryable, ticker: string, data: CompsData, now: Date): Promise<boolean> {
  if (!compsAnalyzable(data)) return false;
  if (await failedRecently(q, { purpose: PURPOSE, ticker }, now)) return false;
  const prev = await latestAnalysis(q, ticker);
  if (!prev || prev.prompt_version !== COMPS_PROMPT_VERSION) return true;
  if (prev.content_json.basis !== compsAnalysisBasis(data)) return true;
  const expired = now.getTime() - Date.parse(prev.generated_at) > ANALYSIS_MAX_AGE_MS;
  return expired && prev.input_hash !== hashLlmInput(compsAnalysisInput(data));
}

export interface CompsAnalysisDeps {
  db: Db;
  llm: LlmClient;
  now?: () => Date;
}

/** Writes the analysis if one is due. Reads the table fresh, so it can follow a comps build. */
export async function generateCompsAnalysis(ticker: string, company: { name: string; isBank: boolean }, deps: CompsAnalysisDeps): Promise<"generated" | "skipped"> {
  const now = deps.now ?? (() => new Date());
  const { db } = deps;
  const data = await readComps(db, ticker, company.name, company.isBank);
  if (!data || !(await compsAnalysisDue(db, ticker, data, now()))) return "skipped";
  if (!(await claimIngest(db, compsAnalysisLockKey(ticker), now()))) return "skipped";
  try {
    const input = compsAnalysisInput(data);
    const result = await deps.llm.generate({
      purpose: PURPOSE,
      ticker,
      tier: "deep",
      system: COMPS_SYSTEM,
      prompt: compsPrompt(input),
      schema: CompsAnalysisSchema,
      maxTokens: COMPS_MAX_TOKENS,
      promptVersion: COMPS_PROMPT_VERSION,
      inputHash: hashLlmInput(input),
    });
    const generatedAt = now();
    await insertSummary(db, {
      ticker,
      kind: "comps",
      result,
      content: { ...result.data, basis: compsAnalysisBasis(data) },
      generatedAt,
      expiresAt: new Date(generatedAt.getTime() + ANALYSIS_MAX_AGE_MS),
    });
    await releaseIngest(db, compsAnalysisLockKey(ticker), now(), { status: "ok" });
    log.info("generated", { ticker, cost_micros: result.costMicros });
    return "generated";
  } catch (e) {
    await releaseIngest(db, compsAnalysisLockKey(ticker), now(), { status: "error", error: e instanceof Error ? e.message : String(e) }).catch(() => undefined);
    throw e;
  }
}
