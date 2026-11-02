-- Some filers (Microsoft, Alphabet, Intel, Broadcom, Viasat) report depreciation and amortization as
-- separate lines rather than one combined figure, and others use a differently named combined tag.
insert into public.metric_map (source_tag, metric, priority, period_kind, unit, statement) values
  ('us-gaap:DepreciationAmortizationAndAccretionNet', 'depreciation_amortization', 3, 'duration', 'USD', 'cash_flow'),
  ('us-gaap:Depreciation',                            'depreciation',              1, 'duration', 'USD', 'cash_flow'),
  ('us-gaap:OtherDepreciationAndAmortization',        'depreciation',              2, 'duration', 'USD', 'cash_flow'),
  ('us-gaap:AmortizationOfIntangibleAssets',          'amortization_intangibles',  1, 'duration', 'USD', 'cash_flow');
