-- Daily closes for the market benchmark (SPY), used to work out each stock's beta. Separate from
-- price_bars, which belongs to companies in public.tickers: SPY is an ETF and has no CIK or filings.
create table public.benchmark_bars (
  symbol    text not null,
  date      date not null,
  close     double precision not null,
  adj_close double precision,
  source    text not null,
  primary key (symbol, date)
);

alter table public.benchmark_bars enable row level security;

-- One AI run over a ticker's big price moves. Saved even when no reason was found, so a date is
-- searched only once.
alter table public.ai_summaries drop constraint ai_summaries_kind_check;
alter table public.ai_summaries add constraint ai_summaries_kind_check
  check (kind in ('business_model', 'long_short', 'earnings', 'event', 'comps', 'key_metrics', 'price_moves'));

-- A big-move marker has no filing behind it, so the existing unique key doesn't cover it.
create unique index events_price_move_day on public.events (ticker, date) where type = 'news';
