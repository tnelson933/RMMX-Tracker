// Registration entry helpers: linking a rider's own transponder, and giving back
// a discount-code use when a checkout is abandoned. Moved from routes/registrations.ts (Phase F).
import { db } from "@workspace/db";
import { registrationsTable, checkinsTable, compCodesTable } from "@workspace/db";
import { eq, and, sql, ne } from "drizzle-orm";
import { normalizeActiveTransponderIdentifier } from "../../lib/riderTimingIdentity";
import { addRiderTransponderIfFree } from "../../lib/riderTransponders";

// ── Auto-link an active transponder when it's provided at registration ──────────
// Saves it to the rider's permanent profile and marks the check-in row linked so
// the check-in screen shows the transponder already linked — no manual entry needed.
// Timing matches it from the registration; RFID sticker rows (rfid_assignments)
// are only for stickers, since one event can use both kinds of reader.
export async function autoLinkTransponder(riderId: number, eventId: number, transponderNumber: string) {
  const normalized = normalizeActiveTransponderIdentifier(transponderNumber);
  if (!normalized) {
    throw new Error("Cannot auto-link an invalid active transponder identifier");
  }

  // 1. Add it to the rider's transponders (a rider may own several, one per bike)
  //    so it pre-fills and times them next time. A registration (often anonymous)
  //    never removes or replaces a saved transponder, and never takes a number
  //    another rider owns: the registration still times this rider at this event.
  await addRiderTransponderIfFree(riderId, normalized, "trackr");

  // 2. Mark the check-in row as transponder-linked
  await db.update(checkinsTable)
    .set({ rfidNumber: normalized, rfidLinked: true })
    .where(and(
      eq(checkinsTable.riderId, riderId),
      eq(checkinsTable.eventId, eventId),
    ));
}

/**
 * Gives back the discount-code use a checkout took, once every entry of that
 * checkout carrying the code (same rider, event and code) is void or refunded.
 * Call it only after an entry has just moved from active to void/refunded, so a
 * checkout releases its one use once, when its last entry goes.
 */
export async function releaseCompCodeIfCheckoutInactive(eventId: number, riderId: number, code: string | null | undefined): Promise<void> {
  if (!code) return;
  const [{ active }] = await db.select({ active: sql<number>`count(*)::int` })
    .from(registrationsTable)
    .where(and(
      eq(registrationsTable.eventId, eventId),
      eq(registrationsTable.riderId, riderId),
      eq(registrationsTable.compCode, code),
      ne(registrationsTable.status, "void"),
      ne(registrationsTable.paymentStatus, "refunded"),
    ));
  if (active > 0) return;
  await db.update(compCodesTable)
    .set({ usesCount: sql`GREATEST(${compCodesTable.usesCount} - 1, 0)` })
    .where(eq(compCodesTable.code, code));
}
