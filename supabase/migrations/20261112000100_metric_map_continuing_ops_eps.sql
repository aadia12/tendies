-- Some filers (Airbnb, Monster Beverage, Regency Centers) tag diluted EPS only as continuing-operations
-- EPS. Without discontinued operations the two are the same figure, so it's a lower-priority source.
insert into public.metric_map (source_tag, metric, priority, period_kind, unit, statement) values
  ('us-gaap:IncomeLossFromContinuingOperationsPerDilutedShare', 'eps_diluted', 2, 'duration', 'USD/shares', 'income')
on conflict (source_tag) do nothing;
