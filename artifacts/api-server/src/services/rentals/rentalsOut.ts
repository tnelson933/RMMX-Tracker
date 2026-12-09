// Rental transponders currently out at a club. Moved from routes/rental-transponders.ts
// (Phase E): the registry routes use it too, and route files shouldn't import each other.
import { db, eventsTable, registrationsTable, ridersTable } from "@workspace/db";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { reminderStatusText, type ReminderStatus } from "../../lib/rentalReminders";

/** Units currently out: unreturned rentals at this club's events, newest event first. */
export async function rentalsOut(clubId: number, exec: Pick<typeof db, "select"> = db) {
  const rows = await exec.select({
    number: sql<string>`lower(trim(${registrationsTable.myLapsTransponderNumber}))`,
    registrationId: registrationsTable.id,
    riderId: registrationsTable.riderId,
    reminderStatus: registrationsTable.rentalReminderStatus,
    eventId: eventsTable.id,
    eventName: eventsTable.name,
    eventDate: eventsTable.date,
    firstName: ridersTable.firstName,
    lastName: ridersTable.lastName,
  }).from(registrationsTable)
    .innerJoin(eventsTable, eq(registrationsTable.eventId, eventsTable.id))
    .leftJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
    .where(and(
      eq(eventsTable.clubId, clubId),
      eq(registrationsTable.transponderRental, true),
      eq(registrationsTable.transponderReturned, false),
      ne(registrationsTable.status, "void"),
      sql`coalesce(trim(${registrationsTable.myLapsTransponderNumber}), '') <> ''`,
    ))
    .orderBy(desc(eventsTable.date), desc(registrationsTable.id));
  const out = new Map<string, {
    registrationId: number; riderId: number; eventId: number; eventName: string; eventDate: string; riderName: string;
    reminderStatus: ReminderStatus | null; reminderMessage: string | null;
  }>();
  for (const r of rows) {
    if (out.has(r.number)) continue;
    out.set(r.number, {
      registrationId: r.registrationId,
      riderId: r.riderId,
      reminderStatus: (r.reminderStatus as ReminderStatus | null) ?? null,
      reminderMessage: reminderStatusText((r.reminderStatus as ReminderStatus | null) ?? null),
      eventId: r.eventId,
      eventName: r.eventName,
      eventDate: String(r.eventDate).slice(0, 10),
      riderName: [r.firstName, r.lastName].filter(Boolean).join(" ") || "Rider",
    });
  }
  return out;
}
