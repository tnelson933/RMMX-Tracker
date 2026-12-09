/**
 * Characterization: the website's race points (routes/results.ts
 * scoreMotoPoints) on the shared fixtures, against a real Postgres. The
 * desktop's side is local-server/src/routes/pointsCharacterization.test.ts.
 * Needs DATABASE_URL (local or CI database; ids from 990000 are cleaned up).
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "@workspace/db";
import { POINTS_FIXTURES } from "@workspace/race-day-engine/points-fixtures";

const { scoreMotoPoints } = await import("../services/scoring/points");

const BASE = 990000;
const TOP = 990999;
const CLUB = BASE;

async function cleanup() {
  // Only this test's own id block (other local data uses ids above it).
  const r = [BASE, TOP];
  await pool.query("DELETE FROM race_results WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM registrations WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM motos WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM events WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM points_tables WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM riders WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM clubs WHERE id BETWEEN $1 AND $2", r);
}

await cleanup();
after(async () => { await cleanup(); await pool.end(); });

let n = 0;
for (const fx of POINTS_FIXTURES) {
  const i = ++n;
  test(`website: ${fx.name}`, async () => {
    const eventId = BASE + i;
    const clubId = CLUB + i;
    await pool.query(
      "INSERT INTO clubs (id, name, state, auto_dnf_enabled, auto_dnf_threshold) VALUES ($1, 'Char club', 'UT', $2, $3)",
      [clubId, fx.autoDnf?.enabled ?? false, fx.autoDnf?.threshold ?? 75],
    );
    let tableId: number | null = null;
    if (fx.table) {
      tableId = BASE + i;
      await pool.query(
        "INSERT INTO points_tables (id, club_id, name, scoring_method, points_scale, scoring_formula, main_event_only) VALUES ($1, $2, 'Char', $3, $4, $5, $6)",
        [tableId, clubId, fx.table.method, JSON.stringify(fx.table.scale ?? []), fx.table.formula ?? null, fx.table.mainEventOnly ?? false],
      );
    }
    await pool.query(
      "INSERT INTO events (id, club_id, name, date, state, scoring_table_id, race_style) VALUES ($1, $2, 'Char', '2026-11-30', 'UT', $3, $4)",
      [eventId, clubId, tableId, fx.raceStyle ?? "motocross"],
    );
    const riders = new Set(fx.results.map(r => r.rider));
    for (const r of riders) {
      await pool.query("INSERT INTO riders (id, first_name, last_name) VALUES ($1, 'R', $2) ON CONFLICT (id) DO NOTHING", [BASE + r, String(r)]);
    }
    for (const reg of fx.registrations ?? []) {
      await pool.query("INSERT INTO registrations (event_id, rider_id, race_class) VALUES ($1, $2, $3)", [eventId, BASE + reg.rider, reg.raceClass]);
    }
    const motoIds = new Map<string, number>();
    for (const [j, m] of fx.motos.entries()) {
      const id = BASE + i * 10 + j;
      motoIds.set(m.key, id);
      await pool.query(
        "INSERT INTO motos (id, event_id, name, type, race_class, moto_number, status, lap_count) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [id, eventId, m.key, m.type, m.raceClass ?? "Pro", m.motoNumber, m.status ?? "completed", m.lapCount ?? null],
      );
    }
    const resultIds = new Map<string, number>();
    for (const r of fx.results) {
      const { rows } = await pool.query(
        `INSERT INTO race_results (event_id, moto_id, rider_id, race_class, position, lap_times, points, dnf, dns)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [eventId, motoIds.get(r.moto), BASE + r.rider, r.raceClass ?? "Pro", r.position, JSON.stringify(r.laps ?? []), r.points ?? null, !!r.dnf, !!r.dns],
      );
      resultIds.set(r.key, rows[0].id);
    }

    await scoreMotoPoints(motoIds.get(fx.score)!);

    const got: Record<string, number | null> = {};
    for (const [key, id] of resultIds) {
      const { rows } = await pool.query("SELECT points FROM race_results WHERE id = $1", [id]);
      got[key] = rows[0].points;
    }
    assert.deepEqual(got, fx.cloud ?? fx.expected);
  });
}
