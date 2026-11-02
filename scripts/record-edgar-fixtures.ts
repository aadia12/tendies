/**
 * Records EDGAR fixtures for the test tickers from live EDGAR (free, no key, but always through the
 * throttled queue with SEC_USER_AGENT). Responses are trimmed to what ingestion reads:
 *  - company_tickers.json -> test tickers only
 *  - submissions          -> forms we store, plus foreign-filer forms for the scope guard
 *  - companyfacts         -> tags present in metric_map
 *  - filing documents     -> the section source (latest 10-K, else 424B4 / S-1), gzipped
 *
 * Comps peers (--peers) get only what a peer ingest reads: submissions and companyfacts, the
 * latter trimmed further to comps metrics from 2022 on. Both are gzipped (.json.gz). Peer mode
 * leaves the test tickers' fixtures untouched, so their tests don't shift under new filings.
 *
 * Usage: pnpm record:edgar [--only=AAPL,NVDA] | --peers | --event-docs
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { MANUAL_PEER_SETS } from "../lib/comps/manual-peers";
import { EDGAR_URLS, padCik, recentFilings } from "../lib/providers/edgar/client";
import { edgarFixturePath } from "../lib/providers/edgar/fixtures";
import { EdgarQueue } from "../lib/providers/edgar/queue";
import { CompanyTickersSchema, SubmissionsSchema, type Submissions } from "../lib/providers/edgar/types";
import { parseExhibitNames } from "../lib/ingest/event-text";
import { EARNINGS_ITEM, FOREIGN_FORMS, STORED_FORMS, selectSectionSource } from "../lib/ingest/forms";

const ALL_TICKERS = ["AAPL", "NVDA", "GPRE", "SPCX", "JPM", "CDLR"];
/** Scope-guard ticker: ingestion stops after submissions, so nothing else is recorded. */
const SUBMISSIONS_ONLY = new Set(["CDLR"]);
const PEERS = [...new Set(Object.values(MANUAL_PEER_SETS).flatMap((set) => set.map((p) => p.ticker)))];
/** Metrics lib/comps/multiples reads (plus total_net_revenue, which feeds bank revenue). */
const COMPS_METRICS = new Set([
  "revenue", "total_net_revenue", "eps_diluted", "gross_profit", "cost_of_revenue", "operating_income", "net_income",
  "net_income_to_common", "shares_diluted_weighted", "shares_outstanding", "long_term_debt", "depreciation_amortization", "depreciation", "amortization_intangibles",
  "cash_and_equivalents", "short_term_investments", "stockholders_equity", "preferred_equity",
]);
const PEER_FACTS_FROM = "2022-01-01";

try {
  process.loadEnvFile(".env.local");
} catch {
  // env may already be set
}
const userAgent = process.env.SEC_USER_AGENT;
if (!userAgent) throw new Error("SEC_USER_AGENT is not set");

const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const tickers = onlyArg ? onlyArg.slice("--only=".length).toUpperCase().split(",") : ALL_TICKERS;

const queue = new EdgarQueue({ userAgent });

async function getJson(url: string): Promise<unknown> {
  const res = await queue.request(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  return res.json();
}

function write(url: string, body: string, gzipJson = false) {
  let file = edgarFixturePath(url);
  if (gzipJson && file.endsWith(".json")) file += ".gz";
  mkdirSync(path.dirname(file), { recursive: true });
  const data = file.endsWith(".gz") ? gzipSync(body, { level: 9 }) : body;
  writeFileSync(file, data);
  console.log(`  wrote ${path.relative(process.cwd(), file)} (${(data.length / 1024).toFixed(0)} KB)`);
}

/** metric_map tags, optionally limited to some metrics. Seed rows read `('ns:Tag', 'metric', ...`. */
function mappedTags(metrics?: Set<string>): Set<string> {
  const dir = path.join("supabase", "migrations");
  const sql = readdirSync(dir)
    .filter((f) => f.includes("metric_map"))
    .map((f) => readFileSync(path.join(dir, f), "utf8"))
    .join("\n");
  const pairs = [...sql.matchAll(/'((?:us-gaap|dei|ifrs-full):[A-Za-z0-9]+)',\s*'([a-z_]+)'/g)];
  return new Set(pairs.filter((m) => !metrics || metrics.has(m[2]!)).map((m) => m[1]!));
}

function trimSubmissions(sub: Submissions): Submissions {
  const r = sub.filings.recent;
  const keep = r.form.map((f) => STORED_FORMS.has(f) || FOREIGN_FORMS.has(f));
  const pick = <T>(arr: T[]) => arr.filter((_, i) => keep[i]);
  return {
    ...sub,
    filings: {
      ...sub.filings,
      recent: {
        accessionNumber: pick(r.accessionNumber),
        filingDate: pick(r.filingDate),
        reportDate: pick(r.reportDate),
        acceptanceDateTime: pick(r.acceptanceDateTime),
        form: pick(r.form),
        items: pick(r.items),
        primaryDocument: pick(r.primaryDocument),
      },
    },
  };
}

type RawFacts = { facts: Record<string, Record<string, unknown>> } & Record<string, unknown>;

type TagBody = { units: Record<string, { end: string }[]> } & Record<string, unknown>;

function trimFacts(raw: RawFacts, tags: Set<string>, fromEnd?: string): RawFacts {
  const facts: Record<string, Record<string, unknown>> = {};
  for (const [ns, byTag] of Object.entries(raw.facts)) {
    for (const [tag, body] of Object.entries(byTag)) {
      if (!tags.has(`${ns}:${tag}`)) continue;
      const b = body as TagBody;
      const units = fromEnd
        ? Object.fromEntries(Object.entries(b.units).map(([u, list]) => [u, list.filter((f) => f.end >= fromEnd)]))
        : b.units;
      (facts[ns] ??= {})[tag] = { ...b, units };
    }
  }
  return { ...raw, facts };
}

async function recordPeers(directory: ReturnType<typeof CompanyTickersSchema.parse>) {
  const tags = mappedTags(COMPS_METRICS);
  console.log(`comps tags: ${tags.size}; peers: ${PEERS.join(", ")}`);
  for (const ticker of PEERS) {
    const entry = Object.values(directory).find((v) => v.ticker === ticker);
    if (!entry) throw new Error(`${ticker} not in company_tickers.json`);
    const cik = padCik(entry.cik_str);
    console.log(`${ticker} (CIK ${cik})`);
    const sub = trimSubmissions(SubmissionsSchema.parse(await getJson(EDGAR_URLS.submissions(cik))));
    write(EDGAR_URLS.submissions(cik), JSON.stringify(sub), true);
    const facts = trimFacts((await getJson(EDGAR_URLS.companyFacts(cik))) as RawFacts, tags, PEER_FACTS_FROM);
    write(EDGAR_URLS.companyFacts(cik), JSON.stringify(facts), true);
  }
}

/**
 * Filings behind AI event summaries, chosen from the submissions fixtures already on disk so they
 * stay in step: the latest earnings 8-K (index page, body, EX-99 exhibits), 10-Q, and Form 4.
 */
async function recordEventDocs() {
  const directory = JSON.parse(readFileSync(edgarFixturePath(EDGAR_URLS.companyTickers), "utf8")) as ReturnType<typeof CompanyTickersSchema.parse>;
  const getDoc = async (url: string) => {
    const res = await queue.request(url);
    if (!res.ok) throw new Error(`${res.status} for ${url}`);
    const body = await res.text();
    write(url, body);
    return body;
  };
  for (const ticker of ALL_TICKERS.filter((t) => !SUBMISSIONS_ONLY.has(t))) {
    const entry = Object.values(directory).find((v) => v.ticker === ticker)!;
    const cik = padCik(entry.cik_str);
    console.log(`${ticker} (CIK ${cik})`);
    const sub = SubmissionsSchema.parse(JSON.parse(readFileSync(edgarFixturePath(EDGAR_URLS.submissions(cik)), "utf8")));
    const filings = recentFilings(sub);
    const earnings = filings.find((f) => f.form === "8-K" && f.items.includes(EARNINGS_ITEM));
    if (earnings) {
      const index = await getDoc(EDGAR_URLS.document(cik, earnings.accessionNo, `${earnings.accessionNo}-index.htm`));
      await getDoc(EDGAR_URLS.document(cik, earnings.accessionNo, earnings.primaryDocument));
      for (const name of parseExhibitNames(index)) await getDoc(EDGAR_URLS.document(cik, earnings.accessionNo, name));
    }
    for (const form of ["10-Q", "4"]) {
      const f = filings.find((x) => x.form === form);
      if (f) await getDoc(EDGAR_URLS.document(cik, f.accessionNo, f.primaryDocument));
    }
  }
}

async function main() {
  if (process.argv.includes("--event-docs")) return recordEventDocs();
  const directory = CompanyTickersSchema.parse(await getJson(EDGAR_URLS.companyTickers));
  const wanted = Object.fromEntries(
    Object.entries(directory).filter(([, v]) => ALL_TICKERS.includes(v.ticker) || PEERS.includes(v.ticker)),
  );
  write(EDGAR_URLS.companyTickers, JSON.stringify(wanted));
  if (process.argv.includes("--peers")) return recordPeers(directory);

  const tags = mappedTags();
  console.log(`metric_map tags: ${tags.size}`);
  for (const ticker of tickers) {
    const entry = Object.values(wanted).find((v) => v.ticker === ticker);
    if (!entry) throw new Error(`${ticker} not in company_tickers.json`);
    const cik = padCik(entry.cik_str);
    console.log(`${ticker} (CIK ${cik})`);

    const sub = trimSubmissions(SubmissionsSchema.parse(await getJson(EDGAR_URLS.submissions(cik))));
    write(EDGAR_URLS.submissions(cik), JSON.stringify(sub));
    if (SUBMISSIONS_ONLY.has(ticker)) continue;

    const facts = trimFacts((await getJson(EDGAR_URLS.companyFacts(cik))) as RawFacts, tags);
    write(EDGAR_URLS.companyFacts(cik), JSON.stringify(facts));

    const source = selectSectionSource(recentFilings(sub));
    if (!source) {
      console.log("  no section source");
      continue;
    }
    const url = EDGAR_URLS.document(cik, source.filing.accessionNo, source.filing.primaryDocument);
    const res = await queue.request(url);
    if (!res.ok) throw new Error(`${res.status} for ${url}`);
    console.log(`  section source: ${source.filing.form} ${source.filing.accessionNo} filed ${source.filing.filingDate}`);
    write(url, await res.text());
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
