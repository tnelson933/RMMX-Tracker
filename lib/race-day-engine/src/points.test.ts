/**
 * Race points rules (race-day engine). One test per rule; the same races are
 * also run through both servers' storage in pointsCharacterization.test.ts
 * (api-server, Postgres) and local-server's (SQLite).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { AMA_POINTS } from "./overallOrder";
import {
  DEFAULT_AUTO_DNF_THRESHOLD,
  calcPoints,
  enduroEventAwards,
  lapsCompleted,
  missingPlaceMessage,
  motoScoring,
  parsePointsScale,
  resultsMissingPlace,
  scoreMoto,
  scoreMotoRows,
  scoringSettings,
  type MotoResultInput,
  type MotoScoringSettings,
} from "./points";

const NONE = scoringSettings(null, null);
const table = (scoringMethod: string, pointsScale: number[] = [], extra: Partial<MotoScoringSettings> = {}): MotoScoringSettings =>
  ({ ...NONE, scoringMethod, pointsScale, ...extra });
const fin = (position: number, laps = 4): MotoResultInput => ({ position, dnf: false, dns: false, lapsCompleted: laps });
const dnf = (position: number, laps = 1): MotoResultInput => ({ position, dnf: true, dns: false, lapsCompleted: laps });
const dns = (position: number): MotoResultInput => ({ position, dnf: false, dns: true, lapsCompleted: 0 });
const FIVE = [fin(1), fin(2), fin(3), dnf(4), dns(5)];

test("no scoring table: the AMA scale (25, 22, 20 ...); DNF and DNS score 0", () => {
  assert.deepEqual(scoreMoto(FIVE, NONE, "heat"), [25, 22, 20, 0, 0]);
  assert.equal(calcPoints({ ...NONE, position: AMA_POINTS.length + 1, dnf: false, dns: false, totalStarters: 50, motoType: "heat" }), 0);
});

test("Highest Points: the table's value for the place; past the end of the table scores 0", () => {
  assert.deepEqual(scoreMoto(FIVE, table("highest_points", [50, 40]), "heat"), [50, 40, 0, 0, 0]);
});

test("Olympic (lowest wins): the place, or the table's value; DNF = starters (at least 20), DNS = starters + 30", () => {
  // 4 starters: the DNS rider doesn't count.
  assert.deepEqual(scoreMoto(FIVE, table("lowest_positions"), "heat"), [1, 2, 3, 20, 34]);
  assert.deepEqual(scoreMoto(FIVE, table("lowest_positions", [0, 2, 3]), "heat"), [0, 2, 3, 20, 34]);
  const big = Array.from({ length: 25 }, (_, i) => fin(i + 1)).concat(dnf(26), dns(27));
  const pts = scoreMoto(big, table("lowest_positions"), "heat");
  assert.equal(pts[25], 26); // DNF: 26 starters
  assert.equal(pts[26], 56); // DNS: 26 + 30
});

test("Per rider: starters - place + 1, never below 0", () => {
  assert.deepEqual(scoreMoto(FIVE, table("per_rider"), "heat"), [4, 3, 2, 0, 0]);
  assert.equal(calcPoints({ ...table("per_rider"), position: 9, dnf: false, dns: false, totalStarters: 4, motoType: "heat" }), 0);
});

test("Formula: worked out from position and riders (starters); no formula scores 0", () => {
  assert.deepEqual(scoreMoto(FIVE, table("formula", [], { scoringFormula: "(riders - position + 1) * 10" }), "heat"), [40, 30, 20, 0, 0]);
  assert.deepEqual(scoreMoto(FIVE, table("formula"), "heat"), [0, 0, 0, 0, 0]);
});

test("Main Event Only: only a main scores", () => {
  const sx = table("highest_points", [10, 8, 6], { mainEventOnly: true });
  assert.deepEqual(scoreMoto(FIVE, sx, "heat"), [0, 0, 0, 0, 0]);
  assert.deepEqual(scoreMoto(FIVE, sx, "main"), [10, 8, 6, 0, 0]);
});

test("Auto DNF: under the threshold % of the leader's laps (rounded up) scores as a DNF", () => {
  const on = { ...NONE, autoDnfEnabled: true, autoDnfThreshold: 75 };
  // 75% of 7 = 5.25 → 6 laps needed.
  assert.deepEqual(scoreMoto([fin(1, 7), fin(2, 6), fin(3, 5)], on, "heat"), [25, 22, 0]);
  // 75% of 4 = exactly 3.
  assert.deepEqual(scoreMoto([fin(1, 4), fin(2, 3), fin(3, 2)], on, "heat"), [25, 22, 0]);
  // Off: short laps still score.
  assert.deepEqual(scoreMoto([fin(1, 4), fin(2, 1)], NONE, "heat"), [25, 22]);
  // Olympic: the DNF penalty.
  assert.deepEqual(scoreMoto([fin(1, 4), fin(2, 4), fin(3, 1)], { ...table("lowest_positions"), autoDnfEnabled: true, autoDnfThreshold: 75 }, "heat"), [1, 2, 20]);
  // No finisher in 1st: no leader, no Auto DNF.
  assert.deepEqual(scoreMoto([dnf(1, 4), fin(2, 1)], on, "heat"), [0, 22]);
});

test("scoring settings: no table = AMA scale; Auto DNF from the club (default 75%); SQLite's 1/0 and JSON text work", () => {
  assert.deepEqual(NONE, { scoringMethod: "fallback", pointsScale: [], scoringFormula: null, mainEventOnly: false, autoDnfEnabled: false, autoDnfThreshold: DEFAULT_AUTO_DNF_THRESHOLD });
  const desktop = scoringSettings(
    { scoringMethod: "highest_points", pointsScale: "[10,8]", scoringFormula: null, mainEventOnly: 1 },
    { autoDnfEnabled: 1, autoDnfThreshold: null },
  );
  const cloud = scoringSettings(
    { scoringMethod: "highest_points", pointsScale: [10, 8], scoringFormula: null, mainEventOnly: true },
    { autoDnfEnabled: true, autoDnfThreshold: null },
  );
  assert.deepEqual(desktop, cloud);
  assert.deepEqual(cloud, { scoringMethod: "highest_points", pointsScale: [10, 8], scoringFormula: null, mainEventOnly: true, autoDnfEnabled: true, autoDnfThreshold: 75 });
  assert.deepEqual(parsePointsScale("not json"), []);
  assert.deepEqual(parsePointsScale(null), []);
  assert.equal(lapsCompleted("[1,2,3]"), 3);
  assert.equal(lapsCompleted([1, 2]), 2);
  assert.equal(lapsCompleted("bad"), 0);
});

test("stored rows score the same from either server (booleans or 1/0, laps as a list or text)", () => {
  const cloud = scoreMotoRows([
    { id: 1, position: 1, dnf: false, dns: false, lapTimes: [1, 2, 3, 4] },
    { id: 2, position: 2, dnf: true, dns: false, lapTimes: [1] },
  ], NONE, "heat");
  const desktop = scoreMotoRows([
    { id: 1, position: 1, dnf: 0, dns: 0, lapTimes: "[1,2,3,4]" },
    { id: 2, position: 2, dnf: 1, dns: 0, lapTimes: "[1]" },
  ], NONE, "heat");
  assert.deepEqual([...cloud], [[1, 25], [2, 0]]);
  assert.deepEqual([...desktop], [...cloud]);
});

test("practice is never scored; an enduro test is scored for the whole event", () => {
  assert.equal(motoScoring("practice"), "none");
  assert.equal(motoScoring("enduro_test"), "enduro_event");
  assert.equal(motoScoring("heat"), "moto");
  assert.equal(motoScoring("main"), "moto");
  assert.equal(motoScoring(null), "moto");
});

test("enduro: one award per rider per event, on their latest finished test; no time or DQ scores 0", () => {
  const classes = [
    { riders: [
      { riderId: 1, position: 1, enduro: { status: "classified" } },
      { riderId: 2, position: 2, enduro: { status: "incomplete" } },
      { riderId: 3, position: 3, enduro: { status: "no_time" } },
      { riderId: 5, position: 4, enduro: { status: "dq" } },
    ] },
    { riders: [{ riderId: 4, position: 1, enduro: { status: "classified" } }] },
  ];
  // Latest test (t2) first.
  const rows = [
    { id: 12, riderId: 1, dnf: false, dns: false },
    { id: 22, riderId: 2, dnf: true, dns: false },
    { id: 32, riderId: 3, dnf: false, dns: true },
    { id: 42, riderId: 4, dnf: false, dns: false },
    { id: 52, riderId: 5, dnf: false, dns: false },
    { id: 11, riderId: 1, dnf: false, dns: false },
    { id: 21, riderId: 2, dnf: false, dns: false },
    { id: 31, riderId: 3, dnf: true, dns: false },
    { id: 41, riderId: 4, dnf: false, dns: false },
    { id: 99, riderId: 9, dnf: false, dns: false }, // not in the overall: left alone
  ];
  const awards = enduroEventAwards(classes, rows, NONE);
  assert.deepEqual(Object.fromEntries(awards), { 12: 25, 11: 0, 22: 0, 21: 22, 32: 0, 31: 0, 42: 25, 41: 0, 52: 0 });
  assert.equal(awards.has(99), false);
});

test("enduro with an Olympic table: places score as places among ranked riders", () => {
  const classes = [{ riders: [
    { riderId: 1, position: 1, enduro: { status: "classified" } },
    { riderId: 2, position: 2, enduro: { status: "classified" } },
  ] }];
  const awards = enduroEventAwards(classes, [{ id: 1, riderId: 1, dnf: 0, dns: 0 }, { id: 2, riderId: 2, dnf: 0, dns: 0 }], table("lowest_positions"));
  assert.deepEqual(Object.fromEntries(awards), { 1: 1, 2: 2 });
});

test("a hand-entered result needs a finishing place (a whole number from 1)", () => {
  const sent = [
    { riderName: "Ana", position: 1 },
    { riderName: "Ben", position: 999 },
    { riderName: "Cal" },
    { riderName: "Dee", position: 0 },
    { riderName: "Eve", position: 2.5 },
    { riderName: "Fay", position: "3" },
  ];
  assert.deepEqual(resultsMissingPlace(sent).map(r => r.riderName), ["Cal", "Dee", "Eve", "Fay"]);
  assert.equal(missingPlaceMessage({ riderName: " Cal Rider " }), "Cal Rider has no finishing place. Give every rider a place, then save again.");
  assert.equal(missingPlaceMessage({ bibNumber: "12" }), "Rider #12 has no finishing place. Give every rider a place, then save again.");
  assert.equal(missingPlaceMessage({}), "A rider has no finishing place. Give every rider a place, then save again.");
});
