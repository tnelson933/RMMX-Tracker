/**
 * Live timing rules (race-day engine). One test per rule; the same races run
 * through both servers' storage in timingCharacterization.test.ts
 * (api-server, Postgres) and local-server's (SQLite).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  BURST_DUPLICATE_MS,
  checkinForResult,
  isBurstDuplicate,
  lapSequence,
  normalizeTag,
  pickMotoForRider,
  practiceStillLive,
  rankResults,
  riderLookupSteps,
  riderResultChange,
  sameTag,
  scoreRiderInRace,
  timedRaceShouldClose,
  type RoutingMoto,
} from "./crossings";
import { planSplitRefile } from "./sectors";
import {
  formatLapTime,
  leaderboardEntries,
  leaderboardSnapshot,
  raceAnalytics,
  withLeaderboardGaps,
  type LeaderboardResultRow,
  type SnapshotMoto,
} from "./leaderboard";

const T0 = new Date("2026-11-30T18:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

test("transponder numbers: spaces around them are dropped and case is ignored", () => {
  assert.equal(normalizeTag("  a1b2 "), "a1b2");
  assert.equal(sameTag("A1B2", " a1b2"), true);
  assert.equal(sameTag("A_1", "AB1"), false);
  assert.equal(sameTag(null, "A"), false);
});

test("reads of one rider within 10 seconds either way are one pass", () => {
  assert.equal(BURST_DUPLICATE_MS, 10_000);
  assert.equal(isBurstDuplicate(at(65_000), [at(60_000)]), true);
  assert.equal(isBurstDuplicate(at(55_001), [at(65_000)]), true); // a retried read arriving late
  assert.equal(isBurstDuplicate(at(70_000), [at(60_000)]), false);
});

test("rider lookup order: practice also checks other events; bib numbers last", () => {
  assert.deepEqual(riderLookupSteps("heat"), ["team", "eventAssignment", "registration", "profile", "checkedInBib"]);
  assert.deepEqual(riderLookupSteps("practice"), ["team", "eventAssignment", "anyEventAssignment", "registration", "profile", "checkedInBib"]);
});

test("laps run from the start, then read to read, in time order (ties by storage order)", () => {
  const laps = lapSequence(T0, [{ id: 3, time: at(120_000) }, { id: 1, time: at(60_000) }, { id: 2, time: at(60_000) }]);
  assert.deepEqual(laps, [
    { id: 1, lapNumber: 1, lapTimeMs: 60_000 },
    { id: 2, lapNumber: 2, lapTimeMs: 0 },
    { id: 3, lapNumber: 3, lapTimeMs: 60_000 },
  ]);
  // A read before the start can't make a negative lap.
  assert.equal(lapSequence(T0, [{ id: 1, time: at(-5_000) }])[0].lapTimeMs, 0);
});

test("a rider with no reads left loses their result (so no place is left empty); one with laps gets one", () => {
  const none = { lapTimes: [], totalMs: 0, finished: false } as never;
  const one = { lapTimes: [60_000], totalMs: 60_000, finished: false } as never;
  assert.equal(riderResultChange(true, 0, none), "delete");
  assert.equal(riderResultChange(true, 2, one), "update");
  assert.equal(riderResultChange(false, 1, one), "insert");
  assert.equal(riderResultChange(false, 1, none), "none");
});

test("places: most laps, then least time; DNF/DNS last; old text lap times count", () => {
  const ids = rankResults([
    { id: 1, lapTimes: [60_000, 60_000], dnf: false, dns: false },
    { id: 2, lapTimes: ["0:59.00", "0:59.00"], dnf: 0, dns: 0 }, // older manual entry
    { id: 3, lapTimes: [50_000, 50_000, 50_000], dnf: 1, dns: 0 },
    { id: 4, lapTimes: [70_000], dnf: false, dns: false },
  ]);
  assert.deepEqual(ids, [2, 1, 4, 3]);
});

test("a new result carries the check-in in the race's class, else the rider's first", () => {
  const c = [{ raceClass: "Vet", bib: "7" }, { raceClass: "Pro", bib: "12" }];
  assert.equal(checkinForResult(c, "Pro")?.bib, "12");
  assert.equal(checkinForResult(c, "Open")?.bib, "7");
  assert.equal(checkinForResult([], "Pro"), undefined);
});

test("staggered starts: a read goes to the running race whose start list has the rider", () => {
  const m = (id: number, riders: number[], status = "in_progress", completedAt: Date | null = null, type = "heat"): RoutingMoto =>
    ({ id, type, status, lineupRiderIds: riders, completedAt });
  const a = m(1, [10, 11]);
  assert.equal(pickMotoForRider(a, [m(2, [20])], 10, T0.getTime()), 1); // in this race
  assert.equal(pickMotoForRider(a, [m(2, [20])], 20, T0.getTime()), 2); // in the other running race
  assert.equal(pickMotoForRider(a, [m(2, [20], "completed", at(-10 * 60_000))], 20, T0.getTime()), "finished");
  assert.equal(pickMotoForRider(a, [m(2, [20], "completed", at(-60 * 60_000))], 20, T0.getTime()), 1);
  assert.equal(pickMotoForRider(a, [], null, T0.getTime()), 1); // unknown tag
  assert.equal(pickMotoForRider(m(1, [], "in_progress"), [m(2, [20])], 20, T0.getTime()), 1); // no start list
  assert.equal(pickMotoForRider(m(1, [10], "in_progress", null, "practice"), [m(2, [20])], 20, T0.getTime()), 1);
});

test("cool-down laps after a rider's checkered flag don't count", () => {
  const scoring = { startedAt: T0, lapCount: 2, timeLimitMs: null, plusLaps: null, timeExpiredAt: null };
  const byRider = new Map([[1, [at(60_000), at(120_000), at(180_000)]], [2, [at(70_000), at(140_000)]]]);
  assert.deepEqual(scoreRiderInRace(scoring, byRider, 1).lapTimes, [60_000, 60_000]);
});

test("a flagged timed race closes when everyone still racing is in, or after the grace period", () => {
  const scoring = { startedAt: T0, lapCount: null, timeLimitMs: 150_000, plusLaps: 1, timeExpiredAt: at(150_000) };
  const allIn = new Map([[1, [at(60_000), at(120_000), at(180_000), at(240_000)]], [2, [at(65_000), at(130_000), at(195_000), at(260_000)]]]);
  assert.equal(timedRaceShouldClose(scoring, allIn, new Set(), at(261_000).getTime()), true);
  const oneOut = new Map([[1, [at(60_000), at(120_000), at(180_000), at(240_000)]], [2, [at(65_000), at(130_000)]]]);
  assert.equal(timedRaceShouldClose(scoring, oneOut, new Set(), at(241_000).getTime()), false);
  assert.equal(timedRaceShouldClose(scoring, oneOut, new Set([2]), at(241_000).getTime()), true); // rider 2 is a DNF
  assert.equal(timedRaceShouldClose(scoring, oneOut, new Set(), at(240_000 + 60 * 60_000).getTime()), true); // grace over
});

test("a practice left running stops taking reads 12 hours after it started", () => {
  assert.equal(practiceStillLive(at(-11 * 3600_000), T0.getTime()), true);
  assert.equal(practiceStillLive(at(-13 * 3600_000), T0.getTime()), false);
  assert.equal(practiceStillLive(null, T0.getTime()), false);
});

test("after a lap is deleted, split reads are refiled; the earlier of two on one lap is kept", () => {
  const plan = planSplitRefile([at(60_000)], [
    { id: 1, splitSequence: 1, crossingTime: at(30_000) },
    { id: 2, splitSequence: 1, crossingTime: at(90_000) },
    { id: 3, splitSequence: 1, crossingTime: at(100_000) },
  ]);
  assert.deepEqual(plan, { remove: [3], keep: [{ id: 1, lapNumber: 1 }, { id: 2, lapNumber: 2 }] });
});

// ── Leaderboard ──────────────────────────────────────────────────────────────

const row = (over: Partial<LeaderboardResultRow>): LeaderboardResultRow => ({
  position: 1, riderId: 1, firstName: "Ana", lastName: "Rider", bibNumber: "7", lapTimes: [], totalTime: null, dnf: false, dns: false, ...over,
});

test("leaderboard: motocross leaves lap 1 out of the best lap; other styles count it", () => {
  const laps = [50_000, 60_000, 58_000];
  assert.equal(leaderboardEntries([row({ lapTimes: laps })], { raceStyle: "motocross", motoType: "heat" })[0].bestLapMs, 58_000);
  assert.equal(leaderboardEntries([row({ lapTimes: laps })], { raceStyle: "enduro", motoType: "heat" })[0].bestLapMs, 50_000);
  assert.equal(leaderboardEntries([row({ lapTimes: laps })], { raceStyle: null, motoType: "heat" })[0].bestLapMs, 50_000);
});

test("leaderboard: the stored total wins, except an enduro test uses the exact sum of its runs", () => {
  const runs = [30_005, 32_340];
  assert.equal(leaderboardEntries([row({ lapTimes: runs, totalTime: "1:02.34" })], { raceStyle: "enduro", motoType: "heat" })[0].totalMs, 62_340);
  assert.equal(leaderboardEntries([row({ lapTimes: runs, totalTime: "1:02.34" })], { raceStyle: "enduro", motoType: "enduro_test" })[0].totalMs, 62_345);
});

test("leaderboard: no place stays no place; team races show the team; names fall back to the bib", () => {
  const [e] = leaderboardEntries([row({ position: null, riderId: 5, firstName: null, lastName: null })], { raceStyle: "motocross", motoType: "heat" });
  assert.equal(e.position, null);
  assert.equal(e.riderName, "#7");
  const [t] = leaderboardEntries([row({ riderId: 5 })], { raceStyle: "motocross", motoType: "heat", teamNames: new Map([[5, "Team Fast"]]) });
  assert.equal(t.riderName, "Team Fast");
});

test("leaderboard gaps: leader, laps down, time behind, DNF/DNS", () => {
  const entries = withLeaderboardGaps(leaderboardEntries([
    row({ riderId: 1, lapTimes: [60_000, 60_000] }),
    row({ riderId: 2, lapTimes: [61_000, 61_000] }),
    row({ riderId: 3, lapTimes: [70_000] }),
    row({ riderId: 4, dnf: true }),
  ], { raceStyle: "motocross", motoType: "heat" }));
  assert.deepEqual(entries.map(e => e.gap), ["Leader", `+${formatLapTime(2_000)}`, "+1 lap", "DNF"]);
});

test("race callouts: no rider with no place is ever 'falling back'", () => {
  const entries = leaderboardEntries([
    row({ riderId: 1, position: 1, lapTimes: [60_000] }),
    row({ riderId: 2, position: null, lapTimes: [61_000] }),
  ], { raceStyle: "motocross", motoType: "heat" });
  const callouts = raceAnalytics(entries, [{ riderId: 2, lapNumber: 1 }, { riderId: 1, lapNumber: 1 }], []);
  assert.equal(callouts.fallingBack, null);
  assert.equal(callouts.mostPasses?.riderId, 1);
});

test("snapshot: times are ISO 8601 and practice results are official", () => {
  const moto: SnapshotMoto = {
    id: 9, name: "Practice", raceClass: "Open", type: "practice", lineupSize: 0, status: "in_progress",
    startedAt: T0, completedAt: null, lapCount: null, timeLimitMs: 600_000, plusLaps: null, timeExpiredAt: null,
    pausedAt: null, totalPausedMs: null, resultsFinalizedAt: null, announcerStartedAt: null, announcerLastLap: null,
    announcerTimeExpiredAt: null, announcerExpiryLeaderLap: null, announcerLastExtraLap: null, announcerSequence: null, announcerFinishedAt: null,
  };
  const snap = leaderboardSnapshot(moto, { leaderboard: [], sectors: null, analytics: raceAnalytics([], [], []), now: at(60_000) });
  assert.equal(snap.startedAt, "2026-11-30T18:00:00.000Z");
  assert.equal(snap.timeRemainingMs, 540_000);
  assert.equal(snap.resultsOfficial, true);
  assert.equal(snap.totalPausedMs, 0);
});
