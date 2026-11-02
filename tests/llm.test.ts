import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Db } from "@/lib/db/client";
import { llmSpendThisMonth, usdToMicros } from "@/lib/llm/budget";
import { createLlmClient, hashLlmInput, type LlmReply, type LlmRequest, type LlmTransport } from "@/lib/llm/client";
import { costMicros } from "@/lib/llm/config";
import { redact } from "@/lib/log";
import { countRows, createTestDb } from "./helpers/test-db";

const NOW = new Date("2026-11-02T12:00:00Z");
const schema = z.object({ answer: z.number() });
const req: LlmRequest<{ answer: number }> = {
  purpose: "test",
  ticker: "AAPL",
  tier: "fast",
  system: "sys",
  prompt: "prompt",
  schema,
  maxTokens: 100,
  promptVersion: "v1",
  inputHash: "hash",
};

const reply = (over: Partial<LlmReply> = {}): LlmReply => ({
  text: '{"answer":4}',
  stopReason: "end_turn",
  refusalCategory: null,
  model: "claude-haiku-5-5",
  attempts: [{ model: "claude-haiku-5-5", inputTokens: 1000, outputTokens: 200 }],
  ...over,
});

function client(transport: LlmTransport | null, budgetUsd = 1) {
  return createLlmClient({ db, transport, budgetMicros: usdToMicros(budgetUsd), now: () => NOW });
}
const rows = () => db.query<{ status: string; cost_micros: number; model: string; input_tokens: number; output_tokens: number }>("select * from llm_calls order by id");

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await db.query("delete from llm_calls");
});
afterAll(async () => {
  await db.close();
});

describe("costMicros", () => {
  it("prices tokens at the model's rate", () => {
    expect(costMicros("claude-haiku-5-5", 100_000, 100_000)).toBe(60_000); // $0.10/M in + $0.50/M out
    expect(costMicros("claude-sonnet-5-5", 1_000_000, 1_000_000)).toBe(12_000_000); // $2 + $10
  });
  it("uses Haiku's higher rates past 100K input tokens", () => {
    expect(costMicros("claude-haiku-5-5", 200_000, 0)).toBe(100_000); // $0.50/M
  });
  it("never prices an unlisted model at zero", () => {
    expect(costMicros("claude-some-future-model", 1000, 1000)).toBeGreaterThan(0);
  });
});

describe("generate", () => {
  it("returns validated data with what a summary row must store, and records the actual cost", async () => {
    const result = await client(async () => reply()).generate(req);
    expect(result).toMatchObject({ data: { answer: 4 }, model: "claude-haiku-5-5", promptVersion: "v1", inputHash: "hash" });
    expect(result.costMicros).toBe(200); // 1000 * 0.1 + 200 * 0.5
    expect(await rows()).toMatchObject([{ status: "ok", cost_micros: 200, input_tokens: 1000, output_tokens: 200 }]);
  });

  it("with live calls off, refuses before writing anything", async () => {
    await expect(client(null).generate(req)).rejects.toMatchObject({ code: "disabled" });
    expect(await countRows(db, "llm_calls")).toBe(0);
  });

  it("bills every attempt when a fallback served the response", async () => {
    const result = await client(async () =>
      reply({
        model: "claude-opus-5-5",
        attempts: [
          { model: "claude-sonnet-5-5", inputTokens: 1000, outputTokens: 0 },
          { model: "claude-opus-5-5", inputTokens: 1000, outputTokens: 100 },
        ],
      }),
    ).generate({ ...req, tier: "deep" });
    expect(result.model).toBe("claude-opus-5-5");
    expect(result.costMicros).toBe(2000 + 4000 + 2000);
  });
});

describe("budget", () => {
  it("refuses a call whose worst case would pass the cap, without sending it", async () => {
    let sent = 0;
    const transport: LlmTransport = async () => (sent++, reply());
    await expect(client(transport, 0.00001).generate(req)).rejects.toMatchObject({ code: "budget" });
    expect(sent).toBe(0);
    expect(await countRows(db, "llm_calls")).toBe(0);
  });

  it("counts earlier spend this month, but not last month's", async () => {
    await db.query(
      `insert into llm_calls (month_key, purpose, model, prompt_version, input_hash, status, cost_micros)
       values ('2026-11', 'x', 'm', 'v', 'h', 'ok', 999990), ('2026-10', 'x', 'm', 'v', 'h', 'ok', 5000000)`,
    );
    expect(await llmSpendThisMonth(db, NOW)).toBe(999990);
    await expect(client(async () => reply()).generate(req)).rejects.toMatchObject({ code: "budget" });
  });

  it("concurrent calls can't jointly overspend", async () => {
    // Room for exactly two of these calls' 50-micro estimates. Replies wait until both are in
    // flight, so neither has settled when the other two try to reserve.
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let sent = 0;
    const transport: LlmTransport = async () => {
      sent++;
      await gate;
      return reply({ attempts: [{ model: "claude-haiku-5-5", inputTokens: 0, outputTokens: 100 }] });
    };
    const calls = Array.from({ length: 4 }, () => client(transport, 0.0001).generate({ ...req, system: "", prompt: "" }));
    const settled = Promise.allSettled(calls);
    await vi.waitFor(() => expect(sent).toBe(2));
    release();
    const results = await settled;
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(2);
    expect(await llmSpendThisMonth(db, NOW)).toBe(100);
  });
});

describe("a call that fails", () => {
  it("keeps what truncated output cost", async () => {
    await expect(client(async () => reply({ stopReason: "max_tokens", text: '{"ans' })).generate(req)).rejects.toMatchObject({ code: "truncated" });
    expect(await rows()).toMatchObject([{ status: "error", cost_micros: 200 }]);
  });

  it("records a refusal and its cost", async () => {
    await expect(client(async () => reply({ stopReason: "refusal", refusalCategory: "bio", text: "" })).generate(req)).rejects.toMatchObject({ code: "refused" });
    expect(await rows()).toMatchObject([{ status: "refused", cost_micros: 200 }]);
  });

  it("rejects output that doesn't match the schema", async () => {
    await expect(client(async () => reply({ text: '{"answer":"four"}' })).generate(req)).rejects.toMatchObject({ code: "invalid_output" });
  });

  it("keeps the estimate when the connection drops, since it may have been billed", async () => {
    await expect(client(async () => { throw new Error("socket hang up"); }).generate(req)).rejects.toThrow("socket hang up");
    const [row] = await rows();
    expect(row).toMatchObject({ status: "error" });
    expect(row!.cost_micros).toBeGreaterThan(0);
  });
});

describe("hashLlmInput", () => {
  it("changes only when the source data changes", () => {
    expect(hashLlmInput({ a: 1 })).toBe(hashLlmInput({ a: 1 }));
    expect(hashLlmInput({ a: 1 })).not.toBe(hashLlmInput({ a: 2 }));
  });
});

describe("redact", () => {
  it("removes an Anthropic key from any log line", () => {
    expect(redact("failed with key sk-ant-abc_123-XYZ here")).toBe("failed with key [redacted] here");
  });
});
