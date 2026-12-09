// Helpers shared by the timing route files: crossing-time intake and club access checks.
// Split from routes/timing.ts (Phase F).
import { db } from "@workspace/db";
import { motosTable, eventsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { canonicalizeCrossingTimestamp, directActiveCrossingTime } from "../lib/crossingTimestamp";
import { _processCrossing } from "../services/timing/crossings";

export function ingestCrossingTime(value: unknown, source: string): Date {
  const receivedAt = new Date();
  return canonicalizeCrossingTimestamp(value ?? receivedAt, receivedAt, { source });
}

export function ingestDirectActiveCrossingTime(value: unknown, body: Record<string, unknown>, source: string): Date {
  return directActiveCrossingTime(value, body, source);
}

export async function checkMotoClubAccess(motoId: number, staffCId: number | null): Promise<boolean> {
  if (staffCId === null) return true;
  const [moto] = await db.select({ eventId: motosTable.eventId }).from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) return false;
  const [event] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, moto.eventId));
  return !!event && event.clubId === staffCId;
}

export async function checkEventClubAccess(eventId: number, staffCId: number | null): Promise<boolean> {
  if (staffCId === null) return true;
  const [event] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, eventId));
  return !!event && event.clubId === staffCId;
}
