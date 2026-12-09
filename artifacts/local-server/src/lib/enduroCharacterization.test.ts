/**
 * Characterization: the desktop's enduro time-check penalties and test
 * positions (lib/enduroScoring.ts) on the shared fixtures, against a real
 * SQLite file. The website's side is api-server/src/lib/enduroCharacterization.test.ts.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENDURO_FIXTURES, ENDURO_PENALTY_CASES } from "@workspace/race-day-engine/enduro-fixtures";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-enduro-char-"));
process.env.SQLITE_FILE = path.join(dir, "test.db");

const { getDb } = await import("../db");
const { initDb } = await import("../db-init");
initDb();
const db = getDb();
const { computeEnduroPenalty, fetchEnduroPenaltyMap, rerankEnduroTest, recomputeEnduroPositionsForEvent } =
  await import("./enduroScoring");

after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const RIDER = 1000;
const SLOT = 100;

for (const c of ENDURO_PENALTY_CASES) {
  test(`desktop computeEnduroPenalty: ${c.name}`, () => {
    assert.deepEqual(computeEnduroPenalty(new Date(c.arrival), c.target, c.config), c.expected);
  });
}

db.prepare("INSERT INTO clubs (id, name) VALUES (?, 'Enduro char club')").run(1);

let n = 0;
for (const fx of ENDURO_FIXTURES) {
  const i = ++n;
  test(`desktop: ${fx.name}`, () => {
    const eventId = 100 + i;
    let next = i * SLOT;
    const id = () => next++;
    db.prepare("INSERT INTO events (id, club_id, name, date, race_style, enduro_penalty_config) VALUES (?, 1, 'Enduro char', '2026-11-30', 'enduro', ?)")
      .run(eventId, fx.config ? JSON.stringify(fx.config) : null);
    const riders = new Set([
      ...fx.results.map((r) => r.rider),
      ...fx.arrivals.map((a) => a.rider),
      ...(fx.registrations ?? []).map((r) => r.rider),
      ...(fx.checkins ?? []).map((r) => r.rider),
    ]);
    for (const r of riders) {
      db.prepare("INSERT OR IGNORE INTO riders (id, first_name, last_name) VALUES (?, 'E', ?)").run(RIDER + r, String(r));
    }
    for (const reg of fx.registrations ?? []) {
      db.prepare("INSERT INTO registrations (id, event_id, rider_id, race_class, status) VALUES (?, ?, ?, ?, ?)")
        .run(id(), eventId, RIDER + reg.rider, reg.raceClass, reg.status ?? "confirmed");
    }
    for (const c of fx.checkins ?? []) {
      db.prepare("INSERT INTO checkins (id, event_id, rider_id, race_class, checked_in) VALUES (?, ?, ?, ?, ?)")
        .run(id(), eventId, RIDER + c.rider, c.raceClass, c.checkedIn ? 1 : 0);
    }
    const checkIds = new Map<string, number>();
    for (const c of fx.checks) {
      const cid = id();
      checkIds.set(c.key, cid);
      db.prepare("INSERT INTO enduro_time_checks (id, event_id, check_number, name, targets) VALUES (?, ?, ?, ?, ?)")
        .run(cid, eventId, c.checkNumber, c.key, JSON.stringify(c.targets));
    }
    for (const a of fx.arrivals) {
      // ISO UTC text, as routes/enduro.ts and routes/timing.ts store it.
      db.prepare("INSERT INTO enduro_checkpoint_arrivals (id, event_id, time_check_id, rider_id, arrival_time) VALUES (?, ?, ?, ?, ?)")
        .run(id(), eventId, checkIds.get(a.check), RIDER + a.rider, new Date(a.at).toISOString());
    }
    const motoIds = new Map<string, number>();
    for (const t of fx.tests) {
      const mid = id();
      motoIds.set(t.key, mid);
      db.prepare("INSERT INTO motos (id, event_id, name, type, race_class, moto_number, status, lap_count) VALUES (?, ?, ?, 'enduro_test', 'All Classes', ?, 'completed', ?)")
        .run(mid, eventId, t.key, t.motoNumber, t.lapCount);
    }
    const resultIds = new Map<string, number>();
    for (const r of fx.results) {
      const rid = id();
      resultIds.set(r.key, rid);
      db.prepare(
        `INSERT INTO race_results (id, event_id, moto_id, rider_id, race_class, position, lap_times, dnf, dns)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(rid, eventId, motoIds.get(r.test), RIDER + r.rider, r.raceClass, r.stored, JSON.stringify(r.laps), r.dnf ? 1 : 0, r.dns ? 1 : 0);
    }
    const want = fx.desktop ?? fx.expected!;

    const penalties: Record<number, { penaltySeconds: number; disqualified: boolean }> = {};
    for (const [riderId, v] of fetchEnduroPenaltyMap(eventId)) {
      penalties[riderId - RIDER] = { penaltySeconds: v.penaltySeconds, disqualified: v.disqualified };
    }
    assert.deepEqual(penalties, want.penalties, "penalty map");

    const positions = () => {
      const got: Record<string, number> = {};
      for (const [key, rid] of resultIds) {
        got[key] = (db.prepare("SELECT position FROM race_results WHERE id = ?").get(rid) as { position: number }).position;
      }
      return got;
    };
    recomputeEnduroPositionsForEvent(eventId);
    assert.deepEqual(positions(), want.positions, "positions after recomputeEnduroPositionsForEvent");

    // rerankEnduroTest without a map fetches the penalties itself.
    for (const r of fx.results) db.prepare("UPDATE race_results SET position = ? WHERE id = ?").run(r.stored, resultIds.get(r.key));
    for (const mid of motoIds.values()) rerankEnduroTest(mid);
    assert.deepEqual(positions(), want.positions, "positions after rerankEnduroTest");
  });
}
