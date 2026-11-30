/**
 * Race lineups (race-day engine, slice 3): which races an event gets, who is in
 * each and in what gate order. Pure rules; each server loads riders, existing
 * races and seeding data, calls these, and saves the plan.
 *
 * Owner decisions (2026-11-30):
 *  - Race kind follows the event: Supercross format runs heats and a Main;
 *    motocross and cross country / desert run motos; enduro runs motos or
 *    special tests, the organizer's pick.
 *  - The organizer picks checked-in riders only, or every registered rider
 *    (lineups made the night before check-in).
 *  - "Prior round finish" seeds from this event's latest finished round, or
 *    from a previous event the organizer picks; "series points" from the
 *    series the organizer picks (leaders first).
 *  - A class with a finished race keeps it; only its unfinished rounds are
 *    rebuilt. On Supercross a class with a finished race is left alone.
 */
import { compareOverall, countFinishes, isLowerBetter, motoStatus, type OverallRow } from "./overallOrder";

export type GatePick = "random" | "practice" | "prior_round_finish" | "first_registered" | "series_points";

const GATE_PICKS: GatePick[] = ["random", "practice", "prior_round_finish", "first_registered", "series_points"];

/** The organizer's gate pick (old field names still accepted). */
export function gatePickFrom(body: { gatePickMethod?: unknown; gateSeedingMethod?: unknown; usePracticeSeeding?: unknown }): GatePick {
  const g = body.gatePickMethod;
  if (typeof g === "string" && (GATE_PICKS as string[]).includes(g)) return g as GatePick;
  if (g != null && g !== "") return "random";
  const legacy: Record<string, GatePick> = {
    practice_fastest_lap: "practice", previous_round: "prior_round_finish", registration_order: "first_registered",
    series_points: "series_points", random: "random",
  };
  if (typeof body.gateSeedingMethod === "string" && legacy[body.gateSeedingMethod]) return legacy[body.gateSeedingMethod];
  return body.usePracticeSeeding ? "practice" : "random";
}

export type RaceStyle = "motocross" | "enduro" | "cross_country" | string | null | undefined;

/** What a generated race is: a Supercross heat, a moto, or an enduro special test. */
export function raceTypeFor(opts: { raceStyle: RaceStyle; supercross: boolean; enduroRaceType?: unknown }): "heat" | "moto" | "enduro_test" {
  if (opts.supercross) return "heat";
  if (opts.raceStyle === "enduro" && opts.enduroRaceType === "enduro_test") return "enduro_test";
  return "moto";
}

/** Races that run as motos or heats (both fill and score the same way). */
export function isQualifyingRace(type: string | null | undefined): boolean {
  return type === "heat" || type === "moto";
}

/** Round of a race: "Moto N" (or "Test N") in its name, else a Main is round 2 and anything else round 1. */
export function roundOf(m: { name: string | null; type: string | null }): number {
  const nameMatch = (m.name ?? "").match(/\b(?:Moto|Test)\s+(\d+)\b/i);
  if (nameMatch) return parseInt(nameMatch[1], 10);
  return m.type === "main" ? 2 : 1;
}

export interface LineupRider {
  riderId: number;
  raceClass: string;
  bibNumber: string | null;
  rfidNumber: string | null;
  firstName: string | null;
  lastName: string | null;
  checkedIn: boolean;
}

export interface LineupEntry {
  position: number;
  riderId: number;
  riderName: string;
  bibNumber: string | null;
  rfidNumber: string | null;
  checkedIn?: boolean;
}

export function lineupEntries(riders: LineupRider[]): LineupEntry[] {
  return riders.map((r, i) => ({
    position: i + 1,
    riderId: r.riderId,
    riderName: `${r.firstName ?? ""} ${r.lastName ?? ""}`.trim() || `Rider #${r.riderId}`,
    bibNumber: r.bibNumber,
    rfidNumber: r.rfidNumber,
    checkedIn: r.checkedIn,
  }));
}

/** A rider's earlier finish used for gate picks (lower is better). */
export interface PriorFinish { position: number; bestLapMs: number | null }

export interface SeedData {
  /** riderId → 1 for the first registration, 2 for the next, … */
  registrationOrder?: Map<number, number>;
  /** riderId → best practice lap. */
  practiceBestLap?: Map<number, number>;
  /** class → riderId → earlier finish. */
  priorFinish?: Map<string, Map<number, PriorFinish>>;
  /** class → riderId → series points. */
  seriesPoints?: Map<string, Map<number, number>>;
}

function shuffle<T>(arr: T[], random: () => number): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** Riders of one class in gate-pick order (first pick first). Riders with nothing to go on go last. */
export function seedRiders(riders: LineupRider[], pick: GatePick, raceClass: string, data: SeedData, random: () => number = Math.random): LineupRider[] {
  const by = (key: (r: LineupRider) => number) => [...riders].sort((a, b) => key(a) - key(b));
  switch (pick) {
    case "first_registered":
      return by((r) => data.registrationOrder?.get(r.riderId) ?? Infinity);
    case "practice":
      return by((r) => data.practiceBestLap?.get(r.riderId) ?? Infinity);
    case "prior_round_finish": {
      const prior = data.priorFinish?.get(raceClass);
      return [...riders].sort((a, b) => {
        const pa = prior?.get(a.riderId), pb = prior?.get(b.riderId);
        return ((pa?.position ?? Infinity) - (pb?.position ?? Infinity)) || ((pa?.bestLapMs ?? Infinity) - (pb?.bestLapMs ?? Infinity));
      });
    }
    case "series_points": {
      const pts = data.seriesPoints?.get(raceClass);
      const points = (r: LineupRider) => pts?.get(r.riderId) ?? 0;
      const leaders = riders.filter((r) => points(r) > 0).sort((a, b) => points(b) - points(a));
      return [...leaders, ...shuffle(riders.filter((r) => points(r) <= 0), random)];
    }
    default:
      return shuffle([...riders], random);
  }
}

/**
 * Splits a class's seeded riders into heats of at most `ridersPerHeat`.
 * Seeded picks snake across heats (1st, 2nd, 3rd … then back) so heats are even;
 * a random pick fills heats in order.
 */
export function splitIntoGroups<T>(sorted: T[], ridersPerHeat: number | null | undefined, pick: GatePick): T[][] {
  const max = ridersPerHeat && ridersPerHeat > 0 ? ridersPerHeat : Infinity;
  const n = max === Infinity ? 1 : Math.max(1, Math.ceil(sorted.length / max));
  const groups: T[][] = Array.from({ length: n }, () => []);
  if (pick !== "random" && n > 1) {
    sorted.forEach((r, i) => {
      const round = Math.floor(i / n), at = i % n;
      groups[round % 2 === 0 ? at : n - 1 - at].push(r);
    });
    return groups;
  }
  const base = Math.floor(sorted.length / n), extra = sorted.length % n;
  let offset = 0;
  for (let g = 0; g < n; g++) {
    const size = base + (g < extra ? 1 : 0);
    groups[g] = sorted.slice(offset, offset + size);
    offset += size;
  }
  return groups;
}

/**
 * Orders races so a rider entered in several classes gets at least `minGap`
 * other races between theirs where possible (greedy: fewest riders short of
 * the gap, then the most breathing room; ties keep the original order).
 */
export function spaceRaces<T extends { riders: Array<{ riderId: number }> }>(tasks: T[], minGap: number): T[] {
  if (minGap <= 0 || tasks.length < 2) return tasks;
  const seen = new Map<number, number>();
  for (const t of tasks) for (const r of t.riders) seen.set(r.riderId, (seen.get(r.riderId) ?? 0) + 1);
  if (![...seen.values()].some((c) => c > 1)) return tasks;
  const remaining = tasks.map((_, i) => i);
  const last = new Map<number, number>();
  const out: T[] = [];
  while (remaining.length > 0) {
    const pos = out.length;
    let best = -1, bestShort = Infinity, bestRoom = -Infinity;
    for (const idx of remaining) {
      let short = 0, room = Infinity;
      for (const r of tasks[idx].riders) {
        const l = last.get(r.riderId);
        if (l == null) continue;
        const between = pos - l - 1; // races run in between
        if (between < minGap) short++;
        room = Math.min(room, between);
      }
      if (short < bestShort || (short === bestShort && room > bestRoom)) { best = idx; bestShort = short; bestRoom = room; }
    }
    remaining.splice(remaining.indexOf(best), 1);
    out.push(tasks[best]);
    for (const r of tasks[best].riders) last.set(r.riderId, pos);
  }
  return out;
}

/** "At least N races between a rider's races": 0 (off) to 3. */
export function minRacesBetweenFrom(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.min(3, Math.floor(n)) : 0;
}

export interface ExistingRace {
  id: number;
  name: string | null;
  type: string | null;
  raceClass: string | null;
  status: string | null;
  motoNumber: number | null;
}

export interface EventLineupRequest {
  /** one_moto / two_moto / three_moto. */
  raceFormat: unknown;
  classes: string[];
  ridersPerHeat: number | null | undefined;
  pick: GatePick;
  /** Only these rounds (1-based), or all. */
  rounds?: number[] | null;
  minRacesBetween: number;
  supercross: boolean;
  raceType: "heat" | "moto" | "enduro_test";
}

export interface PlannedRace {
  name: string;
  type: string;
  raceClass: string;
  motoNumber: number;
  riders: LineupRider[];
}

export type EventLineupPlan =
  | { ok: true; remove: number[]; create: PlannedRace[] }
  | { ok: false; running: string[] };

export function roundsInFormat(raceFormat: unknown): number {
  return raceFormat === "three_moto" ? 3 : raceFormat === "two_moto" ? 2 : 1;
}

/**
 * The races to remove and create when the organizer generates the event's lineups.
 * Finished races and practices are never touched; a race running right now refuses
 * the whole rebuild. `riders` are the riders to place (checked in, or every
 * registered rider when the organizer asks).
 */
export function planEventLineups(existing: ExistingRace[], req: EventLineupRequest, riders: LineupRider[], seeds: SeedData, random: () => number = Math.random): EventLineupPlan {
  const classes = req.classes.filter((c) => typeof c === "string" && c !== "");
  const rounds = req.rounds && req.rounds.length > 0 ? new Set(req.rounds) : null;
  const finished = (m: ExistingRace) => m.status === "completed";
  const inClass = (m: ExistingRace) => m.raceClass != null && classes.includes(m.raceClass) && m.type !== "practice";

  // Supercross: a class with a finished heat or Main keeps all its races as they are.
  const lockedClasses = new Set(req.supercross ? existing.filter((m) => inClass(m) && finished(m)).map((m) => m.raceClass!) : []);
  // Otherwise the rounds already run are kept and only later rounds are rebuilt.
  const roundsRun = new Map<string, number>();
  if (!req.supercross) {
    for (const m of existing) if (inClass(m) && finished(m)) roundsRun.set(m.raceClass!, Math.max(roundsRun.get(m.raceClass!) ?? 0, roundOf(m)));
  }

  const remove = existing.filter((m) => inClass(m) && !finished(m) && !lockedClasses.has(m.raceClass!) && (rounds === null || rounds.has(roundOf(m))));
  const running = remove.filter((m) => m.status === "in_progress");
  if (running.length > 0) return { ok: false, running: running.map((m) => m.name ?? "A race") };

  const removed = new Set(remove.map((m) => m.id));
  let motoNumber = existing.filter((m) => !removed.has(m.id)).reduce((mx, m) => Math.max(mx, m.motoNumber ?? 0), 0) + 1;

  const classGroups = classes
    .filter((cls) => !lockedClasses.has(cls))
    .map((cls) => ({ cls, groups: splitIntoGroups(seedRiders(riders.filter((r) => r.raceClass === cls), req.pick, cls, seeds, random), req.ridersPerHeat, req.pick) }))
    .filter((c) => c.groups.some((g) => g.length > 0));

  const create: PlannedRace[] = [];
  if (req.supercross) {
    // All heats of every class, then every class's Main.
    for (const { cls, groups } of classGroups) {
      groups.forEach((g, h) => create.push({ name: groups.length > 1 ? `${cls} Heat ${h + 1}` : `${cls} Heat`, type: "heat", raceClass: cls, motoNumber: motoNumber++, riders: g }));
    }
    for (const { cls } of classGroups) create.push({ name: `${cls} Main Event`, type: "main", raceClass: cls, motoNumber: motoNumber++, riders: [] });
    return { ok: true, remove: remove.map((m) => m.id), create };
  }

  // Every class runs round 1 before any class runs round 2.
  const total = roundsInFormat(req.raceFormat);
  const tasks: Array<Omit<PlannedRace, "motoNumber">> = [];
  const word = req.raceType === "enduro_test" ? "Test" : "Moto";
  for (let d = 1; d <= total; d++) {
    if (rounds !== null && !rounds.has(d)) continue;
    for (const { cls, groups } of classGroups) {
      if (d <= (roundsRun.get(cls) ?? 0)) continue;
      groups.forEach((g, h) => tasks.push({
        name: `${cls}${groups.length > 1 ? ` Div ${h + 1}` : ""}${total > 1 ? ` ${word} ${d}` : ` ${word}`}`,
        type: req.raceType, raceClass: cls, riders: g,
      }));
    }
  }
  for (const t of spaceRaces(tasks, req.minRacesBetween)) create.push({ ...t, motoNumber: motoNumber++ });
  return { ok: true, remove: remove.map((m) => m.id), create };
}

/** The finished races of the latest round of each class (for "prior round finish" seeding). */
export function latestRoundRaceIds(races: ExistingRace[]): number[] {
  const done = races.filter((m) => m.status === "completed" && m.raceClass != null && m.type !== "practice");
  const latest = new Map<string, number>();
  for (const m of done) latest.set(m.raceClass!, Math.max(latest.get(m.raceClass!) ?? 0, roundOf(m)));
  return done.filter((m) => roundOf(m) === latest.get(m.raceClass!)).map((m) => m.id);
}

export interface SeedResultRow {
  riderId: number;
  raceClass: string;
  position: number | null;
  dnf?: boolean | number | null;
  dns?: boolean | number | null;
}

/** class → rider → best finish in the given races (DNF/DNS after every finisher), best lap breaking ties. */
export function priorFinishSeeds(results: SeedResultRow[], bestLapByRider: Map<number, number> = new Map()): Map<string, Map<number, PriorFinish>> {
  const out = new Map<string, Map<number, PriorFinish>>();
  for (const r of results) {
    const pos = r.dnf || r.dns || r.position == null ? 9999 : r.position;
    const cls = out.get(r.raceClass) ?? new Map<number, PriorFinish>();
    out.set(r.raceClass, cls);
    const had = cls.get(r.riderId);
    if (!had || pos < had.position) cls.set(r.riderId, { position: pos, bestLapMs: bestLapByRider.get(r.riderId) ?? null });
  }
  return out;
}

export interface EventResultRow extends SeedResultRow {
  points: number | null;
  /** Run order of the race the result is from. */
  motoNumber: number | null;
}

/** class → rider → overall place in a previous event (its points, ties by last race). */
export function eventStandingSeeds(results: EventResultRow[], scoringMethod: string | null | undefined): Map<string, Map<number, PriorFinish>> {
  const lower = isLowerBetter(scoringMethod);
  const byClass = new Map<string, Map<number, EventResultRow[]>>();
  for (const r of results) {
    const cls = byClass.get(r.raceClass) ?? new Map<number, EventResultRow[]>();
    byClass.set(r.raceClass, cls);
    cls.set(r.riderId, [...(cls.get(r.riderId) ?? []), r]);
  }
  const out = new Map<string, Map<number, PriorFinish>>();
  for (const [cls, riders] of byClass) {
    const rows = [...riders].map(([riderId, rs]) => {
      const lastFirst = [...rs].sort((a, b) => (b.motoNumber ?? 0) - (a.motoNumber ?? 0));
      const finishedRows = rs.filter((x) => !x.dnf && !x.dns && x.position != null);
      const row: OverallRow = {
        total: rs.reduce((s, x) => s + (x.points ?? 0), 0),
        finishedAny: finishedRows.length > 0,
        lastMotoFinish: lastFirst[0] && !lastFirst[0].dnf && !lastFirst[0].dns ? lastFirst[0].position : null,
        finishCounts: countFinishes(finishedRows.map((x) => x.position)),
        motoStatuses: lastFirst.map((x) => motoStatus({ dnf: !!x.dnf, dns: !!x.dns })),
      };
      return { riderId, row };
    });
    rows.sort((a, b) => compareOverall(a.row, b.row, lower));
    out.set(cls, new Map(rows.map((r, i) => [r.riderId, { position: i + 1, bestLapMs: null }])));
  }
  return out;
}

/** class → rider → series points. */
export function seriesPointSeeds(rows: Array<{ riderId: number; raceClass: string; totalPoints: number | null }>): Map<string, Map<number, number>> {
  const out = new Map<string, Map<number, number>>();
  for (const r of rows) {
    const cls = out.get(r.raceClass) ?? new Map<number, number>();
    out.set(r.raceClass, cls);
    cls.set(r.riderId, Number(r.totalPoints ?? 0));
  }
  return out;
}

// ── Supercross: heats to the Main ────────────────────────────────────────────

export interface HeatForMain {
  id: number;
  motoNumber: number | null;
  status?: string | null;
  lineup: LineupEntry[];
}

export interface HeatResult { riderId: number; position: number; dnf?: boolean | number | null; dns?: boolean | number | null; bibNumber?: string | null }

/** Riders per heat that go to the Main when it fills by itself: 30% of the average heat, at least 1. */
export function autoTopPerHeat(heats: HeatForMain[]): number {
  const total = heats.reduce((s, h) => s + h.lineup.length, 0);
  return Math.max(1, Math.round((heats.length > 0 ? total / heats.length : 0) * 0.3));
}

/** The Main fills by itself only once every heat of the class is finished. */
export function allHeatsFinished(heats: HeatForMain[]): boolean {
  return heats.length > 0 && heats.every((h) => h.status === "completed");
}

/** The Main's lineup: each heat's top finishers (by its start list when it has no results), heats in run order. */
export function mainEventLineup(heats: HeatForMain[], resultsByHeat: Map<number, HeatResult[]>, topPerHeat: number): LineupEntry[] {
  const top = Math.max(1, Math.floor(Number(topPerHeat) || 1));
  const taken = new Set<number>();
  const out: LineupEntry[] = [];
  const ordered = [...heats].sort((a, b) => ((a.motoNumber ?? 0) - (b.motoNumber ?? 0)) || (a.id - b.id));
  for (const heat of ordered) {
    const results = resultsByHeat.get(heat.id) ?? [];
    if (results.length > 0) {
      const finishers = results.filter((r) => !r.dnf && !r.dns).sort((a, b) => a.position - b.position).slice(0, top);
      for (const r of finishers) {
        if (taken.has(r.riderId)) continue;
        taken.add(r.riderId);
        const fromLineup = heat.lineup.find((l) => l.riderId === r.riderId);
        out.push({ position: 0, riderId: r.riderId, riderName: fromLineup?.riderName ?? `Rider #${r.riderId}`, bibNumber: r.bibNumber ?? fromLineup?.bibNumber ?? null, rfidNumber: fromLineup?.rfidNumber ?? null });
      }
    } else {
      for (const l of [...heat.lineup].sort((a, b) => a.position - b.position).slice(0, top)) {
        if (taken.has(l.riderId)) continue;
        taken.add(l.riderId);
        out.push({ position: 0, riderId: l.riderId, riderName: l.riderName, bibNumber: l.bibNumber ?? null, rfidNumber: l.rfidNumber ?? null });
      }
    }
  }
  out.forEach((e, i) => { e.position = i + 1; });
  return out;
}
