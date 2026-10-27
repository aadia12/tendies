-- Comps: keep each peer's display name and the reason it was chosen alongside the ticker list,
-- so the research page and Markdown export read the full comp set from the database.
-- Shape: [{"ticker": "MSFT", "name": "Microsoft", "rationale": "..."}], in peers[] order.
alter table public.comp_sets
  add column peer_details jsonb not null default '[]'::jsonb
    check (jsonb_typeof(peer_details) = 'array');
