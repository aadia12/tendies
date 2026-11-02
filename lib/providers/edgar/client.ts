import "server-only";
import { getEnv } from "../../env";
import { EdgarHttpError, EdgarQueue, type FetchFn } from "./queue";
import {
  CompanyFactsSchema,
  CompanyTickersSchema,
  SubmissionsSchema,
  type CompanyFacts,
  type EdgarFiling,
  type FetchedJson,
  type Submissions,
} from "./types";

export const EDGAR_URLS = {
  companyTickers: "https://www.sec.gov/files/company_tickers.json",
  submissions: (cik: string) => `https://data.sec.gov/submissions/CIK${cik}.json`,
  companyFacts: (cik: string) => `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`,
  /** Primary document of a filing. */
  document: (cik: string, accessionNo: string, primaryDocument: string) =>
    `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accessionNo.replace(/-/g, "")}/${primaryDocument}`,
  /** Human-facing filing index page (chart markers link here). */
  filingIndex: (cik: string, accessionNo: string) =>
    `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accessionNo.replace(/-/g, "")}/${accessionNo}-index.htm`,
} as const;

export const padCik = (cik: string | number) => String(cik).padStart(10, "0");

export interface TickerEntry {
  ticker: string;
  cik: string;
  name: string;
}

export interface EdgarClient {
  /** Ticker -> CIK directory (cached in memory for 24h). */
  lookupTicker(ticker: string): Promise<TickerEntry | null>;
  /** The whole directory in the SEC's order, which runs roughly largest company first. */
  listTickers(): Promise<TickerEntry[]>;
  getSubmissions(cik: string): Promise<FetchedJson<Submissions>>;
  /** null when the company has no XBRL financial data (404). */
  getCompanyFacts(cik: string): Promise<FetchedJson<CompanyFacts> | null>;
  getFilingDocument(cik: string, accessionNo: string, primaryDocument: string): Promise<FetchedJson<string>>;
}

const DIRECTORY_TTL_MS = 24 * 60 * 60 * 1000;

export function createEdgarClient(queue: EdgarQueue): EdgarClient {
  let directory: { at: number; byTicker: Map<string, TickerEntry> } | undefined;

  async function getJson(url: string): Promise<{ json: unknown; etag: string | null } | null> {
    const res = await queue.request(url, { headers: { Accept: "application/json" } });
    if (res.status === 404) return null;
    if (!res.ok) throw new EdgarHttpError(url, res.status);
    return { json: await res.json(), etag: res.headers.get("etag") };
  }

  async function loadDirectory(): Promise<Map<string, TickerEntry>> {
    if (!directory || Date.now() - directory.at > DIRECTORY_TTL_MS) {
      const got = await getJson(EDGAR_URLS.companyTickers);
      if (!got) throw new EdgarHttpError(EDGAR_URLS.companyTickers, 404);
      const parsed = CompanyTickersSchema.parse(got.json);
      const byTicker = new Map<string, TickerEntry>();
      for (const row of Object.values(parsed)) {
        const t = row.ticker.toUpperCase();
        // The file lists a company's primary ticker first; keep the first CIK seen per ticker.
        if (!byTicker.has(t)) byTicker.set(t, { ticker: t, cik: padCik(row.cik_str), name: row.title });
      }
      directory = { at: Date.now(), byTicker };
    }
    return directory.byTicker;
  }

  return {
    async lookupTicker(ticker) {
      return (await loadDirectory()).get(ticker.toUpperCase()) ?? null;
    },

    async listTickers() {
      return [...(await loadDirectory()).values()];
    },

    async getSubmissions(cik) {
      const url = EDGAR_URLS.submissions(cik);
      const got = await getJson(url);
      if (!got) throw new EdgarHttpError(url, 404);
      return { data: SubmissionsSchema.parse(got.json), etag: got.etag, url };
    },

    async getCompanyFacts(cik) {
      const url = EDGAR_URLS.companyFacts(cik);
      const got = await getJson(url);
      if (!got) return null;
      return { data: CompanyFactsSchema.parse(got.json), etag: got.etag, url };
    },

    async getFilingDocument(cik, accessionNo, primaryDocument) {
      const url = EDGAR_URLS.document(cik, accessionNo, primaryDocument);
      const res = await queue.request(url);
      if (!res.ok) throw new EdgarHttpError(url, res.status);
      return { data: await res.text(), etag: res.headers.get("etag"), url };
    },
  };
}

/** De-columnize `filings.recent` into one object per filing. */
export function recentFilings(sub: Submissions): EdgarFiling[] {
  const r = sub.filings.recent;
  return r.accessionNumber.map((accessionNo, i) => ({
    accessionNo,
    filingDate: r.filingDate[i]!,
    reportDate: r.reportDate[i] || null,
    acceptanceDateTime: r.acceptanceDateTime[i] || null,
    form: r.form[i]!,
    items: (r.items[i] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    primaryDocument: r.primaryDocument[i]!,
  }));
}

// ---------------------------------------------------------------------------------------------
// Process-wide singleton: one queue for every EDGAR call in this process.
// ---------------------------------------------------------------------------------------------

const globalForEdgar = globalThis as unknown as { __tendiesEdgar?: EdgarClient };

export function getEdgarClient(fetchFn?: FetchFn): EdgarClient {
  globalForEdgar.__tendiesEdgar ??= createEdgarClient(
    new EdgarQueue({ userAgent: getEnv().SEC_USER_AGENT, fetch: fetchFn }),
  );
  return globalForEdgar.__tendiesEdgar;
}
