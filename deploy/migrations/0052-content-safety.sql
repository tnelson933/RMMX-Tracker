-- Content safety 2026-12-01 (Apple App Review guideline 1.2, user-generated
-- content): riders can report a rider's profile, photos or live video, and
-- block a rider. Super admins review reports on the website.
--
-- Re-runnable.
CREATE TABLE IF NOT EXISTS content_reports (
  id serial PRIMARY KEY,
  reporter_account_id integer REFERENCES rider_accounts(id) ON DELETE SET NULL,
  rider_id integer NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  kind text NOT NULL,
  reason text NOT NULL,
  details text,
  status text NOT NULL DEFAULT 'open',
  action text,
  resolved_by integer,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS content_reports_status_idx ON content_reports (status, created_at);
CREATE INDEX IF NOT EXISTS content_reports_rider_idx ON content_reports (rider_id);

CREATE TABLE IF NOT EXISTS rider_blocks (
  id serial PRIMARY KEY,
  rider_account_id integer NOT NULL REFERENCES rider_accounts(id) ON DELETE CASCADE,
  blocked_rider_id integer NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS rider_blocks_account_rider_uq ON rider_blocks (rider_account_id, blocked_rider_id);
