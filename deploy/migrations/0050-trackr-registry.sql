-- RM TrackR registry 2026-11-30: the master list of RM TrackR transponders and
-- readers Rocky Mountain ATV/MC sold. RM Roost only times units on this list
-- (owner decision 2026-11-30, enforced from day one, no import of old numbers:
-- no units were in the field yet). Only the super admin edits it.
--
-- trackr_transponders.club_id: the club whose rental pool the unit is in (set
-- only by the super admin; the unit is then also a rental_transponders row of
-- that club). status 'retired' = lost, stolen or destroyed: never timed again.
--
-- trackr_readers.machine_id: the ID every F2000 packet starts with
-- (machineId@cmd@...). A registered reader may move between clubs freely;
-- last_club_id / last_seen_at only record where it was last used.
--
-- Re-runnable.

CREATE TABLE IF NOT EXISTS trackr_transponders (
  id serial PRIMARY KEY,
  transponder_number text NOT NULL,
  status text NOT NULL DEFAULT 'in_stock',
  club_id integer REFERENCES clubs(id) ON DELETE SET NULL,
  batch text,
  notes text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT trackr_transponders_status_ck CHECK (status IN ('in_stock', 'sold', 'retired'))
);
CREATE UNIQUE INDEX IF NOT EXISTS trackr_transponders_number_uq ON trackr_transponders (transponder_number);
CREATE INDEX IF NOT EXISTS trackr_transponders_club_idx ON trackr_transponders (club_id);

CREATE TABLE IF NOT EXISTS trackr_readers (
  id serial PRIMARY KEY,
  machine_id text NOT NULL,
  label text,
  status text NOT NULL DEFAULT 'active',
  notes text,
  last_club_id integer REFERENCES clubs(id) ON DELETE SET NULL,
  last_seen_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT trackr_readers_status_ck CHECK (status IN ('active', 'retired'))
);
CREATE UNIQUE INDEX IF NOT EXISTS trackr_readers_machine_uq ON trackr_readers (machine_id);
