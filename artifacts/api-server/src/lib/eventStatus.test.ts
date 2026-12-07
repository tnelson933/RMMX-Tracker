import assert from "node:assert/strict";
import test from "node:test";
import { computeAutoStatus, eventDateReached, registrationOpenNow, scheduleShowsEvent } from "./eventStatus";

// 2026-07-11 23:30 UTC is still 5:30 pm on July 11 in Utah, and already July 12 in UTC
// one hour later: the evening of a race day.
const eveningInUtah = new Date("2026-07-12T01:30:00Z");

test("a rider's schedule keeps a race until its last day has passed at the track", () => {
  const raceDay = { status: "race_day", date: "2026-07-11", endDate: null };
  // The track's own date decides, never the server's (UTC) date.
  assert.equal(scheduleShowsEvent(raceDay, "2026-07-11"), true);
  assert.equal(scheduleShowsEvent(raceDay, "2026-07-12"), false);
  assert.equal(scheduleShowsEvent({ status: "registration_open", date: "2026-08-01" }, "2026-07-11"), true);
  // Two-day events stay through the second day.
  assert.equal(scheduleShowsEvent({ status: "race_day", date: "2026-07-11", endDate: "2026-07-12" }, "2026-07-12"), true);
  // Stored with a time part.
  assert.equal(scheduleShowsEvent({ status: "race_day", date: "2026-07-11T00:00:00.000Z" }, "2026-07-11"), true);
  // Finished events stay (history); undated ones don't.
  assert.equal(scheduleShowsEvent({ status: "completed", date: "2025-01-01" }, "2026-07-11"), true);
  assert.equal(scheduleShowsEvent({ status: "registration_closed", date: null }, "2026-07-11"), false);
});

test("race day lasts the whole local day: no early finish when UTC rolls over", () => {
  const event = { id: 1, date: "2026-07-11", endDate: null, status: "race_day", registrationOpen: null, registrationClose: null, state: "UT" };
  assert.equal(computeAutoStatus(event, eveningInUtah), null);
  assert.equal(computeAutoStatus(event, new Date("2026-07-12T07:00:00Z")), "completed");
  assert.equal(eventDateReached({ date: "2026-07-12", state: "UT" }, eveningInUtah), false);
});

test("registration stays open on race day until 11:59 PM on the last day at the track", () => {
  const raceDay = { status: "race_day", date: "2026-07-11", endDate: null, registrationOpen: "2026-06-01T00:00:00Z", registrationClose: null, state: "UT" };
  // Race day evening in Utah (already July 12 in UTC): still open.
  assert.equal(registrationOpenNow(raceDay, eveningInUtah), true);
  // 11:59 PM Utah time (05:59 UTC next day): still open; midnight: closed.
  assert.equal(registrationOpenNow(raceDay, new Date("2026-07-12T05:59:00Z")), true);
  assert.equal(registrationOpenNow(raceDay, new Date("2026-07-12T06:00:00Z")), false);
  // A two-day event takes registrations through its second day.
  assert.equal(registrationOpenNow({ ...raceDay, endDate: "2026-07-12" }, new Date("2026-07-13T05:00:00Z")), true);
  // Before the event, while open.
  assert.equal(registrationOpenNow({ ...raceDay, status: "registration_open" }, new Date("2026-07-01T18:00:00Z")), true);
});

test("an organizer can close registration early, and it never reopens on its own", () => {
  const base = { date: "2026-07-11", endDate: null, registrationOpen: null, state: "UT" };
  // A close time the organizer set ends it, race day included.
  assert.equal(registrationOpenNow({ ...base, status: "race_day", registrationClose: "2026-07-10T12:00:00Z" }, eveningInUtah), false);
  assert.equal(registrationOpenNow({ ...base, status: "registration_open", registrationClose: "2026-07-10T12:00:00Z" }, new Date("2026-07-10T13:00:00Z")), false);
  // Closed, draft and finished events never take registrations.
  assert.equal(registrationOpenNow({ ...base, status: "registration_closed", registrationClose: null }, new Date("2026-07-05T12:00:00Z")), false);
  assert.equal(registrationOpenNow({ ...base, status: "draft", registrationClose: null }, new Date("2026-07-05T12:00:00Z")), false);
  assert.equal(registrationOpenNow({ ...base, status: "completed", registrationClose: null }, eveningInUtah), false);
  // Not before it opens.
  assert.equal(registrationOpenNow({ ...base, status: "registration_open", registrationOpen: "2026-07-05T00:00:00Z", registrationClose: null }, new Date("2026-07-04T12:00:00Z")), false);
});
