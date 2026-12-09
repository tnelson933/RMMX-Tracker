/**
 * Characterization fixtures for live leaderboard ORDER (race-day engine).
 *
 * Each fixture is one race: riders with transponder tags, optional result rows
 * stored before any read (hand-entered places, a DNF or DNS marked by the
 * flagger), and transponder reads at times relative to the start. Both
 * servers' tests (api-server/src/lib/leaderboardCharacterization.test.ts on
 * Postgres and local-server/src/routes/leaderboardCharacterization.test.ts on
 * SQLite) store the rows, feed every read through their own crossing intake in
 * order, then call their own buildLeaderboard and compare its rows with
 * `expected`. Where today's two servers disagree, `cloud` / `desktop` pin each
 * side's own answer.
 *
 * timing.fixtures.ts already covers intake (duplicates, unknown tags, bibs,
 * lap-count and timed finishes) with simple in-order fields; these cover how
 * the board ranks riders.
 *
 * Pure data: no imports.
 */

export interface LeaderboardFixtureRider {
  /** Fixture-local rider number (the servers add their own id offset). */
  rider: number;
  tag: string;
  /** In the race's start list (default true). */
  inLineup?: boolean;
}

/** A race result stored before the reads (as a flagger or a hand entry would). */
export interface LeaderboardFixtureResult {
  /** Fixture-local row number: the row's id is the side's base + this (rows are inserted in array order). */
  row: number;
  rider: number;
  position: number;
  /** Lap times, ms. */
  laps: number[];
  dnf?: boolean;
  dns?: boolean;
}

export interface LeaderboardFixtureRead {
  /** A rider's tag (made unique per race by each side). */
  tag: string;
  /** Milliseconds after the race started. */
  atMs: number;
}

export interface LeaderboardFixture {
  name: string;
  raceStyle?: string;
  moto: { type?: string; lapCount?: number | null };
  riders: LeaderboardFixtureRider[];
  results?: LeaderboardFixtureResult[];
  reads: LeaderboardFixtureRead[];
  expected?: LeaderboardOutcome;
  cloud?: LeaderboardOutcome;
  desktop?: LeaderboardOutcome;
}

/** What is compared: the board's rows in order, and the fastest-lap callout's rider. */
export interface LeaderboardOutcome {
  rows: Array<{
    rider: number;
    position: number | null;
    laps: number;
    gap: string;
    bestLapMs: number | null;
    dnf?: boolean;
    dns?: boolean;
  }>;
  fastestLapRider: number | null;
}

export const LEADERBOARD_FIXTURES: LeaderboardFixture[] = [
  {
    name: "more laps beats fewer, even with a faster pace",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }],
    reads: [
      { tag: "T1", atMs: 50_000 }, { tag: "T2", atMs: 70_000 },
      { tag: "T1", atMs: 100_000 }, { tag: "T2", atMs: 140_000 },
      { tag: "T2", atMs: 210_000 },
    ],
    expected: {
      rows: [
        { rider: 2, position: 1, laps: 3, gap: "Leader", bestLapMs: 70_000 },
        { rider: 1, position: 2, laps: 2, gap: "+1 lap", bestLapMs: 50_000 },
      ],
      fastestLapRider: 1,
    },
  },
  {
    name: "equal laps: the earlier last crossing leads (a pass on lap 2)",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }],
    reads: [
      { tag: "T1", atMs: 60_000 }, { tag: "T2", atMs: 62_000 },
      { tag: "T2", atMs: 118_000 }, { tag: "T1", atMs: 125_000 },
    ],
    expected: {
      rows: [
        { rider: 2, position: 1, laps: 2, gap: "Leader", bestLapMs: 56_000 },
        { rider: 1, position: 2, laps: 2, gap: "+0:07.00", bestLapMs: 65_000 },
      ],
      fastestLapRider: 2,
    },
  },
  {
    name: "lapped riders: one and two laps down, behind the riders on the lead lap",
    moto: { type: "heat", lapCount: 10 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }, { rider: 3, tag: "T3" }, { rider: 4, tag: "T4" }],
    reads: [
      { tag: "T1", atMs: 40_000 }, { tag: "T2", atMs: 45_000 }, { tag: "T3", atMs: 70_000 },
      { tag: "T1", atMs: 80_000 }, { tag: "T2", atMs: 90_000 }, { tag: "T4", atMs: 100_000 },
      { tag: "T1", atMs: 120_000 }, { tag: "T2", atMs: 135_000 }, { tag: "T3", atMs: 140_000 },
    ],
    expected: {
      rows: [
        { rider: 1, position: 1, laps: 3, gap: "Leader", bestLapMs: 40_000 },
        { rider: 2, position: 2, laps: 3, gap: "+0:15.00", bestLapMs: 45_000 },
        { rider: 3, position: 3, laps: 2, gap: "+1 lap", bestLapMs: 70_000 },
        { rider: 4, position: 4, laps: 1, gap: "+2 laps", bestLapMs: null },
      ],
      fastestLapRider: 1,
    },
  },
  {
    name: "riders in the start list with no crossing yet are not on the board",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }, { rider: 3, tag: "T3" }],
    reads: [{ tag: "T2", atMs: 65_000 }],
    expected: {
      rows: [{ rider: 2, position: 1, laps: 1, gap: "Leader", bestLapMs: null }],
      fastestLapRider: null,
    },
  },
  {
    name: "a DNF drops below everyone still racing, even with more laps",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }, { rider: 3, tag: "T3" }],
    results: [{ row: 1, rider: 1, position: 1, laps: [60_000, 60_000, 60_000], dnf: true }],
    reads: [{ tag: "T2", atMs: 70_000 }, { tag: "T3", atMs: 75_000 }],
    expected: {
      rows: [
        { rider: 2, position: 1, laps: 1, gap: "Leader", bestLapMs: null },
        { rider: 3, position: 2, laps: 1, gap: "+0:05.00", bestLapMs: null },
        { rider: 1, position: 3, laps: 3, gap: "DNF", bestLapMs: 60_000, dnf: true },
      ],
      // The callout only counts riders still racing (and no crossings were stored for rider 1).
      fastestLapRider: null,
    },
  },
  {
    name: "riders out: a DNF with a lap ahead of a DNS, both after the field",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }, { rider: 3, tag: "T3" }],
    results: [
      { row: 1, rider: 1, position: 1, laps: [], dns: true },
      { row: 2, rider: 2, position: 2, laps: [60_000], dnf: true },
    ],
    reads: [{ tag: "T3", atMs: 80_000 }, { tag: "T3", atMs: 150_000 }],
    expected: {
      rows: [
        { rider: 3, position: 1, laps: 2, gap: "Leader", bestLapMs: 70_000 },
        { rider: 2, position: 2, laps: 1, gap: "DNF", bestLapMs: null, dnf: true },
        { rider: 1, position: 3, laps: 0, gap: "DNS", bestLapMs: null, dns: true },
      ],
      fastestLapRider: 3,
    },
  },
  {
    name: "cross_country: same order rule, but lap 1 counts for the best lap",
    raceStyle: "cross_country",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }],
    reads: [
      { tag: "T1", atMs: 50_000 }, { tag: "T2", atMs: 55_000 },
      { tag: "T2", atMs: 115_000 }, { tag: "T1", atMs: 120_000 },
    ],
    expected: {
      rows: [
        { rider: 2, position: 1, laps: 2, gap: "Leader", bestLapMs: 55_000 },
        { rider: 1, position: 2, laps: 2, gap: "+0:05.00", bestLapMs: 50_000 },
      ],
      fastestLapRider: 1,
    },
  },
  {
    name: "a dead heat: same laps, same crossing times",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }],
    reads: [
      { tag: "T2", atMs: 60_000 }, { tag: "T1", atMs: 60_000 },
      { tag: "T1", atMs: 120_000 }, { tag: "T2", atMs: 120_000 },
    ],
    expected: {
      rows: [
        { rider: 2, position: 1, laps: 2, gap: "Leader", bestLapMs: 60_000 },
        { rider: 1, position: 2, laps: 2, gap: "+0:00.00", bestLapMs: 60_000 },
      ],
      fastestLapRider: 2,
    },
  },
  {
    name: "stored places only (no reads): the board follows them, a DNF in first is not the leader",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }, { rider: 3, tag: "T3" }],
    results: [
      { row: 1, rider: 1, position: 1, laps: [50_000, 50_000], dnf: true },
      { row: 2, rider: 2, position: 2, laps: [60_000, 60_000] },
      { row: 3, rider: 3, position: 3, laps: [61_000, 61_000, 61_000] },
    ],
    reads: [],
    expected: {
      rows: [
        { rider: 1, position: 1, laps: 2, gap: "DNF", bestLapMs: 50_000, dnf: true },
        { rider: 2, position: 2, laps: 2, gap: "Leader", bestLapMs: 60_000 },
        { rider: 3, position: 3, laps: 3, gap: "+1:03.00", bestLapMs: 61_000 },
      ],
      fastestLapRider: null,
    },
  },
  {
    name: "two results stored at the same place: the order between them",
    moto: { type: "heat", lapCount: 5 },
    riders: [{ rider: 1, tag: "T1" }, { rider: 2, tag: "T2" }, { rider: 3, tag: "T3" }],
    // Rider 3's row is written first but has the higher id.
    results: [
      { row: 3, rider: 3, position: 2, laps: [61_000, 61_000] },
      { row: 2, rider: 2, position: 2, laps: [62_000, 62_000] },
      { row: 1, rider: 1, position: 1, laps: [60_000, 60_000] },
    ],
    reads: [],
    expected: {
      rows: [
        { rider: 1, position: 1, laps: 2, gap: "Leader", bestLapMs: 60_000 },
        { rider: 2, position: 2, laps: 2, gap: "+0:04.00", bestLapMs: 62_000 },
        { rider: 3, position: 2, laps: 2, gap: "+0:02.00", bestLapMs: 61_000 },
      ],
      fastestLapRider: null,
    },
    // Both servers break a tied place by row id (ORDER BY position, id).
  },
];
