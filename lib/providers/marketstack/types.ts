import { z } from "zod";

const num = z.number().nullable().optional();

/** One row of Marketstack v2 /eod. */
export const EodRowSchema = z.object({
  date: z.string(), // "2026-10-23T00:00:00+0000"
  symbol: z.string(),
  exchange: z.string().nullable().optional(),
  open: num,
  high: num,
  low: num,
  // The current session's bar can come back with null prices before it's final.
  close: num,
  volume: num,
  adj_open: num,
  adj_high: num,
  adj_low: num,
  adj_close: num,
  adj_volume: num,
  split_factor: num,
  dividend: num,
  price_currency: z.string().nullable().optional(),
});

export const EodResponseSchema = z.object({
  pagination: z.object({ limit: z.number(), offset: z.number(), count: z.number(), total: z.number() }),
  data: z.array(EodRowSchema),
});
export type EodResponse = z.infer<typeof EodResponseSchema>;

export const ErrorResponseSchema = z.object({
  error: z.object({ code: z.string(), message: z.string().optional() }),
});

export interface PriceBar {
  date: string; // YYYY-MM-DD (UTC trading date)
  open: number | null;
  high: number | null;
  low: number | null;
  close: number;
  adjClose: number | null;
  volume: number | null;
  currency: string;
}

export interface EodResult {
  bars: PriceBar[];
  source: "fixture" | "live";
  /** Endpoint without the access key, safe to log/store. */
  endpoint: string;
}

export interface EodBatchResult {
  /** Bars per requested ticker (empty array if the response had none). */
  barsByTicker: Map<string, PriceBar[]>;
  source: "fixture" | "live";
  endpoint: string;
}
