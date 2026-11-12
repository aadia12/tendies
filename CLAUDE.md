# Tendies — stock research for retail investors

Tendies gives retail investors a clean research page for any U.S.-listed stock. Each page has four features:

1. **Price chart with dated markers.** Earnings, 8-Ks, and other events are pinned to the chart, and clicking a marker opens its AI summary.
2. **Comps table with a short AI analysis.**
3. **Latest news and earnings updates.** Subscribers can follow a stock to get alerts.
4. **Plain-English AI summary** of the business model, plus the key long and short arguments.

Every report can be exported as Markdown, so users can paste it into their own AI tools.

**v1 scope:** U.S. domestic SEC filers (10-K/10-Q), including recent IPOs. AI analysis covers S&P 500 members plus the five test tickers (`lib/coverage`, `pnpm update:sp500`); other filers get filings, financials, and prices. Foreign filers and ADRs (20-F, 6-K, IFRS) are out of scope until v2. Don't build for them, but don't hard-code assumptions that would block adding them later.

The full spec is in `docs/spec.md`, covering data sources, schema, refresh rules, and metering. Read it before starting any feature. If the code and the spec disagree, stop and ask.

## Stack

- **App:** Next.js (App Router) + TypeScript (strict). Use server components and route handlers by default.
- **Database + auth:** Supabase (Postgres, Supabase Auth). Schema changes go through SQL migrations in `supabase/migrations/`.
- **Styling:** Tailwind CSS.
- **Charts:** TradingView Lightweight Charts. Keep its required attribution link visible on the chart.
- **AI:** Anthropic SDK (Claude API).
- **Payments:** Stripe. Not built yet.
- **Tests:** Vitest.
- **Package manager:** pnpm.

## Design rules

- **Square corners everywhere.** `borderRadius` is set to `0` in the Tailwind config. Never use `rounded-*` classes or inline border-radius. This applies to buttons, inputs, cards, modals, tooltips, chart containers, and badges.
- The UI should be clean and minimal: lots of whitespace, a restrained neutral palette with one accent color, and clear type hierarchy. Use thin 1px borders instead of shadows. The one exception is green and red on the big-move chart arrows and the volatility and beta sliders.
- Every data card shows an "as of" date.
- Every AI output and every export ends with this disclaimer: "For research purposes only. Not investment advice."
- Long/short points go under "Bull (long) arguments" and "Bear (short) arguments" headers, as bullets with a short bold intro. They're arguments investors make, never recommendations. State each as the argument itself, with its source linked and dated. Name who holds a view only when they're notable (well-known investors and short sellers such as Michael Burry, recognized industry experts, the company, regulators), never an ordinary analyst. Allegations always name who makes them and are never stated as fact.
- Never show analyst price targets or buy/sell ratings, in bull and bear arguments or in big-move reasons. Tendies gives retail investors tools for their own research, not recommendations.

## Architecture rules

- **Never call a data provider from UI code or route handlers.** Provider clients live in `lib/providers/` and are called only by ingestion jobs in `lib/ingest/`. Features read from the database through `lib/data/`.
- **The database is the cache.** Market data is shared per ticker across all users. Follow the refresh and lazy-refresh rules in `docs/spec.md`, using stale-while-revalidate.
- **All LLM calls go through `lib/llm/`.** Model names live in config, not in call sites. Default to `claude-haiku-5-5` for extraction and event or earnings summaries, and `claude-sonnet-5-5` for business-model, long/short, and comps narratives. Store `input_hash`, `model`, and `prompt_version` with every summary.
- **Credits are a ledger.** A user's balance is `SUM(credit_ledger.delta)`. Never store a mutable balance column.
- **Export reads only from the database,** so it always matches what the user saw.

## Data providers

- **SEC EDGAR** handles fundamentals, filings, earnings releases, and filing text. It's free and needs no key.
  - Every request must send `User-Agent: ${SEC_USER_AGENT}`.
  - Route all EDGAR calls through a single throttled queue, capped at 8 requests/second. The SEC limit is 10.
- **Marketstack** handles end-of-day prices.
  - The current key is on the free tier: **100 requests per month total**, non-commercial use only. Treat every request as precious.
  - **Marketstack bills one request per ticker in a call, not one per call.** A call for 5 tickers uses 5 requests, so batching saves no quota.
  - Fetch the full date range for a ticker in one call, store it, and afterwards only fetch new days.
  - SPY is the market benchmark for beta, refreshed weekly into `benchmark_bars`. Index data itself needs a paid plan.
  - In dev and tests, read from fixtures in `fixtures/marketstack/`. Only call the live API when `MARKETSTACK_LIVE=true`.
  - Log every live call with a running monthly request count, and refuse any call that would take it past `MARKETSTACK_MONTHLY_LIMIT` (90 on the free tier; about 9,000 on Basic).
- **v1 has no paid news feed.** Chart markers come from EDGAR events: 8-K items, earnings releases (8-K Item 2.02 / Exhibit 99.1), 10-K/10-Q filings, and Form 4. The bull and bear arguments and the reasons for big price moves use Keenable web search (`lib/providers/keenable/`), handed to Claude through a search tool so it cites each result, with each source linked and dated. Without `KEENABLE_API_KEY` they fall back to Claude's built-in web search.

## Secrets

All secrets go in `.env.local`, which is never committed. Keep `.env.example` up to date with variable names only.

```
MARKETSTACK_API_KEY=
MARKETSTACK_LIVE=false
MARKETSTACK_HISTORY_DAYS=365
MARKETSTACK_MONTHLY_LIMIT=90
SEC_USER_AGENT="Tendies aadi.agrawal05@gmail.com"
ANTHROPIC_API_KEY=
LLM_LIVE=false
LLM_MONTHLY_BUDGET_USD=2
KEENABLE_API_KEY=
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=
SUPABASE_SERVICE_ROLE_KEY=
DATABASE_URL=
DEBUG_ROUTES=false
```

- `DATABASE_URL` is the Supabase Postgres connection string (transaction pooler) used by server code. When it's unset in local dev, the app uses PGlite in `.data/pglite`, migrated automatically. Apply new migrations to Supabase with `pnpm db:migrate`.
- Only one process may open `.data/pglite` at a time. Stop `pnpm dev` before any script that opens it.
- `MARKETSTACK_HISTORY_DAYS` sets the first price backfill. The free tier allows 365.
- `LLM_LIVE=true` allows live Claude calls. Tests never make them. `LLM_MONTHLY_BUDGET_USD` is a hard cap checked against the `llm_calls` ledger before each call.
- `DEBUG_ROUTES=true` enables `/api/debug/*` in production. It is always on in dev.

Never put a key in client code, a fixture, a test, a log line, or a commit.

## Test tickers

Every data-layer change must pass on all five tickers:

| Ticker | Why it's in the set |
| --- | --- |
| AAPL | Mega-cap. Fiscal year ends in late September |
| NVDA | Fiscal year ends in late January, so fiscal labels run about a year ahead of the calendar |
| GPRE | Small cap with thinner data |
| SPCX | SpaceX. IPO'd June 12, 2026, so history is short: S-1 plus few periodic filings. Must degrade gracefully |
| JPM | Bank. There is no standard "revenue," and EV multiples don't apply. Comps use P/E, P/B, ROE |

CDLR (Cadeler, a 20-F filer with ADSs) is the planned test case for v2 foreign-filer support. Don't add it before then.

## Conventions

- Store dates and timestamps in UTC. Convert to market time (ET) only for display.
- Money values are numbers in the reporting currency, with a `unit` or `currency` field. Never format values in the data layer.
- Name financial metrics in snake_case using the normalized names in `metric_map`, such as `revenue`, `net_income`, and `eps_diluted`.
- Keep functions small and typed. No `any`.
- Work one feature per git branch. Commit in small, working steps with clear messages.
- Before calling a task done, run `pnpm lint && pnpm typecheck && pnpm test`.
