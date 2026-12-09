/**
 * Characterization: the website's enduro time-check penalties and test
 * positions (lib/scoring/enduro.ts) on the shared fixtures, against a real
 * Postgres. The desktop's side is local-server/src/lib/enduroCharacterization.test.ts.
 * Needs DATABASE_URL (local or CI database). Every row uses ids 993000-993999,
 * which are deleted before and after.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "@workspace/db";
import { ENDURO_FIXTURES, ENDURO_PENALTY_CASES } from "@workspace/race-day-engine/enduro-fixtures";

const { computeEnduroPenalty, fetchEnduroPenaltyMap, rerankEnduroTest, recomputeEnduroPositionsForEvent } =
  await import("./scoring/enduro");

const BASE = 993000;
const TOP = 993999;
const CLUB = BASE;
/** Rows of fixture i use ids BASE + i * 70 + k (k < 70); events are BASE + i. */
const SLOT = 70;

async function cleanup() {
  const r = [BASE, TOP];
  await pool.query("DELETE FROM enduro_checkpoint_arrivals WHERE id BETWEEN $1 AND $2 OR event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM enduro_time_checks WHERE id BETWEEN $1 AND $2 OR event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM race_results WHERE id BETWEEN $1 AND $2 OR event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM checkins WHERE id BETWEEN $1 AND $2 OR event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM registrations WHERE id BETWEEN $1 AND $2 OR event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM motos WHERE id BETWEEN $1 AND $2 OR event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM events WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM riders WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM clubs WHERE id BETWEEN $1 AND $2", r);
}

await cleanup();
// Every await comes before the first test is registered (a later await lets
// the runner finish early and run `after`).
await pool.query("INSERT INTO clubs (id, name, state) VALUES ($1, 'Enduro char club', 'UT')", [CLUB]);
after(async () => { await cleanup(); await pool.end(); });

for (const c of ENDURO_PENALTY_CASES) {
  test(`website computeEnduroPenalty: ${c.name}`, () => {
    assert.deepEqual(computeEnduroPenalty(new Date(c.arrival), c.target, c.config), c.expected);
  });
}

let n = 0;
for (const fx of ENDURO_FIXTURES) {
  const i = ++n;
  test(`website: ${fx.name}`, async () => {
    const eventId = BASE + i;
    let next = BASE + i * SLOT;
    const id = () => {
      const v = next++;
      assert.ok(v < BASE + (i + 1) * SLOT && v <= TOP, "fixture ran out of ids");
      return v;
    };
    await pool.query(
      "INSERT INTO events (id, club_id, name, date, state, race_style, enduro_penalty_config) VALUES ($1, $2, 'Enduro char', '2026-11-30', 'UT', 'enduro', $3)",
      [eventId, CLUB, fx.config ? JSON.stringify(fx.config) : null],
    );
    const riders = new Set([
      ...fx.results.map((r) => r.rider),
      ...fx.arrivals.map((a) => a.rider),
      ...(fx.registrations ?? []).map((r) => r.rider),
      ...(fx.checkins ?? []).map((r) => r.rider),
    ]);
    for (const r of riders) {
      await pool.query("INSERT INTO riders (id, first_name, last_name) VALUES ($1, 'E', $2) ON CONFLICT (id) DO NOTHING", [BASE + r, String(r)]);
    }
    for (const reg of fx.registrations ?? []) {
      await pool.query("INSERT INTO registrations (id, event_id, rider_id, race_class, status) VALUES ($1, $2, $3, $4, $5)",
        [id(), eventId, BASE + reg.rider, reg.raceClass, reg.status ?? "confirmed"]);
    }
    for (const c of fx.checkins ?? []) {
      await pool.query("INSERT INTO checkins (id, event_id, rider_id, race_class, checked_in) VALUES ($1, $2, $3, $4, $5)",
        [id(), eventId, BASE + c.rider, c.raceClass, c.checkedIn]);
    }
    const checkIds = new Map<string, number>();
    for (const c of fx.checks) {
      const cid = id();
      checkIds.set(c.key, cid);
      await pool.query("INSERT INTO enduro_time_checks (id, event_id, check_number, name, targets) VALUES ($1, $2, $3, $4, $5)",
        [cid, eventId, c.checkNumber, c.key, JSON.stringify(c.targets)]);
    }
    for (const a of fx.arrivals) {
      // The column is timestamp without time zone holding UTC, as the routes store it.
      await pool.query("INSERT INTO enduro_checkpoint_arrivals (id, event_id, time_check_id, rider_id, arrival_time) VALUES ($1, $2, $3, $4, ($5::timestamptz AT TIME ZONE 'UTC'))",
        [id(), eventId, checkIds.get(a.check), BASE + a.rider, a.at]);
    }
    const motoIds = new Map<string, number>();
    for (const t of fx.tests) {
      const mid = id();
      motoIds.set(t.key, mid);
      await pool.query(
        "INSERT INTO motos (id, event_id, name, type, race_class, moto_number, status, lap_count) VALUES ($1, $2, $3, 'enduro_test', 'All Classes', $4, 'completed', $5)",
        [mid, eventId, t.key, t.motoNumber, t.lapCount],
      );
    }
    const resultIds = new Map<string, number>();
    for (const r of fx.results) {
      const rid = id();
      resultIds.set(r.key, rid);
      await pool.query(
        `INSERT INTO race_results (id, event_id, moto_id, rider_id, race_class, position, lap_times, dnf, dns)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [rid, eventId, motoIds.get(r.test), BASE + r.rider, r.raceClass, r.stored, JSON.stringify(r.laps), !!r.dnf, !!r.dns],
      );
    }
    const want = fx.cloud ?? fx.expected!;

    const map = await fetchEnduroPenaltyMap(eventId);
    const penalties: Record<number, { penaltySeconds: number; disqualified: boolean }> = {};
    for (const [riderId, v] of map) penalties[riderId - BASE] = { penaltySeconds: v.penaltySeconds, disqualified: v.disqualified };
    assert.deepEqual(penalties, want.penalties, "penalty map");

    const positions = async () => {
      const got: Record<string, number> = {};
      for (const [key, rid] of resultIds) {
        const { rows } = await pool.query("SELECT position FROM race_results WHERE id = $1", [rid]);
        got[key] = rows[0].position;
      }
      return got;
    };
    await recomputeEnduroPositionsForEvent(eventId);
    assert.deepEqual(await positions(), want.positions, "positions after recomputeEnduroPositionsForEvent");

    // rerankEnduroTest without a map fetches the penalties itself.
    for (const r of fx.results) await pool.query("UPDATE race_results SET position = $1 WHERE id = $2", [r.stored, resultIds.get(r.key)]);
    for (const mid of motoIds.values()) await rerankEnduroTest(mid);
    assert.deepEqual(await positions(), want.positions, "positions after rerankEnduroTest");
  });
}
