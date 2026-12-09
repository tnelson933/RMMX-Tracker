// The live leaderboard snapshot for a moto, built from its race_results (what
// SSE viewers, the announcer and RMonitor all read). Moved from routes/timing.ts (Phase F).
import { teamNamesByRider } from "../../lib/teams";
import { db } from "@workspace/db";
import {
  lapCrossingsTable,
  motosTable,
  raceResultsTable,
  ridersTable,
  eventsTable,
} from "@workspace/db";
import { eq, and, asc, isNotNull, gt, gte, sql, inArray } from "drizzle-orm";
import { computeMotoSectors } from "../../lib/sectors";
import {
  analyticsLapNumbers,
  firstBestLapNumber,
  formatLapTime,
  leaderboardEntries,
  leaderboardSnapshot,
  raceAnalytics,
  withLeaderboardGaps,
  withSectorDetail,
  type LeaderboardEntry,
} from "@workspace/race-day-engine/leaderboard";
import { deriveClockSkewRepair } from "../../lib/crossingTimestamp";

/**
 * Race callouts (race-day engine raceAnalytics) from the crossings on the
 * laps it needs and each rider's best lap.
 */
export async function loadRaceAnalytics(motoId: number, raceStyle: string | null | undefined, entries: LeaderboardEntry[]) {
  const lapNumbers = analyticsLapNumbers(entries);
  const [crossings, bestLaps] = await Promise.all([
    lapNumbers.length > 0
      ? db.select({ riderId: lapCrossingsTable.riderId, lapNumber: lapCrossingsTable.lapNumber })
        .from(lapCrossingsTable)
        .where(and(eq(lapCrossingsTable.motoId, motoId), inArray(lapCrossingsTable.lapNumber, lapNumbers)))
        .orderBy(asc(lapCrossingsTable.crossingTime), asc(lapCrossingsTable.id))
      : Promise.resolve([]),
    db.select({ riderId: lapCrossingsTable.riderId, bestLapMs: sql<number | null>`min(${lapCrossingsTable.lapTimeMs})` })
      .from(lapCrossingsTable)
      .where(and(
        eq(lapCrossingsTable.motoId, motoId),
        isNotNull(lapCrossingsTable.riderId),
        gte(lapCrossingsTable.lapNumber, firstBestLapNumber(raceStyle)),
        gt(lapCrossingsTable.lapTimeMs, 0),
      ))
      .groupBy(lapCrossingsTable.riderId),
  ]);
  return raceAnalytics(entries, crossings, bestLaps);
}

// ── Leaderboard snapshot from current race_results ─────────────────────────────
export async function buildLeaderboard(motoId: number) {
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) return null;
  const [event] = await db
    .select({ raceStyle: eventsTable.raceStyle })
    .from(eventsTable)
    .where(eq(eventsTable.id, moto.eventId));

  // Repair the distinctive failure mode produced by a reader clock running in
  // the future. lapNumber plus insertion id is the logical order; absolute
  // crossing_time cannot be trusted in this case. Delayed (past) uploads are
  // deliberately left untouched. Enduro tests pair start/finish reads by
  // insertion order instead, so this lap-based repair doesn't apply to them.
  if (moto.startedAt && moto.type !== "enduro_test") {
    const crossings = await db
      .select()
      .from(lapCrossingsTable)
      .where(eq(lapCrossingsTable.motoId, motoId))
      .orderBy(asc(lapCrossingsTable.lapNumber), asc(lapCrossingsTable.id));
    const byRider = new Map<number, typeof crossings>();
    for (const crossing of crossings) {
      if (crossing.riderId == null) continue;
      const group = byRider.get(crossing.riderId) ?? [];
      group.push(crossing);
      byRider.set(crossing.riderId, group);
    }
    for (const [riderId, riderCrossings] of byRider) {
      const repaired = deriveClockSkewRepair(moto.startedAt, riderCrossings);
      if (!repaired?.length) continue;
      await db.transaction(async tx => {
        for (const crossing of repaired) {
          await tx.update(lapCrossingsTable)
            .set({ crossingTime: crossing.crossingTime, lapTimeMs: crossing.lapTimeMs })
            .where(eq(lapCrossingsTable.id, crossing.id));
        }
        const lapTimes = repaired.map(c => c.lapTimeMs);
        const totalMs = lapTimes.reduce((sum, value) => sum + value, 0);
        await tx.update(raceResultsTable)
          .set({ lapTimes, totalTime: formatLapTime(totalMs) })
          .where(and(
            eq(raceResultsTable.motoId, motoId),
            eq(raceResultsTable.riderId, riderId),
          ));
      });
    }
  }

  const results = await db
    .select({
      id: raceResultsTable.id,
      riderId: raceResultsTable.riderId,
      raceClass: raceResultsTable.raceClass,
      position: raceResultsTable.position,
      lapTimes: raceResultsTable.lapTimes,
      totalTime: raceResultsTable.totalTime,
      dnf: raceResultsTable.dnf,
      dns: raceResultsTable.dns,
      bibNumber: raceResultsTable.bibNumber,
      firstName: ridersTable.firstName,
      lastName: ridersTable.lastName,
    })
    .from(raceResultsTable)
    .leftJoin(ridersTable, eq(raceResultsTable.riderId, ridersTable.id))
    .where(eq(raceResultsTable.motoId, motoId))
    // A tied place keeps row order (as the desktop does), so the board doesn't reshuffle between reads.
    .orderBy(asc(raceResultsTable.position), asc(raceResultsTable.id));

  // Group race: results are filed under each team's captain; show the team.
  const teamNames = await teamNamesByRider(moto.eventId);
  const entries = withLeaderboardGaps(leaderboardEntries(
    results.map(r => ({ ...r, lapTimes: Array.isArray(r.lapTimes) ? (r.lapTimes as unknown[]) : [] })),
    { raceStyle: event?.raceStyle, motoType: moto.type, teamNames },
  ));
  const analytics = await loadRaceAnalytics(motoId, event?.raceStyle, entries);
  // Sector times when the event's course map has split readers (null otherwise).
  const sectors = await computeMotoSectors(motoId);
  return leaderboardSnapshot({
    ...moto,
    lineupSize: Array.isArray(moto.lineup) ? moto.lineup.length : 0,
  }, { leaderboard: withSectorDetail(entries, sectors), sectors, analytics });
}

export type LeaderboardSnapshot = NonNullable<Awaited<ReturnType<typeof buildLeaderboard>>>;
