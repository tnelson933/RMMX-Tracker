import { Router } from "express";
import { trackrFieldProblem } from "../lib/trackrRegistry";
import { db } from "@workspace/db";
import { rfidAssignmentsTable, ridersTable, checkinsTable, eventsTable, practiceCrossingsTable, practiceSessionsTable, lapCrossingsTable, raceResultsTable, motosTable, registrationsTable } from "@workspace/db";
import { eq, and, inArray, isNull, isNotNull, asc, or, gt, sql } from "drizzle-orm";
import { formatLapTime } from "./timing";
import { normalizeActiveTransponderIdentifier } from "../lib/riderTimingIdentity";
import { fulfillRmTrackr } from "../lib/rmTrackr";
import { addRiderTransponder, addRiderTransponderIfFree } from "../lib/riderTransponders";
import { riderTiedToClub, RIDER_NOT_IN_CLUB_ERROR } from "../lib/clubRiderAccess";

const router = Router();

function getStaffClubId(res: any): number | null {
  const v = res.locals?.staffClubId;
  return typeof v === "number" ? v : null;
}


router.get("/rfid", async (req, res) => {
  const { eventId, assignmentType } = req.query;
  const isActiveTransponder = assignmentType === "active_transponder";
  if (assignmentType != null && assignmentType !== "rfid" && !isActiveTransponder) {
    return res.status(400).json({ error: "Choose RFID sticker or active transponder." });
  }
  const numEventId = eventId ? parseInt(String(eventId), 10) : null;
  if (eventId && (numEventId === null || isNaN(numEventId))) {
    return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  }
  const staffCId = getStaffClubId(res);
  // Staff: verify the requested event belongs to their club
  if (staffCId !== null && numEventId) {
    const [evt] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, numEventId));
    if (!evt || evt.clubId !== staffCId) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  // Active transponders are not passive RFID assignments. Event registrations
  // are the dedicated event-scoped source, with the rider profile as the
  // persistent active-transponder profile field.
  if (isActiveTransponder) {
    if (!numEventId) {
      return res.status(400).json({ error: "Choose an event for this transponder." });
    }
    const activeRows = await db.select({
      id: registrationsTable.id,
      riderId: registrationsTable.riderId,
      rfidNumber: registrationsTable.myLapsTransponderNumber,
      firstName: ridersTable.firstName,
      lastName: ridersTable.lastName,
      assignedAt: registrationsTable.createdAt,
    }).from(registrationsTable)
      .leftJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
      .where(and(
        eq(registrationsTable.eventId, numEventId),
        isNotNull(registrationsTable.myLapsTransponderNumber),
      ));

    // Multi-class riders have one registration per class; expose one active
    // assignment per rider rather than duplicate rows in the organizer view.
    const byRider = new Map<number, typeof activeRows[number]>();
    for (const row of activeRows) {
      if (!byRider.has(row.riderId)) byRider.set(row.riderId, row);
    }
    return res.json([...byRider.values()].map(a => ({
      id: a.id,
      riderId: a.riderId,
      riderName: `${a.firstName ?? ""} ${a.lastName ?? ""}`.trim(),
      rfidNumber: a.rfidNumber!,
      eventId: numEventId,
      assignedAt: a.assignedAt.toISOString(),
    })));
  }

  // Filter: exclude assignments whose rental expiry has passed
  const notExpired = or(isNull(rfidAssignmentsTable.expiresAt), gt(rfidAssignmentsTable.expiresAt, sql`NOW()`));
  const selectFields = {
    id: rfidAssignmentsTable.id,
    riderId: rfidAssignmentsTable.riderId,
    rfidNumber: rfidAssignmentsTable.rfidNumber,
    eventId: rfidAssignmentsTable.eventId,
    assignedAt: rfidAssignmentsTable.assignedAt,
    firstName: ridersTable.firstName,
    lastName: ridersTable.lastName,
  };
  let assignments;
  if (numEventId) {
    assignments = await db.select(selectFields).from(rfidAssignmentsTable)
      .leftJoin(ridersTable, eq(rfidAssignmentsTable.riderId, ridersTable.id))
      .where(and(eq(rfidAssignmentsTable.eventId, numEventId), notExpired));
  } else if (staffCId !== null) {
    // Staff with no eventId filter — scope to their club's events only
    const clubEvents = await db.select({ id: eventsTable.id }).from(eventsTable).where(eq(eventsTable.clubId, staffCId));
    const clubEventIds = clubEvents.map(e => e.id);
    assignments = clubEventIds.length > 0
      ? await db.select(selectFields).from(rfidAssignmentsTable)
          .leftJoin(ridersTable, eq(rfidAssignmentsTable.riderId, ridersTable.id))
          .where(and(inArray(rfidAssignmentsTable.eventId, clubEventIds), notExpired))
      : [];
  } else {
    assignments = await db.select(selectFields).from(rfidAssignmentsTable)
      .leftJoin(ridersTable, eq(rfidAssignmentsTable.riderId, ridersTable.id))
      .where(notExpired);
  }

  return res.json(assignments.map(a => ({
    id: a.id,
    riderId: a.riderId,
    riderName: `${a.firstName} ${a.lastName}`,
    rfidNumber: a.rfidNumber,
    eventId: a.eventId,
    assignedAt: a.assignedAt.toISOString(),
  })));
});

router.post("/rfid", async (req, res) => {
  const { riderId, rfidNumber, eventId, assignmentType } = req.body;
  if (!riderId || !rfidNumber) return res.status(400).json({ error: "Pick a rider and enter a tag number." });
  const isActiveTransponder = assignmentType === "active_transponder";
  if (assignmentType != null && assignmentType !== "rfid" && !isActiveTransponder) {
    return res.status(400).json({ error: "Choose RFID sticker or active transponder." });
  }

  const numRiderId = parseInt(String(riderId), 10);
  if (isNaN(numRiderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  const numEventId = eventId != null ? parseInt(String(eventId), 10) : null;
  if (eventId != null && (numEventId === null || isNaN(numEventId))) {
    return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  }

  // Staff/organizers: the event must belong to their club.
  const staffCId = getStaffClubId(res);
  let eventClubId: number | null = null;
  if (numEventId) {
    const [evt] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, numEventId));
    if (!evt) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Refresh the page and try again." });
    if (staffCId !== null && evt.clubId !== staffCId) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
    eventClubId = evt.clubId;
  }
  // The tag also lands on the rider's profile, so (with or without an event) the
  // rider must be one of the club's riders: added by it or entered in its events.
  if (staffCId !== null && !(await riderTiedToClub(numRiderId, staffCId))) {
    return res.status(403).json({ error: RIDER_NOT_IN_CLUB_ERROR });
  }
  // Backfilling unidentified reads only touches this club's motos and practices:
  // the event's club, else the caller's. A super admin without an event uses the
  // rider's own club, or skips the backfill.
  let backfillClubId: number | null = eventClubId ?? staffCId;

  if (isActiveTransponder) {
    const activeTransponderNumber = normalizeActiveTransponderIdentifier(rfidNumber);
    if (!activeTransponderNumber) {
      return res.status(400).json({
        error: "Enter the ID printed on the transponder (up to 9 numbers or letters A–F).",
      });
    }
    { const registryProblem = await trackrFieldProblem(activeTransponderNumber); if (registryProblem) return res.status(422).json({ error: registryProblem }); }

    if (numEventId) {
      const existing = await db.select({
        riderId: registrationsTable.riderId,
      }).from(registrationsTable)
        .where(and(
          eq(registrationsTable.eventId, numEventId),
          sql`lower(trim(${registrationsTable.myLapsTransponderNumber})) = ${activeTransponderNumber}`,
        ))
        .limit(1);
      if (existing.length > 0 && existing[0].riderId !== numRiderId) {
        return res.status(409).json({ error: `Transponder ${activeTransponderNumber} is already assigned to another rider for this event` });
      }
    }

    // The rider's own RM TrackRs (they may own several): this one is added to
    // them. One on another rider's profile stays theirs; for an event the
    // registration below still times this rider, without an event it's refused.
    const taken = await addRiderTransponder(numRiderId, { number: activeTransponderNumber, kind: "trackr", label: null }, "organizer");
    if (!taken.ok && !numEventId) return res.status(409).json({ error: taken.error });
    const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, numRiderId));

    if (numEventId) {
      await db.update(registrationsTable)
        .set({ myLapsTransponderNumber: activeTransponderNumber })
        .where(and(
          eq(registrationsTable.eventId, numEventId),
          eq(registrationsTable.riderId, numRiderId),
        ));

      // The check-in row keeps one "last tag" number for older screens. A rider
      // with an RFID sticker for this event keeps the sticker there: the
      // transponder already lives on the registration.
      const [sticker] = await db.select({ id: rfidAssignmentsTable.id }).from(rfidAssignmentsTable)
        .where(and(
          eq(rfidAssignmentsTable.eventId, numEventId),
          eq(rfidAssignmentsTable.riderId, numRiderId),
          isNull(rfidAssignmentsTable.expiresAt),
        ))
        .limit(1);
      await db.update(checkinsTable)
        .set(sticker ? { rfidLinked: true } : { rfidNumber: activeTransponderNumber, rfidLinked: true })
        .where(and(
          eq(checkinsTable.eventId, numEventId),
          eq(checkinsTable.riderId, numRiderId),
        ));

      await fulfillRmTrackr(numEventId, numRiderId, activeTransponderNumber);
    }

    return res.status(201).json({
      // Active assignments intentionally have no rfid_assignments row. Keep
      // the legacy response shape with a stable numeric identifier.
      id: numRiderId,
      riderId: numRiderId,
      riderName: rider ? `${rider.firstName} ${rider.lastName}` : "",
      rfidNumber: activeTransponderNumber,
      eventId: numEventId,
      assignedAt: new Date().toISOString(),
    });
  }

  // Guard: prevent the same tag number being assigned to multiple riders in the same event.
  // If that happened the timing lookup (rfidNumber + eventId) would match the wrong rider.
  if (numEventId) {
    const existing = await db
      .select({ id: rfidAssignmentsTable.id, riderId: rfidAssignmentsTable.riderId })
      .from(rfidAssignmentsTable)
      .where(and(eq(rfidAssignmentsTable.rfidNumber, rfidNumber), eq(rfidAssignmentsTable.eventId, numEventId)));
    if (existing.length > 0 && existing[0].riderId !== numRiderId) {
      return res.status(409).json({ error: `Tag ${rfidNumber} is already assigned to another rider for this event` });
    }
  }

  // Upsert: if this rider already has a sticker for this event, replace it. A
  // rental transponder link (the row with an expiry) is left alone.
  let assignment;
  if (numEventId) {
    const existing = await db
      .select({ id: rfidAssignmentsTable.id })
      .from(rfidAssignmentsTable)
      .where(and(eq(rfidAssignmentsTable.riderId, numRiderId), eq(rfidAssignmentsTable.eventId, numEventId), isNull(rfidAssignmentsTable.expiresAt)))
      .limit(1);
    if (existing.length > 0) {
      [assignment] = await db.update(rfidAssignmentsTable)
        .set({ rfidNumber })
        .where(eq(rfidAssignmentsTable.id, existing[0].id))
        .returning();
    } else {
      [assignment] = await db.insert(rfidAssignmentsTable).values({ riderId: numRiderId, rfidNumber, eventId: numEventId }).returning();
    }
  } else {
    [assignment] = await db.insert(rfidAssignmentsTable).values({ riderId: numRiderId, rfidNumber, eventId: null }).returning();
  }

  // Legacy callers omit assignmentType and retain the passive RFID behavior:
  // the sticker joins the rider's transponders unless another rider owns it.
  await addRiderTransponderIfFree(numRiderId, String(rfidNumber), "rfid");

  // Keep the event's check-in row in step. A sticker never touches the
  // registration's transponder number or an RM TrackR purchase: an event can use
  // both kinds of reader, so a rider may have a sticker and a transponder.
  if (numEventId) {
    await db.update(checkinsTable)
      .set({ rfidNumber, rfidLinked: true })
      .where(and(
        eq(checkinsTable.eventId, numEventId),
        eq(checkinsTable.riderId, numRiderId),
      ));
  }

  const riders = await db.select().from(ridersTable).where(eq(ridersTable.id, numRiderId));
  const rider = riders[0];

  if (backfillClubId === null && rider?.clubId != null) backfillClubId = rider.clubId;

  // Backfill this club's practice crossings that recorded this RFID but had no
  // rider identity at the time. Other clubs' sessions are never touched: the same
  // tag number may belong to someone else there.
  if (rider && backfillClubId !== null) {
    const riderName = `${rider.firstName} ${rider.lastName}`.trim();
    const clubSessions = db.select({ id: practiceSessionsTable.id }).from(practiceSessionsTable)
      .where(eq(practiceSessionsTable.clubId, backfillClubId));
    await db.update(practiceCrossingsTable)
      .set({ riderId: numRiderId, riderName, bibNumber: rider.bibNumber ?? null })
      .where(and(
        eq(practiceCrossingsTable.rfidNumber, rfidNumber),
        isNull(practiceCrossingsTable.riderId),
        inArray(practiceCrossingsTable.sessionId, clubSessions),
      ));
  }

  // Backfill race lap_crossings and race_results for this RFID: only the
  // assignment's event, or (no event) this club's events. Matching on the tag
  // alone used to stamp and re-rank other clubs' motos.
  if (rider && backfillClubId !== null) {
    const scope = numEventId
      ? eq(lapCrossingsTable.eventId, numEventId)
      : inArray(lapCrossingsTable.eventId,
        db.select({ id: eventsTable.id }).from(eventsTable).where(eq(eventsTable.clubId, backfillClubId)));
    const unidentifiedWhere = and(eq(lapCrossingsTable.rfidNumber, rfidNumber), isNull(lapCrossingsTable.riderId), scope);
    // Find unidentified race crossings for this tag
    const unidentified = await db.select()
      .from(lapCrossingsTable)
      .where(unidentifiedWhere);

    if (unidentified.length > 0) {
      // Stamp riderId onto the unidentified crossings for this tag in scope
      await db.update(lapCrossingsTable)
        .set({ riderId: numRiderId })
        .where(unidentifiedWhere);

      // For each affected moto, upsert race_results and recalculate positions
      const affectedMotoIds = [...new Set(unidentified.map(c => c.motoId))];
      for (const motoId of affectedMotoIds) {
        const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
        if (!moto) continue;

        // All crossings for this rider in this moto (after backfill)
        const riderCrossings = await db.select()
          .from(lapCrossingsTable)
          .where(and(eq(lapCrossingsTable.motoId, motoId), eq(lapCrossingsTable.riderId, numRiderId)))
          .orderBy(asc(lapCrossingsTable.crossingTime));

        // Get bib from check-in
        const checkins = await db.select().from(checkinsTable)
          .where(and(eq(checkinsTable.eventId, moto.eventId), eq(checkinsTable.riderId, numRiderId)));
        const checkin = checkins.find(c => c.raceClass === moto.raceClass) ?? checkins[0];

        const allLapTimes = riderCrossings.map(c => c.lapTimeMs).filter((t): t is number => t !== null);
        // Only cap by lapCount for fixed-lap races; time-limit races let laps run freely
        const rfidLapCap = moto.lapCount != null && moto.lapCount > 0 && !moto.timeLimitMs ? Number(moto.lapCount) : null;
        const lapTimes = rfidLapCap != null ? allLapTimes.slice(0, rfidLapCap) : allLapTimes;
        const totalMs = lapTimes.reduce((s, t) => s + t, 0);

        const [existing] = await db.select().from(raceResultsTable)
          .where(and(eq(raceResultsTable.motoId, motoId), eq(raceResultsTable.riderId, numRiderId)));

        if (existing) {
          await db.update(raceResultsTable)
            .set({ lapTimes, totalTime: lapTimes.length ? formatLapTime(totalMs) : null, bibNumber: checkin?.bibNumber ?? null })
            .where(eq(raceResultsTable.id, existing.id));
        } else {
          await db.insert(raceResultsTable).values({
            eventId: moto.eventId,
            motoId,
            riderId: numRiderId,
            raceClass: moto.raceClass,
            position: 999,
            lapTimes,
            totalTime: lapTimes.length ? formatLapTime(totalMs) : null,
            bibNumber: checkin?.bibNumber ?? null,
            dnf: false,
            dns: false,
          });
        }

        // Recalculate positions for all riders in this moto
        const allResults = await db.select().from(raceResultsTable).where(eq(raceResultsTable.motoId, motoId));
        const sorted = allResults
          .map(r => {
            const laps = Array.isArray(r.lapTimes) ? (r.lapTimes as number[]) : [];
            return { id: r.id, laps: laps.length, totalMs: laps.reduce((s, t) => s + t, 0) };
          })
          .sort((a, b) => b.laps - a.laps || a.totalMs - b.totalMs);
        for (let i = 0; i < sorted.length; i++) {
          await db.update(raceResultsTable).set({ position: i + 1 }).where(eq(raceResultsTable.id, sorted[i].id));
        }
      }
    }
  }

  return res.status(201).json({
    id: assignment.id,
    riderId: assignment.riderId,
    riderName: rider ? `${rider.firstName} ${rider.lastName}` : "",
    rfidNumber: assignment.rfidNumber,
    eventId: assignment.eventId,
    assignedAt: assignment.assignedAt.toISOString(),
  });
});

export default router;
