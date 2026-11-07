import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allocateSeats, fillSeats } from "@/lib/comps/allocate";
import { namesMatch } from "@/lib/comps/names";
import { manualPeerSource, type PeerSource } from "@/lib/comps/peer-sources";
import type { Db } from "@/lib/db/client";
import { compsNeedsBuild, readCompSet, readComps } from "@/lib/data/comps";
import { readReport } from "@/lib/data/report";
import { reportToMarkdown } from "@/lib/export/markdown";
import { buildComps } from "@/lib/ingest/comps";
import { ingestTicker } from "@/lib/ingest/ingest-ticker";
import { createLlmPeerSource, PEER_SEATS } from "@/lib/ingest/peer-picker";
import { usdToMicros } from "@/lib/llm/budget";
import { createLlmClient, type LlmRequest, type LlmTransport } from "@/lib/llm/client";
import { PEERS_PROMPT_VERSION, type PeerPickContent } from "@/lib/llm/prompts/peers";
import { FIXED_NOW, fixtureDeps } from "./helpers/deps";
import { createTestDb } from "./helpers/test-db";

const DAY = 24 * 60 * 60 * 1000;

describe("allocateSeats", () => {
  it("shares seats by revenue, with a seat for every line of at least 5%", () => {
    expect(allocateSeats([55, 20, 15, 10], 6)).toEqual([3, 1, 1, 1]);
    expect(allocateSeats([55, 30, 8, 7], 6)).toEqual([3, 1, 1, 1]);
    expect(allocateSeats([55, 30, 8, 7], PEER_SEATS)).toEqual([3, 2, 1, 1]);
    expect(allocateSeats([60, 30, 10], 6)).toEqual([3, 2, 1]);
  });

  it("one business gets every seat", () => {
    expect(allocateSeats([100], PEER_SEATS)).toEqual([7]);
  });

  it("lines under 5% only get seats that are left over, and the smallest give way when seats run short", () => {
    expect(allocateSeats([96, 3, 1], 6)).toEqual([6, 0, 0]);
    expect(allocateSeats([85, 10, 5], 6)).toEqual([5, 1, 0]);
  });

  it("more big lines than seats: the biggest keep theirs", () => {
    expect(allocateSeats([20, 20, 15, 15, 15, 15], 4)).toEqual([1, 1, 1, 1, 0, 0]);
  });

  it("no usable shares: spread evenly", () => {
    expect(allocateSeats([0, 0, 0], 6)).toEqual([2, 2, 2]);
  });
});

describe("fillSeats", () => {
  it("keeps each line's first acceptable candidates and checks each candidate once", async () => {
    const checked: string[] = [];
    const ok = new Set(["A1", "A3", "B1", "B2", "C1"]);
    const out = await fillSeats(
      [
        { seats: 2, share: 60, candidates: ["A1", "A2", "A3", "A4"] },
        { seats: 1, share: 30, candidates: ["B1", "B2"] },
        { seats: 1, share: 10, candidates: ["C1"] },
      ],
      async (c) => (checked.push(c), ok.has(c)),
    );
    expect(out).toEqual([["A1", "A3"], ["B1"], ["C1"]]);
    expect(checked).toEqual(["A1", "A2", "A3", "B1", "C1"]);
  });

  it("a seat a line can't fill goes to the line least covered for its share", async () => {
    const out = await fillSeats(
      [
        { seats: 3, share: 50, candidates: ["A1", "A2", "A3", "A4"] },
        { seats: 2, share: 40, candidates: ["B1", "B2", "B3"] },
        { seats: 1, share: 10, candidates: ["C1"] },
      ],
      async (c) => c !== "C1",
    );
    // C's seat: A has 3 of its 3.0 quota, B 2 of 2.4, so B gets it.
    expect(out).toEqual([["A1", "A2", "A3"], ["B1", "B2", "B3"], []]);
  });
});

describe("namesMatch", () => {
  it.each([
    ["Meta Platforms", "Meta Platforms, Inc."],
    ["AMD", "ADVANCED MICRO DEVICES INC"],
    ["ExxonMobil", "EXXON MOBIL CORP"],
    ["Wells Fargo", "WELLS FARGO & COMPANY/MN"],
    ["AT&T", "AT&T INC."],
    ["Space Exploration Technologies", "Space Exploration Technologies Corp."],
  ])("%s = %s", (given, filed) => expect(namesMatch(given, filed)).toBe(true));

  it.each([
    ["Goldman Sachs", "JPMORGAN CHASE & CO"],
    ["Google", "Alphabet Inc."],
  ])("%s != %s", (given, filed) => expect(namesMatch(given, filed)).toBe(false));
});

/** AAPL as a three-line business, with peers drawn from the fixture tickers plus deliberate bad picks. */
const AAPL_PICK: PeerPickContent = {
  business_lines: [
    {
      name: "Phones",
      revenue_share_pct: 60,
      basis: "reported",
      description: "iPhones for consumers.",
      peers: [
        { ticker: "NVDA", name: "NVIDIA Corp", rationale: "why NVDA" },
        { ticker: "ZZZZZ", name: "Made Up Inc", rationale: "not real" },
        { ticker: "CDLR", name: "Cadeler", rationale: "foreign filer" },
      ],
    },
    {
      name: "Services",
      revenue_share_pct: 30,
      basis: "estimated",
      description: "Apps and subscriptions.",
      peers: [
        { ticker: "JPM", name: "Goldman Sachs", rationale: "wrong company for this ticker" },
        { ticker: "GPRE", name: "Green Plains", rationale: "why GPRE" },
      ],
    },
    {
      name: "Wearables",
      revenue_share_pct: 10,
      basis: "reported",
      description: "Watches and earbuds.",
      peers: [
        { ticker: "AAPL", name: "Apple", rationale: "itself" },
        { ticker: "NVDA", name: "NVIDIA Corp", rationale: "named for a second line" },
        { ticker: "SPCX", name: "Space Exploration Technologies", rationale: "why SPCX" },
      ],
    },
  ],
  other_competitors: [
    { name: "Samsung Electronics", home: "South Korea", reason: "foreign" },
    { name: "Xiaomi", home: "China", reason: "foreign" },
  ],
};

function fakeLlm(db: Db, opts: { now?: () => Date; reply?: string; budgetUsd?: number } = {}) {
  const requests: LlmRequest<unknown>[] = [];
  const transport: LlmTransport = async (req) => {
    requests.push(req);
    return {
      text: opts.reply ?? JSON.stringify(AAPL_PICK),
      stopReason: "end_turn",
      refusalCategory: null,
      model: "claude-sonnet-5-5",
      attempts: [{ model: "claude-sonnet-5-5", inputTokens: 8000, outputTokens: 1500 }],
    };
  };
  const llm = createLlmClient({ db, transport, budgetMicros: usdToMicros(opts.budgetUsd ?? 1), now: opts.now ?? (() => FIXED_NOW) });
  return { llm, requests };
}

const subjectFor = async (db: Db, ticker: string) => {
  const [t] = await db.query<{ name: string; sic_code: string | null; is_bank: boolean }>("select name, sic_code, is_bank from tickers where ticker = $1", [ticker]);
  return { ticker, name: t!.name, sicCode: t!.sic_code, isBank: t!.is_bank };
};

let db: Db;
let ai: ReturnType<typeof fakeLlm>;
let source: PeerSource;
let first: Awaited<ReturnType<typeof buildComps>>;
beforeAll(async () => {
  db = await createTestDb();
  await ingestTicker("AAPL", fixtureDeps(db));
  await ingestTicker("JPM", fixtureDeps(db));
  ai = fakeLlm(db);
  source = createLlmPeerSource({ db, llm: ai.llm, now: () => FIXED_NOW });
  first = await buildComps("AAPL", { ...fixtureDeps(db), peerSource: source });
});
afterAll(async () => {
  await db.close();
});

describe("AI peer picker", () => {
  it("makes one Sonnet call from the latest 10-K, with the company's size", () => {
    expect(ai.requests).toHaveLength(1);
    const req = ai.requests[0]!;
    expect(req).toMatchObject({ purpose: "peers", ticker: "AAPL", tier: "deep", promptVersion: PEERS_PROMPT_VERSION });
    expect(req.prompt).toContain("<business>");
    expect(req.prompt).toMatch(/"market_cap_usd_billions":\d/);
  });

  it("fills each line's seats with valid peers and drops bad, foreign, mismatched, and self picks", () => {
    expect(first).toMatchObject({ status: "ok", peers: ["NVDA", "GPRE", "SPCX"] });
    if (first.status !== "ok") return;
    expect(first.dropped.map((d) => d.ticker)).toEqual(["ZZZZZ", "CDLR", "JPM", "AAPL"]);
    expect(first.dropped.find((d) => d.ticker === "JPM")!.reason).toMatch(/^named "Goldman Sachs", but JPM is /);
  });

  it("stores the pick with its model, prompt version, and input hash, and the comp set with its lines", async () => {
    const [pick] = await db.query<{ model: string; prompt_version: string; input_hash: string; generated_at: string }>(
      "select model, prompt_version, input_hash, generated_at from ai_summaries where ticker = 'AAPL' and kind = 'peers'",
    );
    expect(pick).toMatchObject({ model: "claude-sonnet-5-5", prompt_version: PEERS_PROMPT_VERSION });
    expect(pick!.input_hash).toMatch(/^[0-9a-f]{64}$/);

    const set = (await readCompSet(db, "AAPL"))!;
    expect(set.method).toBe("llm");
    expect(set.chosen_at).toBe(pick!.generated_at);
    expect(set.other_competitors.map((c) => c.name)).toEqual(["Samsung Electronics", "Xiaomi"]);
    expect(set.business_lines.map((l) => [l.name, l.sharePct, l.basis, l.seats])).toEqual([
      ["Phones", 60, "reported", 4],
      ["Services", 30, "estimated", 2],
      ["Wearables", 10, "reported", 1],
    ]);
    expect(set.peer_details.map((p) => [p.ticker, p.line])).toEqual([["NVDA", "Phones"], ["GPRE", "Services"], ["SPCX", "Wearables"]]);
    // Named for two lines: listed once, and the second line points back to it.
    expect(set.peer_details[0]!.alsoLines).toEqual(["Wearables"]);
  });

  it("the comps table carries the lines for the page and export", async () => {
    const comps = (await readComps(db, "AAPL", "Apple Inc.", false))!;
    expect(comps.lines.map((l) => l.name)).toEqual(["Phones", "Services", "Wearables"]);
    expect(comps.peers.map((p) => p.line)).toEqual(["Phones", "Services", "Wearables"]);
  });

  it("the Markdown export groups peers by line, with the AI note", async () => {
    const md = reportToMarkdown((await readReport(db, "AAPL", FIXED_NOW))!);
    expect(md).toContain("**Phones, about 60% of revenue**\n- NVDA: why NVDA");
    expect(md).toContain("**Services, roughly 30% of revenue**\n- GPRE: why GPRE");
    expect(md).toContain("- SPCX: why SPCX\n- NVDA, listed above.");
    expect(md).toContain("Also competes with Samsung Electronics (South Korea) and Xiaomi (China), which don't report to the SEC, so they aren't in the table.");
    expect(md).toContain("*Peers chosen by AI from the company's latest annual report, matched to its mix of businesses, as of Oct 24, 2026.*");
  });

  it("page reads never call the AI: the stored set is current", async () => {
    const subject = await subjectFor(db, "AAPL");
    for (let i = 0; i < 3; i++) expect(await source.status(subject, await readCompSet(db, "AAPL"), FIXED_NOW)).toEqual({ covered: true, changed: false });
    expect((await compsNeedsBuild(db, "AAPL", subject, source, FIXED_NOW)).needed).toBe(false);
    expect(ai.requests).toHaveLength(1);
  });

  it("a rebuild within 90 days reuses the stored pick", async () => {
    const again = await buildComps("AAPL", { ...fixtureDeps(db), peerSource: source });
    expect(again).toMatchObject({ status: "ok", peers: ["NVDA", "GPRE", "SPCX"] });
    expect(ai.requests).toHaveLength(1);
  });

  it("re-picks after 90 days", async () => {
    const later = new Date(FIXED_NOW.getTime() + 91 * DAY);
    const subject = await subjectFor(db, "AAPL");
    expect(await source.status(subject, await readCompSet(db, "AAPL"), later)).toEqual({ covered: true, changed: true });
  });

  it("re-picks when the prompt changes", async () => {
    // As if the stored pick came from an older prompt: its call and its summary both say so.
    await db.query("update ai_summaries set prompt_version = 'peers-0' where ticker = 'AAPL' and kind = 'peers'");
    await db.query("update llm_calls set prompt_version = 'peers-0' where ticker = 'AAPL' and purpose = 'peers'");
    try {
      expect((await source.status(await subjectFor(db, "AAPL"), await readCompSet(db, "AAPL"), FIXED_NOW)).changed).toBe(true);
    } finally {
      await db.query(`update ai_summaries set prompt_version = '${PEERS_PROMPT_VERSION}' where ticker = 'AAPL' and kind = 'peers'`);
      await db.query(`update llm_calls set prompt_version = '${PEERS_PROMPT_VERSION}' where ticker = 'AAPL' and purpose = 'peers'`);
    }
  });

  it("re-picks after a new 10-K changes the business section", async () => {
    await db.query("update filing_sections set text = text || ' New segment.' where section = '10K_1_business' and accession_no in (select accession_no from filings where ticker = 'AAPL')");
    try {
      expect((await source.status(await subjectFor(db, "AAPL"), await readCompSet(db, "AAPL"), FIXED_NOW)).changed).toBe(true);
    } finally {
      await db.query("update filing_sections set text = left(text, length(text) - length(' New segment.')) where section = '10K_1_business' and accession_no in (select accession_no from filings where ticker = 'AAPL')");
    }
    expect((await source.status(await subjectFor(db, "AAPL"), await readCompSet(db, "AAPL"), FIXED_NOW)).changed).toBe(false);
  });

  it("over budget with nothing picked yet: the hand-picked set, with no AI call", async () => {
    const broke = fakeLlm(db, { budgetUsd: 0 });
    const s = createLlmPeerSource({ db, llm: broke.llm, now: () => FIXED_NOW });
    const subject = await subjectFor(db, "JPM");
    expect(await s.status(subject, null, FIXED_NOW)).toEqual(await manualPeerSource.status(subject, null, FIXED_NOW));
    expect((await s.select(subject))?.method).toBe("manual");
    expect(broke.requests).toHaveLength(0);
  });

  it("over budget keeps an AI set already stored", async () => {
    const broke = fakeLlm(db, { budgetUsd: 0 });
    const s = createLlmPeerSource({ db, llm: broke.llm, now: () => FIXED_NOW });
    const later = new Date(FIXED_NOW.getTime() + 91 * DAY);
    expect(await s.status(await subjectFor(db, "AAPL"), await readCompSet(db, "AAPL"), later)).toEqual({ covered: true, changed: false });
  });

  it("a failed pick falls back to the hand-picked set and isn't retried for a day", async () => {
    const bad = fakeLlm(db, { reply: "not json" });
    const s = createLlmPeerSource({ db, llm: bad.llm, now: () => FIXED_NOW });
    const subject = await subjectFor(db, "JPM");
    expect((await s.select(subject))?.method).toBe("manual");
    expect(bad.requests).toHaveLength(1);
    expect((await s.select(subject))?.method).toBe("manual");
    expect(bad.requests).toHaveLength(1);
  });
});
