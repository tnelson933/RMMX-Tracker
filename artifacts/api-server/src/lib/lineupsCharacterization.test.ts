/**
 * Characterization: the website's race lineups (generate-lineups, one race's
 * generate-lineup, advance-to-main) on the shared fixtures, through the real
 * motos router against a real Postgres. The desktop's side is
 * local-server/src/routes/lineupsCharacterization.test.ts. Needs DATABASE_URL
 * (only ids 992000-992999 are used and cleaned up). LINEUPS_REPORT=1 prints
 * each outcome.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { pool } from "@workspace/db";
import { LINEUP_FIXTURES, LINEUP_PINS, type LineupOutcome } from "@workspace/race-day-engine/lineups-fixtures";

const { default: motosRouter } = await import("../routes/motos");

const BASE = 992000;
const TOP = 992999;

async function cleanup() {
  const r = [BASE, TOP];
  await pool.query("DELETE FROM lap_crossings WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM race_results WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM checkins WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM registrations WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM motos WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM events WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM series_points WHERE series_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM series WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM points_tables WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM riders WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM clubs WHERE id BETWEEN $1 AND $2", r);
}

await cleanup();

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

after(async () => { server.close(); await cleanup(); await pool.end(); });

// A future race day, so the website's "race date has passed" guard doesn't refuse.
const RACE_DAY = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);

let n = 0;
for (const fx of LINEUP_FIXTURES) {
  const i = ++n;
  test(`website: ${fx.name}`, async () => {
    const eventId = BASE + i;
    const riderBase = BASE + 100 + i * 30;
    const riderId = (r: number) => riderBase + r;
    await pool.query("INSERT INTO clubs (id, name, state) VALUES ($1, 'Lineup club', 'UT')", [eventId]);
    if (fx.supercross) {
      await pool.query("INSERT INTO points_tables (id, club_id, name, main_event_only) VALUES ($1, $1, 'SX', true)", [eventId]);
    }
    await pool.query(
      "INSERT INTO events (id, club_id, name, date, state, race_style, status, scoring_table_id) VALUES ($1, $1, 'Lineups', $2, 'UT', $4, 'in_progress', $3)",
      [eventId, RACE_DAY, fx.supercross ? eventId : null, fx.raceStyle ?? "motocross"],
    );
    const earlierId = eventId + 500;
    if (fx.earlierEvent) {
      await pool.query("INSERT INTO events (id, club_id, name, date, state, race_style, status) VALUES ($1, $2, 'Earlier', '2026-10-01', 'UT', 'motocross', 'completed')", [earlierId, eventId]);
      await pool.query("INSERT INTO motos (id, event_id, name, type, race_class, status, moto_number) VALUES ($1, $1, '250 Moto', 'moto', '250', 'completed', 1)", [earlierId]);
    }
    if (fx.series) {
      await pool.query("INSERT INTO series (id, club_id, name, season, event_ids) VALUES ($1, $1, 'Series', 2026, '{}')", [eventId]);
    }
    let k = 0;
    for (const r of fx.riders) {
      const id = riderId(r.rider);
      const created = new Date(Date.UTC(2026, 10, 1, 12, 0, ++k));
      await pool.query("INSERT INTO riders (id, first_name, last_name) VALUES ($1, 'R', $2) ON CONFLICT (id) DO NOTHING", [id, String(r.rider)]);
      await pool.query("INSERT INTO registrations (event_id, rider_id, race_class, created_at) VALUES ($1, $2, $3, $4)", [eventId, id, r.raceClass, created]);
      await pool.query(
        "INSERT INTO checkins (event_id, rider_id, race_class, bib_number, checked_in) VALUES ($1, $2, $3, $4, $5)",
        [eventId, id, r.raceClass, String(r.rider), r.checkedIn !== false],
      );
    }
    for (const e of fx.earlierEvent ?? []) {
      await pool.query("INSERT INTO riders (id, first_name, last_name) VALUES ($1, 'R', $2) ON CONFLICT (id) DO NOTHING", [riderId(e.rider), String(e.rider)]);
      await pool.query("INSERT INTO race_results (moto_id, event_id, rider_id, position, points, race_class, lap_times) VALUES ($1, $1, $2, $3, $4, $5, '[]')", [earlierId, riderId(e.rider), e.position, e.points, e.raceClass]);
    }
    for (const sp of fx.series ?? []) {
      await pool.query("INSERT INTO series_points (series_id, rider_id, race_class, total_points) VALUES ($1, $2, $3, $4)", [eventId, riderId(sp.rider), sp.raceClass, sp.points]);
    }
    const motoIds = new Map<string, number>();
    let m = 0;
    for (const mo of fx.motos ?? []) {
      const id = eventId * 10 + ++m - BASE * 9; // stays inside this event's id block
      motoIds.set(mo.key, id);
      const lineup = (mo.lineup ?? []).map((r, p) => ({ position: p + 1, riderId: riderId(r), riderName: `R ${r}`, bibNumber: String(r) }));
      await pool.query(
        `INSERT INTO motos (id, event_id, name, type, race_class, status, moto_number, lineup, completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, eventId, mo.name, mo.type, mo.raceClass, mo.status, mo.motoNumber, JSON.stringify(lineup), mo.status === "completed" ? new Date(Date.now() - 3600_000) : null],
      );
      for (const [p, r] of (mo.results ?? []).entries()) {
        await pool.query(
          "INSERT INTO race_results (moto_id, event_id, rider_id, position, race_class, lap_times) VALUES ($1, $2, $3, $4, $5, '[]')",
          [id, eventId, riderId(r), p + 1, mo.raceClass],
        );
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

    const { rows } = await pool.query("SELECT name, type, race_class, status, lineup FROM motos WHERE event_id = $1 ORDER BY moto_number, id", [eventId]);
    const got: LineupOutcome = {
      status: resp.status,
      motos: rows.map((r) => ({
        name: r.name, type: r.type, raceClass: r.race_class, status: r.status,
        lineup: ((r.lineup ?? []) as Array<{ riderId: number }>).map((e) => e.riderId - riderBase),
      })),
    };
    if (process.env.LINEUPS_REPORT) console.log(`WEBSITE ${fx.name}\n${JSON.stringify(got)}\n${resp.status >= 400 ? body : ""}`);
    const pin = LINEUP_PINS[fx.name];
    const want = fx.cloud ?? fx.expected ?? pin?.cloud ?? pin?.expected;
    if (want) assert.deepEqual(got, want);
  });
}
