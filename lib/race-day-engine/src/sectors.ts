/**
 * Course splits and sector times (race-day engine; motocross / supercross).
 * Pure: each server loads its course and reads and saves split crossings.
 *
 * An event's course map has one finish-line reader (it scores laps and
 * placings exactly as before) plus any number of ordered split readers. A
 * split read is stored in split_crossings against the lap the rider is on, and
 * never touches laps or results. Sector times come from the gaps between
 * consecutive course points:
 *
 *   lap start (moto start or previous finish pass) → split 1 → … → split N → finish
 *
 * so a course with N splits has N + 1 sectors. A missed split leaves the two
 * sectors around it blank; the lap time itself is unaffected.
 */
export interface CoursePoint {
  assignmentId: number;
  readerId: number;
  sequence: number;
  label: string;
}

export interface Course {
  finish: { assignmentId: number; readerId: number } | null;
  splits: CoursePoint[];
}

/** A course reader assignment as stored (either server). */
export interface CourseAssignmentRow {
  id: number;
  role: string | null;
  sequence: number | null;
  readerId: number;
  label: string | null;
}

/** The event-wide course from its reader assignments: the finish reader plus the splits in order. */
export function courseFromAssignments(rows: CourseAssignmentRow[]): Course {
  const finish = rows.find(r => r.role === "finish") ?? null;
  const splits = rows
    .filter(r => r.role === "split")
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id - b.id)
    .map((r, i) => ({ assignmentId: r.id, readerId: r.readerId, sequence: i + 1, label: String(r.label ?? "").trim() || `Split ${i + 1}` }));
  return { finish: finish ? { assignmentId: finish.id, readerId: finish.readerId } : null, splits };
}

/** "Finish → Halfway", "Halfway → Finish", … — one name per sector. */
export function sectorNames(splits: Array<{ label: string }>): string[] {
  const points = ["Finish", ...splits.map(s => s.label), "Finish"];
  return points.slice(1).map((to, i) => `${points[i]} → ${to}`);
}

export interface SectorInput {
  startedAt: Date | null;
  splitCount: number;
  /** Finish passes for one rider, any order. */
  laps: Array<{ lapNumber: number; crossingTime: Date }>;
  /** Split passes for one rider, any order. */
  splits: Array<{ lapNumber: number; splitSequence: number; crossingTime: Date }>;
}

export interface LapSectors {
  lapNumber: number;
  /** One entry per sector; null where a course point was missed. */
  sectorsMs: Array<number | null>;
  /** False for the lap in progress (finish not reached yet). */
  complete: boolean;
}

/** Sector times per lap for one rider. Pure, so it is shared by tests and the offline server. */
export function computeRiderSectors(input: SectorInput): LapSectors[] {
  const finishByLap = new Map(input.laps.map(l => [l.lapNumber, l.crossingTime.getTime()]));
  const splitAt = new Map(input.splits.map(s => [`${s.lapNumber}:${s.splitSequence}`, s.crossingTime.getTime()]));
  const lastLap = Math.max(0, ...input.laps.map(l => l.lapNumber), ...input.splits.map(s => s.lapNumber));
  const out: LapSectors[] = [];
  for (let lap = 1; lap <= lastLap; lap++) {
    const start = lap === 1 ? input.startedAt?.getTime() ?? null : finishByLap.get(lap - 1) ?? null;
    const points: Array<number | null> = [start];
    for (let s = 1; s <= input.splitCount; s++) points.push(splitAt.get(`${lap}:${s}`) ?? null);
    const finish = finishByLap.get(lap) ?? null;
    points.push(finish);
    const sectorsMs = points.slice(1).map((t, i) => {
      const from = points[i];
      return t != null && from != null && t > from ? t - from : null;
    });
    out.push({ lapNumber: lap, sectorsMs, complete: finish != null });
  }
  return out;
}

/** Best time per sector across a rider's laps (nulls where never timed). */
export function bestSectors(laps: LapSectors[], sectorCount: number): Array<number | null> {
  return Array.from({ length: sectorCount }, (_, i) => {
    const values = laps.map(l => l.sectorsMs[i]).filter((v): v is number => v != null);
    return values.length ? Math.min(...values) : null;
  });
}

/** One pass of a course point: point 1..N are the splits, N + 1 is the finish. */
export interface TimingPoint {
  lap: number;
  point: number;
  /** Wall-clock time of the pass (ms since epoch). */
  atMs: number;
}

/** A rider's passes of every course point, in course order. */
export function riderTimingPoints(input: Pick<SectorInput, "splitCount" | "laps" | "splits">): TimingPoint[] {
  const points: TimingPoint[] = [
    ...input.splits.map(s => ({ lap: s.lapNumber, point: s.splitSequence, atMs: s.crossingTime.getTime() })),
    ...input.laps.map(l => ({ lap: l.lapNumber, point: input.splitCount + 1, atMs: l.crossingTime.getTime() })),
  ];
  return points.sort((a, b) => a.lap - b.lap || a.point - b.point);
}

export interface SplitGap {
  lap: number;
  /** 1..N for the splits, N + 1 for the finish. */
  point: number;
  /** Behind the race leader at this same point and lap (null if the leader's pass there wasn't read). */
  gapToLeaderMs: number | null;
  /** Behind the rider one place ahead, at the same point and lap. */
  gapToAheadMs: number | null;
}

/**
 * Where each rider was last timed on the course and how far behind the leader
 * and the rider ahead they were there, as pro timing screens show at each
 * intermediate. `order` is the running order (leader first).
 */
export function latestSplitGaps(order: number[], pointsByRider: Map<number, TimingPoint[]>): Map<number, SplitGap> {
  const at = (riderId: number | undefined, lap: number, point: number) =>
    riderId == null ? undefined : pointsByRider.get(riderId)?.find(p => p.lap === lap && p.point === point)?.atMs;
  const out = new Map<number, SplitGap>();
  order.forEach((riderId, i) => {
    const latest = pointsByRider.get(riderId)?.at(-1);
    if (!latest) return;
    const leader = at(order[0], latest.lap, latest.point);
    const ahead = i > 0 ? at(order[i - 1], latest.lap, latest.point) : undefined;
    out.set(riderId, {
      lap: latest.lap,
      point: latest.point,
      gapToLeaderMs: i === 0 ? 0 : leader != null ? latest.atMs - leader : null,
      gapToAheadMs: i === 0 ? null : ahead != null ? latest.atMs - ahead : null,
    });
  });
  return out;
}

/** Fastest time in each sector across every rider and lap (the race's best). */
export function fieldBestSectors(riders: Iterable<{ laps: LapSectors[] }>, sectorCount: number): Array<number | null> {
  const all = [...riders].flatMap(r => r.laps);
  return bestSectors(all, sectorCount);
}

export interface MotoSectors {
  names: string[];
  /** Point names in course order: the splits, then "Finish". */
  pointNames: string[];
  byRider: Map<number, { laps: LapSectors[]; best: Array<number | null>; points: TimingPoint[] }>;
  fieldBest: Array<number | null>;
}

/** Sector times for every rider in a moto, or null when the event has no splits. */
// ── Practice ────────────────────────────────────────────────────────────────

/** A practice session's course: its finish reader and split readers in order (stored as JSON on the session). */
export interface PracticeCourse {
  finishReaderId: number | null;
  splits: Array<{ readerId: number; sequence: number; label: string }>;
}

export function practiceSplitFor(course: PracticeCourse | null | undefined, readerId: number) {
  return course?.splits.find(s => s.readerId === readerId) ?? null;
}

export interface PracticeRiderSectors {
  /** Timed laps in order (lapNumber 1 = the lap after the first pass). */
  laps: LapSectors[];
  best: Array<number | null>;
}

/** Sector names and each tag's sectors, or null when the course has no splits. */
export function practiceSectors(
  course: PracticeCourse | null | undefined,
  passes: Array<{ rfidNumber: string; crossingTime: Date }>,
  splits: Array<{ rfidNumber: string; lapNumber: number; splitSequence: number; crossingTime: Date }>,
): { names: string[]; byTag: Map<string, PracticeRiderSectors> } | null {
  if (!course || course.splits.length === 0) return null;
  const splitCount = course.splits.length;
  const byTag = new Map<string, PracticeRiderSectors>();
  const tags = new Set(passes.map(p => p.rfidNumber.toLowerCase()));
  for (const tag of tags) {
    const mine = passes.filter(p => p.rfidNumber.toLowerCase() === tag)
      .sort((a, b) => a.crossingTime.getTime() - b.crossingTime.getTime());
    const laps = computeRiderSectors({
      startedAt: mine[0]?.crossingTime ?? null,
      splitCount,
      laps: mine.slice(1).map((p, i) => ({ lapNumber: i + 1, crossingTime: p.crossingTime })),
      splits: splits.filter(s => s.rfidNumber.toLowerCase() === tag),
    });
    byTag.set(tag, { laps, best: bestSectors(laps, splitCount + 1) });
  }
  return { names: sectorNames(course.splits), byTag };
}

// ── After a lap is deleted ──────────────────────────────────────────────────

/**
 * Split reads are filed under the lap in progress (finish passes before the
 * split + 1). After a lap is deleted, refile them for the new numbering: the
 * earlier of two reads of one split on one lap is kept, the other removed.
 * `splits` in time order (then id). Callers renumber in two steps (through
 * -id) so a moved row never collides with one not yet moved.
 */
export function planSplitRefile(
  passTimes: Date[],
  splits: Array<{ id: number; splitSequence: number; crossingTime: Date }>,
): { remove: number[]; keep: Array<{ id: number; lapNumber: number }> } {
  const kept = new Map<string, { id: number; lapNumber: number }>();
  const remove: number[] = [];
  for (const split of splits) {
    const at = split.crossingTime.getTime();
    const lapNumber = passTimes.filter(t => t.getTime() < at).length + 1;
    const key = `${split.splitSequence}:${lapNumber}`;
    if (kept.has(key)) remove.push(split.id);
    else kept.set(key, { id: split.id, lapNumber });
  }
  return { remove, keep: [...kept.values()] };
}
