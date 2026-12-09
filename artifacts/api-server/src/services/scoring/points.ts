// Points scoring: a moto's finishing order into points, and series standings.
// Moved from routes/results.ts (Phase E) so timing and moto routes can use it
// without importing a route file.
import { computeEnduroEventOverall } from "../../lib/eventOverall";
import { db } from "@workspace/db";
import { raceResultsTable, motosTable, eventsTable, pointsTablesTable, clubsTable, seriesTable, seriesPointsTable } from "@workspace/db";
import { eq, and, inArray, ne, sql, desc } from "drizzle-orm";
import { motoCounts, seriesScope } from "../../lib/seriesStandings";
import { calcPoints, loadSeriesScoring } from "../../lib/scoringTables";
import { enduroEventAwards, motoScoring, scoreMotoRows, scoringSettings } from "@workspace/race-day-engine/points";
import { isLowerBetter, olympicPenalty } from "@workspace/race-day-engine/overall-order";
import { logger } from "../../lib/logger";

/**
 * Recalculate and upsert series_points rows for the given series IDs.
 *
 * For each series:
 *  - Only counts motos whose raceClass is mapped to this series in that
 *    event's raceClassSeriesMap (the class-level series assignment).
 *  - Uses the series' own scoring table (falls back to FALLBACK_POINTS).
 *  - Passes the correct totalStarters (non-DNS count) for per_rider and
 *    formula-based scoring methods.
 *  - Logs errors instead of swallowing them silently.
 *
 * Safe to call repeatedly — replaces existing rows for the series.
 */
export async function recalculateSeriesPoints(seriesIds: number[]): Promise<void> {
  if (seriesIds.length === 0) return;

  const allSeries = await db.select().from(seriesTable).where(inArray(seriesTable.id, seriesIds));

  for (const series of allSeries) {
    try {
      // Same events and classes as the standings pages (lib/seriesStandings.ts).
      const { eventIds, eligibleClasses } = await seriesScope(series);

      const {
        scoringMethod: seriesScoringMethod,
        pointsScale: seriesPointsScale,
        scoringFormula: seriesScoringFormula,
        mainEventOnly: seriesMainEventOnly,
      } = await loadSeriesScoring(series.scoringTableId);

      // Finished, non-practice motos whose class counts for this series.
      const eligibleMotos = eventIds.length === 0 ? [] : (await db.select({
        id: motosTable.id,
        type: motosTable.type,
        raceClass: motosTable.raceClass,
        eventId: motosTable.eventId,
      }).from(motosTable)
        .where(and(
          inArray(motosTable.eventId, eventIds),
          eq(motosTable.status, "completed"),
          ne(motosTable.type, "practice"),
        )))
        // Enduro tests are created for "All Classes"; their results carry the
        // rider's class and are filtered per result below.
        .filter(m => m.type === "enduro_test" ? eligibleClasses.has(m.eventId) : motoCounts(eligibleClasses, m));

      const eligibleMotoIds = eligibleMotos.map(m => m.id);
      const motoTypeMap = new Map(eligibleMotos.map(m => [m.id, m.type ?? "heat"]));
      const motoEventMap = new Map(eligibleMotos.map(m => [m.id, m.eventId]));

      const results = (eligibleMotoIds.length === 0 ? [] : await db.select({
        motoId: raceResultsTable.motoId,
        riderId: raceResultsTable.riderId,
        raceClass: raceResultsTable.raceClass,
        position: raceResultsTable.position,
        dnf: raceResultsTable.dnf,
        dns: raceResultsTable.dns,
        points: raceResultsTable.points,
      }).from(raceResultsTable).where(inArray(raceResultsTable.motoId, eligibleMotoIds)))
        .filter(r => motoTypeMap.get(r.motoId) !== "enduro_test"
          || motoCounts(eligibleClasses, { eventId: motoEventMap.get(r.motoId) ?? 0, raceClass: r.raceClass }));

      // Pre-compute totalStarters (non-DNS count) per moto for per_rider/formula scoring
      const startersByMoto = new Map<number, number>();
      for (const r of results) {
        if (!r.dns) {
          startersByMoto.set(r.motoId, (startersByMoto.get(r.motoId) ?? 0) + 1);
        }
      }

      // Aggregate points per (riderId, raceClass)
      const aggregate = new Map<string, { riderId: number; raceClass: string; totalPoints: number; eventsEntered: Set<number> }>();
      // Olympic (lowest wins): DNF/DNS and missed motos score penalties (lib/overallOrder.ts).
      const lowerIsBetter = isLowerBetter(seriesScoringMethod);
      const classSizeByMoto = new Map<number, number>();
      // Olympic DNF/DNS penalties count the moto's starters (riders who aren't DNS).
      for (const r of results) if (!r.dns) classSizeByMoto.set(r.motoId, (classSizeByMoto.get(r.motoId) ?? 0) + 1);

      for (const r of results) {
        const motoType = motoTypeMap.get(r.motoId) ?? "heat";
        const motoEventId = motoEventMap.get(r.motoId) ?? 0;
        // Enduro: one award per event (stored on one test result; see
        // scoreEnduroEventPoints), so main-event-only doesn't apply.
        if (seriesMainEventOnly && motoType !== "main" && motoType !== "enduro_test") continue;
        if (r.dns && !lowerIsBetter) continue; // DNS earns 0 points; skip entirely

        const totalStarters = startersByMoto.get(r.motoId) ?? 1;
        // The points stored on the result (they include club auto-DNF); scored
        // with the series' table only when none were stored. Same rule as the
        // standings pages (lib/seriesStandings.ts).
        const pts = lowerIsBetter && (r.dnf || r.dns)
          ? olympicPenalty(r.dns ? "dns" : "dnf", classSizeByMoto.get(r.motoId) ?? 0)
          : r.dnf ? 0 : r.points ?? calcPoints({
          position: r.position,
          dnf: !!r.dnf,
          dns: false,
          totalStarters,
          scoringMethod: seriesScoringMethod,
          pointsScale: seriesPointsScale,
          scoringFormula: seriesScoringFormula,
          mainEventOnly: seriesMainEventOnly,
          motoType,
        });

        const raceClass = (r.raceClass ?? "").trim();
        const key = `${r.riderId}::${raceClass}`;
        if (!aggregate.has(key)) {
          aggregate.set(key, { riderId: r.riderId, raceClass, totalPoints: 0, eventsEntered: new Set() });
        }
        const entry = aggregate.get(key)!;
        entry.totalPoints += pts;
        if (motoEventId && !r.dns) entry.eventsEntered.add(motoEventId);
      }

      // Olympic: a moto of the rider's class they have no result in counts as a DNS.
      if (lowerIsBetter) {
        for (const entry of aggregate.values()) {
          for (const m of eligibleMotos) {
            if (m.type === "enduro_test") continue; // scored once per event, not per test
            if ((m.raceClass ?? "").trim() !== entry.raceClass) continue;
            if (seriesMainEventOnly && (m.type ?? "heat") !== "main") continue;
            if (results.some(r => r.motoId === m.id && r.riderId === entry.riderId)) continue;
            entry.totalPoints += olympicPenalty("dns", classSizeByMoto.get(m.id) ?? 0);
          }
        }
      }

      // Replace this series' rows in one transaction. The advisory lock keeps two
      // recalculations (fired by back-to-back saves) from interleaving and
      // doubling rows. Runs even when nothing counts, so removed events drop out.
      await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${SERIES_POINTS_LOCK}, ${series.id})`);
        await tx.delete(seriesPointsTable).where(eq(seriesPointsTable.seriesId, series.id));
        const rows = [...aggregate.values()].map(entry => ({
          seriesId: series.id,
          riderId: entry.riderId,
          raceClass: entry.raceClass,
          totalPoints: entry.totalPoints,
          eventsEntered: entry.eventsEntered.size,
          eventResults: [],
        }));
        if (rows.length > 0) await tx.insert(seriesPointsTable).values(rows);
      });
    } catch (err) {
      logger.error({ err, seriesId: series.id }, "recalculateSeriesPoints failed for series");
    }
  }
}

/** Advisory-lock namespace for series_points rebuilds. */
export const SERIES_POINTS_LOCK = 7_320_001;

/** The event's points table and the club's auto-DNF settings (rules: race-day engine scoringSettings). */
export async function loadScoringSettings(eventId: number) {
  const [event] = await db.select({ scoringTableId: eventsTable.scoringTableId, clubId: eventsTable.clubId })
    .from(eventsTable)
    .where(eq(eventsTable.id, eventId));
  const [table] = event?.scoringTableId
    ? await db.select().from(pointsTablesTable).where(eq(pointsTablesTable.id, event.scoringTableId))
    : [];
  const [club] = event?.clubId
    ? await db.select({ autoDnfEnabled: clubsTable.autoDnfEnabled, autoDnfThreshold: clubsTable.autoDnfThreshold })
      .from(clubsTable).where(eq(clubsTable.id, event.clubId))
    : [];
  return scoringSettings(table ?? null, club ?? null);
}

/**
 * Recalculates series points for a class's series — union of:
 *  (a) per-class series from this event's raceClassSeriesMap[raceClass] (new)
 *  (b) legacy event-level series: all series that include this event in series.eventIds
 */
export function awardSeriesPoints(eventId: number, raceClass: string, motoId: number): void {
  void (async () => {
    const fullEvent = await db.select({ raceClassSeriesMap: eventsTable.raceClassSeriesMap })
      .from(eventsTable).where(eq(eventsTable.id, eventId));
    const classSeriesMap = (fullEvent[0]?.raceClassSeriesMap ?? {}) as Record<string, number[]>;
    const perClassIds = new Set<number>(
      (classSeriesMap[raceClass] ?? []).filter((id: unknown) => typeof id === "number")
    );
    const allSeriesForClub = await db.select({ id: seriesTable.id, eventIds: seriesTable.eventIds })
      .from(seriesTable);
    for (const s of allSeriesForClub) {
      const ids = (s.eventIds as number[]) ?? [];
      if (ids.includes(eventId)) perClassIds.add(s.id);
    }
    if (perClassIds.size > 0) await recalculateSeriesPoints([...perClassIds]);
  })().catch((err: unknown) => {
    logger.error({ err, eventId, motoId }, "recalculateSeriesPoints failed after results save");
  });
}

/**
 * Points for a moto from its stored finishing order (race-day engine), the
 * same way the desktop scores them. Used when a moto finishes on live timing,
 * is finalized, or has a lap removed after finishing, so the results, the
 * public page and series standings get points without the organizer having
 * to open Enter Results and press Save.
 */
export async function scoreMotoPoints(motoId: number): Promise<void> {
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) return;
  const how = motoScoring(moto.type);
  if (how === "none") return;
  if (how === "enduro_event") return scoreEnduroEventPoints(moto.eventId);
  const rows = await db.select().from(raceResultsTable).where(eq(raceResultsTable.motoId, motoId));
  if (rows.length === 0) return;
  const settings = await loadScoringSettings(moto.eventId);
  const scored = scoreMotoRows(rows, settings, moto.type ?? "heat");
  for (const r of rows) {
    const points = scored.get(r.id)!;
    if (points !== r.points) await db.update(raceResultsTable).set({ points }).where(eq(raceResultsTable.id, r.id));
  }
  awardSeriesPoints(moto.eventId, moto.raceClass, motoId);
}

/**
 * Enduro points: one award per rider per event, from their class's event
 * overall position (sum of finished tests + time-check penalties), scored
 * with the event's points table the same way a moto finish is. The award is
 * stored on the rider's result in their latest finished test that they
 * finished (not DNF/DNS); their other finished-test results store 0, so
 * series totals and the overall count it once. Riders with no completed run
 * or a time-check DQ score 0. Re-run whenever a test finishes or is edited.
 */
export async function scoreEnduroEventPoints(eventId: number): Promise<void> {
  const overall = await computeEnduroEventOverall(eventId);
  if (overall.enduroTests.length === 0) return;
  const settings = await loadScoringSettings(eventId);
  const testIds = overall.enduroTests.map(t => t.motoId);
  const rows = await db.select({
    id: raceResultsTable.id,
    motoId: raceResultsTable.motoId,
    riderId: raceResultsTable.riderId,
    points: raceResultsTable.points,
    dnf: raceResultsTable.dnf,
    dns: raceResultsTable.dns,
    motoNumber: motosTable.motoNumber,
  }).from(raceResultsTable)
    .innerJoin(motosTable, eq(motosTable.id, raceResultsTable.motoId))
    .where(inArray(raceResultsTable.motoId, testIds))
    .orderBy(desc(motosTable.motoNumber), desc(motosTable.id));

  const awards = enduroEventAwards(overall.classes, rows, settings);
  for (const r of rows) {
    const points = awards.get(r.id);
    if (points !== undefined && r.points !== points) await db.update(raceResultsTable).set({ points }).where(eq(raceResultsTable.id, r.id));
  }
  for (const cls of overall.classes) awardSeriesPoints(eventId, cls.raceClass, testIds[0]);
}
