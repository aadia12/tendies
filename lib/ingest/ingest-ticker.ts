import "server-only";
import { createHash } from "node:crypto";
import type { Db, Queryable } from "../db/client";
import type { LlmClient } from "../llm/client";
import { logger } from "../log";
import { recentFilings, type EdgarClient } from "../providers/edgar/client";
import type { EdgarFiling, Submissions } from "../providers/edgar/types";
import { MarketstackBudgetError } from "../providers/marketstack/budget";
import type { MarketstackClient } from "../providers/marketstack/client";
import { PRICE_LIMIT_NOTE } from "../ui/format";
import { effectiveFiscalYearEnd } from "../calendar/fiscal";
import { buildEarnings, loadQuarterFacts, upsertEarnings } from "./earnings";
import { hasFacts, loadMetricMap, normalizeFacts, upsertFacts } from "./facts";
import { buildEvents, existingAccessions, storedFilings, upsertEvents, upsertFilings } from "./filings";
import { PERIODIC_FORMS, REGISTRATION_FORMS, selectSectionSource } from "./forms";
import { claimIngest, releaseIngest } from "./lock";
import { keepFiling, pruneTicker, retentionCutoffs } from "./retention";
import { filterBars, planPriceFetch, upsertPriceBars } from "./prices";
import { FetchTracker, getRefreshEntry } from "./refresh-log";
import { extractSectionsWithFallback, isTextExtracted, saveSections } from "./sections";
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
  /** Absent when live AI calls are off. Used only when the automatic reader misses a filing section. */
  llm?: LlmClient;
}

export interface IngestChanges {
  tickers: number;
  filings: number;
  events: number;
  financial_facts: number;
  earnings: number;
  filing_sections: number;
  price_bars: number;
}

export interface IngestOptions {
  /**
   * "full" (default): everything a research page needs.
   * "peer": only what a comps row needs (ticker, filings, events, facts, earnings). Skips the
   * business-text document and the price backfill; peers get their latest close from one batched
   * call in the comps job. A later full ingest (someone opens the peer's page) fills the rest.
   */
  mode?: "full" | "peer";
}

export type IngestResult =
  | { status: "ok"; ticker: string; filerType: FilerType; changes: IngestChanges; warnings: string[] }
  | { status: "unsupported"; ticker: string; reason: string; detail: string; forms: string[] }
  | { status: "not_found"; ticker: string; detail: string }
  | { status: "busy"; ticker: string; detail: string };

/**
 * Fills tickers, filings, events, financial_facts, earnings, filing_sections, and price_bars for
 * one ticker from EDGAR and Marketstack. Idempotent: a second run with no new upstream data
 * writes nothing except refresh_log.
 *
 * Order matters for the scope guard: ticker lookup, submissions, and the foreign-filer check all
 * happen before the first database write or any Marketstack call.
 */
export async function ingestTicker(rawTicker: string, deps: IngestDeps, options: IngestOptions = {}): Promise<IngestResult> {
  const ticker = rawTicker.trim().toUpperCase();
  const full = (options.mode ?? "full") === "full";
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
    // Only the retention window is stored (spec: "Data retention"); the full list still dates the IPO.
    const cut = retentionCutoffs(now());
    const kept = filings.filter((f) => keepFiling(f, cut));
    const latestAnnual = filings.filter((x) => x.form === "10-K" && x.reportDate).sort((a, b) => b.filingDate.localeCompare(a.filingDate))[0];
    const fye = effectiveFiscalYearEnd(submissions.data.fiscalYearEnd, latestAnnual?.reportDate);
    const fyeMmdd = `${String(fye.month).padStart(2, "0")}${String(fye.day).padStart(2, "0")}`;
    const changes: IngestChanges = {
      tickers: 0, filings: 0, events: 0, financial_facts: 0, earnings: 0, filing_sections: 0, price_bars: 0,
    };

    // 1. Ticker, filings, events
    changes.tickers = await upsertTicker(db, ticker, entry.cik, submissions.data, scope.filerType, filings, fyeMmdd);
    const known = await existingAccessions(db, ticker);
    const newPeriodic = kept.filter((f) => PERIODIC_FORMS.has(f.form) && !known.has(f.accessionNo));
    await db.tx(async (q) => {
      changes.filings = await upsertFilings(q, ticker, entry.cik, kept);
      changes.events = await upsertEvents(q, ticker, buildEvents(entry.cik, kept));
    });

    // 2. Financial facts: event-driven. Only refetch companyfacts for a new 10-K/10-Q/amendment.
    // The metric map changing also counts: otherwise a newly mapped tag waits for the next filing.
    const metricMap = await loadMetricMap(db);
    const mapHash = createHash("sha256").update(JSON.stringify(metricMap)).digest("hex");
    const mapChanged = (await getRefreshEntry(db, "edgar", `facts-map:${ticker}`))?.etag !== mapHash;
    if (newPeriodic.length > 0 || mapChanged || !(await hasFacts(db, ticker))) {
      const cf = await tracker.track("edgar", `companyfacts:${ticker}`, () => deps.edgar.getCompanyFacts(entry.cik), (r) => r?.etag ?? null);
      if (!cf) {
        warnings.push("EDGAR has no XBRL financial data for this company yet.");
      } else {
        const rows = normalizeFacts(cf.data, metricMap, fye).filter((r) => r.periodEnd >= cut.report);
        changes.financial_facts = await db.tx((q) => upsertFacts(q, ticker, rows));
      }
      tracker.record("edgar", `facts-map:${ticker}`, "ok", mapHash, null);
    }

    // 3. Earnings: recomputed from filings + facts every run (no fetch; unchanged rows aren't touched).
    // Built from the full list so quarter labels match the history; only rows in the window are kept.
    const earnings = buildEarnings(filings, await loadQuarterFacts(db, ticker), fye).filter((e) => e.reportDate >= cut.report);
    changes.earnings = await db.tx((q) => upsertEarnings(q, ticker, earnings));

    // 4. Filing sections: latest 10-K, else the S-1 family. Fetched once per source filing.
    //    (Skipped in peer mode: fetched only if the peer's own page is opened.)
    const source = full ? selectSectionSource(kept) : null;
    if (full && !source) {
      warnings.push("No 10-K or S-1 to extract business text from.");
    } else if (source && !(await isTextExtracted(db, source.filing.accessionNo))) {
      try {
        const { accessionNo, primaryDocument } = source.filing;
        const doc = await tracker.track("edgar", `doc:${accessionNo}`, () =>
          deps.edgar.getFilingDocument(entry.cik, accessionNo, primaryDocument),
        );
        const { sections, byAi } = await extractSectionsWithFallback(doc.data, { kind: source.kind, form: source.filing.form, accessionNo, ticker }, deps.llm);
        if (byAi.length) log.info("sections read by AI", { ticker, accession: accessionNo, sections: byAi.join(",") });
        if (sections.length < 3) warnings.push(`Found ${sections.length}/3 sections in ${source.filing.form} ${accessionNo}.`);
        changes.filing_sections = await db.tx((q) => saveSections(q, accessionNo, sections));
      } catch (e) {
        warnings.push(`Section extraction failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // 5. Prices: one Marketstack call for the backfill, then only new sessions.
    const ipoDate = ipoDateFrom(filings.filter((f) => REGISTRATION_FORMS.has(f.form)));
    const plan = full ? await planPriceFetch(db, ticker, now(), deps.historyDays ?? 365, ipoDate) : null;
    if (plan?.fetch) {
      try {
        const res = await tracker.track("marketstack", `eod:${ticker}`, () => deps.marketstack.getEod(ticker, plan.from, plan.to));
        changes.price_bars = await db.tx((q) => upsertPriceBars(q, ticker, filterBars(res.bars, ipoDate), res.source));
      } catch (e) {
        warnings.push(e instanceof MarketstackBudgetError ? PRICE_LIMIT_NOTE : `Price refresh failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // What aged out since the last run (or was stored before the retention rules).
    const pruned = await db.tx((q) => pruneTicker(q, ticker, now()));
    if (pruned.filings + pruned.facts + pruned.earnings > 0) log.info("pruned", { ticker, ...pruned });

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
  /** The year end the reports on file use (effectiveFiscalYearEnd), stored as MMDD. */
  fiscalYearEnd: string,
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
    [[ticker, cik, sub.name, exchange, sub.sic || null, fiscalYearEnd, filerType, ipoDate, isBankSic(sub.sic), true]],
  );
}
