import "server-only";
import { logger } from "../../log";

const log = logger("edgar");

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Sliding-window rate limiter: at most `maxPerWindow` request starts in any `windowMs` span.
 * Callers are served strictly in FIFO order.
 */
export class SlidingWindowLimiter {
  private readonly starts: number[] = [];
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly maxPerWindow: number,
    private readonly windowMs: number,
  ) {}

  acquire(): Promise<void> {
    const turn = this.tail.then(() => this.waitForSlot());
    // Keep the chain alive even if a waiter is abandoned.
    this.tail = turn.catch(() => undefined);
    return turn;
  }

  private async waitForSlot(): Promise<void> {
    for (;;) {
      const now = Date.now();
      while (this.starts.length > 0 && now - this.starts[0]! >= this.windowMs) this.starts.shift();
      if (this.starts.length < this.maxPerWindow) {
        this.starts.push(now);
        return;
      }
      await sleep(this.starts[0]! + this.windowMs - now);
    }
  }
}

export class EdgarHttpError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
  ) {
    super(`EDGAR ${status} for ${url}`);
    this.name = "EdgarHttpError";
  }
}

export interface EdgarQueueOptions {
  userAgent: string;
  fetch?: FetchFn;
  /** Default 8/s. The SEC limit is 10/s; we keep headroom. */
  maxPerSecond?: number;
  maxRetries?: number;
  baseDelayMs?: number;
}

const RETRYABLE = new Set([429, 503]);

/**
 * The single EDGAR request queue. Every EDGAR call in the app goes through `request`, which
 * - sends the required `User-Agent` contact header,
 * - throttles to `maxPerSecond` request starts (retries included, since they re-enter the limiter),
 * - retries 429/503 and network errors with exponential backoff + jitter, honoring Retry-After.
 */
export class EdgarQueue {
  private readonly limiter: SlidingWindowLimiter;
  private readonly fetchFn: FetchFn;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;

  constructor(private readonly opts: EdgarQueueOptions) {
    if (!opts.userAgent.trim()) throw new Error("EDGAR requires a User-Agent with contact info");
    this.limiter = new SlidingWindowLimiter(opts.maxPerSecond ?? 8, 1000);
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.maxRetries = opts.maxRetries ?? 4;
    this.baseDelayMs = opts.baseDelayMs ?? 500;
  }

  /** Returns the response for any non-retryable status (including 404); throws after exhausting retries. */
  async request(url: string, init: RequestInit = {}): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      await this.limiter.acquire();
      let res: Response | undefined;
      let networkError: unknown;
      try {
        res = await this.fetchFn(url, {
          ...init,
          headers: {
            "User-Agent": this.opts.userAgent,
            "Accept-Encoding": "gzip, deflate",
            ...(init.headers as Record<string, string> | undefined),
          },
        });
      } catch (err) {
        networkError = err;
      }

      if (res && !RETRYABLE.has(res.status)) return res;

      if (attempt >= this.maxRetries) {
        if (res) throw new EdgarHttpError(url, res.status);
        throw networkError;
      }
      const delay = this.backoffMs(attempt, res?.headers.get("retry-after") ?? null);
      log.warn("retrying", { url, status: res?.status ?? "network-error", attempt: attempt + 1, delayMs: delay });
      await sleep(delay);
    }
  }

  private backoffMs(attempt: number, retryAfter: string | null): number {
    const exp = this.baseDelayMs * 2 ** attempt;
    const jitter = Math.random() * this.baseDelayMs;
    const hinted = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0;
    return Math.max(exp + jitter, hinted);
  }
}
