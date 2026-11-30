/**
 * Characterization: the desktop's live timing (processCrossing, the race clock,
 * buildLeaderboard) on the shared fixtures, against a real SQLite file. The
 * website's side is api-server/src/lib/timingCharacterization.test.ts.
 * TIMING_REPORT=1 prints each race's outcome instead of only asserting.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TIMING_FIXTURES, type TimingOutcome } from "@workspace/race-day-engine/timing-fixtures";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-timing-char-"));
process.env.SQLITE_FILE = path.join(dir, "test.db");

const { getDb } = await import("../db");
const { initDb } = await import("../db-init");
initDb();
const db = getDb();
const timing = await import("./timing");

after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const RIDER = 2000;
// A timed race starts now, so another server's race clock on the same database
// (it closes any running timed race whose time is up) can't reach it mid-test;
// its reads stay under the 5-minute future limit. Other races start 3 hours ago.
const startFor = (timed: boolean) => (timed ? Date.now() : Date.now() - 3 * 60 * 60_000);

let n = 0;
for (const fx of TIMING_FIXTURES) {
  const i = ++n;
  test(`desktop: ${fx.name}`, () => {
    const START = startFor(fx.moto.timeLimitMs != null);
    const eventId = 200 + i;
    const motoId = 2000 + i;
    db.prepare("INSERT INTO clubs (id, name) VALUES (?, 'Timing club')").run(eventId);
    db.prepare("INSERT INTO events (id, club_id, name, date, race_style, min_lap_ms, status) VALUES (?, ?, 'Timing', '2026-11-30', ?, ?, 'in_progress')")
      .run(eventId, eventId, fx.raceStyle ?? "motocross", fx.minLapMs ?? null);
    const lineup: unknown[] = [];
    for (const r of fx.riders) {
      const riderId = RIDER + i * 100 + r.rider;
      db.prepare("INSERT INTO riders (id, first_name, last_name) VALUES (?, 'R', ?)").run(riderId, String(r.rider));
      db.prepare("INSERT INTO registrations (event_id, rider_id, race_class) VALUES (?, ?, ?)").run(eventId, riderId, r.raceClass ?? "Pro");
      // A tag assigned elsewhere is on another event of the club (id + 50).
      if (r.assignedElsewhere) db.prepare("INSERT OR IGNORE INTO events (id, club_id, name, date) VALUES (?, ?, 'Other', '2026-11-01')").run(eventId + 50, eventId);
      db.prepare("INSERT INTO rfid_assignments (rider_id, event_id, rfid_number) VALUES (?, ?, ?)").run(riderId, r.assignedElsewhere ? eventId + 50 : eventId, `${r.tag}-${i}`);
      if (r.bib) db.prepare("INSERT INTO checkins (event_id, rider_id, race_class, bib_number, checked_in) VALUES (?, ?, ?, ?, 1)").run(eventId, riderId, r.raceClass ?? "Pro", r.bib);
      if (r.inLineup !== false) lineup.push({ position: lineup.length + 1, riderId, riderName: `R ${r.rider}`, bibNumber: String(r.rider), rfidNumber: `${r.tag}-${i}` });
    }
    db.prepare(
      `INSERT INTO motos (id, event_id, name, type, race_class, status, moto_number, lineup, lap_count, time_limit_ms, plus_laps, started_at)
       VALUES (?, ?, 'Race', ?, 'Pro', 'in_progress', 1, ?, ?, ?, ?, ?)`,
    ).run(motoId, eventId, fx.moto.type ?? "heat", JSON.stringify(lineup), fx.moto.lapCount ?? null, fx.moto.timeLimitMs ?? null, fx.moto.plusLaps ?? null, new Date(START).toISOString());

    for (const read of fx.reads) {
      try {
        timing.processCrossing({ rfidNumber: read.raw ? read.tag : `${read.tag.trimEnd()}-${i}${read.tag.slice(read.tag.trimEnd().length)}`, motoId, crossingTime: new Date(START + read.atMs) });
      } catch (err) {
        // A refused read is part of the outcome (nothing stored).
        if (process.env.TIMING_REPORT) console.log(`  read ${read.tag}@${read.atMs} refused: ${(err as Error).message}`);
      }
    }
    if (fx.clockAtMs != null) {
      // The race clock's two steps for this race only: drop the flag at start + limit, then close if everyone is in.
      if (fx.moto.timeLimitMs != null && START + fx.moto.timeLimitMs <= START + fx.clockAtMs) {
        db.prepare("UPDATE motos SET time_expired_at = ? WHERE id = ?").run(new Date(START + fx.moto.timeLimitMs).toISOString(), motoId);
      }
      timing.completeTimedMotoIfFinished(motoId, START + fx.clockAtMs);
    }

    const riderOf = (id: number) => id - RIDER - i * 100;
    const status = (db.prepare("SELECT status FROM motos WHERE id = ?").get(motoId) as { status: string }).status;
    const results = (db.prepare("SELECT rider_id, position, lap_times, dnf FROM race_results WHERE moto_id = ? ORDER BY position, id").all(motoId) as any[])
      .map((r) => ({ rider: riderOf(r.rider_id), position: r.position, laps: JSON.parse(r.lap_times || "[]"), ...(r.dnf === 1 ? { dnf: true } : {}) }));
    const board = timing.buildLeaderboard(motoId) as any;
    const leaderboard = (board?.leaderboard ?? []).map((r: any) => ({
      rider: riderOf(r.riderId), laps: r.lapsCompleted ?? r.laps ?? r.lapCount, ...(r.finished ? { finished: true } : {}),
    }));
    const unassigned = (db.prepare("SELECT rfid_number FROM lap_crossings WHERE moto_id = ? AND rider_id IS NULL ORDER BY id").all(motoId) as any[]).map((r) => String(r.rfid_number).replace(new RegExp(`-${i}$`), ""));
    const got: TimingOutcome = { status, results, leaderboard, ...(unassigned.length ? { unassigned } : {}) };
    if (process.env.TIMING_REPORT) console.log(`DESKTOP ${fx.name}\n${JSON.stringify(got)}\nKEYS ${JSON.stringify(Object.keys(board ?? {}))} ROW ${JSON.stringify((board?.leaderboard ?? [])[0] ?? null)}`);
    const want = fx.desktop ?? fx.expected;
    if (want) assert.deepEqual(got, { ...want, leaderboard: want.leaderboard ?? got.leaderboard });
  });
}
