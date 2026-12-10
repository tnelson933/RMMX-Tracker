/**
 * Desktop check-in follows the event's "Require transponder (or RFID tag #)
 * for check-in" setting and timing technology, like the website
 * (api-server/src/lib/checkinTagRequirement.test.ts); new events default to
 * the club's last technology, else RM TrackR.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-checkin-number-"));
process.env.SQLITE_FILE = path.join(dir, "test.db");

const { getDb } = await import("../db");
const { initDb } = await import("../db-init");
initDb();
const db = getDb();
const { default: checkinsRouter } = await import("./checkins");
const { clubDefaultTimingTechnology } = await import("../lib/checkin-tag-requirement");

const app = express();
app.use(express.json());
app.use((req, _res, next) => { (req as any).session = { userId: 1 }; next(); });
app.use(checkinsRouter);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

after(() => {
  server.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

db.prepare("INSERT INTO clubs (id, name) VALUES (1, 'Club')").run();
db.prepare("INSERT INTO users (id, club_id, email, password_hash) VALUES (1, 1, 'desk@local.test', 'x')").run();

let seq = 0;
function eventWithRider(tech: string, required: boolean) {
  const id = ++seq;
  db.prepare("INSERT INTO events (id, club_id, name, date, state, status, timing_technology, require_transponder) VALUES (?, 1, 'E', '2027-01-01', 'UT', 'race_day', ?, ?)")
    .run(id, tech, required ? 1 : 0);
  db.prepare("INSERT INTO riders (id, first_name, last_name) VALUES (?, 'Sam', 'Rider')").run(id);
  db.prepare("INSERT INTO registrations (event_id, rider_id, race_class) VALUES (?, ?, '250 B')").run(id, id);
  return id;
}
const checkIn = async (eventId: number, body: Record<string, unknown>) => {
  const res = await fetch(`${base}/events/${eventId}/checkins`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() as any };
};

test("offline: RM TrackR event refuses until the rider has a transponder number", async () => {
  const id = eventWithRider("active_transponder", true);
  const refused = await checkIn(id, { riderId: id });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.missing, "transponder");
  assert.match(refused.json.error, /Sam Rider can't be checked in yet/);
  db.prepare("UPDATE registrations SET mylaps_transponder_number = 'a1b2' WHERE event_id = ?").run(id);
  assert.equal((await checkIn(id, { riderId: id })).status, 200);
});

test("offline: RFID event accepts the sticker entered with the check-in; setting off never refuses", async () => {
  const id = eventWithRider("rfid", true);
  assert.equal((await checkIn(id, { riderId: id })).json.missing, "rfid");
  assert.equal((await checkIn(id, { riderId: id, rfidNumber: "E200-1" })).status, 200);
  const off = eventWithRider("rfid", false);
  assert.equal((await checkIn(off, { riderId: off })).status, 200);
});

test("offline: both technologies take either number", async () => {
  const id = eventWithRider("both", true);
  assert.equal((await checkIn(id, { riderId: id })).json.missing, "either");
  db.prepare("UPDATE riders SET mylaps_transponder_id = 'beef' WHERE id = ?").run(id);
  assert.equal((await checkIn(id, { riderId: id })).status, 200);
});

test("offline default technology: RM TrackR first, then the club's most recent event's", () => {
  assert.equal(clubDefaultTimingTechnology(db, 99), "active_transponder");
  db.prepare("INSERT INTO events (id, club_id, name, date, state, timing_technology, created_at) VALUES (500, 1, 'Latest', '2027-03-01', 'UT', 'both', '2099-01-01 00:00:00')").run();
  assert.equal(clubDefaultTimingTechnology(db, 1), "both");
});
