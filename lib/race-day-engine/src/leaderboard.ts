/**
 * The live leaderboard snapshot (race-day engine): what live timing pages, the
 * announcer and every SSE viewer receive. Pure: each server loads the race's
 * results, a few crossings and its course, and this builds the same snapshot
 * on both. Display only: nothing here scores a lap (see lapScoring.ts).
 *
 * Fastest-lap rule (.agents/memory/fastest-lap-eligibility.md): lap 1 is left
 * out of best laps only when the event's race style is exactly "motocross".
 */
import type { MotoSectors } from "./sectors";
import { latestSplitGaps } from "./sectors";

// ── Lap time text ────────────────────────────────────────────────────────────

/** Milliseconds as "M:SS.cc" ("0:00.00" for zero or less). */
export function formatLapTime(ms: number): string {
  if (ms <= 0) return "0:00.00";
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const centis = Math.floor((ms % 1000) / 10);
  return `${minutes}:${String(seconds).padStart(2, "0")}.${String(centis).padStart(2, "0")}`;
}

/** "M:SS.f" or "M:SS.ff" (or ".fff") as milliseconds; 0 when it can't be read. */
export function parseTimeToMs(t: string): number {
  try {
    const [minPart, rest] = t.split(":");
    const [secPart, fracPart] = rest.split(".");
    const frac = fracPart ? parseInt(fracPart.padEnd(3, "0").slice(0, 3), 10) : 0;
    const ms = (parseInt(minPart, 10) * 60 + parseInt(secPart, 10)) * 1000 + frac;
    return Number.isFinite(ms) ? ms : 0;
  } catch {
    return 0;
  }
}

/** A stored lap as milliseconds: a number, or an older `{ time: "M:SS.ff" }` entry; 0 otherwise. */
export function normalizeLapMs(val: unknown): number {
  if (typeof val === "number") return val;
  if (val && typeof val === "object" && "time" in val) return parseTimeToMs(String((val as { time: unknown }).time));
  return 0;
}

// ── Rows ─────────────────────────────────────────────────────────────────────

/** One stored race result with its rider's name, as either server loads it. */
export interface LeaderboardResultRow {
  position: number | null;
  riderId: number;
  firstName: string | null;
  lastName: string | null;
  bibNumber: string | null;
  lapTimes: unknown[];
  totalTime: string | null;
  dnf: boolean;
  dns: boolean;
}

export interface LeaderboardEntry {
  position: number | null;
  riderId: number;
  riderName: string;
  bibNumber: string | null;
  laps: number;
  lapTimes: string[];
  lastLapMs: number | null;
  lastLap: string | null;
  bestLapMs: number | null;
  bestLap: string | null;
  totalMs: number;
  totalTime: string | null;
  dnf: boolean;
  dns: boolean;
}

/**
 * Leaderboard rows from results already in finishing order (no place last).
 * The stored total is shown before the sum of the laps (hand-entered and
 * corrected results have one), except on an enduro test, where gaps use the
 * exact sum of the runs (the stored text is rounded to 1/100 s).
 * Group race: a result filed under a team's captain shows the team's name.
 */
export function leaderboardEntries(
  rows: LeaderboardResultRow[],
  opts: { raceStyle: string | null | undefined; motoType: string | null | undefined; teamNames?: Map<number, string> },
): LeaderboardEntry[] {
  const excludeFirstLapFromBest = opts.raceStyle === "motocross";
  const exactTotal = opts.motoType === "enduro_test";
  return rows.map((r) => {
    const raw = Array.isArray(r.lapTimes) ? r.lapTimes : [];
    const lapMs = raw.map(normalizeLapMs).filter(t => t > 0);
    const eligibleLapMs = raw.map(normalizeLapMs).filter((t, index) => (!excludeFirstLapFromBest || index >= 1) && t > 0);
    const storedTotalMs = r.totalTime ? parseTimeToMs(String(r.totalTime)) : 0;
    const lapTotalMs = lapMs.reduce((s, t) => s + t, 0);
    const totalMs = exactTotal ? (lapTotalMs || storedTotalMs) : (storedTotalMs || lapTotalMs);
    const lastMs = lapMs.at(-1) ?? null;
    const bestMs = eligibleLapMs.length ? Math.min(...eligibleLapMs) : null;
    return {
      position: r.position ?? null,
      riderId: r.riderId,
      riderName: opts.teamNames?.get(r.riderId)
        ?? ([r.firstName, r.lastName].filter(Boolean).join(" ") || (r.bibNumber ? `#${r.bibNumber}` : "Unknown rider")),
      bibNumber: r.bibNumber ?? null,
      laps: lapMs.length,
      lapTimes: lapMs.map(formatLapTime),
      lastLapMs: lastMs,
      lastLap: lastMs != null ? formatLapTime(lastMs) : null,
      bestLapMs: bestMs,
      bestLap: bestMs != null ? formatLapTime(bestMs) : null,
      totalMs,
      totalTime: r.totalTime ?? (lapTotalMs ? formatLapTime(lapTotalMs) : null),
      dnf: !!r.dnf,
      dns: !!r.dns,
    };
  });
}

/**
 * Each row's gap to the leader: the first rider still racing (a DNF/DNS can't
 * be the reference). Lapped riders show laps down; others the time behind.
 */
export function withLeaderboardGaps<T extends LeaderboardEntry>(entries: T[]): Array<T & { gap: string }> {
  const leader = entries.find(e => !e.dnf && !e.dns) ?? entries[0];
  return entries.map((entry) => {
    if (!leader || entry === leader) return { ...entry, gap: "Leader" };
    if (entry.dnf || entry.dns) return { ...entry, gap: entry.dns ? "DNS" : "DNF" };
    if (entry.laps > 0 && leader.laps > 0 && entry.laps < leader.laps) {
      return { ...entry, gap: `+${leader.laps - entry.laps} lap${leader.laps - entry.laps > 1 ? "s" : ""}` };
    }
    return { ...entry, gap: entry.totalMs > 0 && leader.totalMs > 0 ? `+${formatLapTime(entry.totalMs - leader.totalMs)}` : "—" };
  });
}

// ── Race callouts ────────────────────────────────────────────────────────────

type CalloutEntry = Pick<LeaderboardEntry, "position" | "riderId" | "riderName" | "bibNumber" | "laps" | "dnf" | "dns">;

/** The laps whose crossing order the callouts need: lap 1 and the field's last two complete laps. */
export function analyticsLapNumbers(entries: CalloutEntry[]): number[] {
  const active = entries.filter(e => !e.dnf && !e.dns);
  const fieldCompletedLaps = active.length > 0 ? Math.min(...active.map(e => e.laps)) : 0;
  return [...new Set([
    1,
    fieldCompletedLaps > 1 ? fieldCompletedLaps - 1 : null,
    fieldCompletedLaps > 0 ? fieldCompletedLaps : null,
  ].filter((lap): lap is number => lap != null))];
}

/** Order at the line per lap: a rider's first crossing in a lap counts (a replayed crossing adds nothing). */
export function positionsByLap(
  crossings: Array<{ riderId: number | null; lapNumber: number | null }>,
  eligibleRiderIds: Set<number>,
): Map<number, Map<number, number>> {
  const byLap = new Map<number, Map<number, number>>();
  for (const crossing of crossings) {
    if (crossing.riderId == null || !eligibleRiderIds.has(crossing.riderId) || crossing.lapNumber == null || crossing.lapNumber < 1) continue;
    const lapPositions = byLap.get(crossing.lapNumber) ?? new Map<number, number>();
    if (!lapPositions.has(crossing.riderId)) lapPositions.set(crossing.riderId, lapPositions.size + 1);
    byLap.set(crossing.lapNumber, lapPositions);
  }
  return byLap;
}

/**
 * Race callouts for the live timing screen and the announcer: biggest mover
 * on the last full lap, most passes and falling back since lap 1, and fastest
 * laps. `crossings` are the race's crossings on analyticsLapNumbers(), in
 * time order; `bestLaps` each rider's best lap (lap 1 left out for motocross).
 */
export function raceAnalytics(
  entries: CalloutEntry[],
  crossings: Array<{ riderId: number | null; lapNumber: number | null }>,
  bestLaps: Array<{ riderId: number | null; bestLapMs: number | null }>,
) {
  const activeEntries = entries.filter(entry => !entry.dnf && !entry.dns);
  const activeRiderIds = new Set(activeEntries.map(entry => entry.riderId));
  const fieldCompletedLaps = activeEntries.length > 0 ? Math.min(...activeEntries.map(entry => entry.laps)) : 0;
  const byLap = positionsByLap(crossings, activeRiderIds);
  const isCompleteFieldLap = (positions: Map<number, number> | undefined | null) =>
    !!positions
    && activeRiderIds.size > 0
    && activeRiderIds.size === positions.size
    && [...activeRiderIds].every(riderId => positions.has(riderId));
  const firstLapCandidate = byLap.get(1);
  const firstLapPositions = isCompleteFieldLap(firstLapCandidate) ? firstLapCandidate! : null;
  const latestLapCandidate = fieldCompletedLaps > 0 ? byLap.get(fieldCompletedLaps) : undefined;
  // "Last full lap" means every active rider has a unique crossing in that lap.
  // This protects the callout from inconsistent result rows or a partial field.
  const lastCompletedLap = isCompleteFieldLap(latestLapCandidate) ? fieldCompletedLaps : null;
  const previousLapPositions = lastCompletedLap && lastCompletedLap > 1 ? byLap.get(lastCompletedLap - 1) ?? null : null;
  const latestLapPositions = lastCompletedLap ? latestLapCandidate ?? null : null;
  const currentPositions = new Map(
    entries.filter(entry => !entry.dnf && !entry.dns && entry.position != null).map(entry => [entry.riderId, entry.position as number]),
  );
  const entryByRiderId = new Map(entries.map(entry => [entry.riderId, entry]));
  const describeRider = (riderId: number) => {
    const entry = entryByRiderId.get(riderId);
    return entry ? { riderId: entry.riderId, riderName: entry.riderName, bibNumber: entry.bibNumber } : null;
  };

  let movingUp: {
    riderId: number; riderName: string; bibNumber: string | null;
    positionsGained: number; fromPosition: number; toPosition: number; lapNumber: number;
  } | null = null;
  if (previousLapPositions && latestLapPositions && lastCompletedLap && isCompleteFieldLap(previousLapPositions)) {
    for (const [riderId, fromPosition] of previousLapPositions) {
      const toPosition = latestLapPositions.get(riderId);
      const rider = describeRider(riderId);
      if (!rider || toPosition == null) continue;
      const positionsGained = fromPosition - toPosition;
      if (positionsGained > (movingUp?.positionsGained ?? 0)) {
        movingUp = { ...rider, positionsGained, fromPosition, toPosition, lapNumber: lastCompletedLap };
      }
    }
  }

  let mostPasses: {
    riderId: number; riderName: string; bibNumber: string | null;
    positionsGained: number; startPosition: number; currentPosition: number;
  } | null = null;
  let fallingBack: {
    riderId: number; riderName: string; bibNumber: string | null;
    positionsLost: number; startPosition: number; currentPosition: number;
  } | null = null;
  if (firstLapPositions) {
    for (const [riderId, startPosition] of firstLapPositions) {
      const currentPosition = currentPositions.get(riderId);
      const rider = describeRider(riderId);
      if (!rider || currentPosition == null) continue;
      const positionDelta = startPosition - currentPosition;
      if (positionDelta > (mostPasses?.positionsGained ?? 0)) {
        mostPasses = { ...rider, positionsGained: positionDelta, startPosition, currentPosition };
      }
      const positionsLost = currentPosition - startPosition;
      if (positionsLost > (fallingBack?.positionsLost ?? 0)) {
        fallingBack = { ...rider, positionsLost, startPosition, currentPosition };
      }
    }
  }

  const bestLapByRiderId = new Map(
    bestLaps
      .filter(row => row.riderId != null && row.bestLapMs != null && Number(row.bestLapMs) > 0)
      .map(row => [row.riderId as number, Number(row.bestLapMs)]),
  );
  const fastestLaps = entries
    .filter(entry => !entry.dnf && !entry.dns)
    .sort((a, b) => {
      const aBest = bestLapByRiderId.get(a.riderId) ?? null;
      const bBest = bestLapByRiderId.get(b.riderId) ?? null;
      if (aBest == null && bBest == null) return (a.position ?? 9999) - (b.position ?? 9999);
      if (aBest == null) return 1;
      if (bBest == null) return -1;
      return aBest - bBest;
    })
    .map(entry => {
      const bestLapMs = bestLapByRiderId.get(entry.riderId) ?? null;
      return {
        riderId: entry.riderId,
        riderName: entry.riderName,
        bibNumber: entry.bibNumber,
        bestLapMs,
        bestLap: bestLapMs != null ? formatLapTime(bestLapMs) : null,
      };
    });
  const timedFastestLaps = fastestLaps.filter(entry => entry.bestLapMs != null);
  const fastest = timedFastestLaps[0] ?? null;
  const nextFastest = timedFastestLaps[1] ?? null;

  return {
    lastCompletedLap,
    movingUp,
    mostPasses,
    fallingBack,
    fastestLap: fastest ? {
      ...fastest,
      marginMs: nextFastest ? (nextFastest.bestLapMs as number) - (fastest.bestLapMs as number) : null,
      margin: nextFastest ? formatLapTime((nextFastest.bestLapMs as number) - (fastest.bestLapMs as number)) : null,
      nextRiderName: nextFastest?.riderName ?? null,
    } : null,
    fastestLaps,
  };
}

/** The lowest lap number counted for best laps: 2 for motocross (lap 1 starts at the gate), else 1. */
export function firstBestLapNumber(raceStyle: string | null | undefined): number {
  return raceStyle === "motocross" ? 2 : 1;
}

// ── Splits ───────────────────────────────────────────────────────────────────

/** Each row's sector detail when the course has split readers (rows unchanged otherwise). */
export function withSectorDetail<T extends { riderId: number; dnf: boolean; dns: boolean }>(entries: T[], sectors: MotoSectors | null) {
  if (!sectors) return entries;
  // Gap to the leader and the rider ahead at each rider's latest timing point.
  const running = entries.filter(e => e.riderId != null && !e.dnf && !e.dns).map(e => e.riderId);
  const splitGaps = latestSplitGaps(running, new Map([...sectors.byRider].map(([id, r]) => [id, r.points])));
  return entries.map((entry) => {
    const rider = entry.riderId != null ? sectors.byRider.get(entry.riderId) : undefined;
    const completed = rider?.laps.filter(l => l.complete) ?? [];
    const current = rider?.laps.find(l => !l.complete) ?? null;
    const latest = entry.riderId != null ? splitGaps.get(entry.riderId) ?? null : null;
    return {
      ...entry,
      sectors: {
        lastLapMs: completed.at(-1)?.sectorsMs ?? null,
        bestMs: rider?.best ?? null,
        currentLapMs: current?.sectorsMs ?? null,
        laps: rider?.laps ?? [],
        // Last course point passed: its name, and the gaps there.
        latest: latest ? { ...latest, pointName: sectors.pointNames[latest.point - 1] ?? null } : null,
      },
    };
  });
}

// ── Clock ────────────────────────────────────────────────────────────────────

/** Time left on a timed race's clock: null without a time limit or before the start, 0 once flagged. */
export function calculateRaceTimeRemainingMs(
  timing: {
    startedAt: Date | null;
    pausedAt: Date | null;
    totalPausedMs: number;
    timeLimitMs: number | null;
    timeExpiredAt: Date | null;
  },
  nowMs = Date.now(),
): number | null {
  if (timing.timeLimitMs == null || !timing.startedAt) return null;
  if (timing.timeExpiredAt) return 0;
  const effectiveNowMs = timing.pausedAt?.getTime() ?? nowMs;
  const elapsedMs = Math.max(0, effectiveNowMs - timing.startedAt.getTime() - Math.max(0, timing.totalPausedMs));
  return Math.max(0, timing.timeLimitMs - elapsedMs);
}

// ── Snapshot ─────────────────────────────────────────────────────────────────

/** A race as either server stores it, with times as real instants (or null). */
export interface SnapshotMoto {
  id: number;
  name: string | null;
  raceClass: string | null;
  type: string | null;
  lineupSize: number;
  status: string;
  startedAt: Date | null;
  completedAt: Date | null;
  lapCount: number | null;
  timeLimitMs: number | null;
  plusLaps: number | null;
  timeExpiredAt: Date | null;
  pausedAt: Date | null;
  totalPausedMs: number | null;
  resultsFinalizedAt: Date | null;
  announcerStartedAt: Date | null;
  announcerLastLap: number | null;
  announcerTimeExpiredAt: Date | null;
  announcerExpiryLeaderLap: number | null;
  announcerLastExtraLap: number | null;
  announcerSequence: number | null;
  announcerFinishedAt: Date | null;
}

const iso = (d: Date | null) => (d && Number.isFinite(d.getTime()) ? d.toISOString() : null);

/** The snapshot every live viewer receives; times are always ISO 8601 (UTC). */
export function leaderboardSnapshot<E>(
  moto: SnapshotMoto,
  parts: {
    leaderboard: E[];
    sectors: MotoSectors | null;
    analytics: ReturnType<typeof raceAnalytics>;
    now?: Date;
  },
) {
  const now = parts.now ?? new Date();
  return {
    motoId: moto.id,
    motoName: moto.name ?? "",
    raceClass: moto.raceClass,
    motoType: moto.type,
    fieldSize: moto.lineupSize,
    status: moto.status,
    startedAt: iso(moto.startedAt),
    completedAt: iso(moto.completedAt),
    lapCount: moto.lapCount ?? null,
    timeLimitMs: moto.timeLimitMs ?? null,
    plusLaps: moto.plusLaps ?? null,
    timeExpiredAt: iso(moto.timeExpiredAt),
    pausedAt: iso(moto.pausedAt),
    totalPausedMs: moto.totalPausedMs ?? 0,
    timeRemainingMs: calculateRaceTimeRemainingMs({
      startedAt: moto.startedAt,
      pausedAt: moto.pausedAt,
      totalPausedMs: moto.totalPausedMs ?? 0,
      timeLimitMs: moto.timeLimitMs,
      timeExpiredAt: moto.timeExpiredAt,
    }, now.getTime()),
    announcerStartedAt: iso(moto.announcerStartedAt),
    announcerLastLap: moto.announcerLastLap ?? 0,
    announcerTimeExpiredAt: iso(moto.announcerTimeExpiredAt),
    announcerExpiryLeaderLap: moto.announcerExpiryLeaderLap ?? null,
    announcerLastExtraLap: moto.announcerLastExtraLap ?? 0,
    announcerSequence: moto.announcerSequence ?? 0,
    announcerFinishedAt: iso(moto.announcerFinishedAt),
    resultsOfficial: moto.resultsFinalizedAt != null || moto.type === "practice",
    leaderboard: parts.leaderboard,
    sectorNames: parts.sectors?.names ?? null,
    // The race's fastest time in each sector (purple on the timing screens).
    sectorFieldBestMs: parts.sectors?.fieldBest ?? null,
    analytics: parts.analytics,
    updatedAt: now.toISOString(),
  };
}
