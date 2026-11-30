import assert from "node:assert/strict";
import test from "node:test";
import { practiceBestLaps, practiceDurationMs, practiceEndsAt, practiceTimeRemainingMs, practiceTimeUp } from "./practiceClock";

const T0 = "2026-11-30T18:00:00.000Z";
const at = (ms: number) => Date.parse(T0) + ms;

test("practice length: blank or 0 is no timer; 1 to 240 minutes; anything else refused", () => {
  assert.equal(practiceDurationMs(""), null);
  assert.equal(practiceDurationMs(0), null);
  assert.equal(practiceDurationMs("15"), 900_000);
  assert.equal(practiceDurationMs(7.5), 450_000);
  assert.equal(practiceDurationMs(241), "invalid");
  assert.equal(practiceDurationMs("abc"), "invalid");
});

test("a timed practice counts down from its start and is up at the end", () => {
  const s = { status: "active", startedAt: T0, durationMs: 600_000 };
  assert.equal(practiceEndsAt(T0, 600_000)?.toISOString(), "2026-11-30T18:10:00.000Z");
  assert.equal(practiceTimeRemainingMs(s, at(60_000)), 540_000);
  assert.equal(practiceTimeRemainingMs(s, at(700_000)), 0);
  assert.equal(practiceTimeUp(s, at(599_999)), false);
  assert.equal(practiceTimeUp(s, at(600_000)), true);
  assert.equal(practiceTimeUp({ ...s, status: "ended" }, at(700_000)), false);
  assert.equal(practiceTimeUp({ ...s, durationMs: null }, at(700_000)), false);
  assert.equal(practiceTimeRemainingMs({ ...s, durationMs: null }, at(1)), null);
});

test("best lap, the lap it came on, and second best; the opening pass isn't a lap", () => {
  assert.deepEqual(practiceBestLaps([
    { lapNumber: 1, lapTimeMs: null }, { lapNumber: 2, lapTimeMs: 62_000 }, { lapNumber: 3, lapTimeMs: 58_500 }, { lapNumber: 4, lapTimeMs: 59_000 },
  ]), { bestMs: 58_500, bestLap: 2, secondMs: 59_000 });
  assert.deepEqual(practiceBestLaps([]), { bestMs: null, bestLap: null, secondMs: null });
});
