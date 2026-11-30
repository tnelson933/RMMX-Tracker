/**
 * Characterization fixtures for race lineups (race-day engine, slice 3).
 *
 * Each fixture is an event: classes of riders (registered in order, checked in
 * or not), races that already exist, and one organizer action (generate the
 * event's lineups, one race's lineup, or advance heats to the Main). Both
 * servers' tests (api-server/src/lib/lineupsCharacterization.test.ts on
 * Postgres, local-server/src/routes/lineupsCharacterization.test.ts on SQLite)
 * run the action through their real routes and compare the races afterwards
 * with `expected`; where today's servers disagree, `cloud` / `desktop` pin
 * each side's own answer. Only deterministic orders are used (no random gate
 * pick). Pure data: no imports.
 */

export interface LineupFixtureRider {
  rider: number;
  raceClass: string;
  checkedIn?: boolean; // default true
}

export interface LineupFixtureMoto {
  key: string;
  name: string;
  type: string;
  raceClass: string;
  status: string;
  motoNumber: number;
  /** Fixture rider numbers in start order. */
  lineup?: number[];
  /** Finishing order (fixture rider numbers); a finished race stores these results. */
  results?: number[];
}

export type LineupAction =
  | { kind: "generate-lineups"; body: Record<string, unknown> }
  | { kind: "generate-lineup"; moto: string; body: Record<string, unknown> }
  | { kind: "advance-to-main"; body: Record<string, unknown> };

export interface LineupOutcome {
  status: number;
  /** The event's races afterwards, in run order (moto number, then id). */
  motos: Array<{ name: string; type: string; raceClass: string; status: string; lineup: number[] }>;
}

export interface LineupFixture {
  name: string;
  /** Scoring table with "Main Event Only" (Supercross). */
  supercross?: boolean;
  riders: LineupFixtureRider[];
  motos?: LineupFixtureMoto[];
  action: LineupAction;
  expected?: LineupOutcome;
  cloud?: LineupOutcome;
  desktop?: LineupOutcome;
}

const riders = (raceClass: string, from: number, n: number, checkedIn = true): LineupFixtureRider[] =>
  Array.from({ length: n }, (_, i) => ({ rider: from + i, raceClass, checkedIn }));

const firstRegistered = { gatePickMethod: "first_registered" };

export const LINEUP_FIXTURES: LineupFixture[] = [
  {
    name: "one moto per class, riders split into heats of at most 3, first registered first",
    riders: [...riders("250", 1, 5), ...riders("450", 11, 2)],
    action: { kind: "generate-lineups", body: { raceFormat: "one_moto", classes: ["250", "450"], ridersPerHeat: 3, ...firstRegistered } },
  },
  {
    name: "three motos, at least one race between a rider's races",
    riders: [...riders("250", 1, 3), ...riders("450", 11, 3)],
    action: { kind: "generate-lineups", body: { raceFormat: "three_moto", classes: ["250", "450"], ridersPerHeat: 10, minRacesBetween: 1, ...firstRegistered } },
  },
  {
    name: "three motos, at least two races between, three classes",
    riders: [...riders("250", 1, 2), ...riders("450", 11, 2), ...riders("Vet", 21, 2)],
    action: { kind: "generate-lineups", body: { raceFormat: "three_moto", classes: ["250", "450", "Vet"], ridersPerHeat: 10, minRacesBetween: 2, ...firstRegistered } },
  },
  {
    name: "three motos for one class, at least one race between (can't be kept)",
    riders: riders("250", 1, 2),
    action: { kind: "generate-lineups", body: { raceFormat: "three_moto", classes: ["250"], ridersPerHeat: 10, minRacesBetween: 1, ...firstRegistered } },
  },
  {
    name: "two motos, two classes, at least two races between (only one other race)",
    riders: [...riders("250", 1, 2), ...riders("450", 11, 2)],
    action: { kind: "generate-lineups", body: { raceFormat: "two_moto", classes: ["250", "450"], ridersPerHeat: 10, minRacesBetween: 2, ...firstRegistered } },
  },
  {
    name: "a class whose first moto already finished",
    riders: riders("250", 1, 3),
    motos: [
      { key: "m1", name: "250 Moto 1", type: "heat", raceClass: "250", status: "completed", motoNumber: 1, lineup: [1, 2, 3], results: [2, 1, 3] },
      { key: "m2", name: "250 Moto 2", type: "heat", raceClass: "250", status: "scheduled", motoNumber: 2, lineup: [3, 2, 1] },
    ],
    action: { kind: "generate-lineups", body: { raceFormat: "two_moto", classes: ["250"], ridersPerHeat: 10, ...firstRegistered } },
  },
  {
    name: "a class whose practice already finished",
    riders: riders("250", 1, 2),
    motos: [{ key: "p", name: "250 Practice", type: "practice", raceClass: "250", status: "completed", motoNumber: 1, lineup: [1, 2] }],
    action: { kind: "generate-lineups", body: { raceFormat: "one_moto", classes: ["250"], ridersPerHeat: 10, ...firstRegistered } },
  },
  {
    name: "all registered riders, not only checked in",
    riders: [{ rider: 1, raceClass: "250" }, { rider: 2, raceClass: "250", checkedIn: false }],
    action: { kind: "generate-lineups", body: { raceFormat: "one_moto", classes: ["250"], ridersPerHeat: 10, useRegistrations: true, ...firstRegistered } },
  },
  {
    name: "Supercross: heats and a Main",
    supercross: true,
    riders: riders("250", 1, 4),
    action: { kind: "generate-lineups", body: { raceFormat: "one_moto", classes: ["250"], ridersPerHeat: 2, ...firstRegistered } },
  },
  {
    name: "Supercross with a heat already finished",
    supercross: true,
    riders: riders("250", 1, 2),
    motos: [
      { key: "h", name: "250 Heat", type: "heat", raceClass: "250", status: "completed", motoNumber: 1, lineup: [1, 2], results: [1, 2] },
      { key: "m", name: "250 Main Event", type: "main", raceClass: "250", status: "scheduled", motoNumber: 2, lineup: [] },
    ],
    action: { kind: "generate-lineups", body: { raceFormat: "one_moto", classes: ["250"], ridersPerHeat: 10, ...firstRegistered } },
  },
  {
    name: "one race's lineup when nobody in the class is checked in",
    riders: riders("250", 1, 2, false),
    motos: [{ key: "m", name: "250 Moto 2", type: "heat", raceClass: "250", status: "scheduled", motoNumber: 1, lineup: [2, 1] }],
    action: { kind: "generate-lineup", moto: "m", body: firstRegistered },
  },
  {
    name: "one race's lineup seeded from the previous round's finish",
    riders: riders("250", 1, 3),
    motos: [
      { key: "m1", name: "250 Moto 1", type: "heat", raceClass: "250", status: "completed", motoNumber: 1, lineup: [1, 2, 3], results: [1, 2, 3] },
      { key: "m2", name: "250 Moto 2", type: "heat", raceClass: "250", status: "completed", motoNumber: 2, lineup: [1, 2, 3], results: [3, 2, 1] },
      { key: "m3", name: "250 Moto 3", type: "heat", raceClass: "250", status: "scheduled", motoNumber: 3, lineup: [] },
    ],
    action: { kind: "generate-lineup", moto: "m3", body: { gatePickMethod: "prior_round_finish" } },
  },
  {
    name: "advance the top 2 of each heat to the Main",
    supercross: true,
    riders: riders("250", 1, 6),
    motos: [
      { key: "h1", name: "250 Heat 1", type: "heat", raceClass: "250", status: "completed", motoNumber: 1, lineup: [1, 2, 3], results: [3, 1, 2] },
      { key: "h2", name: "250 Heat 2", type: "heat", raceClass: "250", status: "completed", motoNumber: 2, lineup: [4, 5, 6], results: [6, 4, 5] },
      { key: "mn", name: "250 Main Event", type: "main", raceClass: "250", status: "scheduled", motoNumber: 3, lineup: [] },
    ],
    action: { kind: "advance-to-main", body: { raceClass: "250", topPerHeat: 2 } },
  },
];

/** Each fixture's outcome today: `expected` where both servers agree, else `cloud` and `desktop`. */
export const LINEUP_PINS: Record<string, Pick<LineupFixture, "expected" | "cloud" | "desktop">> = {
  "one moto per class, riders split into heats of at most 3, first registered first": {
    cloud: { status: 200, motos: [
      {name: "250 Div 1 Moto",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,4,5]},
      {name: "250 Div 2 Moto",type: "heat",raceClass: "250",status: "scheduled",lineup: [2,3]},
      {name: "450 Moto",type: "heat",raceClass: "450",status: "scheduled",lineup: [11,12]},
    ] },
    desktop: { status: 200, motos: [
      {name: "250 Div 1 Moto",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,4,5]},
      {name: "250 Div 2 Moto",type: "moto",raceClass: "250",status: "scheduled",lineup: [2,3]},
      {name: "450 Moto",type: "moto",raceClass: "450",status: "scheduled",lineup: [11,12]},
    ] },
  },
  "three motos, at least one race between a rider's races": {
    cloud: { status: 200, motos: [
      {name: "250 Moto 1",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2,3]},
      {name: "450 Moto 1",type: "heat",raceClass: "450",status: "scheduled",lineup: [11,12,13]},
      {name: "250 Moto 2",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2,3]},
      {name: "450 Moto 2",type: "heat",raceClass: "450",status: "scheduled",lineup: [11,12,13]},
      {name: "250 Moto 3",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2,3]},
      {name: "450 Moto 3",type: "heat",raceClass: "450",status: "scheduled",lineup: [11,12,13]},
    ] },
    desktop: { status: 200, motos: [
      {name: "250 Moto 1",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,2,3]},
      {name: "450 Moto 1",type: "moto",raceClass: "450",status: "scheduled",lineup: [11,12,13]},
      {name: "250 Moto 2",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,2,3]},
      {name: "450 Moto 2",type: "moto",raceClass: "450",status: "scheduled",lineup: [11,12,13]},
      {name: "250 Moto 3",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,2,3]},
      {name: "450 Moto 3",type: "moto",raceClass: "450",status: "scheduled",lineup: [11,12,13]},
    ] },
  },
  "three motos, at least two races between, three classes": {
    cloud: { status: 200, motos: [
      {name: "250 Moto 1",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "450 Moto 1",type: "heat",raceClass: "450",status: "scheduled",lineup: [11,12]},
      {name: "Vet Moto 1",type: "heat",raceClass: "Vet",status: "scheduled",lineup: [21,22]},
      {name: "250 Moto 2",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "450 Moto 2",type: "heat",raceClass: "450",status: "scheduled",lineup: [11,12]},
      {name: "Vet Moto 2",type: "heat",raceClass: "Vet",status: "scheduled",lineup: [21,22]},
      {name: "250 Moto 3",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "450 Moto 3",type: "heat",raceClass: "450",status: "scheduled",lineup: [11,12]},
      {name: "Vet Moto 3",type: "heat",raceClass: "Vet",status: "scheduled",lineup: [21,22]},
    ] },
    desktop: { status: 200, motos: [
      {name: "250 Moto 1",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "450 Moto 1",type: "moto",raceClass: "450",status: "scheduled",lineup: [11,12]},
      {name: "Vet Moto 1",type: "moto",raceClass: "Vet",status: "scheduled",lineup: [21,22]},
      {name: "250 Moto 2",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "450 Moto 2",type: "moto",raceClass: "450",status: "scheduled",lineup: [11,12]},
      {name: "Vet Moto 2",type: "moto",raceClass: "Vet",status: "scheduled",lineup: [21,22]},
      {name: "250 Moto 3",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "450 Moto 3",type: "moto",raceClass: "450",status: "scheduled",lineup: [11,12]},
      {name: "Vet Moto 3",type: "moto",raceClass: "Vet",status: "scheduled",lineup: [21,22]},
    ] },
  },
  "three motos for one class, at least one race between (can't be kept)": {
    cloud: { status: 200, motos: [
      {name: "250 Moto 1",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "250 Moto 2",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "250 Moto 3",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2]},
    ] },
    desktop: { status: 200, motos: [
      {name: "250 Moto 1",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "250 Moto 2",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "250 Moto 3",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,2]},
    ] },
  },
  "two motos, two classes, at least two races between (only one other race)": {
    cloud: { status: 200, motos: [
      {name: "250 Moto 1",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "450 Moto 1",type: "heat",raceClass: "450",status: "scheduled",lineup: [11,12]},
      {name: "250 Moto 2",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "450 Moto 2",type: "heat",raceClass: "450",status: "scheduled",lineup: [11,12]},
    ] },
    desktop: { status: 200, motos: [
      {name: "250 Moto 1",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "450 Moto 1",type: "moto",raceClass: "450",status: "scheduled",lineup: [11,12]},
      {name: "250 Moto 2",type: "moto",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "450 Moto 2",type: "moto",raceClass: "450",status: "scheduled",lineup: [11,12]},
    ] },
  },
  "a class whose first moto already finished": {
    cloud: { status: 200, motos: [
      {name: "250 Moto 1",type: "heat",raceClass: "250",status: "completed",lineup: [1,2,3]},
      {name: "250 Moto 2",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2,3]},
    ] },
    desktop: { status: 200, motos: [
      {name: "250 Moto 1",type: "heat",raceClass: "250",status: "completed",lineup: [1,2,3]},
      {name: "250 Moto 2",type: "heat",raceClass: "250",status: "scheduled",lineup: [3,2,1]},
    ] },
  },
  "a class whose practice already finished": {
    cloud: { status: 200, motos: [
      {name: "250 Practice",type: "practice",raceClass: "250",status: "completed",lineup: [1,2]},
      {name: "250 Moto",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2]},
    ] },
    desktop: { status: 200, motos: [
      {name: "250 Practice",type: "practice",raceClass: "250",status: "completed",lineup: [1,2]},
    ] },
  },
  "all registered riders, not only checked in": {
    cloud: { status: 200, motos: [
      {name: "250 Moto",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2]},
    ] },
    desktop: { status: 200, motos: [
      {name: "250 Moto",type: "moto",raceClass: "250",status: "scheduled",lineup: [1]},
    ] },
  },
  "Supercross: heats and a Main": {
    expected: { status: 200, motos: [
      {name: "250 Heat 1",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,4]},
      {name: "250 Heat 2",type: "heat",raceClass: "250",status: "scheduled",lineup: [2,3]},
      {name: "250 Main Event",type: "main",raceClass: "250",status: "scheduled",lineup: []},
    ] },
  },
  "Supercross with a heat already finished": {
    cloud: { status: 200, motos: [
      {name: "250 Heat",type: "heat",raceClass: "250",status: "completed",lineup: [1,2]},
      {name: "250 Heat",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,2]},
      {name: "250 Main Event",type: "main",raceClass: "250",status: "scheduled",lineup: []},
    ] },
    desktop: { status: 200, motos: [
      {name: "250 Heat",type: "heat",raceClass: "250",status: "completed",lineup: [1,2]},
    ] },
  },
  "one race's lineup when nobody in the class is checked in": {
    cloud: { status: 400, motos: [
      {name: "250 Moto 2",type: "heat",raceClass: "250",status: "scheduled",lineup: [2,1]},
    ] },
    desktop: { status: 200, motos: [
      {name: "250 Moto 2",type: "heat",raceClass: "250",status: "scheduled",lineup: []},
    ] },
  },
  "one race's lineup seeded from the previous round's finish": {
    cloud: { status: 200, motos: [
      {name: "250 Moto 1",type: "heat",raceClass: "250",status: "completed",lineup: [1,2,3]},
      {name: "250 Moto 2",type: "heat",raceClass: "250",status: "completed",lineup: [1,2,3]},
      {name: "250 Moto 3",type: "heat",raceClass: "250",status: "scheduled",lineup: [3,2,1]},
    ] },
    desktop: { status: 200, motos: [
      {name: "250 Moto 1",type: "heat",raceClass: "250",status: "completed",lineup: [1,2,3]},
      {name: "250 Moto 2",type: "heat",raceClass: "250",status: "completed",lineup: [1,2,3]},
      {name: "250 Moto 3",type: "heat",raceClass: "250",status: "scheduled",lineup: [1,3,2]},
    ] },
  },
  "advance the top 2 of each heat to the Main": {
    expected: { status: 200, motos: [
      {name: "250 Heat 1",type: "heat",raceClass: "250",status: "completed",lineup: [1,2,3]},
      {name: "250 Heat 2",type: "heat",raceClass: "250",status: "completed",lineup: [4,5,6]},
      {name: "250 Main Event",type: "main",raceClass: "250",status: "scheduled",lineup: [3,1,6,4]},
    ] },
  },
};
