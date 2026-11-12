import "server-only";
import { z } from "zod";

const boolString = z
  .enum(["true", "false", ""])
  .optional()
  .transform((v) => v === "true");

const EnvSchema = z.object({
  SEC_USER_AGENT: z.string().min(5, "SEC_USER_AGENT must include a contact email"),
  MARKETSTACK_API_KEY: z.string().optional(),
  MARKETSTACK_LIVE: boolString,
  MARKETSTACK_HISTORY_DAYS: z.coerce.number().int().positive().default(365),
  /** Hard stop on live requests per calendar month: 90 on the free tier (100), about 9,000 on Basic (10,000). */
  MARKETSTACK_MONTHLY_LIMIT: z.coerce.number().int().positive().default(90),
  DATABASE_URL: z.string().optional(),
  DEBUG_ROUTES: boolString,
  ANTHROPIC_API_KEY: z.string().optional(),
  LLM_LIVE: boolString,
  LLM_MONTHLY_BUDGET_USD: z.coerce.number().positive().default(2),
  KEENABLE_API_KEY: z.string().optional(),
  NEXT_PUBLIC_SUPABASE_URL: z.string().optional(),
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | undefined;

/** Parsed, validated server environment. Parsed lazily so tests and scripts can set env first. */
export function getEnv(): Env {
  cached ??= EnvSchema.parse(process.env);
  return cached;
}
