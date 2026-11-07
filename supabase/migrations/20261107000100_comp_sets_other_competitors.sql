-- Direct competitors the comps table can't include because they don't file with the SEC (foreign
-- or private), named under the table so readers know who's missing:
--   other_competitors: [{"name": "Samsung Electronics", "home": "South Korea", "reason": "foreign"}]
alter table public.comp_sets
  add column other_competitors jsonb not null default '[]'::jsonb
    check (jsonb_typeof(other_competitors) = 'array');
