-- Organizers pick an event's timing technology again (owner request, 2026-12-10):
-- 'active_transponder' (RM TrackR transponders), 'rfid' (RFID stickers) or 'both'.
-- Check-in shows only what that technology needs, and "Require transponder (or
-- RFID tag #) for check-in" (events.require_transponder) asks for that kind.
--
-- Since 2026-10-29 the picker was gone and the readers decided, so the stored
-- value is stale (new events got the column default 'rfid'). Give every event
-- the kinds its check-in has been showing: any reader the event, its track's
-- course map or its club uses. Only RM TrackR loops -> 'active_transponder',
-- only RFID readers -> 'rfid', both or no readers -> 'both'.
--
-- Then new events default to RM TrackR (the API sends the club's last choice).
--
-- Re-runnable: the conversion runs only while the column default is still
-- 'rfid', and this file changes that default, so a second run changes nothing
-- and never overwrites what organizers have picked since.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'events'
      AND column_name = 'timing_technology'
      AND column_default LIKE '''rfid''%'
  ) THEN
    UPDATE events e
    SET timing_technology = CASE
      WHEN k.trackr AND NOT k.rfid THEN 'active_transponder'
      WHEN k.rfid AND NOT k.trackr THEN 'rfid'
      ELSE 'both'
    END
    FROM (
      SELECT ev.id,
        bool_or(rd.type = 'active_transponder') AS trackr,
        bool_or(rd.type <> 'active_transponder') AS rfid
      FROM events ev
      LEFT JOIN readers rd ON
           rd.club_id = ev.club_id
        OR rd.id IN (SELECT a.reader_id FROM event_reader_assignments a WHERE a.event_id = ev.id)
        OR rd.id IN (SELECT p.reader_id FROM track_course_points p WHERE p.track_id = ev.track_id)
      GROUP BY ev.id
    ) k
    WHERE k.id = e.id;

    ALTER TABLE events ALTER COLUMN timing_technology SET DEFAULT 'active_transponder';
  END IF;
END $$;
