/**
 * Characterization: the desktop's race points (routes/results.ts
 * scoreMotoPoints) on the shared fixtures, against a real SQLite file. The
 * website's side is api-server/src/lib/pointsCharacterization.test.ts.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { POINTS_FIXTURES } from "@workspace/race-day-engine/points-fixtures";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-points-char-"));
process.env.SQLITE_FILE = path.join(dir, "test.db");

const { getDb } = await import("../db");
const { initDb } = await import("../db-init");
initDb();
const db = getDb();
const { scoreMotoPoints } = await import("./results");

after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

let n = 0;
for (const fx of POINTS_FIXTURES) {
  const i = ++n;
  test(`desktop: ${fx.name}`, () => {
    const eventId = 100 + i;
    const clubId = 100 + i;
    db.prepare("INSERT INTO clubs (id, name, auto_dnf_enabled, auto_dnf_threshold) VALUES (?, 'Char club', ?, ?)")
      .run(clubId, fx.autoDnf?.enabled ? 1 : 0, fx.autoDnf?.threshold ?? 75);
    let tableId: number | null = null;
    if (fx.table) {
      tableId = 100 + i;
      db.prepare("INSERT INTO points_tables (id, club_id, name, scoring_method, points_scale, scoring_formula, main_event_only) VALUES (?, ?, 'Char', ?, ?, ?, ?)")
        .run(tableId, clubId, fx.table.method, JSON.stringify(fx.table.scale ?? []), fx.table.formula ?? null, fx.table.mainEventOnly ? 1 : 0);
    }
    db.prepare("INSERT INTO events (id, club_id, name, date, scoring_table_id, race_style) VALUES (?, ?, 'Char', '2026-11-30', ?, ?)")
      .run(eventId, clubId, tableId, fx.raceStyle ?? "motocross");
    for (const r of new Set(fx.results.map(r => r.rider))) {
      db.prepare("INSERT OR IGNORE INTO riders (id, first_name, last_name) VALUES (?, 'R', ?)").run(1000 + r, String(r));
    }
    for (const reg of fx.registrations ?? []) {
      db.prepare("INSERT INTO registrations (event_id, rider_id, race_class) VALUES (?, ?, ?)").run(eventId, 1000 + reg.rider, reg.raceClass);
    }
    const motoIds = new Map<string, number>();
    for (const [j, m] of fx.motos.entries()) {
      const id = i * 10 + j;
      motoIds.set(m.key, id);
      db.prepare("INSERT INTO motos (id, event_id, name, type, race_class, moto_number, status, lap_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, eventId, m.key, m.type, m.raceClass ?? "Pro", m.motoNumber, m.status ?? "completed", m.lapCount ?? null);
    }
    const resultIds = new Map<string, number>();
    for (const r of fx.results) {
      const info = db.prepare(
        `INSERT INTO race_results (event_id, moto_id, rider_id, race_class, position, lap_times, points, dnf, dns)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(eventId, motoIds.get(r.moto), 1000 + r.rider, r.raceClass ?? "Pro", r.position, JSON.stringify(r.laps ?? []), r.points ?? null, r.dnf ? 1 : 0, r.dns ? 1 : 0);
      resultIds.set(r.key, Number(info.lastInsertRowid));
    }

    scoreMotoPoints(motoIds.get(fx.score)!);

    const got: Record<string, number | null> = {};
    for (const [key, id] of resultIds) {
      got[key] = (db.prepare("SELECT points FROM race_results WHERE id = ?").get(id) as { points: number | null }).points;
    }
    assert.deepEqual(got, fx.desktop ?? fx.expected);
  });
}
