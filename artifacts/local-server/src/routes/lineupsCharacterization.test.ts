/**
 * Characterization: the desktop's race lineups (generate-lineups, one race's
 * generate-lineup, advance-to-main) on the shared fixtures, through the real
 * motos router against a real SQLite file. The website's side is
 * api-server/src/lib/lineupsCharacterization.test.ts. LINEUPS_REPORT=1 prints
 * each outcome.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { LINEUP_FIXTURES, LINEUP_PINS, type LineupOutcome } from "@workspace/race-day-engine/lineups-fixtures";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-lineups-char-"));
process.env.SQLITE_FILE = path.join(dir, "test.db");

const { getDb } = await import("../db");
const { initDb } = await import("../db-init");
initDb();
const db = getDb();
const { default: motosRouter } = await import("./motos");

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  (req as any).session = { userId: 1 };
  res.locals.staffClubId = Number(req.headers["x-club"]);
  next();
});
app.use(motosRouter);
const server = app.listen(0);
const port = (server.address() as AddressInfo).port;

after(() => {
  server.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const RACE_DAY = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);

let n = 0;
for (const fx of LINEUP_FIXTURES) {
  const i = ++n;
  test(`desktop: ${fx.name}`, async () => {
    const eventId = 300 + i;
    const riderBase = 3000 + i * 100;
    const riderId = (r: number) => riderBase + r;
    db.prepare("INSERT INTO clubs (id, name) VALUES (?, 'Lineup club')").run(eventId);
    if (fx.supercross) db.prepare("INSERT INTO points_tables (id, club_id, name, main_event_only) VALUES (?, ?, 'SX', 1)").run(eventId, eventId);
    db.prepare("INSERT INTO events (id, club_id, name, date, race_style, status, scoring_table_id) VALUES (?, ?, 'Lineups', ?, ?, 'in_progress', ?)")
      .run(eventId, eventId, RACE_DAY, fx.raceStyle ?? "motocross", fx.supercross ? eventId : null);
    const earlierId = eventId + 50;
    if (fx.earlierEvent) {
      db.prepare("INSERT INTO events (id, club_id, name, date, race_style, status) VALUES (?, ?, 'Earlier', '2026-10-01', 'motocross', 'completed')").run(earlierId, eventId);
      db.prepare("INSERT INTO motos (id, event_id, name, type, race_class, status, moto_number) VALUES (?, ?, '250 Moto', 'moto', '250', 'completed', 1)").run(earlierId * 100, earlierId);
    }
    if (fx.series) db.prepare("INSERT INTO series (id, club_id, name) VALUES (?, ?, 'Series')").run(eventId, eventId);
    let k = 0;
    for (const r of fx.riders) {
      const id = riderId(r.rider);
      const created = `2026-11-01 12:00:${String(++k).padStart(2, "0")}`;
      db.prepare("INSERT OR IGNORE INTO riders (id, first_name, last_name) VALUES (?, 'R', ?)").run(id, String(r.rider));
      db.prepare("INSERT INTO registrations (event_id, rider_id, race_class, created_at) VALUES (?, ?, ?, ?)").run(eventId, id, r.raceClass, created);
      db.prepare("INSERT INTO checkins (event_id, rider_id, race_class, bib_number, checked_in) VALUES (?, ?, ?, ?, ?)")
        .run(eventId, id, r.raceClass, String(r.rider), r.checkedIn !== false ? 1 : 0);
    }
    for (const e of fx.earlierEvent ?? []) {
      db.prepare("INSERT OR IGNORE INTO riders (id, first_name, last_name) VALUES (?, 'R', ?)").run(riderId(e.rider), String(e.rider));
      db.prepare("INSERT INTO race_results (moto_id, event_id, rider_id, position, points, race_class, lap_times) VALUES (?, ?, ?, ?, ?, ?, '[]')").run(earlierId * 100, earlierId, riderId(e.rider), e.position, e.points, e.raceClass);
    }
    for (const sp of fx.series ?? []) {
      db.prepare("INSERT INTO series_points (series_id, rider_id, race_class, total_points) VALUES (?, ?, ?, ?)").run(eventId, riderId(sp.rider), sp.raceClass, sp.points);
    }
    const motoIds = new Map<string, number>();
    let m = 0;
    for (const mo of fx.motos ?? []) {
      const id = eventId * 10 + ++m;
      motoIds.set(mo.key, id);
      const lineup = (mo.lineup ?? []).map((r, p) => ({ position: p + 1, riderId: riderId(r), riderName: `R ${r}`, bibNumber: String(r) }));
      db.prepare(
        `INSERT INTO motos (id, event_id, name, type, race_class, status, moto_number, lineup, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, eventId, mo.name, mo.type, mo.raceClass, mo.status, mo.motoNumber, JSON.stringify(lineup), mo.status === "completed" ? new Date(Date.now() - 3600_000).toISOString() : null);
      for (const [p, r] of (mo.results ?? []).entries()) {
        db.prepare("INSERT INTO race_results (moto_id, event_id, rider_id, position, race_class, lap_times) VALUES (?, ?, ?, ?, ?, '[]')")
          .run(id, eventId, riderId(r), p + 1, mo.raceClass);
      }
    }

    const a = fx.action;
    const url = a.kind === "generate-lineups" ? `/events/${eventId}/generate-lineups`
      : a.kind === "generate-lineup" ? `/events/${eventId}/motos/${motoIds.get(a.moto)}/generate-lineup`
      : `/events/${eventId}/advance-to-main`;
    const resp = await fetch(`http://127.0.0.1:${port}${url}`, {
      method: "POST", headers: { "content-type": "application/json", "x-club": String(eventId) }, body: JSON.stringify({
        ...a.body,
        ...(a.body.seedEventId === "earlier" ? { seedEventId: earlierId } : {}),
        ...(a.body.seriesId === "series" ? { seriesId: eventId } : {}),
      }),
    });
    const body = await resp.text();

    const rows = db.prepare("SELECT name, type, race_class, status, lineup FROM motos WHERE event_id = ? ORDER BY moto_number, id").all(eventId) as any[];
    const got: LineupOutcome = {
      status: resp.status,
      motos: rows.map((r) => ({
        name: r.name, type: r.type, raceClass: r.race_class, status: r.status,
        lineup: (JSON.parse(r.lineup || "[]") as Array<{ riderId: number }>).map((e) => e.riderId - riderBase),
      })),
    };
    if (process.env.LINEUPS_REPORT) console.log(`DESKTOP ${fx.name}\n${JSON.stringify(got)}\n${resp.status >= 400 ? body : ""}`);
    const pin = LINEUP_PINS[fx.name];
    const want = fx.desktop ?? fx.expected ?? pin?.desktop ?? pin?.expected;
    if (want) assert.deepEqual(got, want);
  });
}
