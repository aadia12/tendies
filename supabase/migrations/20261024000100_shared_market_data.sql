-- Shared market data: one copy per ticker, shared by every user.
-- Written only by ingestion jobs (lib/ingest) using the service role; features read via lib/data.
-- RLS is enabled with no policies, so anon/authenticated clients can't read these tables directly.

create or replace function public.set_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- tickers
-- ---------------------------------------------------------------------------
create table public.tickers (
  ticker          text primary key check (ticker = upper(ticker) and length(ticker) between 1 and 10),
  cik             text not null check (cik ~ '^[0-9]{10}$'),
  name            text not null,
  exchange        text,
  sic_code        text,
  -- MMDD exactly as EDGAR reports it (e.g. AAPL '0926', NVDA '0131'). The actual 52/53-week end
  -- can differ by a few days; lib/calendar/fiscal.ts handles that.
  fiscal_year_end text check (fiscal_year_end ~ '^(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])$'),
  -- v2 adds 'foreign' by replacing this check constraint.
  filer_type      text not null check (filer_type in ('domestic', 'recent_ipo')),
  ipo_date        date,
  is_bank         boolean not null default false,
  -- Listed / not delisted. Whether a ticker gets scheduled refreshes is derived from unlocks/follows.
  is_active       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index tickers_cik_idx on public.tickers (cik);
create trigger tickers_set_updated_at before update on public.tickers
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- price_bars: end-of-day prices
-- ---------------------------------------------------------------------------
create table public.price_bars (
  ticker    text not null references public.tickers (ticker) on delete cascade,
  date      date not null,
  open      double precision,
  high      double precision,
  low       double precision,
  close     double precision not null,
  adj_close double precision,
  volume    bigint,
  currency  text not null default 'USD',
  source    text not null,
  primary key (ticker, date)
);

-- ---------------------------------------------------------------------------
-- filings
-- ---------------------------------------------------------------------------
create table public.filings (
  accession_no     text primary key check (accession_no ~ '^[0-9]{10}-[0-9]{2}-[0-9]{6}$'),
  ticker           text not null references public.tickers (ticker) on delete cascade,
  form             text not null,
  filing_date      date not null,          -- official EDGAR filing date (event/marker date)
  filed_at         timestamptz,            -- EDGAR acceptance timestamp, UTC
  period_end       date,                   -- reportDate: period of report / event date for 8-Ks
  items            text[] not null default '{}',
  primary_document text,
  doc_url          text,
  text_extracted   boolean not null default false
);
create index filings_ticker_form_date_idx on public.filings (ticker, form, filing_date desc);
create index filings_ticker_date_idx on public.filings (ticker, filing_date desc);

-- ---------------------------------------------------------------------------
-- filing_sections: extracted text that feeds AI summaries
-- ---------------------------------------------------------------------------
create table public.filing_sections (
  accession_no text not null references public.filings (accession_no) on delete cascade,
  section      text not null check (section ~ '^[0-9A-Z]+(_[0-9A-Z]+)?_[a-z_]+$'),  -- e.g. 10K_1A_risk, S1_business
  text         text not null,
  token_count  integer not null check (token_count >= 0),
  primary key (accession_no, section)
);

-- ---------------------------------------------------------------------------
-- metric_map: XBRL tag -> normalized metric
-- ---------------------------------------------------------------------------
create table public.metric_map (
  source_tag  text primary key check (source_tag ~ '^[a-z][a-z0-9-]*:[A-Za-z0-9]+$'),  -- namespaced, e.g. us-gaap:Revenues
  metric      text not null check (metric ~ '^[a-z][a-z0-9_]*$'),
  priority    smallint not null check (priority >= 1),     -- 1 = preferred tag for this metric
  period_kind text not null check (period_kind in ('duration', 'instant')),
  unit        text not null,                               -- XBRL unit to read, e.g. USD, USD/shares, shares
  statement   text not null check (statement in ('income', 'balance', 'cash_flow', 'bank')),
  unique (metric, priority)
);
create index metric_map_metric_idx on public.metric_map (metric);

-- ---------------------------------------------------------------------------
-- financial_facts: normalized fundamentals per period
-- ---------------------------------------------------------------------------
create table public.financial_facts (
  ticker        text not null references public.tickers (ticker) on delete cascade,
  metric        text not null,
  period_type   text not null check (period_type in ('annual', 'quarter', 'instant')),
  period_start  date,                     -- null for instants
  period_end    date not null,
  fiscal_year   integer not null,
  fiscal_period text not null check (fiscal_period in ('FY', 'Q1', 'Q2', 'Q3', 'Q4')),
  value         double precision not null,
  unit          text not null,
  source_tag    text not null references public.metric_map (source_tag),
  -- Soft reference: companyfacts cites filings older than the filings we store, so no FK.
  accession_no  text,
  filed_date    date,
  is_derived    boolean not null default false,       -- Q4 = FY - Q1..Q3, or quarter from YTD difference
  primary key (ticker, metric, period_type, period_end)
);
create index financial_facts_ticker_fiscal_idx on public.financial_facts (ticker, fiscal_year desc, fiscal_period);
create index financial_facts_ticker_period_idx on public.financial_facts (ticker, period_type, period_end desc);

-- ---------------------------------------------------------------------------
-- ai_summaries (created before events/earnings, which reference it)
-- ---------------------------------------------------------------------------
create table public.ai_summaries (
  id             uuid primary key default gen_random_uuid(),
  ticker         text not null references public.tickers (ticker) on delete cascade,
  kind           text not null check (kind in ('business_model', 'long_short', 'earnings', 'event', 'comps')),
  content_json   jsonb not null,
  input_hash     text not null,
  model          text not null,
  prompt_version text not null,
  generated_at   timestamptz not null default now(),
  expires_at     timestamptz
);
create index ai_summaries_ticker_kind_idx on public.ai_summaries (ticker, kind, generated_at desc);

-- ---------------------------------------------------------------------------
-- events: chart markers and alert triggers
-- ---------------------------------------------------------------------------
create table public.events (
  id           uuid primary key default gen_random_uuid(),
  ticker       text not null references public.tickers (ticker) on delete cascade,
  date         date not null,
  type         text not null check (type in ('earnings', '8k', 'periodic_filing', 'insider', 'press_release', 'news')),
  title        text not null,
  source_url   text,
  accession_no text references public.filings (accession_no) on delete cascade,
  summary_id   uuid references public.ai_summaries (id) on delete set null,
  created_at   timestamptz not null default now(),
  unique (ticker, accession_no, type)
);
create index events_ticker_date_idx on public.events (ticker, date desc);
create index events_created_idx on public.events (created_at desc);  -- alert fan-out scans new events

-- ---------------------------------------------------------------------------
-- earnings
-- ---------------------------------------------------------------------------
create table public.earnings (
  ticker            text not null references public.tickers (ticker) on delete cascade,
  fiscal_year       integer not null,
  fiscal_period     text not null check (fiscal_period in ('Q1', 'Q2', 'Q3', 'Q4')),
  period_end        date,
  report_date       date not null,
  is_estimated_date boolean not null default false,
  release_accession text references public.filings (accession_no) on delete set null,
  revenue           double precision,
  eps_diluted       double precision,
  currency          text,
  summary_id        uuid references public.ai_summaries (id) on delete set null,
  primary key (ticker, fiscal_year, fiscal_period)
);
create index earnings_ticker_report_idx on public.earnings (ticker, report_date desc);

-- ---------------------------------------------------------------------------
-- comp_sets
-- ---------------------------------------------------------------------------
create table public.comp_sets (
  ticker     text primary key references public.tickers (ticker) on delete cascade,
  peers      text[] not null default '{}',
  method     text not null check (method in ('sic', 'llm', 'manual')),
  updated_at timestamptz not null default now()
);
create trigger comp_sets_set_updated_at before update on public.comp_sets
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- refresh_log: last fetch per (source, key); drives the cache scheduler
-- ---------------------------------------------------------------------------
create table public.refresh_log (
  source          text not null,     -- edgar | marketstack | ingest
  key             text not null,     -- e.g. submissions:AAPL, eod:AAPL, ingest:AAPL
  last_fetched_at timestamptz not null,
  status          text not null check (status in ('ok', 'error', 'running', 'not_modified', 'skipped')),
  etag            text,
  error           text,
  primary key (source, key)
);

-- ---------------------------------------------------------------------------
-- provider_calls: append-only log of metered provider calls (Marketstack budget)
-- ---------------------------------------------------------------------------
create table public.provider_calls (
  id        bigint generated always as identity primary key,
  provider  text not null,
  month_key text not null check (month_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),  -- UTC month
  called_at timestamptz not null default now(),
  endpoint  text not null,          -- path + non-secret params only; never the access key
  ticker    text,
  status    text not null default 'reserved' check (status in ('reserved', 'ok', 'error'))
);
create index provider_calls_month_idx on public.provider_calls (provider, month_key);

alter table public.tickers         enable row level security;
alter table public.price_bars      enable row level security;
alter table public.filings         enable row level security;
alter table public.filing_sections enable row level security;
alter table public.metric_map      enable row level security;
alter table public.financial_facts enable row level security;
alter table public.ai_summaries    enable row level security;
alter table public.events          enable row level security;
alter table public.earnings        enable row level security;
alter table public.comp_sets       enable row level security;
alter table public.refresh_log     enable row level security;
alter table public.provider_calls  enable row level security;
