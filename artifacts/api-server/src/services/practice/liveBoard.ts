/**
 * The practice live board: who is watching each session (Server-Sent Events),
 * the board they see (laps, best lap, sector times), and pushing it to them.
 * Split out of routes/practice.ts (audit item 12); the /practice/:id/live
 * route there still decides who may watch.
 */
import type { Response } from "express";
import { db, practiceSessionsTable, practiceCrossingsTable } from "@workspace/db";
import { eq, asc } from "drizzle-orm";
import { practiceEndsAt, practiceTimeRemainingMs } from "@workspace/race-day-engine/practice-clock";
import { listPracticeSplits, practiceSectors } from "../../lib/practiceSplits";

const practiceSSEClients = new Map<number, Set<Response>>();
// Rider-account viewers only receive the rows of riders they own or manage.
const practiceClientRiderFilter = new WeakMap<Response, Set<number>>();

export function boardForClient(res: Response, riders: PracticeRiderRow[]): PracticeRiderRow[] {
  const allowed = practiceClientRiderFilter.get(res);
  return allowed ? riders.filter(r => r.riderId != null && allowed.has(r.riderId)) : riders;
}

/** Start sending a session's board to this response; riderFilter limits it to those riders' rows. */
export function addLiveViewer(sessionId: number, res: Response, riderFilter: Set<number> | null): void {
  if (!practiceSSEClients.has(sessionId)) practiceSSEClients.set(sessionId, new Set());
  practiceSSEClients.get(sessionId)!.add(res);
  if (riderFilter) practiceClientRiderFilter.set(res, riderFilter);
}

/** Stop sending to this response (its connection closed). */
export function removeLiveViewer(sessionId: number, res: Response): void {
  practiceSSEClients.get(sessionId)?.delete(res);
  if (practiceSSEClients.get(sessionId)?.size === 0) practiceSSEClients.delete(sessionId);
}

export type PracticeRiderRow = {
  rfidNumber: string;
  riderId: number | null;
  riderName: string | null;
  bibNumber: string | null;
  lapCount: number;
  bestLapMs: number | null;
  lastLapMs: number | null;
  lastCrossingTime: string;
  laps: { lapNumber: number; lapTimeMs: number | null; crossingTime: string }[];
  /** Sector times per timed lap, when the practice's track has split readers. */
  sectorLaps?: Array<{ lapNumber: number; sectorsMs: Array<number | null>; complete: boolean }>;
  bestSectors?: Array<number | null>;
};

export type BoardPayload = { session: object; riders: PracticeRiderRow[]; sectorNames: string[] };

/** The live board with sector times (when the track's course has splits). */
export async function boardFor(
  session: typeof practiceSessionsTable.$inferSelect,
  crossings: (typeof practiceCrossingsTable.$inferSelect)[],
): Promise<BoardPayload> {
  const riders = buildLiveBoard(crossings);
  const splits = session.course?.splits.length ? await listPracticeSplits(session.id) : [];
  const sectors = practiceSectors(session.course, crossings, splits);
  if (sectors) {
    for (const row of riders) {
      const mine = sectors.byTag.get(row.rfidNumber.toLowerCase());
      if (mine) { row.sectorLaps = mine.laps; row.bestSectors = mine.best; }
    }
  }
  return { session: practiceSessionJson(session), riders, sectorNames: sectors?.names ?? [] };
}

/** Push the current board to everyone watching the session. */
export async function broadcastPracticeBoard(sessionId: number): Promise<void> {
  if (!practiceSSEClients.get(sessionId)?.size) return;
  const [session] = await db.select().from(practiceSessionsTable).where(eq(practiceSessionsTable.id, sessionId));
  if (!session) return;
  const crossings = await db.select().from(practiceCrossingsTable)
    .where(eq(practiceCrossingsTable.sessionId, sessionId))
    .orderBy(asc(practiceCrossingsTable.crossingTime));
  broadcastBoard(sessionId, await boardFor(session, crossings));
}

export function buildLiveBoard(crossings: (typeof practiceCrossingsTable.$inferSelect)[]): PracticeRiderRow[] {
  const byRfid = new Map<string, typeof crossings>();
  for (const c of crossings) {
    if (!byRfid.has(c.rfidNumber)) byRfid.set(c.rfidNumber, []);
    byRfid.get(c.rfidNumber)!.push(c);
  }

  const riders: PracticeRiderRow[] = [];
  for (const [rfidNumber, riderCrossings] of byRfid) {
    const sorted = [...riderCrossings].sort(
      (a, b) => new Date(a.crossingTime).getTime() - new Date(b.crossingTime).getTime()
    );
    const withLap = sorted.filter(
      c => c.lapNumber >= 1 && c.lapTimeMs !== null && c.lapTimeMs > 0,
    );
    const bestLapMs = withLap.length > 0 ? Math.min(...withLap.map(c => c.lapTimeMs!)) : null;
    const last = sorted[sorted.length - 1];

    riders.push({
      rfidNumber,
      riderId: last.riderId,
      riderName: last.riderName,
      bibNumber: last.bibNumber,
      // The first pass only starts the clock: count timed laps.
      lapCount: withLap.length,
      bestLapMs,
      lastLapMs: last.lapTimeMs,
      lastCrossingTime: last.crossingTime.toISOString(),
      laps: sorted.map(c => ({
        lapNumber: c.lapNumber,
        lapTimeMs: c.lapTimeMs,
        crossingTime: c.crossingTime.toISOString(),
      })),
    });
  }

  riders.sort((a, b) => {
    if (a.bestLapMs == null && b.bestLapMs == null) return 0;
    if (a.bestLapMs == null) return 1;
    if (b.bestLapMs == null) return -1;
    return a.bestLapMs - b.bestLapMs;
  });

  return riders;
}

export function practiceSessionJson(s: typeof practiceSessionsTable.$inferSelect) {
  return {
    ...s,
    durationMs: s.durationMs ?? null,
    // Countdown: when it ends and how long is left right now (screens count down from these).
    endsAt: practiceEndsAt(s.startedAt, s.durationMs)?.toISOString() ?? null,
    timeRemainingMs: practiceTimeRemainingMs(s, Date.now()),
    venueName: s.venueName ?? null,
    startedAt: s.startedAt?.toISOString() ?? null,
    endedAt: s.endedAt?.toISOString() ?? null,
    createdAt: s.createdAt.toISOString(),
  };
}

export function broadcastBoard(sessionId: number, payload: BoardPayload) {
  const clients = practiceSSEClients.get(sessionId);
  if (!clients || clients.size === 0) return;
  const data = JSON.stringify(payload);
  for (const res of clients) {
    const body = practiceClientRiderFilter.has(res)
      ? JSON.stringify({ ...payload, riders: boardForClient(res, payload.riders) })
      : data;
    try { res.write(`data: ${body}\n\n`); } catch { /* ignore */ }
  }
}
