-- Every ticker in the SEC's company list, for searching by company name. Most tickers here never
-- get a research page, which is why this is separate from public.tickers.
create table public.ticker_directory (
  ticker      text primary key,
  cik         text not null,
  name        text not null,
  search_name text not null,   -- lowercase words with punctuation removed
  position    integer not null -- place in the SEC's list, which runs roughly largest company first
);

alter table public.ticker_directory enable row level security;
