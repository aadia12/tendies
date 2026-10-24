/**
 * Records EDGAR fixtures for the test tickers from live EDGAR (free, no key, but always through the
 * throttled queue with SEC_USER_AGENT). Responses are trimmed to what ingestion reads:
 *  - company_tickers.json -> test tickers only
 *  - submissions          -> forms we store, plus foreign-filer forms for the scope guard
 *  - companyfacts         -> tags present in metric_map
 *  - filing documents     -> the section source (latest 10-K, else 424B4 / S-1), gzipped
 *
 * Usage: pnpm record:edgar [--only=AAPL,NVDA]
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { EDGAR_URLS, padCik, recentFilings } from "../lib/providers/edgar/client";
import { edgarFixturePath } from "../lib/providers/edgar/fixtures";
import { EdgarQueue } from "../lib/providers/edgar/queue";
import { CompanyTickersSchema, SubmissionsSchema, type Submissions } from "../lib/providers/edgar/types";
import { FOREIGN_FORMS, STORED_FORMS, selectSectionSource } from "../lib/ingest/forms";

const ALL_TICKERS = ["AAPL", "NVDA", "GPRE", "SPCX", "JPM", "CDLR"];
/** Scope-guard ticker: ingestion stops after submissions, so nothing else is recorded. */
const SUBMISSIONS_ONLY = new Set(["CDLR"]);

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

function write(url: string, body: string) {
  const file = edgarFixturePath(url);
  mkdirSync(path.dirname(file), { recursive: true });
  const data = file.endsWith(".gz") ? gzipSync(body, { level: 9 }) : body;
  writeFileSync(file, data);
  console.log(`  wrote ${path.relative(process.cwd(), file)} (${(data.length / 1024).toFixed(0)} KB)`);
}

function mappedTags(): Set<string> {
  const dir = path.join("supabase", "migrations");
  const sql = readdirSync(dir)
    .filter((f) => f.includes("metric_map"))
    .map((f) => readFileSync(path.join(dir, f), "utf8"))
    .join("\n");
  return new Set([...sql.matchAll(/'((?:us-gaap|dei|ifrs-full):[A-Za-z0-9]+)'/g)].map((m) => m[1]!));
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

function trimFacts(raw: RawFacts, tags: Set<string>): RawFacts {
  const facts: Record<string, Record<string, unknown>> = {};
  for (const [ns, byTag] of Object.entries(raw.facts)) {
    for (const [tag, body] of Object.entries(byTag)) {
      if (!tags.has(`${ns}:${tag}`)) continue;
      (facts[ns] ??= {})[tag] = body;
    }
  }
  return { ...raw, facts };
}

async function main() {
  const tags = mappedTags();
  console.log(`metric_map tags: ${tags.size}`);

  const directory = CompanyTickersSchema.parse(await getJson(EDGAR_URLS.companyTickers));
  const wanted = Object.fromEntries(Object.entries(directory).filter(([, v]) => ALL_TICKERS.includes(v.ticker)));
  write(EDGAR_URLS.companyTickers, JSON.stringify(wanted));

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
