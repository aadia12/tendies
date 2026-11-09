import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listPeerSource } from "@/lib/comps/peer-sources";
import type { Db } from "@/lib/db/client";
import { readComps, type CompsData } from "@/lib/data/comps";
import { getTickerOverview } from "@/lib/data/get-ticker-overview";
import { buildComps, compsLockKey } from "@/lib/ingest/comps";
import { compsAnalysisDue, generateCompsAnalysis, readCompsAnalysis } from "@/lib/ingest/comps-analysis";
import { loadEventText, MAX_EVENT_TEXT_CHARS, parseExhibitNames } from "@/lib/ingest/event-text";
import { summarizeEvent } from "@/lib/ingest/event-summary";
import { ingestTicker } from "@/lib/ingest/ingest-ticker";
import { claimIngest, releaseIngest } from "@/lib/ingest/lock";
import { extractTenQMdna, htmlToLines } from "@/lib/ingest/sections";
import { usdToMicros } from "@/lib/llm/budget";
import { createLlmClient, type LlmClient, type LlmRequest, type LlmTransport } from "@/lib/llm/client";
import { compsAnalysisBasis, compsAnalysisInput, compsAnalyzable, compsPrompt } from "@/lib/llm/prompts/comps";
import { EVENT_PROMPT_VERSION, EVENT_SYSTEM } from "@/lib/llm/prompts/event";
import { FIXED_NOW, fixtureDeps } from "./helpers/deps";
import { countRows, createTestDb } from "./helpers/test-db";

const TICKERS = ["AAPL", "NVDA", "GPRE", "SPCX", "JPM"] as const;
const DAY = 24 * 60 * 60 * 1000;

const EVENT_JSON = JSON.stringify({ headline: "Results reported", summary: "The company reported results." });
const COMPS_JSON = JSON.stringify({ summary: "Trades at a premium to its peers. Investors may be willing to pay more because margins are higher." });
const REPLIES: Record<string, string> = {
  comps_analysis: COMPS_JSON,
  event_summary: EVENT_JSON,
  business_model: JSON.stringify({ description: "It makes things.\n\nIt sells them." }),
  business_metrics: JSON.stringify({ metrics: [] }),
};

/** A fake model: records every request, so tests can see what would have been sent and billed. */
function fakeLlm(db: Db, now: () => Date = () => FIXED_NOW, reply?: LlmTransport) {
  const requests: LlmRequest<unknown>[] = [];
  const transport: LlmTransport = async (req) => {
    requests.push(req);
    if (reply) return reply(req);
    return {
      text: REPLIES[req.purpose] ?? EVENT_JSON,
      stopReason: "end_turn",
      refusalCategory: null,
      model: req.tier === "deep" ? "claude-sonnet-5-5" : "claude-haiku-5-5",
      attempts: [{ model: req.tier === "deep" ? "claude-sonnet-5-5" : "claude-haiku-5-5", inputTokens: 1000, outputTokens: 100 }],
    };
  };
  const llm: LlmClient = createLlmClient({ db, transport, budgetMicros: usdToMicros(1), now });
  return { llm, requests };
}

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
  for (const t of TICKERS) await ingestTicker(t, fixtureDeps(db));
});
afterAll(async () => {
  await db.close();
});

async function latestEvent(ticker: string, type: string, form?: string) {
  const [row] = await db.query<{ id: string; accession_no: string; form: string; primary_document: string; cik: string }>(
    `select e.id, e.accession_no, f.form, f.primary_document, t.cik from events e
     join filings f using (accession_no) join tickers t on t.ticker = e.ticker
     where e.ticker = $1 and e.type = $2 and ($3::text is null or f.form = $3) order by e.date desc, e.accession_no desc limit 1`,
    [ticker, type, form ?? null],
  );
  return row!;
}
const asRef = (e: Awaited<ReturnType<typeof latestEvent>>) => ({ accessionNo: e.accession_no, form: e.form, primaryDocument: e.primary_document, cik: e.cik });

describe.each(TICKERS)("event text: %s", (ticker) => {
  it("reads the earnings release, exhibits included", async () => {
    const e = await latestEvent(ticker, "earnings");
    const source = await loadEventText(db, asRef(e), fixtureDeps(db).edgar);
    expect(source!.text).toContain("[Exhibit ");
    expect(source!.text.length).toBeGreaterThan(2_000);
    expect(source!.text.length).toBeLessThanOrEqual(MAX_EVENT_TEXT_CHARS);
  });

  it("reads the latest 10-Q's MD&A and Form 4", async () => {
    const q = await loadEventText(db, asRef(await latestEvent(ticker, "periodic_filing", "10-Q")), fixtureDeps(db).edgar);
    expect(q!.text.length).toBeGreaterThan(2_000);
    const form4 = await loadEventText(db, asRef(await latestEvent(ticker, "insider", "4")), fixtureDeps(db).edgar);
    expect(form4!.text.length).toBeGreaterThan(100);
  });
});

describe("parts of event text", () => {
  it("finds only EX-99 exhibits on the index page", () => {
    const html = `<table class="tableFile"><tr><th>Seq</th></tr>
      <tr><td>1</td><td>8-K</td><td><a href="/ix?doc=/x/a.htm">a.htm</a> iXBRL</td><td>8-K</td><td>1</td></tr>
      <tr><td>2</td><td>Release</td><td><a>pr.htm</a></td><td>EX-99.1</td><td>1</td></tr>
      <tr><td>3</td><td>Graphic</td><td><a>pic.jpg</a></td><td>EX-99.2</td><td>1</td></tr>
      <tr><td>4</td><td>Consent</td><td><a>c.htm</a></td><td>EX-23.1</td><td>1</td></tr></table>`;
    expect(parseExhibitNames(html)).toEqual(["pr.htm"]);
  });

  it("flags text cut at the cap, so the page can say so", async () => {
    const long = `<p>${"Long filing text. ".repeat(10_000)}</p>`;
    const edgar = { ...fixtureDeps(db).edgar, getFilingDocument: async () => ({ data: long, etag: null, url: "x" }) };
    const source = await loadEventText(db, { accessionNo: "0-0-0", form: "4", primaryDocument: "x.xml", cik: "1" }, edgar);
    expect(source).toMatchObject({ partial: true });
    expect(source!.text).toHaveLength(MAX_EVENT_TEXT_CHARS);
  });

  it("takes MD&A from the long Part I Item 2, not Part II's short one", () => {
    const body = "Revenue increased. ".repeat(200);
    const lines = htmlToLines(`<p>Item 1. Financial Statements</p><p>x</p><p>Item 2. Management's Discussion</p><p>${body}</p><p>Item 3. Market Risk</p><p>y</p><p>Item 2. Unregistered Sales</p><p>None.</p><p>Item 5. Other</p>`);
    expect(extractTenQMdna(lines)!.text).toContain("Revenue increased.");
  });
});

describe("summarizeEvent", () => {
  beforeEach(async () => {
    await db.query("update events set summary_id = null");
    await db.query("update earnings set summary_id = null");
    await db.query("delete from ai_summaries where kind in ('event', 'earnings')");
    await db.query("delete from llm_calls");
    await db.query("delete from refresh_log where key like 'ai-event:%'");
  });

  it("writes a summary on first open with Haiku and stores what the spec requires", async () => {
    const { llm, requests } = fakeLlm(db);
    const e = await latestEvent("AAPL", "earnings");
    const result = await summarizeEvent(e.id, { db, edgar: fixtureDeps(db).edgar, llm, now: () => FIXED_NOW });
    expect(result).toMatchObject({ status: "ready", summary: { headline: "Results reported", partial: false } });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ tier: "fast", system: EVENT_SYSTEM });
    expect(requests[0]!.prompt).toContain("<filing>");

    const [row] = await db.query<{ kind: string; model: string; prompt_version: string; input_hash: string }>(
      "select kind, model, prompt_version, input_hash from ai_summaries s join events e on e.summary_id = s.id where e.id = $1",
      [e.id],
    );
    expect(row).toMatchObject({ kind: "earnings", model: "claude-haiku-5-5", prompt_version: EVENT_PROMPT_VERSION });
    expect(row!.input_hash).toHaveLength(64);
    expect(await countRows(db, "earnings", "ticker = 'AAPL' and summary_id is not null")).toBe(1);
  });

  it("a second open serves the saved copy: no EDGAR calls, no credits", async () => {
    const { llm, requests } = fakeLlm(db);
    const deps = fixtureDeps(db);
    const e = await latestEvent("AAPL", "earnings");
    await summarizeEvent(e.id, { db, edgar: deps.edgar, llm, now: () => FIXED_NOW });
    const edgarCalls = deps.edgarRequests.length;
    const again = await summarizeEvent(e.id, { db, edgar: deps.edgar, llm, now: () => FIXED_NOW });
    expect(again.status).toBe("ready");
    expect(requests).toHaveLength(1);
    expect(deps.edgarRequests).toHaveLength(edgarCalls);
  });

  it("a summary from an older prompt is rewritten once", async () => {
    const { llm, requests } = fakeLlm(db);
    const e = await latestEvent("AAPL", "earnings");
    await summarizeEvent(e.id, { db, edgar: fixtureDeps(db).edgar, llm, now: () => FIXED_NOW });
    await db.query("update ai_summaries set prompt_version = 'event-1' where kind = 'earnings'");
    await db.query("update llm_calls set prompt_version = 'event-1'");
    await summarizeEvent(e.id, { db, edgar: fixtureDeps(db).edgar, llm, now: () => FIXED_NOW });
    await summarizeEvent(e.id, { db, edgar: fixtureDeps(db).edgar, llm, now: () => FIXED_NOW });
    expect(requests).toHaveLength(2);
  });

  it("two opens at once spend once", async () => {
    const { llm, requests } = fakeLlm(db);
    const e = await latestEvent("NVDA", "earnings");
    const results = await Promise.all([1, 2].map(() => summarizeEvent(e.id, { db, edgar: fixtureDeps(db).edgar, llm, now: () => FIXED_NOW })));
    expect(results.map((r) => r.status).sort()).toEqual(["busy", "ready"]);
    expect(requests).toHaveLength(1);
  });

  it("a failed call isn't retried for a day, since it may have been billed", async () => {
    const refusal: LlmTransport = async () => ({ text: "", stopReason: "refusal", refusalCategory: "general_harms", model: "claude-haiku-5-5", attempts: [{ model: "claude-haiku-5-5", inputTokens: 10, outputTokens: 0 }] });
    const e = await latestEvent("GPRE", "earnings");
    const edgar = fixtureDeps(db).edgar;

    const first = fakeLlm(db, () => FIXED_NOW, refusal);
    expect((await summarizeEvent(e.id, { db, edgar, llm: first.llm, now: () => FIXED_NOW })).status).toBe("unavailable");
    expect(first.requests).toHaveLength(1);

    const soon = new Date(FIXED_NOW.getTime() + DAY / 2);
    const second = fakeLlm(db, () => soon);
    expect((await summarizeEvent(e.id, { db, edgar, llm: second.llm, now: () => soon })).status).toBe("unavailable");
    expect(second.requests).toHaveLength(0);

    const later = new Date(FIXED_NOW.getTime() + 2 * DAY);
    const third = fakeLlm(db, () => later);
    expect((await summarizeEvent(e.id, { db, edgar, llm: third.llm, now: () => later })).status).toBe("ready");
  });

  it("re-ingesting a ticker keeps its summaries", async () => {
    const { llm } = fakeLlm(db);
    const e = await latestEvent("AAPL", "earnings");
    await summarizeEvent(e.id, { db, edgar: fixtureDeps(db).edgar, llm, now: () => FIXED_NOW });
    await ingestTicker("AAPL", fixtureDeps(db));
    expect(await countRows(db, "events", "id = $1 and summary_id is not null", [e.id])).toBe(1);
  });

  it("an unknown event is not found", async () => {
    const { llm } = fakeLlm(db);
    expect(await summarizeEvent("00000000-0000-0000-0000-000000000000", { db, edgar: fixtureDeps(db).edgar, llm })).toEqual({ status: "not_found" });
  });
});

describe("comps analysis", () => {
  const COMPANY = { name: "Apple Inc.", isBank: false };
  let comps: CompsData;

  beforeAll(async () => {
    await buildComps("AAPL", { ...fixtureDeps(db), peerSource: listPeerSource("manual", () => ["NVDA", "GPRE", "JPM"].map((t) => ({ ticker: t, name: t, rationale: `why ${t}` }))) });
    comps = (await readComps(db, "AAPL", COMPANY.name, COMPANY.isBank))!;
  });
  beforeEach(async () => {
    await db.query("delete from ai_summaries where kind = 'comps'");
    await db.query("delete from llm_calls");
  });

  it("is written once with Sonnet from the table's figures, then not again", async () => {
    const { llm, requests } = fakeLlm(db);
    expect(await generateCompsAnalysis("AAPL", COMPANY, { db, llm, now: () => FIXED_NOW })).toBe("generated");
    expect(requests[0]).toMatchObject({ tier: "deep" });
    const sent = JSON.parse(requests[0]!.prompt);
    expect(sent).toMatchObject({ ticker: "AAPL", lead_measure: { name: expect.any(String) }, comparisons: expect.any(Array) });
    // About the company only: no peer-by-peer figures to explain it away with.
    expect(requests[0]!.prompt).not.toContain("NVDA");
    expect(await readCompsAnalysis(db, "AAPL")).toMatchObject({ summary: expect.stringContaining("premium") });

    expect(await generateCompsAnalysis("AAPL", COMPANY, { db, llm, now: () => FIXED_NOW })).toBe("skipped");
    expect(requests).toHaveLength(1);
  });

  it("follows the spec's refresh rules", async () => {
    const { llm } = fakeLlm(db);
    await generateCompsAnalysis("AAPL", COMPANY, { db, llm, now: () => FIXED_NOW });
    const inFiveDays = new Date(FIXED_NOW.getTime() + 5 * DAY);
    const inEightDays = new Date(FIXED_NOW.getTime() + 8 * DAY);
    const moved: CompsData = { ...comps, target: { ...comps.target, pe: (comps.target.pe ?? 10) * 1.5 } };

    expect(await compsAnalysisDue(db, "AAPL", moved, inFiveDays)).toBe(false); // figures moved, under 7 days
    expect(await compsAnalysisDue(db, "AAPL", comps, inEightDays)).toBe(false); // over 7 days, same input_hash
    expect(await compsAnalysisDue(db, "AAPL", moved, inEightDays)).toBe(true); // over 7 days, figures moved

    const newFiling: CompsData = { ...comps, target: { ...comps.target, ttmEnd: "2099-01-01" } };
    expect(compsAnalysisBasis(newFiling)).not.toBe(compsAnalysisBasis(comps));
    expect(await compsAnalysisDue(db, "AAPL", newFiling, inFiveDays)).toBe(true); // a new filing doesn't wait
  });

  it("a failure holds off retries for a day", async () => {
    const truncated: LlmTransport = async () => ({ text: '{"su', stopReason: "max_tokens", refusalCategory: null, model: "claude-sonnet-5-5", attempts: [{ model: "claude-sonnet-5-5", inputTokens: 10, outputTokens: 10 }] });
    const { llm } = fakeLlm(db, () => FIXED_NOW, truncated);
    await expect(generateCompsAnalysis("AAPL", COMPANY, { db, llm, now: () => FIXED_NOW })).rejects.toMatchObject({ code: "truncated" });
    expect(await compsAnalysisDue(db, "AAPL", comps, new Date(FIXED_NOW.getTime() + DAY / 2))).toBe(false);
    expect(await compsAnalysisDue(db, "AAPL", comps, new Date(FIXED_NOW.getTime() + 2 * DAY))).toBe(true);
  });

  it("only sends rounded figures, so prompts are compact and tiny moves don't matter", () => {
    const prompt = compsPrompt(compsAnalysisInput(comps));
    expect(prompt).not.toMatch(/\d\.\d{4,}/);
    const nudged: CompsData = { ...comps, target: { ...comps.target, pe: comps.target.pe! * 1.0001 } };
    expect(compsPrompt(compsAnalysisInput(nudged))).toBe(prompt);
  });

  it("a table with only market caps isn't analyzed (a recent IPO like SPCX)", () => {
    const bare = { ...comps.target, evSales: null, evEbitda: null, pe: null, grossMargin: null, operatingMargin: null, revenueGrowth: null };
    expect(compsAnalyzable({ ...comps, target: bare })).toBe(false);
    expect(compsAnalyzable(comps)).toBe(true);
  });

  it("a page poll during a running build doesn't write an analysis from mid-build figures", async () => {
    const { llm, requests } = fakeLlm(db);
    const source = listPeerSource("manual", () => ["NVDA", "GPRE"].map((t) => ({ ticker: t, name: t, rationale: `why ${t}` }))); // differs from the stored set, so a build is due
    const tasks: (() => Promise<unknown>)[] = [];
    await claimIngest(db, compsLockKey("AAPL"), FIXED_NOW); // another request's build is running
    try {
      await getTickerOverview("AAPL", { ...fixtureDeps(db), peerSource: source, llm, schedule: (t) => void tasks.push(t) });
      for (const t of tasks) await t();
      expect(requests.filter((r) => r.purpose === "comps_analysis")).toHaveLength(0);
    } finally {
      await releaseIngest(db, compsLockKey("AAPL"), FIXED_NOW, { status: "ok" });
    }
  });

  it("waits for the ticker's own refresh before writing, so a new filing can't cause a second call", async () => {
    const stale = new Date(FIXED_NOW.getTime() + 3 * DAY); // past the 24-hour filings threshold
    const { llm, requests } = fakeLlm(db, () => stale);
    const source = listPeerSource("manual", () => ["NVDA", "GPRE", "JPM"].map((t) => ({ ticker: t, name: t, rationale: `why ${t}` })));
    const tasks: (() => Promise<unknown>)[] = [];
    const overview = await getTickerOverview("AAPL", { ...fixtureDeps(db, stale), peerSource: source, llm, schedule: (t) => void tasks.push(t) });
    expect(overview.status).toBe("stale-refreshing");
    expect(tasks.length).toBeGreaterThanOrEqual(2);

    const [refresh, ...aiTasks] = tasks;
    let aiFinished = false;
    const ai = Promise.all(aiTasks.map((t) => t())).then(() => (aiFinished = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(aiFinished).toBe(false); // held until the refresh task settles
    expect(requests).toHaveLength(0);
    await refresh!();
    await ai;
    expect(requests.filter((r) => r.purpose === "comps_analysis")).toHaveLength(1);
  });

  it("the page shows pending, then the analysis, and never builds it with AI off", async () => {
    const { llm, requests } = fakeLlm(db);
    const source = listPeerSource("manual", () => ["NVDA", "GPRE", "JPM"].map((t) => ({ ticker: t, name: t, rationale: `why ${t}` })));
    const tasks: (() => Promise<unknown>)[] = [];
    const base = { ...fixtureDeps(db), peerSource: source, schedule: (t: () => Promise<unknown>) => void tasks.push(t) };

    const off = await getTickerOverview("AAPL", base);
    expect(off.status !== "not_found" && off.status !== "unsupported" && off.comps).toMatchObject({ status: "ready", analysis: { status: "unavailable" } });
    expect(requests).toHaveLength(0);

    const first = await getTickerOverview("AAPL", { ...base, llm });
    expect(first.status !== "not_found" && first.status !== "unsupported" && first.comps).toMatchObject({ analysis: { status: "pending" } });
    for (const t of tasks) await t();
    expect(requests.filter((r) => r.purpose === "comps_analysis")).toHaveLength(1);

    const second = await getTickerOverview("AAPL", { ...base, llm });
    expect(second.status !== "not_found" && second.status !== "unsupported" && second.comps).toMatchObject({ analysis: { status: "ready" } });
  });
});
