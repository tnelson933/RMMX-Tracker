-- Event states as two-letter codes, 2026-12-09 (audit follow-up).
-- Replaces the API's startup job (normalizeStateMigration.ts), which fixed a
-- fixed list of ten states on every boot. The website and, since this change,
-- the desktop push both store states through normalizeState(), so this one-off
-- pass cleans what older desktop pushes left: lower/mixed-case codes and full
-- state names, the same mapping as lib/normalizeState.ts. Anything else
-- (e.g. "TBD") is left as it is.
--
-- Re-runnable.
UPDATE events SET state = upper(btrim(state))
WHERE upper(btrim(state)) IN ('AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC')
  AND state <> upper(btrim(state));

UPDATE events SET state = m.code
FROM (VALUES
  ('alabama', 'AL'),
  ('alaska', 'AK'),
  ('arizona', 'AZ'),
  ('arkansas', 'AR'),
  ('california', 'CA'),
  ('colorado', 'CO'),
  ('connecticut', 'CT'),
  ('delaware', 'DE'),
  ('florida', 'FL'),
  ('georgia', 'GA'),
  ('hawaii', 'HI'),
  ('idaho', 'ID'),
  ('illinois', 'IL'),
  ('indiana', 'IN'),
  ('iowa', 'IA'),
  ('kansas', 'KS'),
  ('kentucky', 'KY'),
  ('louisiana', 'LA'),
  ('maine', 'ME'),
  ('maryland', 'MD'),
  ('massachusetts', 'MA'),
  ('michigan', 'MI'),
  ('minnesota', 'MN'),
  ('mississippi', 'MS'),
  ('missouri', 'MO'),
  ('montana', 'MT'),
  ('nebraska', 'NE'),
  ('nevada', 'NV'),
  ('new hampshire', 'NH'),
  ('new jersey', 'NJ'),
  ('new mexico', 'NM'),
  ('new york', 'NY'),
  ('north carolina', 'NC'),
  ('north dakota', 'ND'),
  ('ohio', 'OH'),
  ('oklahoma', 'OK'),
  ('oregon', 'OR'),
  ('pennsylvania', 'PA'),
  ('rhode island', 'RI'),
  ('south carolina', 'SC'),
  ('south dakota', 'SD'),
  ('tennessee', 'TN'),
  ('texas', 'TX'),
  ('utah', 'UT'),
  ('vermont', 'VT'),
  ('virginia', 'VA'),
  ('washington', 'WA'),
  ('west virginia', 'WV'),
  ('wisconsin', 'WI'),
  ('wyoming', 'WY'),
  ('district of columbia', 'DC')
) AS m(name, code)
WHERE lower(btrim(events.state)) = m.name;
