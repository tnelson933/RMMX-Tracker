/**
 * Race lineup rules (race-day engine). One test per rule; the same events run
 * through both servers' routes in lineupsCharacterization.test.ts.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  autoTopPerHeat, eventStandingSeeds, gatePickFrom, latestRoundRaceIds, mainEventLineup, minRacesBetweenFrom,
  planEventLineups, raceTypeFor, roundOf, seedRiders, spaceRaces, splitIntoGroups,
  type ExistingRace, type LineupRider,
} from "./lineups";

const rider = (riderId: number, raceClass = "250"): LineupRider =>
  ({ riderId, raceClass, bibNumber: String(riderId), rfidNumber: null, firstName: "R", lastName: String(riderId), checkedIn: true });
const race = (id: number, over: Partial<ExistingRace>): ExistingRace =>
  ({ id, name: "250 Moto", type: "moto", raceClass: "250", status: "scheduled", motoNumber: id, ...over });

test("race kind follows the event: Supercross heats, motos otherwise, enduro tests when picked", () => {
  assert.equal(raceTypeFor({ raceStyle: "motocross", supercross: true }), "heat");
  assert.equal(raceTypeFor({ raceStyle: "motocross", supercross: false }), "moto");
  assert.equal(raceTypeFor({ raceStyle: "cross_country", supercross: false }), "moto");
  assert.equal(raceTypeFor({ raceStyle: "enduro", supercross: false, enduroRaceType: "enduro_test" }), "enduro_test");
  assert.equal(raceTypeFor({ raceStyle: "enduro", supercross: false }), "moto");
  assert.equal(raceTypeFor({ raceStyle: "motocross", supercross: false, enduroRaceType: "enduro_test" }), "moto");
});

test("gate pick: new names, old names, unknown is random", () => {
  assert.equal(gatePickFrom({ gatePickMethod: "series_points" }), "series_points");
  assert.equal(gatePickFrom({ gateSeedingMethod: "previous_round" }), "prior_round_finish");
  assert.equal(gatePickFrom({ usePracticeSeeding: true }), "practice");
  assert.equal(gatePickFrom({ gatePickMethod: "fastest" }), "random");
});

test("rounds come from 'Moto N' or 'Test N'; a Main is round 2", () => {
  assert.equal(roundOf({ name: "250 Div 2 Moto 3", type: "moto" }), 3);
  assert.equal(roundOf({ name: "Pro Test 2", type: "enduro_test" }), 2);
  assert.equal(roundOf({ name: "250 Main Event", type: "main" }), 2);
  assert.equal(roundOf({ name: "250 Heat 1", type: "heat" }), 1);
});

test("seeded picks snake across heats; random fills them in order", () => {
  const six = [1, 2, 3, 4, 5, 6];
  assert.deepEqual(splitIntoGroups(six, 3, "first_registered"), [[1, 4, 5], [2, 3, 6]]);
  assert.deepEqual(splitIntoGroups(six, 4, "random"), [[1, 2, 3], [4, 5, 6]]);
  assert.deepEqual(splitIntoGroups(six, 0, "random"), [six]);
});

test("'at least N races between' counts the races run in between", () => {
  const t = (name: string, ids: number[]) => ({ name, riders: ids.map((riderId) => ({ riderId })) });
  // Riders 1 and 2 race A, then B and C; D (rider 3) goes between so nobody races twice in a row.
  assert.deepEqual(spaceRaces([t("A", [1, 2]), t("B", [1]), t("C", [2]), t("D", [3])], 1).map((x) => x.name), ["A", "D", "B", "C"]);
  // Nobody in two races: order unchanged.
  assert.deepEqual(spaceRaces([t("A", [1]), t("B", [2])], 2).map((x) => x.name), ["A", "B"]);
  assert.equal(minRacesBetweenFrom("5"), 3);
  assert.equal(minRacesBetweenFrom(undefined), 0);
});

test("prior finish: earlier place first, best lap breaks ties, unknown riders last", () => {
  const priorFinish = new Map([["250", new Map([[1, { position: 2, bestLapMs: 60_000 }], [2, { position: 2, bestLapMs: 59_000 }], [3, { position: 1, bestLapMs: null }]])]]);
  const got = seedRiders([rider(4), rider(1), rider(2), rider(3)], "prior_round_finish", "250", { priorFinish }).map((r) => r.riderId);
  assert.deepEqual(got, [3, 2, 1, 4]);
});

test("series points: leaders first, riders with no points after them", () => {
  const seriesPoints = new Map([["250", new Map([[2, 10], [3, 40]])]]);
  const got = seedRiders([rider(1), rider(2), rider(3)], "series_points", "250", { seriesPoints }, () => 0).map((r) => r.riderId);
  assert.deepEqual(got, [3, 2, 1]);
});

test("prior round finish uses only the latest finished round of each class", () => {
  const ids = latestRoundRaceIds([
    race(1, { name: "250 Moto 1", status: "completed" }),
    race(2, { name: "250 Moto 2", status: "completed" }),
    race(3, { name: "450 Moto 1", raceClass: "450", status: "completed" }),
    race(4, { name: "250 Moto 3" }),
  ]);
  assert.deepEqual(ids, [2, 3]);
});

test("an earlier event's overall: most points first, ties by the last race", () => {
  const seeds = eventStandingSeeds([
    { riderId: 1, raceClass: "250", position: 2, points: 22, motoNumber: 1 },
    { riderId: 2, raceClass: "250", position: 1, points: 25, motoNumber: 1 },
    { riderId: 1, raceClass: "250", position: 1, points: 25, motoNumber: 2 },
    { riderId: 2, raceClass: "250", position: 2, points: 22, motoNumber: 2 },
  ], "highest_points");
  assert.equal(seeds.get("250")?.get(1)?.position, 1); // 47 each; rider 1 won the last race
  assert.equal(seeds.get("250")?.get(2)?.position, 2);
});

test("rebuild: finished rounds stay, later rounds are rebuilt with today's riders", () => {
  const plan = planEventLineups(
    [race(1, { name: "250 Moto 1", status: "completed" }), race(2, { name: "250 Moto 2" })],
    { raceFormat: "two_moto", classes: ["250"], ridersPerHeat: 10, pick: "first_registered", minRacesBetween: 0, supercross: false, raceType: "moto" },
    [rider(1), rider(2)], { registrationOrder: new Map([[1, 1], [2, 2]]) },
  );
  assert.ok(plan.ok);
  assert.deepEqual(plan.remove, [2]);
  assert.deepEqual(plan.create.map((r) => [r.name, r.motoNumber]), [["250 Moto 2", 2]]);
});

test("rebuild: a running race stops it; practices and other classes are never touched", () => {
  const running = planEventLineups([race(1, { status: "in_progress", name: "250 Moto 1" })],
    { raceFormat: "one_moto", classes: ["250"], ridersPerHeat: 10, pick: "random", minRacesBetween: 0, supercross: false, raceType: "moto" }, [rider(1)], {});
  assert.deepEqual(running, { ok: false, running: ["250 Moto 1"] });
  const plan = planEventLineups(
    [race(1, { type: "practice", name: "250 Practice" }), race(2, { raceClass: "450", name: "450 Moto" })],
    { raceFormat: "one_moto", classes: ["250"], ridersPerHeat: 10, pick: "random", minRacesBetween: 0, supercross: false, raceType: "moto" }, [rider(1)], {},
  );
  assert.ok(plan.ok);
  assert.deepEqual(plan.remove, []);
  assert.equal(plan.create[0].motoNumber, 3);
});

test("Supercross: a class with a finished heat keeps its races and gets nothing new", () => {
  const plan = planEventLineups(
    [race(1, { type: "heat", name: "250 Heat", status: "completed" }), race(2, { type: "main", name: "250 Main Event" })],
    { raceFormat: "one_moto", classes: ["250"], ridersPerHeat: 10, pick: "random", minRacesBetween: 0, supercross: true, raceType: "heat" }, [rider(1)], {},
  );
  assert.deepEqual(plan, { ok: true, remove: [], create: [] });
});

test("Main lineup: each heat's top finishers in run order; heats with no results use their start list", () => {
  const entry = (riderId: number, position: number) => ({ position, riderId, riderName: `R ${riderId}`, bibNumber: null, rfidNumber: null });
  const heats = [
    { id: 20, motoNumber: 2, status: "completed", lineup: [entry(4, 1), entry(5, 2)] },
    { id: 10, motoNumber: 1, status: "completed", lineup: [entry(1, 1), entry(2, 2), entry(3, 3)] },
  ];
  const results = new Map([[10, [{ riderId: 3, position: 1 }, { riderId: 1, position: 2, dnf: true }, { riderId: 2, position: 3 }]]]);
  assert.deepEqual(mainEventLineup(heats, results, 2).map((e) => e.riderId), [3, 2, 4, 5]);
  assert.equal(autoTopPerHeat(heats), 1); // 30% of 2.5 riders
});
