import "server-only";
import type { Queryable } from "../db/client";
import type { LlmResult } from "../llm/client";

export type SummaryKind = "business_model" | "long_short" | "earnings" | "event" | "comps" | "key_metrics" | "price_moves" | "peers";

/** Every summary row records its input_hash, model, and prompt_version. */
export async function insertSummary<T>(
  q: Queryable,
  row: { ticker: string; kind: SummaryKind; result: LlmResult<T>; content: unknown; generatedAt: Date; expiresAt: Date | null },
): Promise<string> {
  const [inserted] = await q.query<{ id: string }>(
    `insert into ai_summaries (ticker, kind, content_json, input_hash, model, prompt_version, generated_at, expires_at)
     values ($1, $2, $3::jsonb, $4, $5, $6, $7, $8) returning id`,
    [
      row.ticker, row.kind, JSON.stringify(row.content), row.result.inputHash, row.result.model, row.result.promptVersion,
      row.generatedAt.toISOString(), row.expiresAt?.toISOString() ?? null,
    ],
  );
  return inserted!.id;
}

const FAILURE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * A call that failed may still have been billed, so the same request isn't retried for a day.
 * That includes a call that succeeded but whose result never got saved. Without this, a page
 * reload or a repeat click could spend credits on every attempt.
 */
export async function failedRecently(q: Queryable, match: { purpose: string; ticker: string; inputHash?: string }, now: Date): Promise<boolean> {
  const rows = await q.query(
    `select 1 from llm_calls l
     where l.purpose = $1 and l.ticker = $2 and l.called_at > $3
       and ($4::text is null or l.input_hash = $4)
       and (l.status in ('error', 'refused')
            or (l.status = 'ok' and not exists (
              select 1 from ai_summaries s
              where s.ticker = l.ticker and s.input_hash = l.input_hash and s.prompt_version = l.prompt_version)))
     limit 1`,
    [match.purpose, match.ticker, new Date(now.getTime() - FAILURE_COOLDOWN_MS).toISOString(), match.inputHash ?? null],
  );
  return rows.length > 0;
}
