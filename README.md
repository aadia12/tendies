# Tendies

**Clean, AI-assisted stock research pages for retail investors.**

Search any U.S. company that files with the SEC and get one page with a price chart annotated with SEC filing events, a comps table, recent earnings and news, and a plain-English summary of the business with the main bull and bear arguments. Every report exports to Markdown so you can paste it into your own AI tools.

> For research purposes only. Not investment advice.

![Apple's research page: price chart with earnings, 8-K and big-move markers, and the AI explanation of a 6.1% drop](docs/images/research-page.png)

![Apple's comps table with an AI explanation, and sourced bull and bear arguments](docs/images/comps-and-bull-bear.png)

## Features

- **Price chart with event markers.** Earnings releases, 8-Ks, 10-K/10-Qs and Form 4 filings are pinned to the chart. Click a marker to read its AI summary.
- **Comps table with AI analysis.** An AI peer picker builds the comp set from the company's mix of businesses. Multiples adapt to the company (banks like JPM use P/E, P/B and ROE instead of EV multiples).
- **Big-move explanations.** Large price moves are flagged and explained using cited, dated web sources.
- **Business summary and bull/bear arguments.** Every argument is sourced and dated, with no price targets or buy/sell ratings.
- **Risk metrics.** Volatility, and beta measured against SPY.
- **Markdown export.** Exports are read straight from the database, so they always match what's on screen.

**Coverage:** AI analysis for all S&P 500 members. Any other U.S. domestic SEC filer still gets filings, financials and prices.

## How it works

```
SEC EDGAR ──┐
Marketstack ├─► lib/providers ─► lib/ingest (jobs) ─► Postgres ─► lib/data ─► Next.js UI
Web search ─┘                         │                                 └─► Markdown export
                                      └─► lib/llm (Claude, budget-capped)
```

- **The database is the cache.** Market data is fetched once per ticker, shared across users, and refreshed with stale-while-revalidate. UI code and API routes never call a data provider directly.
- **Rate- and cost-aware ingestion.** All EDGAR requests go through one throttled queue (8 req/s, under the SEC's limit of 10). Marketstack calls are metered against a monthly quota. Every LLM call is checked against a hard monthly dollar budget recorded in an `llm_calls` ledger.
- **Reproducible AI output.** Each summary stores its `input_hash`, `model` and `prompt_version`. Lighter models handle extraction and event summaries; stronger models write the business, bull/bear and comps narratives.
- **Data normalization.** XBRL facts from EDGAR are mapped to standard metric names (`revenue`, `net_income`, `eps_diluted`, …). Fiscal calendars are handled correctly for companies like NVDA, whose fiscal year runs about a year ahead of the calendar.

## Tech stack

| Layer | Tools |
| --- | --- |
| App | Next.js (App Router), React, TypeScript (strict) |
| Data | PostgreSQL on Supabase, PGlite for local dev, SQL migrations |
| AI | Anthropic Claude API with tool-based web search |
| Data sources | SEC EDGAR, Marketstack (end-of-day prices), Keenable web search |
| Charts & UI | TradingView Lightweight Charts, Tailwind CSS |
| Validation & tests | Zod, Vitest (26 test suites) |

## Getting started

Requires Node 22.12+ and pnpm (`corepack enable` sets it up).

```bash
pnpm install
cp .env.example .env.local   # add your keys; leave the *_LIVE flags false to use fixtures
pnpm dev                     # http://localhost:3000
```

If `DATABASE_URL` is unset, the app runs on a local PGlite database in `.data/pglite` and migrates it automatically. With `MARKETSTACK_LIVE=false` and `LLM_LIVE=false`, it reads recorded fixtures and makes no paid API calls.

Useful scripts:

```bash
pnpm test          # Vitest suite
pnpm lint && pnpm typecheck
pnpm db:migrate    # apply migrations to Supabase
pnpm update:sp500  # refresh the S&P 500 coverage list
```

## Testing

Every data-layer change is tested against five tickers chosen for their edge cases:

| Ticker | Edge case |
| --- | --- |
| AAPL | Fiscal year ends in late September |
| NVDA | Fiscal labels run about a year ahead of the calendar |
| GPRE | Small cap with thin data |
| SPCX | 2026 IPO with very short history |
| JPM | Bank, with no standard "revenue" and no EV multiples |

## Roadmap

- Foreign filers and ADRs (20-F, 6-K, IFRS)
- Stock follow alerts and subscriptions (Stripe)
