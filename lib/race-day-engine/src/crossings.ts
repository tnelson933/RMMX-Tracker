/**
 * What a transponder crossing does to a race (race-day engine). Pure: each
 * server reads the race's crossings and results, asks these rules, and writes
 * the answer inside its own per-race serialization (the website's moto lock,
 * the desktop's SQLite transaction), so reads stay in order.
 */
import {
  compareStandings,
  computeFinishAt,
  everyoneFinished,
  finishGraceMs,
  lapTimeToMs,
  scoreRider,
  type RiderScore,
  type ScoringMoto,
} from "./lapScoring";

/**
 * Reads of one rider closer together than this are one pass (a reader reports
 * a tag dozens of times as it goes by). A class's minimum lap time is only a
 * flag on results, never a reason to drop a read: short arena laps are real.
 */
export const BURST_DUPLICATE_MS = 10_000;

/** A finished race keeps its riders for this long: their reads aren't laps in someone else's race. */
export const RECENTLY_FINISHED_MS = 30 * 60_000;

/** A transponder number as stored and compared: trimmed; compared without case. */
export function normalizeTag(raw: string): string {
  return raw.trim();
}

export function sameTag(a: string | null | undefined, b: string | null | undefined): boolean {
  return a != null && b != null && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Is this read the same pass as one already stored (within BURST_DUPLICATE_MS either way)? */
export function isBurstDuplicate(time: Date, stored: Date[]): boolean {
  return stored.some(t => Math.abs(time.getTime() - t.getTime()) < BURST_DUPLICATE_MS);
}

/**
 * Where to look for the rider a transponder number belongs to, in order. Each
 * server runs the lookups against its own database and takes the first match.
 *  - team: a group race member's tag scores for the team (its captain);
 *  - eventAssignment: the tag assigned to a rider at this event;
 *  - anyEventAssignment: (practice only) a tag assigned at any event, so
 *    riders who didn't enter today still get practice laps;
 *  - registration: the transponder on this event's registration;
 *  - profile: any transponder the rider owns (one per bike), then older fields;
 *  - checkedInBib: readers that send bib numbers: a checked-in rider's bib.
 */
export type RiderLookupStep = "team" | "eventAssignment" | "anyEventAssignment" | "registration" | "profile" | "checkedInBib";

export function riderLookupSteps(motoType: string | null | undefined): RiderLookupStep[] {
  return motoType === "practice"
    ? ["team", "eventAssignment", "anyEventAssignment", "registration", "profile", "checkedInBib"]
    : ["team", "eventAssignment", "registration", "profile", "checkedInBib"];
}

/** A race as the routing rule needs it. */
export interface RoutingMoto {
  id: number;
  type: string | null;
  status: string | null;
  lineupRiderIds: number[];
  completedAt: Date | null;
}

/**
 * Staggered starts run several races at once over one timing line: a read
 * routed to `moto` belongs to the running race in that event whose start list
 * has the rider. Riders in no start list (or unknown tags) stay with `moto`.
 * A rider whose own race finished within RECENTLY_FINISHED_MS gets
 * "finished": their cool-down lap must not score in someone else's race.
 */
export function pickMotoForRider(
  moto: RoutingMoto,
  others: RoutingMoto[],
  riderId: number | null,
  nowMs: number,
): number | "finished" {
  if (moto.type === "practice" || moto.type === "enduro_test") return moto.id;
  if (moto.lineupRiderIds.length === 0 || riderId == null) return moto.id;
  if (moto.lineupRiderIds.includes(riderId)) return moto.id;
  const theirs = others.filter(m => m.id !== moto.id && m.type !== "practice" && m.type !== "enduro_test" && m.lineupRiderIds.includes(riderId));
  const running = theirs.find(m => m.status === "in_progress");
  if (running) return running.id;
  const justFinished = theirs.some(m => m.status === "completed" && m.completedAt && nowMs - m.completedAt.getTime() < RECENTLY_FINISHED_MS);
  return justFinished ? "finished" : moto.id;
}

/**
 * Lap numbers and lap times along one rider's (or one unknown tag's) reads, in
 * time order (then storage order): lap 1 runs from the race's start, each
 * later lap from the previous read.
 */
export function lapSequence(startedAt: Date, reads: Array<{ id: number; time: Date }>): Array<{ id: number; lapNumber: number; lapTimeMs: number }> {
  const sorted = [...reads].sort((x, y) => x.time.getTime() - y.time.getTime() || x.id - y.id);
  return sorted.map((r, i) => ({
    id: r.id,
    lapNumber: i + 1,
    lapTimeMs: Math.max(0, r.time.getTime() - (i === 0 ? startedAt : sorted[i - 1].time).getTime()),
  }));
}

/**
 * What happens to a rider's stored result after their laps are rebuilt: no
 * reads left removes it (before places are worked out, so no place is left
 * empty); otherwise it is updated, or added once they have a lap.
 */
export function riderResultChange(hasResult: boolean, readsLeft: number, score: RiderScore): "delete" | "update" | "insert" | "none" {
  if (hasResult) return readsLeft === 0 ? "delete" : "update";
  return score.lapTimes.length > 0 ? "insert" : "none";
}

/** Laps and race time of one rider after their checkered flag (cool-down laps don't count). */
export function scoreRiderInRace(scoring: ScoringMoto, byRider: Map<number, Date[]>, riderId: number): RiderScore {
  const finishAt = computeFinishAt(scoring, [...byRider.values()]);
  return scoreRider(scoring, byRider.get(riderId) ?? [], finishAt);
}

/**
 * Places for a race's results: most laps first, then least time; DNF and DNS
 * last. Lap times may be ms or older "M:SS.cc" text. Returns ids in place order.
 */
export function rankResults(results: Array<{ id: number; lapTimes: unknown; dnf: boolean | number | null; dns: boolean | number | null }>): number[] {
  return results
    .map((r) => {
      const laps = Array.isArray(r.lapTimes) ? r.lapTimes : [];
      return { id: r.id, laps: laps.length, totalMs: laps.reduce((sum: number, t) => sum + (lapTimeToMs(t) ?? 0), 0), out: !!(r.dnf || r.dns) };
    })
    .sort(compareStandings)
    .map(r => r.id);
}

/** The check-in whose bib a new result carries: the one in the race's class, else the rider's first. `checkins` in storage order. */
export function checkinForResult<T extends { raceClass: string | null }>(checkins: T[], raceClass: string | null): T | undefined {
  return checkins.find(c => c.raceClass === raceClass) ?? checkins[0];
}

/**
 * Should a flagged timed race close now? Once every rider still racing has
 * taken the checkered flag, or a grace period after the leader's finish has
 * passed (lapped riders who pulled off never cross again). `outRiderIds` are
 * DNF/DNS riders.
 */
export function timedRaceShouldClose(scoring: ScoringMoto, byRider: Map<number, Date[]>, outRiderIds: Set<number>, nowMs: number): boolean {
  const finishAt = computeFinishAt(scoring, [...byRider.values()]);
  if (!finishAt) return false;
  const scores = [...byRider.entries()].map(([id, times]) => ({ id, score: scoreRider(scoring, times, finishAt), out: outRiderIds.has(id) }));
  const leader = scores.filter(x => !x.out).sort((x, y) => compareStandings(
    { laps: x.score.lapTimes.length, totalMs: x.score.totalMs },
    { laps: y.score.lapTimes.length, totalMs: y.score.totalMs },
  ))[0];
  const graceOver = nowMs > finishAt.getTime() + finishGraceMs(leader?.score.lapTimes ?? []);
  return everyoneFinished(scores) || graceOver;
}

/** A forgotten practice session stops taking reads this long after it started. */
export const PRACTICE_LIVE_WINDOW_MS = 12 * 60 * 60_000;

/** Is a running practice session still live (started within PRACTICE_LIVE_WINDOW_MS)? */
export function practiceStillLive(startedAt: Date | null, nowMs: number): boolean {
  return !!startedAt && nowMs - startedAt.getTime() < PRACTICE_LIVE_WINDOW_MS;
}
