# Tendies — Data Sources, Schema & Refresh Rules

Oct 24, 2026 · @Aadi

## Summary

Launch on about $10–$50/month of data fees: SEC EDGAR for all fundamentals and filings ($0), one cheap licensed end-of-day price feed, and filing-driven events in place of a paid news feed. Fully free price data is not possible once other people see it. Every free price tier checked is licensed for personal use only.

| Data | Launch pick | Cost/month |
| --- | --- | --- |
| Financials, filings, earnings releases, business text | SEC EDGAR | $0 |
| Daily prices (end of day) | Marketstack Basic, if display is confirmed in writing; else a Tiingo redistribution quote | $9.99, or quote |
| News and chart markers | EDGAR events (8-K, earnings releases, Form 4) + company press releases | $0 |
| AI summaries | LLM API, cached per ticker | Usage-based |
| Fallback if cheap display fails | Intrinio Startup (prices + fundamentals, display license) | $333 to start |

**Two rules that keep it cheap:**

- Use end-of-day prices only. Daily refresh already matches your cache plan, and it avoids real-time exchange fees.
- While only you can see the app, free personal tiers are fine for building. The moment a tester sees prices, you need the display license.

## Provider picks by data type

Prices are the only data type you must pay for at launch, and the license, not the price tag, is the constraint. Most cheap plans forbid showing data to anyone but the subscriber.

### Prices: who lets you show data to users

| Provider | Plan | Price/month | Show to your users? |
| --- | --- | --- | --- |
| [Intrinio](https://intrinio.com/blog/a-new-intrinio-for-the-ai-era) | Startup | $333 for 6 months, $666 for 6 months, then $999–$1,499 ([sources differ](https://multiples.vc/compare/intrinio-api-alternatives)) | Yes. Display license included |
| [Marketstack](https://us.fitgap.com/products/022495/marketstack-api) | Basic / Professional | $9.99 (10k requests) / $49.99 (100k) | Plans list "commercial use." Display not explicit. Confirm in writing |
| [Tiingo](https://www.tiingo.com/documentation/general) | Commercial | $50 ($499/year) ([pricing](https://www.tiingo.com/blog/best-stock-price-api/)) | No, internal only. Redistribution is a flat rate by email quote, with startup pricing for under 5 employees |
| [Massive](https://massive.com/knowledge-base/article/which-plan-do-i-need-to-show-massive-data-in-my-app) (formerly Polygon) | Basic / Starter | $0 / $29 | No. Showing anyone, even testers, needs [Stocks Business at $2,499](https://massive.com/business) |
| [FMP](https://site.financialmodelingprep.com/insights/platform/can-you-use-fmp-data-in-a-public-app-website-or-client-dashboard) | Starter–Ultimate | $22–$149 ([pricing](https://multiples.vc/compare/api-pricing)) | No. Needs a separate Data Display and Licensing Agreement |
| [EODHD](https://apis.io/plans/eodhd/eodhd-plans-pricing/) | All World | $19.99 | No. Commercial use needs a custom-priced Startups plan |
| [Finnhub](https://geekflare.com/guides/best-stock-market-api/) | Free | $0 | No. Personal use only |

**Recommendation:** email Marketstack and Tiingo this week with your use case ("display end-of-day charts and derived ratios to logged-in users, under 5 employees"). Take the cheaper written yes. If both fail, Intrinio Startup is the self-serve fallback and also covers normalized fundamentals.

### Everything else

| Data | v1 source | Cost | Later upgrade |
| --- | --- | --- | --- |
| Financial statements | EDGAR XBRL companyfacts | $0 | Intrinio normalized fundamentals, if tag mapping becomes a time sink |
| Comps peer set | AI-picked (`method = 'llm'`, Sonnet, no web search), stored as a `peers` summary. From the latest 10-K (or S-1) it lists the business lines with their revenue shares, then up to 4 peers per line ranked by industry, then U.S. listing, then size (about 0.1-10x market cap). 7 seats are shared out by revenue, and every line with at least 5% of revenue gets one, so a multi-business company gets peers for each part. A company may stand in for two lines but is listed once. Peers are direct competitors first (same kind of product, same customers), then near fits from the same industry. Every peer must be a U.S.-listed 10-K filer whose EDGAR name matches the AI's. Direct competitors that don't file with the SEC (foreign or private, such as Samsung) are named under the table (`comp_sets.other_competitors`). Hand-picked sets (`method = 'manual'`, `lib/comps/manual-peers.ts`) for the test tickers when AI is off or over budget | About $0.03 per ticker per 10-K, plus one Marketstack request per new peer | Vendor peer lists |
| Comps multiples (P/E, EV/Sales) | Computed on read: your price feed × EDGAR shares and financials. The AI explanation leads with the measure that matters most, chosen in code: price-to-book for banks; EV/EBITDA (or EV/Sales) when the company's P/E is very high or not meaningful, a third of peers' are, or margins are thin; otherwise P/E. It gets the company's figures against the peer median, labeled similar, higher, or far higher, and no peer-by-peer figures. Peers' latest closes come from one `/eod/latest` call (one metered request per peer) per comp set | $0 extra | — |
| Earnings dates (past) | EDGAR 8-K Item 2.02 filing date | $0 | — |
| Earnings dates (next) | Estimated from past cadence, labeled "est." | $0 | Vendor earnings calendar |
| Earnings content | 8-K Exhibit 99.1 press release, AI-summarized | $0 | Licensed transcripts |
| News markers on chart | EDGAR events + company IR press releases | $0 | Licensed news feed with display rights |
| Analyst estimates | Not in v1 | — | Vendor consensus data |
| Bank comps (e.g. JPM) | P/E, P/B, ROE instead of EV multiples. "Revenue" falls back to total net revenue | $0 | — |
| Business model text | 10-K Items 1 and 7, fed to the LLM. Recent IPOs with no 10-K use the S-1. Sections are found by rules (Item headings, then plain headings such as "Risk Factors"); when the rules miss one, Haiku reads the filing's heading list and gives each section's start and end line, which also covers layouts like the 20-F's for v2 | LLM cost only; the AI backup is about $0.003 per filing, only when needed | — |
| Reasons for big price moves | Keenable web search fed to Haiku through a search tool (up to 4 searches, with date filters around each move), from trustworthy outlets, kept only with a source dated around the move. An analyst's change of view can be a reason, but never with its price target or rating; saved reasons that mention one are hidden on read | About $0.004 per ticker; Keenable free tier (100,000 searches a month) | Licensed news feed |
| Beta and volatility | Calculated on read from stored closes and SPY, an ETF tracking the S&P 500 (index data needs a paid plan) | 1 Marketstack request per weekly refresh | Longer history on a paid plan |
| Bull and bear arguments | Our figures and 10-K/S-1 excerpts plus Keenable web search (3 searches, at most 2 results per site), each source linked and dated. Sources must be reliable (company releases, regulators, major news organizations, trade publications), from a mix of outlets. Each is stated as the argument itself; only notable people (such as Michael Burry), the company, or regulators are named, and allegations are always attributed. Arguments that mention price targets or buy/sell ratings are dropped | About $0.10 per ticker | Licensed news and transcripts |

### AI coverage

New AI text (business description, AI peer pick, comps explanation, bull and bear arguments, big-move reasons, event summaries) is written only for S&P 500 companies plus the five test tickers (`lib/coverage`, refreshed with `pnpm update:sp500` from the public constituents list). Every other U.S. filer still gets filings, financials, prices, and the chart, with a note that AI analysis covers S&P 500 companies for now. Text already written stays readable if a company leaves the index. A first view of a covered company loads its data while the reader waits, then writes the AI text in the background, and the page fills in as each part lands.

## Research page tabs

The product is for retail investors, so every page stays simple and free of jargon.

| Tab | What it shows |
| --- | --- |
| Overview | Price chart with event and big-move markers, volatility and beta sliders, Key Metrics (5-8 rows, including up to 2 AI-pulled business metrics), plain-English company description, comps table with a short AI explanation, bull and bear arguments. Sections fill in from top to bottom |
| Financials | Every stored metric by quarter or year. Clicking a metric charts it |
| Comps | The comps table, where readers can add and remove tickers. Their picks live in the URL and never change the stored comp set. New tickers get a light ingest and one metered latest-price call if due |
| Earnings | Past earnings and the estimated next report |
| Bull & Bear | 3 bull (long) and 3 bear (short) arguments, each with a short bold intro and linked, dated sources |
| Filings | Latest filings, filterable by type |

## What SEC EDGAR can and can't cover

EDGAR can supply roughly 60% of the product's data for $0: all fundamentals, earnings releases, and the source text for AI summaries. It cannot supply prices, news articles, transcripts, or analyst estimates. Access is free with no API key. You must send a User-Agent header with contact info and stay under 10 requests/second ([SEC: Accessing EDGAR Data](https://www.sec.gov/os/accessing-edgar-data)). SEC filings are U.S. government records, so displaying and summarizing them carries no redistribution license.

| Need | EDGAR source | Notes |
| --- | --- | --- |
| Ticker → company ID | `sec.gov/files/company_tickers.json` | Maps ticker to CIK; refresh daily |
| Filing list and dates | `data.sec.gov/submissions/CIK##########.json` | Form type, filing date, document URLs |
| Financial statements | `data.sec.gov/api/xbrl/companyfacts/CIK##########.json` | Every XBRL fact the company reported, by period |
| Comps across companies | `data.sec.gov/api/xbrl/frames/...` | One metric for all filers in one period. Good for peer tables |
| Earnings date + release | 8-K with Item 2.02, Exhibit 99.1 | The press release itself. Best free substitute for transcripts |
| Business model, risks | 10-K Items 1, 1A, 7 | Primary input for the AI long/short summary |
| Shares outstanding | `dei:EntityCommonStockSharesOutstanding` | Needed with price to compute market cap |
| Industry for peers | SIC code in submissions | Coarse. Plan an LLM or manual peer override |
| Insider buys/sells | Form 4 | Optional chart markers |

**EDGAR does not cover:**

- Stock prices and therefore market cap, P/E, and EV multiples
- News articles from publishers
- Earnings call transcripts
- Analyst consensus estimates and price targets

**Parsing gotchas to plan for:**

- Companies use different tags for the same line, such as `Revenues` vs `RevenueFromContractWithCustomerExcludingAssessedTax`. You need a mapping table to normalize them.
- XBRL has no standalone Q4. Derive Q4 as fiscal year minus the first three quarters.
- Foreign filers on 20-F use IFRS tags, report quarterly news on 6-K, and often trade as ADSs with a share ratio. v1 covers U.S. domestic filers only (10-K/10-Q). Foreign filers are planned for v2.
- Banks don't report a standard revenue line. Map net interest income and total net revenue, and fall back to total net revenue for `revenue`.

## Data schema

The tables fall into two groups: shared market data, cached once per ticker for all users, and per-user records. Every feature reads from the shared tables. No feature calls a provider directly.

### Shared market data (one copy per ticker)

| Table | Primary key | Main fields | Used by |
| --- | --- | --- | --- |
| `tickers` | `ticker` | `cik`, `name`, `exchange`, `sic_code`, `fiscal_year_end`, `filer_type` (`domestic`, `recent_ipo`; v2 adds `foreign`), `ipo_date`, `is_bank` (bool), `is_active`, `updated_at` | All features |
| `price_bars` | `ticker`, `date` | `open`, `high`, `low`, `close`, `adj_close`, `volume`, `source` | Chart, comps |
| `filings` | `accession_no` | `ticker`, `form`, `filed_at`, `period_end`, `items[]`, `doc_url`, `text_extracted` (bool) | Events, AI summaries |
| `filing_sections` | `accession_no`, `section` | `section` (e.g. `10K_1A_risk`), `text`, `token_count` | AI summaries |
| `financial_facts` | `ticker`, `metric`, `period_type`, `period_end` | `fiscal_year`, `fiscal_period`, `value`, `unit`, `source_tag`, `accession_no`, `is_derived` (for Q4) | Comps, earnings |
| `metric_map` | `source_tag` | `metric` (normalized name, e.g. `revenue`), `priority` | Normalizing XBRL tags |
| `events` | `id` | `ticker`, `date`, `type` (`earnings`, `8k`, `periodic_filing`, `insider`, `press_release`, `news`), `title`, `source_url`, `accession_no`, `summary_id` | Chart markers, alerts |
| `earnings` | `ticker`, `fiscal_year`, `fiscal_period` | `report_date`, `is_estimated_date`, `release_accession`, `revenue`, `eps_diluted`, `summary_id` | Chart, earnings card |
| `comp_sets` | `ticker` | `peers[]`, `requested_peers[]` (the source's list before validation dropped any), `peer_details` (jsonb: name, rationale, and business line per peer), `business_lines` (jsonb: name, revenue share, reported or estimated, description), `method` (`sic`, `llm`, `manual`), `chosen_at` (when the peers were chosen), `updated_at` | Comps table |
| `ai_summaries` | `id` | `ticker`, `kind` (`business_model`, `long_short`, `earnings`, `event`, `comps`, `key_metrics`, `price_moves`, `peers`), `content_json`, `input_hash`, `model`, `prompt_version`, `generated_at`, `expires_at` | AI cards, export |
| `refresh_log` | `source`, `key` | `last_fetched_at`, `status`, `etag`, `error` | Cache scheduler |
| `ticker_directory` | `ticker` | `cik`, `name`, `search_name`, `position` (place in the SEC's list, roughly largest first) | Search by company name or ticker |
| `benchmark_bars` | `symbol`, `date` | `close`, `adj_close`, `source` | Beta and volatility |
| `llm_calls` | `id` | `month_key`, `purpose`, `ticker`, `model`, `prompt_version`, `input_hash`, `status`, `input_tokens`, `output_tokens`, `cost_micros` | Claude API spend ledger, monthly budget cap |

### Data retention

Only what the pages use is stored, so the free Supabase plan (500 MB) holds the S&P 500 and their peers at about 0.4 MB per company. Ingest stores filings in the window and prunes what has aged out on every refresh (`lib/ingest/retention.ts`); `pnpm db:prune` catches up companies nobody has opened.

| Data | Kept for |
| --- | --- |
| Insider trades (Form 4) and their events | 2 years (chart markers cover 1 year) |
| 10-K, 10-Q, earnings releases (8-K Item 2.02), financial facts, earnings rows | 10 years (the Financials tab shows 8 annual periods) |
| Other filings and their events | 5 years |
| IPO registration filings (S-1, S-1/A, 424B4) | Always (they date the IPO) |

### Per-user records

| Table | Primary key | Main fields | Used by |
| --- | --- | --- | --- |
| `profiles` | `id` (= `auth.users.id`) | `email`, `plan` (`free`, `pack`, `subscriber`), `sub_status`, `sub_period_end`, `stripe_customer_id`, `created_at` | Auth, billing |
| `unlocks` | `user_id`, `ticker` | `period_key`, `unlocked_at`, `credit_source` (`free`, `pack`, `subscription`) | Saved analyses, metering |
| `credit_ledger` | `id` | `user_id`, `delta`, `reason` (`free_grant`, `pack_purchase`, `sub_reset`, `unlock`), `stripe_ref`, `created_at` | Balance, audit |
| `follows` | `user_id`, `ticker` | `created_at` | Alerts (subscribers only) |
| `alert_deliveries` | `user_id`, `event_id` | `channel`, `sent_at` | De-duplicating alerts |

**Design notes:**

- `profiles` extends Supabase Auth's built-in `auth.users` table. Never create a second user table; every `user_id` references `auth.users.id`.
- `input_hash` on `ai_summaries` is a hash of the source data fed to the LLM. If the hash hasn't changed at refresh time, skip regeneration. That saves most weekly LLM spend on quiet tickers.
- `prompt_version` lets you regenerate every summary after you improve a prompt, without guessing which rows are stale.
- A user's balance is `SUM(credit_ledger.delta)`. Never store it as a mutable number, so billing disputes have an audit trail.
- Export reads only from these tables, so the export always matches what the user saw. Readers can copy or download Markdown, which summarizes prices rather than listing every daily close, or save a PDF through the browser's print window, using a print layout of the Overview.

## Refresh rules and cache policy

Refresh on events, not just on timers. A new filing triggers the expensive work, and a quiet ticker costs almost nothing to keep fresh. Only "active" tickers get scheduled refreshes. Active means unlocked or followed by any user in the last 30 days. Every other ticker refreshes lazily the next time someone opens it.

| Data | Scheduled refresh (active tickers) | Event trigger | Lazy refresh on open if older than |
| --- | --- | --- | --- |
| Ticker list (`company_tickers.json`), stored in `ticker_directory` for company name search | Daily, 6:00 a.m. ET | — | 24 hours |
| Daily price bars | Daily, about 6:30 p.m. ET after close | — | 1 trading day |
| Filings and events | Every 30 min, 6 a.m.–10 p.m. ET, followed tickers only | — | 24 hours |
| Financial facts | Never on a timer | New 10-K, 10-Q, or amendment | — |
| Earnings record | Never on a timer | New 8-K with Item 2.02 | — |
| Next earnings date (est.) | Never on a timer | Recomputed after each earnings record | — |
| Comp set (peers) | Quarterly | New 10-K or S-1 (the AI pick's `input_hash` covers the filing text only, so prices and 10-Qs don't trigger a re-pick). A rebuild within 90 days reuses the stored pick | 90 days |
| Comps multiples | Recomputed on every read from stored prices and facts (no LLM); peers' closes refreshed by one `/eod/latest` call (one metered request per peer) | New financial facts | 1 trading day |
| AI: comps explanation | Weekly, only if `input_hash` changed. Written for the stored peer set only, not a reader's custom peers | New 10-K or 10-Q in peer set | 7 days |
| AI: business metrics (units, customers, stores) | Never on a timer. Each value must appear in a quote from the filing or it's dropped | New 10-K or 10-Q | — |
| AI: business model (plain-English description with revenue mix and big revenue changes) | Weekly, only if `input_hash` changed | New 10-K or 10-Q | 7 days |
| AI: reasons for big price moves | Each date once, when the Overview is opened and a new big move exists. Skips days a filing explains | New big move | — |
| Market benchmark (SPY) | Weekly | — | 7 days |
| AI: bull and bear arguments | Only when the Overview or Bull & Bear tab is opened, and last, after the sections above it. Web results can't be hashed, and each run costs about $0.10, so not weekly | New 10-K, 10-Q, or earnings | 30 days |
| AI: earnings summary | Generated once, never refreshed | First time someone opens the earnings marker. Alerts will generate at send time | — |
| AI: event summary | Generated once, never refreshed | First time someone opens the event's marker, so credits go only to filings people read. Alerts will generate at send time | — |

**Serving rules:**

- **Stale-while-revalidate.** If cached data is past its lazy threshold, serve it immediately and refresh in the background. Users never wait on a refresh, except for a ticker's very first view.
- **Cold start.** The first view of a never-seen ticker builds everything synchronously behind a loading screen. That costs one EDGAR pull (about 3 requests), one price backfill, and 3–4 LLM calls.
- **Show an "as of" date on every card.** It sets honest expectations and covers you when data lags.
- **Respect EDGAR's 10 requests/second.** Run all EDGAR fetches through one throttled queue with your contact User-Agent.

## Usage metering, saved analyses, and alert gating

One analysis = unlocking one ticker for one user, and an unlock is permanent. The user can reopen and export that ticker forever at no extra cost. Following is a subscriber-only feature layered on top of unlocks.

| Plan | Unlocks | Expire? | Follow + alerts | Export |
| --- | --- | --- | --- | --- |
| Free (login required) | 5 lifetime | Never | No | Yes, unlocked tickers |
| Pack ($10) | +10 lifetime, stackable | Never | No | Yes, unlocked tickers |
| Subscriber ($15/month) | 60 per billing period | Unused credits reset each period | Yes, any unlocked ticker | Yes, unlocked tickers |

**Metering rules:**

1. Opening a ticker that is already unlocked never costs a credit.
2. A new unlock spends credits in this order: free grants, then the current subscription period, then pack credits. Packs never expire, so they go last.
3. `period_key` on `unlocks` records which billing period a subscriber unlock counted against. Usage this period = unlocks with the current `period_key` and `credit_source = subscription`.
4. Every grant and spend writes a `credit_ledger` row. The balance is the sum of that ledger.
5. Saved analyses page = the user's `unlocks`, newest first, each showing the latest cached data.

**Follow and alert rules:**

1. Follow requires an active subscription and an unlocked ticker. Following costs no credit.
2. If the subscription lapses, follows are paused, not deleted, and alerts stop. Resubscribing resumes them.
3. Alerts fire on new `events` rows for followed tickers: earnings release, 8-K, 10-K/10-Q, and optionally insider trades. Each alert carries the cached AI event summary.
4. `alert_deliveries` prevents duplicate sends. Email first. Add push and a daily digest option later.

**Logged-out visitors** see search, the company name, and a short business description from the 10-K. Charts and AI cards sit behind login. That keeps price data, and your display license exposure, inside the account wall.

## Open questions and risks

- [ ] **Price display license.** Get a written yes from Marketstack or a Tiingo redistribution quote before any tester sees the app. This is the single biggest cost swing: about $10/month versus $333+.
- [ ] **Free-tier unlocks after data refreshes.** Recommended: free users keep seeing refreshed data on their 5 tickers. The shared cache makes that nearly free, and it keeps them coming back.
- [ ] **XBRL tag mapping.** Budget a few days to build `metric_map` for about 30 core metrics, and test it on 50 diverse tickers. Inconsistent tags are where free fundamentals cost you time instead of money.
- [x] **v1 scope: U.S. domestic filers** (10-K/10-Q), including recent IPOs that only have an S-1 and a few 10-Qs. Out of scope until v2: foreign filers and ADRs (20-F, 6-K, IFRS, ADS ratios; CDLR is the planned test case), ETFs, and funds. Searching an out-of-scope ticker shows a "not supported yet" message and costs no credit.
- [ ] **Compliance wording.** Frame long/short points as arguments investors make, never show analyst price targets or ratings, add a not-investment-advice disclaimer to every report and export, and have a lawyer review it before launch. Include AI-gathered web claims in that review: citation display, and allegations by short sellers about named companies.
- [ ] **News gap.** Filing-driven events cover earnings and material announcements but not media coverage or analyst moves. Revisit a licensed news feed once subscription revenue covers it.
- [ ] **LLM cost per cold start.** Measure the actual cost of the 3–4 calls on a few tickers, and confirm it stays well under $0.25, your subscription revenue per analysis.

## Sources

- [SEC: Accessing EDGAR Data](https://www.sec.gov/os/accessing-edgar-data)
- [Massive: Which plan do I need to show data in my app?](https://massive.com/knowledge-base/article/which-plan-do-i-need-to-show-massive-data-in-my-app) · [Massive business pricing](https://massive.com/business)
- [Tiingo: Permitted use of data](https://www.tiingo.com/documentation/general) · [Tiingo plan prices](https://www.tiingo.com/blog/best-stock-price-api/)
- [Intrinio: new plans](https://intrinio.com/blog/a-new-intrinio-for-the-ai-era) · [Intrinio pricing comparison](https://multiples.vc/compare/intrinio-api-alternatives)
- [FMP: data display rules](https://site.financialmodelingprep.com/insights/platform/can-you-use-fmp-data-in-a-public-app-website-or-client-dashboard) · [FMP prices](https://multiples.vc/compare/api-pricing)
- [EODHD plans](https://apis.io/plans/eodhd/eodhd-plans-pricing/) · [Marketstack plans](https://us.fitgap.com/products/022495/marketstack-api) · [Free-tier licensing overview](https://geekflare.com/guides/best-stock-market-api/)
