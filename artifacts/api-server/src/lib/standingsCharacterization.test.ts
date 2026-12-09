/**
 * Characterization: the website's series standings (lib/seriesStandings.ts
 * computeSeriesStandings) on the shared fixtures, against a real Postgres. The
 * desktop's side is local-server/src/lib/standingsCharacterization.test.ts.
 * Needs DATABASE_URL (local or CI database; ids 995000-995999 are cleaned up).
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { pool, db, seriesTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { STANDINGS_FIXTURES, type StandingsAnswer } from "@workspace/race-day-engine/standings-fixtures";

const { computeSeriesStandings } = await import("./seriesStandings");

const BASE = 995000;
const TOP = 995999;

async function cleanup() {
  // Only this test's own id block.
  const r = [BASE, TOP];
  await pool.query("DELETE FROM series_points WHERE series_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM series WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM race_results WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM motos WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM events WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM points_tables WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM riders WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM clubs WHERE id BETWEEN $1 AND $2", r);
}

await cleanup();
after(async () => { await cleanup(); await pool.end(); });

let n = 0;
for (const fx of STANDINGS_FIXTURES) {
  const i = ++n;
  test(`website: ${fx.name}`, async () => {
    const clubId = BASE + i * 2;
    const otherClubId = clubId + 1;
    const seriesId = BASE + i;
    const otherSeriesId = BASE + 500 + i;
    const riderBase = BASE + i * 20;
    for (const id of [clubId, otherClubId]) {
      await pool.query("INSERT INTO clubs (id, name, state) VALUES ($1, 'Char club', 'UT')", [id]);
    }
    let tableId: number | null = null;
    if (fx.table) {
      tableId = BASE + i;
      await pool.query(
        "INSERT INTO points_tables (id, club_id, name, scoring_method, points_scale, scoring_formula, main_event_only) VALUES ($1, $2, 'Char', $3, $4, $5, $6)",
        [tableId, clubId, fx.table.method, JSON.stringify(fx.table.scale ?? []), fx.table.formula ?? null, fx.table.mainEventOnly ?? false],
      );
    }
    const eventIds = new Map<string, number>();
    for (const [j, e] of fx.events.entries()) {
      const id = BASE + i * 10 + j;
      eventIds.set(e.key, id);
      const map: Record<string, number[]> = {};
      for (const [cls, which] of Object.entries(e.classSeries ?? {})) map[cls] = which.map(w => (w === "this" ? seriesId : otherSeriesId));
      await pool.query(
        "INSERT INTO events (id, club_id, name, date, state, race_class_series_map) VALUES ($1, $2, $3, $4, 'UT', $5)",
        [id, e.otherClub ? otherClubId : clubId, `Event ${e.key}`, e.date, JSON.stringify(map)],
      );
    }
    const listed = fx.events.filter(e => e.listed !== false).map(e => eventIds.get(e.key)!);
    await pool.query(
      "INSERT INTO series (id, club_id, name, season, scoring_table_id, event_ids) VALUES ($1, $2, 'Char', 2026, $3, $4)",
      [seriesId, clubId, tableId, listed],
    );
    for (const r of new Set(fx.results.map(r => r.rider))) {
      await pool.query("INSERT INTO riders (id, first_name, last_name) VALUES ($1, 'R', $2)", [riderBase + r, String(r)]);
    }
    const motoIds = new Map<string, number>();
    const motoClass = new Map<string, string>();
    for (const [j, m] of fx.motos.entries()) {
      const id = BASE + i * 40 + j;
      motoIds.set(m.key, id);
      motoClass.set(m.key, m.raceClass ?? "Pro");
      await pool.query(
        "INSERT INTO motos (id, event_id, name, type, race_class, moto_number, status, results_finalized_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [id, eventIds.get(m.event), m.key, m.type ?? "heat", m.raceClass ?? "Pro", m.motoNumber, m.status ?? "completed", m.finalized ? new Date("2026-12-01T00:00:00Z") : null],
      );
    }
    const eventOfMoto = new Map(fx.motos.map(m => [m.key, eventIds.get(m.event)!]));
    for (const r of fx.results) {
      await pool.query(
        `INSERT INTO race_results (event_id, moto_id, rider_id, race_class, position, points, dnf, dns)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [eventOfMoto.get(r.moto), motoIds.get(r.moto), riderBase + r.rider, r.raceClass ?? motoClass.get(r.moto), r.position, r.points ?? null, !!r.dnf, !!r.dns],
      );
    }

    const [series] = await db.select().from(seriesTable).where(eq(seriesTable.id, seriesId));
    const { standings, eventIds: rounds } = await computeSeriesStandings(series);

    const keyOf = new Map([...eventIds].map(([k, id]) => [id, k]));
    const got: StandingsAnswer = { rounds: rounds.map(id => keyOf.get(id) ?? `?${id}`), classes: {} };
    for (const row of standings) {
      const cls = (got.classes[row.raceClass] ??= { official: row.official, lowerIsBetter: row.lowerIsBetter, rows: [] });
      cls.rows.push({
        rider: row.riderId - riderBase,
        position: row.position,
        total: row.totalScore,
        entered: row.eventsEntered,
        motos: row.events.map(e => e.motos),
      });
    }
    assert.deepEqual(got, fx.cloud ?? fx.expected);
  });
}
