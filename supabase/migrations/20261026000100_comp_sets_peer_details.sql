-- Comps: keep each peer's display name and the reason it was chosen alongside the ticker list,
-- so the research page and Markdown export read the full comp set from the database.
--   peer_details:    [{"ticker": "MSFT", "name": "Microsoft", "rationale": "..."}], in peers[] order
--   requested_peers: what the peer source asked for, before validation dropped any (foreign
--                    filers, unknown tickers). Lets the scheduler tell "source changed" apart
--                    from "a requested peer was rejected", so a rejection doesn't force rebuilds.
alter table public.comp_sets
  add column peer_details jsonb not null default '[]'::jsonb
    check (jsonb_typeof(peer_details) = 'array'),
  add column requested_peers text[] not null default '{}';
