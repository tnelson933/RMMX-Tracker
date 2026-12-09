/**
 * Characterization: the website's live leaderboard order (stored results plus
 * processCrossing, then buildLeaderboard) on the shared fixtures, against a
 * real Postgres. The desktop's side is
 * local-server/src/routes/leaderboardCharacterization.test.ts.
 * Needs DATABASE_URL (local or CI database; only ids 996000-996999 are used
 * and cleaned up). LEADERBOARD_REPORT=1 prints each race's outcome.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "@workspace/db";
import { LEADERBOARD_FIXTURES, type LeaderboardOutcome } from "@workspace/race-day-engine/leaderboard-fixtures";

const timing = await import("../routes/timing");

const BASE = 996000;
const TOP = 996999;

async function cleanup() {
  const r = [BASE, TOP];
  await pool.query("DELETE FROM lap_crossings WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM race_gas_credits WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM race_results WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM rfid_assignments WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM registrations WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM motos WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM events WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM riders WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM clubs WHERE id BETWEEN $1 AND $2", r);
}

await cleanup();
after(async () => { await cleanup(); await pool.end(); });

let n = 0;
for (const fx of LEADERBOARD_FIXTURES) {
  const i = ++n;
  test(`website: ${fx.name}`, async () => {
    const START = Date.now() - 3 * 60 * 60_000;
    const eventId = BASE + i;
    const motoId = BASE + i;
    const riderBase = BASE + 100 + i * 20;
    const resultBase = BASE + 500 + i * 20;
    await pool.query("INSERT INTO clubs (id, name, state) VALUES ($1, 'Leaderboard club', 'UT')", [eventId]);
    await pool.query(
      "INSERT INTO events (id, club_id, name, date, state, race_style, status) VALUES ($1, $1, 'Leaderboard', '2026-12-09', 'UT', $2, 'in_progress')",
      [eventId, fx.raceStyle ?? "motocross"],
    );
    const lineup: unknown[] = [];
    for (const r of fx.riders) {
      const riderId = riderBase + r.rider;
      await pool.query("INSERT INTO riders (id, first_name, last_name) VALUES ($1, 'R', $2)", [riderId, String(r.rider)]);
      await pool.query("INSERT INTO registrations (event_id, rider_id, race_class) VALUES ($1, $2, 'Pro')", [eventId, riderId]);
      await pool.query("INSERT INTO rfid_assignments (rider_id, event_id, rfid_number) VALUES ($1, $2, $3)", [riderId, eventId, `${r.tag}-L${i}`]);
      if (r.inLineup !== false) lineup.push({ position: lineup.length + 1, riderId, riderName: `R ${r.rider}`, bibNumber: String(r.rider), rfidNumber: `${r.tag}-L${i}` });
    }
    await pool.query(
      `INSERT INTO motos (id, event_id, name, type, race_class, status, moto_number, lineup, lap_count, started_at)
       VALUES ($1, $2, 'Race', $3, 'Pro', 'in_progress', 1, $4, $5, $6)`,
      [motoId, eventId, fx.moto.type ?? "heat", JSON.stringify(lineup), fx.moto.lapCount ?? null, new Date(START)],
    );
    for (const res of fx.results ?? []) {
      await pool.query(
        `INSERT INTO race_results (id, event_id, moto_id, rider_id, race_class, position, lap_times, total_time, dnf, dns)
         VALUES ($1, $2, $3, $4, 'Pro', $5, $6, NULL, $7, $8)`,
        [resultBase + res.row, eventId, motoId, riderBase + res.rider, res.position, JSON.stringify(res.laps), !!res.dnf, !!res.dns],
      );
    }

    for (const read of fx.reads) {
      await timing.processCrossing({ rfidNumber: `${read.tag}-L${i}`, motoId, crossingTime: new Date(START + read.atMs) });
    }

    const riderOf = (id: number | null | undefined) => (id == null ? null : id - riderBase);
    const board = await timing.buildLeaderboard(motoId) as any;
    const got: LeaderboardOutcome = {
      rows: (board?.leaderboard ?? []).map((r: any) => ({
        rider: riderOf(r.riderId), position: r.position ?? null, laps: r.laps, gap: r.gap, bestLapMs: r.bestLapMs ?? null,
        ...(r.dnf ? { dnf: true } : {}), ...(r.dns ? { dns: true } : {}),
      })),
      fastestLapRider: riderOf(board?.analytics?.fastestLap?.riderId),
    };
    if (process.env.LEADERBOARD_REPORT) console.log(`WEBSITE ${fx.name}\n${JSON.stringify(got)}`);
    const want = fx.cloud ?? fx.expected;
    if (want) assert.deepEqual(got, want);
  });
}
