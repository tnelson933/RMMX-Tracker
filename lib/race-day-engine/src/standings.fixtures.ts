/**
 * Characterization fixtures for series standings.
 *
 * The same series are loaded into the website's database (Postgres,
 * api-server/src/lib/standingsCharacterization.test.ts) and the desktop's
 * (SQLite, local-server/src/lib/standingsCharacterization.test.ts), each side's
 * computeSeriesStandings runs, and the result is compared with `expected`.
 * `cloud` / `desktop` would pin a side's own answer if they ever had to differ.
 *
 * Neither server has drop-worst-rounds, so no fixture covers it.
 * Riders are named "R <n>"; the name only orders rows that tie completely.
 * Only fields both servers return are compared: the round order, and per class
 * `official`, `lowerIsBetter` and each row's rider, position, total score,
 * events entered and the points of every counted moto, round by round.
 *
 * Pure data: no imports, so both servers' tests can load it.
 */

export interface StandingsFixtureTable {
  method: string;
  scale?: number[];
  formula?: string | null;
  mainEventOnly?: boolean;
}

export interface StandingsFixtureEvent {
  key: string;
  date: string;
  /** Run by another club (default: the series' club). */
  otherClub?: boolean;
  /** Listed in the series' event_ids (default true). */
  listed?: boolean;
  /** race_class_series_map: class → "this" series or an "other" one. */
  classSeries?: Record<string, Array<"this" | "other">>;
}

export interface StandingsFixtureMoto {
  key: string;
  event: string;
  /** Default "heat". */
  type?: string;
  /** Default "Pro". */
  raceClass?: string;
  motoNumber: number;
  /** Default "completed". */
  status?: string;
  /** results_finalized_at is set. */
  finalized?: boolean;
}

export interface StandingsFixtureResult {
  moto: string;
  rider: number;
  position: number;
  /** Stored points (default null: none stored). */
  points?: number | null;
  dnf?: boolean;
  dns?: boolean;
  /** Default: the moto's class. */
  raceClass?: string;
}

export interface StandingsRow {
  rider: number;
  position: number;
  total: number;
  entered: number;
  /** Points per counted moto, one array per round the class raced. */
  motos: number[][];
}

export interface StandingsClass {
  official: boolean;
  lowerIsBetter: boolean;
  rows: StandingsRow[];
}

export interface StandingsAnswer {
  /** The series' rounds (event keys) in raced order. */
  rounds: string[];
  classes: Record<string, StandingsClass>;
}

export interface StandingsFixture {
  name: string;
  /** The series' scoring table (null: none, AMA scale). */
  table: StandingsFixtureTable | null;
  events: StandingsFixtureEvent[];
  motos: StandingsFixtureMoto[];
  results: StandingsFixtureResult[];
  /** Standings when both servers agree. */
  expected?: StandingsAnswer;
  /** Today's answer on each side, when they differ. */
  cloud?: StandingsAnswer;
  desktop?: StandingsAnswer;
}

const one: StandingsFixtureEvent[] = [{ key: "r1", date: "2026-05-01" }];
const pro = (rows: StandingsRow[], official = false, lowerIsBetter = false): StandingsClass => ({ official, lowerIsBetter, rows });

export const STANDINGS_FIXTURES: StandingsFixture[] = [
  {
    name: "Stored points add up over two rounds; a rider who missed a round scores 0 there",
    table: null,
    events: [{ key: "r1", date: "2026-05-01" }, { key: "r2", date: "2026-06-01" }],
    motos: [
      { key: "a1", event: "r1", motoNumber: 1 },
      { key: "a2", event: "r1", motoNumber: 2 },
      { key: "b1", event: "r2", motoNumber: 1 },
      { key: "b2", event: "r2", motoNumber: 2 },
    ],
    results: [
      { moto: "a1", rider: 1, position: 1, points: 25 },
      { moto: "a1", rider: 2, position: 2, points: 22 },
      { moto: "a1", rider: 3, position: 3, points: 20 },
      { moto: "a2", rider: 2, position: 1, points: 25 },
      { moto: "a2", rider: 1, position: 2, points: 22 },
      { moto: "a2", rider: 3, position: 3, points: 20 },
      { moto: "b1", rider: 1, position: 1, points: 25 },
      { moto: "b1", rider: 2, position: 2, points: 22 },
      { moto: "b2", rider: 1, position: 1, points: 25 },
      { moto: "b2", rider: 2, position: 2, points: 22 },
    ],
    expected: {
      rounds: ["r1", "r2"],
      classes: {
        Pro: pro([
          { rider: 1, position: 1, total: 97, entered: 2, motos: [[25, 22], [25, 25]] },
          { rider: 2, position: 2, total: 91, entered: 2, motos: [[22, 25], [22, 22]] },
          { rider: 3, position: 3, total: 40, entered: 1, motos: [[20, 20], [0, 0]] },
        ]),
      },
    },
  },
  {
    name: "No stored points: scored with the series' table (past the scale = 0, DNF = 0); a stored value wins",
    table: { method: "highest_points", scale: [10, 7, 5] },
    events: one,
    motos: [{ key: "m1", event: "r1", motoNumber: 1 }, { key: "m2", event: "r1", motoNumber: 2 }],
    results: [
      { moto: "m1", rider: 1, position: 1 },
      { moto: "m1", rider: 2, position: 2 },
      { moto: "m1", rider: 3, position: 3 },
      { moto: "m1", rider: 4, position: 4 },
      { moto: "m2", rider: 1, position: 1 },
      { moto: "m2", rider: 2, position: 2 },
      { moto: "m2", rider: 3, position: 3, points: 3 },
      { moto: "m2", rider: 4, position: 4, dnf: true },
    ],
    expected: {
      rounds: ["r1"],
      classes: {
        Pro: pro([
          { rider: 1, position: 1, total: 20, entered: 1, motos: [[10, 10]] },
          { rider: 2, position: 2, total: 14, entered: 1, motos: [[7, 7]] },
          { rider: 3, position: 3, total: 8, entered: 1, motos: [[5, 3]] },
          { rider: 4, position: 4, total: 0, entered: 1, motos: [[0, 0]] },
        ]),
      },
    },
  },
  {
    name: "No table: AMA scale; DNF and DNS score 0 despite stored points; DNF ranks ahead of DNS",
    table: null,
    events: one,
    motos: [{ key: "m1", event: "r1", motoNumber: 1 }],
    results: [
      { moto: "m1", rider: 1, position: 1 },
      { moto: "m1", rider: 2, position: 2 },
      { moto: "m1", rider: 3, position: 3, dnf: true, points: 18 },
      { moto: "m1", rider: 4, position: 4, dns: true, points: 17 },
    ],
    expected: {
      rounds: ["r1"],
      classes: {
        Pro: pro([
          { rider: 1, position: 1, total: 25, entered: 1, motos: [[25]] },
          { rider: 2, position: 2, total: 22, entered: 1, motos: [[22]] },
          { rider: 3, position: 3, total: 0, entered: 1, motos: [[0]] },
          { rider: 4, position: 4, total: 0, entered: 1, motos: [[0]] },
        ]),
      },
    },
  },
  {
    name: "Tie on points: more wins (count-back) beats a better last moto",
    table: null,
    events: one,
    motos: [
      { key: "m1", event: "r1", motoNumber: 1 },
      { key: "m2", event: "r1", motoNumber: 2 },
      { key: "m3", event: "r1", motoNumber: 3 },
    ],
    // Stored points are equal on purpose; only the finishes differ.
    results: [
      { moto: "m1", rider: 2, position: 1, points: 20 },
      { moto: "m1", rider: 1, position: 2, points: 20 },
      { moto: "m2", rider: 2, position: 1, points: 20 },
      { moto: "m2", rider: 1, position: 2, points: 20 },
      { moto: "m3", rider: 1, position: 1, points: 20 },
      { moto: "m3", rider: 2, position: 3, points: 20 },
    ],
    expected: {
      rounds: ["r1"],
      classes: {
        Pro: pro([
          { rider: 2, position: 1, total: 60, entered: 1, motos: [[20, 20, 20]] },
          { rider: 1, position: 2, total: 60, entered: 1, motos: [[20, 20, 20]] },
        ]),
      },
    },
  },
  {
    name: "Equal count-back: the final moto of the last round by date decides (rounds in date order, not id order)",
    table: null,
    // "late" is created first (lower id) but raced last.
    events: [{ key: "late", date: "2026-08-01" }, { key: "early", date: "2026-07-01" }],
    motos: [{ key: "l", event: "late", motoNumber: 1 }, { key: "e", event: "early", motoNumber: 1 }],
    results: [
      { moto: "e", rider: 1, position: 1, points: 20 },
      { moto: "e", rider: 2, position: 2, points: 20 },
      { moto: "l", rider: 2, position: 1, points: 20 },
      { moto: "l", rider: 1, position: 2, points: 20 },
    ],
    expected: {
      rounds: ["early", "late"],
      classes: {
        Pro: pro([
          { rider: 2, position: 1, total: 40, entered: 2, motos: [[20], [20]] },
          { rider: 1, position: 2, total: 40, entered: 2, motos: [[20], [20]] },
        ]),
      },
    },
  },
  {
    name: "A complete tie shares a position (rows in name order)",
    table: null,
    events: one,
    motos: [{ key: "m1", event: "r1", motoNumber: 1 }],
    results: [
      { moto: "m1", rider: 3, position: 1 },
      { moto: "m1", rider: 4, position: 2, dnf: true },
      { moto: "m1", rider: 2, position: 3, dns: true },
      { moto: "m1", rider: 1, position: 4, dns: true },
    ],
    expected: {
      rounds: ["r1"],
      classes: {
        Pro: pro([
          { rider: 3, position: 1, total: 25, entered: 1, motos: [[25]] },
          { rider: 4, position: 2, total: 0, entered: 1, motos: [[0]] },
          { rider: 1, position: 3, total: 0, entered: 1, motos: [[0]] },
          { rider: 2, position: 3, total: 0, entered: 1, motos: [[0]] },
        ]),
      },
    },
  },
  {
    name: "Olympic series: place scores, DNF/DNS/missed-moto penalties, lowest wins, finishers first",
    table: { method: "lowest_positions", scale: [] },
    events: one,
    motos: [{ key: "m1", event: "r1", motoNumber: 1 }, { key: "m2", event: "r1", motoNumber: 2 }],
    results: [
      { moto: "m1", rider: 1, position: 1 },
      { moto: "m1", rider: 2, position: 2 },
      { moto: "m1", rider: 3, position: 3, dnf: true },
      { moto: "m1", rider: 4, position: 4, dns: true },
      { moto: "m2", rider: 2, position: 1 },
      { moto: "m2", rider: 1, position: 2 },
      { moto: "m2", rider: 3, position: 3, dnf: true },
    ],
    // 3 starters per moto: DNF = max(3, 20) = 20, DNS or missed = 3 + 30 = 33.
    // Riders 1 and 2 tie on 3: rider 2 won the last moto.
    expected: {
      rounds: ["r1"],
      classes: {
        Pro: pro([
          { rider: 2, position: 1, total: 3, entered: 1, motos: [[2, 1]] },
          { rider: 1, position: 2, total: 3, entered: 1, motos: [[1, 2]] },
          { rider: 3, position: 3, total: 40, entered: 1, motos: [[20, 20]] },
          { rider: 4, position: 4, total: 66, entered: 1, motos: [[33, 33]] },
        ], false, true),
      },
    },
  },
  {
    name: "Several classes; unlisted events, other clubs' events, practice and unfinished motos don't count",
    table: null,
    events: [
      { key: "r1", date: "2026-05-01" },
      { key: "x1", date: "2026-05-15", listed: false },
      { key: "o1", date: "2026-05-20", otherClub: true },
    ],
    motos: [
      { key: "p1", event: "r1", motoNumber: 1 },
      { key: "v1", event: "r1", motoNumber: 2, raceClass: "Vet" },
      { key: "pr", event: "r1", motoNumber: 3, type: "practice" },
      { key: "ns", event: "r1", motoNumber: 4, status: "scheduled" },
      { key: "xp", event: "x1", motoNumber: 1 },
      { key: "op", event: "o1", motoNumber: 1 },
    ],
    results: [
      { moto: "p1", rider: 1, position: 1, points: 25 },
      { moto: "p1", rider: 2, position: 2, points: 22 },
      { moto: "v1", rider: 3, position: 1, points: 25 },
      { moto: "v1", rider: 4, position: 2, points: 22 },
      { moto: "v1", rider: 1, position: 3, points: 20 },
      { moto: "pr", rider: 2, position: 1, points: 25 },
      { moto: "ns", rider: 2, position: 1, points: 25 },
      { moto: "xp", rider: 2, position: 1, points: 25 },
      { moto: "op", rider: 2, position: 1, points: 25 },
    ],
    expected: {
      rounds: ["r1"],
      classes: {
        Pro: pro([
          { rider: 1, position: 1, total: 25, entered: 1, motos: [[25]] },
          { rider: 2, position: 2, total: 22, entered: 1, motos: [[22]] },
        ]),
        Vet: pro([
          { rider: 3, position: 1, total: 25, entered: 1, motos: [[25]] },
          { rider: 4, position: 2, total: 22, entered: 1, motos: [[22]] },
          { rider: 1, position: 3, total: 20, entered: 1, motos: [[20]] },
        ]),
      },
    },
  },
  {
    name: "Class links: only linked classes count, and a linked event counts without being listed",
    table: null,
    events: [
      { key: "r1", date: "2026-05-01", classSeries: { Pro: ["this"], Vet: ["other"] } },
      { key: "r2", date: "2026-06-01", listed: false, classSeries: { Vet: ["this"] } },
      { key: "r3", date: "2026-07-01" },
    ],
    motos: [
      { key: "a", event: "r1", motoNumber: 1 },
      { key: "b", event: "r1", motoNumber: 2, raceClass: "Vet" },
      { key: "c", event: "r2", motoNumber: 1 },
      { key: "d", event: "r2", motoNumber: 2, raceClass: "Vet" },
      { key: "e", event: "r3", motoNumber: 1 },
      { key: "f", event: "r3", motoNumber: 2, raceClass: "Vet" },
    ],
    results: [
      { moto: "a", rider: 1, position: 1, points: 25 },
      { moto: "a", rider: 2, position: 2, points: 22 },
      { moto: "b", rider: 3, position: 1, points: 25 },
      { moto: "c", rider: 1, position: 1, points: 25 },
      { moto: "d", rider: 3, position: 1, points: 25 },
      { moto: "d", rider: 4, position: 2, points: 22 },
      { moto: "e", rider: 2, position: 1, points: 25 },
      { moto: "e", rider: 1, position: 2, points: 18 },
      { moto: "f", rider: 4, position: 1, points: 20 },
      { moto: "f", rider: 3, position: 2, points: 22 },
    ],
    expected: {
      rounds: ["r1", "r2", "r3"],
      classes: {
        Pro: pro([
          { rider: 2, position: 1, total: 47, entered: 2, motos: [[22], [25]] },
          { rider: 1, position: 2, total: 43, entered: 2, motos: [[25], [18]] },
        ]),
        Vet: pro([
          { rider: 3, position: 1, total: 47, entered: 2, motos: [[25], [22]] },
          { rider: 4, position: 2, total: 42, entered: 2, motos: [[22], [20]] },
        ]),
      },
    },
  },
  {
    name: "Official only when every counted race of the class is finalized",
    table: null,
    events: one,
    motos: [
      { key: "p1", event: "r1", motoNumber: 1, finalized: true },
      { key: "p2", event: "r1", motoNumber: 2, finalized: true },
      { key: "v1", event: "r1", motoNumber: 3, raceClass: "Vet", finalized: true },
      { key: "v2", event: "r1", motoNumber: 4, raceClass: "Vet" },
    ],
    results: [
      { moto: "p1", rider: 1, position: 1, points: 25 },
      { moto: "p2", rider: 1, position: 1, points: 25 },
      { moto: "v1", rider: 2, position: 1, points: 25 },
      { moto: "v2", rider: 2, position: 1, points: 25 },
    ],
    expected: {
      rounds: ["r1"],
      classes: {
        Pro: pro([{ rider: 1, position: 1, total: 50, entered: 1, motos: [[25, 25]] }], true),
        Vet: pro([{ rider: 2, position: 1, total: 50, entered: 1, motos: [[25, 25]] }], false),
      },
    },
  },
  {
    name: "Enduro tests (All Classes) split by the rider's class; only stored points count, DNF or not",
    table: null,
    events: one,
    motos: [
      { key: "t1", event: "r1", motoNumber: 1, type: "enduro_test", raceClass: "All Classes" },
      { key: "t2", event: "r1", motoNumber: 2, type: "enduro_test", raceClass: "All Classes" },
    ],
    results: [
      { moto: "t1", rider: 1, position: 1, points: 0, raceClass: "Pro" },
      { moto: "t1", rider: 2, position: 2, points: 22, raceClass: "Pro" },
      { moto: "t1", rider: 3, position: 1, points: 0, raceClass: "Vet" },
      { moto: "t2", rider: 1, position: 1, points: 25, raceClass: "Pro" },
      { moto: "t2", rider: 2, position: 2, dnf: true, points: 0, raceClass: "Pro" },
      { moto: "t2", rider: 3, position: 1, raceClass: "Vet" },
    ],
    expected: {
      rounds: ["r1"],
      classes: {
        Pro: pro([
          { rider: 1, position: 1, total: 25, entered: 1, motos: [[0, 25]] },
          { rider: 2, position: 2, total: 22, entered: 1, motos: [[22, 0]] },
        ]),
        Vet: pro([{ rider: 3, position: 1, total: 0, entered: 1, motos: [[0, 0]] }]),
      },
    },
  },
  {
    name: "Main Event Only series table on unstored points: heats score 0",
    table: { method: "highest_points", scale: [10, 8, 6], mainEventOnly: true },
    events: one,
    motos: [
      { key: "h", event: "r1", motoNumber: 1, type: "heat" },
      { key: "m", event: "r1", motoNumber: 2, type: "main" },
    ],
    results: [
      { moto: "h", rider: 1, position: 1 },
      { moto: "h", rider: 2, position: 2 },
      { moto: "m", rider: 2, position: 1 },
      { moto: "m", rider: 1, position: 2 },
    ],
    expected: {
      rounds: ["r1"],
      classes: {
        Pro: pro([
          { rider: 2, position: 1, total: 10, entered: 1, motos: [[0, 10]] },
          { rider: 1, position: 2, total: 8, entered: 1, motos: [[0, 8]] },
        ]),
      },
    },
  },
];
