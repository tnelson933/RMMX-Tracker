/**
 * Characterization fixtures for race points (race-day engine, slice 1).
 *
 * The same races are loaded into the website's database (Postgres,
 * api-server/src/lib/pointsCharacterization.test.ts) and the desktop's
 * (SQLite, local-server/src/routes/pointsCharacterization.test.ts), each side's
 * "score this race" runs, and the stored points are compared with `expected`.
 * Where today's two servers disagree, `cloud` / `desktop` pin each side's
 * current answer so the difference is visible until the owner decides.
 *
 * Pure data: no imports, so both servers' tests can load it.
 */

export interface FixtureTable {
  method: string;
  scale?: number[];
  formula?: string | null;
  mainEventOnly?: boolean;
}

export interface FixtureMoto {
  key: string;
  type: string;
  status?: string;
  motoNumber: number;
  raceClass?: string;
  /** Laps (or required runs for an enduro test). */
  lapCount?: number | null;
}

export interface FixtureResult {
  key: string;
  moto: string;
  rider: number;
  raceClass?: string;
  position: number;
  dnf?: boolean;
  dns?: boolean;
  /** Lap (or enduro run) times in ms. */
  laps?: number[];
  /** Points already stored before scoring (null = none). */
  points?: number | null;
}

export interface PointsFixture {
  name: string;
  table: FixtureTable | null;
  autoDnf?: { enabled: boolean; threshold: number };
  raceStyle?: string | null;
  motos: FixtureMoto[];
  results: FixtureResult[];
  /** Registrations (rider → class) for enduro class lookups. */
  registrations?: Array<{ rider: number; raceClass: string }>;
  /** The race that is scored. */
  score: string;
  /** Points per result key after scoring, when both servers agree. */
  expected?: Record<string, number | null>;
  /** Today's answer on each side, when they differ. */
  cloud?: Record<string, number | null>;
  desktop?: Record<string, number | null>;
}

const lap = (n: number, ms = 60_000) => Array.from({ length: n }, () => ms);

const five = (moto = "m", laps = 4): FixtureResult[] => [
  { key: "p1", moto, rider: 1, position: 1, laps: lap(laps) },
  { key: "p2", moto, rider: 2, position: 2, laps: lap(laps) },
  { key: "p3", moto, rider: 3, position: 3, laps: lap(laps) },
  { key: "dnf", moto, rider: 4, position: 4, dnf: true, laps: lap(1) },
  { key: "dns", moto, rider: 5, position: 5, dns: true, laps: [] },
];

const heat: FixtureMoto[] = [{ key: "m", type: "heat", motoNumber: 1, lapCount: 4 }];

export const POINTS_FIXTURES: PointsFixture[] = [
  {
    name: "no scoring table: AMA scale, DNF and DNS score 0",
    table: null,
    motos: heat,
    results: five(),
    score: "m",
    expected: { p1: 25, p2: 22, p3: 20, dnf: 0, dns: 0 },
  },
  {
    name: "Highest Points table: places past the end score 0",
    table: { method: "highest_points", scale: [50, 40] },
    motos: heat,
    results: five(),
    score: "m",
    expected: { p1: 50, p2: 40, p3: 0, dnf: 0, dns: 0 },
  },
  {
    name: "Olympic (lowest positions), empty scale: score = place; DNF = max(starters, minimum), DNS = starters + extra",
    table: { method: "lowest_positions", scale: [] },
    motos: heat,
    results: five(),
    score: "m",
    // 4 starters (DNS excluded): DNF = max(4, 20), DNS = 4 + 30.
    expected: { p1: 1, p2: 2, p3: 3, dnf: 20, dns: 34 },
  },
  {
    name: "Olympic with a custom scale",
    table: { method: "lowest_positions", scale: [0, 2, 3] },
    motos: heat,
    results: five(),
    score: "m",
    expected: { p1: 0, p2: 2, p3: 3, dnf: 20, dns: 34 },
  },
  {
    name: "Per rider: starters - place + 1",
    table: { method: "per_rider" },
    motos: heat,
    results: five(),
    score: "m",
    expected: { p1: 4, p2: 3, p3: 2, dnf: 0, dns: 0 },
  },
  {
    name: "Formula table",
    table: { method: "formula", formula: "(riders - position + 1) * 10" },
    motos: heat,
    results: five(),
    score: "m",
    expected: { p1: 40, p2: 30, p3: 20, dnf: 0, dns: 0 },
  },
  {
    name: "Formula table with no formula scores 0",
    table: { method: "formula", formula: null },
    motos: heat,
    results: five(),
    score: "m",
    expected: { p1: 0, p2: 0, p3: 0, dnf: 0, dns: 0 },
  },
  {
    name: "Main Event Only table: a heat scores 0",
    table: { method: "highest_points", scale: [10, 8, 6], mainEventOnly: true },
    motos: heat,
    results: five(),
    score: "m",
    expected: { p1: 0, p2: 0, p3: 0, dnf: 0, dns: 0 },
  },
  {
    name: "Main Event Only table: the main scores",
    table: { method: "highest_points", scale: [10, 8, 6], mainEventOnly: true },
    motos: [{ key: "m", type: "main", motoNumber: 1, lapCount: 4 }],
    results: five(),
    score: "m",
    expected: { p1: 10, p2: 8, p3: 6, dnf: 0, dns: 0 },
  },
  {
    name: "Auto DNF 75%: leader 7 laps, 6 laps counts, 5 laps is a DNF",
    table: null,
    autoDnf: { enabled: true, threshold: 75 },
    motos: [{ key: "m", type: "heat", motoNumber: 1, lapCount: 7 }],
    results: [
      { key: "p1", moto: "m", rider: 1, position: 1, laps: lap(7) },
      { key: "p2", moto: "m", rider: 2, position: 2, laps: lap(6) },
      { key: "p3", moto: "m", rider: 3, position: 3, laps: lap(5) },
    ],
    score: "m",
    expected: { p1: 25, p2: 22, p3: 0 },
  },
  {
    name: "Auto DNF 75% of 4 laps is exactly 3: 3 laps counts",
    table: null,
    autoDnf: { enabled: true, threshold: 75 },
    motos: heat,
    results: [
      { key: "p1", moto: "m", rider: 1, position: 1, laps: lap(4) },
      { key: "p2", moto: "m", rider: 2, position: 2, laps: lap(3) },
      { key: "p3", moto: "m", rider: 3, position: 3, laps: lap(2) },
    ],
    score: "m",
    expected: { p1: 25, p2: 22, p3: 0 },
  },
  {
    name: "Auto DNF off: short laps still score",
    table: null,
    autoDnf: { enabled: false, threshold: 75 },
    motos: heat,
    results: [
      { key: "p1", moto: "m", rider: 1, position: 1, laps: lap(4) },
      { key: "p2", moto: "m", rider: 2, position: 2, laps: lap(1) },
    ],
    score: "m",
    expected: { p1: 25, p2: 22 },
  },
  {
    name: "Auto DNF with Olympic: a short rider gets the DNF penalty",
    table: { method: "lowest_positions", scale: [] },
    autoDnf: { enabled: true, threshold: 75 },
    motos: heat,
    results: [
      { key: "p1", moto: "m", rider: 1, position: 1, laps: lap(4) },
      { key: "p2", moto: "m", rider: 2, position: 2, laps: lap(4) },
      { key: "p3", moto: "m", rider: 3, position: 3, laps: lap(1) },
    ],
    score: "m",
    // DNF penalty = max(3 starters, 20).
    expected: { p1: 1, p2: 2, p3: 20 },
  },
  {
    name: "Auto DNF: no finisher in 1st means no Auto DNF",
    table: null,
    autoDnf: { enabled: true, threshold: 75 },
    motos: heat,
    results: [
      { key: "p1", moto: "m", rider: 1, position: 1, dnf: true, laps: lap(4) },
      { key: "p2", moto: "m", rider: 2, position: 2, laps: lap(1) },
    ],
    score: "m",
    expected: { p1: 0, p2: 22 },
  },
  {
    name: "Practice is never scored",
    table: null,
    motos: [{ key: "m", type: "practice", motoNumber: 1, lapCount: 4 }],
    results: five().map(r => ({ ...r, points: null })),
    score: "m",
    expected: { p1: null, p2: null, p3: null, dnf: null, dns: null },
  },
  {
    name: "Stale stored points are replaced",
    table: null,
    motos: heat,
    results: five().map(r => ({ ...r, points: 99 })),
    score: "m",
    expected: { p1: 25, p2: 22, p3: 20, dnf: 0, dns: 0 },
  },
  {
    name: "Unsorted live-timing placeholder place (999) scores as that place",
    table: null,
    motos: heat,
    results: [
      { key: "p1", moto: "m", rider: 1, position: 1, laps: lap(4) },
      { key: "ph", moto: "m", rider: 2, position: 999, laps: lap(4) },
    ],
    score: "m",
    expected: { p1: 25, ph: 0 },
  },
  {
    name: "Enduro: one award per rider per event, on the latest test they finished",
    table: null,
    raceStyle: "enduro",
    motos: [
      { key: "t1", type: "enduro_test", motoNumber: 1, lapCount: 1, raceClass: "All Classes" },
      { key: "t2", type: "enduro_test", motoNumber: 2, lapCount: 1, raceClass: "All Classes" },
    ],
    registrations: [{ rider: 1, raceClass: "Pro" }, { rider: 2, raceClass: "Pro" }, { rider: 3, raceClass: "Pro" }, { rider: 4, raceClass: "Vet" }],
    results: [
      { key: "a1", moto: "t1", rider: 1, raceClass: "Pro", position: 1, laps: [100_000] },
      { key: "a2", moto: "t2", rider: 1, raceClass: "Pro", position: 1, laps: [100_000] },
      { key: "b1", moto: "t1", rider: 2, raceClass: "Pro", position: 2, laps: [110_000] },
      { key: "b2", moto: "t2", rider: 2, raceClass: "Pro", position: 2, dnf: true, laps: [] },
      { key: "c1", moto: "t1", rider: 3, raceClass: "Pro", position: 3, dnf: true, laps: [] },
      { key: "c2", moto: "t2", rider: 3, raceClass: "Pro", position: 3, dns: true, laps: [] },
      { key: "d1", moto: "t1", rider: 4, raceClass: "Vet", position: 1, laps: [130_000] },
      { key: "d2", moto: "t2", rider: 4, raceClass: "Vet", position: 1, laps: [130_000] },
    ],
    score: "t2",
    // Pro: rider 1 classified (1st, 25), rider 2 incomplete (2nd, 22, on t1
    // because t2 was a DNF), rider 3 no time (0). Vet: rider 4 1st (25).
    expected: { a1: 0, a2: 25, b1: 22, b2: 0, c1: 0, c2: 0, d1: 0, d2: 25 },
  },
  {
    name: "Enduro tests in an event not marked as an enduro",
    table: null,
    raceStyle: "motocross",
    motos: [{ key: "t1", type: "enduro_test", motoNumber: 1, lapCount: 1, raceClass: "All Classes" }],
    registrations: [{ rider: 1, raceClass: "Pro" }, { rider: 2, raceClass: "Pro" }],
    results: [
      { key: "a1", moto: "t1", rider: 1, raceClass: "Pro", position: 1, laps: [100_000], points: null },
      { key: "b1", moto: "t1", rider: 2, raceClass: "Pro", position: 2, laps: [110_000], points: null },
    ],
    score: "t1",
    // The website scores any enduro test; the desktop only scores enduro tests
    // when the event's race style is "enduro".
    cloud: { a1: 25, b1: 22 },
    desktop: { a1: null, b1: null },
  },
];
