/**
 * Enduro "Activate readers": the reader state shown under the button, and the
 * activate/deactivate routes against a real Postgres (needs DATABASE_URL; only
 * ids 997300-997399 are used and cleaned up).
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { pool } from "@workspace/db";
import { armCommand, readerState, armCommandForReader } from "./enduroReaders";
import type { ConnectorStatus } from "./connectorRelay";

const conn = (hardware: Partial<ConnectorStatus["hardware"]>): ConnectorStatus => ({
  readerId: 1, readerName: "Gate", readerType: "rfid", connectorVersion: "1.0.29", connectedAt: "2026-12-10T08:00:00Z",
  hardware: { kind: "impinj", connected: true, ready: true, detail: null, lastReadAt: "2026-12-10T09:00:00Z", readCount: 12, antennaIds: [1], ...hardware },
});
const rfid = { type: "rfid", connection: null, lastSeenAt: null };
const trackr = { type: "active_transponder", connection: null, lastSeenAt: null };

test("an RFID reader reads only while the event's readers are active", () => {
  assert.equal(readerState(rfid, [conn({})], true).state, "reading");
  const idle = readerState(rfid, [conn({})], false);
  assert.equal(idle.state, "connected");
  assert.equal(idle.detail, "Connected, not reading");
});

test("RM TrackR loops read whenever they're up, active or not", () => {
  assert.equal(readerState(trackr, [conn({ kind: "active_transponder", ready: true })], false).state, "reading");
  assert.equal(readerState(trackr, [conn({ kind: "active_transponder", ready: false })], true).state, "connected");
});

test("a reader with no RM Connect, or a disconnected one, is offline", () => {
  const none = readerState(rfid, [], true);
  assert.equal(none.state, "offline");
  assert.equal(none.detail, "RM Connect isn't connected for this reader");
  const down = readerState(rfid, [conn({ connected: false, detail: "Can't reach the reader at 10.0.0.5" })], true);
  assert.equal(down.state, "offline");
  assert.equal(down.detail, "Can't reach the reader at 10.0.0.5");
  assert.equal(down.readCount, 12);
});

test("hand scanners show their last read only", () => {
  const seen = new Date("2026-12-10T10:00:00Z");
  const s = readerState({ type: "rfid", connection: "hand_scanner", lastSeenAt: seen }, [], true);
  assert.deepEqual(s, { state: "hand_scanner", detail: null, lastReadAt: seen.toISOString(), readCount: null });
});

test("the arm command is RM Connect's start_moto carrying the event", () => {
  assert.deepEqual(armCommand({ id: 7, name: "Spring Enduro" }, 41), {
    type: "start_moto", motoId: 41, eventId: 7, motoName: "Spring Enduro: readers active", motoType: "enduro_test",
  });
  assert.equal(armCommand({ id: 7, name: "E" }, null).motoId, 7);
});

// ── Routes against the local database ──────────────────────────────────────────
const BASE = 997300;
const TOP = 997399;
const CLUB = BASE + 1;
const OTHER_CLUB = BASE + 2;
const ENDURO = BASE + 10;
const MX = BASE + 11;
const DRAFT = BASE + 12;
const BARE = BASE + 13;
const GATE = BASE + 20;
const LOOP = BASE + 21;

async function cleanup() {
  const r = [BASE, TOP];
  await pool.query("DELETE FROM event_reader_assignments WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM enduro_time_checks WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM motos WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM events WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM readers WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM clubs WHERE id BETWEEN $1 AND $2", r);
}

const hasDb = !!process.env.DATABASE_URL;
let base = "";
let server: ReturnType<express.Express["listen"]> | null = null;

if (hasDb) {
  await cleanup();
  const { default: router } = await import("../routes/event-reader-assignments");
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    (req as any).session = { userId: 1 };
    res.locals.staffClubId = Number(req.headers["x-club"]);
    next();
  });
  app.use(router);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  for (const id of [CLUB, OTHER_CLUB]) await pool.query("INSERT INTO clubs (id, name, state) VALUES ($1, 'Readers club', 'UT')", [id]);
  const event = (id: number, style: string, status: string) =>
    pool.query("INSERT INTO events (id, club_id, name, date, state, status, race_style) VALUES ($1, $2, 'Readers enduro', '2027-01-01', 'UT', $3, $4)", [id, CLUB, status, style]);
  await event(ENDURO, "enduro", "race_day");
  await event(MX, "motocross", "race_day");
  await event(DRAFT, "enduro", "draft");
  await event(BARE, "enduro", "race_day");
  await pool.query("INSERT INTO readers (id, club_id, name, type, token) VALUES ($1, $2, 'Test 1 gate', 'rfid', $3), ($4, $2, 'Check loop', 'active_transponder', $5)",
    [GATE, CLUB, `tok-${GATE}`, LOOP, `tok-${LOOP}`]);
  await pool.query("INSERT INTO motos (id, event_id, name, type, race_class, moto_number, status) VALUES ($1, $2, 'Test 1', 'enduro_test', 'All Classes', 1, 'scheduled')", [BASE + 30, ENDURO]);
  await pool.query("INSERT INTO enduro_time_checks (id, event_id, check_number, name, targets) VALUES ($1, $2, 1, 'Time check 1', '[]')", [BASE + 40, ENDURO]);
  for (const ev of [ENDURO, DRAFT]) {
    await pool.query("INSERT INTO event_reader_assignments (event_id, reader_id, role, moto_id) VALUES ($1, $2, 'start', $3)", [ev, GATE, ev === ENDURO ? BASE + 30 : null]);
  }
  await pool.query("INSERT INTO event_reader_assignments (event_id, reader_id, role, time_check_id) VALUES ($1, $2, 'time_check', $3)", [ENDURO, LOOP, BASE + 40]);
}

after(async () => { if (!hasDb) return; server?.close(); await cleanup(); await pool.end(); });

const call = async (method: string, path: string, club = CLUB) => {
  const res = await fetch(base + path, { method, headers: { "x-club": String(club) } });
  return { status: res.status, json: await res.json() as any };
};

test("the list shows each reader on the event, where it sits, and that it's off", { skip: !hasDb }, async () => {
  const { status, json } = await call("GET", `/events/${ENDURO}/race-readers`);
  assert.equal(status, 200);
  assert.equal(json.active, false);
  assert.equal(json.activatedAt, null);
  assert.deepEqual(json.readers.map((r: any) => [r.name, r.kind, r.places, r.state]), [
    ["Check loop", "rm_trackr", ["Time check 1"], "offline"],
    ["Test 1 gate", "rfid", ["Test 1 start"], "offline"],
  ]);
});

test("activate is refused for a non-enduro, an event not on Race Day, or no readers placed", { skip: !hasDb }, async () => {
  assert.equal((await call("POST", `/events/${MX}/race-readers/activate`)).status, 409);
  assert.equal((await call("POST", `/events/${DRAFT}/race-readers/activate`)).status, 409);
  const bare = await call("POST", `/events/${BARE}/race-readers/activate`);
  assert.equal(bare.status, 409);
  assert.match(bare.json.error, /Course Map/);
});

test("another club can't see or turn on this event's readers", { skip: !hasDb }, async () => {
  assert.equal((await call("GET", `/events/${ENDURO}/race-readers`, OTHER_CLUB)).status, 403);
  assert.equal((await call("POST", `/events/${ENDURO}/race-readers/activate`, OTHER_CLUB)).status, 403);
});

test("activate keeps readers on (reconnects re-arm them) until deactivate", { skip: !hasDb }, async () => {
  const on = await call("POST", `/events/${ENDURO}/race-readers/activate`);
  assert.equal(on.status, 200);
  assert.equal(on.json.active, true);
  const since = on.json.activatedAt;
  assert.ok(since);
  // Pressing it again keeps the original time.
  assert.equal((await call("POST", `/events/${ENDURO}/race-readers/activate`)).json.activatedAt, since);
  // A reader on the event reconnecting gets turned back on, for this event.
  assert.deepEqual(await armCommandForReader(CLUB, GATE), {
    type: "start_moto", motoId: BASE + 30, eventId: ENDURO, motoName: "Readers enduro: readers active", motoType: "enduro_test",
  });
  assert.equal(await armCommandForReader(OTHER_CLUB, GATE), null);

  const off = await call("POST", `/events/${ENDURO}/race-readers/deactivate`);
  assert.equal(off.status, 200);
  assert.equal(off.json.active, false);
  assert.equal(await armCommandForReader(CLUB, GATE), null);
});
