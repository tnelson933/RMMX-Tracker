// The desktop's loading for the rule that a race only counts toward a series
// scored the same way (the rule itself is in the race-day engine, shared with
// the website's api-server/src/lib/seriesScoringMatch.ts), and the finished
// races to score again when the scoring changes.
import { getDb } from "../db";
import { SCORING_STYLE_MISMATCH, scoringStylesMatch, type ScoringStyle } from "@workspace/race-day-engine/points";
import { parseJson } from "./cloud-shape";

export { SCORING_STYLE_MISMATCH, scoringStylesMatch, type ScoringStyle };

const tableId = (v: unknown): number | null => (v == null || v === "" ? null : Number(v));

/** A scoring table's style, or the default AMA scale when there is none. */
export function loadScoringStyle(id: unknown): ScoringStyle {
  const table = tableId(id) != null ? getDb().prepare("SELECT * FROM points_tables WHERE id = ?").get(tableId(id)) as any : null;
  if (!table) return { scoringMethod: "fallback", pointsScale: [], scoringFormula: null, mainEventOnly: false };
  return {
    scoringMethod: String(table.scoring_method),
    pointsScale: parseJson<number[]>(table.points_scale, []) ?? [],
    scoringFormula: table.scoring_formula ?? null,
    mainEventOnly: table.main_event_only === 1,
  };
}

/** Series ids named in a class → series map. */
export function seriesIdsInMap(map: unknown): number[] {
  const ids = new Set<number>();
  for (const list of Object.values((map ?? {}) as Record<string, unknown>)) {
    if (Array.isArray(list)) for (const id of list) if (Number.isFinite(Number(id))) ids.add(Number(id));
  }
  return [...ids];
}

export function eventMismatchesSeries(eventScoringTableId: unknown, seriesIds: number[]): boolean {
  if (seriesIds.length === 0) return false;
  const rows = getDb().prepare(`SELECT id, scoring_table_id FROM series WHERE id IN (${seriesIds.map(() => "?").join(",")})`)
    .all(...seriesIds) as Array<{ id: number; scoring_table_id: number | null }>;
  const eventStyle = loadScoringStyle(eventScoringTableId);
  return rows.some(s => !scoringStylesMatch(eventStyle, loadScoringStyle(s.scoring_table_id)));
}

/** Every series an event counts toward: linked per class, or listing the event. */
export function seriesOfEvent(eventId: number | null, clubId: number, classSeriesMap: unknown): number[] {
  const ids = new Set(seriesIdsInMap(classSeriesMap));
  if (eventId != null) {
    const clubSeries = getDb().prepare("SELECT id, event_ids FROM series WHERE club_id = ?").all(clubId) as Array<{ id: number; event_ids: string | null }>;
    for (const s of clubSeries) {
      if ((parseJson<unknown[]>(s.event_ids, []) ?? []).map(Number).includes(eventId)) ids.add(s.id);
    }
  }
  return [...ids];
}

export function seriesMismatchesEvents(seriesId: number | null, clubId: number, seriesScoringTableId: unknown, listedEventIds: number[]): boolean {
  const clubEvents = getDb().prepare("SELECT id, scoring_table_id, race_class_series_map FROM events WHERE club_id = ?")
    .all(clubId) as Array<{ id: number; scoring_table_id: number | null; race_class_series_map: string | null }>;
  const counted = clubEvents.filter(e => listedEventIds.includes(e.id)
    || (seriesId != null && seriesIdsInMap(parseJson<Record<string, unknown>>(e.race_class_series_map, {})).includes(seriesId)));
  const seriesStyle = loadScoringStyle(seriesScoringTableId);
  return counted.some(e => !scoringStylesMatch(seriesStyle, loadScoringStyle(e.scoring_table_id)));
}

/** Finished, non-practice motos of these events (to score again after a scoring change). */
export function finishedMotoIds(eventIds: number[]): number[] {
  if (eventIds.length === 0) return [];
  const rows = getDb().prepare(
    `SELECT id FROM motos WHERE event_id IN (${eventIds.map(() => "?").join(",")}) AND status = 'completed' AND type != 'practice'`,
  ).all(...eventIds) as Array<{ id: number }>;
  return rows.map(r => r.id);
}
