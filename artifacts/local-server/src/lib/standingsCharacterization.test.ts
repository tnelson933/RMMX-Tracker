/**
 * Characterization: the desktop's series standings (lib/series-standings.ts
 * computeSeriesStandings) on the shared fixtures, against a real SQLite file.
 * The website's side is api-server/src/lib/standingsCharacterization.test.ts.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { STANDINGS_FIXTURES, type StandingsAnswer } from "@workspace/race-day-engine/standings-fixtures";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-standings-char-"));
process.env.SQLITE_FILE = path.join(dir, "test.db");

const { getDb } = await import("../db");
const { initDb } = await import("../db-init");
initDb();
const db = getDb();
const { computeSeriesStandings } = await import("./series-standings");

after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

let n = 0;
for (const fx of STANDINGS_FIXTURES) {
  const i = ++n;
  test(`desktop: ${fx.name}`, () => {
    const clubId = 100 + i * 2;
    const otherClubId = clubId + 1;
    const seriesId = 100 + i;
    const otherSeriesId = 600 + i;
    const riderBase = 1000 + i * 20;
    for (const id of [clubId, otherClubId]) {
      db.prepare("INSERT INTO clubs (id, name) VALUES (?, 'Char club')").run(id);
    }
    let tableId: number | null = null;
    if (fx.table) {
      tableId = 100 + i;
      db.prepare("INSERT INTO points_tables (id, club_id, name, scoring_method, points_scale, scoring_formula, main_event_only) VALUES (?, ?, 'Char', ?, ?, ?, ?)")
        .run(tableId, clubId, fx.table.method, JSON.stringify(fx.table.scale ?? []), fx.table.formula ?? null, fx.table.mainEventOnly ? 1 : 0);
    }
    const eventIds = new Map<string, number>();
    for (const [j, e] of fx.events.entries()) {
      const id = 100 + i * 10 + j;
      eventIds.set(e.key, id);
      const map: Record<string, number[]> = {};
      for (const [cls, which] of Object.entries(e.classSeries ?? {})) map[cls] = which.map(w => (w === "this" ? seriesId : otherSeriesId));
      db.prepare("INSERT INTO events (id, club_id, name, date, race_class_series_map) VALUES (?, ?, ?, ?, ?)")
        .run(id, e.otherClub ? otherClubId : clubId, `Event ${e.key}`, e.date, JSON.stringify(map));
    }
    const listed = fx.events.filter(e => e.listed !== false).map(e => eventIds.get(e.key)!);
    db.prepare("INSERT INTO series (id, club_id, name, scoring_table_id, event_ids) VALUES (?, ?, 'Char', ?, ?)")
      .run(seriesId, clubId, tableId, JSON.stringify(listed));
    for (const r of new Set(fx.results.map(r => r.rider))) {
      db.prepare("INSERT INTO riders (id, first_name, last_name) VALUES (?, 'R', ?)").run(riderBase + r, String(r));
    }
    const motoIds = new Map<string, number>();
    const motoClass = new Map<string, string>();
    for (const [j, m] of fx.motos.entries()) {
      const id = i * 40 + j;
      motoIds.set(m.key, id);
      motoClass.set(m.key, m.raceClass ?? "Pro");
      db.prepare("INSERT INTO motos (id, event_id, name, type, race_class, moto_number, status, results_finalized_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, eventIds.get(m.event), m.key, m.type ?? "heat", m.raceClass ?? "Pro", m.motoNumber, m.status ?? "completed", m.finalized ? "2026-12-01T00:00:00.000Z" : null);
    }
    const eventOfMoto = new Map(fx.motos.map(m => [m.key, eventIds.get(m.event)!]));
    for (const r of fx.results) {
      db.prepare(
        `INSERT INTO race_results (event_id, moto_id, rider_id, race_class, position, points, dnf, dns)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(eventOfMoto.get(r.moto), motoIds.get(r.moto), riderBase + r.rider, r.raceClass ?? motoClass.get(r.moto), r.position, r.points ?? null, r.dnf ? 1 : 0, r.dns ? 1 : 0);
    }

    const series = db.prepare("SELECT id, club_id, event_ids, scoring_table_id FROM series WHERE id = ?").get(seriesId) as {
      id: number; club_id: number; event_ids: string | null; scoring_table_id: number | null;
    };
    const { standings, eventIds: rounds } = computeSeriesStandings(series);

    const keyOf = new Map([...eventIds].map(([k, id]) => [id, k]));
    const got: StandingsAnswer = { rounds: rounds.map(id => keyOf.get(id) ?? `?${id}`), classes: {} };
    for (const row of standings) {
      const cls = (got.classes[row.raceClass] ??= { official: row.official, lowerIsBetter: row.lowerIsBetter, rows: [] });
      cls.rows.push({
        rider: row.riderId - riderBase,
        position: row.position,
        total: row.totalScore,
        entered: row.eventsEntered,
        motos: row.events.map((e: { motos: number[] }) => e.motos),
      });
    }
    assert.deepEqual(got, fx.desktop ?? fx.expected);
  });
}
