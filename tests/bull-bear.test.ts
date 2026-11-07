import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listPeerSource } from "@/lib/comps/peer-sources";
import { getTickerOverview } from "@/lib/data/get-ticker-overview";
import type { Db } from "@/lib/db/client";
import { bullBearDue, generateBullBear, readBullBear } from "@/lib/ingest/bull-bear";
import { ingestTicker } from "@/lib/ingest/ingest-ticker";
import { usdToMicros } from "@/lib/llm/budget";
import { createLlmClient, joinResearchBlocks, type LlmTransport, type ResearchReply, type ResearchRequest, type ResearchTransport } from "@/lib/llm/client";
import { costMicros } from "@/lib/llm/config";
import { BLOCKED_DOMAINS, BULL_BEAR_PROMPT_VERSION, mentionsRecommendation, pageDate, parseBullBear, shortenPoint, supportedArguments, withoutLabelEcho, type BullBearArgument } from "@/lib/llm/prompts/bull-bear";
import { FIXED_NOW, fixtureDeps } from "./helpers/deps";
import { countRows, createTestDb } from "./helpers/test-db";

const TICKERS = ["AAPL", "NVDA", "GPRE", "SPCX", "JPM"] as const;
const DAY = 24 * 60 * 60 * 1000;

const ANSWER = `Here is what I found.

COVERAGE: good
BULL: Sold-out capacity :: Analysts see demand ahead of supply into 2028.
BULL: Strong margins :: Its gross margin leads the group. [our data]
BULL: New chips :: Its filing describes new chips launching soon. [our data]
BEAR: Customer concentration :: A few large buyers drive most sales. [our data]
BEAR: China limits :: Its filing says export rules limit China sales. [our data]
BEAR: Rising rivals :: The filing names AMD and Broadcom as rivals. [our data]`;

const URL_A = "https://www.reuters.com/a";

/** A fake search: the text above, with a citation on the "Sold-out capacity" line. */
function reply(over: Partial<ResearchReply> = {}): ResearchReply {
  const line = ANSWER.indexOf("BULL: Sold-out");
  return {
    text: ANSWER,
    citations: [{ start: line, end: line + 30, url: URL_A, title: "A story" }],
    pageAges: new Map([[URL_A, "3 days ago"]]),
    stopReason: "end_turn",
    refusalCategory: null,
    model: "claude-sonnet-5-5",
    attempts: [{ model: "claude-sonnet-5-5", inputTokens: 1000, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 0 }],
    searches: 3,
    ...over,
  };
}

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
  for (const t of TICKERS) await ingestTicker(t, fixtureDeps(db));
});
beforeEach(async () => {
  await db.query("delete from ai_summaries where kind in ('long_short', 'business_model', 'key_metrics')");
  await db.query("delete from llm_calls");
  await db.query("delete from refresh_log where key like 'ai-bull-bear:%'");
});
afterAll(async () => {
  await db.close();
});

const GENERATE_REPLIES: Record<string, string> = {
  business_model: JSON.stringify({ description: "It makes things.\n\nIt sells them." }),
  business_metrics: JSON.stringify({ metrics: [] }),
};

function fakeLlm(transport: ResearchTransport = async () => reply(), now: () => Date = () => FIXED_NOW) {
  const requests: ResearchRequest[] = [];
  /** Every paid job, in the order it finished. */
  const order: string[] = [];
  const researchTransport: ResearchTransport = async (req) => {
    requests.push(req);
    order.push(req.purpose);
    return transport(req);
  };
  const generate: LlmTransport = async (req) => {
    order.push(req.purpose);
    return { text: GENERATE_REPLIES[req.purpose] ?? "{}", stopReason: "end_turn", refusalCategory: null, model: "claude-sonnet-5-5", attempts: [{ model: "claude-sonnet-5-5", inputTokens: 10, outputTokens: 10 }] };
  };
  return { requests, order, llm: createLlmClient({ db, transport: generate, researchTransport, budgetMicros: usdToMicros(1), now }) };
}
const company = (name: string, isBank = false) => ({ name, isBank });

describe("reading the answer", () => {
  it("separates each argument's short intro from its point, and attaches citations", () => {
    const line = ANSWER.indexOf("BEAR: China");
    const content = parseBullBear(ANSWER, [{ start: line, end: line + 20, url: URL_A, title: "T" }], new Map([[URL_A, "3 days ago"]]), FIXED_NOW);
    expect(content.coverage).toBe("good");
    expect(content.bulls.map((b) => b.label)).toEqual(["Sold-out capacity", "Strong margins", "New chips"]);
    expect(content.bears[1]).toEqual({
      label: "China limits",
      point: "Its filing says export rules limit China sales.",
      sources: [{ url: URL_A, title: "T", publishedOn: "2026-10-21" }],
      fromOwnData: true,
    });
    expect(content.bulls[0]!.sources).toEqual([]);
  });

  it("cleans up stray bold marks and a trailing colon on the intro", () => {
    const content = parseBullBear("BULL: **Big lead:** :: It **leads** the group.", [], new Map(), FIXED_NOW);
    expect(content.bulls[0]).toMatchObject({ label: "Big lead", point: "It leads the group.", fromOwnData: false });
  });

  it("keeps points to three sentences at most, without splitting on decimals or abbreviations", () => {
    expect(shortenPoint("Revenue hit $96.2B. Margins rose to 65.2%. A claim was denied. Revenue hit $96.2B again.")).toBe("Revenue hit $96.2B. Margins rose to 65.2%. A claim was denied.");
    expect(shortenPoint("It trades at 1.5x sales, near the U.S. average.")).toBe("It trades at 1.5x sales, near the U.S. average.");
    expect(shortenPoint('One. Two says "suspicious." Three denies it. 24/7 Wall St. says four.')).toBe('One. Two says "suspicious." Three denies it.');
  });

  it("removes sentences that only restate an earlier one, as the model adds to attach a citation", () => {
    expect(shortenPoint("In Q3, JPMorgan raised its guidance to $106.2 billion, up from $105.5 billion. That means more profit from lending. The guidance rose to $106.2 billion from $105.5 billion.")).toBe(
      "In Q3, JPMorgan raised its guidance to $106.2 billion, up from $105.5 billion. That means more profit from lending.",
    );
    expect(shortenPoint("CNBC reported that JPMorgan posted a rare miss. Its CFO also said deals are being delayed, which could hurt banking revenue. JPMorgan's CFO says deals are being delayed.")).toBe(
      "CNBC reported that JPMorgan posted a rare miss. Its CFO also said deals are being delayed, which could hurt banking revenue.",
    );
  });

  it("keeps sentences that say something new, even if they share a few words", () => {
    const point = "Short sellers say Nvidia funds its own customers. Nvidia denies this and says customers pay within 53 days.";
    expect(shortenPoint(point)).toBe(point);
  });

  it("reads the tag for our own data, and takes it out of what the reader sees", () => {
    const content = parseBullBear("BEAR: Few buyers :: A few buyers drive sales. [our data]", [], new Map(), FIXED_NOW);
    expect(content.bears[0]).toMatchObject({ point: "A few buyers drive sales.", fromOwnData: true, sources: [] });
  });

  it("assumes thin coverage unless told otherwise, and ignores lines that aren't arguments", () => {
    const content = parseBullBear("BULL: no separator here\nSome preamble", [], new Map(), FIXED_NOW);
    expect(content).toEqual({ coverage: "thin", bulls: [], bears: [] });
  });

  it("joins text blocks and keeps citations against the right place", () => {
    const answer = joinResearchBlocks([
      { type: "text", text: "Intro. " },
      { type: "web_search_tool_result", content: [{ url: URL_A, page_age: "April 30, 2025" }] },
      { type: "text", text: "Cited part", citations: [{ url: URL_A, title: "T" }] },
      { type: "server_tool_use" },
    ]);
    expect(answer.text).toBe("Intro. Cited part");
    expect(answer.citations).toEqual([{ start: 7, end: 17, url: URL_A, title: "T" }]);
    expect(answer.pageAges.get(URL_A)).toBe("April 30, 2025");
  });

  it("copes with a search error, which arrives as an object rather than a list", () => {
    expect(joinResearchBlocks([{ type: "web_search_tool_result", content: { error_code: "max_uses_exceeded" } }]).pageAges.size).toBe(0);
  });

  it("turns page ages into real dates, so a saved copy doesn't go stale", () => {
    const now = new Date("2026-11-02T12:00:00Z");
    expect(pageDate("3 days ago", now)).toBe("2026-10-30");
    expect(pageDate("2 weeks ago", now)).toBe("2026-10-19");
    expect(pageDate("April 30, 2025", now)).toBe("2025-04-30");
    expect(pageDate("sometime", now)).toBeNull();
    expect(pageDate(null, now)).toBeNull();
  });
});

describe("what gets kept", () => {
  const now = new Date("2026-11-02T12:00:00Z");
  const web = (publishedOn: string | null) => [{ url: URL_A, title: "T", publishedOn }];
  const arg = (point: string, sources: BullBearArgument["sources"] = [], fromOwnData = true): BullBearArgument => ({ label: "L", point, sources, fromOwnData });
  const own = { figures: '{"revenue_usd_billions":215.9,"change":65,"operating_margin_pct":65.2}', filings: "one customer was 22% of revenue in 2026" };

  it("a figure from the web needs a source; a figure from our own data doesn't", () => {
    expect(supportedArguments([arg("Revenue was $215.9 billion, up 65%.")], own, now)).toHaveLength(1);
    expect(supportedArguments([arg("About 22% came from one customer in fiscal 2026.")], own, now)).toHaveLength(1);
    expect(supportedArguments([arg("Starlink earned $4.4 billion.")], own, now)).toHaveLength(0);
    expect(supportedArguments([arg("Starlink earned $4.4 billion.", web("2026-10-30"))], own, now)).toHaveLength(1);
  });

  it("an uncited argument not marked as ours is dropped, even with no figures, so a web claim can't pass as ours", () => {
    expect(supportedArguments([arg("Michael Burry alleges demand is inflated.", [], false)], own, now)).toHaveLength(0);
    expect(supportedArguments([arg("Michael Burry alleges demand is inflated.", web("2026-10-30"), false)], own, now)).toHaveLength(1);
  });

  it("filings must match exactly, because they hold so many numbers that rounding room would pass nearly anything", () => {
    expect(supportedArguments([arg("About 22% came from one customer.")], own, now)).toHaveLength(1);
    expect(supportedArguments([arg("About 22.1% came from one customer.")], own, now)).toHaveLength(0);
  });

  it("allows for ordinary rounding, but not a different number", () => {
    expect(supportedArguments([arg("Margin is about 65%.")], own, now)).toHaveLength(1);
    expect(supportedArguments([arg("Margin is about 70%.")], own, now)).toHaveLength(0);
  });

  it("a point with no figures doesn't need a source", () => {
    expect(supportedArguments([arg("A few large buyers drive most sales.")], own, now)).toHaveLength(1);
  });

  it("a source over a year old doesn't count, but one with no date does", () => {
    const old = supportedArguments([arg("Starlink earned $4.4 billion.", web("2024-01-01"))], own, now);
    expect(old).toHaveLength(0);
    const kept = supportedArguments([arg("No figures here.", web("2024-01-01"))], own, now);
    expect(kept[0]!.sources).toEqual([]);
    expect(supportedArguments([arg("Starlink earned $4.4 billion.", web(null))], own, now)).toHaveLength(1);
  });

  it("keeps at most three per side", () => {
    expect(supportedArguments(Array.from({ length: 5 }, () => arg("No figures.")), own, now)).toHaveLength(3);
  });
});

describe.each(TICKERS)("generating: %s", (ticker) => {
  it("searches with the company's data and saves what the spec requires", async () => {
    const { llm, requests } = fakeLlm();
    expect(await generateBullBear(ticker, company(ticker, ticker === "JPM"), { db, llm, now: () => FIXED_NOW })).toBe("generated");
    expect(requests[0]).toMatchObject({ tier: "deep", maxSearches: 3 });
    expect(requests[0]!.prompt).toContain("<company_data>");
    expect(requests[0]!.prompt).toContain(`(${ticker})`);
    expect(requests[0]!.blockedDomains).toEqual(BLOCKED_DOMAINS);

    const [row] = await db.query<{ model: string; prompt_version: string; input_hash: string }>("select model, prompt_version, input_hash from ai_summaries where ticker = $1 and kind = 'long_short'", [ticker]);
    expect(row).toMatchObject({ model: "claude-sonnet-5-5", prompt_version: BULL_BEAR_PROMPT_VERSION });
    expect(row!.input_hash).toHaveLength(64);

    const saved = (await readBullBear(db, ticker))!;
    expect(saved.bulls).toHaveLength(3);
    expect(saved.bears).toHaveLength(3);
    expect(saved.bulls[0]).toMatchObject({ label: "Sold-out capacity", sources: [{ url: URL_A }] });
  });
});

describe("spending", () => {
  it("charges for searches as well as tokens, with cached tokens at their real rates", async () => {
    const attempts = [{ model: "claude-sonnet-5-5", inputTokens: 1000, outputTokens: 100, cacheWriteTokens: 1000, cacheReadTokens: 1000 }];
    const { llm } = fakeLlm(async () => reply({ attempts }));
    await generateBullBear("NVDA", company("NVIDIA"), { db, llm, now: () => FIXED_NOW });
    const [call] = await db.query<{ cost_micros: number; input_tokens: number }>("select cost_micros, input_tokens from llm_calls");
    // 1000 at $2/M + 100 at $10/M + a 1.25x write + a 0.1x read + 3 searches at $0.01
    expect(call!.cost_micros).toBe(2000 + 1000 + 2500 + 200 + 30_000);
    expect(call!.input_tokens).toBe(3000);
    expect(costMicros("claude-sonnet-5-5", 1000, 100)).toBe(3000);
  });

  it("refuses a run the budget can't cover, without searching", async () => {
    const researchTransport: ResearchTransport = async () => {
      throw new Error("should not be called");
    };
    const llm = createLlmClient({ db, transport: null, researchTransport, budgetMicros: usdToMicros(0.01), now: () => FIXED_NOW });
    await expect(generateBullBear("NVDA", company("NVIDIA"), { db, llm, now: () => FIXED_NOW })).rejects.toMatchObject({ code: "budget" });
    expect(await countRows(db, "llm_calls")).toBe(0);
  });

  it("with live calls off, refuses before writing anything", async () => {
    const llm = createLlmClient({ db, transport: null, researchTransport: null, budgetMicros: usdToMicros(1), now: () => FIXED_NOW });
    await expect(generateBullBear("NVDA", company("NVIDIA"), { db, llm, now: () => FIXED_NOW })).rejects.toMatchObject({ code: "disabled" });
    expect(await countRows(db, "llm_calls")).toBe(0);
  });

  it("a failed run isn't repeated for a day, since searches may have been billed", async () => {
    const { llm, requests } = fakeLlm(async () => reply({ stopReason: "max_tokens" }));
    await expect(generateBullBear("NVDA", company("NVIDIA"), { db, llm, now: () => FIXED_NOW })).rejects.toMatchObject({ code: "truncated" });
    expect(await generateBullBear("NVDA", company("NVIDIA"), { db, llm, now: () => FIXED_NOW })).toBe("skipped");
    expect(requests).toHaveLength(1);
    expect(await bullBearDue(db, "NVDA", new Date(FIXED_NOW.getTime() + 2 * DAY))).toBe(true);
  });

  it("an answer with nothing usable isn't saved, and isn't paid for again that day", async () => {
    const { llm, requests } = fakeLlm(async () => reply({ text: "Sorry, nothing found.", citations: [] }));
    await expect(generateBullBear("NVDA", company("NVIDIA"), { db, llm, now: () => FIXED_NOW })).rejects.toMatchObject({ code: "invalid_output" });
    expect(await readBullBear(db, "NVDA")).toBeNull();
    expect(await generateBullBear("NVDA", company("NVIDIA"), { db, llm, now: () => FIXED_NOW })).toBe("skipped");
    expect(requests).toHaveLength(1);
  });

  it("two requests at once search once", async () => {
    const { llm, requests } = fakeLlm();
    const results = await Promise.all([1, 2].map(() => generateBullBear("NVDA", company("NVIDIA"), { db, llm, now: () => FIXED_NOW })));
    expect(results.sort()).toEqual(["generated", "skipped"]);
    expect(requests).toHaveLength(1);
  });
});

describe("near the monthly budget", () => {
  it("sections say they're unavailable rather than loading forever, and nothing is scheduled", async () => {
    const researchTransport: ResearchTransport = async () => reply();
    const llm = createLlmClient({ db, transport: null, researchTransport, budgetMicros: usdToMicros(0.01), now: () => FIXED_NOW });
    const tasks: (() => Promise<unknown>)[] = [];
    const o = await getTickerOverview("GPRE", { ...fixtureDeps(db), llm, peerSource: listPeerSource("manual", () => null), schedule: (t) => void tasks.push(t) }, { writeBullBear: true });
    if (o.status === "not_found" || o.status === "unsupported") throw new Error("unexpected");
    expect(o.bullBear.status).toBe("unavailable");
    expect(o.aboutAi.status).toBe("unavailable");
    expect(tasks).toHaveLength(0);
  });
});

describe("when it refreshes", () => {
  const stored = async () => {
    const { llm } = fakeLlm();
    await generateBullBear("NVDA", company("NVIDIA"), { db, llm, now: () => FIXED_NOW });
  };

  it("not again soon after, and not on a schedule shorter than 30 days", async () => {
    await stored();
    expect(await bullBearDue(db, "NVDA", new Date(FIXED_NOW.getTime() + 7 * DAY))).toBe(false);
    expect(await bullBearDue(db, "NVDA", new Date(FIXED_NOW.getTime() + 29 * DAY))).toBe(false);
    expect(await bullBearDue(db, "NVDA", new Date(FIXED_NOW.getTime() + 31 * DAY))).toBe(true);
  });

  it("right away when a new filing or earnings release lands", async () => {
    await stored();
    await db.query("update ai_summaries set content_json = content_json || '{\"basis\":\"older-filing\"}'::jsonb where kind = 'long_short'");
    expect(await bullBearDue(db, "NVDA", new Date(FIXED_NOW.getTime() + DAY))).toBe(true);
  });

  it("a run that lost too many arguments gets another try after a day", async () => {
    await stored();
    expect(await bullBearDue(db, "NVDA", new Date(FIXED_NOW.getTime() + 2 * DAY))).toBe(false);
    await db.query(`update ai_summaries set content_json = jsonb_set(content_json, '{bulls}', (content_json->'bulls') #- '{0}' #- '{0}') where kind = 'long_short'`);
    expect(await bullBearDue(db, "NVDA", new Date(FIXED_NOW.getTime() + DAY / 2))).toBe(false);
    expect(await bullBearDue(db, "NVDA", new Date(FIXED_NOW.getTime() + 2 * DAY))).toBe(true);
  });

  it("when the prompt changes", async () => {
    await stored();
    await db.query("update ai_summaries set prompt_version = 'older' where kind = 'long_short'");
    await db.query("update llm_calls set prompt_version = 'older'");
    expect(await bullBearDue(db, "NVDA", new Date(FIXED_NOW.getTime() + DAY))).toBe(true);
  });
});

describe("on the page", () => {
  const overview = async (writeBullBear: boolean, llm: ReturnType<typeof fakeLlm>["llm"], tasks: (() => Promise<unknown>)[]) => {
    const o = await getTickerOverview("GPRE", { ...fixtureDeps(db), llm, peerSource: listPeerSource("manual", () => null), schedule: (t) => void tasks.push(t) }, { writeBullBear });
    if (o.status === "not_found" || o.status === "unsupported") throw new Error("unexpected");
    return o;
  };
  const bullBearRequests = (r: ResearchRequest[]) => r.filter((q) => q.purpose === "bull_bear");

  it("runs after everything above it on the page, however the tasks are started", async () => {
    const { llm, order } = fakeLlm();
    const tasks: (() => Promise<unknown>)[] = [];
    await overview(true, llm, tasks);
    expect(tasks.length).toBeGreaterThanOrEqual(2);
    await Promise.all([...tasks].reverse().map((t) => t())); // the research task starts first here, and still waits
    expect(order).toEqual(["business_model", "business_metrics", "bull_bear"]);
  });

  it("other tabs never spend on web research", async () => {
    const { llm, requests } = fakeLlm();
    const tasks: (() => Promise<unknown>)[] = [];
    const o = await overview(false, llm, tasks);
    for (const t of tasks) await t().catch(() => undefined);
    expect(bullBearRequests(requests)).toHaveLength(0);
    expect(o.bullBear.status).toBe("unavailable");
  });

  it("a page that shows it has it pending, then shows the saved arguments", async () => {
    const { llm, requests } = fakeLlm();
    const tasks: (() => Promise<unknown>)[] = [];
    expect((await overview(true, llm, tasks)).bullBear.status).toBe("pending");
    await Promise.allSettled(tasks.map((t) => t()));
    expect(bullBearRequests(requests)).toHaveLength(1);
    const after = await overview(true, llm, []);
    expect(after.bullBear).toMatchObject({ status: "ready", refreshing: false });
  });

  it("other tabs still show what's saved", async () => {
    const { llm } = fakeLlm();
    await generateBullBear("GPRE", company("Green Plains"), { db, llm, now: () => FIXED_NOW });
    expect((await overview(false, llm, [])).bullBear.status).toBe("ready");
  });
});

describe("no price targets or ratings", () => {
  it.each([
    "UBS raised its target to $400 and keeps a Buy rating.",
    "Barclays has a $245 target, among the lowest.",
    "Analysts such as Oppenheimer and Stephens, who both raised targets to $20, rate it Outperform.",
    "Evercore sees a bull case of $500 a share.",
    "PhillipCapital, a former bear, upgraded to Buy.",
    "Argus Research changed its rating to Buy that morning and set a $160 target.",
    "Shares jumped after UBS raised its price target.",
  ])("drops: %s", (text) => expect(mentionsRecommendation(text)).toBe(true));

  it.each([
    "Moody's downgraded its debt rating after the loss.",
    "Quarterly earnings were $0.35 per share.",
    "The company targets $40 billion of capacity by 2027.",
    "Apple guided gross margin to 45%-46%, below what analysts expected.",
    "Short sellers Michael Burry and Jim Chanos say Nvidia funds customers who then buy its chips.",
    "Shares jumped after Argus Research turned positive on the stock.",
  ])("keeps: %s", (text) => expect(mentionsRecommendation(text)).toBe(false));
});

describe("withoutLabelEcho", () => {
  it("drops a label repeated after the last sentence", () => {
    expect(withoutLabelEcho("Beijing is also holding up H200 imports. China market erosion", "China market erosion")).toBe("Beijing is also holding up H200 imports.");
  });
  it("keeps a point that merely ends with the same words inside a sentence", () => {
    expect(withoutLabelEcho("Investors worry about customer concentration", "Customer concentration")).toBe("Investors worry about customer concentration");
  });
});
