/**
 * Course splits and sector times, as the cloud computes them
 * (api-server lib/sectors.ts and lib/practiceSplits.ts).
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
 *
 * The offline database has no readers table: a reader is the cloud's numeric
 * reader id, which is what event_reader_assignments.reader_id holds.
 */
import { getDb, parseJson } from "../db";

export {
  bestSectors,
  computeRiderSectors,
  courseFromAssignments,
  fieldBestSectors,
  latestSplitGaps,
  riderTimingPoints,
  sectorNames,
  type Course,
  type CoursePoint,
  type LapSectors,
  type MotoSectors,
  type SectorInput,
  type SplitGap,
  type TimingPoint,
} from "@workspace/race-day-engine/sectors";
import { bestSectors, computeRiderSectors, courseFromAssignments, fieldBestSectors, riderTimingPoints, sectorNames, type Course, type CoursePoint, type LapSectors, type MotoSectors } from "@workspace/race-day-engine/sectors";
export { practiceSectors, practiceSplitFor, type PracticeCourse, type PracticeRiderSectors } from "@workspace/race-day-engine/sectors";
import { practiceSplitFor, type PracticeCourse } from "@workspace/race-day-engine/sectors";

/** The event-wide course (finish + ordered splits). Enduro test gates are not part of it. */
export function getCourse(eventId: number): Course {
  const rows = getDb()
    .prepare("SELECT * FROM event_reader_assignments WHERE event_id = ? AND moto_id IS NULL")
    .all(eventId) as any[];
  return courseFromAssignments(rows.map(r => ({ id: r.id, role: r.role, sequence: r.sequence, readerId: r.reader_id, label: r.label })));
}

export function computeMotoSectors(motoId: number): MotoSectors | null {
  const db = getDb();
  const moto = db.prepare("SELECT event_id, started_at, type FROM motos WHERE id = ?").get(motoId) as any;
  if (!moto || moto.type === "enduro_test") return null;
  const course = getCourse(moto.event_id);
  if (course.splits.length === 0) return null;

  const laps = (db.prepare("SELECT rider_id, lap_number, crossing_time FROM lap_crossings WHERE moto_id = ?").all(motoId) as any[])
    .map(l => ({ riderId: l.rider_id as number | null, lapNumber: l.lap_number as number | null, crossingTime: new Date(l.crossing_time) }));
  const splits = (db.prepare("SELECT rider_id, lap_number, split_sequence, crossing_time FROM split_crossings WHERE moto_id = ?").all(motoId) as any[])
    .map(s => ({ riderId: s.rider_id as number | null, lapNumber: s.lap_number as number, splitSequence: s.split_sequence as number, crossingTime: new Date(s.crossing_time) }));

  // Motos run before the splits were placed (or with every split reader down)
  // have nothing to show.
  if (splits.length === 0) return null;

  const riderIds = new Set<number>();
  for (const row of [...laps, ...splits]) if (row.riderId != null) riderIds.add(row.riderId);
  const byRider: MotoSectors["byRider"] = new Map();
  const sectorCount = course.splits.length + 1;
  const startedAt = moto.started_at ? new Date(moto.started_at) : null;
  for (const riderId of riderIds) {
    const riderLapRows = laps.filter(l => l.riderId === riderId && l.lapNumber != null).map(l => ({ lapNumber: l.lapNumber!, crossingTime: l.crossingTime }));
    const riderSplits = splits.filter(s => s.riderId === riderId);
    const riderLaps = computeRiderSectors({ startedAt, splitCount: course.splits.length, laps: riderLapRows, splits: riderSplits });
    byRider.set(riderId, {
      laps: riderLaps,
      best: bestSectors(riderLaps.filter(l => l.complete || l.sectorsMs.some(v => v != null)), sectorCount),
      points: riderTimingPoints({ splitCount: course.splits.length, laps: riderLapRows, splits: riderSplits }),
    });
  }
  return {
    names: sectorNames(course.splits),
    pointNames: [...course.splits.map(s => s.label), "Finish"],
    byRider,
    fieldBest: fieldBestSectors(byRider.values(), sectorCount),
  };
}

/**
 * Record a split pass. The lap is the one the rider is on (finish passes
 * before the split + 1, so a split that arrives late still lands on its own
 * lap). The first read of a split per lap wins, so a burst of reads from one
 * pass is stored once.
 */
export function recordSplitCrossing(input: {
  eventId: number;
  motoId: number;
  split: CoursePoint;
  readerId: number;
  rfidNumber: string;
  riderId: number | null;
  crossingTime: Date;
}): { recorded: boolean; lapNumber: number } {
  const db = getDb();
  const passes = (input.riderId
    ? db.prepare("SELECT crossing_time FROM lap_crossings WHERE moto_id = ? AND rider_id = ?").all(input.motoId, input.riderId)
    // Same tag, any letter case (transponder IDs are hex).
    : db.prepare("SELECT crossing_time FROM lap_crossings WHERE moto_id = ? AND rfid_number = ? COLLATE NOCASE").all(input.motoId, input.rfidNumber)) as Array<{ crossing_time: string }>;
  const at = input.crossingTime.getTime();
  const lapNumber = passes.filter(p => new Date(p.crossing_time).getTime() < at).length + 1;
  const inserted = db.prepare(
    `INSERT INTO split_crossings
       (event_id, moto_id, assignment_id, reader_id, split_sequence, label, rider_id, rfid_number, lap_number, crossing_time)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (moto_id, rfid_number, split_sequence, lap_number) DO NOTHING`,
  ).run(
    input.eventId, input.motoId, input.split.assignmentId, input.readerId, input.split.sequence, input.split.label,
    input.riderId, input.rfidNumber, lapNumber, input.crossingTime.toISOString(),
  );
  return { recorded: inserted.changes > 0, lapNumber };
}

/** Split order for the reader, if it is a split on this event's course. */
export function splitForReader(eventId: number, readerId: number): CoursePoint | null {
  return getCourse(eventId).splits.find(s => s.readerId === readerId) ?? null;
}

/** True when the reader is a split on any course: its reads must never become laps. */
export function isSplitReader(readerId: number): boolean {
  return !!getDb().prepare("SELECT 1 FROM event_reader_assignments WHERE reader_id = ? AND role = 'split' LIMIT 1").get(readerId);
}

/**
 * After a rider's finish pass is deleted, refile their split reads under the
 * new lap numbering (lap = finish passes before the split + 1). Two reads of
 * one split that now land on the same lap keep the earlier one. Run inside the
 * transaction that deleted the pass.
 */
export function refileSplitsAfterLapDelete(motoId: number, riderId: number | null, rfidNumber: string): void {
  const db = getDb();
  const remaining = (riderId
    ? db.prepare("SELECT crossing_time FROM lap_crossings WHERE moto_id = ? AND rider_id = ?").all(motoId, riderId)
    : db.prepare("SELECT crossing_time FROM lap_crossings WHERE moto_id = ? AND rfid_number = ?").all(motoId, rfidNumber)) as Array<{ crossing_time: string }>;
  const passTimes = remaining.map(c => new Date(c.crossing_time).getTime());
  const splits = (db
    .prepare("SELECT id, split_sequence, crossing_time FROM split_crossings WHERE moto_id = ? AND rfid_number = ?")
    .all(motoId, rfidNumber) as Array<{ id: number; split_sequence: number; crossing_time: string }>)
    .sort((a, b) => new Date(a.crossing_time).getTime() - new Date(b.crossing_time).getTime() || a.id - b.id);
  const kept = new Map<string, { id: number; lapNumber: number }>();
  const remove = db.prepare("DELETE FROM split_crossings WHERE id = ?");
  for (const split of splits) {
    const at = new Date(split.crossing_time).getTime();
    const lapNumber = passTimes.filter(t => t < at).length + 1;
    const key = `${split.split_sequence}:${lapNumber}`;
    if (kept.has(key)) remove.run(split.id);
    else kept.set(key, { id: split.id, lapNumber });
  }
  // Two steps so a renumbered row never collides with one not yet moved.
  const setLap = db.prepare("UPDATE split_crossings SET lap_number = ? WHERE id = ?");
  for (const { id } of kept.values()) setLap.run(-id, id);
  for (const { id, lapNumber } of kept.values()) setLap.run(lapNumber, id);
}

// ── Practice ──────────────────────────────────────────────────────────────────

/** The track's course when the practice started (practice_sessions.course). */
export function practiceCourseOf(session: { course?: string | null } | null | undefined): PracticeCourse | null {
  const course = parseJson<PracticeCourse | null>(session?.course ?? null, null);
  return course && Array.isArray(course.splits) ? course : null;
}

/**
 * Record a split read for a running practice. Returns null when the reader
 * isn't a split on this practice's course. A rider who hasn't crossed the
 * finish line yet has no lap in progress, so the read is ignored.
 */
export function recordPracticeSplit(input: {
  session: { id: number; course?: string | null };
  readerId: number;
  rfidNumber: string;
  crossingTime: Date;
}): { recorded: boolean; lapNumber: number; label: string } | null {
  const split = practiceSplitFor(practiceCourseOf(input.session), input.readerId);
  if (!split) return null;
  const db = getDb();
  const tag = input.rfidNumber.trim();
  const passes = (db
    .prepare("SELECT rider_id, rfid_number, crossing_time FROM practice_crossings WHERE session_id = ? AND rfid_number = ? COLLATE NOCASE")
    .all(input.session.id, tag) as Array<{ rider_id: number | null; rfid_number: string; crossing_time: string }>)
    .map(p => ({ ...p, at: new Date(p.crossing_time).getTime() }));
  const at = input.crossingTime.getTime();
  const lapNumber = passes.filter(p => p.at < at).length;
  if (lapNumber < 1) return { recorded: false, lapNumber: 0, label: split.label };
  const last = passes.reduce((newest, p) => (p.at > newest.at ? p : newest), passes[0]);
  const inserted = db.prepare(
    `INSERT INTO practice_split_crossings
       (session_id, reader_id, split_sequence, label, rider_id, rfid_number, lap_number, crossing_time)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (session_id, rfid_number, split_sequence, lap_number) DO NOTHING`,
  ).run(
    input.session.id, input.readerId, split.sequence, split.label, last?.rider_id ?? null,
    // Stored like the rider's passes so the board matches them up.
    last?.rfid_number ?? tag, lapNumber, input.crossingTime.toISOString(),
  );
  return { recorded: inserted.changes > 0, lapNumber, label: split.label };
}

/** Split reads of a practice session, in the shape practiceSectors takes. */
export function listPracticeSplits(sessionId: number) {
  return (getDb()
    .prepare("SELECT rfid_number, lap_number, split_sequence, crossing_time FROM practice_split_crossings WHERE session_id = ?")
    .all(sessionId) as any[])
    .map(s => ({ rfidNumber: String(s.rfid_number), lapNumber: s.lap_number as number, splitSequence: s.split_sequence as number, crossingTime: new Date(s.crossing_time) }));
}
