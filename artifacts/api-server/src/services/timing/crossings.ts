// Processing a crossing: finding the rider and moto, scoring the lap inside the
// per-moto lock, re-ranking, completing a finished race and publishing the
// snapshot. Moved from routes/timing.ts (Phase F); behaviour unchanged.
import { teamTagRider } from "../../lib/teams";
import { afterMotoCompleted } from "../motos/lifecycle";
import { withMotoLock } from "./motoLock";
import { riderIdForTransponder } from "../../lib/riderTransponders";
import { db } from "@workspace/db";
import {
  lapCrossingsTable,
  motosTable,
  raceResultsTable,
  rfidAssignmentsTable,
  checkinsTable,
  registrationsTable,
} from "@workspace/db";
import { ENDURO_ALL_CLASSES, rerankEnduroTest, resolveEnduroRiderClass } from "../../lib/scoring/enduro";
import { pairEnduroRuns } from "../../lib/enduroOverall";
import { logger } from "../../lib/logger";
import { eq, and, asc, isNull, sql, inArray, ne } from "drizzle-orm";
import { tagEquals } from "../../lib/tagMatch";
import {
  BURST_DUPLICATE_MS,
  checkinForResult,
  isBurstDuplicate,
  lapSequence,
  normalizeTag,
  pickMotoForRider,
  rankResults,
  riderLookupSteps,
  riderResultChange,
  sameTag,
  scoreRiderInRace,
  timedRaceShouldClose,
  type RoutingMoto,
} from "@workspace/race-day-engine/crossings";
import { formatLapTime } from "@workspace/race-day-engine/leaderboard";
import {
  canonicalizeCrossingTimestamp,
  effectiveCrossingTime,
  isImplausiblyFutureCrossing,
} from "../../lib/crossingTimestamp";
import { type ScoringMoto } from "@workspace/race-day-engine/lap-scoring";
import { broadcastCrossingAccepted, rmonitorBroadcast } from "./liveFeeds";
import { buildLeaderboard } from "./leaderboard";
import { buildRMonitorLines } from "./rmonitor";
import { publishTimingSnapshot } from "./announcer";

/** The database or the open transaction a crossing is saved in (all or nothing). */
type Queryable = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

async function updateRaceResultPositions(ids: number[], q: Queryable = db) {
  if (ids.length === 0) return;
  const positionCases = sql.join(
    ids.map((id, index) => sql`when ${raceResultsTable.id} = ${id} then ${index + 1}`),
    sql` `,
  );
  await q
    .update(raceResultsTable)
    .set({
      position: sql<number>`case ${positionCases} else ${raceResultsTable.position} end`,
    })
    .where(inArray(raceResultsTable.id, ids));
}

/** A crossing's time, or when it arrived if the reader's clock was implausibly ahead. */
const scoringMoto = (moto: typeof motosTable.$inferSelect): ScoringMoto => ({
  startedAt: new Date(moto.startedAt!),
  lapCount: moto.lapCount ?? null,
  timeLimitMs: moto.timeLimitMs ?? null,
  plusLaps: moto.plusLaps ?? null,
  timeExpiredAt: moto.timeExpiredAt ? new Date(moto.timeExpiredAt) : null,
});

/** Every rider's crossing times in a moto (unassigned tags left out). */
async function riderCrossingTimes(motoId: number, q: Queryable = db) {
  const rows = await q.select().from(lapCrossingsTable).where(eq(lapCrossingsTable.motoId, motoId));
  const byRider = new Map<number, Date[]>();
  for (const row of rows) {
    if (row.riderId == null) continue;
    const list = byRider.get(row.riderId) ?? [];
    list.push(effectiveCrossingTime(row));
    byRider.set(row.riderId, list);
  }
  return { rows, byRider };
}

/**
 * Rebuilds one rider's (or one unassigned tag's) laps in a moto from all of
 * their crossings: lap numbers and lap times on each crossing, the rider's
 * race result (up to their checkered flag), and everyone's positions.
 * Must run inside the moto's lock. Returns the lap of `crossingId`, if given.
 */
export async function rescoreRiderInMoto(
  moto: typeof motosTable.$inferSelect,
  riderId: number | null,
  rfidNumber: string,
  crossingId?: number,
  q: Queryable = db,
): Promise<{ lapNumber: number | null; lapTimeMs: number | null }> {
  const scoring = scoringMoto(moto);
  const { rows, byRider } = await riderCrossingTimes(moto.id, q);
  const mine = rows.filter(r => (riderId ? r.riderId === riderId : r.riderId == null && sameTag(r.rfidNumber, rfidNumber)));
  const stored = new Map(mine.map(r => [r.id, r]));

  // Lap numbers and times along the rider's own sequence (race-day engine).
  let result: { lapNumber: number | null; lapTimeMs: number | null } = { lapNumber: null, lapTimeMs: null };
  for (const lap of lapSequence(scoring.startedAt, mine.map(r => ({ id: r.id, time: effectiveCrossingTime(r) })))) {
    const row = stored.get(lap.id)!;
    if (row.lapNumber !== lap.lapNumber || row.lapTimeMs !== lap.lapTimeMs) {
      await q.update(lapCrossingsTable).set({ lapNumber: lap.lapNumber, lapTimeMs: lap.lapTimeMs }).where(eq(lapCrossingsTable.id, lap.id));
    }
    if (lap.id === crossingId) result = { lapNumber: lap.lapNumber, lapTimeMs: lap.lapTimeMs };
  }
  if (!riderId) return result;

  const score = scoreRiderInRace(scoring, byRider, riderId);
  const [existing] = await q
    .select()
    .from(raceResultsTable)
    .where(and(eq(raceResultsTable.motoId, moto.id), eq(raceResultsTable.riderId, riderId)));
  const change = riderResultChange(!!existing, mine.length, score);
  if (change === "delete") {
    // No reads left: the result goes before places are worked out (no empty place).
    await q.delete(raceResultsTable).where(eq(raceResultsTable.id, existing!.id));
  } else if (change === "update") {
    await q.update(raceResultsTable)
      .set({ lapTimes: score.lapTimes, totalTime: score.lapTimes.length ? formatLapTime(score.totalMs) : null })
      .where(eq(raceResultsTable.id, existing!.id));
  } else if (change === "insert") {
    const checkins = await q
      .select()
      .from(checkinsTable)
      .where(and(eq(checkinsTable.eventId, moto.eventId), eq(checkinsTable.riderId, riderId)))
      .orderBy(asc(checkinsTable.id));
    const checkin = checkinForResult(checkins, moto.raceClass);
    await q.insert(raceResultsTable).values({
      eventId: moto.eventId,
      motoId: moto.id,
      riderId,
      raceClass: moto.raceClass,
      position: 999,
      lapTimes: score.lapTimes,
      totalTime: formatLapTime(score.totalMs),
      bibNumber: checkin?.bibNumber ?? null,
      dnf: false,
      dns: false,
    });
  }

  // In row order: rankResults keeps input order on a dead heat, so the rider whose
  // row was made first (crossed first) stays ahead, as on the desktop.
  const allResults = await q.select().from(raceResultsTable).where(eq(raceResultsTable.motoId, moto.id)).orderBy(asc(raceResultsTable.id));
  await updateRaceResultPositions(rankResults(allResults), q);
  return result;
}

/** Marks a moto completed (once) and runs the usual completion follow-ups. */
export async function completeMotoNow(motoId: number): Promise<boolean> {
  const [done] = await db.update(motosTable)
    .set({ status: "completed", completedAt: new Date() })
    .where(and(eq(motosTable.id, motoId), eq(motosTable.status, "in_progress")))
    .returning();
  if (!done) return false;
  const snapshot = await buildLeaderboard(motoId);
  if (snapshot) publishTimingSnapshot(snapshot);
  afterMotoCompleted(done).catch(() => {});
  return true;
}

/**
 * A timed race closes once every rider still racing has taken the checkered
 * flag, or a grace period after the leader's finish (lapped riders who pulled
 * off never cross again).
 */
export async function completeTimedMotoIfFinished(motoId: number, nowMs = Date.now()): Promise<boolean> {
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto || moto.status !== "in_progress" || !moto.startedAt || !moto.timeLimitMs || !moto.timeExpiredAt) return false;
  if (moto.type === "practice" || moto.type === "enduro_test") return false;
  const { byRider } = await riderCrossingTimes(motoId);
  const results = await db.select().from(raceResultsTable).where(eq(raceResultsTable.motoId, motoId));
  const out = new Set(results.filter(r => r.dnf || r.dns).map(r => r.riderId));
  if (!timedRaceShouldClose(scoringMoto(moto), byRider, out, nowMs)) return false;
  return completeMotoNow(motoId);
}


/**
 * The rider a transponder number belongs to for this event, in the race-day
 * engine's lookup order (riderLookupSteps): team, this event's assignment,
 * (practice) any event's assignment, this event's registration, the rider's
 * profile, then a checked-in rider's bib (readers that send bib numbers).
 */
export async function resolveCrossingRider(rfidNumber: string, eventId: number, motoType: string): Promise<number | null> {
  const tag = normalizeTag(rfidNumber);
  if (!tag) return null;
  for (const step of riderLookupSteps(motoType)) {
    let riderId: number | null = null;
    if (step === "team") {
      // Group race: any team member's tag is a lap for the team (its captain's rider id).
      riderId = await teamTagRider(tag, eventId);
    } else if (step === "eventAssignment" || step === "anyEventAssignment") {
      const [row] = await db.select({ riderId: rfidAssignmentsTable.riderId })
        .from(rfidAssignmentsTable)
        .where(step === "eventAssignment"
          ? and(tagEquals(rfidAssignmentsTable.rfidNumber, tag), eq(rfidAssignmentsTable.eventId, eventId))
          : tagEquals(rfidAssignmentsTable.rfidNumber, tag))
        .orderBy(asc(rfidAssignmentsTable.id))
        .limit(1);
      riderId = row?.riderId ?? null;
    } else if (step === "registration") {
      // Transponder entered on this event's registration, before any profile value.
      const [row] = await db.select({ riderId: registrationsTable.riderId })
        .from(registrationsTable)
        .where(and(eq(registrationsTable.eventId, eventId), tagEquals(registrationsTable.myLapsTransponderNumber, tag)))
        .orderBy(asc(registrationsTable.id), asc(registrationsTable.riderId))
        .limit(1);
      riderId = row?.riderId ?? null;
    } else if (step === "profile") {
      // Any transponder the rider owns (several RM TrackRs, one per bike), then the old single fields.
      riderId = await riderIdForTransponder(tag);
    } else if (step === "checkedInBib") {
      const [row] = await db.select({ riderId: checkinsTable.riderId })
        .from(checkinsTable)
        .where(and(eq(checkinsTable.eventId, eventId), eq(checkinsTable.bibNumber, tag), eq(checkinsTable.checkedIn, true)))
        .orderBy(asc(checkinsTable.id))
        .limit(1);
      riderId = row?.riderId ?? null;
    }
    if (riderId) return riderId;
  }
  return null;
}

/**
 * An enduro crossing that can't be recorded (rider finished every run, test
 * finished, wrong gate, run too long, unknown tag). Ingest answers these with
 * 200 ok:false so readers don't retry them.
 */
export class EnduroCrossingRejected extends Error {}

/**
 * Text a reader or timing screen may see for a failed crossing (audit S-15).
 * Messages this file throws on purpose (plain Error, EnduroCrossingRejected,
 * RiderMotoFinishedError) are written for organizers; anything else (database,
 * driver or library errors) is replaced by a generic line and logged.
 */
export function publicIngestError(err: unknown): string {
  const deliberate = err instanceof Error && !("code" in err)
    && (err.constructor === Error || err instanceof EnduroCrossingRejected || err.constructor?.name === "RiderMotoFinishedError");
  if (deliberate) return (err as Error).message;
  logger.error({ err }, "timing ingest failed");
  return "Couldn't save that read. Try again in a moment.";
}

/**
 * Rebuild one rider's runs on an enduro test from their remaining crossings
 * (start/finish pairs in insertion order): run number and elapsed time on each
 * crossing, and their race result — lapTimes = completed runs, totalTime = sum,
 * raceClass = the rider's class at the event (tests are created for "All
 * Classes"). Removes the result when no crossing is left. Must run inside the
 * moto's lock; re-rank the test afterwards.
 */
export async function rescoreEnduroRider(moto: typeof motosTable.$inferSelect, riderId: number, q: Queryable = db): Promise<void> {
  const crossings = await q
    .select()
    .from(lapCrossingsTable)
    .where(and(eq(lapCrossingsTable.motoId, moto.id), eq(lapCrossingsTable.riderId, riderId)))
    .orderBy(asc(lapCrossingsTable.id));
  const { runs, numbered } = pairEnduroRuns(crossings);
  for (const n of numbered) {
    if (n.crossing.lapNumber !== n.runNumber || n.crossing.lapTimeMs !== n.elapsedMs) {
      await q.update(lapCrossingsTable)
        .set({ lapNumber: n.runNumber, lapTimeMs: n.elapsedMs })
        .where(eq(lapCrossingsTable.id, n.crossing.id));
    }
  }
  const [existing] = await q
    .select()
    .from(raceResultsTable)
    .where(and(eq(raceResultsTable.motoId, moto.id), eq(raceResultsTable.riderId, riderId)));
  if (crossings.length === 0) {
    if (existing) await q.delete(raceResultsTable).where(eq(raceResultsTable.id, existing.id));
    return;
  }
  const passTimes = runs.map((r) => r.elapsedMs);
  const totalTime = passTimes.length ? formatLapTime(passTimes.reduce((sum, t) => sum + t, 0)) : null;
  const raceClass = await resolveEnduroRiderClass(moto.eventId, riderId, existing?.raceClass || moto.raceClass || ENDURO_ALL_CLASSES);
  if (existing) {
    await q.update(raceResultsTable)
      .set({ lapTimes: passTimes, totalTime, raceClass })
      .where(eq(raceResultsTable.id, existing.id));
  } else {
    const checkins = await q
      .select()
      .from(checkinsTable)
      .where(and(eq(checkinsTable.eventId, moto.eventId), eq(checkinsTable.riderId, riderId)))
      .orderBy(asc(checkinsTable.id));
    const checkin = checkinForResult(checkins, raceClass);
    await q.insert(raceResultsTable).values({
      eventId: moto.eventId,
      motoId: moto.id,
      riderId,
      raceClass,
      position: 999,
      lapTimes: passTimes,
      totalTime,
      bibNumber: checkin?.bibNumber ?? null,
      dnf: false,
      dns: false,
    });
  }
}

// ── Core crossing processor (runs inside per-moto lock) ───────────────────────
export async function _processCrossing(opts: {
  rfidNumber: string;
  motoId: number;
  crossingTime: Date;
  readerId?: string;
  antennaId?: number;
  bypassDebounce?: boolean;
  overrideRiderId?: number | null;
  readerReceivedAt?: string;
  /** Enduro gate role of a dedicated reader; checked inside the moto lock. */
  enduroRole?: "start" | "finish";
}) {
  const ingestStartedAt = new Date().toISOString();
  const { rfidNumber, motoId, readerId, antennaId, bypassDebounce, overrideRiderId, readerReceivedAt, enduroRole } = opts;
  // Last line of defence for internal callers that bypass an HTTP ingest route.
  const crossingTime = canonicalizeCrossingTimestamp(opts.crossingTime, new Date(), {
    source: "processCrossing",
    motoId,
    readerId,
  });

  // 1. Load moto
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) throw new Error("Moto not found");
  // Enduro tests have no Start button — riders start individually. The first
  // crossing aimed at a scheduled test activates it (and anchors startedAt) here,
  // inside the per-moto lock, so manual bib entry and RFID start both work and
  // concurrent first crossings can't double-activate or reset the anchor.
  if (moto.status === "scheduled" && moto.type === "enduro_test") {
    const startedAt = moto.startedAt ?? crossingTime;
    await db
      .update(motosTable)
      .set({ status: "in_progress", startedAt })
      .where(eq(motosTable.id, motoId));
    moto.status = "in_progress";
    moto.startedAt = startedAt;
  }
  if (moto.status !== "in_progress") {
    if (moto.type === "enduro_test") throw new EnduroCrossingRejected(`${moto.name} is finished — reopen it to record more runs`);
    throw new Error("This moto isn't running. Start it on the Motos page first.");
  }
  if (!moto.startedAt) throw new Error("This moto hasn't been started. Start it on the Motos page first.");

  // 1b. Burst-debounce threshold — fixed short window to reject duplicate hardware reads.
  //     minLapMs is a scoring/flagging field only; it must NOT gate crossing acceptance.
  const debounceMs = BURST_DUPLICATE_MS;

  // 2. Resolve rider — use override if provided (manual crossing), else look up the tag
  const riderId: number | null = overrideRiderId !== undefined
    ? overrideRiderId
    : await resolveCrossingRider(rfidNumber, moto.eventId, moto.type);

  // ── ENDURO: per-rider start/stop toggle ─────────────────────────────────────
  // Enduro tests are run individually against the clock, not as a mass-start race.
  // Each rider gets exactly TWO crossings: the 1st is their personal START, the
  // 2nd is their FINISH (elapsed = finish − start). State is tracked by riderId
  // (NOT rfidNumber) so a rider can be started by an RFID/transponder read and
  // finished by a manual bib entry at the finish line (or vice-versa) if a tag
  // fails to read. The same input field therefore toggles start → stop.
  if (moto.type === "enduro_test") {
    if (!riderId) {
      throw new EnduroCrossingRejected("This tag isn't assigned to a rider. Assign it on Check-In, or enter the rider's bib number by hand.");
    }
    // Order by id (insertion order), NOT crossingTime: the start→finish toggle is
    // a logical sequence. Reader/server clock skew on mixed RFID-start /
    // manual-finish reads can make a finish timestamp sort before its own start,
    // which would mis-pair runs. Insertion order is the true toggle sequence;
    // timestamps are used only to measure each run's duration (clamped ≥ 0).
    const riderCrossings = await db
      .select()
      .from(lapCrossingsTable)
      .where(and(eq(lapCrossingsTable.motoId, motoId), eq(lapCrossingsTable.riderId, riderId)))
      .orderBy(asc(lapCrossingsTable.id));

    // Debounce hardware double-reads at the start/finish line (manual bypasses this).
    // BURST_DUPLICATE_MS (10 s) is well below any real enduro run, so a genuine
    // finish is never swallowed but a lingering tag at the line cannot self-finish.
    if (!bypassDebounce && riderCrossings.length > 0) {
      const last = riderCrossings[riderCrossings.length - 1];
      const lastTime = isImplausiblyFutureCrossing(last.crossingTime, last.createdAt)
        ? last.createdAt
        : last.crossingTime;
      const gapMs = crossingTime.getTime() - lastTime.getTime();
      if (gapMs < debounceMs) {
        return { debounced: true, crossing: null, lapNumber: null, lapTimeMs: null };
      }
    }

    // A full lap = running every test once. lapCount is how many laps the event
    // has, so each rider runs THIS test lapCount times → lapCount completed pass
    // times. Each run = a START crossing then a FINISH crossing (2 per run).
    const lapsPerTest = Math.max(1, moto.lapCount ?? 1);
    const maxCrossings = lapsPerTest * 2;
    if (riderCrossings.length >= maxCrossings) {
      throw new EnduroCrossingRejected(`Rider already completed all ${lapsPerTest} run${lapsPerTest > 1 ? "s" : ""} of this test`);
    }

    // Even prior-count → this crossing STARTS the next run; odd → it FINISHES the
    // run currently in progress. passNumber is which run (1-based) this belongs to.
    const isFinish = riderCrossings.length % 2 === 1;
    // Dedicated gate readers are checked here, inside the lock, so two reads
    // arriving together can't both pass a parity check made outside it.
    if (enduroRole === "start" && isFinish) {
      throw new EnduroCrossingRejected("Rider already has an open start — waiting for finish crossing");
    }
    if (enduroRole === "finish" && !isFinish) {
      throw new EnduroCrossingRejected("No open start for this rider on this test");
    }
    const passNumber = Math.floor(riderCrossings.length / 2) + 1;
    const lapNumber = passNumber;
    // Clamp to 0 so reader/server clock skew between a mixed RFID-start /
    // manual-finish (or vice-versa) can never produce a negative elapsed time.
    const openStart = isFinish ? riderCrossings[riderCrossings.length - 1] : null;
    const elapsedMs = openStart
      ? Math.max(0, crossingTime.getTime() - new Date(openStart.crossingTime).getTime())
      : 0;

    // Store the read, rebuild the rider's runs and result (in their own class)
    // and re-rank the test within each class, all or nothing.
    const crossing = await db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(lapCrossingsTable)
        .values({ eventId: moto.eventId, motoId, riderId, rfidNumber: normalizeTag(rfidNumber), crossingTime, lapNumber, lapTimeMs: elapsedMs, readerId: readerId ?? null, antennaId: antennaId ?? null })
        .returning();
      await rescoreEnduroRider(moto, riderId, tx);
      await rerankEnduroTest(motoId, undefined, tx);
      return inserted;
    });
    broadcastCrossingAccepted({ motoId, crossingId: crossing.id, lapNumber, lapTimeMs: elapsedMs, crossingTime, readerId, readerReceivedAt, ingestStartedAt });

    const enduroSnapshot = await buildLeaderboard(motoId);
    if (enduroSnapshot) {
      publishTimingSnapshot(enduroSnapshot);
      const rmonLines = buildRMonitorLines(enduroSnapshot, {
        riderId,
        bibNumber: enduroSnapshot.leaderboard.find((e) => e.riderId === riderId)?.bibNumber ?? null,
        lapTimeMs: elapsedMs,
        lapNumber,
      });
      rmonitorBroadcast(moto.eventId, rmonLines);
    }

    return { crossing, lapNumber, lapTimeMs: elapsedMs, enduroAction: (isFinish ? "finished" : "started") as "started" | "finished", elapsedMs };
  }

  // 3-5 are saved all or nothing: a failure part-way leaves no half-recorded lap.
  const tag = normalizeTag(rfidNumber);
  const saved = await db.transaction(async (tx) => {
    // 3. A tag read before it was assigned to anyone belongs to this rider now.
    if (riderId) {
      await tx.update(lapCrossingsTable)
        .set({ riderId })
        .where(and(eq(lapCrossingsTable.motoId, motoId), isNull(lapCrossingsTable.riderId), tagEquals(lapCrossingsTable.rfidNumber, tag)));
    }

    // 4. Laps belong to the rider (every tag and manual entry), or to the tag
    //    while it's unassigned. Reject burst duplicates within the window on
    //    either side: a retried read can arrive after later ones.
    const mine = await tx
      .select()
      .from(lapCrossingsTable)
      .where(and(
        eq(lapCrossingsTable.motoId, motoId),
        riderId ? eq(lapCrossingsTable.riderId, riderId) : and(isNull(lapCrossingsTable.riderId), tagEquals(lapCrossingsTable.rfidNumber, tag)),
      ));
    if (!bypassDebounce && isBurstDuplicate(crossingTime, mine.map(effectiveCrossingTime))) return null;
    if (crossingTime.getTime() < new Date(moto.startedAt!).getTime()) {
      throw new Error("That time is before the moto started. Check the time and try again.");
    }

    // 5. Store the crossing, then rebuild this rider's laps in time order.
    const [inserted] = await tx
      .insert(lapCrossingsTable)
      .values({ eventId: moto.eventId, motoId, riderId, rfidNumber: tag, crossingTime, lapNumber: 0, lapTimeMs: 0, readerId: readerId ?? null, antennaId: antennaId ?? null })
      .returning();
    const rescored = await rescoreRiderInMoto(moto, riderId, tag, inserted.id, tx);
    return { ...inserted, lapNumber: rescored.lapNumber ?? 0, lapTimeMs: rescored.lapTimeMs ?? 0 };
  });
  if (!saved) return { debounced: true, crossing: null, lapNumber: null, lapTimeMs: null };
  const crossing = saved;
  const lapNumber = crossing.lapNumber;
  const lapTimeMs = crossing.lapTimeMs;
  broadcastCrossingAccepted({ motoId, crossingId: crossing.id, lapNumber, lapTimeMs, crossingTime, readerId, readerReceivedAt, ingestStartedAt });

  // 6. Build & broadcast leaderboard (JSON SSE for the live scoreboard widget)
  const snapshot = await buildLeaderboard(motoId);
  if (snapshot) {
    publishTimingSnapshot(snapshot);
    // Also push RMonitor lines to any bridge clients subscribed to this event
    const rmonLines = buildRMonitorLines(snapshot, {
      riderId,
      bibNumber: snapshot.leaderboard.find((e) => e.riderId === riderId)?.bibNumber ?? null,
      lapTimeMs,
      lapNumber,
    });
    rmonitorBroadcast(moto.eventId, rmonLines);
  }

  // 7. Timed races close once everyone still racing has taken the checkered flag.
  await completeTimedMotoIfFinished(motoId);

  return { crossing, lapNumber, lapTimeMs };
}

// Public entry point — acquires the per-moto lock before running the processor
// so concurrent crossings are serialised, preventing lap-number duplicates and
// position flips when multiple tags arrive at the same instant.
export async function processCrossing(opts: Parameters<typeof _processCrossing>[0]) {
  // Manual entries name their moto; reads from the track go to the rider's moto.
  const motoId = opts.overrideRiderId === undefined
    ? await motoForRider(opts.motoId, opts.rfidNumber).catch((err) => {
      if (err instanceof RiderMotoFinishedError) throw err;
      return opts.motoId;
    })
    : opts.motoId;
  return withMotoLock(motoId, () => _processCrossing({ ...opts, motoId }));
}

/**
 * Staggered starts run several motos at once over the same timing line. A
 * read routed to one of them belongs to whichever running moto in that event
 * has the rider in its lineup. Riders in no lineup (or unknown tags) stay
 * with the moto they were routed to.
 */
export class RiderMotoFinishedError extends Error {
  constructor() { super("This rider's moto has already finished"); }
}

export async function motoForRider(motoId: number, rfidNumber: string): Promise<number> {
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto || moto.type === "enduro_test" || moto.type === "practice") return motoId;
  if (!Array.isArray(moto.lineup) || moto.lineup.length === 0) return motoId;
  const riderId = await resolveCrossingRider(rfidNumber, moto.eventId, moto.type);
  if (!riderId) return motoId;
  const routing = (m: typeof moto): RoutingMoto => ({
    id: m.id,
    type: m.type,
    status: m.status,
    lineupRiderIds: Array.isArray(m.lineup) ? (m.lineup as Array<{ riderId?: number }>).map(e => e?.riderId).filter((id): id is number => typeof id === "number") : [],
    completedAt: m.completedAt ? new Date(m.completedAt) : null,
  });
  const others = await db.select().from(motosTable).where(and(eq(motosTable.eventId, moto.eventId), ne(motosTable.id, motoId)));
  const picked = pickMotoForRider(routing(moto), others.map(routing), riderId, Date.now());
  // A rider from a moto that just finished (a cool-down lap, a staggered
  // partner that closed first) must not score laps in someone else's race.
  if (picked === "finished") throw new RiderMotoFinishedError();
  return picked;
}
