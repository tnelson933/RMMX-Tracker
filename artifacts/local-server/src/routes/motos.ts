import { combineProblem, planCombinedStarts, type CombineCandidate } from "@workspace/api-zod";
import { Router } from "express";
import { practiceInsertNumber } from "@workspace/api-zod";
import { getDb, parseJsonArr } from "../db";
import { sseBroadcast, buildLeaderboard } from "./timing";
import { isoTime } from "../lib/cloud-shape";
import { afterMotoCompleted, scoreMotoPoints } from "./results";
import { eventToday } from "@workspace/api-zod";
import { gatePickFrom, lineupEntries, minRacesBetweenFrom, planEventLineups, raceTypeFor, seedRiders } from "@workspace/race-day-engine/lineups";
import { buildMainLineup, existingRaces, loadLineupRiders, loadSeedData, optionalId } from "../lib/lineupData";

const router = Router();

export type NormalizedMotoTiming =
  | { lapCount: number | null; timeLimitMs: number | null; plusLaps: number | null; error?: never }
  | { error: string; lapCount?: never; timeLimitMs?: never; plusLaps?: never };

/** Shared create/generate boundary normalization; kept exported for focused route tests. */
export function normalizeMotoTiming(lapCount: unknown, timeLimitMs: unknown, plusLaps: unknown): NormalizedMotoTiming {
  const normalizedLapCount = lapCount == null ? null : Number(lapCount);
  const normalizedTimeLimitMs = timeLimitMs == null ? null : Number(timeLimitMs);
  if (normalizedLapCount !== null && (!Number.isInteger(normalizedLapCount) || normalizedLapCount <= 0)) {
    return { error: "Enter the number of laps (1 or more)." };
  }
  if (normalizedTimeLimitMs !== null && (!Number.isInteger(normalizedTimeLimitMs) || normalizedTimeLimitMs <= 0)) {
    return { error: "Enter a time limit greater than 0." };
  }
  if (normalizedLapCount !== null && normalizedTimeLimitMs !== null) {
    return { error: "Choose a lap count or a time limit, not both." };
  }
  if (plusLaps != null && normalizedTimeLimitMs === null) {
    return { error: "Extra laps only apply to timed races. Set a time limit first, or remove the extra laps." };
  }
  const normalizedPlusLaps = normalizedTimeLimitMs !== null
    ? (plusLaps == null ? 1 : Number(plusLaps))
    : null;
  if (normalizedPlusLaps !== null && (!Number.isInteger(normalizedPlusLaps) || normalizedPlusLaps < 0)) {
    return { error: "Enter extra laps as a whole number (0 or more)." };
  }
  return { lapCount: normalizedLapCount, timeLimitMs: normalizedTimeLimitMs, plusLaps: normalizedPlusLaps };
}

function serializeMoto(m: any, groupMembersMap?: Map<number, number[]>) {
  const groupId: number | null = m.staggered_group_id ?? null;
  return {
    id: m.id,
    eventId: m.event_id,
    name: m.name ?? "",
    type: m.type ?? "moto",
    raceClass: m.race_class,
    // Only a multi-class practice lists classes; every other moto has none (null).
    raceClasses: parseJsonArr(m.race_classes).length > 0 ? parseJsonArr(m.race_classes) : null,
    motoNumber: m.moto_number,
    scheduledTime: m.scheduled_time ?? null,
    lineup: parseJsonArr(m.lineup),
    lapCount: m.lap_count ?? null,
    timeLimitMs: m.time_limit_ms ?? null,
    plusLaps: m.plus_laps ?? null,
    status: m.status,
    startedAt: m.started_at ?? null,
    timeExpiredAt: m.time_expired_at ?? null,
    completedAt: m.completed_at ?? null,
    pausedAt: m.paused_at ?? null,
    totalPausedMs: m.total_paused_ms ?? 0,
    staggeredOrder: m.staggered_order ?? null,
    staggeredGroupId: groupId,
    staggeredGroupMembers: groupId != null && groupMembersMap ? (groupMembersMap.get(groupId) ?? null) : null,
    combinedStart: m.combined_start === 1,
    countdownSeconds: m.countdown_seconds ?? null,
    resultsFinalizedAt: m.results_finalized_at ?? null,
    enduroHasRfidStart: m.enduro_has_rfid_start === 1,
    practiceMode: m.practice_mode ?? "lap_count",
    staggeredWithMotoId: m.staggered_with_moto_id ?? null,
    // Shared announcer state belongs to the cloud (its sequence only ever goes
    // up there). The desktop never writes it: these are the values last pulled,
    // or what the website returns for a moto that has never announced.
    announcerStartedAt: m.announcer_started_at ?? null,
    announcerLastLap: m.announcer_last_lap ?? 0,
    announcerTimeExpiredAt: m.announcer_time_expired_at ?? null,
    announcerExpiryLeaderLap: m.announcer_expiry_leader_lap ?? null,
    announcerLastExtraLap: m.announcer_last_extra_lap ?? 0,
    announcerSequence: m.announcer_sequence ?? 0,
    announcerFinishedAt: m.announcer_finished_at ?? null,
    createdAt: isoTime(m.created_at),
  };
}

/**
 * Keep event_publication in step with the motos, as the cloud does:
 * published means every finished race has been finalized (official results).
 */
export function syncEventPublication(eventId: number) {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN results_finalized_at IS NOT NULL THEN 1 ELSE 0 END) AS finalized
       FROM motos WHERE event_id = ? AND status = 'completed' AND type != 'practice'`,
    )
    .get(eventId) as { total: number; finalized: number | null };
  const published = row.total > 0 && (row.finalized ?? 0) === row.total;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO event_publication (event_id, published, published_at, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(event_id) DO UPDATE SET
       published = excluded.published,
       published_at = CASE WHEN excluded.published = 1 THEN COALESCE(event_publication.published_at, excluded.published_at) ELSE NULL END,
       updated_at = excluded.updated_at`,
  ).run(eventId, published ? 1 : 0, published ? now : null, now);
}

// POST /motos/:motoId/finalize | /unfinalize — make a finished race's results
// official, or reopen them as unofficial (they stay public either way).
for (const action of ["finalize", "unfinalize"] as const) {
  router.post(`/motos/:motoId/${action}`, (req, res) => {
    const session = req.session as any;
    if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
    const db = getDb();
    const motoId = Number(req.params.motoId);
    const moto = db.prepare("SELECT id, event_id, status, results_finalized_at FROM motos WHERE id = ?").get(motoId) as any;
    if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
    if (action === "finalize" && moto.status !== "completed") {
      return res.status(409).json({ error: "Finish the race before finalizing its results." });
    }
    // Finalizing again keeps the time it first became official.
    db.prepare("UPDATE motos SET results_finalized_at = ? WHERE id = ?")
      .run(action === "finalize" ? (moto.results_finalized_at ?? new Date().toISOString()) : null, motoId);
    if (action === "finalize") scoreMotoPoints(motoId);
    syncEventPublication(moto.event_id);
    const updated = db.prepare("SELECT * FROM motos WHERE id = ?").get(motoId) as any;
    return res.json({ ok: true, motoId, resultsFinalizedAt: updated.results_finalized_at ?? null, moto: serializeMoto(updated) });
  });
}

// POST /motos/:motoId/reopen — a finished moto or enduro test goes back to
// running, keeping its laps; results go back to unofficial. Not a timed race:
// its clock has run out and would finish it again. Matches the cloud API.
router.post("/motos/:motoId/reopen", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const motoId = Number(req.params.motoId);
  const moto = db.prepare("SELECT * FROM motos WHERE id = ?").get(motoId) as any;
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (moto.status !== "completed") return res.status(409).json({ error: "Only a finished moto can be reopened." });
  if (moto.time_limit_ms != null && moto.type !== "enduro_test") {
    return res.status(409).json({ error: "A timed race can't be reopened: its clock has run out and would finish it again. Fix its results in Review & finalize instead." });
  }
  db.prepare("UPDATE motos SET status = 'in_progress', completed_at = NULL, results_finalized_at = NULL WHERE id = ? AND status = 'completed'").run(motoId);
  syncEventPublication(moto.event_id);
  const snapshot = buildLeaderboard(motoId);
  if (snapshot) sseBroadcast(motoId, snapshot);
  return res.json({ ok: true, motoId, status: "in_progress" });
});

// GET /events/:eventId/motos
router.get("/events/:eventId/motos", (req, res) => {
  const db = getDb();
  const eventId = Number(req.params.eventId);
  const motos = db
    .prepare("SELECT * FROM motos WHERE event_id = ? ORDER BY moto_number ASC")
    .all(eventId) as any[];

  // Build staggeredGroupMembers map: groupId -> motoIds ordered by staggered_order
  const groupIdToMembers = new Map<number, Array<{ id: number; order: number }>>();
  for (const m of motos) {
    const gid: number | null = m.staggered_group_id ?? null;
    if (gid != null) {
      if (!groupIdToMembers.has(gid)) groupIdToMembers.set(gid, []);
      groupIdToMembers.get(gid)!.push({ id: m.id, order: m.staggered_order ?? 0 });
    }
  }
  const groupMembersMap = new Map<number, number[]>();
  for (const [gid, entries] of groupIdToMembers.entries()) {
    groupMembersMap.set(gid, entries.sort((a, b) => a.order - b.order).map(e => e.id));
  }

  return res.json(motos.map((m: any) => serializeMoto(m, groupMembersMap)));
});

/**
 * Make room for `count` new practices just before the next race moto that
 * hasn't been raced (later motos move down); returns the first moto number
 * the practices take. Same rule as the cloud API.
 */
function makeRoomForPractices(db: ReturnType<typeof getDb>, eventId: number, count: number): number {
  const existing = db.prepare("SELECT moto_number, type, status FROM motos WHERE event_id = ?").all(eventId) as any[];
  const start = practiceInsertNumber(existing.map(m => ({ motoNumber: m.moto_number ?? null, type: m.type, status: m.status })));
  db.prepare("UPDATE motos SET moto_number = moto_number + ? WHERE event_id = ? AND moto_number >= ?").run(count, eventId, start);
  return start;
}

// POST /events/:eventId/motos
router.post("/events/:eventId/motos", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const eventId = Number(req.params.eventId);
  const { name, type, raceClass, raceClasses, motoNumber, scheduledTime, lineup, lapCount, timeLimitMs, plusLaps, countdownSeconds, enduroHasRfidStart } =
    req.body;
  if (!name || !type || !raceClass || motoNumber === undefined) {
    return res
      .status(400)
      .json({ error: "Enter a moto name, type, class and moto number." });
  }
  const timing = normalizeMotoTiming(lapCount, timeLimitMs, plusLaps);
  if ("error" in timing) return res.status(400).json({ error: timing.error });
  // A practice runs before the racing still to come, not after it.
  const runNumber = type === "practice" ? makeRoomForPractices(db, eventId, 1) : Number(motoNumber);
  const result = db
    .prepare(
      `INSERT INTO motos (event_id, name, type, race_class, race_classes, moto_number, scheduled_time, lineup, lap_count, time_limit_ms, plus_laps, countdown_seconds, enduro_has_rfid_start, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', datetime('now'))`,
    )
    .run(
      eventId,
      name,
      type,
      raceClass,
      Array.isArray(raceClasses) && raceClasses.length > 0 ? JSON.stringify(raceClasses) : null,
      runNumber,
      scheduledTime ?? null,
      JSON.stringify(lineup ?? []),
      timing.lapCount,
      timing.timeLimitMs,
      timing.plusLaps,
      countdownSeconds ? Number(countdownSeconds) : null,
      enduroHasRfidStart === true ? 1 : 0,
    );
  const moto = db
    .prepare("SELECT * FROM motos WHERE id = ?")
    .get(Number(result.lastInsertRowid)) as any;
  return res.status(201).json(serializeMoto(moto));
});

// PATCH /motos/:motoId — update status, lineup, lapCount, scheduledTime, motoNumber, name
router.patch("/motos/:motoId", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const id = Number(req.params.motoId);

  const fields: string[] = [];
  const values: unknown[] = [];
  const existingFormat = db
    .prepare("SELECT lap_count, time_limit_ms, plus_laps, started_at, status, time_expired_at, type, practice_mode, countdown_seconds FROM motos WHERE id = ?")
    .get(id) as any;
  if (!existingFormat) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });

  const requestedLapCount = req.body.lapCount === undefined ? undefined : (req.body.lapCount === null ? null : Number(req.body.lapCount));
  const requestedTimeLimitMs = req.body.timeLimitMs === undefined ? undefined : (req.body.timeLimitMs === null ? null : Number(req.body.timeLimitMs));
  if (requestedLapCount !== undefined && requestedLapCount !== null && (!Number.isInteger(requestedLapCount) || requestedLapCount <= 0)) {
    return res.status(400).json({ error: "Enter the number of laps (1 or more)." });
  }
  if (requestedTimeLimitMs !== undefined && requestedTimeLimitMs !== null && (!Number.isInteger(requestedTimeLimitMs) || requestedTimeLimitMs <= 0)) {
    return res.status(400).json({ error: "Enter a time limit greater than 0." });
  }
  if (requestedLapCount != null && requestedTimeLimitMs != null) {
    return res.status(400).json({ error: "Choose a lap count or a time limit, not both." });
  }
  let resultingLapCount = requestedLapCount === undefined ? existingFormat.lap_count : requestedLapCount;
  let resultingTimeLimitMs = requestedTimeLimitMs === undefined ? existingFormat.time_limit_ms : requestedTimeLimitMs;
  if (requestedLapCount != null) resultingTimeLimitMs = null;
  if (requestedTimeLimitMs != null) resultingLapCount = null;
  const requestedPlusLaps = req.body.plusLaps === undefined ? undefined : (req.body.plusLaps === null ? null : Number(req.body.plusLaps));
  const resultingPlusLaps = resultingTimeLimitMs !== null
    ? (requestedPlusLaps === undefined ? (requestedTimeLimitMs != null ? 1 : existingFormat.plus_laps ?? 1) : requestedPlusLaps ?? 1)
    : null;
  if (resultingPlusLaps !== null && (!Number.isInteger(resultingPlusLaps) || resultingPlusLaps < 0)) {
    return res.status(400).json({ error: "Enter extra laps as a whole number (0 or more)." });
  }
  if (requestedPlusLaps != null && resultingTimeLimitMs === null) {
    return res.status(400).json({ error: "Extra laps only apply to timed races. Set a time limit first, or remove the extra laps." });
  }
  if (req.body.lapCount !== undefined || req.body.timeLimitMs !== undefined || req.body.plusLaps !== undefined) {
    fields.push("lap_count = ?", "time_limit_ms = ?", "plus_laps = ?");
    values.push(resultingLapCount, resultingTimeLimitMs, resultingPlusLaps);
  }

  const completedOnTimeExpiry = false;
  if (req.body.status !== undefined) {
    if (!["scheduled", "in_progress", "completed", "cancelled"].includes(req.body.status)) {
      return res.status(400).json({ error: "That moto status isn't valid. Refresh the Motos page and try again." });
    }
    fields.push("status = ?");
    values.push(req.body.status);
    if (req.body.status === "in_progress" && !existingFormat.started_at) {
      // Do not reset the timing anchor if an in-progress update is re-issued.
      fields.push("started_at = ?");
      values.push(new Date().toISOString());
    }
    // A countdown practice started without a time limit: the race clock ends it
    // at the countdown, not an organizer's open browser tab (same as the website).
    if (req.body.status === "in_progress" && existingFormat.type === "practice" && existingFormat.practice_mode === "countdown"
        && resultingTimeLimitMs == null && Number(existingFormat.countdown_seconds) > 0) {
      fields.push("time_limit_ms = ?");
      values.push(Number(existingFormat.countdown_seconds) * 1000);
    }
    // Completing an already completed moto keeps its original finish time.
    if (req.body.status === "completed" && existingFormat.status !== "completed") {
      fields.push("completed_at = ?");
      values.push(new Date().toISOString());
    }
  }
  if (req.body.timeExpiredAt !== undefined) {
    const timeExpiredAt = req.body.timeExpiredAt;
    if (timeExpiredAt !== null && Number.isNaN(new Date(timeExpiredAt).getTime())) {
      return res.status(400).json({ error: "timeExpiredAt must be a valid date" });
    }
    // The race clock drops the flag at the exact time-limit moment; a page
    // may still send it, but never moves it once set. A +0-lap race then ends
    // as each rider crosses (the race clock closes it), as on the cloud.
    if (timeExpiredAt === null || !existingFormat.time_expired_at) {
      fields.push("time_expired_at = ?");
      values.push(timeExpiredAt === null ? null : new Date(timeExpiredAt).toISOString());
    }
  }
  if (req.body.lineup !== undefined) {
    fields.push("lineup = ?");
    values.push(JSON.stringify(req.body.lineup));
  }
  if (req.body.scheduledTime !== undefined) {
    fields.push("scheduled_time = ?");
    values.push(req.body.scheduledTime);
  }
  if (req.body.motoNumber !== undefined) {
    fields.push("moto_number = ?");
    values.push(Number(req.body.motoNumber));
  }
  if (req.body.name !== undefined) {
    fields.push("name = ?");
    values.push(String(req.body.name));
  }
  if (req.body.raceClass !== undefined) {
    fields.push("race_class = ?");
    values.push(String(req.body.raceClass));
  }
  if (req.body.practiceMode !== undefined) {
    fields.push("practice_mode = ?");
    values.push(req.body.practiceMode !== null ? String(req.body.practiceMode) : null);
  }
  if (req.body.countdownSeconds !== undefined) {
    fields.push("countdown_seconds = ?");
    values.push(req.body.countdownSeconds !== null ? Number(req.body.countdownSeconds) : null);
  }

  if (fields.length === 0) return res.status(400).json({ error: "No fields to update" });

  values.push(id);
  db.prepare(`UPDATE motos SET ${fields.join(", ")} WHERE id = ?`).run(
    ...(values as any[]),
  );

  const moto = db.prepare("SELECT * FROM motos WHERE id = ?").get(id) as any;
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });

  // A race that just finished gets its points from the finishing order, as on the website.
  if (req.body.status === "completed" && existingFormat.status !== "completed") afterMotoCompleted(id);

  if (req.body.status !== undefined || completedOnTimeExpiry) {
    const snapshot = buildLeaderboard(id);
    if (snapshot) sseBroadcast(id, snapshot);
  }

  return res.json(serializeMoto(moto));
});

// DELETE /motos/:motoId
router.delete("/motos/:motoId", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const id = Number(req.params.motoId);

  const moto = db.prepare("SELECT id, status FROM motos WHERE id = ?").get(id) as any;
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });

  // A finished race keeps its results, as on the website.
  if (moto.status === "completed" && db.prepare("SELECT 1 FROM race_results WHERE moto_id = ? LIMIT 1").get(id)) {
    return res.status(409).json({ error: "This race is finished and has results, so it can't be deleted. If it shouldn't count, restart it (that clears its laps) and then delete it." });
  }

  db.prepare("DELETE FROM split_crossings WHERE moto_id = ?").run(id);
  db.prepare("DELETE FROM lap_crossings WHERE moto_id = ?").run(id);
  db.prepare("DELETE FROM race_results WHERE moto_id = ?").run(id);
  db.prepare("DELETE FROM motos WHERE id = ?").run(id);
  return res.status(204).send();
});

// DELETE /events/:eventId/motos — bulk-delete non-completed motos
router.delete("/events/:eventId/motos", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const eventId = Number(req.params.eventId);

  const targets = db
    .prepare(
      "SELECT id FROM motos WHERE event_id = ? AND status != 'completed'",
    )
    .all(eventId) as any[];

  if (targets.length === 0) return res.status(204).send();

  const ids = targets.map((m: any) => m.id);
  const placeholders = ids.map(() => "?").join(",");

  db.prepare(`DELETE FROM split_crossings WHERE moto_id IN (${placeholders})`).run(...ids);
  db.prepare(`DELETE FROM lap_crossings WHERE moto_id IN (${placeholders})`).run(
    ...ids,
  );
  db.prepare(`DELETE FROM race_results WHERE moto_id IN (${placeholders})`).run(
    ...ids,
  );
  db.prepare(`DELETE FROM motos WHERE id IN (${placeholders})`).run(...ids);

  return res.status(204).send();
});

// POST /motos/:motoId/restart — wipe crossings and reset status to scheduled
router.post("/motos/:motoId/restart", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const id = Number(req.params.motoId);

  const moto = db.prepare("SELECT * FROM motos WHERE id = ?").get(id) as any;
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });

  db.prepare("DELETE FROM split_crossings WHERE moto_id = ?").run(id);
  db.prepare("DELETE FROM lap_crossings WHERE moto_id = ?").run(id);
  db.prepare(
    "UPDATE race_results SET lap_times = '[]', total_time = NULL WHERE moto_id = ?",
  ).run(id);
  db.prepare(
    `UPDATE motos
     SET status = 'scheduled', started_at = NULL, time_expired_at = NULL,
         completed_at = NULL, paused_at = NULL, total_paused_ms = 0
     WHERE id = ?`,
  ).run(id);

  const updated = db.prepare("SELECT * FROM motos WHERE id = ?").get(id) as any;

  const snapshot = buildLeaderboard(id);
  if (snapshot) sseBroadcast(id, snapshot);

  return res.json({ ok: true, moto: serializeMoto(updated) });
});

// POST /motos/:motoId/pause — freeze the clock without ending the moto
router.post("/motos/:motoId/pause", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const id = Number(req.params.motoId);

  const moto = db.prepare("SELECT * FROM motos WHERE id = ?").get(id) as any;
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (moto.status !== "in_progress") return res.status(400).json({ error: "This moto isn't running. Start it on the Motos page first." });
  if (moto.paused_at) return res.status(400).json({ error: "This moto is already paused." });

  db.prepare("UPDATE motos SET paused_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  const updated = db.prepare("SELECT * FROM motos WHERE id = ?").get(id) as any;
  const snapshot = buildLeaderboard(id);
  if (snapshot) sseBroadcast(id, snapshot);
  return res.json(serializeMoto(updated));
});

// POST /motos/:motoId/resume — unfreeze the clock from where it was paused
router.post("/motos/:motoId/resume", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const id = Number(req.params.motoId);

  const moto = db.prepare("SELECT * FROM motos WHERE id = ?").get(id) as any;
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (moto.status !== "in_progress") return res.status(400).json({ error: "This moto isn't running. Start it on the Motos page first." });
  if (!moto.paused_at) return res.status(400).json({ error: "This moto isn't paused." });

  const pausedAtMs = new Date(moto.paused_at).getTime();
  const additionalMs = Number.isNaN(pausedAtMs) ? 0 : Math.max(0, Date.now() - pausedAtMs);
  db.prepare("UPDATE motos SET paused_at = NULL, total_paused_ms = ? WHERE id = ?")
    .run((moto.total_paused_ms ?? 0) + additionalMs, id);
  const updated = db.prepare("SELECT * FROM motos WHERE id = ?").get(id) as any;
  const snapshot = buildLeaderboard(id);
  if (snapshot) sseBroadcast(id, snapshot);
  return res.json(serializeMoto(updated));
});

/** An event's motos as the combined-start planner sees them (all, or just `onlyIds`). */
function combineCandidates(eventId: number, onlyIds?: number[]): CombineCandidate[] {
  const rows = getDb().prepare("SELECT id, race_class, type, moto_number, status, staggered_group_id, lineup FROM motos WHERE event_id = ?").all(eventId) as any[];
  return rows
    .filter(m => !onlyIds || onlyIds.includes(m.id))
    .map(m => ({
      id: m.id,
      raceClass: m.race_class ?? "",
      type: m.type ?? "heat",
      motoNumber: m.moto_number ?? 0,
      status: m.status,
      grouped: m.staggered_group_id != null,
      riderIds: (parseJsonArr(m.lineup) as Array<{ riderId?: unknown }>).map(l => Number(l.riderId)).filter(Number.isFinite),
    }));
}

/**
 * Link motos into one start group, in this order (the website's linkStartGroup):
 * old groups they were in are cleared, the group's run-order numbers are shared
 * out in start order, and `combined` marks a combined start.
 */
function linkStartGroup(ids: number[], combined: boolean): void {
  const db = getDb();
  const placeholders = ids.map(() => "?").join(",");
  const existing = db.prepare(`SELECT id, staggered_group_id, moto_number FROM motos WHERE id IN (${placeholders})`).all(...ids) as any[];
  const oldGroupIds = [...new Set(existing.map((m: any) => m.staggered_group_id).filter((g: any) => g != null))] as number[];
  if (oldGroupIds.length > 0) {
    db.prepare(
      `UPDATE motos SET staggered_group_id = NULL, staggered_order = NULL, combined_start = 0 WHERE staggered_group_id IN (${oldGroupIds.map(() => "?").join(",")})`,
    ).run(...oldGroupIds);
  }
  // Use min ID as stable group identifier
  const groupId = Math.min(...ids);
  const sortedNums = existing.map((m: any) => m.moto_number ?? 0).sort((a: number, b: number) => a - b);
  const updateStmt = db.prepare("UPDATE motos SET staggered_group_id = ?, staggered_order = ?, moto_number = ?, combined_start = ? WHERE id = ?");
  for (let i = 0; i < ids.length; i++) updateStmt.run(groupId, i + 1, sortedNums[i] ?? 0, combined ? 1 : 0, ids[i]);
}

// POST /events/:eventId/combine-starts { gateSize } — "Combine starts for smaller
// classes": link the races still to run into combined starts that fit the gate.
router.post("/events/:eventId/combine-starts", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const eventId = Number(req.params.eventId);
  const gateSize = Math.trunc(Number(req.body?.gateSize));
  if (!(gateSize >= 2)) return res.status(400).json({ error: "Enter how many gate spots there are (2 or more)." });
  const candidates = combineCandidates(eventId);
  const groups = planCombinedStarts(candidates, gateSize);
  for (const ids of groups) linkStartGroup(ids, true);
  const byId = new Map(candidates.map(c => [c.id, c]));
  return res.json({
    ok: true,
    gateSize,
    groups: groups.map(ids => ({
      motoIds: ids,
      classes: ids.map(id => byId.get(id)?.raceClass ?? ""),
      riders: ids.reduce((n, id) => n + (byId.get(id)?.riderIds.length ?? 0), 0),
    })),
  });
});

// POST /events/:eventId/stagger — link N motos as a staggered start group
router.post("/events/:eventId/stagger", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const { orderedMotoIds } = req.body;
  if (!Array.isArray(orderedMotoIds) || orderedMotoIds.length < 2) {
    return res.status(400).json({ error: "Pick at least 2 motos to reorder." });
  }
  const ids = orderedMotoIds.map(Number);
  const unique = new Set(ids);
  if (unique.size !== ids.length) {
    return res.status(400).json({ error: "The same moto is listed twice. Refresh the page and try again." });
  }

  // Combined start: classes share the gate and leave together, so no rider may
  // be in two of them and none may have started (the website's check).
  const combined = req.body.combined === true;
  if (combined) {
    const problem = combineProblem(combineCandidates(Number(req.params.eventId), ids));
    if (problem) return res.status(400).json({ error: problem });
  }
  linkStartGroup(ids, combined);
  return res.json({ ok: true });
});

// DELETE /motos/:motoId/stagger — remove one moto from its stagger group; re-normalizes remaining order
router.delete("/motos/:motoId/stagger", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const id = Number(req.params.motoId);
  const moto = db
    .prepare("SELECT staggered_group_id FROM motos WHERE id = ?")
    .get(id) as any;
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (!moto.staggered_group_id) return res.json({ ok: true });

  // Find remaining group members sorted by current order
  const remaining = db
    .prepare(
      "SELECT id FROM motos WHERE staggered_group_id = ? AND id != ? ORDER BY staggered_order ASC",
    )
    .all(moto.staggered_group_id, id) as any[];

  // Clear this moto
  db.prepare(
    "UPDATE motos SET staggered_group_id = NULL, staggered_order = NULL, combined_start = 0 WHERE id = ?",
  ).run(id);

  if (remaining.length <= 1) {
    // Group dissolves
    if (remaining.length === 1) {
      db.prepare(
        "UPDATE motos SET staggered_group_id = NULL, staggered_order = NULL, combined_start = 0 WHERE id = ?",
      ).run(remaining[0].id);
    }
    return res.json({ ok: true });
  }

  // Re-normalize order for remaining group members
  const updateOrder = db.prepare("UPDATE motos SET staggered_order = ? WHERE id = ?");
  for (let i = 0; i < remaining.length; i++) {
    updateOrder.run(i + 1, remaining[i].id);
  }
  return res.json({ ok: true });
});

// POST /events/:eventId/motos/reorder — bulk reassign motoNumber values
router.post("/events/:eventId/motos/reorder", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const eventId = Number(req.params.eventId);
  const { motoIds } = req.body as { motoIds: number[] };

  if (!Array.isArray(motoIds) || motoIds.length === 0) {
    return res.status(400).json({ error: "Pick at least one moto." });
  }
  const unique = new Set(motoIds);
  if (unique.size !== motoIds.length) {
    return res.status(400).json({ error: "The same moto is listed twice. Refresh the page and try again." });
  }

  const existing = db
    .prepare(
      `SELECT id FROM motos WHERE event_id = ? AND id IN (${motoIds.map(() => "?").join(",")})`,
    )
    .all(eventId, ...motoIds) as any[];

  const existingIds = new Set(existing.map((m: any) => m.id));
  const invalid = motoIds.filter((id) => !existingIds.has(id));
  if (invalid.length > 0) {
    return res
      .status(400)
      .json({ error: "Some of these motos are no longer in this event. Refresh the Motos page and try again." });
  }

  const updateStmt = db.prepare(
    "UPDATE motos SET moto_number = ? WHERE id = ? AND event_id = ?",
  );
  const reorderTx = db.transaction(() => {
    for (let i = 0; i < motoIds.length; i++) {
      updateStmt.run(i + 1, motoIds[i], eventId);
    }
  });
  reorderTx();

  const motos = db
    .prepare("SELECT * FROM motos WHERE event_id = ? ORDER BY moto_number ASC")
    .all(eventId) as any[];
  return res.json(motos.map(m => serializeMoto(m)));
});

// GET /motos/:motoId/results — race results for a moto (used by results tab + results entry)
router.get("/motos/:motoId/results", (req, res) => {
  const db = getDb();
  const motoId = Number(req.params.motoId);
  const results = db
    .prepare(
      `SELECT rr.*, r.first_name, r.last_name
       FROM race_results rr
       LEFT JOIN riders r ON rr.rider_id = r.id
       WHERE rr.moto_id = ?
       ORDER BY rr.position ASC`,
    )
    .all(motoId) as any[];
  return res.json(
    results.map((r: any) => ({
      id: r.id,
      motoId: r.moto_id,
      eventId: r.event_id,
      riderId: r.rider_id,
      riderName: r.first_name
        ? `${r.first_name} ${r.last_name ?? ""}`.trim()
        : null,
      raceClass: r.race_class,
      position: r.position,
      bibNumber: r.bib_number,
      lapTimes: parseJsonArr<number>(r.lap_times),
      totalTime: r.total_time,
      dnf: r.dnf === 1,
      dns: r.dns === 1,
    })),
  );
});

// GET /events/:eventId/race-results — all results for an event (results browser)
router.get("/events/:eventId/race-results", (req, res) => {
  const db = getDb();
  const eventId = Number(req.params.eventId);
  const results = db
    .prepare(
      `SELECT rr.*, r.first_name, r.last_name, m.name AS moto_name, m.type AS moto_type
       FROM race_results rr
       LEFT JOIN riders r ON rr.rider_id = r.id
       LEFT JOIN motos m ON rr.moto_id = m.id
       WHERE rr.event_id = ?
       ORDER BY rr.moto_id ASC, rr.position ASC`,
    )
    .all(eventId) as any[];
  return res.json(
    results.map((r: any) => ({
      id: r.id,
      motoId: r.moto_id,
      motoName: r.moto_name,
      motoType: r.moto_type,
      riderId: r.rider_id,
      riderName: r.first_name
        ? `${r.first_name} ${r.last_name ?? ""}`.trim()
        : null,
      raceClass: r.race_class,
      position: r.position,
      bibNumber: r.bib_number,
      lapTimes: parseJsonArr<number>(r.lap_times),
      totalTime: r.total_time,
      dnf: r.dnf === 1,
      dns: r.dns === 1,
    })),
  );
});

// ─── Generate lineups ────────────────────────────────────────────────────────

function getEventFormat(eventId: number): { isSupercross: boolean } {
  const db = getDb();
  const event = db
    .prepare("SELECT scoring_table_id FROM events WHERE id = ?")
    .get(eventId) as any;
  if (!event?.scoring_table_id) return { isSupercross: false };

  const table = db
    .prepare("SELECT main_event_only FROM points_tables WHERE id = ?")
    .get(event.scoring_table_id) as any;
  return { isSupercross: table?.main_event_only === 1 };
}

// POST /events/:eventId/generate-lineups
router.post("/events/:eventId/generate-lineups", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const eventId = Number(req.params.eventId);
  const event = db.prepare("SELECT club_id, date, end_date, race_style, state, track_lat, track_lng FROM events WHERE id = ?").get(eventId) as any;
  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  if (String(event.end_date ?? event.date ?? "").substring(0, 10) < eventToday({ state: event.state, trackLat: event.track_lat, trackLng: event.track_lng })) {
    return res.status(422).json({
      error: "The race date has already passed. Update the event's race date to a future date before generating motos.",
    });
  }

  const body = req.body ?? {};
  const timing = normalizeMotoTiming(body.lapCount, body.timeLimitMs, body.plusLaps);
  if ("error" in timing) return res.status(400).json({ error: timing.error });
  const pick = gatePickFrom(body);
  const { isSupercross } = getEventFormat(eventId);
  const seeds = loadSeedData(db, eventId, event.club_id, pick, { seedEventId: optionalId(body.seedEventId), seriesId: optionalId(body.seriesId) });
  if ("error" in seeds) return res.status(400).json({ error: seeds.error });

  const plan = planEventLineups(existingRaces(db, eventId), {
    raceFormat: body.raceFormat,
    classes: Array.isArray(body.classes) ? body.classes : [],
    ridersPerHeat: Number(body.ridersPerHeat) || null,
    pick,
    rounds: Array.isArray(body.rounds) ? body.rounds.map(Number) : null,
    minRacesBetween: minRacesBetweenFrom(body.minRacesBetween),
    supercross: isSupercross,
    raceType: raceTypeFor({ raceStyle: event.race_style, supercross: isSupercross, enduroRaceType: body.raceType }),
  }, loadLineupRiders(db, eventId, body.useRegistrations === true), seeds.data);
  if (!plan.ok) {
    const one = plan.running.length === 1;
    return res.status(409).json({
      error: `${plan.running.join(", ")} ${one ? "is" : "are"} running right now. Finish ${one ? "it" : "them"} first, or untick ${one ? "its round" : "those rounds"} under Generate Moto(s).`,
    });
  }

  const insertMoto = db.prepare(
    `INSERT INTO motos (event_id, name, type, race_class, moto_number, status, lineup, lap_count, time_limit_ms, plus_laps, created_at)
     VALUES (?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, datetime('now'))`,
  );
  const inserted: number[] = [];
  db.transaction(() => {
    if (plan.remove.length > 0) {
      // A replaced race's stray reads and results go with it.
      const ph = plan.remove.map(() => "?").join(",");
      for (const table of ["split_crossings", "lap_crossings", "race_results"]) {
        db.prepare(`DELETE FROM ${table} WHERE moto_id IN (${ph})`).run(...plan.remove);
      }
      db.prepare(`DELETE FROM motos WHERE id IN (${ph})`).run(...plan.remove);
    }
    for (const race of plan.create) {
      const r = insertMoto.run(eventId, race.name, race.type, race.raceClass, race.motoNumber, JSON.stringify(lineupEntries(race.riders)),
        timing.lapCount, timing.timeLimitMs, timing.plusLaps);
      inserted.push(Number(r.lastInsertRowid));
    }
  })();

  const motos = inserted.map((id) => db.prepare("SELECT * FROM motos WHERE id = ?").get(id) as any).filter(Boolean);
  return res.json(motos.map(m => serializeMoto(m)));
});

// POST /events/:eventId/motos/:motoId/generate-lineup — regenerate lineup for single moto
router.post("/events/:eventId/motos/:motoId/generate-lineup", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const eventId = Number(req.params.eventId);
  const motoId = Number(req.params.motoId);
  const body = req.body ?? {};

  const moto = db.prepare("SELECT * FROM motos WHERE id = ? AND event_id = ?").get(motoId, eventId) as any;
  if (!moto) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });
  if (moto.status === "completed") return res.status(409).json({ error: "This moto is finished, so its lineup can't change." });
  if (!moto.race_class) return res.status(400).json({ error: "This moto has no class set. Edit the moto and choose a class." });
  const raceClass = moto.race_class as string;
  const event = db.prepare("SELECT club_id FROM events WHERE id = ?").get(eventId) as any;

  const riders = loadLineupRiders(db, eventId, body.useRegistrations === true, raceClass);
  if (riders.length === 0) {
    return res.status(400).json({ error: `No riders are checked in for ${raceClass} yet. Check riders in first, then generate motos.` });
  }
  const pick = gatePickFrom({ gatePickMethod: body.gatePickMethod ?? "random" });
  const seeds = loadSeedData(db, eventId, event?.club_id, pick, { seedEventId: optionalId(body.seedEventId), seriesId: optionalId(body.seriesId) }, raceClass);
  if ("error" in seeds) return res.status(400).json({ error: seeds.error });
  const lineup = lineupEntries(seedRiders(riders, pick, raceClass, seeds.data));

  db.prepare("UPDATE motos SET lineup = ? WHERE id = ?").run(JSON.stringify(lineup), motoId);
  return res.json(serializeMoto(db.prepare("SELECT * FROM motos WHERE id = ?").get(motoId)));
});

// POST /events/:eventId/generate-practice-sessions
router.post("/events/:eventId/generate-practice-sessions", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const eventId = Number(req.params.eventId);
  const {
    raceClass, raceClasses, maxRidersPerSession, timeLimitMs, scheduledTime,
    name: customName, lapCount, countdownSeconds, practiceMode,
  } = req.body;

  const targetClasses: string[] = Array.isArray(raceClasses) && raceClasses.length > 0
    ? raceClasses
    : raceClass ? [raceClass] : [];

  if (targetClasses.length === 0 || !maxRidersPerSession) {
    return res.status(400).json({ error: "Choose a class and enter the most riders per session." });
  }

  const max = Number(maxRidersPerSession);
  if (isNaN(max) || max < 1) return res.status(400).json({ error: "Enter the most riders per session (1 or more)." });

  const isAllClasses = targetClasses.includes("All Classes");

  const db = getDb();

  let checkinRows: any[];
  if (isAllClasses) {
    checkinRows = db.prepare(
      `SELECT c.rider_id, c.race_class, c.bib_number, c.rfid_number,
              r.first_name, r.last_name
       FROM checkins c LEFT JOIN riders r ON c.rider_id = r.id
       WHERE c.event_id = ? AND c.checked_in = 1`,
    ).all(eventId) as any[];
  } else {
    const placeholders = targetClasses.map(() => "?").join(", ");
    checkinRows = db.prepare(
      `SELECT c.rider_id, c.race_class, c.bib_number, c.rfid_number,
              r.first_name, r.last_name
       FROM checkins c LEFT JOIN riders r ON c.rider_id = r.id
       WHERE c.event_id = ? AND c.checked_in = 1 AND c.race_class IN (${placeholders})`,
    ).all(eventId, ...targetClasses) as any[];
  }

  if (checkinRows.length === 0) {
    return res.status(400).json({ error: "No riders are checked in for these classes yet. Check riders in first, then generate motos." });
  }

  const sessionCount = Math.ceil(checkinRows.length / max);
  // The sessions run before the racing still to come, in order.
  let nextMotoNumber = makeRoomForPractices(db, eventId, sessionCount);
  const created: any[] = [];

  const insert = db.prepare(
    `INSERT INTO motos
       (event_id, name, type, race_class, race_classes, moto_number, status,
        lineup, time_limit_ms, scheduled_time, lap_count, practice_mode, countdown_seconds, created_at)
     VALUES (?, ?, 'practice', ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, ?, datetime('now'))`,
  );

  for (let i = 0; i < checkinRows.length; i += max) {
    const group = checkinRows.slice(i, i + max);
    const sessionNum = Math.floor(i / max) + 1;
    const suffix = sessionCount > 1 ? ` – Group ${sessionNum}` : "";

    const baseName = customName?.trim()
      ? customName.trim()
      : isAllClasses
        ? "Open Practice"
        : targetClasses.length > 1
          ? "Mixed Practice"
          : `${targetClasses[0]} Practice`;
    const name = `${baseName}${suffix}`;

    const lineup = group.map((r: any, idx: number) => ({
      position: idx + 1,
      riderId: r.rider_id,
      riderName: `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim() || `Rider #${r.rider_id}`,
      bibNumber: r.bib_number ?? null,
      rfidNumber: r.rfid_number ?? null,
    }));

    const result = insert.run(
      eventId,
      name,
      isAllClasses ? "" : targetClasses[0],
      isAllClasses ? null : JSON.stringify(targetClasses),
      nextMotoNumber++,
      JSON.stringify(lineup),
      timeLimitMs ? Number(timeLimitMs) : null,
      scheduledTime ?? null,
      lapCount ? Number(lapCount) : null,
      practiceMode ?? "lap_count",
      countdownSeconds ? Number(countdownSeconds) : null,
    );

    const moto = db.prepare("SELECT * FROM motos WHERE id = ?").get(result.lastInsertRowid) as any;
    created.push(serializeMoto(moto));
  }

  return res.status(201).json(created);
});

// POST /events/:eventId/advance-to-main — move the top heat finishers into the
// Main Event lineup (manual trigger). Mirrors the cloud handler.
router.post("/events/:eventId/advance-to-main", (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const db = getDb();
  const eventId = Number(req.params.eventId);
  const { raceClass, topPerHeat = 5 } = req.body ?? {};
  if (!raceClass) return res.status(400).json({ error: "Choose a class." });

  const built = buildMainLineup(db, eventId, String(raceClass), Number(topPerHeat) || 5);
  if (built === "no_heats") return res.status(404).json({ error: "This class has no heat motos yet. Generate motos on the Motos page first." });
  if (built === "no_main") return res.status(404).json({ error: "No main event moto found. Generate lineups first." });
  if (typeof built === "string") return res.status(409).json({ error: "Finish every heat of this class first." });
  db.prepare("UPDATE motos SET lineup = ? WHERE id = ?").run(JSON.stringify(built.lineup), built.mainId);
  const updated = db.prepare("SELECT * FROM motos WHERE id = ?").get(built.mainId) as any;
  return res.json(serializeMoto(updated));
});

export default router;
