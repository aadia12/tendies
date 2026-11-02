-- Marketstack bills one request per ticker in a call, not one per call. The ledger now records how
-- many requests each call used, and past batched calls are corrected from their stored endpoint.
alter table public.provider_calls
  add column requests integer not null default 1 check (requests > 0);

update public.provider_calls
set requests = coalesce(cardinality(regexp_split_to_array(substring(endpoint from 'symbols=([^&]*)'), '%2C|,')), 1)
where provider = 'marketstack';
