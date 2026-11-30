/**
 * Characterization fixtures for live timing (race-day engine, slice 2).
 *
 * Each fixture is one race: riders with transponder tags, the race's settings,
 * and transponder reads at times relative to the start. Both servers' tests
 * (api-server/src/lib/timingCharacterization.test.ts on Postgres and
 * local-server/src/routes/timingCharacterization.test.ts on SQLite) load it,
 * feed every read through their own crossing intake in order, and compare the
 * stored results and the live leaderboard with `expected`. Where today's two
 * servers disagree, `cloud` / `desktop` pin each side's own answer.
 *
 * Pure data: no imports.
 */

export interface TimingFixtureRider {
  /** Fixture-local rider number (the servers add their own id offset). */
  rider: number;
  tag: string;
  raceClass?: string;
  /** In the race's start list (default true). */
  inLineup?: boolean;
  /** Checked in with this bib number. */
  bib?: string;
  /** The tag is assigned at another event of the club, not this one. */
  assignedElsewhere?: boolean;
}

export interface TimingFixtureRead {
  /** A rider's tag, or any text the reader sent (a bib, an unknown tag). */
  tag: string;
  /** Send `tag` exactly as written (default: the rider's tag made unique per race). */
  raw?: boolean;
  /** Milliseconds after the race started (a timed race's reads stay under 290 s: it starts "now"). */
  atMs: number;
}

export interface TimingFixture {
  name: string;
  raceStyle?: string;
  moto: {
    type?: string;
    lapCount?: number | null;
    timeLimitMs?: number | null;
    plusLaps?: number | null;
  };
  /** The event's minimum lap time, ms (reads closer together are dropped). */
  minLapMs?: number | null;
  riders: TimingFixtureRider[];
  reads: TimingFixtureRead[];
  /** Run the race clock at this many ms after the start (timed races finish). */
  clockAtMs?: number;
  expected?: TimingOutcome;
  cloud?: TimingOutcome;
  desktop?: TimingOutcome;
}

/** What is compared after the reads (and the clock tick, if any). */
export interface TimingOutcome {
  /** The race's status afterwards. */
  status: string;
  /** Stored results in finishing order. */
  results: Array<{ rider: number; position: number; laps: number[]; dnf?: boolean }>;
  /** Reads stored without a rider (unknown tags), as sent (without the per-race suffix). */
  unassigned?: string[];
  /** Live leaderboard rows in order (rider, laps completed, finished). */
  leaderboard?: Array<{ rider: number; laps: number; finished?: boolean }>;
}

const lapsOf = (n: number, ms: number) => Array.from({ length: n }, () => ms);

export const TIMING_FIXTURES: TimingFixture[] = [
  {
    name: "lap race: three riders, three laps each",
    moto: { type: "heat", lapCount: 3 },
    riders: [
      { rider: 1, tag: "T1" },
      { rider: 2, tag: "T2" },
      { rider: 3, tag: "T3" },
    ],
    reads: [
      { tag: "T1", atMs: 60_000 }, { tag: "T2", atMs: 61_000 }, { tag: "T3", atMs: 62_000 },
      { tag: "T1", atMs: 120_000 }, { tag: "T2", atMs: 122_000 }, { tag: "T3", atMs: 124_000 },
      { tag: "T1", atMs: 180_000 }, { tag: "T2", atMs: 183_000 }, { tag: "T3", atMs: 186_000 },
    ],
    expected: {status: "in_progress", results: [{rider: 1, position: 1, laps: [60000, 60000, 60000]}, {rider: 2, position: 2, laps: [61000, 61000, 61000]}, {rider: 3, position: 3, laps: [62000, 62000, 62000]}], leaderboard: [{rider: 1, laps: 3}, {rider: 2, laps: 3}, {rider: 3, laps: 3}]},
  },
  {
    name: "a second read within 10 seconds is a duplicate",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }],
    reads: [{ tag: "T1", atMs: 60_000 }, { tag: "T1", atMs: 65_000 }, { tag: "T1", atMs: 125_000 }],
    expected: {status: "in_progress", results: [{rider: 1, position: 1, laps: [60000, 65000]}], leaderboard: [{rider: 1, laps: 2}]},
  },
  {
    name: "a read before the race started is not stored",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }],
    reads: [{ tag: "T1", atMs: -5_000 }, { tag: "T1", atMs: 60_000 }],
    expected: {status: "in_progress", results: [{rider: 1, position: 1, laps: [60000]}], leaderboard: [{rider: 1, laps: 1}]},
  },
  {
    name: "a short lap still counts (minimum lap time only flags, never drops)",
    moto: { type: "heat", lapCount: 5 },
    minLapMs: 30_000,
    riders: [{ rider: 1, tag: "T1" }],
    reads: [{ tag: "T1", atMs: 60_000 }, { tag: "T1", atMs: 75_000 }],
    expected: {status: "in_progress", results: [{rider: 1, position: 1, laps: [60000, 15000]}], leaderboard: [{rider: 1, laps: 2}]},
  },
  {
    name: "an unknown tag is stored without a rider",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }],
    reads: [{ tag: "T1", atMs: 60_000 }, { tag: "ZZZ999", raw: true, atMs: 61_000 }],
    expected: {status: "in_progress", results: [{rider: 1, position: 1, laps: [60000]}], leaderboard: [{rider: 1, laps: 1}], unassigned: ["ZZZ999"]},
  },
  {
    name: "a reader that sends bib numbers",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1", bib: "42" }],
    reads: [{ tag: "42", raw: true, atMs: 60_000 }],
    // Owner 2026-11-30: both credit the checked-in rider (the website used to store an unknown tag).
    expected: {status: "in_progress", results: [{rider: 1, position: 1, laps: [60000]}], leaderboard: [{rider: 1, laps: 1}]},
  },
  {
    name: "a tag sent with a trailing space",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }],
    reads: [{ tag: "T1", atMs: 60_000 }, { tag: "T1 ", atMs: 120_000 }],
    expected: {status: "in_progress", results: [{rider: 1, position: 1, laps: [60000, 60000]}], leaderboard: [{rider: 1, laps: 2}]},
  },
  {
    name: "laps after the leader finished the last lap: each rider's own finish",
    moto: { type: "heat", lapCount: 2 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }],
    reads: [
      { tag: "T1", atMs: 60_000 }, { tag: "T2", atMs: 70_000 },
      { tag: "T1", atMs: 120_000 }, { tag: "T2", atMs: 140_000 },
      { tag: "T1", atMs: 180_000 }, { tag: "T2", atMs: 210_000 },
    ],
    expected: {status: "in_progress", results: [{rider: 1, position: 1, laps: [60000, 60000]}, {rider: 2, position: 2, laps: [70000, 70000]}], leaderboard: [{rider: 1, laps: 2}, {rider: 2, laps: 2}]},
  },
  {
    name: "timed race: time limit plus one lap, the clock finishes it",
    moto: { type: "heat", timeLimitMs: 150_000, plusLaps: 1 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }],
    reads: [
      { tag: "T1", atMs: 60_000 }, { tag: "T2", atMs: 65_000 },
      { tag: "T1", atMs: 120_000 }, { tag: "T2", atMs: 130_000 },
      { tag: "T1", atMs: 180_000 }, { tag: "T2", atMs: 195_000 },
      { tag: "T1", atMs: 240_000 }, { tag: "T2", atMs: 260_000 },
    ],
    clockAtMs: 600_000,
    expected: {status: "completed", results: [{rider: 1, position: 1, laps: [60000, 60000, 60000, 60000]}, {rider: 2, position: 2, laps: [65000, 65000, 65000, 65000]}], leaderboard: [{rider: 1, laps: 4}, {rider: 2, laps: 4}]},
  },

  {
    name: "practice race: a rider whose tag is assigned at another event",
    moto: { type: "practice" },
    riders: [{ rider: 1, tag: "T1", assignedElsewhere: true, inLineup: false }],
    reads: [{ tag: "T1", atMs: 60_000 }, { tag: "T1", atMs: 120_000 }],
    // Owner 2026-11-30: practice recognises tags from any event on both.
    expected: {status: "in_progress", results: [{rider: 1, position: 1, laps: [60000, 60000]}], leaderboard: [{rider: 1, laps: 2}]},
  },
  {
    name: "a transponder number with an underscore matches only itself",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "A_1" }],
    reads: [{ tag: "AB1", atMs: 60_000 }, { tag: "A_1", atMs: 61_000 }],
    // Owner 2026-11-30: exact matches (the website treated "_" as "any character").
    expected: {status: "in_progress", results: [{rider: 1, position: 1, laps: [61000]}], leaderboard: [{rider: 1, laps: 1}], unassigned: ["AB1"]},
  },
];

export { lapsOf };
