-- Per-user records. Every user_id references Supabase Auth's auth.users; there is no second user table.
-- Users may read their own rows. All writes (metering, billing, follows) go through server code
-- using the service role, so there are no insert/update policies.

create table public.profiles (
  id                 uuid primary key references auth.users (id) on delete cascade,
  email              text,
  plan               text not null default 'free' check (plan in ('free', 'pack', 'subscriber')),
  sub_status         text,               -- Stripe subscription status, e.g. active, past_due, canceled
  sub_period_end     timestamptz,
  stripe_customer_id text unique,
  created_at         timestamptz not null default now()
);

create table public.unlocks (
  user_id       uuid not null references auth.users (id) on delete cascade,
  ticker        text not null references public.tickers (ticker),
  period_key    text,                    -- billing period a subscription unlock counted against
  unlocked_at   timestamptz not null default now(),
  credit_source text not null check (credit_source in ('free', 'pack', 'subscription')),
  primary key (user_id, ticker)
);
create index unlocks_user_recent_idx on public.unlocks (user_id, unlocked_at desc);    -- saved analyses page
create index unlocks_ticker_recent_idx on public.unlocks (ticker, unlocked_at desc);   -- "active ticker" scan
create index unlocks_sub_period_idx on public.unlocks (user_id, period_key)
  where credit_source = 'subscription';

-- Balance = SUM(delta). Never store a mutable balance.
create table public.credit_ledger (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references auth.users (id) on delete cascade,
  delta      integer not null check (delta <> 0),
  reason     text not null check (reason in ('free_grant', 'pack_purchase', 'sub_reset', 'unlock')),
  stripe_ref text,
  created_at timestamptz not null default now()
);
create index credit_ledger_user_idx on public.credit_ledger (user_id, created_at);
-- Stripe webhooks can retry; one ledger row per (stripe_ref, reason).
create unique index credit_ledger_stripe_ref_uq on public.credit_ledger (stripe_ref, reason)
  where stripe_ref is not null;

create table public.follows (
  user_id    uuid not null references auth.users (id) on delete cascade,
  ticker     text not null references public.tickers (ticker),
  created_at timestamptz not null default now(),
  primary key (user_id, ticker)
);
create index follows_ticker_idx on public.follows (ticker);

create table public.alert_deliveries (
  user_id  uuid not null references auth.users (id) on delete cascade,
  event_id uuid not null references public.events (id) on delete cascade,
  channel  text not null default 'email' check (channel in ('email', 'push', 'digest')),
  sent_at  timestamptz not null default now(),
  primary key (user_id, event_id)
);

alter table public.profiles         enable row level security;
alter table public.unlocks          enable row level security;
alter table public.credit_ledger    enable row level security;
alter table public.follows          enable row level security;
alter table public.alert_deliveries enable row level security;

create policy profiles_select_own on public.profiles for select using (auth.uid() = id);
create policy unlocks_select_own on public.unlocks for select using (auth.uid() = user_id);
create policy credit_ledger_select_own on public.credit_ledger for select using (auth.uid() = user_id);
create policy follows_select_own on public.follows for select using (auth.uid() = user_id);
create policy alert_deliveries_select_own on public.alert_deliveries for select using (auth.uid() = user_id);
