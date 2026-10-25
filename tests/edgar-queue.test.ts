import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EdgarHttpError, EdgarQueue, type FetchFn } from "@/lib/providers/edgar/queue";

/** Largest number of request starts inside any window of `ms` (sliding, not bucketed). */
function maxInAnyWindow(starts: number[], ms: number): number {
  const sorted = [...starts].sort((a, b) => a - b);
  let best = 0;
  for (let i = 0, j = 0; i < sorted.length; i++) {
    while (sorted[i]! - sorted[j]! >= ms) j++;
    best = Math.max(best, i - j + 1);
  }
  return best;
}

function recordingFetch(respond: (url: string, n: number) => Response | Promise<Response>) {
  const starts: number[] = [];
  const headers: Headers[] = [];
  const fn: FetchFn = async (url, init) => {
    starts.push(Date.now());
    headers.push(new Headers(init?.headers));
    return respond(url, starts.length);
  };
  return { fn, starts, headers };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("EdgarQueue", () => {
  it("never starts more than 8 requests in any 1-second window", async () => {
    const rec = recordingFetch(() => new Response("{}"));
    const queue = new EdgarQueue({ userAgent: "Tendies test@example.com", fetch: rec.fn });

    const all = Promise.all(Array.from({ length: 50 }, (_, i) => queue.request(`https://data.sec.gov/x/${i}`)));
    await vi.runAllTimersAsync();
    await all;

    expect(rec.starts).toHaveLength(50);
    expect(maxInAnyWindow(rec.starts, 1000)).toBe(8);
    // 50 requests at 8/s need at least six full windows.
    expect(rec.starts.at(-1)! - rec.starts[0]!).toBeGreaterThanOrEqual(6000);
  });

  it("stays under the cap when responses are slow and arrive out of order", async () => {
    const rec = recordingFetch(
      (_url, n) => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response("{}")), (n % 5) * 170)),
    );
    const queue = new EdgarQueue({ userAgent: "Tendies test@example.com", fetch: rec.fn });

    const all = Promise.all(Array.from({ length: 40 }, (_, i) => queue.request(`https://data.sec.gov/y/${i}`)));
    await vi.runAllTimersAsync();
    await all;

    expect(maxInAnyWindow(rec.starts, 1000)).toBeLessThanOrEqual(8);
  });

  it("counts retries against the limit and honors Retry-After", async () => {
    // Every request is throttled once with Retry-After: 2, then succeeds.
    const attemptsByUrl = new Map<string, number[]>();
    const rec = recordingFetch((url) => {
      const attempts = attemptsByUrl.get(url) ?? [];
      attempts.push(Date.now());
      attemptsByUrl.set(url, attempts);
      return attempts.length === 1
        ? new Response("slow down", { status: 429, headers: { "Retry-After": "2" } })
        : new Response("{}");
    });
    const queue = new EdgarQueue({ userAgent: "Tendies test@example.com", fetch: rec.fn, baseDelayMs: 10 });

    const all = Promise.all(Array.from({ length: 20 }, (_, i) => queue.request(`https://data.sec.gov/z/${i}`)));
    await vi.runAllTimersAsync();
    const responses = await all;

    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(rec.starts).toHaveLength(40); // 20 throttled + 20 retried
    expect(maxInAnyWindow(rec.starts, 1000)).toBeLessThanOrEqual(8);
    // No retry starts before its Retry-After (2s) has elapsed.
    for (const [first, retry] of attemptsByUrl.values()) {
      expect(retry! - first!).toBeGreaterThanOrEqual(2000);
    }
  });

  it("gives up after maxRetries on persistent 503 and throws EdgarHttpError", async () => {
    const rec = recordingFetch(() => new Response("down", { status: 503 }));
    const queue = new EdgarQueue({ userAgent: "Tendies test@example.com", fetch: rec.fn, maxRetries: 3, baseDelayMs: 10 });

    const result = queue.request("https://data.sec.gov/down").catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await result;

    expect(err).toBeInstanceOf(EdgarHttpError);
    expect((err as EdgarHttpError).status).toBe(503);
    expect(rec.starts).toHaveLength(4);
  });

  it("returns 404s without retrying", async () => {
    const rec = recordingFetch(() => new Response("nope", { status: 404 }));
    const queue = new EdgarQueue({ userAgent: "Tendies test@example.com", fetch: rec.fn });
    const res = await queue.request("https://data.sec.gov/missing");
    expect(res.status).toBe(404);
    expect(rec.starts).toHaveLength(1);
  });

  it("sends the SEC User-Agent on every request", async () => {
    const rec = recordingFetch(() => new Response("{}"));
    const queue = new EdgarQueue({ userAgent: "Tendies test@example.com", fetch: rec.fn });
    await queue.request("https://data.sec.gov/ua", { headers: { Accept: "application/json" } });
    expect(rec.headers[0]!.get("user-agent")).toBe("Tendies test@example.com");
    expect(rec.headers[0]!.get("accept")).toBe("application/json");
  });

  it("refuses to run without a User-Agent", () => {
    expect(() => new EdgarQueue({ userAgent: " " })).toThrow(/User-Agent/);
  });
});
