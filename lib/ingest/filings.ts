import "server-only";
import type { Queryable } from "../db/client";
import { EDGAR_URLS } from "../providers/edgar/client";
import type { EdgarFiling } from "../providers/edgar/types";
import { CURRENT_REPORT_FORMS, EARNINGS_ITEM, INSIDER_FORMS, PERIODIC_FORMS, STORED_FORMS } from "./forms";
import { upsertRows } from "./upsert";

export const storedFilings = (filings: EdgarFiling[]) => filings.filter((f) => STORED_FORMS.has(f.form));

export async function existingAccessions(q: Queryable, ticker: string): Promise<Set<string>> {
  const rows = await q.query<{ accession_no: string }>("select accession_no from filings where ticker = $1", [ticker]);
  return new Set(rows.map((r) => r.accession_no));
}

export async function upsertFilings(q: Queryable, ticker: string, cik: string, filings: EdgarFiling[]): Promise<number> {
  return upsertRows(
    q,
    {
      table: "filings",
      columns: ["accession_no", "ticker", "form", "filing_date", "filed_at", "period_end", "items", "primary_document", "doc_url"],
      conflict: ["accession_no"],
      // text_extracted is owned by section extraction and never reset here.
    },
    filings.map((f) => [
      f.accessionNo,
      ticker,
      f.form,
      f.filingDate,
      f.acceptanceDateTime,
      f.reportDate,
      f.items,
      f.primaryDocument || null,
      f.primaryDocument ? EDGAR_URLS.document(cik, f.accessionNo, f.primaryDocument) : null,
    ]),
  );
}

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

export type EventType = "earnings" | "8k" | "periodic_filing" | "insider";

const ITEM_TITLES: Record<string, string> = {
  "1.01": "Material agreement",
  "1.02": "Agreement terminated",
  "1.03": "Bankruptcy or receivership",
  "1.05": "Cybersecurity incident",
  "2.01": "Acquisition or disposition completed",
  "2.02": "Results of operations",
  "2.03": "New financial obligation",
  "2.04": "Obligation accelerated",
  "2.05": "Exit or disposal costs",
  "2.06": "Material impairment",
  "3.01": "Delisting notice",
  "3.02": "Unregistered equity sale",
  "3.03": "Change to shareholder rights",
  "4.01": "Auditor change",
  "4.02": "Prior financials no longer reliable",
  "5.01": "Change in control",
  "5.02": "Director or officer change",
  "5.03": "Charter or bylaw amendment",
  "5.07": "Shareholder vote results",
  "5.08": "Director nominations",
  "7.01": "Regulation FD disclosure",
  "8.01": "Other events",
  "9.01": "Financial statements and exhibits",
};

const PERIODIC_TITLES: Record<string, string> = {
  "10-K": "Annual report (10-K)",
  "10-K/A": "Amended annual report (10-K/A)",
  "10-Q": "Quarterly report (10-Q)",
  "10-Q/A": "Amended quarterly report (10-Q/A)",
};

export interface EventRow {
  date: string;
  type: EventType;
  title: string;
  sourceUrl: string;
  accessionNo: string;
}

/** One chart marker per filing. S-1 / 424B4 are stored as filings but aren't markers. */
export function buildEvents(cik: string, filings: EdgarFiling[]): EventRow[] {
  const out: EventRow[] = [];
  for (const f of filings) {
    const base = { date: f.filingDate, sourceUrl: EDGAR_URLS.filingIndex(cik, f.accessionNo), accessionNo: f.accessionNo };
    const amended = f.form.endsWith("/A") ? " (amended)" : "";
    if (CURRENT_REPORT_FORMS.has(f.form)) {
      if (f.items.includes(EARNINGS_ITEM)) {
        out.push({ ...base, type: "earnings", title: `Earnings release (8-K)${amended}` });
      } else {
        const named = f.items.filter((i) => i !== "9.01").map((i) => ITEM_TITLES[i] ?? `Item ${i}`);
        const what = named.length ? named.join("; ") : (ITEM_TITLES[f.items[0] ?? ""] ?? "Current report");
        out.push({ ...base, type: "8k", title: `${what} (8-K)${amended}` });
      }
    } else if (PERIODIC_FORMS.has(f.form)) {
      out.push({ ...base, type: "periodic_filing", title: PERIODIC_TITLES[f.form] ?? f.form });
    } else if (INSIDER_FORMS.has(f.form)) {
      out.push({ ...base, type: "insider", title: `Insider transaction (Form 4)${amended}` });
    }
  }
  return out;
}

export async function upsertEvents(q: Queryable, ticker: string, events: EventRow[]): Promise<number> {
  return upsertRows(
    q,
    {
      table: "events",
      columns: ["ticker", "date", "type", "title", "source_url", "accession_no"],
      conflict: ["ticker", "accession_no", "type"],
    },
    events.map((e) => [ticker, e.date, e.type, e.title, e.sourceUrl, e.accessionNo]),
  );
}
