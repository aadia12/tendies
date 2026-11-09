-- AI-picked comp sets (comp_sets.method = 'llm'). The pick itself is an ai_summaries row (kind
-- 'peers') with its input_hash, model, and prompt_version. The comp set keeps what readers see:
--   business_lines: [{"name": "Starlink internet", "sharePct": 55, "basis": "reported", "description": "..."}],
--                   most revenue first; each peer_details entry names its line in "line"
--   chosen_at:      when the peers were chosen (the AI pick, or the build for a hand-picked set).
--                   updated_at moves on every price refresh, so it can't say this.
alter table public.ai_summaries drop constraint ai_summaries_kind_check;
alter table public.ai_summaries add constraint ai_summaries_kind_check
  check (kind in ('business_model', 'long_short', 'earnings', 'event', 'comps', 'key_metrics', 'price_moves', 'peers'));

alter table public.comp_sets
  add column business_lines jsonb not null default '[]'::jsonb
    check (jsonb_typeof(business_lines) = 'array'),
  add column chosen_at timestamptz;
