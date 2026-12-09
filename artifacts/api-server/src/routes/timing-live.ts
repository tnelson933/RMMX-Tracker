// Live views: leaderboard and announcer SSE, announcer audio, crossings list and edits, enduro runs.
// Split from routes/timing.ts (Phase F); mounted by it in the original route order.
import { scoreMotoPoints } from "../services/scoring/points";
import { withMotoLock } from "../services/timing/motoLock";
import { Router } from "express";
import { db } from "@workspace/db";
import {
  lapCrossingsTable,
  splitCrossingsTable,
  motosTable,
  raceResultsTable,
  rfidAssignmentsTable,
  ridersTable,
  eventsTable,
  usersTable,
} from "@workspace/db";
import { rerankEnduroTest } from "../lib/scoring/enduro";
import { pairEnduroRuns } from "../lib/enduroOverall";
import { logger } from "../lib/logger";
import { eq, and, asc, isNotNull, inArray } from "drizzle-orm";
import { clubIdForMoto } from "../lib/ingestAuth";
import { callerOwnsClub } from "../middleware/accessControl";
import { planSplitRefile } from "@workspace/race-day-engine/sectors";
import { formatLapTime } from "@workspace/race-day-engine/leaderboard";
import { getStaffClubId } from "../middleware/staffClub";
import { sseSubscribe, sseUnsubscribe, sseBroadcast, announcerSubscribe, announcerUnsubscribe } from "../services/timing/liveFeeds";
import { buildLeaderboard } from "../services/timing/leaderboard";
import { announcerAudio, getAnnouncerState, activeAnnouncement } from "../services/timing/announcer";
import { rescoreRiderInMoto, rescoreEnduroRider, _processCrossing } from "../services/timing/crossings";
import { checkMotoClubAccess } from "./timing-shared";

const router = Router();

// GET /timing/live/:motoId — SSE stream for live leaderboard
router.get("/timing/live/:motoId", async (req, res) => {
  const motoId = Number(req.params.motoId);
  const staffCId = getStaffClubId(res);
  if (!await checkMotoClubAccess(motoId, staffCId)) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  const sock = (req as any).socket;
  sock?.setNoDelay?.(true);
  sock?.setTimeout?.(0);
  sock?.setKeepAlive?.(true, 1_000);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("X-Accel-Buffering", "no");
  (res as any).flushHeaders?.();

  // Serialize the baseline/subscription handoff with crossing ingestion. A
  // crossing is therefore either represented in this historical baseline or
  // delivered live after subscription, never both and never neither.
  await withMotoLock(motoId, async () => {
    const snapshot = await buildLeaderboard(motoId);
    if (snapshot) {
      (res as any).write(`data: ${JSON.stringify(snapshot)}\n\n`);
    } else {
      (res as any).write(`data: ${JSON.stringify({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." })}\n\n`);
    }
    sseSubscribe(motoId, res);
  });

  // Heartbeat every 20s to prevent proxy timeouts
  const heartbeat = setInterval(() => {
    try {
      (res as any).write(": heartbeat\n\n");
    } catch {
      clearInterval(heartbeat);
    }
  }, 20_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    sseUnsubscribe(motoId, res);
  });

  return;
});

router.get("/timing/announcer-live/:motoId", async (req, res) => {
  const motoId = Number(req.params.motoId);
  const staffCId = getStaffClubId(res);
  if (!await checkMotoClubAccess(motoId, staffCId)) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("Access-Control-Allow-Origin", "*");
  (res as any).flushHeaders?.();

  const state = getAnnouncerState(motoId);
  const [persisted] = await db
    .select({ sequence: motosTable.announcerSequence })
    .from(motosTable)
    .where(eq(motosTable.id, motoId));
  state.sequence = Math.max(state.sequence, persisted?.sequence ?? 0);
  (res as any).write(`data: ${JSON.stringify({
    type: "announcement-state",
    announcement: activeAnnouncement(state),
    sequence: state.sequence,
  })}\n\n`);
  announcerSubscribe(motoId, res);

  const heartbeat = setInterval(() => {
    try {
      (res as any).write(": heartbeat\n\n");
    } catch {
      clearInterval(heartbeat);
    }
  }, 20_000);
  req.on("close", () => {
    clearInterval(heartbeat);
    announcerUnsubscribe(motoId, res);
  });
  return;
});

router.get("/timing/announcer-audio/:eventId", (req, res) => {
  const audio = announcerAudio.get(req.params.eventId);
  if (!audio) return res.status(404).json({ error: "Announcement audio expired" });
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "public, max-age=300, immutable");
  return res.send(audio.buffer);
});

// GET /timing/crossings/:motoId — all raw crossings (debug / replay)
// Public route (live timing views). Transponder/RFID numbers are shown only to the
// owning club's organizers/staff (and super admins): everyone else, signed out or
// another club, gets the laps and names without the tag numbers.
router.get("/timing/crossings/:motoId", async (req, res) => {
  const motoId = Number(req.params.motoId);
  const staffCId = getStaffClubId(res);
  if (!await checkMotoClubAccess(motoId, staffCId)) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  const showTagNumbers = callerOwnsClub(res, await clubIdForMoto(motoId));
  const crossings = await db
    .select({
      id: lapCrossingsTable.id,
      rfidNumber: lapCrossingsTable.rfidNumber,
      riderId: lapCrossingsTable.riderId,
      eventId: lapCrossingsTable.eventId,
      crossingTime: lapCrossingsTable.crossingTime,
      lapNumber: lapCrossingsTable.lapNumber,
      lapTimeMs: lapCrossingsTable.lapTimeMs,
      readerId: lapCrossingsTable.readerId,
      firstName: ridersTable.firstName,
      lastName: ridersTable.lastName,
    })
    .from(lapCrossingsTable)
    .leftJoin(ridersTable, eq(lapCrossingsTable.riderId, ridersTable.id))
    .where(eq(lapCrossingsTable.motoId, motoId))
    .orderBy(asc(lapCrossingsTable.crossingTime));

  // Fallback: crossings recorded before the RFID assignment existed have riderId=null
  // and therefore miss the join above. Look them up via rfid_assignments so the feed
  // always shows a name when the rider is registered for this event.
  const nameByRfid = new Map<string, { firstName: string | null; lastName: string | null }>();
  const unnamedRfids = [...new Set(crossings.filter(c => !c.firstName).map(c => c.rfidNumber))];
  if (unnamedRfids.length > 0) {
    const eventId = crossings.find(c => !c.firstName)!.eventId;
    const assignments = await db
      .select({
        rfidNumber: rfidAssignmentsTable.rfidNumber,
        firstName: ridersTable.firstName,
        lastName: ridersTable.lastName,
      })
      .from(rfidAssignmentsTable)
      .leftJoin(ridersTable, eq(rfidAssignmentsTable.riderId, ridersTable.id))
      .where(and(
        eq(rfidAssignmentsTable.eventId, eventId),
        inArray(rfidAssignmentsTable.rfidNumber, unnamedRfids),
      ));
    for (const a of assignments) nameByRfid.set(a.rfidNumber, { firstName: a.firstName, lastName: a.lastName });
  }

  return res.json(
    crossings.map((c) => {
      const firstName = c.firstName ?? nameByRfid.get(c.rfidNumber)?.firstName ?? null;
      const lastName = c.lastName ?? nameByRfid.get(c.rfidNumber)?.lastName ?? null;
      return {
        id: c.id,
        rfidNumber: showTagNumbers ? c.rfidNumber : null,
        riderId: c.riderId,
        crossingTime: c.crossingTime.toISOString(),
        lapNumber: c.lapNumber,
        lapTimeMs: c.lapTimeMs,
        readerId: c.readerId,
        riderName: firstName ? `${firstName} ${lastName}` : null,
        lapTime: c.lapTimeMs ? formatLapTime(c.lapTimeMs) : null,
      };
    })
  );
});

// DELETE /timing/crossings/:crossingId — remove a phantom/bad crossing and recalculate results
router.delete("/timing/crossings/:crossingId", async (req, res) => {
  // ── Auth: must be a logged-in organizer ──────────────────────────────────
  const session = req.session as any;
  if (!session?.userId) {
    return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  }

  const crossingId = Number(req.params.crossingId);
  if (!crossingId || isNaN(crossingId)) {
    return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  }

  // Load the crossing to delete
  const [crossing] = await db
    .select()
    .from(lapCrossingsTable)
    .where(eq(lapCrossingsTable.id, crossingId));

  if (!crossing) {
    return res.status(404).json({ error: "This lap couldn't be found. It may have been deleted. Refresh the page." });
  }

  const { motoId, rfidNumber, riderId } = crossing;

  // Load the moto (need startedAt for lap time recalculation)
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });

  // ── Ownership check: session user must belong to the same club as the event ──
  const [sessionUser] = await db
    .select({ clubId: usersTable.clubId, role: usersTable.role })
    .from(usersTable)
    .where(eq(usersTable.id, session.userId));

  if (!sessionUser) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  if (sessionUser.role !== "super_admin") {
    const [event] = await db
      .select({ clubId: eventsTable.clubId })
      .from(eventsTable)
      .where(eq(eventsTable.id, moto.eventId));

    if (!event || event.clubId !== sessionUser.clubId) {
      return res.status(403).json({ error: "This event belongs to another club. Open one of your club's events instead." });
    }
  }

  // Motocross: rebuild the rider's laps from everything left (every tag and
  // manual entry), inside the moto's lock so a lap arriving now can't interleave.
  if (moto.type !== "enduro_test") {
    await withMotoLock(motoId, () => db.transaction(async (tx) => {
      await tx.delete(lapCrossingsTable).where(eq(lapCrossingsTable.id, crossingId));
      const remaining = await tx
        .select()
        .from(lapCrossingsTable)
        .where(and(
          eq(lapCrossingsTable.motoId, motoId),
          riderId ? eq(lapCrossingsTable.riderId, riderId) : eq(lapCrossingsTable.rfidNumber, rfidNumber),
        ));
      // Split reads are filed under the lap in progress; refile them for the new
      // numbering (race-day engine planSplitRefile).
      const splits = await tx.select({ id: splitCrossingsTable.id, splitSequence: splitCrossingsTable.splitSequence, crossingTime: splitCrossingsTable.crossingTime })
        .from(splitCrossingsTable)
        .where(and(eq(splitCrossingsTable.motoId, motoId), eq(splitCrossingsTable.rfidNumber, rfidNumber)))
        .orderBy(asc(splitCrossingsTable.crossingTime), asc(splitCrossingsTable.id));
      const plan = planSplitRefile(remaining.map(c => new Date(c.crossingTime)), splits.map(s => ({ ...s, crossingTime: new Date(s.crossingTime) })));
      for (const id of plan.remove) await tx.delete(splitCrossingsTable).where(eq(splitCrossingsTable.id, id));
      for (const { id } of plan.keep) await tx.update(splitCrossingsTable).set({ lapNumber: -id }).where(eq(splitCrossingsTable.id, id));
      for (const { id, lapNumber } of plan.keep) await tx.update(splitCrossingsTable).set({ lapNumber }).where(eq(splitCrossingsTable.id, id));

      // Rebuilds the laps; a rider with no laps left loses their result before places are worked out.
      await rescoreRiderInMoto(moto, riderId, rfidNumber, undefined, tx);
    }));
  } else {
    // Enduro: rebuild the rider's runs as start/finish pairs (by rider, not tag,
    // so RFID and manual reads stay one sequence) inside the moto's lock, then
    // re-rank the test per class.
    await withMotoLock(motoId, () => db.transaction(async (tx) => {
      await tx.delete(lapCrossingsTable).where(eq(lapCrossingsTable.id, crossingId));
      if (riderId) await rescoreEnduroRider(moto, riderId, tx);
      await rerankEnduroTest(motoId, undefined, tx);
    }));
  }

  // A lap removed after the race finished changes the finishing order: the
  // points follow it (a running race is scored when it finishes).
  if (moto.status === "completed" && moto.type !== "practice") {
    await scoreMotoPoints(motoId).catch(() => {});
  }

  // Broadcast updated leaderboard (outside transaction — read-only)
  // Include correction: true so live viewers know a crossing was removed
  const snapshot = await buildLeaderboard(motoId);
  if (snapshot) sseBroadcast(motoId, { ...snapshot, correction: true });

  return res.json({ ok: true });
});

// GET /motos/:motoId/open-runs — enduro riders currently on course (a start
// read with no finish yet). Organizer only (default-deny), club-checked.
router.get("/motos/:motoId/open-runs", async (req, res) => {
  const motoId = Number(req.params.motoId);
  if (!Number.isInteger(motoId) || motoId <= 0) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!await checkMotoClubAccess(motoId, getStaffClubId(res))) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });
  if (moto.type !== "enduro_test") return res.json([]);
  const rows = await db
    .select({
      id: lapCrossingsTable.id,
      riderId: lapCrossingsTable.riderId,
      crossingTime: lapCrossingsTable.crossingTime,
      firstName: ridersTable.firstName,
      lastName: ridersTable.lastName,
    })
    .from(lapCrossingsTable)
    .leftJoin(ridersTable, eq(lapCrossingsTable.riderId, ridersTable.id))
    .where(and(eq(lapCrossingsTable.motoId, motoId), isNotNull(lapCrossingsTable.riderId)))
    .orderBy(asc(lapCrossingsTable.id));
  const byRider = new Map<number, typeof rows>();
  for (const r of rows) {
    const list = byRider.get(r.riderId!) ?? [];
    list.push(r);
    byRider.set(r.riderId!, list);
  }
  const results = await db
    .select({ riderId: raceResultsTable.riderId, bibNumber: raceResultsTable.bibNumber })
    .from(raceResultsTable)
    .where(eq(raceResultsTable.motoId, motoId));
  const bibs = new Map(results.map((r) => [r.riderId, r.bibNumber]));
  const now = Date.now();
  const open = [...byRider.entries()]
    .map(([riderId, list]) => ({ riderId, list, run: pairEnduroRuns(list) }))
    .filter((x) => x.run.open != null)
    .map(({ riderId, list, run }) => ({
      riderId,
      riderName: [list[0].firstName, list[0].lastName].filter(Boolean).join(" ") || `Rider #${riderId}`,
      bibNumber: bibs.get(riderId) ?? null,
      runNumber: run.runs.length + 1,
      startCrossingId: run.open!.id,
      startedAt: new Date(run.open!.crossingTime).toISOString(),
    }))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return res.json(open);
});

// POST /motos/:motoId/riders/:riderId/close-run — void a rider's open start on
// an enduro test (missed finish read), so their next read starts a fresh run.
// Organizer only (default-deny), club-checked; runs inside the moto lock.
router.post("/motos/:motoId/riders/:riderId/close-run", async (req, res) => {
  const motoId = Number(req.params.motoId);
  const riderId = Number(req.params.riderId);
  if (!Number.isInteger(motoId) || motoId <= 0 || !Number.isInteger(riderId) || riderId <= 0) {
    return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  }
  if (!await checkMotoClubAccess(motoId, getStaffClubId(res))) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });
  if (moto.type !== "enduro_test") return res.status(400).json({ error: "Only enduro tests have open runs" });

  const voided = await withMotoLock(motoId, () => db.transaction(async (tx) => {
    const crossings = await tx
      .select()
      .from(lapCrossingsTable)
      .where(and(eq(lapCrossingsTable.motoId, motoId), eq(lapCrossingsTable.riderId, riderId)))
      .orderBy(asc(lapCrossingsTable.id));
    const { open } = pairEnduroRuns(crossings);
    if (!open) return null;
    await tx.delete(lapCrossingsTable).where(eq(lapCrossingsTable.id, open.id));
    await rescoreEnduroRider(moto, riderId, tx);
    await rerankEnduroTest(motoId, undefined, tx);
    return open;
  }));
  if (!voided) return res.status(409).json({ error: "This rider has no open run on this test" });
  logger.info({ motoId, riderId, crossingId: voided.id, startedAt: voided.crossingTime }, "enduro open start voided by organizer");

  const snapshot = await buildLeaderboard(motoId);
  if (snapshot) sseBroadcast(motoId, { ...snapshot, correction: true });
  return res.json({ ok: true, voidedCrossingId: voided.id, startedAt: new Date(voided.crossingTime).toISOString() });
});

// GET /timing/leaderboard/:motoId — snapshot (polling fallback)
router.get("/timing/leaderboard/:motoId", async (req, res) => {
  const motoId = Number(req.params.motoId);
  const staffCId = getStaffClubId(res);
  if (!await checkMotoClubAccess(motoId, staffCId)) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  const snapshot = await buildLeaderboard(motoId);
  if (!snapshot) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });
  return res.json(snapshot);
});

export default router;
