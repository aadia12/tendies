-- llm_calls: append-only spend ledger for Claude API calls. A row is written with a worst-case
-- estimate before the call and settled to the actual cost after it, so concurrent jobs can't
-- overrun the monthly budget. Costs are integer micro-dollars. Never stores prompts or the key.
create table public.llm_calls (
  id             bigint generated always as identity primary key,
  month_key      text not null check (month_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),  -- UTC month
  called_at      timestamptz not null default now(),
  purpose        text not null,
  ticker         text,
  model          text not null,
  prompt_version text not null,
  input_hash     text not null,
  status         text not null default 'reserved' check (status in ('reserved', 'ok', 'refused', 'error')),
  input_tokens   integer not null default 0,
  output_tokens  integer not null default 0,
  cost_micros    bigint not null check (cost_micros >= 0)
);
create index llm_calls_month_idx on public.llm_calls (month_key);

alter table public.llm_calls enable row level security;
