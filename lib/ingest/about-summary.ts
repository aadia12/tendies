import "server-only";
import type { Db, Queryable } from "../db/client";
import { hashLlmInput, type LlmClient } from "../llm/client";
import { ABOUT_MAX_TOKENS, ABOUT_PROMPT_VERSION, ABOUT_SOURCE_CHARS, ABOUT_SYSTEM, aboutPrompt, AboutSchema } from "../llm/prompts/about";
import { claimIngest, releaseIngest } from "./lock";
import { failedRecently, insertSummary } from "./summaries";

const PURPOSE = "business_model";

const lockKey = (ticker: string) => `ai-about:${ticker}`;

async function businessSource(q: Queryable, ticker: string): Promise<{ form: string; text: string } | null> {
  const [row] = await q.query<{ form: string; text: string }>(
    `select f.form, left(s.text, $2) as text
     from filing_sections s join filings f using (accession_no)
     where f.ticker = $1 and s.section in ('10K_1_business', 'S1_business')
     order by f.filing_date desc limit 1`,
    [ticker, ABOUT_SOURCE_CHARS],
  );
  return row ?? null;
}

export async function readAboutSummary(q: Queryable, ticker: string): Promise<{ description: string; generatedAt: string } | null> {
  const [row] = await q.query<{ content_json: { description: string }; generated_at: string }>(
    "select content_json, generated_at from ai_summaries where ticker = $1 and kind = 'business_model' order by generated_at desc limit 1",
    [ticker],
  );
  return row ? { description: row.content_json.description, generatedAt: row.generated_at } : null;
}

/** Due when there's none yet, the prompt changed, or a new filing changed the source. */
export async function aboutSummaryDue(q: Queryable, ticker: string, now: Date): Promise<boolean> {
  const source = await businessSource(q, ticker);
  if (!source) return false;
  if (await failedRecently(q, { purpose: PURPOSE, ticker }, now)) return false;
  const [prev] = await q.query<{ input_hash: string; prompt_version: string }>(
    "select input_hash, prompt_version from ai_summaries where ticker = $1 and kind = 'business_model' order by generated_at desc limit 1",
    [ticker],
  );
  return !prev || prev.prompt_version !== ABOUT_PROMPT_VERSION || prev.input_hash !== hashLlmInput(source.text);
}

export async function generateAboutSummary(ticker: string, companyName: string, deps: { db: Db; llm: LlmClient; now?: () => Date }): Promise<"generated" | "skipped"> {
  const now = deps.now ?? (() => new Date());
  const { db } = deps;
  if (!(await aboutSummaryDue(db, ticker, now()))) return "skipped";
  const source = await businessSource(db, ticker);
  if (!source || !(await claimIngest(db, lockKey(ticker), now()))) return "skipped";
  try {
    const result = await deps.llm.generate({
      purpose: PURPOSE,
      ticker,
      tier: "deep",
      system: ABOUT_SYSTEM,
      prompt: aboutPrompt(companyName, source.form, source.text),
      schema: AboutSchema,
      maxTokens: ABOUT_MAX_TOKENS,
      promptVersion: ABOUT_PROMPT_VERSION,
      inputHash: hashLlmInput(source.text),
    });
    await insertSummary(db, { ticker, kind: "business_model", result, content: result.data, generatedAt: now(), expiresAt: null });
    await releaseIngest(db, lockKey(ticker), now(), { status: "ok" });
    return "generated";
  } catch (e) {
    await releaseIngest(db, lockKey(ticker), now(), { status: "error", error: e instanceof Error ? e.message : String(e) }).catch(() => undefined);
    throw e;
  }
}
