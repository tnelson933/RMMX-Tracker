import { Router } from "express";
import type Database from "better-sqlite3";
import { getDb, parseJson, parseJsonArr } from "../db";
import { eventTimeZone } from "@workspace/api-zod";
import {
  computeEnduroPenalty,
  recomputeEnduroPositionsForEvent,
  type EnduroPenaltyConfig,
  type TimeCheckTarget,
} from "../lib/enduroScoring";

/**
 * Enduro time checks, checkpoint arrivals, penalty summary and event reader
 * assignments, offline. Mirrors the cloud's routes/enduro-time-checks.ts and
 * routes/event-reader-assignments.ts.
 *
 * Sync: arrivals are queued row by row by SQLite triggers. Time checks, the
 * event's penalty config and reader assignments are each saved as a whole (PUT
 * replaces them), so a save queues one per-event snapshot ("event_enduro_setup",
 * record_id = event id) that the desktop sync engine pushes to the cloud.
 *
 * Like the cloud, enduro test positions are re-ranked after each change to
 * time checks or arrivals (lib/enduroScoring.ts), so time-check DQs show at once.
 */

const router = Router();

function eventExists(res: any, eventId: number): boolean {
  const ev = getDb().prepare("SELECT id FROM events WHERE id = ?").get(eventId);
  if (!ev) {
    res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
    return false;
  }
  return true;
}

function authEvent(req: any, res: any, eventId: number): boolean {
  if (!(req.session as any)?.userId) {
    res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
    return false;
  }
  return eventExists(res, eventId);
}

/** Queue this event's time checks + penalty config + reader assignments for push. */
export function queueEnduroSetup(db: Database.Database, eventId: number): void {
  const pending = db
    .prepare(
      `SELECT 1 FROM _write_queue
       WHERE table_name = 'event_enduro_setup' AND record_id = ? AND synced_at IS NULL AND attempt_count = 0`,
    )
    .get(eventId);
  if (!pending) {
    db.prepare("INSERT INTO _write_queue (table_name, record_id, operation) VALUES ('event_enduro_setup', ?, 'upsert')")
      .run(eventId);
  }
}

function sanitizeTargets(raw: unknown): TimeCheckTarget[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((t) => {
      const rc = typeof (t as any)?.raceClass === "string" ? (t as any).raceClass.trim() : "";
      const ms = Number((t as any)?.durationMs);
      const startTimeOfDay = typeof (t as any)?.startTimeOfDay === "string" && (t as any).startTimeOfDay.trim()
        ? (t as any).startTimeOfDay.trim()
        : null;
      return {
        raceClass: rc,
        durationMs: Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : 0,
        startTimeOfDay,
      };
    })
    .filter((t) => t.raceClass.length > 0);
}

function sanitizePenaltyConfig(raw: unknown): EnduroPenaltyConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as any;
  const earlySecPerMin = Number(r.earlySecPerMin);
  const lateSecPerMin = Number(r.lateSecPerMin);
  if (!Number.isFinite(earlySecPerMin) || !Number.isFinite(lateSecPerMin)) return null;
  const earlyDqMinutes = r.earlyDqMinutes != null && Number.isFinite(Number(r.earlyDqMinutes))
    ? Number(r.earlyDqMinutes)
    : null;
  const lateDqMinutes = r.lateDqMinutes != null && Number.isFinite(Number(r.lateDqMinutes))
    ? Number(r.lateDqMinutes)
    : null;
  const timezone = typeof r.timezone === "string" && r.timezone.trim() ? r.timezone.trim() : null;
  if (timezone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
    } catch {
      return null;
    }
  }
  return { earlySecPerMin, lateSecPerMin, earlyDqMinutes, lateDqMinutes, timezone };
}

function serializeTimeCheck(r: any) {
  return {
    id: r.id,
    eventId: r.event_id,
    checkNumber: r.check_number,
    name: r.name,
    targets: parseJsonArr(r.targets),
    createdAt: r.created_at,
  };
}

function serializeArrival(a: any) {
  return {
    id: a.id,
    eventId: a.event_id,
    timeCheckId: a.time_check_id,
    riderId: a.rider_id,
    arrivalTime: a.arrival_time,
    recordedBy: a.recorded_by,
    createdAt: a.created_at,
  };
}

function listTimeChecks(eventId: number) {
  return (getDb()
    .prepare("SELECT * FROM enduro_time_checks WHERE event_id = ? ORDER BY check_number ASC, id ASC")
    .all(eventId) as any[]).map(serializeTimeCheck);
}

// GET /events/:eventId/time-checks
router.get("/events/:eventId/time-checks", (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!eventId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!authEvent(req, res, eventId)) return;
  return res.json(listTimeChecks(eventId));
});

// PUT /events/:eventId/time-checks — replace ALL time checks + save penalty config
router.put("/events/:eventId/time-checks", (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!eventId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!authEvent(req, res, eventId)) return;

  const body = req.body as { timeChecks?: unknown; penaltyConfig?: unknown };
  if (!Array.isArray(body?.timeChecks)) {
    return res.status(400).json({ error: "Add at least one time check." });
  }

  const incoming = body.timeChecks.map((tc: any, i: number) => ({
    checkNumber: Number.isFinite(Number(tc?.checkNumber)) ? Number(tc.checkNumber) : i + 1,
    name: typeof tc?.name === "string" && tc.name.trim() ? tc.name.trim() : `Time Check ${i + 1}`,
    targets: sanitizeTargets(tc?.targets),
  }));
  const penaltyConfig = sanitizePenaltyConfig(body.penaltyConfig);

  const db = getDb();
  // Class start times are wall-clock times at the track: with no timezone
  // chosen, save the track's (as the website does) instead of leaving it to
  // whichever computer scores the arrivals.
  if (penaltyConfig && !penaltyConfig.timezone) {
    const ev = db.prepare("SELECT state, track_lat, track_lng FROM events WHERE id = ?").get(eventId) as
      | { state: string | null; track_lat: number | null; track_lng: number | null }
      | undefined;
    if (ev) penaltyConfig.timezone = eventTimeZone({ state: ev.state, trackLat: ev.track_lat, trackLng: ev.track_lng });
  }
  // The replaced checks are deleted, and arrivals reference them. The cloud's
  // foreign key refuses that delete, so refuse it here too instead of
  // orphaning recorded arrivals.
  const hasArrivals = db.prepare("SELECT 1 FROM enduro_checkpoint_arrivals WHERE event_id = ? LIMIT 1").get(eventId);
  if (hasArrivals) {
    return res.status(409).json({ error: "Time checks can't be replaced after arrivals have been recorded for this event." });
  }

  db.transaction(() => {
    const existingIds = (db.prepare("SELECT id FROM enduro_time_checks WHERE event_id = ?").all(eventId) as Array<{ id: number }>)
      .map((r) => r.id);
    if (existingIds.length > 0) {
      db.prepare(
        `UPDATE event_reader_assignments SET time_check_id = NULL
         WHERE time_check_id IN (${existingIds.map(() => "?").join(",")})`,
      ).run(...existingIds);
    }
    db.prepare("DELETE FROM enduro_time_checks WHERE event_id = ?").run(eventId);
    const insert = db.prepare("INSERT INTO enduro_time_checks (event_id, check_number, name, targets) VALUES (?, ?, ?, ?)");
    for (const tc of incoming) insert.run(eventId, tc.checkNumber, tc.name, JSON.stringify(tc.targets));
    db.prepare("UPDATE events SET enduro_penalty_config = ? WHERE id = ?")
      .run(penaltyConfig ? JSON.stringify(penaltyConfig) : null, eventId);
    queueEnduroSetup(db, eventId);
  })();
  recomputeEnduroPositionsForEvent(eventId);

  return res.json(incoming.length === 0 ? [] : listTimeChecks(eventId));
});

// GET /events/:eventId/time-checks/:checkId/arrivals
router.get("/events/:eventId/time-checks/:checkId/arrivals", (req, res) => {
  const eventId = Number(req.params.eventId);
  const checkId = Number(req.params.checkId);
  if (!eventId || !checkId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!authEvent(req, res, eventId)) return;

  const rows = getDb()
    .prepare(
      `SELECT a.*, r.first_name, r.last_name
       FROM enduro_checkpoint_arrivals a
       LEFT JOIN riders r ON r.id = a.rider_id
       WHERE a.event_id = ? AND a.time_check_id = ?`,
    )
    .all(eventId, checkId) as any[];

  return res.json(rows.map((a) => ({
    ...serializeArrival(a),
    riderName: a.first_name && a.last_name ? `${a.first_name} ${a.last_name}` : null,
    riderLastName: a.last_name ?? null,
  })));
});

// POST /events/:eventId/time-checks/:checkId/arrivals — record/upsert manual arrival
router.post("/events/:eventId/time-checks/:checkId/arrivals", (req, res) => {
  const eventId = Number(req.params.eventId);
  const checkId = Number(req.params.checkId);
  if (!eventId || !checkId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!authEvent(req, res, eventId)) return;

  const { riderId, arrivalTime } = (req.body ?? {}) as { riderId?: unknown; arrivalTime?: unknown };
  if (!riderId || !arrivalTime) return res.status(400).json({ error: "Pick a rider and enter an arrival time." });
  const parsedArrival = new Date(arrivalTime as string);
  if (isNaN(parsedArrival.getTime())) return res.status(400).json({ error: "Enter a valid arrival time." });

  const db = getDb();
  const check = db.prepare("SELECT id FROM enduro_time_checks WHERE id = ? AND event_id = ?").get(checkId, eventId);
  if (!check) return res.status(404).json({ error: "This time check couldn't be found. It may have been deleted. Refresh the page and try again." });

  db.prepare(
    `INSERT INTO enduro_checkpoint_arrivals (event_id, time_check_id, rider_id, arrival_time, recorded_by)
     VALUES (?, ?, ?, ?, 'manual')
     ON CONFLICT (time_check_id, rider_id) DO UPDATE SET arrival_time = excluded.arrival_time, recorded_by = 'manual'`,
  ).run(eventId, checkId, Number(riderId), parsedArrival.toISOString());
  recomputeEnduroPositionsForEvent(eventId);

  const arrival = db
    .prepare("SELECT * FROM enduro_checkpoint_arrivals WHERE time_check_id = ? AND rider_id = ?")
    .get(checkId, Number(riderId));
  return res.json(serializeArrival(arrival));
});

// DELETE /events/:eventId/time-checks/:checkId/arrivals/:riderId
router.delete("/events/:eventId/time-checks/:checkId/arrivals/:riderId", (req, res) => {
  const eventId = Number(req.params.eventId);
  const checkId = Number(req.params.checkId);
  const riderId = Number(req.params.riderId);
  if (!eventId || !checkId || !riderId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!authEvent(req, res, eventId)) return;

  const result = getDb()
    .prepare("DELETE FROM enduro_checkpoint_arrivals WHERE event_id = ? AND time_check_id = ? AND rider_id = ?")
    .run(eventId, checkId, riderId);
  if (result.changes === 0) return res.status(404).json({ error: "This arrival couldn't be found. It may have been deleted. Refresh the page and try again." });
  recomputeEnduroPositionsForEvent(eventId);
  return res.json({ ok: true });
});

// GET /events/:eventId/penalty-summary — per-rider penalty totals.
// Organizers always; anyone else only once results are published (as the cloud).
router.get("/events/:eventId/penalty-summary", (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!eventId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  const db = getDb();
  const event = db.prepare("SELECT id, enduro_penalty_config FROM events WHERE id = ?").get(eventId) as
    | { id: number; enduro_penalty_config: string | null }
    | undefined;
  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  if (!(req.session as any)?.userId) {
    const pub = db.prepare("SELECT published FROM event_publication WHERE event_id = ?").get(eventId) as
      | { published: number }
      | undefined;
    if (pub?.published !== 1) return res.status(403).json({ error: "There are no results for this yet. Check back after the race." });
  }

  const config = parseJson<EnduroPenaltyConfig | null>(event.enduro_penalty_config, null);
  if (!config) return res.json([]);

  const checks = db
    .prepare("SELECT * FROM enduro_time_checks WHERE event_id = ? ORDER BY check_number ASC, id ASC")
    .all(eventId) as any[];
  if (checks.length === 0) return res.json([]);

  const arrivals = db
    .prepare(
      `SELECT a.rider_id, a.time_check_id, a.arrival_time, ri.first_name, ri.last_name,
              (SELECT g.race_class FROM registrations g
               WHERE g.rider_id = a.rider_id AND g.event_id = a.event_id
               ORDER BY g.id LIMIT 1) AS race_class
       FROM enduro_checkpoint_arrivals a
       LEFT JOIN riders ri ON ri.id = a.rider_id
       WHERE a.event_id = ?`,
    )
    .all(eventId) as any[];

  const arrivalsByRider = new Map<number, any[]>();
  for (const a of arrivals) {
    if (!arrivalsByRider.has(a.rider_id)) arrivalsByRider.set(a.rider_id, []);
    arrivalsByRider.get(a.rider_id)!.push(a);
  }

  const summary = [];
  for (const [riderId, riderArrivals] of arrivalsByRider) {
    const sample = riderArrivals[0];
    const riderName = `${sample.first_name ?? ""} ${sample.last_name ?? ""}`.trim();
    const raceClass = sample.race_class ?? null;
    let totalPenaltySeconds = 0;
    let disqualified = false;
    const checkDetails = [];

    for (const check of checks) {
      const targets = parseJsonArr<TimeCheckTarget>(check.targets);
      const target = targets.find((t) => t.raceClass === raceClass);
      if (!target || !target.startTimeOfDay) continue;
      const arrival = riderArrivals.find((a) => a.time_check_id === check.id);
      if (!arrival) {
        checkDetails.push({ checkId: check.id, checkName: check.name, diffMinutes: 0, penaltySeconds: 0, disqualified: false, hasArrival: false });
        continue;
      }
      const result = computeEnduroPenalty(new Date(arrival.arrival_time), target, config);
      totalPenaltySeconds += result.penaltySeconds;
      if (result.disqualified) disqualified = true;
      checkDetails.push({
        checkId: check.id,
        checkName: check.name,
        diffMinutes: result.diffMinutes,
        penaltySeconds: result.penaltySeconds,
        disqualified: result.disqualified,
        hasArrival: true,
      });
    }
    summary.push({ riderId, riderName, raceClass, totalPenaltySeconds, disqualified, checkDetails });
  }

  summary.sort((a, b) => {
    if (a.disqualified !== b.disqualified) return a.disqualified ? 1 : -1;
    return a.totalPenaltySeconds - b.totalPenaltySeconds;
  });
  return res.json(summary);
});

// ── Enduro "Activate readers" (the cloud's routes/event-reader-assignments.ts) ──
// The desktop reads from every reader it's connected to all the time and the
// enduro test gates take those reads on a Race Day event, so here the button only
// records that the organizer turned the readers on. The desktop shows its own
// readers' state (electronAPI.readers), so no reader list comes from here.

function raceReadersReply(eventId: number) {
  const row = getDb().prepare("SELECT readers_active_at FROM events WHERE id = ?").get(eventId) as { readers_active_at: string | null } | undefined;
  return { active: !!row?.readers_active_at, activatedAt: row?.readers_active_at ?? null, readers: [] };
}

router.get("/events/:eventId/race-readers", (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!eventId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!authEvent(req, res, eventId)) return;
  return res.json(raceReadersReply(eventId));
});

router.post("/events/:eventId/race-readers/activate", (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!eventId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!authEvent(req, res, eventId)) return;
  const db = getDb();
  const ev = db.prepare("SELECT race_style, status FROM events WHERE id = ?").get(eventId) as { race_style: string | null; status: string } | undefined;
  if (ev?.race_style !== "enduro") return res.status(409).json({ error: "Activate readers is for enduro events. Other races start and stop the readers with each race." });
  if (ev.status !== "race_day") return res.status(409).json({ error: "Set the event to Race Day first, then activate the readers." });
  if (!db.prepare("SELECT 1 FROM event_reader_assignments WHERE event_id = ? LIMIT 1").get(eventId)) {
    return res.status(409).json({ error: "No readers are placed on this event yet. Put them on the tests and time checks on Course Map first." });
  }
  db.prepare("UPDATE events SET readers_active_at = ? WHERE id = ? AND readers_active_at IS NULL").run(new Date().toISOString(), eventId);
  return res.json(raceReadersReply(eventId));
});

router.post("/events/:eventId/race-readers/deactivate", (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!eventId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!authEvent(req, res, eventId)) return;
  getDb().prepare("UPDATE events SET readers_active_at = NULL WHERE id = ?").run(eventId);
  return res.json(raceReadersReply(eventId));
});

// ── Event reader assignments ─────────────────────────────────────────────────

function serializeAssignment(a: any) {
  return {
    id: a.id,
    eventId: a.event_id,
    readerId: a.reader_id,
    antennaId: a.antenna_id ?? null,
    role: a.role,
    motoId: a.moto_id ?? null,
    timeCheckId: a.time_check_id ?? null,
    sequence: a.sequence ?? null,
    label: a.label ?? null,
    createdAt: a.created_at,
  };
}

router.get("/events/:eventId/reader-assignments", (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!eventId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!authEvent(req, res, eventId)) return;
  const rows = getDb().prepare("SELECT * FROM event_reader_assignments WHERE event_id = ? ORDER BY id").all(eventId);
  return res.json(rows.map(serializeAssignment));
});

// PUT /events/:eventId/reader-assignments — replace all assignments for this event.
// Readers are cloud records; the cloud re-checks that each belongs to the club
// when the change syncs.
router.put("/events/:eventId/reader-assignments", (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!eventId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!authEvent(req, res, eventId)) return;

  const body = req.body as { assignments?: unknown };
  if (!Array.isArray(body?.assignments)) {
    return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });
  }
  const incoming = body.assignments.map((a: any) => ({
    readerId: Number(a?.readerId),
    antennaId: a?.antennaId != null ? Number(a.antennaId) : null,
    role: ["start", "finish", "split", "time_check"].includes(a?.role) ? a.role : "start",
    motoId: a?.motoId != null ? Number(a.motoId) : null,
    timeCheckId: a?.timeCheckId != null ? Number(a.timeCheckId) : null,
    sequence: Number.isInteger(a?.sequence) ? a.sequence : null,
    label: typeof a?.label === "string" && a.label.trim() ? a.label.trim().slice(0, 60) : null,
  }));
  if (incoming.some((a) => !Number.isInteger(a.readerId) || a.readerId <= 0)) {
    return res.status(400).json({ error: "Each assignment needs a readerId" });
  }
  // Same course map rules as the cloud.
  const course = incoming.filter((a) => a.motoId == null && (a.role === "finish" || a.role === "split"));
  if (incoming.some((a) => a.role === "split" && a.motoId != null)) {
    return res.status(400).json({ error: "Split readers apply to the whole event, not one moto" });
  }
  if (course.filter((a) => a.role === "finish").length > 1) {
    return res.status(400).json({ error: "An event has one finish-line reader" });
  }
  if (new Set(course.map((a) => a.readerId)).size !== course.length) {
    return res.status(400).json({ error: "Each reader can only be in one place on the course" });
  }

  const db = getDb();
  db.transaction(() => {
    db.prepare("DELETE FROM event_reader_assignments WHERE event_id = ?").run(eventId);
    const insert = db.prepare(
      `INSERT INTO event_reader_assignments (event_id, reader_id, antenna_id, role, moto_id, time_check_id, sequence, label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const a of incoming) insert.run(eventId, a.readerId, a.antennaId, a.role, a.motoId, a.timeCheckId, a.sequence, a.label);
    queueEnduroSetup(db, eventId);
  })();

  const rows = db.prepare("SELECT * FROM event_reader_assignments WHERE event_id = ? ORDER BY id").all(eventId);
  return res.json(rows.map(serializeAssignment));
});

// POST /events/:eventId/course/reset — follow the track's course again (copies
// the track's finish + splits now, from the last synced Track Library copy).
// Enduro gates and time checks are left alone, as on the cloud.
router.post("/events/:eventId/course/reset", (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!eventId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!authEvent(req, res, eventId)) return;
  const db = getDb();
  const ev = db.prepare("SELECT track_id FROM events WHERE id = ?").get(eventId) as { track_id: number | null } | undefined;
  if (!ev?.track_id) return res.status(400).json({ error: "This event isn't linked to a Track Library track" });
  const track = db.prepare("SELECT course FROM tracks WHERE id = ?").get(ev.track_id) as { course: string | null } | undefined;
  let points: Array<Record<string, any>> = [];
  try { const parsed = track?.course ? JSON.parse(track.course) : []; if (Array.isArray(parsed)) points = parsed; } catch { points = []; }
  points = points.filter((p) => (p?.role === "finish" || p?.role === "split") && Number.isInteger(Number(p?.readerId)) && Number(p.readerId) > 0);
  db.transaction(() => {
    db.prepare("UPDATE events SET course_source = 'track' WHERE id = ?").run(eventId);
    db.prepare("DELETE FROM event_reader_assignments WHERE event_id = ? AND moto_id IS NULL AND role IN ('finish', 'split')").run(eventId);
    const insert = db.prepare("INSERT INTO event_reader_assignments (event_id, reader_id, role, sequence, label) VALUES (?, ?, ?, ?, ?)");
    for (const p of points) {
      insert.run(eventId, Number(p.readerId), p.role, p.role === "split" && Number.isInteger(p.sequence) ? p.sequence : null, typeof p.label === "string" && p.label.trim() ? p.label.trim().slice(0, 60) : null);
    }
    queueEnduroSetup(db, eventId);
  })();
  const rows = db.prepare("SELECT * FROM event_reader_assignments WHERE event_id = ? ORDER BY id").all(eventId);
  return res.json(rows.map(serializeAssignment));
});

export default router;
