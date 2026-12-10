import { Router } from "express";
import { db } from "@workspace/db";
import { checkinsTable, ridersTable, rfidAssignmentsTable, registrationsTable, eventsTable, motosTable, liabilityWaiverSignaturesTable, teamMembersTable } from "@workspace/db";
import { eq, and, ne, asc, isNull } from "drizzle-orm";
import { fulfillRmTrackr } from "../lib/rmTrackr";
import { splitRegistrationTag } from "../lib/eventTimingTags";
import { paidAddonsByRegistration } from "../lib/addonPayments";
import { addRiderTransponderIfFree, listTranspondersForRiders } from "../lib/riderTransponders";
import { riderTiedToClub, RIDER_NOT_IN_CLUB_ERROR } from "../lib/clubRiderAccess";
import { getStaffClubId } from "../middleware/staffClub";
import { heldTagsForCheckin, missingCheckinTag, missingCheckinTagMessage } from "../lib/checkinTagRequirement";

const router = Router();

async function checkEventOwnership(eventId: number, staffCId: number | null, res: any): Promise<boolean> {
  if (staffCId === null) return true;
  const [evt] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!evt || evt.clubId !== staffCId) { res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." }); return false; }
  return true;
}

// List all registered riders for an event with their check-in status overlaid.
// Source of truth is registrations — every registered rider appears here.
router.get("/events/:eventId/checkins", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;

  // Fetch all registrations + rider info
  const regs = await db.select({
    registrationId: registrationsTable.id,
    riderId: registrationsTable.riderId,
    raceClass: registrationsTable.raceClass,
    bibNumber: registrationsTable.bibNumber,
    myLapsTransponderNumber: registrationsTable.myLapsTransponderNumber,
    transponderRental: registrationsTable.transponderRental,
    transponderReturned: registrationsTable.transponderReturned,
    rfidStickerPurchased: registrationsTable.rfidStickerPurchased,
    rmTrackrPurchased: registrationsTable.rmTrackrPurchased,
    rmTrackrFulfilledAt: registrationsTable.rmTrackrFulfilledAt,
    rmTrackrTransponder: registrationsTable.rmTrackrTransponder,
    paymentStatus: registrationsTable.paymentStatus,
    teamName: registrationsTable.teamName,
    firstName: ridersTable.firstName,
    lastName: ridersTable.lastName,
    email: ridersTable.email,
    phone: ridersTable.phone,
  }).from(registrationsTable)
    .leftJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
    .where(and(eq(registrationsTable.eventId, eventId), ne(registrationsTable.status, "void")))
    .orderBy(ridersTable.lastName);

  if (regs.length === 0) return res.json([]);

  // Fetch all existing checkin rows for the event in one query.
  // Order by id ascending so that if duplicates exist, the first (canonical) row
  // ends up in the map — later entries for the same riderId are ignored.
  const checkinRows = await db.select().from(checkinsTable)
    .where(eq(checkinsTable.eventId, eventId))
    .orderBy(asc(checkinsTable.id));

  const checkinByRider = new Map<number, typeof checkinRows[0]>();
  // Rider said their RM TrackR / RFID numbers are wrong at Quick Check-In (any class entry).
  const flaggedByRider = new Map<number, Date>();
  for (const c of checkinRows) {
    if (!checkinByRider.has(c.riderId)) checkinByRider.set(c.riderId, c);
    if (c.numbersFlaggedAt) flaggedByRider.set(c.riderId, c.numbersFlaggedAt);
  }

  // Fetch all waiver signatures for this event to compute waiverSigned per rider.
  const sigRows = await db
    .select({
      signerEmail: liabilityWaiverSignaturesTable.signerEmail,
      registrationId: liabilityWaiverSignaturesTable.registrationId,
      signerType: liabilityWaiverSignaturesTable.signerType,
      minorRiderName: liabilityWaiverSignaturesTable.minorRiderName,
    })
    .from(liabilityWaiverSignaturesTable)
    .where(eq(liabilityWaiverSignaturesTable.eventId, eventId));
  const riderOfReg = new Map(regs.map(r => [r.registrationId, r.riderId]));
  const signedRiders = new Set(sigRows.filter(s => s.registrationId != null).map(s => riderOfReg.get(s.registrationId!)).filter((id): id is number => id != null));
  const unlinked = sigRows.filter(s => s.registrationId == null);
  const signedEmails = new Set(unlinked.filter(s => s.signerType !== "guardian").map(s => s.signerEmail.toLowerCase()));
  const normName = (n: string) => n.toLowerCase().replace(/\s+/g, " ").trim();
  const signedMinors = new Set(unlinked.filter(s => s.signerType === "guardian" && s.minorRiderName).map(s => normName(s.minorRiderName!)));

  // RFID stickers assigned for this event. An event can use RM TrackR loops and
  // RFID readers together, so a rider may have a transponder and a sticker.
  const stickerRows = await db.select({ riderId: rfidAssignmentsTable.riderId, rfidNumber: rfidAssignmentsTable.rfidNumber })
    .from(rfidAssignmentsTable)
    // Stickers only: a rental transponder link has an expiry.
    .where(and(eq(rfidAssignmentsTable.eventId, eventId), isNull(rfidAssignmentsTable.expiresAt)))
    .orderBy(asc(rfidAssignmentsTable.id));
  const stickerByRider = new Map<number, string>();
  for (const a of stickerRows) stickerByRider.set(a.riderId, a.rfidNumber);

  // Add-ons paid at check-in (rental, RM TrackR, RFID tag), per rider: the
  // tile shows them paid instead of due.
  const paidByReg = await paidAddonsByRegistration(regs.map(r => r.registrationId));
  const paidByRider = new Map<number, Set<string>>();
  for (const r of regs) {
    const items = paidByReg.get(r.registrationId);
    if (!items) continue;
    if (!paidByRider.has(r.riderId)) paidByRider.set(r.riderId, new Set());
    for (const i of items) paidByRider.get(r.riderId)!.add(i);
  }

  // Group race teams: how many riders each has and how many have a number entered.
  const teamRows = regs.some(r => r.teamName)
    ? await db.select({ registrationId: teamMembersTable.registrationId, rfidNumber: teamMembersTable.rfidNumber, trackrNumber: teamMembersTable.trackrNumber })
        .from(teamMembersTable).where(eq(teamMembersTable.eventId, eventId))
    : [];
  const teamByRider = new Map<number, { riders: number; withNumbers: number }>();
  for (const t of teamRows) {
    const riderId = riderOfReg.get(t.registrationId);
    if (riderId == null) continue;
    const entry = teamByRider.get(riderId) ?? { riders: 0, withNumbers: 0 };
    entry.riders++;
    if (t.rfidNumber || t.trackrNumber) entry.withNumbers++;
    teamByRider.set(riderId, entry);
  }

  // Every RM TrackR / sticker each rider owns (any of them times them), offered at check-in.
  const ownedByRider = await listTranspondersForRiders([...new Set(regs.map(r => r.riderId))]);
  return res.json(regs.map(r => {
    const c = checkinByRider.get(r.riderId);
    const riderEmail = r.email?.toLowerCase() ?? null;
    const timingNumber = c?.rfidNumber ?? r.myLapsTransponderNumber ?? null;
    // An old sticker number copied into the transponder field counts as the sticker.
    const regTag = splitRegistrationTag(r.myLapsTransponderNumber);
    const transponderNumber = regTag.transponder;
    // Older registrations also stored the transponder as a sticker row: skip that.
    const sticker = stickerByRider.get(r.riderId) ?? null;
    const rfidTag = (sticker && sticker.trim().toLowerCase() !== transponderNumber?.toLowerCase() ? sticker : null) ?? regTag.sticker;
    return {
      id: c?.id ?? null,
      eventId,
      riderId: r.riderId,
      registrationId: r.registrationId,
      riderName: `${r.firstName ?? ""} ${r.lastName ?? ""}`.trim(),
      raceClass: r.raceClass,
      registrationBib: r.bibNumber ?? null,
      bibNumber: r.bibNumber ?? c?.bibNumber ?? null,
      email: r.email ?? null,
      phone: r.phone ?? null,
      myLapsTransponderNumber: r.myLapsTransponderNumber ?? null,
      transponderRental: r.transponderRental ?? false,
      transponderReturned: r.transponderReturned ?? false,
      rfidStickerPurchased: r.rfidStickerPurchased ?? false,
      rmTrackrPurchased: r.rmTrackrPurchased ?? false,
      rmTrackrFulfilledAt: r.rmTrackrFulfilledAt?.toISOString() ?? null,
      rmTrackrTransponder: r.rmTrackrTransponder ?? null,
      paymentStatus: r.paymentStatus ?? null,
      teamName: r.teamName ?? null,
      teamRiders: teamByRider.get(r.riderId)?.riders ?? 0,
      teamRidersWithNumbers: teamByRider.get(r.riderId)?.withNumbers ?? 0,
      addonsPaid: [...(paidByRider.get(r.riderId) ?? [])],
      checkedIn: c?.checkedIn ?? false,
      checkedInAt: c?.checkedInAt?.toISOString() ?? null,
      rfidNumber: timingNumber,
      rfidLinked: Boolean(c?.rfidLinked || timingNumber),
      // Each kind of tag on its own (rfidNumber above is whichever was set last).
      transponderNumber,
      rfidTag,
      numbersFlaggedAt: flaggedByRider.get(r.riderId)?.toISOString() ?? null,
      ownedTransponders: (ownedByRider.get(r.riderId) ?? []).map(t => ({ number: t.number, kind: t.kind, label: t.label })),
      waiverSigned: signedRiders.has(r.riderId)
        || (!!riderEmail && signedEmails.has(riderEmail))
        || signedMinors.has(normName(`${r.firstName ?? ""} ${r.lastName ?? ""}`)),
    };
  }));
});

router.post("/events/:eventId/checkins", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const { riderId, rfidNumber, bibNumber, checkedIn } = req.body;
  if (!riderId) return res.status(400).json({ error: "Pick a rider first." });
  // Only the club's own riders (added by it or entered in its events): a check-in
  // can also put a tag on the rider's profile.
  const staffCId = getStaffClubId(res);
  if (staffCId !== null && !(await riderTiedToClub(riderId, staffCId))) {
    return res.status(403).json({ error: RIDER_NOT_IN_CLUB_ERROR });
  }
  // `checkedIn: false` un-checks the rider (e.g. dragging a pool rider to the trash
  // in Motos). Any other value, including omitted, checks the rider in. Matches the
  // local server.
  const uncheck = checkedIn === false;

  // Look up the registration for class info
  const regs = await db.select().from(registrationsTable)
    .where(and(eq(registrationsTable.eventId, eventId), eq(registrationsTable.riderId, riderId)));
  const raceClass = regs[0]?.raceClass ?? "Unknown";
  const regBib = regs[0]?.bibNumber ?? null;

  const existing = await db.select().from(checkinsTable)
    .where(and(eq(checkinsTable.eventId, eventId), eq(checkinsTable.riderId, riderId)))
    .orderBy(asc(checkinsTable.id))
    .limit(1);

  if (uncheck) {
    if (!existing[0]) {
      // Nothing to un-check: never insert a row just to mark it not checked in.
      return res.json({
        id: null, eventId, riderId: Number(riderId), riderName: "", raceClass,
        bibNumber: regBib, checkedIn: false, checkedInAt: null, rfidNumber: null, rfidLinked: false,
      });
    }
    const [unchecked] = await db.update(checkinsTable)
      .set({ checkedIn: false, checkedInAt: null })
      .where(eq(checkinsTable.id, existing[0].id))
      .returning();
    const [uncheckedRider] = await db.select().from(ridersTable).where(eq(ridersTable.id, unchecked.riderId));
    return res.json({
      id: unchecked.id,
      eventId: unchecked.eventId,
      riderId: unchecked.riderId,
      riderName: uncheckedRider ? `${uncheckedRider.firstName} ${uncheckedRider.lastName}` : "",
      raceClass: unchecked.raceClass,
      bibNumber: unchecked.bibNumber,
      checkedIn: unchecked.checkedIn,
      checkedInAt: null,
      rfidNumber: unchecked.rfidNumber,
      rfidLinked: unchecked.rfidLinked,
    });
  }

  // "Require transponder (or RFID tag #) for check-in": refuse until the rider
  // has a number of the kind the event's timing technology uses. Already
  // checked-in riders (a bib or tag edit) aren't held back.
  if (!existing[0]?.checkedIn) {
    const [evt] = await db.select({
      requireTransponder: eventsTable.requireTransponder, timingTechnology: eventsTable.timingTechnology, groupRace: eventsTable.groupRace,
    }).from(eventsTable).where(eq(eventsTable.id, eventId));
    if (evt?.requireTransponder) {
      const held = await heldTagsForCheckin(eventId, Number(riderId), { groupRace: evt.groupRace, extraNumber: rfidNumber ? String(rfidNumber) : null });
      const missing = missingCheckinTag(evt, held);
      if (missing) {
        const [r] = await db.select({ firstName: ridersTable.firstName, lastName: ridersTable.lastName }).from(ridersTable).where(eq(ridersTable.id, Number(riderId)));
        const name = evt.groupRace ? (regs[0]?.teamName ?? "") : `${r?.firstName ?? ""} ${r?.lastName ?? ""}`;
        return res.status(409).json({ error: missingCheckinTagMessage(missing, name, !!evt.groupRace), code: "timing_number_required", missing });
      }
    }
  }

  let checkin;
  if (existing[0]) {
    const updates: Record<string, unknown> = {
      checkedIn: true,
      checkedInAt: new Date(),
    };
    if (rfidNumber !== undefined) {
      updates.rfidNumber = rfidNumber;
      updates.rfidLinked = !!rfidNumber;
    }
    if (bibNumber !== undefined) updates.bibNumber = bibNumber;

    const [updated] = await db.update(checkinsTable).set(updates as any)
      .where(eq(checkinsTable.id, existing[0].id)).returning();
    checkin = updated;
  } else {
    const [created] = await db.insert(checkinsTable).values({
      eventId,
      riderId,
      raceClass,
      bibNumber: bibNumber ?? regBib ?? null,
      checkedIn: true,
      checkedInAt: new Date(),
      rfidNumber,
      rfidLinked: !!rfidNumber,
    }).returning();
    checkin = created;
  }

  if (rfidNumber) {
    // A transponder number sent here (the check-in row's last-set tag) stays a
    // transponder: only a sticker goes on the profile's RFID field.
    const isTransponder = regs.some(r => r.myLapsTransponderNumber?.trim().toLowerCase() === String(rfidNumber).trim().toLowerCase());
    if (isTransponder) await fulfillRmTrackr(eventId, checkin.riderId, rfidNumber);
    else await addRiderTransponderIfFree(checkin.riderId, String(rfidNumber), "rfid");
  }

  // Auto-slot rider into pre-generated lineup slots (created via useRegistrations).
  // If any scheduled moto for this event+class has a lineup entry with checkedIn: false
  // for this rider, flip it to true and fill in the latest bib/rfid.
  {
    const eventMotos = await db
      .select({ id: motosTable.id, lineup: motosTable.lineup, status: motosTable.status })
      .from(motosTable)
      .where(and(eq(motosTable.eventId, eventId), eq(motosTable.raceClass, raceClass)));

    for (const moto of eventMotos) {
      if (moto.status === "completed") continue;
      const lineup = Array.isArray(moto.lineup) ? (moto.lineup as Array<Record<string, unknown>>) : [];
      const idx = lineup.findIndex(entry => entry.riderId === checkin.riderId);
      if (idx < 0) continue;
      if (lineup[idx].checkedIn === true) continue; // already marked
      const updatedLineup = lineup.map((entry, i) =>
        i === idx
          ? { ...entry, checkedIn: true, bibNumber: checkin.bibNumber ?? entry.bibNumber, rfidNumber: checkin.rfidNumber ?? entry.rfidNumber }
          : entry
      );
      await db.update(motosTable).set({ lineup: updatedLineup }).where(eq(motosTable.id, moto.id));
    }
  }

  // Sync the confirmed bib from the saved checkin row back to the registration.
  // Use checkin.riderId (typed integer from DB) — not riderId from req.body — to
  // avoid any string/integer mismatch in the Drizzle WHERE clause.
  if (checkin.bibNumber) {
    await db.update(registrationsTable)
      .set({ bibNumber: checkin.bibNumber })
      .where(and(
        eq(registrationsTable.eventId, checkin.eventId),
        eq(registrationsTable.riderId, checkin.riderId),
      ));
  }

  const riders = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  const rider = riders[0];

  return res.json({
    id: checkin.id,
    eventId: checkin.eventId,
    riderId: checkin.riderId,
    riderName: rider ? `${rider.firstName} ${rider.lastName}` : "",
    raceClass: checkin.raceClass,
    bibNumber: checkin.bibNumber,
    checkedIn: checkin.checkedIn,
    checkedInAt: checkin.checkedInAt?.toISOString() ?? null,
    rfidNumber: checkin.rfidNumber,
    rfidLinked: checkin.rfidLinked,
  });
});

// Delete all checkin records for an event (organizer/super_admin only).
// Does NOT touch registrations — riders remain registered, just not checked in.
router.delete("/events/:eventId/checkins", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const deleted = await db.delete(checkinsTable).where(eq(checkinsTable.eventId, eventId)).returning({ id: checkinsTable.id });
  return res.json({ deleted: deleted.length });
});

// Delete a single checkin record by ID, un-checking that rider in.
router.delete("/events/:eventId/checkins/:checkinId", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const checkinId = Number(req.params.checkinId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const [deleted] = await db.delete(checkinsTable)
    .where(and(eq(checkinsTable.id, checkinId), eq(checkinsTable.eventId, eventId)))
    .returning({ id: checkinsTable.id });
  if (!deleted) return res.status(404).json({ error: "This check-in couldn't be found. It may have been deleted. Refresh the page and try again." });
  return res.json({ deleted: 1 });
});

export default router;
