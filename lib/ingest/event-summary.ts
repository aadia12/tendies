import "server-only";
import type { Db } from "../db/client";
import { hashLlmInput, type LlmClient } from "../llm/client";
import { LlmError } from "../llm/errors";
import { EVENT_MAX_TOKENS, EVENT_PROMPT_VERSION, EVENT_SYSTEM, eventPrompt, EventSummarySchema } from "../llm/prompts/event";
import { logger } from "../log";
import type { EdgarClient } from "../providers/edgar/client";
import { loadEventText } from "./event-text";
import { claimIngest, releaseIngest } from "./lock";
import { failedRecently, insertSummary } from "./summaries";

const log = logger("event-summary");
const PURPOSE = "event_summary";

export interface EventSummary {
  headline: string;
  summary: string;
  /** The source was long, and only its first part was summarized. */
  partial: boolean;
  generatedAt: string;
}

/** content_json of an event or earnings summary row -> what the page shows. */
export function toEventSummary(content: { headline: string; summary: string; partial?: boolean }, generatedAt: string): EventSummary {
  return { headline: content.headline, summary: content.summary, partial: content.partial ?? false, generatedAt };
}

export type EventSummaryResult =
  | { status: "ready"; summary: EventSummary }
  | { status: "busy" }
  | { status: "unavailable"; detail: string }
  | { status: "not_found" };

export interface EventSummaryDeps {
  db: Db;
  edgar: EdgarClient;
  llm: LlmClient;
  now?: () => Date;
}

const UNAVAILABLE = "We couldn't summarize this filing. Read it on SEC.gov instead.";

const lockKey = (eventId: string) => `ai-event:${eventId}`;

/**
 * Writes an event's summary the first time someone opens it, then serves that copy forever
 * (spec: generated once, never refreshed, apart from a prompt change). Generating on demand means credits go only to filings
 * people actually read. An earnings event's summary also links to its earnings record.
 */
export async function summarizeEvent(eventId: string, deps: EventSummaryDeps): Promise<EventSummaryResult> {
  const now = deps.now ?? (() => new Date());
  const { db } = deps;

  const [event] = await db.query<{
    ticker: string; date: string; type: string; title: string; accession_no: string | null;
    summary_content: { headline: string; summary: string; partial?: boolean } | null; summary_generated_at: string | null; summary_prompt_version: string | null;
    form: string | null; primary_document: string | null; cik: string; company: string;
  }>(
    `select e.ticker, e.date, e.type, e.title, e.accession_no, s.content_json as summary_content, s.generated_at as summary_generated_at, s.prompt_version as summary_prompt_version,
            f.form, f.primary_document, t.cik, t.name as company
     from events e
     join tickers t using (ticker)
     left join filings f on f.accession_no = e.accession_no
     left join ai_summaries s on s.id = e.summary_id
     where e.id = $1`,
    [eventId],
  );
  if (!event) return { status: "not_found" };
  // A summary from an older prompt is rewritten once; otherwise a summary is never refreshed.
  if (event.summary_content && event.summary_prompt_version === EVENT_PROMPT_VERSION) return { status: "ready", summary: toEventSummary(event.summary_content, event.summary_generated_at!) };
  if (!event.accession_no || !event.form || !event.primary_document) return { status: "unavailable", detail: UNAVAILABLE };

  if (!(await claimIngest(db, lockKey(eventId), now()))) return { status: "busy" };
  try {
    const source = await loadEventText(db, { accessionNo: event.accession_no, form: event.form, primaryDocument: event.primary_document, cik: event.cik }, deps.edgar);
    if (!source) {
      await releaseIngest(db, lockKey(eventId), now(), { status: "ok" });
      return { status: "unavailable", detail: UNAVAILABLE };
    }
    const inputHash = hashLlmInput(source.text);
    if (await failedRecently(db, { purpose: PURPOSE, ticker: event.ticker, inputHash }, now())) {
      await releaseIngest(db, lockKey(eventId), now(), { status: "ok" });
      return { status: "unavailable", detail: UNAVAILABLE };
    }

    const result = await deps.llm.generate({
      purpose: PURPOSE,
      ticker: event.ticker,
      tier: "fast",
      system: EVENT_SYSTEM,
      prompt: eventPrompt({ company: event.company, form: event.form, title: event.title, filedOn: event.date, text: source.text, partial: source.partial }),
      schema: EventSummarySchema,
      maxTokens: EVENT_MAX_TOKENS,
      promptVersion: EVENT_PROMPT_VERSION,
      inputHash,
    });

    const generatedAt = now();
    const content = { ...result.data, partial: source.partial };
    await db.tx(async (q) => {
      const id = await insertSummary(q, {
        ticker: event.ticker,
        kind: event.type === "earnings" ? "earnings" : "event",
        result,
        content,
        generatedAt,
        expiresAt: null,
      });
      await q.query("update events set summary_id = $2 where id = $1", [eventId, id]);
      if (event.type === "earnings") {
        await q.query("update earnings set summary_id = $3 where ticker = $1 and release_accession = $2", [event.ticker, event.accession_no, id]);
      }
    });
    await releaseIngest(db, lockKey(eventId), now(), { status: "ok" });
    return { status: "ready", summary: toEventSummary(content, generatedAt.toISOString()) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await releaseIngest(db, lockKey(eventId), now(), { status: "error", error: message }).catch(() => undefined);
    log.warn("failed", { eventId, error: message });
    if (e instanceof LlmError && e.code === "budget") return { status: "unavailable", detail: "AI summaries have reached this month's limit." };
    if (e instanceof LlmError && e.code === "disabled") return { status: "unavailable", detail: "AI summaries are turned off." };
    return { status: "unavailable", detail: UNAVAILABLE };
  }
}
