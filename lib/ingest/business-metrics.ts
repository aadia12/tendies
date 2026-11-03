import "server-only";
import type { Db, Queryable } from "../db/client";
import { hashLlmInput, type LlmClient } from "../llm/client";
import {
  BUSINESS_METRICS_MAX_TOKENS,
  BUSINESS_METRICS_PROMPT_VERSION,
  BUSINESS_METRICS_SYSTEM,
  businessMetricsPrompt,
  BusinessMetricsSchema,
  verifiedMetrics,
  type BusinessMetric,
} from "../llm/prompts/business-metrics";
import type { EdgarClient } from "../providers/edgar/client";
import { loadEventText } from "./event-text";
import { ANNUAL_FORMS, QUARTERLY_FORMS } from "./forms";
import { claimIngest, releaseIngest } from "./lock";
import { failedRecently, insertSummary } from "./summaries";

const PURPOSE = "business_metrics";
const PERIODIC = [...ANNUAL_FORMS, ...QUARTERLY_FORMS];

export const businessMetricsLockKey = (ticker: string) => `ai-metrics:${ticker}`;

export interface BusinessMetrics {
  metrics: BusinessMetric[];
  form: string;
  filingDate: string;
  generatedAt: string;
}

type LatestReport = { accession_no: string; form: string; primary_document: string; filing_date: string; cik: string };

async function latestReport(q: Queryable, ticker: string): Promise<LatestReport | null> {
  const [row] = await q.query<LatestReport>(
    `select f.accession_no, f.form, f.primary_document, f.filing_date, t.cik
     from filings f join tickers t using (ticker)
     where f.ticker = $1 and f.form = any($2::text[]) and f.primary_document is not null
     order by f.filing_date desc, f.accession_no desc limit 1`,
    [ticker, PERIODIC],
  );
  return row ?? null;
}

type Stored = { content_json: { metrics: BusinessMetric[]; accession: string; form: string; filing_date: string }; prompt_version: string; generated_at: string };

async function latestStored(q: Queryable, ticker: string): Promise<Stored | null> {
  const [row] = await q.query<Stored>(
    "select content_json, prompt_version, generated_at from ai_summaries where ticker = $1 and kind = 'key_metrics' order by generated_at desc limit 1",
    [ticker],
  );
  return row ?? null;
}

export async function readBusinessMetrics(q: Queryable, ticker: string): Promise<BusinessMetrics | null> {
  const row = await latestStored(q, ticker);
  if (!row) return null;
  const { metrics, form, filing_date: filingDate } = row.content_json;
  return { metrics, form, filingDate, generatedAt: row.generated_at };
}

/** Pulled once per report: due when a newer 10-K or 10-Q is on file. "None reported" is saved too. */
export async function businessMetricsDue(q: Queryable, ticker: string, now: Date): Promise<boolean> {
  const report = await latestReport(q, ticker);
  if (!report) return false;
  if (await failedRecently(q, { purpose: PURPOSE, ticker }, now)) return false;
  const stored = await latestStored(q, ticker);
  return !stored || stored.prompt_version !== BUSINESS_METRICS_PROMPT_VERSION || stored.content_json.accession !== report.accession_no;
}

export async function generateBusinessMetrics(
  ticker: string,
  companyName: string,
  deps: { db: Db; edgar: EdgarClient; llm: LlmClient; now?: () => Date },
): Promise<"generated" | "skipped"> {
  const now = deps.now ?? (() => new Date());
  const { db } = deps;
  if (!(await businessMetricsDue(db, ticker, now()))) return "skipped";
  const report = await latestReport(db, ticker);
  if (!report || !(await claimIngest(db, businessMetricsLockKey(ticker), now()))) return "skipped";
  try {
    const source = await loadEventText(db, { accessionNo: report.accession_no, form: report.form, primaryDocument: report.primary_document, cik: report.cik }, deps.edgar);
    let metrics: BusinessMetric[] = [];
    if (source) {
      const result = await deps.llm.generate({
        purpose: PURPOSE,
        ticker,
        tier: "fast",
        system: BUSINESS_METRICS_SYSTEM,
        prompt: businessMetricsPrompt(companyName, report.form, source.text),
        schema: BusinessMetricsSchema,
        maxTokens: BUSINESS_METRICS_MAX_TOKENS,
        promptVersion: BUSINESS_METRICS_PROMPT_VERSION,
        inputHash: hashLlmInput(source.text),
      });
      metrics = verifiedMetrics(result.data.metrics, source.text);
      await insertSummary(db, {
        ticker,
        kind: "key_metrics",
        result,
        content: { metrics, accession: report.accession_no, form: report.form, filing_date: report.filing_date },
        generatedAt: now(),
        expiresAt: null,
      });
    }
    await releaseIngest(db, businessMetricsLockKey(ticker), now(), { status: "ok" });
    return "generated";
  } catch (e) {
    await releaseIngest(db, businessMetricsLockKey(ticker), now(), { status: "error", error: e instanceof Error ? e.message : String(e) }).catch(() => undefined);
    throw e;
  }
}
