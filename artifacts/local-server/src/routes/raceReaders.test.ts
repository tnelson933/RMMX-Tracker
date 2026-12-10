/**
 * Enduro "Activate readers" on the desktop: the same refusals and reply shape as
 * the website (api-server/src/lib/enduroReaders.test.ts). The desktop reads from
 * its readers all the time, so here the button only records that they're on.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-race-readers-"));
process.env.SQLITE_FILE = path.join(dir, "test.db");

const { getDb } = await import("../db");
const { initDb } = await import("../db-init");
initDb();
const db = getDb();
const { default: enduroRouter } = await import("./enduro");

const app = express();
app.use(express.json());
app.use((req, _res, next) => { (req as any).session = { userId: 1 }; next(); });
app.use(enduroRouter);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

after(() => {
  server.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

db.prepare("INSERT INTO clubs (id, name) VALUES (1, 'Club')").run();
const event = (id: number, style: string, status: string) =>
  db.prepare("INSERT INTO events (id, club_id, name, date, state, status, race_style) VALUES (?, 1, 'Enduro', '2027-01-01', 'UT', ?, ?)").run(id, status, style);
event(1, "enduro", "race_day");
event(2, "motocross", "race_day");
event(3, "enduro", "draft");
event(4, "enduro", "race_day");
for (const id of [1, 3]) db.prepare("INSERT INTO event_reader_assignments (event_id, reader_id, role) VALUES (?, 7, 'time_check')").run(id);

const call = async (method: string, p: string) => {
  const res = await fetch(base + p, { method });
  return { status: res.status, json: await res.json() as any };
};

test("offline: activate is refused for a non-enduro, an event not on Race Day, or no readers placed", async () => {
  assert.equal((await call("POST", "/events/2/race-readers/activate")).status, 409);
  assert.equal((await call("POST", "/events/3/race-readers/activate")).status, 409);
  const bare = await call("POST", "/events/4/race-readers/activate");
  assert.equal(bare.status, 409);
  assert.match(bare.json.error, /Course Map/);
});

test("offline: activate keeps its first time until deactivate", async () => {
  assert.deepEqual((await call("GET", "/events/1/race-readers")).json, { active: false, activatedAt: null, readers: [] });
  const on = await call("POST", "/events/1/race-readers/activate");
  assert.equal(on.status, 200);
  assert.equal(on.json.active, true);
  assert.ok(on.json.activatedAt);
  assert.equal((await call("POST", "/events/1/race-readers/activate")).json.activatedAt, on.json.activatedAt);
  const off = await call("POST", "/events/1/race-readers/deactivate");
  assert.deepEqual(off.json, { active: false, activatedAt: null, readers: [] });
});
