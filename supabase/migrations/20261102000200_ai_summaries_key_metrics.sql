-- Business-specific metrics (units sold, customers, stores) pulled from filings by AI.
alter table public.ai_summaries drop constraint ai_summaries_kind_check;
alter table public.ai_summaries add constraint ai_summaries_kind_check
  check (kind in ('business_model', 'long_short', 'earnings', 'event', 'comps', 'key_metrics'));
