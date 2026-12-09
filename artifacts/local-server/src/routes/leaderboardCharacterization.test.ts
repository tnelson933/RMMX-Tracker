/**
 * Characterization: the desktop's live leaderboard order (stored results plus
 * processCrossing, then buildLeaderboard) on the shared fixtures, against a
 * real SQLite file. The website's side is
 * api-server/src/lib/leaderboardCharacterization.test.ts.
 * LEADERBOARD_REPORT=1 prints each race's outcome.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LEADERBOARD_FIXTURES, type LeaderboardOutcome } from "@workspace/race-day-engine/leaderboard-fixtures";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-leaderboard-char-"));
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

const RIDER = 3000;
const RESULT = 5000;

let n = 0;
for (const fx of LEADERBOARD_FIXTURES) {
  const i = ++n;
  test(`desktop: ${fx.name}`, () => {
    const START = Date.now() - 3 * 60 * 60_000;
    const eventId = 300 + i;
    const motoId = 3000 + i;
    const riderBase = RIDER + i * 100;
    const resultBase = RESULT + i * 100;
    db.prepare("INSERT INTO clubs (id, name) VALUES (?, 'Leaderboard club')").run(eventId);
    db.prepare("INSERT INTO events (id, club_id, name, date, race_style, status) VALUES (?, ?, 'Leaderboard', '2026-12-09', ?, 'in_progress')")
      .run(eventId, eventId, fx.raceStyle ?? "motocross");
    const lineup: unknown[] = [];
    for (const r of fx.riders) {
      const riderId = riderBase + r.rider;
      db.prepare("INSERT INTO riders (id, first_name, last_name) VALUES (?, 'R', ?)").run(riderId, String(r.rider));
      db.prepare("INSERT INTO registrations (event_id, rider_id, race_class) VALUES (?, ?, 'Pro')").run(eventId, riderId);
      db.prepare("INSERT INTO rfid_assignments (rider_id, event_id, rfid_number) VALUES (?, ?, ?)").run(riderId, eventId, `${r.tag}-L${i}`);
      if (r.inLineup !== false) lineup.push({ position: lineup.length + 1, riderId, riderName: `R ${r.rider}`, bibNumber: String(r.rider), rfidNumber: `${r.tag}-L${i}` });
    }
    db.prepare(
      `INSERT INTO motos (id, event_id, name, type, race_class, status, moto_number, lineup, lap_count, started_at)
       VALUES (?, ?, 'Race', ?, 'Pro', 'in_progress', 1, ?, ?, ?)`,
    ).run(motoId, eventId, fx.moto.type ?? "heat", JSON.stringify(lineup), fx.moto.lapCount ?? null, new Date(START).toISOString());
    for (const res of fx.results ?? []) {
      db.prepare(
        `INSERT INTO race_results (id, event_id, moto_id, rider_id, race_class, position, lap_times, total_time, dnf, dns)
         VALUES (?, ?, ?, ?, 'Pro', ?, ?, NULL, ?, ?)`,
      ).run(resultBase + res.row, eventId, motoId, riderBase + res.rider, res.position, JSON.stringify(res.laps), res.dnf ? 1 : 0, res.dns ? 1 : 0);
    }

    for (const read of fx.reads) {
      timing.processCrossing({ rfidNumber: `${read.tag}-L${i}`, motoId, crossingTime: new Date(START + read.atMs) });
    }

    const riderOf = (id: number | null | undefined) => (id == null ? null : id - riderBase);
    const board = timing.buildLeaderboard(motoId) as any;
    const got: LeaderboardOutcome = {
      rows: (board?.leaderboard ?? []).map((r: any) => ({
        rider: riderOf(r.riderId), position: r.position ?? null, laps: r.laps, gap: r.gap, bestLapMs: r.bestLapMs ?? null,
        ...(r.dnf ? { dnf: true } : {}), ...(r.dns ? { dns: true } : {}),
      })),
      fastestLapRider: riderOf(board?.analytics?.fastestLap?.riderId),
    };
    if (process.env.LEADERBOARD_REPORT) console.log(`DESKTOP ${fx.name}\n${JSON.stringify(got)}`);
    const want = fx.desktop ?? fx.expected;
    if (want) assert.deepEqual(got, want);
  });
}
