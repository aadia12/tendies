import "server-only";
import type { Db, Queryable } from "../db/client";
import { logger } from "../log";
import { recentFilings, type EdgarClient } from "../providers/edgar/client";
import type { EdgarFiling, Submissions } from "../providers/edgar/types";
import type { MarketstackClient } from "../providers/marketstack/client";
import { parseFiscalYearEnd } from "../calendar/fiscal";
import { hasFacts, loadMetricMap, normalizeFacts, upsertFacts } from "./facts";
import { buildEvents, existingAccessions, storedFilings, upsertEvents, upsertFilings } from "./filings";
import { PERIODIC_FORMS, REGISTRATION_FORMS } from "./forms";
import { claimIngest, releaseIngest } from "./lock";
import { FetchTracker } from "./refresh-log";
import { classifyFiler, isBankSic, type FilerType } from "./scope-guard";
import { upsertRows } from "./upsert";

const log = logger("ingest");

export interface IngestDeps {
  db: Db;
  edgar: EdgarClient;
  marketstack: MarketstackClient;
  now?: () => Date;
  /** Price history depth on first fetch (free Marketstack tier allows 1 year). */
  historyDays?: number;
}

export interface IngestChanges {
  tickers: number;
  filings: number;
  events: number;
  financial_facts: number;
}

export type IngestResult =
  | { status: "ok"; ticker: string; filerType: FilerType; changes: IngestChanges; warnings: string[] }
  | { status: "unsupported"; ticker: string; reason: string; detail: string; forms: string[] }
  | { status: "not_found"; ticker: string; detail: string }
  | { status: "busy"; ticker: string; detail: string };

/**
 * Fills tickers, filings, events (and, in later stages, facts, earnings, sections, prices) for one
 * ticker from EDGAR and Marketstack. Idempotent: a second run with no new upstream data writes
 * nothing except refresh_log.
 *
 * Order matters for the scope guard: ticker lookup, submissions, and the foreign-filer check all
 * happen before the first database write or any Marketstack call.
 */
export async function ingestTicker(rawTicker: string, deps: IngestDeps): Promise<IngestResult> {
  const ticker = rawTicker.trim().toUpperCase();
  const now = deps.now ?? (() => new Date());
  const tracker = new FetchTracker(now);

  const entry = await deps.edgar.lookupTicker(ticker);
  if (!entry) return { status: "not_found", ticker, detail: `${ticker} isn't in EDGAR's ticker list.` };

  const submissions = await tracker.track("edgar", `submissions:${ticker}`, () => deps.edgar.getSubmissions(entry.cik), (r) => r.etag);
  const all = recentFilings(submissions.data);
  const scope = classifyFiler(all);
  if (!scope.supported) {
    log.info("not supported yet", { ticker, reason: scope.reason, forms: scope.forms.join(",") });
    return { status: "unsupported", ticker, reason: scope.reason, detail: scope.detail, forms: scope.forms };
  }

  const { db } = deps;
  if (!(await claimIngest(db, ticker, now()))) {
    return { status: "busy", ticker, detail: "Another ingest for this ticker is running." };
  }

  const warnings: string[] = [];
  try {
    const filings = storedFilings(all);
    const fye = parseFiscalYearEnd(submissions.data.fiscalYearEnd);
    const changes: IngestChanges = { tickers: 0, filings: 0, events: 0, financial_facts: 0 };

    // 1. Ticker, filings, events
    changes.tickers = await upsertTicker(db, ticker, entry.cik, submissions.data, scope.filerType, filings);
    const known = await existingAccessions(db, ticker);
    const newPeriodic = filings.filter((f) => PERIODIC_FORMS.has(f.form) && !known.has(f.accessionNo));
    await db.tx(async (q) => {
      changes.filings = await upsertFilings(q, ticker, entry.cik, filings);
      changes.events = await upsertEvents(q, ticker, buildEvents(entry.cik, filings));
    });

    // 2. Financial facts: event-driven. Only refetch companyfacts for a new 10-K/10-Q/amendment.
    if (newPeriodic.length > 0 || !(await hasFacts(db, ticker))) {
      const cf = await tracker.track("edgar", `companyfacts:${ticker}`, () => deps.edgar.getCompanyFacts(entry.cik), (r) => r?.etag ?? null);
      if (!cf) {
        warnings.push("EDGAR has no XBRL financial data for this company yet.");
      } else {
        const rows = normalizeFacts(cf.data, await loadMetricMap(db), fye);
        changes.financial_facts = await db.tx((q) => upsertFacts(q, ticker, rows));
      }
    }

    await tracker.flush(db);
    await releaseIngest(db, ticker, now(), { status: "ok" });
    log.info("ingested", { ticker, ...changes });
    return { status: "ok", ticker, filerType: scope.filerType, changes, warnings };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await tracker.flush(db).catch(() => undefined);
    await releaseIngest(db, ticker, now(), { status: "error", error: message }).catch(() => undefined);
    throw e;
  }
}

/** Filing date of the IPO's final prospectus (424B4), when the registration history is in view. */
export function ipoDateFrom(filings: EdgarFiling[]): string | null {
  const hasS1 = filings.some((f) => f.form === "S-1" || f.form === "S-1/A");
  if (!hasS1) return null;
  const prospectus = filings
    .filter((f) => f.form === "424B4")
    .map((f) => f.filingDate)
    .sort()[0];
  return prospectus ?? null;
}

async function upsertTicker(
  q: Queryable,
  ticker: string,
  cik: string,
  sub: Submissions,
  filerType: FilerType,
  filings: EdgarFiling[],
): Promise<number> {
  const idx = sub.tickers.findIndex((t) => t.toUpperCase() === ticker);
  const exchange = sub.exchanges[idx >= 0 ? idx : 0] ?? null;
  const ipoDate = ipoDateFrom(filings.filter((f) => REGISTRATION_FORMS.has(f.form)));
  return upsertRows(
    q,
    {
      table: "tickers",
      columns: ["ticker", "cik", "name", "exchange", "sic_code", "fiscal_year_end", "filer_type", "ipo_date", "is_bank", "is_active"],
      conflict: ["ticker"],
    },
    [[ticker, cik, sub.name, exchange, sub.sic || null, sub.fiscalYearEnd, filerType, ipoDate, isBankSic(sub.sic), true]],
  );
}
