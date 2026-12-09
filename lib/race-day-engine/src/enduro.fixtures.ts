/**
 * Characterization fixtures for enduro time-check penalties and test positions.
 *
 * The same events are loaded into the website's database (Postgres,
 * api-server/src/lib/enduroCharacterization.test.ts) and the desktop's
 * (SQLite, local-server/src/lib/enduroCharacterization.test.ts). Each side
 * runs fetchEnduroPenaltyMap and recomputeEnduroPositionsForEvent (and
 * rerankEnduroTest on its own), and the results are compared with `expected`.
 * `cloud` / `desktop` would pin a side's own answer if they ever differ.
 *
 * Rules pinned here (both servers, 2026-12-09):
 * - Penalty = whole minutes early/late (floored) x earlySecPerMin / lateSecPerMin,
 *   so anything under a minute is free.
 * - DQ only when strictly past earlyDqMinutes / lateDqMinutes; a DQ check adds 0 s.
 * - A check with no arrival, no target for the rider's class, or no (or a
 *   malformed) start time adds nothing. A rider with no arrivals is not in the map.
 * - Penalty seconds never change a test's positions; only a DQ does (ranked last).
 *
 * Times are 2026-11-30; America/Denver is UTC-7 that day. Pure data: no imports.
 */

export interface EnduroFixtureConfig {
  earlySecPerMin: number;
  lateSecPerMin: number;
  earlyDqMinutes: number | null;
  lateDqMinutes: number | null;
  timezone: string | null;
}

export interface EnduroFixtureTarget {
  raceClass: string;
  durationMs: number;
  startTimeOfDay?: string | null;
}

export interface EnduroFixtureCheck {
  key: string;
  checkNumber: number;
  targets: EnduroFixtureTarget[];
}

export interface EnduroFixtureResult {
  key: string;
  test: string;
  rider: number;
  raceClass: string;
  /** Position stored before re-ranking (deliberately wrong). */
  stored: number;
  /** Completed run times (ms). */
  laps: number[];
  dnf?: boolean;
  dns?: boolean;
}

export interface EnduroExpected {
  /** Penalty map by rider number; riders not listed must be absent. */
  penalties: Record<number, { penaltySeconds: number; disqualified: boolean }>;
  /** Position per result key after re-ranking. */
  positions: Record<string, number>;
}

export interface EnduroFixture {
  name: string;
  config: EnduroFixtureConfig | null;
  /** Rows are inserted in this order (check numbers need not be sorted). */
  checks: EnduroFixtureCheck[];
  registrations?: Array<{ rider: number; raceClass: string; status?: string }>;
  checkins?: Array<{ rider: number; raceClass: string; checkedIn: boolean }>;
  /** `at` is an ISO UTC instant. */
  arrivals: Array<{ rider: number; check: string; at: string }>;
  tests: Array<{ key: string; motoNumber: number; lapCount: number }>;
  results: EnduroFixtureResult[];
  expected?: EnduroExpected;
  cloud?: EnduroExpected;
  desktop?: EnduroExpected;
}

/** Denver local time (MST, UTC-7) on 2026-11-30 as an ISO UTC instant. */
const mst = (hhmmss: string): string => {
  const [h, m, s] = hhmmss.split(":").map(Number);
  const utcH = h + 7;
  const day = utcH >= 24 ? "12-01" : "11-30";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `2026-${day}T${pad(utcH % 24)}:${pad(m)}:${pad(s ?? 0)}.000Z`;
};

const MIN = 60_000;
const STD: EnduroFixtureConfig = {
  earlySecPerMin: 60,
  lateSecPerMin: 30,
  earlyDqMinutes: null,
  lateDqMinutes: null,
  timezone: "America/Denver",
};
/** Pro: start 09:00, due after `mins`. */
const pro = (mins: number): EnduroFixtureTarget => ({ raceClass: "Pro", durationMs: mins * MIN, startTimeOfDay: "09:00" });
const ok = (penaltySeconds = 0) => ({ penaltySeconds, disqualified: false });
const regs = (...riders: number[]) => riders.map((rider) => ({ rider, raceClass: "Pro" }));
const t1 = [{ key: "t1", motoNumber: 1, lapCount: 1 }];

export const ENDURO_FIXTURES: EnduroFixture[] = [
  {
    name: "On time at every check: no penalty; test ranked by time",
    config: STD,
    checks: [{ key: "c1", checkNumber: 1, targets: [pro(30)] }, { key: "c2", checkNumber: 2, targets: [pro(90)] }],
    registrations: regs(1, 2),
    arrivals: [
      { rider: 1, check: "c1", at: mst("09:30:00") }, { rider: 1, check: "c2", at: mst("10:30:00") },
      { rider: 2, check: "c1", at: mst("09:30:00") }, { rider: 2, check: "c2", at: mst("10:30:00") },
    ],
    tests: t1,
    results: [
      { key: "r1", test: "t1", rider: 1, raceClass: "Pro", stored: 1, laps: [100_000] },
      { key: "r2", test: "t1", rider: 2, raceClass: "Pro", stored: 2, laps: [90_000] },
    ],
    expected: { penalties: { 1: ok(), 2: ok() }, positions: { r1: 2, r2: 1 } },
  },
  {
    name: "Early: whole minutes early x 60 s; under a minute early is free",
    config: STD,
    checks: [{ key: "c1", checkNumber: 1, targets: [pro(30)] }],
    registrations: regs(1, 2, 3),
    arrivals: [
      { rider: 1, check: "c1", at: mst("09:26:30") }, // 3.5 min early -> 3
      { rider: 2, check: "c1", at: mst("09:29:00") }, // 1 min early
      { rider: 3, check: "c1", at: mst("09:29:30") }, // 30 s early
    ],
    tests: t1,
    results: [
      { key: "r1", test: "t1", rider: 1, raceClass: "Pro", stored: 3, laps: [100_000] },
      { key: "r2", test: "t1", rider: 2, raceClass: "Pro", stored: 3, laps: [101_000] },
      { key: "r3", test: "t1", rider: 3, raceClass: "Pro", stored: 3, laps: [102_000] },
    ],
    expected: { penalties: { 1: ok(180), 2: ok(60), 3: ok(0) }, positions: { r1: 1, r2: 2, r3: 3 } },
  },
  {
    name: "Late: whole minutes late x 30 s; 59 s late is free",
    config: STD,
    checks: [{ key: "c1", checkNumber: 1, targets: [pro(30)] }],
    registrations: regs(1, 2, 3),
    arrivals: [
      { rider: 1, check: "c1", at: mst("09:32:59") }, // 2.98 min late -> 2
      { rider: 2, check: "c1", at: mst("09:40:00") }, // 10 min late
      { rider: 3, check: "c1", at: mst("09:30:59") }, // 59 s late
    ],
    tests: t1,
    results: [
      { key: "r1", test: "t1", rider: 1, raceClass: "Pro", stored: 1, laps: [120_000] },
      { key: "r2", test: "t1", rider: 2, raceClass: "Pro", stored: 1, laps: [110_000] },
      { key: "r3", test: "t1", rider: 3, raceClass: "Pro", stored: 1, laps: [100_000] },
    ],
    expected: { penalties: { 1: ok(60), 2: ok(300), 3: ok(0) }, positions: { r1: 3, r2: 2, r3: 1 } },
  },
  {
    name: "Early and late across three checks add up (checks inserted out of order)",
    config: STD,
    checks: [
      { key: "c3", checkNumber: 3, targets: [pro(120)] }, // due 11:00
      { key: "c1", checkNumber: 1, targets: [pro(30)] }, // due 09:30
      { key: "c2", checkNumber: 2, targets: [pro(75)] }, // due 10:15
    ],
    registrations: regs(1, 2),
    arrivals: [
      { rider: 1, check: "c1", at: mst("09:28:00") }, // 2 early: 120
      { rider: 1, check: "c2", at: mst("10:20:30") }, // 5.5 late: 150
      { rider: 1, check: "c3", at: mst("11:00:00") }, // on time
      { rider: 2, check: "c1", at: mst("09:31:00") }, // 1 late: 30
      { rider: 2, check: "c2", at: mst("10:14:00") }, // 1 early: 60
      { rider: 2, check: "c3", at: mst("10:59:59") }, // 1 s early: 0
    ],
    tests: t1,
    results: [
      { key: "r1", test: "t1", rider: 1, raceClass: "Pro", stored: 2, laps: [100_000] },
      { key: "r2", test: "t1", rider: 2, raceClass: "Pro", stored: 1, laps: [200_000] },
    ],
    expected: { penalties: { 1: ok(270), 2: ok(90) }, positions: { r1: 1, r2: 2 } },
  },
  {
    name: "DQ limits: exactly 15 late / 5 early is penalised, one second past is a DQ (0 s) and ranks last",
    config: { ...STD, earlyDqMinutes: 5, lateDqMinutes: 15 },
    checks: [{ key: "c1", checkNumber: 1, targets: [pro(30)] }],
    registrations: regs(1, 2, 3, 4),
    arrivals: [
      { rider: 1, check: "c1", at: mst("09:45:00") }, // 15 late: 450
      { rider: 2, check: "c1", at: mst("09:45:01") }, // DQ
      { rider: 3, check: "c1", at: mst("09:25:00") }, // 5 early: 300
      { rider: 4, check: "c1", at: mst("09:24:59") }, // DQ
    ],
    tests: t1,
    results: [
      { key: "r1", test: "t1", rider: 1, raceClass: "Pro", stored: 4, laps: [100_000] },
      { key: "r2", test: "t1", rider: 2, raceClass: "Pro", stored: 1, laps: [90_000] },
      { key: "r3", test: "t1", rider: 3, raceClass: "Pro", stored: 2, laps: [110_000] },
      { key: "r4", test: "t1", rider: 4, raceClass: "Pro", stored: 1, laps: [80_000] },
    ],
    expected: {
      penalties: { 1: ok(450), 2: { penaltySeconds: 0, disqualified: true }, 3: ok(300), 4: { penaltySeconds: 0, disqualified: true } },
      positions: { r1: 1, r3: 2, r2: 3, r4: 4 },
    },
  },
  {
    name: "A time-check DQ ranks last on every test, after no-run, DNF and DNS riders; other checks still add seconds",
    config: { ...STD, earlyDqMinutes: 5 },
    checks: [{ key: "c1", checkNumber: 1, targets: [pro(30)] }, { key: "c2", checkNumber: 2, targets: [pro(60)] }],
    registrations: regs(1, 2, 3, 4, 5, 6),
    arrivals: [
      { rider: 1, check: "c1", at: mst("09:20:00") }, // 10 early: DQ
      { rider: 1, check: "c2", at: mst("10:02:00") }, // 2 late: 60
      { rider: 2, check: "c1", at: mst("09:30:00") },
      { rider: 2, check: "c2", at: mst("10:00:00") },
      { rider: 3, check: "c1", at: mst("09:30:00") },
    ],
    tests: [{ key: "t1", motoNumber: 1, lapCount: 2 }, { key: "t2", motoNumber: 2, lapCount: 2 }],
    results: [
      { key: "a1", test: "t1", rider: 1, raceClass: "Pro", stored: 1, laps: [50_000, 50_000] },
      { key: "b1", test: "t1", rider: 2, raceClass: "Pro", stored: 2, laps: [60_000, 60_000] },
      { key: "c1", test: "t1", rider: 3, raceClass: "Pro", stored: 3, laps: [55_000] },
      { key: "d1", test: "t1", rider: 4, raceClass: "Pro", stored: 4, laps: [], dnf: true },
      { key: "e1", test: "t1", rider: 5, raceClass: "Pro", stored: 5, laps: [], dns: true },
      { key: "f1", test: "t1", rider: 6, raceClass: "Pro", stored: 6, laps: [] },
      { key: "a2", test: "t2", rider: 1, raceClass: "Pro", stored: 1, laps: [40_000, 40_000] },
      { key: "b2", test: "t2", rider: 2, raceClass: "Pro", stored: 2, laps: [70_000, 70_000] },
    ],
    expected: {
      penalties: { 1: { penaltySeconds: 60, disqualified: true }, 2: ok(), 3: ok() },
      positions: { a1: 6, b1: 1, c1: 2, f1: 3, d1: 4, e1: 5, a2: 2, b2: 1 },
    },
  },
  {
    name: "No arrival at a check adds nothing (not a DQ); a rider with no arrivals is absent from the map",
    config: { ...STD, lateDqMinutes: 10 },
    checks: [{ key: "c1", checkNumber: 1, targets: [pro(30)] }, { key: "c2", checkNumber: 2, targets: [pro(60)] }],
    registrations: regs(1, 2, 3),
    arrivals: [
      { rider: 1, check: "c1", at: mst("09:31:00") }, // 1 late: 30; missed c2
      { rider: 3, check: "c2", at: mst("10:00:00") }, // missed c1
    ],
    tests: t1,
    results: [
      { key: "r1", test: "t1", rider: 1, raceClass: "Pro", stored: 1, laps: [100_000] },
      { key: "r2", test: "t1", rider: 2, raceClass: "Pro", stored: 1, laps: [90_000] },
      { key: "r3", test: "t1", rider: 3, raceClass: "Pro", stored: 1, laps: [95_000] },
    ],
    expected: { penalties: { 1: ok(30), 3: ok(0) }, positions: { r2: 1, r3: 2, r1: 3 } },
  },
  {
    name: "Several classes: each class has its own target; a class with no target adds nothing; ranked within class",
    config: STD,
    checks: [{
      key: "c1",
      checkNumber: 1,
      targets: [pro(30), { raceClass: "Vet", durationMs: 40 * MIN, startTimeOfDay: "09:10" }], // Pro due 09:30, Vet 09:50
    }],
    registrations: [
      { rider: 1, raceClass: "Pro" }, { rider: 2, raceClass: "Pro" },
      { rider: 3, raceClass: "Vet" }, { rider: 4, raceClass: "Vet" },
      { rider: 5, raceClass: "Women" },
    ],
    arrivals: [
      { rider: 1, check: "c1", at: mst("09:50:00") }, // Pro 20 late: 600
      { rider: 2, check: "c1", at: mst("09:30:00") },
      { rider: 3, check: "c1", at: mst("09:50:00") },
      { rider: 4, check: "c1", at: mst("09:45:00") }, // Vet 5 early: 300
      { rider: 5, check: "c1", at: mst("09:50:00") }, // no Women target
    ],
    tests: t1,
    results: [
      { key: "p1", test: "t1", rider: 1, raceClass: "Pro", stored: 2, laps: [100_000] },
      { key: "p2", test: "t1", rider: 2, raceClass: "Pro", stored: 1, laps: [120_000] },
      { key: "v3", test: "t1", rider: 3, raceClass: "Vet", stored: 1, laps: [130_000] },
      { key: "v4", test: "t1", rider: 4, raceClass: "Vet", stored: 2, laps: [125_000] },
      { key: "w5", test: "t1", rider: 5, raceClass: "Women", stored: 3, laps: [200_000] },
    ],
    expected: {
      penalties: { 1: ok(600), 2: ok(), 3: ok(), 4: ok(300), 5: ok() },
      positions: { p1: 1, p2: 2, v4: 1, v3: 2, w5: 1 },
    },
  },
  {
    name: "Rider class for targets: checked-in entry, then any check-in row, then non-void registration; 'All Classes' ignored; trimmed",
    config: STD,
    checks: [{
      key: "c1",
      checkNumber: 1,
      targets: [pro(30), { raceClass: "Vet", durationMs: 40 * MIN, startTimeOfDay: "09:10" }],
    }],
    // All arrive 09:40: as Pro 10 late (300), as Vet 10 early (600).
    registrations: [
      { rider: 1, raceClass: "Vet" },
      { rider: 2, raceClass: "Pro" },
      { rider: 3, raceClass: "Pro", status: "void" },
      { rider: 3, raceClass: "Vet" },
      { rider: 4, raceClass: "All Classes" },
      { rider: 6, raceClass: " Pro " },
    ],
    checkins: [
      { rider: 1, raceClass: "Pro", checkedIn: true },
      { rider: 2, raceClass: "Vet", checkedIn: false },
      { rider: 5, raceClass: "Vet", checkedIn: false },
      { rider: 5, raceClass: "Pro", checkedIn: true },
    ],
    arrivals: [1, 2, 3, 4, 5, 6].map((rider) => ({ rider, check: "c1", at: mst("09:40:00") })),
    tests: t1,
    results: [1, 2, 3, 4, 5, 6].map((rider) => ({
      key: `r${rider}`, test: "t1", rider, raceClass: "Open", stored: 7 - rider, laps: [99_000 + rider * 1_000],
    })),
    expected: {
      penalties: { 1: ok(300), 2: ok(600), 3: ok(600), 4: ok(0), 5: ok(300), 6: ok(300) },
      positions: { r1: 1, r2: 2, r3: 3, r4: 4, r5: 5, r6: 6 },
    },
  },
  {
    name: "Penalties don't break a tie on a test: equal runs and total share a place; fewer runs rank after",
    config: STD,
    checks: [{ key: "c1", checkNumber: 1, targets: [pro(30)] }],
    registrations: regs(1, 2, 3, 4),
    arrivals: [
      { rider: 1, check: "c1", at: mst("09:40:00") }, // 300
      { rider: 2, check: "c1", at: mst("09:30:00") },
    ],
    tests: [{ key: "t1", motoNumber: 1, lapCount: 2 }],
    results: [
      { key: "r1", test: "t1", rider: 1, raceClass: "Pro", stored: 2, laps: [50_000, 50_000] },
      { key: "r2", test: "t1", rider: 2, raceClass: "Pro", stored: 1, laps: [40_000, 60_000] },
      { key: "r3", test: "t1", rider: 3, raceClass: "Pro", stored: 1, laps: [60_000, 60_000] },
      { key: "r4", test: "t1", rider: 4, raceClass: "Pro", stored: 1, laps: [30_000] },
    ],
    expected: { penalties: { 1: ok(300), 2: ok() }, positions: { r1: 1, r2: 1, r3: 3, r4: 4 } },
  },
  {
    name: "No penalty config: empty map, arrivals ignored even 2 hours late",
    config: null,
    checks: [{ key: "c1", checkNumber: 1, targets: [pro(30)] }],
    registrations: regs(1, 2),
    arrivals: [{ rider: 1, check: "c1", at: mst("11:30:00") }],
    tests: t1,
    results: [
      { key: "r1", test: "t1", rider: 1, raceClass: "Pro", stored: 2, laps: [100_000] },
      { key: "r2", test: "t1", rider: 2, raceClass: "Pro", stored: 1, laps: [110_000] },
    ],
    expected: { penalties: {}, positions: { r1: 1, r2: 2 } },
  },
  {
    name: "UTC time zone; checks with no or a malformed start time add nothing",
    config: { ...STD, timezone: "UTC" },
    checks: [
      { key: "c1", checkNumber: 1, targets: [{ raceClass: "Pro", durationMs: 30 * MIN, startTimeOfDay: null }] },
      { key: "c2", checkNumber: 2, targets: [{ raceClass: "Pro", durationMs: 30 * MIN, startTimeOfDay: "9:5" }] },
      { key: "c3", checkNumber: 3, targets: [{ raceClass: "Pro", durationMs: 30 * MIN, startTimeOfDay: "16:00" }] }, // due 16:30Z
    ],
    registrations: regs(1, 2),
    arrivals: [
      { rider: 1, check: "c1", at: "2026-11-30T20:00:00.000Z" },
      { rider: 1, check: "c2", at: "2026-11-30T20:00:00.000Z" },
      { rider: 1, check: "c3", at: "2026-11-30T16:33:00.000Z" }, // 3 late: 90
      { rider: 2, check: "c3", at: "2026-11-30T16:30:00.000Z" },
    ],
    tests: t1,
    results: [
      { key: "r1", test: "t1", rider: 1, raceClass: "Pro", stored: 2, laps: [100_000] },
      { key: "r2", test: "t1", rider: 2, raceClass: "Pro", stored: 2, laps: [100_000] },
    ],
    expected: { penalties: { 1: ok(90), 2: ok() }, positions: { r1: 1, r2: 1 } },
  },
];

/** computeEnduroPenalty on its own (pure on both sides). */
export interface EnduroPenaltyCase {
  name: string;
  arrival: string;
  target: EnduroFixtureTarget;
  config: EnduroFixtureConfig;
  expected: { penaltySeconds: number; disqualified: boolean; diffMinutes: number };
}

export const ENDURO_PENALTY_CASES: EnduroPenaltyCase[] = [
  { name: "on time", arrival: mst("09:30:00"), target: pro(30), config: STD, expected: { penaltySeconds: 0, disqualified: false, diffMinutes: 0 } },
  { name: "90 s late floors to 1 min", arrival: mst("09:31:30"), target: pro(30), config: STD, expected: { penaltySeconds: 30, disqualified: false, diffMinutes: 1.5 } },
  { name: "2 min 15 s early floors to 2 min", arrival: mst("09:27:45"), target: pro(30), config: STD, expected: { penaltySeconds: 120, disqualified: false, diffMinutes: -2.25 } },
  { name: "exactly at the late DQ limit is penalised", arrival: mst("09:45:00"), target: pro(30), config: { ...STD, lateDqMinutes: 15 }, expected: { penaltySeconds: 450, disqualified: false, diffMinutes: 15 } },
  { name: "past the early DQ limit: DQ, 0 s", arrival: mst("09:24:00"), target: pro(30), config: { ...STD, earlyDqMinutes: 5 }, expected: { penaltySeconds: 0, disqualified: true, diffMinutes: -6 } },
  { name: "no start time", arrival: mst("12:00:00"), target: { raceClass: "Pro", durationMs: 30 * MIN, startTimeOfDay: null }, config: STD, expected: { penaltySeconds: 0, disqualified: false, diffMinutes: 0 } },
  { name: "malformed start time", arrival: mst("12:00:00"), target: { raceClass: "Pro", durationMs: 30 * MIN, startTimeOfDay: "9:5" }, config: STD, expected: { penaltySeconds: 0, disqualified: false, diffMinutes: 0 } },
  { name: "part-minute duration (90 s)", arrival: mst("09:03:00"), target: { raceClass: "Pro", durationMs: 90_000, startTimeOfDay: "09:00" }, config: STD, expected: { penaltySeconds: 30, disqualified: false, diffMinutes: 1.5 } },
  {
    // Shared quirk: time of day only, no date, so a check due after midnight
    // reads an on-time 00:10 arrival as 1440 minutes early.
    name: "due past midnight: an on-time arrival counts as 24 h early",
    arrival: mst("00:10:00").replace("11-30", "12-01"),
    target: { raceClass: "Pro", durationMs: 20 * MIN, startTimeOfDay: "23:50" },
    config: STD,
    expected: { penaltySeconds: 86_400, disqualified: false, diffMinutes: -1440 },
  },
];
