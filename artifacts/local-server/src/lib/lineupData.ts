/**
 * The desktop's storage side of race lineups: loads riders and gate-pick data
 * from SQLite for the race-day engine (lib/race-day-engine/src/lineups.ts).
 * The website's twin is api-server/src/lib/lineupData.ts.
 */
import { getDb, parseJsonArr } from "../db";
import {
  allHeatsFinished, autoTopPerHeat, eventStandingSeeds, latestRoundRaceIds, mainEventLineup, priorFinishSeeds, seriesPointSeeds,
  type ExistingRace, type GatePick, type HeatForMain, type HeatResult, type LineupEntry, type LineupRider, type SeedData,
} from "@workspace/race-day-engine/lineups";

type Db = ReturnType<typeof getDb>;

/** Checked-in riders, or every registered rider (the organizer's choice), optionally one class. */
export function loadLineupRiders(db: Db, eventId: number, everyRegistered: boolean, raceClass?: string): LineupRider[] {
  const classSql = raceClass != null ? " AND c.race_class = ?" : "";
  const args = raceClass != null ? [eventId, raceClass] : [eventId];
  const checkins = db.prepare(
    `SELECT c.rider_id, c.race_class, c.bib_number, c.rfid_number, c.checked_in, r.first_name, r.last_name
       FROM checkins c LEFT JOIN riders r ON r.id = c.rider_id
      WHERE c.event_id = ?${classSql} ORDER BY c.id`,
  ).all(...args) as any[];
  const asRider = (c: any, checkedIn: boolean, bib?: string | null): LineupRider => ({
    riderId: c.rider_id, raceClass: c.race_class, bibNumber: bib !== undefined ? bib : c.bib_number ?? null, rfidNumber: c.rfid_number ?? null,
    firstName: c.first_name ?? null, lastName: c.last_name ?? null, checkedIn,
  });
  if (!everyRegistered) return checkins.filter((c) => c.checked_in === 1 && c.rider_id != null).map((c) => asRider(c, true));

  const regs = db.prepare(
    `SELECT g.rider_id, g.race_class, g.bib_number, r.first_name, r.last_name
       FROM registrations g LEFT JOIN riders r ON r.id = g.rider_id
      WHERE g.event_id = ? AND g.status != 'void'${classSql.replace("c.", "g.")} ORDER BY g.created_at, g.id`,
  ).all(...args) as any[];
  const ci = new Map(checkins.map((c) => [`${c.rider_id}:${c.race_class}`, c]));
  const seen = new Set<string>();
  const out: LineupRider[] = [];
  for (const g of regs) {
    const key = `${g.rider_id}:${g.race_class}`;
    if (g.rider_id == null || seen.has(key)) continue;
    seen.add(key);
    const c = ci.get(key);
    out.push({ ...asRider({ ...g, rfid_number: c?.rfid_number ?? null }, c?.checked_in === 1, c?.bib_number ?? g.bib_number ?? null) });
  }
  return out;
}

export function existingRaces(db: Db, eventId: number): ExistingRace[] {
  return (db.prepare("SELECT id, name, type, race_class, status, moto_number FROM motos WHERE event_id = ?").all(eventId) as any[])
    .map((m) => ({ id: m.id, name: m.name, type: m.type, raceClass: m.race_class, status: m.status, motoNumber: m.moto_number }));
}

export interface SeedSource { seedEventId?: number | null; seriesId?: number | null }
export type SeedLoad = { data: SeedData } | { error: string };

/** Gate-pick data for `pick`. `raceClass` limits "prior round" to one class (one race's lineup). */
export function loadSeedData(db: Db, eventId: number, clubId: number, pick: GatePick, source: SeedSource, raceClass?: string): SeedLoad {
  const event = db.prepare("SELECT race_style FROM events WHERE id = ?").get(eventId) as { race_style: string | null } | undefined;
  const lapFloor = event?.race_style === "motocross" ? 2 : 1; // motocross: lap 1 is the start, not a lap

  if (pick === "first_registered") {
    const order = new Map<number, number>();
    (db.prepare("SELECT rider_id FROM registrations WHERE event_id = ? ORDER BY created_at, id").all(eventId) as any[])
      .forEach((r, i) => { if (r.rider_id != null && !order.has(r.rider_id)) order.set(r.rider_id, i + 1); });
    return { data: { registrationOrder: order } };
  }

  if (pick === "practice") {
    const best = new Map<number, number>();
    const rows = db.prepare(
      `SELECT pc.rider_id, MIN(pc.lap_time_ms) AS best FROM practice_crossings pc
         JOIN practice_sessions s ON s.id = pc.session_id
        WHERE s.club_id = ? AND pc.lap_number >= ? AND pc.lap_time_ms > 0 AND pc.rider_id IS NOT NULL
        GROUP BY pc.rider_id`,
    ).all(clubId, lapFloor) as any[];
    for (const r of rows) if (r.best > 0) best.set(r.rider_id, Number(r.best));
    return { data: { practiceBestLap: best } };
  }

  if (pick === "prior_round_finish") {
    if (source.seedEventId != null && source.seedEventId !== eventId) {
      const other = db.prepare("SELECT club_id, scoring_table_id FROM events WHERE id = ?").get(source.seedEventId) as any;
      if (!other || other.club_id !== clubId) return { error: "That earlier event couldn't be found in your club. Pick another event for the gate pick." };
      const table = other.scoring_table_id != null ? db.prepare("SELECT scoring_method FROM points_tables WHERE id = ?").get(other.scoring_table_id) as any : null;
      const rows = (db.prepare(
        `SELECT rr.rider_id, rr.race_class, rr.position, rr.dnf, rr.dns, rr.points, m.moto_number
           FROM race_results rr JOIN motos m ON m.id = rr.moto_id
          WHERE rr.event_id = ? AND m.type != 'practice'`,
      ).all(source.seedEventId) as any[]).map((r) => ({
        riderId: r.rider_id, raceClass: r.race_class, position: r.position, dnf: r.dnf === 1, dns: r.dns === 1, points: r.points, motoNumber: r.moto_number,
      }));
      return { data: { priorFinish: eventStandingSeeds(rows, table?.scoring_method) } };
    }
    const ids = latestRoundRaceIds(existingRaces(db, eventId).filter((m) => raceClass == null || m.raceClass === raceClass));
    if (ids.length === 0) return { data: { priorFinish: new Map() } };
    const ph = ids.map(() => "?").join(",");
    const results = (db.prepare(`SELECT rider_id, race_class, position, dnf, dns FROM race_results WHERE moto_id IN (${ph})`).all(...ids) as any[])
      .map((r) => ({ riderId: r.rider_id, raceClass: raceClass ?? r.race_class, position: r.position, dnf: r.dnf === 1, dns: r.dns === 1 }));
    const bestLap = new Map<number, number>();
    for (const l of db.prepare(
      `SELECT rider_id, MIN(lap_time_ms) AS best FROM lap_crossings
        WHERE moto_id IN (${ph}) AND lap_number >= ? AND lap_time_ms > 0 AND rider_id IS NOT NULL GROUP BY rider_id`,
    ).all(...ids, lapFloor) as any[]) if (l.best > 0) bestLap.set(l.rider_id, Number(l.best));
    return { data: { priorFinish: priorFinishSeeds(results, bestLap) } };
  }

  if (pick === "series_points") {
    let seriesId = source.seriesId ?? null;
    if (seriesId != null) {
      const s = db.prepare("SELECT club_id FROM series WHERE id = ?").get(seriesId) as any;
      if (!s || s.club_id !== clubId) return { error: "That series couldn't be found in your club. Pick another series for the gate pick." };
    } else {
      const all = db.prepare("SELECT id, event_ids FROM series WHERE club_id = ?").all(clubId) as any[];
      seriesId = all.find((s) => parseJsonArr<number>(s.event_ids).map(Number).includes(eventId))?.id ?? null;
    }
    if (seriesId == null) return { data: { seriesPoints: new Map() } };
    const rows = (db.prepare("SELECT rider_id, race_class, total_points FROM series_points WHERE series_id = ?").all(seriesId) as any[])
      .map((r) => ({ riderId: r.rider_id, raceClass: r.race_class, totalPoints: r.total_points }));
    return { data: { seriesPoints: seriesPointSeeds(rows) } };
  }

  return { data: {} };
}

export function optionalId(value: unknown): number | null {
  const n = Number(value);
  return value != null && value !== "" && Number.isInteger(n) && n > 0 ? n : null;
}

/** A class's Main lineup from its heats' top finishers ("auto": only once every heat is finished, 30% of the average heat). */
export function buildMainLineup(db: Db, eventId: number, raceClass: string, topPerHeat: number | "auto"): { mainId: number; lineup: LineupEntry[] } | "no_heats" | "no_main" | "heats_running" {
  const classMotos = db.prepare("SELECT id, type, status, moto_number, lineup FROM motos WHERE event_id = ? AND race_class = ? ORDER BY moto_number, id").all(eventId, raceClass) as any[];
  const heats: HeatForMain[] = classMotos.filter((m) => m.type === "heat")
    .map((m) => ({ id: m.id, motoNumber: m.moto_number, status: m.status, lineup: parseJsonArr<LineupEntry>(m.lineup) }));
  if (heats.length === 0) return "no_heats";
  const main = classMotos.find((m) => m.type === "main");
  if (!main) return "no_main";
  if (topPerHeat === "auto" && !allHeatsFinished(heats)) return "heats_running";
  const ph = heats.map(() => "?").join(",");
  const byHeat = new Map<number, HeatResult[]>();
  for (const r of db.prepare(`SELECT moto_id, rider_id, position, dnf, dns, bib_number FROM race_results WHERE moto_id IN (${ph})`).all(...heats.map((h) => h.id)) as any[]) {
    byHeat.set(r.moto_id, [...(byHeat.get(r.moto_id) ?? []), { riderId: r.rider_id, position: r.position, dnf: r.dnf === 1, dns: r.dns === 1, bibNumber: r.bib_number }]);
  }
  return { mainId: main.id, lineup: mainEventLineup(heats, byHeat, topPerHeat === "auto" ? autoTopPerHeat(heats) : topPerHeat) };
}
