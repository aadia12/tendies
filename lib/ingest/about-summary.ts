import "server-only";
import type { Db, Queryable } from "../db/client";
import { hashLlmInput, type LlmClient } from "../llm/client";
import { ABOUT_BUSINESS_CHARS, ABOUT_MAX_TOKENS, ABOUT_PROMPT_VERSION, ABOUT_SYSTEM, aboutPrompt, AboutSchema, mdnaExcerpt, type RevenuePeriod } from "../llm/prompts/about";
import { periodLabel } from "../ui/format";
import { claimIngest, releaseIngest } from "./lock";
import { failedRecently, insertSummary } from "./summaries";

const PURPOSE = "business_model";

export const aboutLockKey = (ticker: string) => `ai-about:${ticker}`;

export interface BusinessSource {
  form: string;
  business: string;
  mdna: string | null;
  revenue: RevenuePeriod[];
}

const sig = (v: number) => Number(v.toPrecision(3));

/**
 * The latest full year and quarter, each against a year earlier. Worked out here rather than left
 * to the model, so a stated revenue change is always right.
 */
export async function revenueFigures(q: Queryable, ticker: string): Promise<RevenuePeriod[]> {
  const rows = await q.query<{ period_type: string; fiscal_year: number; fiscal_period: string; value: number }>(
    `select period_type, fiscal_year, fiscal_period, value from financial_facts
     where ticker = $1 and metric = 'revenue' and period_type in ('annual', 'quarter') order by period_end desc`,
    [ticker],
  );
  const pick = (type: string): RevenuePeriod[] => {
    const latest = rows.find((r) => r.period_type === type);
    if (!latest) return [];
    const prior = rows.find((r) => r.period_type === type && r.fiscal_year === latest.fiscal_year - 1 && r.fiscal_period === latest.fiscal_period);
    return [
      {
        period: periodLabel(latest.fiscal_year, type === "annual" ? "FY" : latest.fiscal_period),
        revenue_usd_billions: sig(latest.value / 1e9),
        change_vs_year_earlier_pct: prior && prior.value > 0 ? sig((latest.value / prior.value - 1) * 100) : null,
      },
    ];
  };
  return [...pick("annual"), ...pick("quarter")];
}

/** The latest 10-K (or S-1/424B4) business section start and revenue-mix excerpt, plus revenue figures. */
export async function readBusinessSource(q: Queryable, ticker: string): Promise<BusinessSource | null> {
  const [row] = await q.query<{ form: string; business: string; mdna: string | null }>(
    `select f.form, left(s.text, $2) as business,
            (select m.text from filing_sections m
             where m.accession_no = s.accession_no and m.section in ('10K_7_mdna', 'S1_mdna') limit 1) as mdna
     from filing_sections s join filings f using (accession_no)
     where f.ticker = $1 and s.section in ('10K_1_business', 'S1_business')
     order by f.filing_date desc limit 1`,
    [ticker, ABOUT_BUSINESS_CHARS],
  );
  return row ? { ...row, mdna: row.mdna ? mdnaExcerpt(row.mdna) : null, revenue: await revenueFigures(q, ticker) } : null;
}

export async function readAboutSummary(q: Queryable, ticker: string): Promise<{ description: string; generatedAt: string } | null> {
  const [row] = await q.query<{ content_json: { description: string }; generated_at: string }>(
    "select content_json, generated_at from ai_summaries where ticker = $1 and kind = 'business_model' order by generated_at desc limit 1",
    [ticker],
  );
  return row ? { description: row.content_json.description, generatedAt: row.generated_at } : null;
}

/** Due when there's none yet, the prompt changed, or a new 10-K or 10-Q changed the source or revenue figures. */
export async function aboutSummaryDue(q: Queryable, ticker: string, now: Date): Promise<boolean> {
  const source = await readBusinessSource(q, ticker);
  if (!source) return false;
  if (await failedRecently(q, { purpose: PURPOSE, ticker }, now)) return false;
  const [prev] = await q.query<{ input_hash: string; prompt_version: string }>(
    "select input_hash, prompt_version from ai_summaries where ticker = $1 and kind = 'business_model' order by generated_at desc limit 1",
    [ticker],
  );
  return !prev || prev.prompt_version !== ABOUT_PROMPT_VERSION || prev.input_hash !== hashLlmInput(source);
}

export async function generateAboutSummary(ticker: string, companyName: string, deps: { db: Db; llm: LlmClient; now?: () => Date }): Promise<"generated" | "skipped"> {
  const now = deps.now ?? (() => new Date());
  const { db } = deps;
  if (!(await aboutSummaryDue(db, ticker, now()))) return "skipped";
  const source = await readBusinessSource(db, ticker);
  if (!source || !(await claimIngest(db, aboutLockKey(ticker), now()))) return "skipped";
  try {
    const result = await deps.llm.generate({
      purpose: PURPOSE,
      ticker,
      tier: "deep",
      system: ABOUT_SYSTEM,
      prompt: aboutPrompt({ company: companyName, ...source }),
      schema: AboutSchema,
      maxTokens: ABOUT_MAX_TOKENS,
      promptVersion: ABOUT_PROMPT_VERSION,
      inputHash: hashLlmInput(source),
    });
    await insertSummary(db, { ticker, kind: "business_model", result, content: result.data, generatedAt: now(), expiresAt: null });
    await releaseIngest(db, aboutLockKey(ticker), now(), { status: "ok" });
    return "generated";
  } catch (e) {
    await releaseIngest(db, aboutLockKey(ticker), now(), { status: "error", error: e instanceof Error ? e.message : String(e) }).catch(() => undefined);
    throw e;
  }
}
