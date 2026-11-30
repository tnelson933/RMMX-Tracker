/**
 * Characterization: the website's live timing (processCrossing, the race clock,
 * buildLeaderboard) on the shared fixtures, against a real Postgres. The
 * desktop's side is local-server/src/routes/timingCharacterization.test.ts.
 * Needs DATABASE_URL (local or CI database; only ids 991000-991999 are used
 * and cleaned up). TIMING_REPORT=1 prints each race's outcome.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "@workspace/db";
import { TIMING_FIXTURES, type TimingOutcome } from "@workspace/race-day-engine/timing-fixtures";

const timing = await import("../routes/timing");

const BASE = 991000;
const TOP = 991999;

async function cleanup() {
  const r = [BASE, TOP];
  await pool.query("DELETE FROM lap_crossings WHERE event_id BETWEEN $1 AND $2", r);
  // A finished race queues follow-ups (Race Gas credits).
  await pool.query("DELETE FROM race_gas_credits WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM race_results WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM rfid_assignments WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM checkins WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM registrations WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM motos WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM events WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM riders WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM clubs WHERE id BETWEEN $1 AND $2", r);
}

await cleanup();
after(async () => { await cleanup(); await pool.end(); });

// A timed race starts now, so another server's race clock on the same database
// (it closes any running timed race whose time is up) can't reach it mid-test;
// its reads stay under the 5-minute future limit. Other races start 3 hours ago.
const startFor = (timed: boolean) => (timed ? Date.now() : Date.now() - 3 * 60 * 60_000);

let n = 0;
for (const fx of TIMING_FIXTURES) {
  const i = ++n;
  test(`website: ${fx.name}`, async () => {
    const START = startFor(fx.moto.timeLimitMs != null);
    const eventId = BASE + i;
    const motoId = BASE + i;
    const riderBase = BASE + 100 + i * 20;
    await pool.query("INSERT INTO clubs (id, name, state) VALUES ($1, 'Timing club', 'UT')", [eventId]);
    await pool.query(
      "INSERT INTO events (id, club_id, name, date, state, race_style, min_lap_ms, status) VALUES ($1, $1, 'Timing', '2026-11-30', 'UT', $2, $3, 'in_progress')",
      [eventId, fx.raceStyle ?? "motocross", fx.minLapMs ?? null],
    );
    const lineup: unknown[] = [];
    for (const r of fx.riders) {
      const riderId = riderBase + r.rider;
      await pool.query("INSERT INTO riders (id, first_name, last_name) VALUES ($1, 'R', $2)", [riderId, String(r.rider)]);
      await pool.query("INSERT INTO registrations (event_id, rider_id, race_class) VALUES ($1, $2, $3)", [eventId, riderId, r.raceClass ?? "Pro"]);
      // A tag assigned elsewhere is on another event of the club (id + 500, still in this test's block).
      if (r.assignedElsewhere) await pool.query("INSERT INTO events (id, club_id, name, date, state) VALUES ($1, $2, 'Other', '2026-11-01', 'UT') ON CONFLICT (id) DO NOTHING", [eventId + 500, eventId]);
      await pool.query("INSERT INTO rfid_assignments (rider_id, event_id, rfid_number) VALUES ($1, $2, $3)", [riderId, r.assignedElsewhere ? eventId + 500 : eventId, `${r.tag}-${i}`]);
      if (r.bib) await pool.query("INSERT INTO checkins (event_id, rider_id, race_class, bib_number, checked_in) VALUES ($1, $2, $3, $4, true)", [eventId, riderId, r.raceClass ?? "Pro", r.bib]);
      if (r.inLineup !== false) lineup.push({ position: lineup.length + 1, riderId, riderName: `R ${r.rider}`, bibNumber: String(r.rider), rfidNumber: `${r.tag}-${i}` });
    }
    await pool.query(
      `INSERT INTO motos (id, event_id, name, type, race_class, status, moto_number, lineup, lap_count, time_limit_ms, plus_laps, started_at)
       VALUES ($1, $2, 'Race', $3, 'Pro', 'in_progress', 1, $4, $5, $6, $7, $8)`,
      [motoId, eventId, fx.moto.type ?? "heat", JSON.stringify(lineup), fx.moto.lapCount ?? null, fx.moto.timeLimitMs ?? null, fx.moto.plusLaps ?? null, new Date(START)],
    );

    for (const read of fx.reads) {
      try {
        await timing.processCrossing({ rfidNumber: read.raw ? read.tag : `${read.tag.trimEnd()}-${i}${read.tag.slice(read.tag.trimEnd().length)}`, motoId, crossingTime: new Date(START + read.atMs) });
      } catch (err) {
        if (process.env.TIMING_REPORT) console.log(`  read ${read.tag}@${read.atMs} refused: ${(err as Error).message}`);
      }
    }
    if (fx.clockAtMs != null) {
      // The race clock's two steps for this race only (lib/raceClock.ts ticks every race in the database).
      if (fx.moto.timeLimitMs != null && fx.moto.timeLimitMs <= fx.clockAtMs) {
        await pool.query("UPDATE motos SET time_expired_at = $1 WHERE id = $2", [new Date(START + fx.moto.timeLimitMs), motoId]);
      }
      await timing.withMotoLock(motoId, () => timing.completeTimedMotoIfFinished(motoId, START + fx.clockAtMs!));
    }

    const riderOf = (id: number) => id - riderBase;
    const { rows: [m] } = await pool.query("SELECT status FROM motos WHERE id = $1", [motoId]);
    const { rows } = await pool.query("SELECT rider_id, position, lap_times, dnf FROM race_results WHERE moto_id = $1 ORDER BY position, id", [motoId]);
    const results = rows.map((r) => ({ rider: riderOf(r.rider_id), position: r.position, laps: r.lap_times ?? [], ...(r.dnf ? { dnf: true } : {}) }));
    const board = await timing.buildLeaderboard(motoId) as any;
    const leaderboard = (board?.leaderboard ?? []).map((r: any) => ({
      rider: riderOf(r.riderId), laps: r.lapsCompleted ?? r.laps ?? r.lapCount, ...(r.finished ? { finished: true } : {}),
    }));
    const { rows: un } = await pool.query("SELECT rfid_number FROM lap_crossings WHERE moto_id = $1 AND rider_id IS NULL ORDER BY id", [motoId]);
    const unassigned = un.map((r) => String(r.rfid_number).replace(new RegExp(`-${i}$`), ""));
    const got: TimingOutcome = { status: m.status, results, leaderboard, ...(unassigned.length ? { unassigned } : {}) };
    if (process.env.TIMING_REPORT) console.log(`WEBSITE ${fx.name}\n${JSON.stringify(got)}\nKEYS ${JSON.stringify(Object.keys(board ?? {}))} ROW ${JSON.stringify((board?.leaderboard ?? [])[0] ?? null)}`);
    const want = fx.cloud ?? fx.expected;
    if (want) assert.deepEqual(got, { ...want, leaderboard: want.leaderboard ?? got.leaderboard });
  });
}
