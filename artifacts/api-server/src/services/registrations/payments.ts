// Recording paid Stripe sessions and payment intents against registrations and
// check-in add-ons (website redirect, rider app, webhooks and the sweeper all use
// these). Moved from routes/registrations.ts (Phase F).
import { db } from "@workspace/db";
import { registrationsTable, checkinsTable } from "@workspace/db";
import { eq, and, sql, ne, inArray } from "drizzle-orm";
import { markRmTrackrPurchased } from "../../lib/rmTrackr";
import { confirmAddonPayment } from "../../lib/addonPayments";
import { autoLinkTransponder } from "./entries";

/**
 * A paid check-in add-on checkout reported by Stripe's webhook (the check-in
 * page may confirm it too): give the rider the add-on and mark it paid.
 */
export async function confirmAddonSession(
  session: { id: string; payment_status: string | null; amount_total: number | null; metadata?: Record<string, string> | null },
): Promise<boolean> {
  const type = session.metadata?.type;
  const registrationId = Number(session.metadata?.registrationId);
  if (session.payment_status !== "paid" || !registrationId || !["transponder_rental", "rm_trackr", "rfid_sticker"].includes(type ?? "")) return false;
  const [reg] = await db.select({ riderId: registrationsTable.riderId, eventId: registrationsTable.eventId })
    .from(registrationsTable).where(eq(registrationsTable.id, registrationId));
  if (!reg) return false;
  if (type === "transponder_rental") {
    await db.update(registrationsTable).set({ transponderRental: true }).where(eq(registrationsTable.id, registrationId));
  } else if (type === "rm_trackr") {
    await markRmTrackrPurchased(reg.eventId, reg.riderId);
  } else {
    await db.update(registrationsTable).set({ rfidStickerPurchased: true })
      .where(and(eq(registrationsTable.eventId, reg.eventId), eq(registrationsTable.riderId, reg.riderId)));
  }
  return confirmAddonPayment(session, reg.eventId);
}

// ── Public: verify Stripe payment and confirm registration(s) ─────────────────
/**
 * Records a paid Stripe Checkout session against the entries it covers: paid,
 * confirmed, the amount each entry was charged, a check-in row, and the
 * rider's own transponder. Safe to run more than once (the rider's browser,
 * Stripe's webhook and the background check can all deliver the same
 * session). Cancelled entries are never re-confirmed. Returns the entries
 * that are now paid.
 */
export async function confirmRegistrationSession(
  session: { id: string; payment_status: string | null; amount_total: number | null; metadata?: Record<string, string> | null },
) {
  if (session.payment_status !== "paid") return [];
  const sessionType = session.metadata?.type;
  if (sessionType && sessionType !== "registration") return [];
  const regIdsStr = session.metadata?.registrationIds || session.metadata?.registrationId;
  const regIds = (regIdsStr ?? "").split(",").map(Number).filter(Boolean);
  if (regIds.length === 0) return [];

  const regs = await db.select().from(registrationsTable).where(inArray(registrationsTable.id, regIds));
  // Each entry's own charge when it was stored at checkout; otherwise split the
  // total, with any leftover cent on the last entry so the parts add up.
  // RM Roost's service fee (in the metadata) isn't the club's money.
  const feeCents = Math.max(0, Number(session.metadata?.serviceFeeCents ?? 0) || 0);
  const totalCents = Math.max(0, (session.amount_total ?? 0) - feeCents);
  const evenCents = regIds.length ? Math.floor(totalCents / regIds.length) : 0;
  const amountFor = (regId: number) => {
    const reg = regs.find(r => r.id === regId);
    if (reg?.amountDue != null && reg.stripeSessionId === session.id) return String(reg.amountDue);
    const cents = regId === regIds[regIds.length - 1] ? totalCents - evenCents * (regIds.length - 1) : evenCents;
    return (cents / 100).toFixed(2);
  };

  const updatedRegs: Array<typeof registrationsTable.$inferSelect> = [];
  for (const regId of regIds) {
    // Only entries still waiting for payment are confirmed. Voided (cancelled) and
    // refunded entries are never flipped back to paid by a later payment check.
    const [row] = await db.update(registrationsTable)
      .set({
        paymentStatus: "paid",
        status: "confirmed",
        paymentMethod: "card",
        stripeSessionId: session.id,
        // Keep an amount the organizer corrected; only fill it in the first time.
        amountPaid: sql`coalesce(${registrationsTable.amountPaid}, ${amountFor(regId)})`,
      })
      .where(and(
        eq(registrationsTable.id, regId),
        ne(registrationsTable.status, "void"),
        eq(registrationsTable.paymentStatus, "unpaid"),
      ))
      .returning();
    if (row) {
      updatedRegs.push(row);
      continue;
    }
    // Already recorded by another delivery (webhook, redirect or background check):
    // report it as paid without writing it again.
    const [already] = await db.select().from(registrationsTable).where(and(
      eq(registrationsTable.id, regId),
      ne(registrationsTable.status, "void"),
      eq(registrationsTable.paymentStatus, "paid"),
      eq(registrationsTable.stripeSessionId, session.id),
    ));
    if (already) updatedRegs.push(already);
  }
  if (!updatedRegs.length) return updatedRegs;

  // One check-in record per rider per event (and class). The webhook and the
  // rider's redirect can confirm at the same moment, so the unique index
  // (migration 0012) settles the race instead of a read-then-insert.
  const primaryReg = updatedRegs[0];
  const [existingCheckin] = await db.select({ id: checkinsTable.id })
    .from(checkinsTable)
    .where(and(eq(checkinsTable.eventId, primaryReg.eventId), eq(checkinsTable.riderId, primaryReg.riderId)))
    .limit(1);
  if (!existingCheckin) {
    await db.insert(checkinsTable).values({
      eventId: primaryReg.eventId,
      riderId: primaryReg.riderId,
      raceClass: primaryReg.raceClass,
      bibNumber: primaryReg.bibNumber,
      checkedIn: false,
      rfidLinked: false,
    }).onConflictDoNothing();
  }
  // Auto-link transponder if the rider entered their own number (not a rental)
  if (!primaryReg.transponderRental && primaryReg.myLapsTransponderNumber?.trim()) {
    await autoLinkTransponder(primaryReg.riderId, primaryReg.eventId, primaryReg.myLapsTransponderNumber).catch(() => {});
  }
  return updatedRegs;
}
