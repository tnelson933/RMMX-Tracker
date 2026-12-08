-- Organizer inquiries 2026-12-08: people who want to run their races on
-- RM Roost send the public /organizers form; super admins follow up from the
-- website (/admin/organizer-inquiries). New table only, nothing else changes.
--
-- Re-runnable.
CREATE TABLE IF NOT EXISTS organizer_inquiries (
  id serial PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL,
  phone text,
  club_name text NOT NULL,
  state text NOT NULL,
  riders_per_event text,
  events_per_year text,
  message text NOT NULL,
  status text NOT NULL DEFAULT 'new',
  notes text,
  updated_by integer,
  updated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS organizer_inquiries_status_idx ON organizer_inquiries (status, created_at);
CREATE INDEX IF NOT EXISTS organizer_inquiries_email_idx ON organizer_inquiries (email, created_at);
