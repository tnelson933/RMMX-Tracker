-- Enduro "Activate readers", 2026-12-10 (owner request). An enduro doesn't start
-- and stop each race: the organizer turns every reader on for the event and they
-- stay on until "Deactivate readers". events.readers_active_at is when that was
-- pressed (null = off). The API re-arms RM Connect readers from it when they
-- reconnect, and keeps them reading when a test finishes.
-- Adds one nullable column; nothing is backfilled. Re-runnable.
ALTER TABLE events ADD COLUMN IF NOT EXISTS readers_active_at timestamptz;
