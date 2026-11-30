/**
 * The website's storage side of race lineups: loads riders and gate-pick data
 * from Postgres for the race-day engine (lib/race-day-engine/src/lineups.ts).
 * The desktop's twin is local-server/src/lib/lineupData.ts.
 */
import { db } from "@workspace/db";
import {
  checkinsTable, eventsTable, lapCrossingsTable, motosTable, pointsTablesTable, practiceCrossingsTable,
  practiceSessionsTable, raceResultsTable, registrationsTable, ridersTable, seriesPointsTable, seriesTable,
} from "@workspace/db";
import { and, eq, gt, inArray, min, ne } from "drizzle-orm";
import {
  eventStandingSeeds, latestRoundRaceIds, priorFinishSeeds, seriesPointSeeds,
  type ExistingRace, type GatePick, type LineupRider, type SeedData,
} from "@workspace/race-day-engine/lineups";

/** Checked-in riders, or every registered rider (the organizer's choice), optionally one class. */
export async function loadLineupRiders(eventId: number, everyRegistered: boolean, raceClass?: string): Promise<LineupRider[]> {
  const checkins = await db.select({
    riderId: checkinsTable.riderId, raceClass: checkinsTable.raceClass, bibNumber: checkinsTable.bibNumber,
    rfidNumber: checkinsTable.rfidNumber, checkedIn: checkinsTable.checkedIn,
    firstName: ridersTable.firstName, lastName: ridersTable.lastName,
  }).from(checkinsTable)
    .leftJoin(ridersTable, eq(checkinsTable.riderId, ridersTable.id))
    .where(and(eq(checkinsTable.eventId, eventId), ...(raceClass != null ? [eq(checkinsTable.raceClass, raceClass)] : [])))
    .orderBy(checkinsTable.id);
  if (!everyRegistered) {
    return checkins.filter((c) => c.checkedIn && c.riderId != null)
      .map((c) => ({ ...c, riderId: c.riderId!, checkedIn: true }));
  }
  const regs = await db.select({
    riderId: registrationsTable.riderId, raceClass: registrationsTable.raceClass, bibNumber: registrationsTable.bibNumber,
    firstName: ridersTable.firstName, lastName: ridersTable.lastName,
  }).from(registrationsTable)
    .leftJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
    .where(and(eq(registrationsTable.eventId, eventId), ne(registrationsTable.status, "void"),
      ...(raceClass != null ? [eq(registrationsTable.raceClass, raceClass)] : [])))
    .orderBy(registrationsTable.createdAt, registrationsTable.id);
  const ci = new Map(checkins.map((c) => [`${c.riderId}:${c.raceClass}`, c]));
  const seen = new Set<string>();
  const out: LineupRider[] = [];
  for (const r of regs) {
    const key = `${r.riderId}:${r.raceClass}`;
    if (r.riderId == null || seen.has(key)) continue;
    seen.add(key);
    const c = ci.get(key);
    out.push({
      riderId: r.riderId, raceClass: r.raceClass, bibNumber: c?.bibNumber ?? r.bibNumber ?? null, rfidNumber: c?.rfidNumber ?? null,
      firstName: r.firstName, lastName: r.lastName, checkedIn: c?.checkedIn ?? false,
    });
  }
  return out;
}

export async function existingRaces(eventId: number): Promise<ExistingRace[]> {
  return db.select({
    id: motosTable.id, name: motosTable.name, type: motosTable.type, raceClass: motosTable.raceClass,
    status: motosTable.status, motoNumber: motosTable.motoNumber,
  }).from(motosTable).where(eq(motosTable.eventId, eventId));
}

export interface SeedSource {
  /** "Prior round finish" from another event instead of this one. */
  seedEventId?: number | null;
  /** "Series points" from this series instead of the event's own. */
  seriesId?: number | null;
}

export type SeedLoad = { data: SeedData } | { error: string };

/** Gate-pick data for `pick`. `raceClass` limits "prior round" to one class (one race's lineup). */
export async function loadSeedData(eventId: number, clubId: number, pick: GatePick, source: SeedSource, raceClass?: string): Promise<SeedLoad> {
  const [event] = await db.select({ raceStyle: eventsTable.raceStyle }).from(eventsTable).where(eq(eventsTable.id, eventId));
  const lapFloor = event?.raceStyle === "motocross" ? 2 : 1; // motocross: lap 1 is the start, not a lap

  if (pick === "first_registered") {
    const regs = await db.select({ riderId: registrationsTable.riderId }).from(registrationsTable)
      .where(eq(registrationsTable.eventId, eventId)).orderBy(registrationsTable.createdAt, registrationsTable.id);
    const order = new Map<number, number>();
    regs.forEach((r, i) => { if (r.riderId != null && !order.has(r.riderId)) order.set(r.riderId, i + 1); });
    return { data: { registrationOrder: order } };
  }

  if (pick === "practice") {
    const sessions = await db.select({ id: practiceSessionsTable.id }).from(practiceSessionsTable).where(eq(practiceSessionsTable.clubId, clubId));
    const best = new Map<number, number>();
    if (sessions.length > 0) {
      const rows = await db.select({ riderId: practiceCrossingsTable.riderId, bestLap: min(practiceCrossingsTable.lapTimeMs) })
        .from(practiceCrossingsTable)
        .where(and(inArray(practiceCrossingsTable.sessionId, sessions.map((s) => s.id)), gt(practiceCrossingsTable.lapNumber, lapFloor - 1), gt(practiceCrossingsTable.lapTimeMs, 0)))
        .groupBy(practiceCrossingsTable.riderId);
      for (const r of rows) if (r.riderId != null && r.bestLap != null && Number(r.bestLap) > 0) best.set(r.riderId, Number(r.bestLap));
    }
    return { data: { practiceBestLap: best } };
  }

  if (pick === "prior_round_finish") {
    if (source.seedEventId != null && source.seedEventId !== eventId) {
      const [other] = await db.select({ clubId: eventsTable.clubId, scoringTableId: eventsTable.scoringTableId }).from(eventsTable).where(eq(eventsTable.id, source.seedEventId));
      if (!other || other.clubId !== clubId) return { error: "That earlier event couldn't be found in your club. Pick another event for the gate pick." };
      const [table] = other.scoringTableId != null
        ? await db.select({ scoringMethod: pointsTablesTable.scoringMethod }).from(pointsTablesTable).where(eq(pointsTablesTable.id, other.scoringTableId))
        : [];
      const rows = await db.select({
        riderId: raceResultsTable.riderId, raceClass: raceResultsTable.raceClass, position: raceResultsTable.position,
        dnf: raceResultsTable.dnf, dns: raceResultsTable.dns, points: raceResultsTable.points, motoNumber: motosTable.motoNumber, type: motosTable.type,
      }).from(raceResultsTable).innerJoin(motosTable, eq(raceResultsTable.motoId, motosTable.id))
        .where(and(eq(raceResultsTable.eventId, source.seedEventId), ne(motosTable.type, "practice")));
      return { data: { priorFinish: eventStandingSeeds(rows, table?.scoringMethod) } };
    }
    const races = (await existingRaces(eventId)).filter((m) => raceClass == null || m.raceClass === raceClass);
    const ids = latestRoundRaceIds(races);
    if (ids.length === 0) return { data: { priorFinish: new Map() } };
    const results = await db.select({
      riderId: raceResultsTable.riderId, raceClass: raceResultsTable.raceClass, position: raceResultsTable.position,
      dnf: raceResultsTable.dnf, dns: raceResultsTable.dns,
    }).from(raceResultsTable).where(inArray(raceResultsTable.motoId, ids));
    const laps = await db.select({ riderId: lapCrossingsTable.riderId, bestLap: min(lapCrossingsTable.lapTimeMs) })
      .from(lapCrossingsTable)
      .where(and(inArray(lapCrossingsTable.motoId, ids), gt(lapCrossingsTable.lapNumber, lapFloor - 1), gt(lapCrossingsTable.lapTimeMs, 0)))
      .groupBy(lapCrossingsTable.riderId);
    const bestLap = new Map<number, number>();
    for (const l of laps) if (l.riderId != null && l.bestLap != null && Number(l.bestLap) > 0) bestLap.set(l.riderId, Number(l.bestLap));
    // One race's lineup: results count for its class whatever class the result row says.
    const rows = raceClass != null ? results.map((r) => ({ ...r, raceClass })) : results;
    return { data: { priorFinish: priorFinishSeeds(rows, bestLap) } };
  }

  if (pick === "series_points") {
    let seriesId = source.seriesId ?? null;
    if (seriesId != null) {
      const [s] = await db.select({ clubId: seriesTable.clubId }).from(seriesTable).where(eq(seriesTable.id, seriesId));
      if (!s || s.clubId !== clubId) return { error: "That series couldn't be found in your club. Pick another series for the gate pick." };
    } else {
      const all = await db.select({ id: seriesTable.id, eventIds: seriesTable.eventIds }).from(seriesTable).where(eq(seriesTable.clubId, clubId));
      seriesId = all.find((s) => (s.eventIds ?? []).includes(eventId))?.id ?? null;
    }
    if (seriesId == null) return { data: { seriesPoints: new Map() } };
    const rows = await db.select({ riderId: seriesPointsTable.riderId, raceClass: seriesPointsTable.raceClass, totalPoints: seriesPointsTable.totalPoints })
      .from(seriesPointsTable).where(eq(seriesPointsTable.seriesId, seriesId));
    return { data: { seriesPoints: seriesPointSeeds(rows) } };
  }

  return { data: {} };
}

/** Optional positive id from a request body. */
export function optionalId(value: unknown): number | null {
  const n = Number(value);
  return value != null && value !== "" && Number.isInteger(n) && n > 0 ? n : null;
}
