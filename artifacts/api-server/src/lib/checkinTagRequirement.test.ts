/**
 * "Require transponder (or RFID tag #) for check-in" and the event timing
 * technology default. Pure rules first, then the real check-in and events
 * routers against a real Postgres (needs DATABASE_URL; only ids 998000-998999
 * are used and cleaned up).
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { pool } from "@workspace/db";
import { missingCheckinTag, missingCheckinTagMessage } from "./checkinTagRequirement";
import { defaultTimingTechnology, normalizeTimingTechnology, timingTagsForTechnology } from "./eventTimingTags";
import { isRegistrationTransponderRequirementSatisfied, requiresTransponderAtRegistration } from "./registrationTransponderRequirement";

const none = { transponder: false, rfid: false };
const trackr = { transponder: true, rfid: false };
const sticker = { transponder: false, rfid: true };

test("setting off: nobody is held back", () => {
  for (const tech of ["active_transponder", "rfid", "both"]) {
    assert.equal(missingCheckinTag({ requireTransponder: false, timingTechnology: tech }, none), null);
  }
});

test("setting on: the kind the event's technology uses is required", () => {
  const on = (timingTechnology: string) => ({ requireTransponder: true, timingTechnology });
  assert.equal(missingCheckinTag(on("active_transponder"), none), "transponder");
  assert.equal(missingCheckinTag(on("active_transponder"), sticker), "transponder");
  assert.equal(missingCheckinTag(on("active_transponder"), trackr), null);
  assert.equal(missingCheckinTag(on("rfid"), trackr), "rfid");
  assert.equal(missingCheckinTag(on("rfid"), sticker), null);
  // Both technologies: either number will do.
  assert.equal(missingCheckinTag(on("both"), none), "either");
  assert.equal(missingCheckinTag(on("both"), trackr), null);
  assert.equal(missingCheckinTag(on("both"), sticker), null);
});

test("the refusal names the rider and what to enter", () => {
  assert.match(missingCheckinTagMessage("rfid", "Sam Rider"), /^Sam Rider can't be checked in yet: .*an RFID tag number/);
  assert.match(missingCheckinTagMessage("either", ""), /^This rider .*RM TrackR transponder or RFID tag number/);
});

test("technology: three values, RM TrackR first", () => {
  assert.equal(normalizeTimingTechnology("both"), "both");
  assert.equal(normalizeTimingTechnology("rfid"), "rfid");
  assert.equal(normalizeTimingTechnology("mylaps"), "active_transponder");
  assert.equal(normalizeTimingTechnology(undefined), "active_transponder");
  // A club's first event defaults to RM TrackR; later ones to the last choice.
  assert.equal(defaultTimingTechnology(undefined), "active_transponder");
  assert.equal(defaultTimingTechnology("rfid"), "rfid");
  assert.equal(defaultTimingTechnology("both"), "both");
  assert.deepEqual(timingTagsForTechnology("rfid"), { transponder: false, rfid: true, fromReaders: true, offered: { transponder: false, rfid: true } });
  assert.deepEqual(timingTagsForTechnology("active_transponder").offered, { transponder: true, rfid: false });
  assert.equal(timingTagsForTechnology("both").fromReaders, false);
});

test("registration asks for a transponder only on RM TrackR-only events", () => {
  const ev = (timingTechnology: string) => ({ requireTransponder: true, transponderRentalEnabled: false, timingTechnology });
  assert.equal(requiresTransponderAtRegistration(ev("active_transponder")), true);
  assert.equal(requiresTransponderAtRegistration(ev("rfid")), false);
  assert.equal(requiresTransponderAtRegistration(ev("both")), false);
  assert.equal(isRegistrationTransponderRequirementSatisfied(ev("rfid"), { transponderNumber: "", rentTransponder: false }), true);
  assert.equal(isRegistrationTransponderRequirementSatisfied(ev("active_transponder"), { transponderNumber: "", rentTransponder: false }), false);
});

// ── Routes against the local database ──────────────────────────────────────────
const BASE = 998000;
const TOP = 998999;
const CLUB = BASE + 1;
const OTHER_CLUB = BASE + 2;
const EMPTY_CLUB = BASE + 3;

async function cleanup() {
  const r = [BASE, TOP];
  await pool.query("DELETE FROM checkins WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM rfid_assignments WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM registrations WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM motos WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM events WHERE club_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM rider_transponders WHERE rider_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM riders WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM clubs WHERE id BETWEEN $1 AND $2", r);
}

const hasDb = !!process.env.DATABASE_URL;
let base = "";
let server: ReturnType<express.Express["listen"]> | null = null;

if (hasDb) {
  await cleanup();
  const { default: checkinsRouter } = await import("../routes/checkins");
  const { default: eventsRouter } = await import("../routes/events");
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    (req as any).session = { userId: 1 };
    res.locals.staffClubId = Number(req.headers["x-club"]);
    res.locals.callerClubId = Number(req.headers["x-club"]);
    next();
  });
  app.use(checkinsRouter);
  app.use(eventsRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const id of [CLUB, OTHER_CLUB, EMPTY_CLUB]) await pool.query("INSERT INTO clubs (id, name, state) VALUES ($1, 'Check-in club', 'UT')", [id]);
}

after(async () => { if (!hasDb) return; server?.close(); await cleanup(); await pool.end(); });

const call = async (method: string, path: string, body?: unknown, club = CLUB) => {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", "x-club": String(club) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json() as any };
};

let riderSeq = BASE + 100;
async function eventWithRider(timingTechnology: string, requireTransponder: boolean, eventId: number) {
  await pool.query(
    "INSERT INTO events (id, club_id, name, date, state, status, timing_technology, require_transponder) VALUES ($1, $2, 'Check-in test', '2027-01-01', 'UT', 'race_day', $3, $4)",
    [eventId, CLUB, timingTechnology, requireTransponder],
  );
  const riderId = ++riderSeq;
  await pool.query("INSERT INTO riders (id, first_name, last_name, club_id) VALUES ($1, 'Sam', 'Rider', $2)", [riderId, CLUB]);
  await pool.query("INSERT INTO registrations (event_id, rider_id, race_class, status) VALUES ($1, $2, '250 B', 'confirmed')", [eventId, riderId]);
  return riderId;
}

test("check-in API refuses a rider without the required number, then accepts once it's entered", { skip: !hasDb }, async () => {
  const eventId = BASE + 10;
  const riderId = await eventWithRider("active_transponder", true, eventId);
  const refused = await call("POST", `/events/${eventId}/checkins`, { riderId });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, "timing_number_required");
  assert.equal(refused.json.missing, "transponder");
  assert.match(refused.json.error, /Sam Rider can't be checked in yet/);
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM checkins WHERE event_id = $1 AND checked_in", [eventId]);
  assert.equal(rows[0].n, 0);

  // Staff enter the RM TrackR number (the check-in page saves it on the registration).
  await pool.query("UPDATE registrations SET mylaps_transponder_number = 'a1b2c3' WHERE event_id = $1", [eventId]);
  const ok = await call("POST", `/events/${eventId}/checkins`, { riderId });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.checkedIn, true);
});

test("RFID event: a sticker number sent with the check-in counts; a transponder doesn't", { skip: !hasDb }, async () => {
  const eventId = BASE + 11;
  const riderId = await eventWithRider("rfid", true, eventId);
  await pool.query("UPDATE riders SET mylaps_transponder_id = 'ff01' WHERE id = $1", [riderId]);
  const refused = await call("POST", `/events/${eventId}/checkins`, { riderId });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.missing, "rfid");
  const ok = await call("POST", `/events/${eventId}/checkins`, { riderId, rfidNumber: "E200-998011" });
  assert.equal(ok.status, 200);
});

test("both technologies: a number on the rider's account is enough; setting off never refuses", { skip: !hasDb }, async () => {
  const eventId = BASE + 12;
  const riderId = await eventWithRider("both", true, eventId);
  assert.equal((await call("POST", `/events/${eventId}/checkins`, { riderId })).json.missing, "either");
  await pool.query("INSERT INTO rider_transponders (rider_id, transponder_number, kind) VALUES ($1, 'e200-998012', 'rfid')", [riderId]);
  assert.equal((await call("POST", `/events/${eventId}/checkins`, { riderId })).status, 200);

  const offId = BASE + 13;
  const offRider = await eventWithRider("active_transponder", false, offId);
  assert.equal((await call("POST", `/events/${offId}/checkins`, { riderId: offRider })).status, 200);
});

test("new events default to RM TrackR, then to the club's last choice", { skip: !hasDb }, async () => {
  // EMPTY_CLUB has no events: RM TrackR.
  const first = await call("GET", `/clubs/${EMPTY_CLUB}/timing-technology-default`, undefined, EMPTY_CLUB);
  assert.equal(first.json.timingTechnology, "active_transponder");
  const created = await call("POST", "/events", { name: "First", date: "2027-02-01", state: "UT" }, EMPTY_CLUB);
  assert.equal(created.status, 201);
  assert.equal(created.json.timingTechnology, "active_transponder");

  // Pick RFID: the next event (no technology sent) follows it.
  const rfidEvent = await call("POST", "/events", { name: "Second", date: "2027-02-08", state: "UT", timingTechnology: "rfid" }, EMPTY_CLUB);
  assert.equal(rfidEvent.json.timingTechnology, "rfid");
  assert.equal((await call("GET", `/clubs/${EMPTY_CLUB}/timing-technology-default`, undefined, EMPTY_CLUB)).json.timingTechnology, "rfid");
  const third = await call("POST", "/events", { name: "Third", date: "2027-02-15", state: "UT" }, EMPTY_CLUB);
  assert.equal(third.json.timingTechnology, "rfid");
  // Change it on edit: that becomes the club's default.
  const patched = await call("PATCH", `/events/${third.json.id}`, { timingTechnology: "both" }, EMPTY_CLUB);
  assert.equal(patched.status, 200);
  assert.equal((await call("GET", `/clubs/${EMPTY_CLUB}/timing-technology-default`, undefined, EMPTY_CLUB)).json.timingTechnology, "both");
});

test("another club can't read a club's default", { skip: !hasDb }, async () => {
  const res = await call("GET", `/clubs/${EMPTY_CLUB}/timing-technology-default`, undefined, OTHER_CLUB);
  assert.equal(res.status, 403);
});
