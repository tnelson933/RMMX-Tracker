-- Drop the Premium-era tables, 2026-12-09 (owner decision, server audit).
-- Premium was removed on 2026-11-19; nothing reads or writes these since:
--   rider_stream_usage     free live-stream seconds per rider account and event
--                          (the planned free watch limit), from 0036
--   rider_mobile_signouts  phones signed out by the Premium phone limit, from 0037
-- Their definitions are removed from lib/db in the same change. Deletes the rows
-- left in them for good. Re-runnable.
DROP TABLE IF EXISTS rider_stream_usage;
DROP TABLE IF EXISTS rider_mobile_signouts;
