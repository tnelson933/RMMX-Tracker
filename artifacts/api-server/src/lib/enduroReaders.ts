// Enduro "Activate readers" (owner request, 2026-12-10). An enduro doesn't start
// and stop each race: riders start each test on their own, so the organizer turns
// every reader on for the event at once and they stay on until "Deactivate
// readers" (events.readers_active_at, migration 0057).
//
// RM TrackR loops read all the time anyway. RFID readers on RM Connect only read
// while they hold a start_moto command, so arming sends each reader on the event
// a start_moto carrying the event id. RM Connect tags every read with that event
// and the ingest picks the test from the gate the reader is placed on, so any
// RM Connect release already in the field works.
import { db, eventsTable, eventReaderAssignmentsTable, readersTable, motosTable, enduroTimeChecksTable } from "@workspace/db";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { getConnectorStatus, sendReaderConnectorCommand, type ConnectorStatus } from "./connectorRelay";

type EventRow = { id: number; clubId: number; name: string; status: string; readersActiveAt: Date | null };

/** The command that keeps one reader reading for the event (RM Connect's start_moto). */
export function armCommand(event: { id: number; name: string }, firstTestId: number | null) {
  return {
    type: "start_moto",
    // RM Connect needs a moto id; reads are routed by eventId, so the first test stands in.
    motoId: firstTestId ?? event.id,
    eventId: event.id,
    motoName: `${event.name}: readers active`,
    motoType: "enduro_test",
  };
}

async function loadEvent(eventId: number): Promise<EventRow | null> {
  const [event] = await db
    .select({ id: eventsTable.id, clubId: eventsTable.clubId, name: eventsTable.name, status: eventsTable.status, readersActiveAt: eventsTable.readersActiveAt })
    .from(eventsTable)
    .where(eq(eventsTable.id, eventId));
  return event ?? null;
}

async function firstTestId(eventId: number): Promise<number | null> {
  const [test] = await db
    .select({ id: motosTable.id })
    .from(motosTable)
    .where(and(eq(motosTable.eventId, eventId), eq(motosTable.type, "enduro_test")))
    .orderBy(asc(motosTable.motoNumber), asc(motosTable.id))
    .limit(1);
  return test?.id ?? null;
}

/** Readers placed anywhere on the event (test gates, time checks, course points). */
export async function eventReaderIds(eventId: number): Promise<number[]> {
  const rows = await db
    .selectDistinct({ readerId: eventReaderAssignmentsTable.readerId })
    .from(eventReaderAssignmentsTable)
    .where(eq(eventReaderAssignmentsTable.eventId, eventId));
  return rows.map(r => r.readerId);
}

async function sendToEventReaders(event: EventRow, command: Record<string, unknown>): Promise<number> {
  let sent = 0;
  for (const readerId of await eventReaderIds(event.id)) {
    sent += sendReaderConnectorCommand(event.clubId, readerId, command);
  }
  return sent;
}

/** Turn every reader on the event on (or back on). */
export async function armEventReaders(eventId: number): Promise<number> {
  const event = await loadEvent(eventId);
  if (!event) return 0;
  return sendToEventReaders(event, armCommand(event, await firstTestId(eventId)));
}

/** Turn the event's RFID readers off (RM TrackR loops keep running, as always). */
export async function disarmEventReaders(eventId: number): Promise<number> {
  const event = await loadEvent(eventId);
  if (!event) return 0;
  return sendToEventReaders(event, { type: "stop_moto", motoId: (await firstTestId(eventId)) ?? event.id, eventId });
}

/** True while the organizer has the event's readers on. */
export async function eventReadersActive(eventId: number): Promise<boolean> {
  const event = await loadEvent(eventId);
  return !!event?.readersActiveAt;
}

/**
 * For a reader reconnecting with nothing live: the command that turns it back on,
 * when it's placed on a race-day event whose readers are active. Null otherwise.
 */
export async function armCommandForReader(clubId: number, readerId: number): Promise<Record<string, unknown> | null> {
  const [row] = await db
    .select({ id: eventsTable.id, name: eventsTable.name })
    .from(eventsTable)
    .innerJoin(eventReaderAssignmentsTable, eq(eventReaderAssignmentsTable.eventId, eventsTable.id))
    .where(and(
      eq(eventsTable.clubId, clubId),
      eq(eventsTable.status, "race_day"),
      isNotNull(eventsTable.readersActiveAt),
      eq(eventReaderAssignmentsTable.readerId, readerId),
    ))
    .limit(1);
  if (!row) return null;
  return armCommand(row, await firstTestId(row.id));
}

export type ReaderState = "reading" | "connected" | "offline" | "hand_scanner";

export interface EventReaderStatus {
  readerId: number;
  name: string;
  kind: "rfid" | "rm_trackr";
  /** Where it sits on the event, e.g. "Test 1 start" or "Time check 2". */
  places: string[];
  state: ReaderState;
  detail: string | null;
  lastReadAt: string | null;
  readCount: number | null;
}

/**
 * One reader's state. RM TrackR loops read whenever they're up; an RFID reader
 * reads while connected and armed (the event's readers are active, or a moto is
 * running). Hand scanners post on their own, so only their last read is known.
 */
export function readerState(
  reader: { type: string; connection: string | null; lastSeenAt: Date | null },
  conns: ConnectorStatus[],
  armed: boolean,
): Pick<EventReaderStatus, "state" | "detail" | "lastReadAt" | "readCount"> {
  if (reader.connection === "hand_scanner") {
    return { state: "hand_scanner", detail: null, lastReadAt: reader.lastSeenAt?.toISOString() ?? null, readCount: null };
  }
  const conn = conns.find(c => c.hardware.connected) ?? conns[0];
  if (!conn || !conn.hardware.connected) {
    return {
      state: "offline",
      detail: conn?.hardware.detail ?? (conn ? "RM Connect is running but the reader isn't connected" : "RM Connect isn't connected for this reader"),
      lastReadAt: conn?.hardware.lastReadAt ?? reader.lastSeenAt?.toISOString() ?? null,
      readCount: conn ? conn.hardware.readCount : null,
    };
  }
  const reading = reader.type === "active_transponder" ? conn.hardware.ready : armed;
  return {
    state: reading ? "reading" : "connected",
    detail: reading ? null : reader.type === "active_transponder" ? "Waiting for its loops to start" : "Connected, not reading",
    lastReadAt: conn.hardware.lastReadAt ?? reader.lastSeenAt?.toISOString() ?? null,
    readCount: conn.hardware.readCount,
  };
}

/** Every reader placed on the event, with where it sits and whether it's reading. */
export async function eventReaderStatuses(eventId: number, clubId: number, armed: boolean): Promise<EventReaderStatus[]> {
  const assignments = await db
    .select()
    .from(eventReaderAssignmentsTable)
    .where(eq(eventReaderAssignmentsTable.eventId, eventId));
  if (assignments.length === 0) return [];
  const readerIds = [...new Set(assignments.map(a => a.readerId))];
  const readers = await db
    .select({ id: readersTable.id, name: readersTable.name, type: readersTable.type, connection: readersTable.connection, lastSeenAt: readersTable.lastSeenAt })
    .from(readersTable)
    .where(and(inArray(readersTable.id, readerIds), eq(readersTable.clubId, clubId)))
    .orderBy(asc(readersTable.name));
  const motoIds = [...new Set(assignments.map(a => a.motoId).filter((id): id is number => id != null))];
  const tests = motoIds.length
    ? await db.select({ id: motosTable.id, name: motosTable.name }).from(motosTable).where(inArray(motosTable.id, motoIds))
    : [];
  const checkIds = [...new Set(assignments.map(a => a.timeCheckId).filter((id): id is number => id != null))];
  const checks = checkIds.length
    ? await db.select({ id: enduroTimeChecksTable.id, name: enduroTimeChecksTable.name }).from(enduroTimeChecksTable).where(inArray(enduroTimeChecksTable.id, checkIds))
    : [];
  const testName = new Map(tests.map(t => [t.id, t.name]));
  const checkName = new Map(checks.map(c => [c.id, c.name]));
  const live = getConnectorStatus(clubId);

  return readers.map(reader => {
    const places = assignments
      .filter(a => a.readerId === reader.id)
      .map(a => {
        if (a.role === "time_check") return a.timeCheckId != null ? checkName.get(a.timeCheckId) ?? "Time check" : "Time check";
        if (a.motoId != null) return `${testName.get(a.motoId) ?? "Test"} ${a.role}`;
        return a.label?.trim() || (a.role === "split" ? "Course split" : "Finish line");
      });
    return {
      readerId: reader.id,
      name: reader.name,
      kind: reader.type === "active_transponder" ? "rm_trackr" : "rfid",
      places: [...new Set(places)],
      ...readerState(reader, live.filter(c => c.readerId === reader.id), armed),
    };
  });
}
