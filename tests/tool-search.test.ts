import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { toolSearchResearchTransport, type CreateMessage, type ResearchRequest, type ResearchSearchQuery } from "@/lib/llm/client";
import { createKeenableClient, KeenableError } from "@/lib/providers/keenable/client";

type Params = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type Block = Anthropic.Beta.Messages.BetaContentBlock;

const usage = { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const message = (content: unknown[], stop: string) =>
  ({ model: "claude-haiku-5-5", content: content as Block[], stop_reason: stop, stop_details: null, usage }) as unknown as Anthropic.Beta.Messages.BetaMessage;
const toolUse = (id: string, input: unknown) => ({ type: "tool_use", id, name: "web_search", input });

const REQ: ResearchRequest = {
  purpose: "test",
  ticker: "TEST",
  tier: "fast",
  system: "s",
  prompt: "p",
  maxTokens: 1000,
  maxSearches: 2,
  blockedDomains: ["blocked.example"],
  promptVersion: "v",
  inputHash: "h",
};

/** Replies in order; records what was sent each turn. */
function scripted(replies: Anthropic.Beta.Messages.BetaMessage[]) {
  const sent: Params[] = [];
  const create: CreateMessage = async (p) => {
    sent.push(structuredClone(p));
    const next = replies.shift();
    if (!next) throw new Error("no more replies");
    return next;
  };
  return { create, sent };
}

describe("tool-search research transport", () => {
  it("runs the model's searches, returns citable results, and keeps citations and publish dates", async () => {
    const queries: ResearchSearchQuery[] = [];
    const search = async (q: ResearchSearchQuery) => {
      queries.push(q);
      return [{ title: "Chip story", url: "https://news.example/a", text: "Sales rose.", publishedOn: "2026-10-01" }];
    };
    const { create, sent } = scripted([
      message([toolUse("t1", { query: "test co news", published_after: "2026-09-01" })], "tool_use"),
      message(
        [{ type: "text", text: "Sales rose 10%.", citations: [{ type: "search_result_location", source: "https://news.example/a", title: "Chip story", cited_text: "Sales rose.", search_result_index: 0, start_block_index: 1, end_block_index: 2 }] }],
        "end_turn",
      ),
    ]);
    const reply = await toolSearchResearchTransport("key", search, create)(REQ);

    expect(queries).toEqual([{ query: "test co news", publishedAfter: "2026-09-01", publishedBefore: undefined, blockedDomains: ["blocked.example"] }]);
    const toolResult = (sent[1]!.messages.at(-1)!.content as Anthropic.Beta.Messages.BetaToolResultBlockParam[])[0]!;
    expect(toolResult.tool_use_id).toBe("t1");
    expect(toolResult.content).toMatchObject([{ type: "search_result", source: "https://news.example/a", citations: { enabled: true } }]);

    expect(reply.text).toBe("Sales rose 10%.");
    expect(reply.citations).toEqual([{ start: 0, end: 15, url: "https://news.example/a", title: "Chip story" }]);
    expect(reply.pageAges.get("https://news.example/a")).toBe("2026-10-01");
    expect(reply.searches).toBe(1);
    expect(reply.searchMicros).toBe(0);
    expect(reply.attempts).toHaveLength(2);
  });

  it("refuses searches past the limit and tells the model to answer", async () => {
    let calls = 0;
    const search = async () => (calls++, []);
    const { create, sent } = scripted([
      message([toolUse("a", { query: "one" }), toolUse("b", { query: "two" }), toolUse("c", { query: "three" })], "tool_use"),
      message([{ type: "text", text: "Done." }], "end_turn"),
    ]);
    const reply = await toolSearchResearchTransport("key", search, create)(REQ);
    expect(calls).toBe(2);
    const results = sent[1]!.messages.at(-1)!.content as Anthropic.Beta.Messages.BetaToolResultBlockParam[];
    expect(results.map((r) => r.is_error ?? false)).toEqual([false, false, true]);
    expect(reply.searches).toBe(2);
  });

  it("stops after a bounded number of turns if the model keeps asking", async () => {
    const replies = Array.from({ length: 10 }, (_, i) => message([toolUse(`t${i}`, { query: `q${i}` })], "tool_use"));
    const { create, sent } = scripted(replies);
    const reply = await toolSearchResearchTransport("key", async () => [], create)(REQ);
    expect(sent).toHaveLength(REQ.maxSearches + 2);
    expect(reply.stopReason).toBe("tool_use");
  });

  it("passes a failed search back to the model instead of failing the run", async () => {
    const { create, sent } = scripted([message([toolUse("t1", { query: "x" })], "tool_use"), message([{ type: "text", text: "Ok." }], "end_turn")]);
    const reply = await toolSearchResearchTransport("key", async () => { throw new Error("down"); }, create)(REQ);
    const [result] = sent[1]!.messages.at(-1)!.content as Anthropic.Beta.Messages.BetaToolResultBlockParam[];
    expect(result!.is_error).toBe(true);
    expect(reply.text).toBe("Ok.");
  });
});

describe("Keenable client", () => {
  it("sends the key in a header and maps results", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ query: "q", mode: "pro", results: [{ title: "T", url: "https://a.example", snippet: "S", published_at: "2026-09-03T00:00:00Z" }, { title: "U", url: "https://b.example" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createKeenableClient({ apiKey: "keen_test", fetch: fetchFn });
    const results = await client.search({ query: "q", maxResults: 5, snippetMaxLength: 1000, excludeDomains: ["x.example"], publishedAfter: "2026-09-01" });

    expect(seen!.url).toBe("https://api.keenable.ai/v1/search");
    expect((seen!.init.headers as Record<string, string>)["X-API-Key"]).toBe("keen_test");
    expect(JSON.parse(seen!.init.body as string)).toEqual({ query: "q", max_results: 5, snippet_max_length: 1000, exclude_domains: ["x.example"], published_after: "2026-09-01" });
    expect(results).toEqual([
      { title: "T", url: "https://a.example", snippet: "S", publishedOn: "2026-09-03" },
      { title: "U", url: "https://b.example", snippet: "", publishedOn: null },
    ]);
  });

  it("turns an error response into a KeenableError", async () => {
    const fetchFn = (async () => new Response(JSON.stringify({ error: "x", code: "invalid_api_key", message: "bad key", retryable: false }), { status: 401 })) as unknown as typeof fetch;
    const client = createKeenableClient({ apiKey: "keen_bad", fetch: fetchFn });
    await expect(client.search({ query: "q", maxResults: 5, snippetMaxLength: 1000 })).rejects.toBeInstanceOf(KeenableError);
  });
});

describe("search result mix", () => {
  it("keeps at most two results per site, in rank order", async () => {
    const { mixSites, MAX_RESULTS_PER_SITE } = await import("@/lib/ingest/web-search");
    const urls = ["https://finance.yahoo.com/a", "https://www.finance.yahoo.com/b", "https://finance.yahoo.com/c", "https://reuters.com/x", "https://cnbc.com/y", "https://reuters.com/z", "https://reuters.com/w"];
    const kept = mixSites(urls.map((url) => ({ url })), 5).map((r) => r.url);
    expect(MAX_RESULTS_PER_SITE).toBe(2);
    expect(kept).toEqual(["https://finance.yahoo.com/a", "https://www.finance.yahoo.com/b", "https://reuters.com/x", "https://cnbc.com/y", "https://reuters.com/z"]);
  });
});
