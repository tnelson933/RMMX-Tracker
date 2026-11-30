-- Practice countdown 2026-11-30: an organizer can give a practice session a
-- length (owner request). The race clock ends the session once
-- started_at + duration_ms has passed. NULL = no timer (ended by hand).
--
-- Re-runnable.
ALTER TABLE practice_sessions ADD COLUMN IF NOT EXISTS duration_ms integer;
