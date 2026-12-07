import { eventToday } from "@workspace/api-zod";
import { trackrFieldProblem } from "../lib/trackrRegistry";
import { rentalsOut } from "./rental-transponders";
import { releaseRentalLink, rentalExpiry } from "../lib/rentalTransponders";
import { checkMoney, checkOneOf } from "../lib/validateInput";
import { registrationOpenNow } from "../lib/eventStatus";
import { Router } from "express";
import { db } from "@workspace/db";
import { registrationsTable, ridersTable, checkinsTable, eventsTable, clubsTable, compCodesTable, rfidAssignmentsTable, clubSettingsTable, riderAccountsTable, riderPushTokensTable, raceResultsTable, liabilityWaiverSignaturesTable, rentalTranspondersTable } from "@workspace/db";
import { eq, and, sql, desc, asc, ne, isNull, isNotNull, inArray, or, lt, count } from "drizzle-orm";
import { getUncachableStripeClient } from "../stripeClient";
import { sendPushNotifications } from "../lib/push";
import { normalizeActiveTransponderIdentifier } from "../lib/riderTimingIdentity";
import { isRegistrationTransponderRequirementSatisfied } from "../lib/registrationTransponderRequirement";
import { resolvePurchaseOptions } from "../lib/purchaseOptions";
import { includesRmTrackr, markRmTrackrPurchased, fulfillRmTrackr } from "../lib/rmTrackr";
import { eventTimingTags } from "../lib/eventTimingTags";
import { ORGANIZER_NO_STRIPE, organizerCardError, riderCardError } from "../lib/stripeErrors";
import { checkinSellPrices, listClubSellItems } from "../lib/sellItems";
import { RM_TRACKR_NAME, RM_TRACKR_OPTION_ID } from "@workspace/db";
import { canManageRider } from "../lib/riderAccess";
import { ridersTiedToClub, riderTiedToClub, scopeFromResponse, RIDER_NOT_IN_CLUB_ERROR } from "../lib/clubRiderAccess";
import { profileMatchingName } from "../lib/registrationIdentity";
import { riderMobileTokensTable } from "@workspace/db";
import { reminderAvailability, reminderStatusText, rentalReplacementCharge, sendRentalReminders, unreturnedRentals, type ReminderStatus } from "../lib/rentalReminders";
import { teamMembersTable } from "@workspace/db";
import { isMasked } from "../lib/privacyMask";
import { parseTeamInput, parseTeamGear, saveTeamRoster, saveTeamTags, listTeamMembers, teamRegistrationId, teamRegistrationHasRoster, teamTagConflict, teamGearCounts } from "../lib/teams";
import { eventTrackrPrice } from "../lib/sellItems";
import { addonIsPaid, confirmAddonPayment, parseCashTendered, recordCardAddonPending, recordCashAddon, type AddonItem } from "../lib/addonPayments";
import { browserAccount, chargeOnReader, embeddedAllowed, checkoutUiParams, clubStripeOf, onClub, onClubOrPlatform, registrationClubStripe, retrievePayment, transferTo, RIDER_APP_PAYMENT, paymentIntentAsPaid, applicationFee, serviceFeeForCharge, serviceFeeLineItem, clubRegistrationFeeCents } from "../lib/stripePayments";
import { acknowledgementSnapshot, clubWaiverSettings, waiverPdfOf } from "../lib/waiverSettings";
import { addRiderTransponderIfFree, riderIdForTransponder, TRANSPONDER_TAKEN_FOR_RIDER } from "../lib/riderTransponders";
import { entryPriceOn, quoteRegistration, toCents } from "@workspace/pricing/quote";

/** Payment-check failures: an unknown/invalid Stripe session is the caller's error (404), anything else a 500 without Stripe's internals. */
function sendPaymentCheckError(res: any, err: any) {
  if (err?.type === "StripeInvalidRequestError") {
    return res.status(404).json({ error: "We couldn't find that payment. Refresh the page; if you were charged, contact the event organizer." });
  }
  return res.status(500).json({ error: "Couldn't confirm the payment yet. Wait a moment and refresh the page." });
}

const router = Router();

// ── Auto-link an active transponder when it's provided at registration ──────────
// Saves it to the rider's permanent profile and marks the check-in row linked so
// the check-in screen shows the transponder already linked — no manual entry needed.
// Timing matches it from the registration; RFID sticker rows (rfid_assignments)
// are only for stickers, since one event can use both kinds of reader.
async function autoLinkTransponder(riderId: number, eventId: number, transponderNumber: string) {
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

function getStaffClubId(res: any): number | null {
  const v = res.locals?.staffClubId;
  return typeof v === "number" ? v : null;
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

type RiderRow = typeof ridersTable.$inferSelect;

type RiderResolution =
  | { rider: RiderRow | null }
  | { status: number; error: string };

async function resolveRegistrationRider(
  email: string | null,
  riderId: unknown,
  /** The signed-in rider account, if any: it may pick a profile it manages whatever email it gives. */
  caller: { id: number; email: string } | null = null,
  /**
   * Public registration: the typed name. When the caller can't manage the
   * profiles on this email (signed out, or another account), only a profile
   * with this name is reused; otherwise a new one is made (profileMatchingName).
   */
  typedName: { firstName: unknown; lastName: unknown } | null = null,
): Promise<RiderResolution> {
  const normalizedEmail = email?.trim().toLowerCase() || null;

  if (riderId !== undefined && riderId !== null && riderId !== "") {
    const parsedRiderId = Number(riderId);
    if (!Number.isInteger(parsedRiderId) || parsedRiderId <= 0) {
      return { status: 400, error: "This link looks broken. Go back and open it again from the list." };
    }
    if (!normalizedEmail) {
      return { status: 400, error: "Enter the rider's email address." };
    }
    const [selected] = await db.select().from(ridersTable).where(eq(ridersTable.id, parsedRiderId));
    if (!selected) {
      return { status: 404, error: "This rider profile couldn't be found. It may have been deleted. Refresh the page and try again." };
    }
    // A managed profile (a child or a rider coached) may have no email of its own,
    // or a different one: its owner or manager registers it from their account.
    if ((selected.email ?? "").trim().toLowerCase() !== normalizedEmail
      && !(caller && await canManageRider(caller, selected))) {
      return { status: 409, error: "The selected rider profile does not match the supplied email" };
    }
    return { rider: selected };
  }

  if (!normalizedEmail) {
    return { status: 400, error: "Enter an email address." };
  }
  const emailMatches = await db.select().from(ridersTable)
    .where(sql`lower(${ridersTable.email}) = ${normalizedEmail}`)
    .orderBy(asc(ridersTable.id));
  if (emailMatches.length === 0) return { rider: null };
  if (typedName) {
    let callerManages = false;
    if (caller) for (const m of emailMatches) if (await canManageRider(caller, m)) { callerManages = true; break; }
    if (!callerManages) return { rider: profileMatchingName(emailMatches, typedName.firstName, typedName.lastName) };
  }
  if (emailMatches.length === 1) return { rider: emailMatches[0] };

  return {
    status: 409,
    error: "profile-selection-required: Multiple rider profiles use this email. Select the correct rider profile before registering.",
  };
}

function submittedRiderProfile(
  body: Record<string, unknown>,
  normalizedTransponderNumber: string | null,
): Partial<typeof ridersTable.$inferInsert> {
  const profile: Record<string, string | null> = {};
  const copy = (source: string, destination = source) => {
    if (!Object.prototype.hasOwnProperty.call(body, source)) return;
    const value = body[source];
    // A blank field keeps the saved value, and so does one still partly hidden
    // ("***-***-0100"): the public lookup hides contact details from anyone who
    // isn't signed in as that rider.
    if (typeof value === "string" && value.trim() && !isMasked(value)) profile[destination] = value.trim();
  };

  copy("firstName");
  copy("lastName");
  copy("email");
  copy("phone");
  copy("dateOfBirth");
  copy("emergencyContact");
  copy("emergencyPhone");
  copy("streetAddress");
  copy("city");
  copy("homeState");
  copy("zip");
  copy("bibNumber");
  copy("amaNumber");
  copy("bikeBrand", "bikeManufacturer");
  copy("bikeModel");
  copy("bikeYear");
  copy("sponsors");
  // Like the fields above, no number (renting or buying one this time) keeps the saved one.
  if (normalizedTransponderNumber) profile.mylapsTransponderId = normalizedTransponderNumber;

  return profile;
}

/** Rider account behind this request (web session or mobile Bearer token), without touching the session. */
async function requestRiderAccount(req: any): Promise<{ id: number; email: string } | null> {
  let accountId = (req.session as any)?.riderAccountId as number | undefined;
  if (!accountId) {
    const auth = (req.headers.authorization ?? "") as string;
    if (auth.startsWith("Bearer ")) {
      const [tok] = await db.select({ riderAccountId: riderMobileTokensTable.riderAccountId })
        .from(riderMobileTokensTable).where(eq(riderMobileTokensTable.token, auth.slice(7).trim()));
      accountId = tok?.riderAccountId;
    }
  }
  if (!accountId) return null;
  const [account] = await db.select({ id: riderAccountsTable.id, email: riderAccountsTable.email })
    .from(riderAccountsTable).where(eq(riderAccountsTable.id, accountId));
  return account ?? null;
}

/**
 * For callers who can't manage the matched rider (anonymous or another account),
 * keep only submitted fields the saved profile doesn't have yet. Existing values,
 * including transponder, bib and AMA numbers, are never replaced. The submitted
 * values still go on the registration row.
 */
function fillOnlyEmptyProfileFields(
  existing: RiderRow,
  submitted: Partial<typeof ridersTable.$inferInsert>,
): Partial<typeof ridersTable.$inferInsert> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(submitted)) {
    const current = (existing as Record<string, unknown>)[key];
    const isEmpty = current == null || (typeof current === "string" && current.trim() === "");
    if (isEmpty && value != null && value !== "") out[key] = value;
  }
  return out as Partial<typeof ridersTable.$inferInsert>;
}

/**
 * Riders (and their managers) may edit their own profile while registering, but
 * a saved RM TrackR or RFID sticker number is only changed by organizers. The
 * number they enter still goes on this registration.
 */
function keepSavedTimingNumbers(
  existing: RiderRow,
  submitted: Partial<typeof ridersTable.$inferInsert>,
): Partial<typeof ridersTable.$inferInsert> {
  const out = { ...submitted };
  if (existing.mylapsTransponderId?.trim()) delete out.mylapsTransponderId;
  if (existing.rfidNumber?.trim()) delete out.rfidNumber;
  return out;
}

async function checkEventOwnership(eventId: number, staffCId: number | null, res: any): Promise<boolean> {
  if (staffCId === null) return true;
  const [evt] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!evt || evt.clubId !== staffCId) { res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." }); return false; }
  return true;
}

router.get("/public/riders/lookup", async (req, res) => {
  const email = ((req.query.email as string) || "").trim().toLowerCase();
  if (!email) return res.status(400).json({ error: "Enter an email address." });

  const sameEmail = await db.select().from(ridersTable)
    .where(sql`lower(${ridersTable.email}) = ${email}`)
    .orderBy(asc(ridersTable.id));

  // Riders' details only go to a signed-in organizer or a rider account that owns
  // or manages the profile (riderAccess). Anyone else (not signed in, or another
  // account) learns nothing, not even whether the email has a profile: they type
  // every detail, and the server only fills what a profile doesn't have yet.
  // Organizers and staff only see riders tied to their own club (added by it or
  // entered in its events); super admins see everyone. A rider from elsewhere
  // registering for this club's event types their details like anyone else.
  const isOrganizer = !!(req.session as any)?.userId;
  const scope = isOrganizer ? scopeFromResponse(res) : { kind: "none" as const };
  const clubVisible = scope.kind === "all"
    ? new Set(sameEmail.map(r => r.id))
    : scope.kind === "club" ? await ridersTiedToClub(sameEmail.map(r => r.id), scope.clubId) : new Set<number>();
  const callerAccount = await requestRiderAccount(req);
  const managed = new Set<number>();
  if (callerAccount) {
    for (const r of sameEmail) if (!clubVisible.has(r.id) && await canManageRider(callerAccount, r)) managed.add(r.id);
  }
  const canSee = (riderId: number) => clubVisible.has(riderId) || managed.has(riderId);
  const riders = sameEmail.filter(r => canSee(r.id));
  if (!riders.length) return res.json({ found: false, count: 0, riders: [] });

  const riderIds = riders.map(r => r.id);

  const allLastRegs = await db.select({
    riderId: registrationsTable.riderId,
    amaNumber: registrationsTable.amaNumber,
    clubIdNumber: registrationsTable.clubIdNumber,
    bikeBrand: registrationsTable.bikeBrand,
    bikeModel: registrationsTable.bikeModel,
    bikeYear: registrationsTable.bikeYear,
    bibNumber: registrationsTable.bibNumber,
    sponsors: registrationsTable.sponsors,
    myLapsTransponderNumber: registrationsTable.myLapsTransponderNumber,
    transponderRental: registrationsTable.transponderRental,
    createdAt: registrationsTable.createdAt,
    id: registrationsTable.id,
  }).from(registrationsTable)
    .where(and(inArray(registrationsTable.riderId, riderIds), ne(registrationsTable.status, "void")))
    .orderBy(desc(registrationsTable.createdAt), desc(registrationsTable.id));

  // Numbers a rider used on a group race team (filed on the team, not their entry).
  const teamRows = await db.select({ riderId: teamMembersTable.riderId, rfidNumber: teamMembersTable.rfidNumber, trackrNumber: teamMembersTable.trackrNumber, trackrChoice: teamMembersTable.trackrChoice })
    .from(teamMembersTable)
    .where(inArray(teamMembersTable.riderId, riderIds))
    .orderBy(desc(teamMembersTable.updatedAt), desc(teamMembersTable.id));
  const lastTeamByRider = new Map<number, { rfidNumber: string | null; trackrNumber: string | null }>();
  for (const t of teamRows) {
    const prev = lastTeamByRider.get(t.riderId!) ?? { rfidNumber: null, trackrNumber: null };
    // A rented transponder went back after that event.
    const ownTrackr = t.trackrChoice === "rent" ? null : t.trackrNumber;
    lastTeamByRider.set(t.riderId!, { rfidNumber: prev.rfidNumber ?? t.rfidNumber, trackrNumber: prev.trackrNumber ?? ownTrackr });
  }

  const lastRegByRider = new Map<number, typeof allLastRegs[0]>();
  for (const reg of allLastRegs) {
    if (reg.riderId != null && !lastRegByRider.has(reg.riderId)) {
      lastRegByRider.set(reg.riderId, reg);
    }
  }

  // A rented transponder's number (assigned at check-in) went back to the club.
  const lastOwnTx = new Map<number, string>();
  for (const reg of allLastRegs) {
    if (reg.riderId != null && !reg.transponderRental && reg.myLapsTransponderNumber?.trim() && !lastOwnTx.has(reg.riderId)) {
      lastOwnTx.set(reg.riderId, reg.myLapsTransponderNumber.trim());
    }
  }

  const result = riders.map(rider => {
    const lastReg = lastRegByRider.get(rider.id) ?? null;
    return {
      id: rider.id,
      firstName: rider.firstName ?? "",
      lastName: rider.lastName ?? "",
      email: rider.email ?? "",
      phone: rider.phone ?? "",
      dateOfBirth: rider.dateOfBirth ?? "",
      emergencyContact: rider.emergencyContact ?? "",
      emergencyPhone: rider.emergencyPhone ?? "",
      streetAddress: rider.streetAddress ?? "",
      city: rider.city ?? "",
      homeState: rider.homeState ?? "",
      zip: rider.zip ?? "",
      /** Older pages masked details for strangers; only fully visible profiles are returned now. */
      detailsHidden: false,
      amaNumber: lastReg?.amaNumber ?? rider.amaNumber ?? "",
      clubIdNumber: lastReg?.clubIdNumber ?? "",
      bikeBrand: lastReg?.bikeBrand ?? rider.bikeManufacturer ?? "",
      bikeModel: lastReg?.bikeModel ?? rider.bikeModel ?? "",
      bikeYear: lastReg?.bikeYear ?? rider.bikeYear ?? "",
      bibNumber: lastReg?.bibNumber?.toString() ?? rider.bibNumber ?? "",
      sponsors: lastReg?.sponsors ?? rider.sponsors ?? "",
      myLapsTransponderNumber: rider.mylapsTransponderId || lastOwnTx.get(rider.id) || lastTeamByRider.get(rider.id)?.trackrNumber || "",
      rfidNumber: rider.rfidNumber || lastTeamByRider.get(rider.id)?.rfidNumber || "",
    };
  });

  return res.json({ found: true, count: result.length, riders: result });
});

function getAppUrl(): string {
  if (process.env.APP_URL) return process.env.APP_URL;
  const domains = process.env.REPLIT_DOMAINS;
  if (domains) return `https://${domains.split(",")[0]}`;
  return "http://localhost:80";
}

router.get("/events/:eventId/registrations", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;

  // Subquery: one RFID assignment per (riderId, eventId) — most recent wins.
  // Using DISTINCT ON prevents fan-out when a rider has multiple RFID records
  // for the same event, which would otherwise duplicate registration rows.
  const latestRfid = db
    .selectDistinctOn([rfidAssignmentsTable.riderId, rfidAssignmentsTable.eventId], {
      riderId: rfidAssignmentsTable.riderId,
      eventId: rfidAssignmentsTable.eventId,
      rfidNumber: rfidAssignmentsTable.rfidNumber,
    })
    .from(rfidAssignmentsTable)
    // RFID stickers only: a rental transponder link (with an expiry) isn't a sticker.
    .where(isNull(rfidAssignmentsTable.expiresAt))
    .orderBy(rfidAssignmentsTable.riderId, rfidAssignmentsTable.eventId, desc(rfidAssignmentsTable.id))
    .as("latest_rfid");

  const regs = await db.select({
    id: registrationsTable.id,
    eventId: registrationsTable.eventId,
    riderId: registrationsTable.riderId,
    raceClass: registrationsTable.raceClass,
    status: registrationsTable.status,
    paymentStatus: registrationsTable.paymentStatus,
    amountPaid: registrationsTable.amountPaid,
    bibNumber: registrationsTable.bibNumber,
    createdAt: registrationsTable.createdAt,
    displayFirstName: registrationsTable.displayFirstName,
    displayLastName: registrationsTable.displayLastName,
    teamName: registrationsTable.teamName,
    myLapsTransponderNumber: registrationsTable.myLapsTransponderNumber,
    transponderRental: registrationsTable.transponderRental,
    waiverAcknowledgedAt: registrationsTable.waiverAcknowledgedAt,
    riderFirstName: ridersTable.firstName,
    riderLastName: ridersTable.lastName,
    email: ridersTable.email,
    phone: ridersTable.phone,
    dateOfBirth: ridersTable.dateOfBirth,
    emergencyContact: ridersTable.emergencyContact,
    emergencyPhone: ridersTable.emergencyPhone,
    rfidNumber: latestRfid.rfidNumber,
  }).from(registrationsTable)
    .leftJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
    .leftJoin(latestRfid, and(
      eq(latestRfid.riderId, registrationsTable.riderId),
      eq(latestRfid.eventId, registrationsTable.eventId),
    ))
    .where(eq(registrationsTable.eventId, eventId))
    .orderBy(registrationsTable.createdAt);

  return res.json(regs.map(r => {
    const firstName = r.displayFirstName ?? r.riderFirstName ?? "";
    const lastName = r.displayLastName ?? r.riderLastName ?? "";
    return {
    id: r.id,
    eventId: r.eventId,
    riderId: r.riderId,
    riderName: `${firstName} ${lastName}`,
    teamName: r.teamName ?? null,
    firstName,
    lastName,
    email: r.email ?? "",
    phone: r.phone ?? "",
    dateOfBirth: r.dateOfBirth ?? "",
    emergencyContact: r.emergencyContact ?? "",
    emergencyPhone: r.emergencyPhone ?? "",
    raceClass: r.raceClass,
    status: r.status,
    paymentStatus: r.paymentStatus,
    amountPaid: r.amountPaid ? Number(r.amountPaid) : null,
    bibNumber: r.bibNumber,
    myLapsTransponderNumber: r.myLapsTransponderNumber ?? null,
    transponderRental: r.transponderRental ?? false,
    rfidNumber: r.rfidNumber ?? null,
    waiverAcknowledgedAt: r.waiverAcknowledgedAt ? r.waiverAcknowledgedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
    };
  }));
});

router.post("/events/:eventId/registrations", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const {
    riderId, raceClass, bibNumber, bikeBrand, bikeModel, bikeYear, clubIdNumber,
    // Full on-site rider info (alternative to riderId)
    firstName, lastName, email, phone, dateOfBirth, emergencyContact, emergencyPhone,
    streetAddress, city, homeState, zip, amaNumber, sponsors,
    // Active transponder fields (legacy API property retained for compatibility)
    rentTransponder, myLapsTransponderNumber,
    // Purchase options
    selectedPurchaseOptions,
  } = req.body;

  if (!raceClass) return res.status(400).json({ error: "Choose a class." });

  const [eventData] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
  const normalizedTransponderNumber =
    normalizeActiveTransponderIdentifier(myLapsTransponderNumber);
  const hasNonblankTransponder =
    myLapsTransponderNumber != null &&
    (typeof myLapsTransponderNumber !== "string" || myLapsTransponderNumber.trim() !== "");
  if (hasNonblankTransponder && !normalizedTransponderNumber) {
    return res.status(400).json({
      error: "Enter the ID printed on the transponder (up to 9 numbers or letters A–F).",
    });
  }
  { const registryProblem = await trackrFieldProblem(normalizedTransponderNumber); if (registryProblem) return res.status(422).json({ error: registryProblem }); }
  if (!isRegistrationTransponderRequirementSatisfied(
    eventData,
    {
      transponderNumber: normalizedTransponderNumber,
      rentTransponder,
      buyTransponder: includesRmTrackr(resolvePurchaseOptions(selectedPurchaseOptions, eventData?.purchaseOptions)),
    },
  )) {
    return res.status(400).json({
      error: "Enter the rider's active transponder number, or select a rental or an RM TrackR purchase.",
    });
  }

  // Group race: a new team comes with its name and members; checked before any
  // rider profile is made. Another class for a team already entered reuses it.
  const teamInput = eventData?.groupRace && req.body?.teamName !== undefined
    ? parseTeamInput(req.body ?? {}, eventData.ridersPerGroup) : null;
  if (teamInput && "error" in teamInput) return res.status(400).json({ error: teamInput.error });

  let resolvedRiderId: number;
  let rider: RiderRow;

  if (email || riderId) {
    const resolution = await resolveRegistrationRider(
      email == null ? null : String(email),
      riderId,
    );
    if ("error" in resolution) return res.status(resolution.status).json({ error: resolution.error });
    const profileFields = submittedRiderProfile(req.body, normalizedTransponderNumber);
    if (resolution.rider) {
      // A rider who isn't one of this club's yet (matched by email from another
      // club) gets only the blanks filled, like public registration: one club
      // must not rewrite another club's rider profile. The values still go on
      // this registration.
      const eventClubId = eventData?.clubId ?? null;
      const clubsOwnRider = res.locals.callerIsSuperAdmin === true
        || (eventClubId != null && await riderTiedToClub(resolution.rider.id, eventClubId));
      // A rider may own several transponders: a new number joins their list
      // instead of replacing the saved one.
      const fieldsToSave = clubsOwnRider
        ? keepSavedTimingNumbers(resolution.rider, profileFields)
        : fillOnlyEmptyProfileFields(resolution.rider, profileFields);
      if (Object.keys(fieldsToSave).length > 0) {
        const [updated] = await db.update(ridersTable)
          .set(fieldsToSave)
          .where(eq(ridersTable.id, resolution.rider.id))
          .returning();
        rider = updated;
      } else {
        rider = resolution.rider;
      }
      if (clubsOwnRider && profileFields.mylapsTransponderId) await addRiderTransponderIfFree(rider.id, profileFields.mylapsTransponderId, "trackr");
      if (clubsOwnRider && profileFields.rfidNumber) await addRiderTransponderIfFree(rider.id, profileFields.rfidNumber, "rfid");
      resolvedRiderId = rider.id;
    } else {
      if (!firstName || !lastName) {
        return res.status(400).json({ error: "Enter the rider's first and last name." });
      }
      const [created] = await db.insert(ridersTable).values({
        ...profileFields,
        firstName: String(firstName).trim(),
        lastName: String(lastName).trim(),
        email: String(email).trim(),
      }).returning();
      rider = created;
      resolvedRiderId = created.id;
    }
  } else {
    return res.status(400).json({ error: "Pick a rider, or enter a new rider's first name, last name and email." });
  }

  let teamName: string | null = null;
  if (eventData?.groupRace) {
    const [existingTeam] = await db.select({ teamName: registrationsTable.teamName }).from(registrationsTable).where(and(
      eq(registrationsTable.eventId, eventId),
      eq(registrationsTable.riderId, resolvedRiderId),
      ne(registrationsTable.status, "void"),
    )).limit(1);
    if (existingTeam) teamName = existingTeam.teamName;
    else if (teamInput) teamName = teamInput.teamName;
    else return res.status(400).json({ error: "This is a group race. Enter the team name and every team member." });
  }

  // On-site registrations start pending when something is owed: the entry fee, or a
  // paid rental even on a free-entry race (the shared price calculator, lib/pricing).
  const needsPayment = !!eventData && quoteRegistration(eventData, {
    classCount: 1, rentals: rentTransponder ? 1 : 0, rfidStickers: 0, trackrs: 0, trackrUnitCents: 0, options: [], discount: null,
  }, eventToday(eventData)).payOnline;
  // A rental is recorded even when the event charges nothing for it.
  const wantsRental = !!(rentTransponder && eventData?.transponderRentalEnabled);

  // Enforce club ID# if required
  if (eventData?.requireClubId && !clubIdNumber) {
    return res.status(400).json({ error: "Club ID # is required for this event" });
  }

  // Enforce unique bib numbers if the event requires it
  // Exclude the registering rider themselves — same rider in multiple classes can keep the same bib
  if (eventData?.noDuplicateBibs && bibNumber) {
    const bibTaken = await db.select({ id: registrationsTable.id })
      .from(registrationsTable)
      .where(and(
        eq(registrationsTable.eventId, eventId),
        eq(registrationsTable.bibNumber, String(bibNumber)),
        ne(registrationsTable.status, "void"),
        ne(registrationsTable.riderId, resolvedRiderId),
      ))
      .limit(1);
    if (bibTaken.length > 0) {
      return res.status(409).json({ error: `Bib #${bibNumber} is already taken for this event` });
    }
  }

  const [reg] = await db.insert(registrationsTable).values({
    eventId, riderId: resolvedRiderId, raceClass,
    bibNumber: bibNumber || null,
    bikeBrand: bikeBrand || null,
    bikeModel: bikeModel || null,
    bikeYear: bikeYear || null,
    amaNumber: amaNumber || null,
    clubIdNumber: clubIdNumber || null,
    sponsors: sponsors || null,
    status: needsPayment ? "pending" : "confirmed",
    paymentStatus: "unpaid",
    transponderRental: wantsRental,
    myLapsTransponderNumber: normalizedTransponderNumber,
    selectedPurchaseOptions: resolvePurchaseOptions(selectedPurchaseOptions, eventData?.purchaseOptions),
    rmTrackrPurchased: includesRmTrackr(resolvePurchaseOptions(selectedPurchaseOptions, eventData?.purchaseOptions)),
    teamName,
  }).returning();

  if (eventData?.groupRace && teamInput && !(await teamRegistrationHasRoster(eventId, resolvedRiderId))) {
    await saveTeamRoster(eventId, reg.id, { riderId: resolvedRiderId, firstName: rider.firstName, lastName: rider.lastName, email: rider.email ?? null }, teamInput.members);
  }

  // Only create the check-in record immediately for free events.
  // For paid events, check-in is created when payment is confirmed.
  // One checkin per rider per event — skip if one already exists (multi-class riders).
  if (!needsPayment) {
    const [existingCheckin] = await db.select({ id: checkinsTable.id })
      .from(checkinsTable)
      .where(and(eq(checkinsTable.eventId, eventId), eq(checkinsTable.riderId, resolvedRiderId)))
      .limit(1);
    if (!existingCheckin) {
      await db.insert(checkinsTable).values({
        eventId, riderId: resolvedRiderId, raceClass,
        bibNumber: bibNumber || null,
        checkedIn: false, rfidLinked: false,
      }).onConflictDoNothing();
    }
  }

  return res.status(201).json({
    ...reg,
    riderName: rider ? `${rider.firstName} ${rider.lastName}` : "",
    requiresPayment: needsPayment,
    amountPaid: null,
    createdAt: reg.createdAt.toISOString(),
  });
});

router.patch("/registrations/:registrationId", async (req, res) => {
  const id = Number(req.params.registrationId);
  const { status, paymentStatus, raceClass, bibNumber, amountPaid, paymentMethod, displayFirstName, displayLastName, riderId: newRiderId } = req.body;
  const invalid =
    checkOneOf(req.body, "status", ["pending", "confirmed", "void"]) ??
    checkOneOf(req.body, "paymentStatus", ["unpaid", "paid", "refunded"]) ??
    checkMoney(req.body, ["amountPaid"]);
  if (invalid) return res.status(400).json({ error: invalid });
  const updates: Record<string, unknown> = {};
  if (status !== undefined) updates.status = status;
  if (paymentStatus !== undefined) {
    updates.paymentStatus = paymentStatus;
    // Recording cash payment — auto-confirm the registration
    if (paymentStatus === "paid" && status === undefined) {
      updates.status = "confirmed";
    }
  }
  if (raceClass !== undefined) updates.raceClass = raceClass;
  if (bibNumber !== undefined) updates.bibNumber = bibNumber;
  // null / "" clears the amount (String(null) used to store the text "null").
  if (amountPaid !== undefined) updates.amountPaid = amountPaid === null || amountPaid === "" ? null : String(amountPaid);
  if (paymentMethod !== undefined) updates.paymentMethod = paymentMethod;
  // Cash at the gate: log what the rider handed over and the change given (amountPaid is what's kept).
  if (paymentMethod === "cash" && req.body.cashTendered !== undefined) {
    const tender = parseCashTendered(req.body.cashTendered, Number(amountPaid ?? 0));
    if (tender && "error" in tender) return res.status(400).json({ error: tender.error });
    if (tender) { updates.cashTendered = tender.tendered.toFixed(2); updates.cashChange = tender.change.toFixed(2); }
  }
  if (displayFirstName !== undefined) updates.displayFirstName = displayFirstName;
  if (displayLastName !== undefined) updates.displayLastName = displayLastName;
  if (newRiderId !== undefined) updates.riderId = newRiderId;

  // Snapshot the current riderId and raceClass BEFORE updating so we can cascade
  const [before] = await db.select({
    riderId: registrationsTable.riderId, eventId: registrationsTable.eventId, raceClass: registrationsTable.raceClass,
    status: registrationsTable.status, paymentStatus: registrationsTable.paymentStatus, compCode: registrationsTable.compCode,
  })
    .from(registrationsTable).where(eq(registrationsTable.id, id));
  const oldRiderId = before?.riderId;
  const oldRaceClass = before?.raceClass;

  if (before) {
    if (!await checkEventOwnership(before.eventId, getStaffClubId(res), res)) return;
  } else {
    return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  }
  // Re-pointing an entry at another rider: only one of this club's riders.
  if (newRiderId !== undefined && newRiderId !== before.riderId) {
    const staffCId = getStaffClubId(res);
    if (newRiderId == null || !Number.isInteger(Number(newRiderId)) || Number(newRiderId) <= 0) {
      return res.status(400).json({ error: "Pick a rider first." });
    }
    if (staffCId !== null && !(await riderTiedToClub(newRiderId, staffCId))) {
      return res.status(403).json({ error: RIDER_NOT_IN_CLUB_ERROR });
    }
  }

  const [reg] = await db.update(registrationsTable).set(updates as any).where(eq(registrationsTable.id, id)).returning();
  if (!reg) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });

  // Voiding or refunding the last entry of a checkout gives its discount-code use back.
  const wasActive = before.status !== "void" && before.paymentStatus !== "refunded";
  const nowInactive = reg.status === "void" || reg.paymentStatus === "refunded";
  if (wasActive && nowInactive && before.compCode) {
    await releaseCompCodeIfCheckoutInactive(reg.eventId, before.riderId, before.compCode);
  }

  // If riderId changed, re-point exactly one checkin row for this rider+event to the new rider
  if (newRiderId !== undefined && oldRiderId && oldRiderId !== newRiderId) {
    const [checkinToMove] = await db.select({ id: checkinsTable.id, raceClass: checkinsTable.raceClass })
      .from(checkinsTable)
      .where(and(eq(checkinsTable.eventId, reg.eventId), eq(checkinsTable.riderId, oldRiderId)))
      .limit(1);
    // One check-in per rider, event and class (unique index): leave it if the new
    // rider already has that one.
    const [targetHas] = checkinToMove ? await db.select({ id: checkinsTable.id }).from(checkinsTable)
      .where(and(eq(checkinsTable.eventId, reg.eventId), eq(checkinsTable.riderId, newRiderId), eq(checkinsTable.raceClass, checkinToMove.raceClass)))
      .limit(1) : [];
    if (checkinToMove && !targetHas) {
      await db.update(checkinsTable)
        .set({ riderId: newRiderId })
        .where(eq(checkinsTable.id, checkinToMove.id));
    }
  }

  // If raceClass changed, cascade to checkins and race_results for this rider+event
  if (raceClass !== undefined && oldRaceClass && raceClass !== oldRaceClass) {
    const cascadeRiderId = reg.riderId;
    // Update the rider's check-in record so they appear in the correct class at gate
    // (unless they already have one for the new class: one per rider/event/class).
    const [alreadyInNewClass] = await db.select({ id: checkinsTable.id }).from(checkinsTable)
      .where(and(eq(checkinsTable.eventId, reg.eventId), eq(checkinsTable.riderId, cascadeRiderId), eq(checkinsTable.raceClass, raceClass)))
      .limit(1);
    if (!alreadyInNewClass) await db.update(checkinsTable)
      .set({ raceClass })
      .where(and(
        eq(checkinsTable.eventId, reg.eventId),
        eq(checkinsTable.riderId, cascadeRiderId),
        eq(checkinsTable.raceClass, oldRaceClass),
      ));
    // Update any race result rows so scoring/standings reflect the new class
    await db.update(raceResultsTable)
      .set({ raceClass })
      .where(and(
        eq(raceResultsTable.eventId, reg.eventId),
        eq(raceResultsTable.riderId, cascadeRiderId),
        eq(raceResultsTable.raceClass, oldRaceClass),
      ));
  }

  // Create check-in record if payment just confirmed the registration
  if (paymentStatus === "paid" && reg.status === "confirmed") {
    await db.insert(checkinsTable).values({
      eventId: reg.eventId,
      riderId: reg.riderId,
      raceClass: reg.raceClass,
      bibNumber: reg.bibNumber,
      checkedIn: false,
      rfidLinked: false,
    }).onConflictDoNothing();
  }

  const riders = await db.select().from(ridersTable).where(eq(ridersTable.id, reg.riderId));
  const rider = riders[0];
  return res.json({
    ...reg,
    riderName: rider ? `${rider.firstName} ${rider.lastName}` : "",
    amountPaid: reg.amountPaid ? Number(reg.amountPaid) : null,
    createdAt: reg.createdAt.toISOString(),
  });
});

// ── Organizer: create a Stripe Checkout session for an existing on-site registration ──
router.post("/events/:eventId/registrations/:regId/charge", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const regId = Number(req.params.regId);

  try {
    const [reg] = await db.select().from(registrationsTable).where(eq(registrationsTable.id, regId));
    if (!reg) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });
    if (reg.eventId !== eventId) return res.status(403).json({ error: "This registration is for a different event. Refresh the page and try again." });
    if (reg.paymentStatus === "paid") return res.status(409).json({ error: "This entry is already paid." });
    if (reg.status === "void") return res.status(409).json({ error: "This entry was cancelled." });

    // How to take the card: hosted Stripe page (QR code / link), embedded in our page, or a card reader.
    const embedded = req.body?.embedded === true;
    const readerId = typeof req.body?.readerId === "string" ? req.body.readerId : null;
    const stripeForCheck = await getUncachableStripeClient();
    // A payment already started for this entry: if it was paid, record it; if a
    // hosted checkout is still open, reuse it rather than starting a second charge.
    if (reg.stripeSessionId) {
      const regClub = await registrationClubStripe(reg.id);
      const previous = await retrievePayment(stripeForCheck, reg.stripeSessionId, regClub).catch(() => null);
      if (previous?.payment_status === "paid") {
        await confirmRegistrationSession(previous);
        return res.status(409).json({ error: "This entry was already paid by card. Refresh to see it." });
      }
      if (!embedded && !readerId && reg.stripeSessionId.startsWith("cs_")) {
        const open = await onClubOrPlatform(regClub, o => stripeForCheck.checkout.sessions.retrieve(reg.stripeSessionId!, undefined, o)).catch(() => null);
        if (open?.status === "open" && open.url) return res.json({ checkoutUrl: open.url, sessionId: open.id });
      }
    }

    const [event] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
    if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Refresh the page and try again." });

    const [club] = await db.select().from(clubsTable).where(eq(clubsTable.id, event.clubId));
    if (!club?.stripeAccountId) return res.status(400).json({ error: ORGANIZER_NO_STRIPE });

    const stripe = await getUncachableStripeClient();
    const appUrl = getAppUrl();
    const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, reg.riderId));

    // The shared price calculator (lib/pricing), priced as of the day they registered,
    // so the rider pays what they were shown even after early bird ends. Stored
    // selections are re-priced from the event config (older rows may hold client
    // amounts), and paid add-ons are charged even on a free-entry race.
    const purchaseOptsList = resolvePurchaseOptions(reg.selectedPurchaseOptions, event.purchaseOptions);
    const storedDiscount = Number(reg.compDiscount ?? 0) || 0;
    const quote = quoteRegistration(event, {
      classCount: 1,
      rentals: reg.transponderRental ? 1 : 0,
      rfidStickers: reg.rfidStickerPurchased ? 1 : 0,
      trackrs: 0,
      trackrUnitCents: 0,
      options: purchaseOptsList,
      discount: storedDiscount > 0 ? { type: "fixed", amount: storedDiscount } : null,
    }, eventToday(event, reg.createdAt));
    const entryAfterDiscount = quote.classChargeCents[0] / 100;
    const entryFee = quote.entryCentsPerClass / 100;
    const rentalFee = quote.rentalCents / 100;
    const purchaseOptionsTotal = quote.optionsCents / 100;
    const item = (name: string, cents: number) => ({ price_data: { currency: "usd", product_data: { name }, unit_amount: cents }, quantity: 1 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const lineItems: any[] = [];
    if (quote.classChargeCents[0] > 0) lineItems.push(item(`${event.name} — ${reg.raceClass} Entry`, quote.classChargeCents[0]));
    if (quote.rfidCents > 0) lineItems.push(item("RFID Sticker", quote.rfidCents));
    if (quote.rentalCents > 0) lineItems.push(item("Active Transponder Rental", quote.rentalCents));
    for (const opt of purchaseOptsList) {
      const cents = toCents(opt.amount);
      if (cents > 0) lineItems.push(item(opt.name, cents));
    }

    if (lineItems.length === 0) return res.status(409).json({ error: "Nothing is due on this entry. Mark it paid instead." });
    const chargeCents = lineItems.reduce((sum, li) => sum + li.price_data.unit_amount * li.quantity, 0);
    // RM Roost's service fee, added on top (only when the entry itself is paid). The club's share stays chargeCents.
    const fee = await serviceFeeForCharge(event.clubId, entryAfterDiscount > 0 ? 1 : 0);
    const feeCents = fee.totalCents;
    const metadata = { registrationId: String(regId), registrationIds: String(regId), type: "registration", eventId: String(eventId), serviceFeeCents: String(feeCents) };
    if (feeCents > 0) lineItems.push(serviceFeeLineItem(fee.perEntryCents, fee.entries));
    const serviceFee = feeCents / 100;

    if (readerId) {
      const charged = await chargeOnReader(stripe, {
        clubId: event.clubId, club: clubStripeOf(club)!, readerId, amountCents: chargeCents + feeCents,
        description: `${event.name}: entry`, metadata, applicationFeeCents: feeCents,
      });
      if (!charged.ok) return res.status(409).json({ error: charged.error });
      await db.update(registrationsTable)
        .set({ stripeSessionId: charged.paymentIntentId, amountDue: (chargeCents / 100).toFixed(2) })
        .where(eq(registrationsTable.id, regId));
      return res.json({ sessionId: charged.paymentIntentId, paymentIntentId: charged.paymentIntentId, entryFee, rentalFee, purchaseOptionsTotal, serviceFee, totalCharged: (chargeCents + feeCents) / 100 });
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: lineItems,
      customer_email: rider?.email ?? undefined,
      payment_intent_data: {
        ...transferTo(clubStripeOf(club)!),
        ...applicationFee(feeCents),
      },
      metadata,
      ...checkoutUiParams(await embeddedAllowed(embedded), {
        success_url: `${appUrl}/events/${eventId}/registrations`,
        cancel_url: `${appUrl}/events/${eventId}/registrations`,
      }),
    }, onClub(clubStripeOf(club)!));
    await db.update(registrationsTable)
      .set({ stripeSessionId: session.id, amountDue: (chargeCents / 100).toFixed(2) })
      .where(eq(registrationsTable.id, regId));

    return res.json({ checkoutUrl: session.url, clientSecret: session.client_secret ?? null, stripeAccount: browserAccount(clubStripeOf(club)!), sessionId: session.id, entryFee, rentalFee, purchaseOptionsTotal, serviceFee, totalCharged: (chargeCents + feeCents) / 100 });
  } catch (err: any) {
    req.log?.error({ err: err?.message }, "[charge] Error");
    return res.status(500).json({ error: organizerCardError(err) });
  }
});

/** Charge a check-in add-on on the club's card reader; the dialog polls until it's paid. */
async function addonOnReader(req: any, eventId: number, regId: number, item: AddonItem, amount: number, label: string, quantity = 1): Promise<{ status: number; body: unknown }> {
  const readerId = typeof req.body?.readerId === "string" ? req.body.readerId : "";
  const [event] = await db.select({ clubId: eventsTable.clubId, name: eventsTable.name }).from(eventsTable).where(eq(eventsTable.id, eventId));
  const [club] = event ? await db.select({ stripeAccountId: clubsTable.stripeAccountId, stripeDirectCharges: clubsTable.stripeDirectCharges }).from(clubsTable).where(eq(clubsTable.id, event.clubId)) : [];
  if (!event || !club?.stripeAccountId) return { status: 400, body: { error: ORGANIZER_NO_STRIPE } };
  try {
    const stripe = await getUncachableStripeClient();
    const charged = await chargeOnReader(stripe, {
      clubId: event.clubId, club: clubStripeOf(club)!, readerId, amountCents: Math.round(amount * 100),
      description: `${event.name}: ${quantity > 1 ? `${quantity} × ` : ""}${label}`, metadata: { registrationId: String(regId), type: item, eventId: String(eventId), quantity: String(quantity) },
    });
    if (!charged.ok) return { status: 409, body: { error: charged.error } };
    await recordCardAddonPending(eventId, regId, item, amount, charged.paymentIntentId, quantity);
    return { status: 200, body: { sessionId: charged.paymentIntentId, paymentIntentId: charged.paymentIntentId, amount } };
  } catch (err: any) {
    req.log?.error({ err: err?.message }, "[addon reader] Error");
    return { status: 500, body: { error: organizerCardError(err) } };
  }
}

/** How many tags a check-in sale is for: group race teams can buy up to one per member; others buy one. */
function addonQuantity(raw: unknown, event: { groupRace: boolean; ridersPerGroup: number | null } | undefined): { qty: number } | { error: string } {
  if (raw === undefined || raw === null || raw === "") return { qty: 1 };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return { error: "Choose how many to sell (1 or more)." };
  if (n === 1) return { qty: 1 };
  if (!event?.groupRace) return { error: "Only group race teams can buy more than one at a time." };
  const max = Math.max(2, event.ridersPerGroup ?? 2);
  if (n > max) return { error: `A team has ${max} riders, so sell at most ${max} at a time.` };
  return { qty: n };
}

// ── Organizer: a group race team's riders and their transponder numbers ──────
router.get("/events/:eventId/registrations/:regId/team", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const [reg] = await db.select().from(registrationsTable).where(eq(registrationsTable.id, Number(req.params.regId)));
  if (!reg || reg.eventId !== eventId) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });
  const [event] = await db.select({ groupRace: eventsTable.groupRace, ridersPerGroup: eventsTable.ridersPerGroup }).from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event?.groupRace) return res.status(400).json({ error: "This event isn't a group race." });
  const teamRegId = await teamRegistrationId(eventId, reg.riderId) ?? reg.id;
  const members = await listTeamMembers(teamRegId);
  // Numbers already on a member's rider profile, to fill in what the team hasn't entered.
  const memberRiderIds = members.map(m => m.riderId).filter((id): id is number => id != null);
  const profiles = memberRiderIds.length
    ? await db.select({ id: ridersTable.id, rfidNumber: ridersTable.rfidNumber, trackr: ridersTable.mylapsTransponderId }).from(ridersTable).where(inArray(ridersTable.id, memberRiderIds))
    : [];
  const onFile = new Map(profiles.map(p => [p.id, p]));
  return res.json({
    registrationId: teamRegId,
    teamName: reg.teamName,
    ridersPerGroup: event.ridersPerGroup,
    members: members.map(m => ({
      id: m.id, position: m.position, firstName: m.firstName, lastName: m.lastName, email: m.email,
      rfidNumber: m.rfidNumber, trackrNumber: m.trackrNumber,
      trackrChoice: m.trackrChoice, rfidPurchased: m.rfidPurchased,
      onFile: m.riderId != null && onFile.has(m.riderId)
        ? { rfidNumber: onFile.get(m.riderId)!.rfidNumber ?? null, trackrNumber: onFile.get(m.riderId)!.trackr ?? null }
        : null,
    })),
  });
});

router.put("/events/:eventId/registrations/:regId/team", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const [reg] = await db.select().from(registrationsTable).where(eq(registrationsTable.id, Number(req.params.regId)));
  if (!reg || reg.eventId !== eventId) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });
  if (reg.status === "void") return res.status(400).json({ error: "This registration was cancelled. Restore it on the Registrations page first." });
  const members = Array.isArray(req.body?.members) ? req.body.members : null;
  if (!members) return res.status(400).json({ error: "Nothing to save. Enter the team's numbers and try again." });
  const teamRegId = await teamRegistrationId(eventId, reg.riderId) ?? reg.id;
  const problem = await saveTeamTags(eventId, teamRegId, reg.riderId, members);
  if (problem) return res.status(409).json(problem);
  const saved = await listTeamMembers(teamRegId);
  return res.json({
    registrationId: teamRegId,
    teamName: reg.teamName,
    members: saved.map(m => ({
      id: m.id, position: m.position, firstName: m.firstName, lastName: m.lastName, email: m.email,
      rfidNumber: m.rfidNumber, trackrNumber: m.trackrNumber,
      trackrChoice: m.trackrChoice, rfidPurchased: m.rfidPurchased,
    })),
  });
});

// ── Organizer: add transponder rental to an existing registration (on-site) ───
router.post("/events/:eventId/registrations/:regId/add-transponder-rental", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const regId = Number(req.params.regId);
  const { paymentMethod } = req.body; // 'cash' | 'card'

  const [reg] = await db.select().from(registrationsTable).where(eq(registrationsTable.id, regId));
  if (!reg) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });
  if (reg.eventId !== eventId) return res.status(403).json({ error: "This registration is for a different event. Refresh the page and try again." });
  const [event] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
  // Group race teams rent one per rider, as often as they need; anyone else rents one.
  const quantity = addonQuantity(req.body?.quantity, event);
  if ("error" in quantity) return res.status(400).json({ error: quantity.error });
  const qty = quantity.qty;
  // Rented at registration on a pay-at-gate event: collect the fee now.
  if (!event?.groupRace && reg.transponderRental && await addonIsPaid(reg, "transponder_rental")) {
    return res.status(400).json({ error: "This rider's transponder rental is already paid." });
  }
  if (!event?.transponderRentalEnabled || !event.transponderRentalFee) {
    return res.status(400).json({ error: "Transponder rentals aren't turned on for this event. Turn them on in the event's settings first." });
  }

  const unitRentalFee = Number(event.transponderRentalFee);
  const rentalFee = Math.round(unitRentalFee * qty * 100) / 100;

  if (paymentMethod === "cash") {
    const tender = parseCashTendered(req.body.cashTendered, rentalFee);
    if (tender && "error" in tender) return res.status(400).json({ error: tender.error });
    await db.update(registrationsTable)
      .set({ transponderRental: true })
      .where(eq(registrationsTable.id, regId));
    await recordCashAddon(eventId, regId, "transponder_rental", rentalFee, tender, qty);
    return res.json({ success: true, rentalFee, quantity: qty, cashTendered: tender?.tendered ?? null, cashChange: tender?.change ?? null });
  }

  if (paymentMethod === "reader") {
    const readerResult = await addonOnReader(req, eventId, regId, "transponder_rental", rentalFee, qty > 1 ? "Transponder rentals" : "Transponder rental", qty);
    return res.status(readerResult.status).json(readerResult.body);
  }

  if (paymentMethod === "card") {
    try {
      const [club] = await db.select().from(clubsTable).where(eq(clubsTable.id, event.clubId));
      if (!club?.stripeAccountId) {
        return res.status(400).json({ error: ORGANIZER_NO_STRIPE });
      }

      const stripe = await getUncachableStripeClient();
      const appUrl = getAppUrl();
      const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, reg.riderId));

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        line_items: [{
          price_data: {
            currency: "usd",
            product_data: { name: "Active Transponder Rental" },
            unit_amount: Math.round(unitRentalFee * 100),
          },
          quantity: qty,
        }],
        customer_email: rider?.email ?? undefined,
        payment_intent_data: {
          ...transferTo(clubStripeOf(club)!),
        },
        metadata: { registrationId: String(regId), type: "transponder_rental", quantity: String(qty) },
        ...checkoutUiParams(await embeddedAllowed(req.body?.embedded === true), {
          success_url: `${appUrl}/events/${eventId}/checkin`,
          cancel_url: `${appUrl}/events/${eventId}/checkin`,
        }),
      }, onClub(clubStripeOf(club)!));

      await recordCardAddonPending(eventId, regId, "transponder_rental", rentalFee, session.id, qty);
      return res.json({ checkoutUrl: session.url, clientSecret: session.client_secret ?? null, stripeAccount: browserAccount(clubStripeOf(club)!), sessionId: session.id, rentalFee });
    } catch (err: any) {
      req.log?.error({ err: err?.message }, "[add-transponder-rental] Error");
      return res.status(500).json({ error: organizerCardError(err) });
    }
  }

  return res.status(400).json({ error: "Choose Cash, Card or a card reader, then try again." });
});

// ── Organizer: add RFID sticker purchase at check-in gate ─────────────────────
router.post("/events/:eventId/registrations/:regId/add-rfid-sticker", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const regId = Number(req.params.regId);
  const { paymentMethod } = req.body; // 'cash' | 'card'

  const [reg] = await db.select().from(registrationsTable).where(eq(registrationsTable.id, regId));
  if (!reg) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });
  if (reg.eventId !== eventId) return res.status(403).json({ error: "This registration is for a different event. Refresh the page and try again." });
  const [event] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
  // Group race teams buy one per member, as often as they need; anyone else buys one.
  const quantity = addonQuantity(req.body?.quantity, event);
  if ("error" in quantity) return res.status(400).json({ error: quantity.error });
  const qty = quantity.qty;
  if (!event?.groupRace && reg.rfidStickerPurchased && await addonIsPaid(reg, "rfid_sticker")) {
    return res.status(400).json({ error: "This rider's RFID tag is already paid." });
  }

  // The event's sticker fee, or the club's RFID Tag price (Admin → Sell Items).
  const unitFee = event ? checkinSellPrices(event, await listClubSellItems(event.clubId)).rfidTag : null;
  if (!event || unitFee == null) {
    return res.status(400).json({ error: "RFID tags have no price yet. Set one in Admin → Sell Items, or turn on RFID stickers in the event's settings." });
  }
  const stickerFee = Math.round(unitFee * qty * 100) / 100;

  if (paymentMethod === "cash") {
    const tender = parseCashTendered(req.body.cashTendered, stickerFee);
    if (tender && "error" in tender) return res.status(400).json({ error: tender.error });
    await db.update(registrationsTable)
      .set({ rfidStickerPurchased: true })
      .where(and(eq(registrationsTable.eventId, eventId), eq(registrationsTable.riderId, reg.riderId)));
    await recordCashAddon(eventId, regId, "rfid_sticker", stickerFee, tender, qty);
    return res.json({ success: true, stickerFee, quantity: qty, cashTendered: tender?.tendered ?? null, cashChange: tender?.change ?? null });
  }

  if (paymentMethod === "reader") {
    const readerResult = await addonOnReader(req, eventId, regId, "rfid_sticker", stickerFee, qty > 1 ? "RFID tags" : "RFID tag", qty);
    return res.status(readerResult.status).json(readerResult.body);
  }

  if (paymentMethod === "card") {
    try {
      const [club] = await db.select().from(clubsTable).where(eq(clubsTable.id, event.clubId));
      if (!club?.stripeAccountId) {
        return res.status(400).json({ error: ORGANIZER_NO_STRIPE });
      }

      const stripe = await getUncachableStripeClient();
      const appUrl = getAppUrl();
      const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, reg.riderId));

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        line_items: [{
          price_data: {
            currency: "usd",
            product_data: { name: "RFID Tag" },
            unit_amount: Math.round(unitFee * 100),
          },
          quantity: qty,
        }],
        customer_email: rider?.email ?? undefined,
        payment_intent_data: {
          ...transferTo(clubStripeOf(club)!),
        },
        metadata: { registrationId: String(regId), type: "rfid_sticker", quantity: String(qty) },
        ...checkoutUiParams(await embeddedAllowed(req.body?.embedded === true), {
          success_url: `${appUrl}/events/${eventId}/checkin`,
          cancel_url: `${appUrl}/events/${eventId}/checkin`,
        }),
      }, onClub(clubStripeOf(club)!));

      await recordCardAddonPending(eventId, regId, "rfid_sticker", stickerFee, session.id, qty);
      return res.json({ checkoutUrl: session.url, clientSecret: session.client_secret ?? null, stripeAccount: browserAccount(clubStripeOf(club)!), sessionId: session.id, stickerFee });
    } catch (err: any) {
      req.log?.error({ err: err?.message }, "[add-rfid-sticker] Error");
      return res.status(500).json({ error: organizerCardError(err) });
    }
  }

  return res.status(400).json({ error: "Choose Cash, Card or a card reader, then try again." });
});

// ── Organizer: what check-in can sell at this event, and for how much ─────────
router.get("/events/:eventId/sell-prices", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const [event] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  return res.json(checkinSellPrices(event, await listClubSellItems(event.clubId)));
});

// ── Organizer: sell an RM TrackR at the check-in gate (POS) ────────────────────
// Cash marks it purchased now; card returns a Stripe Checkout session the
// employee opens on their device to key in the card, or shows as a QR code for
// the rider to pay on their phone. Card numbers never touch our servers.
router.post("/events/:eventId/registrations/:regId/add-rm-trackr", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const regId = Number(req.params.regId);
  const { paymentMethod } = req.body; // 'cash' | 'card'

  const [reg] = await db.select().from(registrationsTable).where(eq(registrationsTable.id, regId));
  if (!reg) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });
  if (reg.eventId !== eventId) return res.status(403).json({ error: "This registration is for a different event. Refresh the page and try again." });
  if (reg.status === "void") return res.status(400).json({ error: "This registration was cancelled" });
  // Chosen at registration on a pay-at-gate event: collect the price now.
  const [event] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  // Group race teams buy one per member, as often as they need; anyone else buys one.
  const quantity = addonQuantity(req.body?.quantity, event);
  if ("error" in quantity) return res.status(400).json({ error: quantity.error });
  const qty = quantity.qty;
  if (!event.groupRace && reg.rmTrackrPurchased && await addonIsPaid(reg, "rm_trackr")) {
    return res.status(400).json({ error: `This rider's ${RM_TRACKR_NAME} is already paid.` });
  }
  // The event's RM TrackR price, or the club's (Admin → Sell Items).
  const unitPrice = checkinSellPrices(event, await listClubSellItems(event.clubId)).rmTrackr;
  if (unitPrice == null) return res.status(400).json({ error: `Your club has hidden the ${RM_TRACKR_NAME} in Admin → Sell Items. Show it there to sell it.` });
  const price = Math.round(unitPrice * qty * 100) / 100;

  if (paymentMethod === "cash") {
    const tender = parseCashTendered(req.body.cashTendered, price);
    if (tender && "error" in tender) return res.status(400).json({ error: tender.error });
    await markRmTrackrPurchased(eventId, reg.riderId);
    await recordCashAddon(eventId, regId, "rm_trackr", price, tender, qty);
    return res.json({ success: true, price, quantity: qty, cashTendered: tender?.tendered ?? null, cashChange: tender?.change ?? null });
  }

  if (paymentMethod === "reader") {
    const readerResult = await addonOnReader(req, eventId, regId, "rm_trackr", price, RM_TRACKR_NAME, qty);
    return res.status(readerResult.status).json(readerResult.body);
  }

  if (paymentMethod === "card") {
    try {
      const [club] = await db.select().from(clubsTable).where(eq(clubsTable.id, event.clubId));
      if (!club?.stripeAccountId) {
        return res.status(400).json({ error: ORGANIZER_NO_STRIPE });
      }

      const stripe = await getUncachableStripeClient();
      const appUrl = getAppUrl();
      const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, reg.riderId));

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        line_items: [{
          price_data: {
            currency: "usd",
            product_data: { name: RM_TRACKR_NAME },
            unit_amount: Math.round(unitPrice * 100),
          },
          quantity: qty,
        }],
        customer_email: rider?.email ?? undefined,
        payment_intent_data: {
          ...transferTo(clubStripeOf(club)!),
        },
        metadata: { registrationId: String(regId), type: "rm_trackr", quantity: String(qty) },
        ...checkoutUiParams(await embeddedAllowed(req.body?.embedded === true), {
          success_url: `${appUrl}/events/${eventId}/checkin`,
          cancel_url: `${appUrl}/events/${eventId}/checkin`,
        }),
      }, onClub(clubStripeOf(club)!));

      await recordCardAddonPending(eventId, regId, "rm_trackr", price, session.id, qty);
      return res.json({ checkoutUrl: session.url, clientSecret: session.client_secret ?? null, stripeAccount: browserAccount(clubStripeOf(club)!), sessionId: session.id, price });
    } catch (err: any) {
      req.log?.error({ err: err?.message }, "[add-rm-trackr] Error");
      return res.status(500).json({ error: organizerCardError(err) });
    }
  }

  return res.status(400).json({ error: "Choose Cash, Card or a card reader, then try again." });
});

// ── Public: verify RM TrackR Stripe payment and mark purchased ─────────────────
router.post("/public/registrations/:id/verify-rm-trackr", async (req, res) => {
  const id = Number(req.params.id);
  const { sessionId } = req.body;
  if (!sessionId) return res.status(400).json({ error: "This payment link is incomplete. Start the payment again." });

  try {
    const stripe = await getUncachableStripeClient();
    const session = await retrievePayment(stripe, sessionId, await registrationClubStripe(id));

    if (session.metadata?.registrationId !== String(id) || session.metadata?.type !== "rm_trackr") {
      return res.status(403).json({ error: "This payment link doesn't match this RM TrackR purchase. Start the payment again." });
    }
    if (session.payment_status !== "paid") {
      return res.status(402).json({ error: "The payment hasn't finished yet. Finish paying in the Stripe window, then try again." });
    }

    const [reg] = await db.select({ riderId: registrationsTable.riderId, eventId: registrationsTable.eventId })
      .from(registrationsTable).where(eq(registrationsTable.id, id));
    if (!reg) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });

    await markRmTrackrPurchased(reg.eventId, reg.riderId);
    await confirmAddonPayment(session as any, reg.eventId);
    return res.json({ paid: true });
  } catch (err: any) {
    req.log?.error({ err: err?.message }, "[verify-rm-trackr] Error");
    return sendPaymentCheckError(res, err);
  }
});

// ── Public: verify RFID sticker Stripe payment and mark purchased ──────────────
router.post("/public/registrations/:id/verify-rfid-sticker", async (req, res) => {
  const id = Number(req.params.id);
  const { sessionId } = req.body;
  if (!sessionId) return res.status(400).json({ error: "This payment link is incomplete. Start the payment again." });

  try {
    const stripe = await getUncachableStripeClient();
    const session = await retrievePayment(stripe, sessionId, await registrationClubStripe(id));

    if (session.metadata?.registrationId !== String(id) || session.metadata?.type !== "rfid_sticker") {
      return res.status(403).json({ error: "This payment link doesn't match this sticker purchase. Start the payment again." });
    }
    if (session.payment_status !== "paid") {
      return res.status(402).json({ error: "The payment hasn't finished yet. Finish paying in the Stripe window, then try again." });
    }

    const [reg] = await db.select({ riderId: registrationsTable.riderId, eventId: registrationsTable.eventId })
      .from(registrationsTable).where(eq(registrationsTable.id, id));
    if (!reg) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });

    await db.update(registrationsTable)
      .set({ rfidStickerPurchased: true })
      .where(and(eq(registrationsTable.eventId, reg.eventId), eq(registrationsTable.riderId, reg.riderId)));
    await confirmAddonPayment(session as any, reg.eventId);

    return res.json({ paid: true });
  } catch (err: any) {
    req.log?.error({ err: err?.message }, "[verify-rfid-sticker] Error");
    return sendPaymentCheckError(res, err);
  }
});

// ── Public: verify transponder rental Stripe payment and activate rental ──────
router.post("/public/registrations/:id/verify-transponder-rental", async (req, res) => {
  const id = Number(req.params.id);
  const { sessionId } = req.body;
  if (!sessionId) return res.status(400).json({ error: "This payment link is incomplete. Start the payment again." });

  try {
    const stripe = await getUncachableStripeClient();
    const session = await retrievePayment(stripe, sessionId, await registrationClubStripe(id));

    if (session.metadata?.registrationId !== String(id) || session.metadata?.type !== "transponder_rental") {
      return res.status(403).json({ error: "This payment link doesn't match this rental. Start the payment again." });
    }
    if (session.payment_status !== "paid") {
      return res.status(402).json({ error: "The payment hasn't finished yet. Finish paying in the Stripe window, then try again." });
    }

    const [reg] = await db.update(registrationsTable)
      .set({ transponderRental: true })
      .where(eq(registrationsTable.id, id))
      .returning();

    if (!reg) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });
    await confirmAddonPayment(session as any, reg.eventId);

    return res.json({ paid: true });
  } catch (err: any) {
    req.log?.error({ err: err?.message }, "[verify-transponder-rental] Error");
    return sendPaymentCheckError(res, err);
  }
});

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

// ── Organizer: waiver acknowledgment history for a rider ──────────────────────
router.get("/clubs/:clubId/riders/:riderId/waiver-acknowledgments", async (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const clubId = Number(req.params.clubId);
  const riderId = Number(req.params.riderId);

  // Enforce club scope: non-super-admin staff may only query their own club
  const staffCId = getStaffClubId(res);
  if (staffCId !== null && staffCId !== clubId) {
    return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  const rows = await db.select({
    id: registrationsTable.id,
    waiverAcknowledgedAt: registrationsTable.waiverAcknowledgedAt,
    waiverSnapshot: registrationsTable.waiverSnapshot,
    eventId: eventsTable.id,
    eventName: eventsTable.name,
    eventDate: eventsTable.date,
  })
    .from(registrationsTable)
    .innerJoin(eventsTable, eq(registrationsTable.eventId, eventsTable.id))
    .where(
      and(
        eq(registrationsTable.riderId, riderId),
        eq(eventsTable.clubId, clubId),
        sql`${registrationsTable.waiverAcknowledgedAt} IS NOT NULL`,
      )
    )
    .orderBy(desc(registrationsTable.waiverAcknowledgedAt));

  const seenEvents = new Set<number>();
  return res.json(rows.filter(r => !seenEvents.has(r.eventId) && !!seenEvents.add(r.eventId)).map(r => ({
    id: r.id,
    eventId: r.eventId,
    eventName: r.eventName,
    eventDate: typeof r.eventDate === "string" ? r.eventDate : (r.eventDate as Date).toISOString(),
    waiverAcknowledgedAt: r.waiverAcknowledgedAt ? r.waiverAcknowledgedAt.toISOString() : null,
    waiverSnapshot: r.waiverSnapshot,
    pdfUrl: r.waiverSnapshot ? waiverPdfOf(r.waiverSnapshot) : null,
  })));
});

// ── Public: check if a bib number is already taken for an event ───────────────
// Optional query param: excludeRiderId — rider to exclude from the check
// (same rider registering for multiple classes should not be flagged)
router.get("/public/events/:eventId/check-bib", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const bib = ((req.query.bib as string) || "").trim();
  if (!bib) return res.status(400).json({ error: "Enter a bib number." });
  const excludeRiderId = req.query.excludeRiderId ? Number(req.query.excludeRiderId) : null;

  const conditions = [
    eq(registrationsTable.eventId, eventId),
    eq(registrationsTable.bibNumber, bib),
    ne(registrationsTable.status, "void"),
    ...(excludeRiderId ? [ne(registrationsTable.riderId, excludeRiderId)] : []),
  ];

  const existing = await db.select({ id: registrationsTable.id })
    .from(registrationsTable)
    .where(and(...conditions))
    .limit(1);

  return res.json({ taken: existing.length > 0 });
});

// ── Public: classes a rider is already registered for at an event ─────────────
router.get("/public/events/:eventId/rider-classes", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const riderId = Number(req.query.riderId);
  if (!riderId || isNaN(riderId)) return res.json({ registeredClasses: [] });

  const rows = await db.select({ raceClass: registrationsTable.raceClass })
    .from(registrationsTable)
    .where(and(
      eq(registrationsTable.eventId, eventId),
      eq(registrationsTable.riderId, riderId),
      ne(registrationsTable.status, "void"),
      // An unfinished payment doesn't hold the class; registering again clears it.
      or(eq(registrationsTable.paymentStatus, "paid"), eq(registrationsTable.status, "confirmed")),
    ));

  return res.json({ registeredClasses: rows.map(r => r.raceClass) });
});

// ── Public: event info for the registration form ─────────────────────────────
router.get("/public/events/:eventId/register-info", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const rows = await db.select({
    id: eventsTable.id,
    clubId: eventsTable.clubId,
    name: eventsTable.name,
    date: eventsTable.date,
    state: eventsTable.state,
    location: eventsTable.location,
    trackName: eventsTable.trackName,
    raceClasses: eventsTable.raceClasses,
    raceClassDetails: eventsTable.raceClassDetails,
    status: eventsTable.status,
    entryFee: eventsTable.entryFee,
    paymentEnabled: eventsTable.paymentEnabled,
    requireAma: eventsTable.requireAma,
    maxRiders: eventsTable.maxRiders,
    registrationOpen: eventsTable.registrationOpen,
    registrationClose: eventsTable.registrationClose,
    clubName: clubsTable.name,
    clubLogoUrl: clubsTable.logoUrl,
    imageUrl: eventsTable.imageUrl,
    timingTechnology: eventsTable.timingTechnology,
    transponderRentalEnabled: eventsTable.transponderRentalEnabled,
    transponderRentalFee: eventsTable.transponderRentalFee,
    rfidStickerFee: eventsTable.rfidStickerFee,
    purchaseOptions: eventsTable.purchaseOptions,
    contingencyBrands: eventsTable.contingencyBrands,
    noDuplicateBibs: eventsTable.noDuplicateBibs,
    requireClubId: eventsTable.requireClubId,
    requireWaiver: eventsTable.requireWaiver,
    requireLiabilityWaiver: eventsTable.requireLiabilityWaiver,
    requireTransponder: eventsTable.requireTransponder,
    groupRace: eventsTable.groupRace,
    ridersPerGroup: eventsTable.ridersPerGroup,
    earlyBirdFee: eventsTable.earlyBirdFee,
    earlyBirdEndsAt: eventsTable.earlyBirdEndsAt,
    endDate: eventsTable.endDate,
    streetAddress: eventsTable.streetAddress,
    zip: eventsTable.zip,
    trackLat: eventsTable.trackLat,
    trackLng: eventsTable.trackLng,
    // The club's public contact (club profile), shown on the registration page and event page.
    clubContactEmail: clubsTable.contactEmail,
    clubContactPhone: clubsTable.contactPhone,
    clubWebsite: clubsTable.website,
  }).from(eventsTable)
    .leftJoin(clubsTable, eq(eventsTable.clubId, clubsTable.id))
    .where(eq(eventsTable.id, eventId));

  if (!rows[0]) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  const e = rows[0];
  // Class entries so far (a rider in two classes is two entries); void entries don't count.
  const [{ entryCount }] = await db.select({ entryCount: count() }).from(registrationsTable)
    .where(and(eq(registrationsTable.eventId, eventId), ne(registrationsTable.status, "void")));

  // Fetch club settings: waiver text + pdf + default class details
  const [settings] = await db.select({
    riderAcknowledgement: clubSettingsTable.riderAcknowledgement,
    waiverPdfUrl: clubSettingsTable.waiverPdfUrl,
    liabilityWaiverText: clubSettingsTable.liabilityWaiverText,
    liabilityWaiverPdfUrl: clubSettingsTable.liabilityWaiverPdfUrl,
    liabilityWaiverFields: clubSettingsTable.liabilityWaiverFields,
    defaultClasses: clubSettingsTable.defaultClasses,
  }).from(clubSettingsTable).where(eq(clubSettingsTable.clubId, e.clubId));

  const waiverText: string | null = e.requireWaiver ? (settings?.riderAcknowledgement ?? null) : null;
  const waiverPdfUrl: string | null = e.requireWaiver ? (settings?.waiverPdfUrl ?? null) : null;
  const liabilityWaiverText: string | null = e.requireLiabilityWaiver ? (settings?.liabilityWaiverText ?? null) : null;
  const liabilityWaiverPdfUrl: string | null = e.requireLiabilityWaiver ? (settings?.liabilityWaiverPdfUrl ?? null) : null;
  const liabilityWaiverFields = e.requireLiabilityWaiver ? (settings?.liabilityWaiverFields ?? null) : null;

  // Build classDetails: start from club-level defaults, then overlay per-event overrides
  const classDetails: Record<string, string> = {};
  const defaultClasses = (settings?.defaultClasses ?? []) as { id: string; name: string; details?: string }[];
  for (const dc of defaultClasses) {
    if (dc.details && dc.details.trim()) classDetails[dc.name] = dc.details.trim();
  }
  const eventLevelDetails = (e.raceClassDetails ?? {}) as Record<string, string>;
  for (const [cls, detail] of Object.entries(eventLevelDetails)) {
    if (detail && detail.trim()) classDetails[cls] = detail.trim();
  }

  // The entry fee charged today (early-bird by the track's local date, from the
  // shared price calculator), so the website and the app needn't know time zones.
  const today = entryPriceOn(e, eventToday(e));
  const earlyBirdActive = today.earlyBird;
  const currentEntryFee = earlyBirdActive || e.entryFee ? today.cents / 100 : null;

  // RM Roost's service fee per paid entry, shown at checkout when the event takes card payments.
  const serviceFeeCents = e.paymentEnabled ? (await clubRegistrationFeeCents(e.clubId)).cents : 0;

  return res.json({
    ...e,
    // Through 11:59 PM on the last event day, unless closed earlier (lib/eventStatus.ts).
    registrationOpenNow: registrationOpenNow(e),
    earlyBirdActive,
    currentEntryFee,
    serviceFeeCents,
    entryCount,
    // Which kinds of tag the event's readers use (RM TrackR, RFID or both).
    timingTags: await eventTimingTags(eventId),
    entryFee: e.entryFee ? Number(e.entryFee) : null,
    earlyBirdFee: e.earlyBirdFee ? Number(e.earlyBirdFee) : null,
    earlyBirdEndsAt: e.earlyBirdEndsAt ?? null,
    transponderRentalFee: e.transponderRentalFee ? Number(e.transponderRentalFee) : null,
    // The RFID tag riders can buy with their entry (the server charges it only when set above $0).
    rfidStickerFee: e.rfidStickerFee && Number(e.rfidStickerFee) > 0 ? Number(e.rfidStickerFee) : null,
    classDetails,
    waiverText,
    waiverPdfUrl,
    liabilityWaiverText,
    liabilityWaiverPdfUrl,
    liabilityWaiverFields,
  });
});

// ── Public: self-service rider registration ───────────────────────────────────
router.post("/public/events/:eventId/register", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const { firstName, lastName, email, phone, dateOfBirth, emergencyContact, emergencyPhone, hometown, homeState, streetAddress, city, zip, raceClass, bibNumber, amaNumber, clubIdNumber, statsEmailOptIn, sponsors, rentTransponder, myLapsTransponderNumber, selectedPurchaseOptions, compCode, waiverAcknowledgedAt, purchaseRfidSticker, riderId: hintedRiderId } = req.body;

  // Accept raceClasses[] (new multi-class) or raceClass string (backward compat)
  const rawClasses = Array.isArray(req.body.raceClasses) ? (req.body.raceClasses as string[]) : null;
  const raceClassList: string[] = rawClasses ?? (raceClass ? [raceClass] : []);

  if (!firstName || !lastName || !email || raceClassList.length === 0) {
    return res.status(400).json({ error: "Enter the rider's first name, last name and email, and choose at least one class." });
  }
  if (raceClassList.length !== new Set(raceClassList).size) {
    return res.status(400).json({ error: "The same class is picked twice. Remove the duplicate and try again." });
  }

  // Confirm event exists and is open for registration
  const events = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!events[0]) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  const normalizedTransponderNumber =
    normalizeActiveTransponderIdentifier(myLapsTransponderNumber);
  const hasNonblankTransponder =
    myLapsTransponderNumber != null &&
    (typeof myLapsTransponderNumber !== "string" || myLapsTransponderNumber.trim() !== "");
  if (hasNonblankTransponder && !normalizedTransponderNumber) {
    return res.status(400).json({
      error: "Enter the ID printed on the transponder (up to 9 numbers or letters A–F).",
    });
  }
  { const registryProblem = await trackrFieldProblem(normalizedTransponderNumber); if (registryProblem) return res.status(422).json({ error: registryProblem }); }
  if (!events[0].groupRace && !isRegistrationTransponderRequirementSatisfied(
    events[0],
    {
      transponderNumber: normalizedTransponderNumber,
      rentTransponder,
      buyTransponder: includesRmTrackr(resolvePurchaseOptions(selectedPurchaseOptions, events[0].purchaseOptions)),
    },
  )) {
    return res.status(400).json({
      error: "Enter your transponder number, or choose to rent or buy one.",
    });
  }
  if (events[0].requireAma && !amaNumber) {
    return res.status(400).json({ error: "AMA # is required for this event" });
  }
  if (events[0].requireClubId && !clubIdNumber) {
    return res.status(400).json({ error: "Club ID # is required for this event" });
  }
  if (events[0].requireWaiver && !waiverAcknowledgedAt) {
    return res.status(400).json({ error: "You must accept the club waiver to complete registration" });
  }

  const liabilityWaiverSignatureId = req.body.liabilityWaiverSignatureId ? Number(req.body.liabilityWaiverSignatureId) : null;
  if (events[0].requireLiabilityWaiver) {
    if (!liabilityWaiverSignatureId) {
      return res.status(400).json({ error: "You must sign the liability waiver to complete registration" });
    }
    const [sig] = await db.select({
      id: liabilityWaiverSignaturesTable.id,
      eventId: liabilityWaiverSignaturesTable.eventId,
      registrationId: liabilityWaiverSignaturesTable.registrationId,
      signerEmail: liabilityWaiverSignaturesTable.signerEmail,
    })
      .from(liabilityWaiverSignaturesTable)
      .where(eq(liabilityWaiverSignaturesTable.id, liabilityWaiverSignatureId));
    if (!sig || sig.eventId !== eventId) {
      return res.status(400).json({ error: "The waiver signature couldn't be confirmed. Sign the waiver again." });
    }
    // A signature belongs to one registration and to the person registering: it must be
    // unused and signed with the registration email (or the signed-in rider account's email).
    if (sig.registrationId != null) {
      return res.status(400).json({ error: "This liability waiver signature was already used for another registration. Please sign the waiver again." });
    }
    const signer = sig.signerEmail.trim().toLowerCase();
    const riderAccountForWaiver = await requestRiderAccount(req);
    const allowedSignerEmails = [String(email).trim().toLowerCase(), riderAccountForWaiver?.email.trim().toLowerCase()].filter(Boolean);
    if (!allowedSignerEmails.includes(signer)) {
      return res.status(400).json({ error: "The liability waiver was signed with a different email address. Please sign it with the email you are registering with." });
    }
  }

  // Fetch waiver text server-side so the snapshot can't be spoofed by the client
  let serverWaiverSnapshot: string | null = null;
  if (events[0].requireWaiver && waiverAcknowledgedAt) {
    serverWaiverSnapshot = acknowledgementSnapshot(await clubWaiverSettings(events[0].clubId));
    if (!serverWaiverSnapshot) {
      return res.status(400).json({ error: "This event's acknowledgement form isn't set up yet. Contact the organizer." });
    }
  }
  // Open through 11:59 PM on the event's last day at the track (race day included),
  // unless the organizer closes it earlier (lib/eventStatus.ts).
  const now = new Date();
  if (events[0].registrationOpen && now < new Date(events[0].registrationOpen)) {
    return res.status(409).json({ error: "Registration for this event hasn't opened yet. Check the event page for when it opens." });
  }
  if (events[0].registrationClose && now > new Date(events[0].registrationClose)) {
    return res.status(409).json({ error: "Registration for this event has closed. Contact the event organizer if you still want to race." });
  }
  if (!registrationOpenNow(events[0], now)) {
    return res.status(409).json({ error: "Registration for this event isn't open. Check the event page for registration dates." });
  }
  // Validate each selected class against the event's class list
  if (events[0].raceClasses) {
    for (const cls of raceClassList) {
      if (!events[0].raceClasses.includes(cls)) {
        return res.status(400).json({ error: `${cls} isn't a class at this event. Choose a class from the list.` });
      }
    }
  }

  // Group race: the registration is a team. The rider registering is the captain
  // (member 1); the form also gives the team name and every other member.
  const team = events[0].groupRace ? parseTeamInput(req.body ?? {}, events[0].ridersPerGroup) : null;
  if (team && "error" in team) return res.status(400).json({ error: team.error });
  // Each rider's own numbers, or a rental / RM TrackR / RFID tag for them.
  const teamTrackrPrice = eventTrackrPrice(events[0].purchaseOptions);
  const teamGear = team
    ? parseTeamGear(req.body?.teamGear, team.members.length + 1,
        [`${String(firstName).trim()} ${String(lastName).trim()}`, ...team.members.map(m => `${m.firstName} ${m.lastName}`)],
        { rental: !!events[0].transponderRentalEnabled, trackr: teamTrackrPrice != null, rfidTag: !!(events[0].rfidStickerFee && Number(events[0].rfidStickerFee) > 0) })
    : null;
  if (teamGear && "error" in teamGear) return res.status(400).json({ error: teamGear.error });
  if (teamGear) {
    for (const g of teamGear) {
      const registryProblem = await trackrFieldProblem(g.trackrNumber);
      if (registryProblem) return res.status(422).json({ error: registryProblem });
    }
  }
  if (teamGear && events[0].requireTransponder && teamGear.some(g => !g.trackrChoice)) {
    const missing = teamGear.findIndex(g => !g.trackrChoice);
    return res.status(400).json({ error: `Every rider needs a transponder for this event. Enter rider ${missing + 1}'s RM TrackR number, or choose to rent or buy one.` });
  }
  if (teamGear) {
    const tags = teamGear.flatMap(g => [g.rfidNumber, g.trackrNumber]).filter((t): t is string => !!t);
    const conflict = await teamTagConflict(eventId, null, null, tags);
    if (conflict) return res.status(409).json({ error: conflict });
  }
  const gearCounts = teamGear ? teamGearCounts(teamGear) : null;

  // Resolve identity before duplicate-bib checks. A selected profile is authoritative
  // as long as its email matches; typed names are profile edits, not identity checks.
  // "Register a different rider on this email" (a family's second child) makes a
  // new profile, so the entry never lands on the profile already on that email.
  const riderResolution: RiderResolution = req.body.newRider === true && !hintedRiderId
    ? { rider: null }
    : await resolveRegistrationRider(String(email), hintedRiderId, await requestRiderAccount(req), { firstName, lastName });
  if ("error" in riderResolution) {
    return res.status(riderResolution.status).json({ error: riderResolution.error });
  }
  const resolvedExistingRider = riderResolution.rider;

  // A transponder is assigned to one rider at a time: a rider registering with
  // their own number can't use one that's on someone else's profile.
  if (normalizedTransponderNumber && !rentTransponder) {
    const owner = await riderIdForTransponder(normalizedTransponderNumber);
    if (owner != null && owner !== resolvedExistingRider?.id) {
      return res.status(409).json({ error: TRANSPONDER_TAKEN_FOR_RIDER });
    }
  }

  // One entry per rider per class. An earlier checkout the rider never finished
  // is cleared so they can register again, unless Stripe says it was paid.
  if (resolvedExistingRider) {
    const earlier = await db.select().from(registrationsTable).where(and(
      eq(registrationsTable.eventId, eventId),
      eq(registrationsTable.riderId, resolvedExistingRider.id),
      inArray(registrationsTable.raceClass, raceClassList),
      ne(registrationsTable.status, "void"),
    ));
    for (const prior of earlier) {
      if (prior.paymentStatus !== "paid" && prior.status === "pending" && prior.stripeSessionId) {
        const stripe = await getUncachableStripeClient().catch(() => null);
        const priorClub = await registrationClubStripe(prior.id);
        const sessionId = prior.stripeSessionId;
        const session = stripe && sessionId.startsWith("cs_")
          ? await onClubOrPlatform(priorClub, o => stripe.checkout.sessions.retrieve(sessionId, undefined, o)).catch(() => null)
          : null;
        if (session?.payment_status === "paid") await confirmRegistrationSession(session);
        else if (session?.status === "open") await onClubOrPlatform(priorClub, o => stripe!.checkout.sessions.expire(sessionId, undefined, o)).catch(() => {});
        // An unfinished rider-app payment sheet: record it if it went through,
        // otherwise cancel it so the old sheet can't charge for a voided entry.
        if (stripe && sessionId.startsWith("pi_")) {
          const pi = await onClubOrPlatform(priorClub, o => stripe.paymentIntents.retrieve(sessionId, undefined, o)).catch(() => null);
          if (pi?.status === "succeeded") await confirmRegistrationSession(paymentIntentAsPaid(pi));
          else if (pi && pi.metadata?.source === RIDER_APP_PAYMENT && pi.status !== "canceled" && pi.status !== "processing") {
            await onClubOrPlatform(priorClub, o => stripe.paymentIntents.cancel(sessionId, undefined, o)).catch(() => {});
          }
        }
      }
    }
    const current = earlier.length
      ? await db.select().from(registrationsTable).where(inArray(registrationsTable.id, earlier.map(r => r.id)))
      : [];
    const settled = current.filter(r => r.status !== "void" && (r.paymentStatus === "paid" || r.status === "confirmed"));
    if (settled.length) {
      return res.status(409).json({ error: `Already registered for ${[...new Set(settled.map(r => r.raceClass))].join(", ")} at this event.` });
    }
    const abandoned = current.filter(r => r.status === "pending" && r.paymentStatus !== "paid");
    if (abandoned.length) {
      await db.update(registrationsTable).set({ status: "void" }).where(inArray(registrationsTable.id, abandoned.map(r => r.id)));
      // The abandoned checkout no longer uses its discount code.
      for (const code of new Set(abandoned.map(r => r.compCode).filter((c): c is string => !!c))) {
        await releaseCompCodeIfCheckoutInactive(eventId, resolvedExistingRider.id, code);
      }
    }
    // Timing counts a team under its captain, so a captain leads one team per event.
    if (team) {
      const [otherTeam] = await db.select({ teamName: registrationsTable.teamName }).from(registrationsTable).where(and(
        eq(registrationsTable.eventId, eventId),
        eq(registrationsTable.riderId, resolvedExistingRider.id),
        ne(registrationsTable.status, "void"),
      )).limit(1);
      if (otherTeam) {
        const which = otherTeam.teamName ? `team ${otherTeam.teamName}` : "a team";
        return res.status(409).json({ error: `${firstName} ${lastName} already registered ${which} at this event. Each team needs its own captain: have another team member register this team.` });
      }
    }
  }

  // Enforce per-class rider limits for each selected class
  const limits = (events[0].raceClassLimits ?? {}) as Record<string, number | null>;
  for (const cls of raceClassList) {
    const classLimit = limits[cls];
    if (classLimit != null && classLimit > 0) {
      const classCount = await db.select({ count: sql<number>`count(*)::int` })
        .from(registrationsTable)
        .where(and(eq(registrationsTable.eventId, eventId), eq(registrationsTable.raceClass, cls), ne(registrationsTable.status, "void")));
      if ((classCount[0]?.count ?? 0) >= classLimit) {
        return res.status(409).json({ error: `${cls} is full (${classLimit} riders). Choose another class, or contact the event organizer.` });
      }
    }
  }

  // Enforce unique bib numbers if the event requires it
  // Exclude the registering rider — same rider registering for multiple classes can keep the same bib
  if (events[0].noDuplicateBibs && bibNumber) {
    const riderIdForBibCheck = resolvedExistingRider?.id ?? null;

    const bibConditions: Parameters<typeof and>[0][] = [
      eq(registrationsTable.eventId, eventId),
      eq(registrationsTable.bibNumber, String(bibNumber)),
      ne(registrationsTable.status, "void"),
    ];
    if (riderIdForBibCheck) bibConditions.push(ne(registrationsTable.riderId, riderIdForBibCheck));

    const bibTaken = await db.select({ id: registrationsTable.id })
      .from(registrationsTable)
      .where(and(...bibConditions))
      .limit(1);
    if (bibTaken.length > 0) {
      return res.status(409).json({ error: `Bib #${bibNumber} is already taken for this event` });
    }
  }

  // Validate discount code if provided
  let compDiscount = 0;
  let compDiscountType: "fixed" | "percentage" = "fixed";
  let compDiscountRaw = 0;
  let validatedCompCode: string | null = null;
  let validatedCompCodeId: number | null = null;
  if (compCode) {
    const codeStr = String(compCode).trim().toUpperCase();

    // 1. Try event-scoped code first
    let [codeRow] = await db.select().from(compCodesTable).where(
      and(eq(compCodesTable.eventId, eventId), eq(compCodesTable.code, codeStr))
    );

    // 2. Fall back to club-level code (event_id IS NULL) for this event's club
    if (!codeRow) {
      const eventClubId = events[0]?.clubId;
      if (eventClubId) {
        [codeRow] = await db.select().from(compCodesTable).where(
          and(
            eq(compCodesTable.clubId, eventClubId),
            isNull(compCodesTable.eventId),
            eq(compCodesTable.code, codeStr),
          )
        );
      }
    }

    if (!codeRow) {
      return res.status(400).json({ error: "That discount code isn't valid or has already been used. Check the code and try again." });
    }
    if (codeRow.isActive === false) {
      return res.status(400).json({ error: "This discount code is no longer active" });
    }
    if (codeRow.expiresAt && new Date() > codeRow.expiresAt) {
      return res.status(400).json({ error: "This discount code has expired" });
    }
    if (codeRow.usesCount >= codeRow.maxUses) {
      return res.status(400).json({ error: "That discount code isn't valid or has already been used. Check the code and try again." });
    }
    // Category restriction: codes only discount entry fees, so a code limited to
    // categories applies only when this event's entry-fee category is one of them.
    // The category comes from the event, never from the request.
    const codeCatIds = ((codeRow.categoryIds as number[]) ?? []).map(Number);
    if (codeCatIds.length > 0) {
      const entryCat = events[0].entryFeeCategoryId;
      if (entryCat == null || !codeCatIds.includes(Number(entryCat))) {
        return res.status(400).json({ error: "This discount code is not valid for this event's entry fee" });
      }
    }
    // If this is a rider-specific code, validate that the submitting person matches
    if (codeRow.riderId) {
      const [assignedRider] = await db.select({
        firstName: ridersTable.firstName,
        lastName: ridersTable.lastName,
        email: ridersTable.email,
      }).from(ridersTable).where(eq(ridersTable.id, codeRow.riderId));

      if (!assignedRider) {
        return res.status(400).json({ error: "That comp code isn't valid. Check the spelling and try again." });
      }

      const normalize = (s: string) => s.trim().toLowerCase();
      const firstMatch = normalize(firstName) === normalize(assignedRider.firstName);
      const lastMatch = normalize(lastName) === normalize(assignedRider.lastName);
      const emailMatch = normalize(email) === normalize(assignedRider.email ?? "");

      if (!firstMatch || !lastMatch || !emailMatch) {
        return res.status(400).json({ error: "This discount code is reserved for a specific rider. Check that your name and email match the code's rider." });
      }
    }
    compDiscountType = (codeRow.discountType as "fixed" | "percentage") ?? "fixed";
    compDiscountRaw = Number(codeRow.amount);
    validatedCompCode = codeRow.code;
    validatedCompCodeId = codeRow.id;
  }

  // Claim one use of the code atomically, so two riders can't both take the last use.
  if (validatedCompCodeId != null) {
    const [claimed] = await db.update(compCodesTable)
      .set({ usesCount: sql`${compCodesTable.usesCount} + 1` })
      .where(and(eq(compCodesTable.id, validatedCompCodeId), lt(compCodesTable.usesCount, compCodesTable.maxUses)))
      .returning({ id: compCodesTable.id });
    if (!claimed) {
      return res.status(400).json({ error: "That discount code isn't valid or has already been used. Check the code and try again." });
    }
  }
  const releaseCompCodeUse = async () => {
    if (validatedCompCodeId == null) return;
    await db.update(compCodesTable)
      .set({ usesCount: sql`GREATEST(${compCodesTable.usesCount} - 1, 0)` })
      .where(eq(compCodesTable.id, validatedCompCodeId));
  };

  // A caller signed in as the profile's owner or manager may edit the saved profile
  // with what they submit (blank fields keep saved values). Anyone else, anonymous
  // or a different account, only fills fields the profile doesn't have yet.
  let rider: RiderRow;
  const profileFields = submittedRiderProfile(req.body, normalizedTransponderNumber);
  if (resolvedExistingRider) {
    const callerAccount = await requestRiderAccount(req);
    const callerManages = callerAccount ? await canManageRider(callerAccount, resolvedExistingRider) : false;
    const fieldsToSave = callerManages
      ? keepSavedTimingNumbers(resolvedExistingRider, profileFields)
      : fillOnlyEmptyProfileFields(resolvedExistingRider, profileFields);
    // The profile's email decides who owns it (riderAccess), so registering never
    // changes it: a parent registering a child from their account gets the receipt,
    // and the child's profile keeps its own email (or none).
    delete fieldsToSave.email;
    if (Object.keys(fieldsToSave).length > 0) {
      const [updated] = await db.update(ridersTable)
        .set(fieldsToSave)
        .where(eq(ridersTable.id, resolvedExistingRider.id))
        .returning();
      rider = updated;
    } else {
      rider = resolvedExistingRider;
    }
  } else {
    const [created] = await db.insert(ridersTable).values({
      ...profileFields,
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      email: email.trim(),
    }).returning();
    rider = created;
  }

  // Determine if payment is required (accounting for comp discount and purchase options)
  // A rental is recorded even when the event charges nothing for it.
  // Group races rent and buy per rider; anyone else gets one of each at most.
  const rentalQty = gearCounts ? gearCounts.rentals : (rentTransponder ? 1 : 0);
  const rfidQty = gearCounts ? gearCounts.rfidTags : (purchaseRfidSticker ? 1 : 0);
  const trackrQty = gearCounts ? gearCounts.trackrs : 0;
  const wantsRental = rentalQty > 0 && !!events[0].transponderRentalEnabled;
  const wantsRfidSticker = rfidQty > 0 && !!events[0].rfidStickerFee;
  // Prices come from the event's configured options, never from the request body.
  // A team's RM TrackRs are counted per rider below, not as one purchase option.
  const purchaseOptsList = resolvePurchaseOptions(selectedPurchaseOptions, events[0].purchaseOptions)
    .filter(o => !(team && String(o.id) === RM_TRACKR_OPTION_ID));
  const trackrUnitCents = trackrQty > 0 && teamTrackrPrice != null ? Math.round(teamTrackrPrice * 100) : 0;
  // The shared price calculator (lib/pricing): the same total the Register page
  // and the rider app showed. Codes discount entry fees only; add-ons are always
  // paid; each entry carries its share of the discount (leftover cents on the first).
  const quote = quoteRegistration(events[0], {
    classCount: raceClassList.length,
    rentals: rentalQty,
    rfidStickers: rfidQty,
    trackrs: trackrQty,
    trackrUnitCents,
    options: purchaseOptsList,
    discount: validatedCompCode ? { type: compDiscountType, amount: compDiscountRaw } : null,
  }, eventToday(events[0]));
  const rentalUnit = wantsRental ? toCents(events[0].transponderRentalFee) / 100 : 0;
  const rfidStickerUnit = wantsRfidSticker ? toCents(events[0].rfidStickerFee) / 100 : 0;
  const rentalFeeNum = quote.rentalCents / 100;
  const purchaseOptionsTotal = quote.optionsCents / 100;
  const discountCents = quote.discountCents;
  compDiscount = discountCents / 100;
  const discountShareCents = quote.discountShareCents;
  const classChargeCents = quote.classChargeCents;
  const addOnCents = quote.addOnCents;
  const netCents = quote.clubCents;
  const netFee = netCents / 100;
  const needsPayment = !!events[0].paymentEnabled && netCents > 0;
  const regStatus = needsPayment ? "pending" : "confirmed";

  // Insert one registration row per class
  const sharedRegFields = {
    eventId, riderId: rider.id,
    bibNumber: bibNumber || rider.bibNumber || null,
    status: regStatus, paymentStatus: "unpaid",
    amaNumber: amaNumber || null,
    clubIdNumber: clubIdNumber || null,
    bikeBrand: req.body.bikeBrand || null,
    bikeModel: req.body.bikeModel || null,
    bikeYear: req.body.bikeYear || null,
    sponsors: sponsors || null,
    statsEmailOptIn: !!statsEmailOptIn,
    transponderRental: wantsRental,
    rfidStickerPurchased: wantsRfidSticker,
    rmTrackrPurchased: includesRmTrackr(purchaseOptsList) || trackrQty > 0,
    myLapsTransponderNumber: team ? null : normalizedTransponderNumber,
    compCode: validatedCompCode,
    waiverAcknowledgedAt: waiverAcknowledgedAt ? new Date() : null,
    waiverSnapshot: serverWaiverSnapshot,
    teamName: team ? team.teamName : null,
  };
  const insertedRegs = await db.insert(registrationsTable).values(
    raceClassList.map((cls, idx) => ({
      ...sharedRegFields,
      raceClass: cls,
      // This entry's share of the code's discount (not the whole discount).
      compDiscount: discountShareCents[idx] > 0 ? (discountShareCents[idx] / 100).toFixed(2) : null,
      // Purchase options and transponder rental attach to the first reg only
      selectedPurchaseOptions: idx === 0 ? purchaseOptsList : [],
    }))
  ).returning();

  // Two submissions at once (a double tap, two tabs, two riders after the last
  // spot): both pass the checks above. After saving, the earlier entry wins.
  const lostRace: string[] = [];
  for (const reg of insertedRegs) {
    const [{ earlierDuplicate, aheadInClass }] = await db.select({
      earlierDuplicate: sql<number>`count(*) filter (where ${registrationsTable.riderId} = ${reg.riderId} and ${registrationsTable.id} < ${reg.id})::int`,
      aheadInClass: sql<number>`count(*) filter (where ${registrationsTable.id} < ${reg.id})::int`,
    }).from(registrationsTable).where(and(
      eq(registrationsTable.eventId, eventId),
      eq(registrationsTable.raceClass, reg.raceClass),
      ne(registrationsTable.status, "void"),
    ));
    const classLimit = limits[reg.raceClass];
    if (earlierDuplicate > 0) lostRace.push(`Already registered for ${reg.raceClass} at this event.`);
    else if (classLimit != null && classLimit > 0 && aheadInClass >= classLimit) lostRace.push(`${reg.raceClass} is full (${classLimit} rider limit reached)`);
  }
  if (lostRace.length) {
    await db.delete(registrationsTable).where(inArray(registrationsTable.id, insertedRegs.map(r => r.id)));
    await releaseCompCodeUse();
    return res.status(409).json({ error: lostRace[0] });
  }

  if (team && insertedRegs[0]) {
    await saveTeamRoster(eventId, insertedRegs[0].id, { riderId: rider.id, firstName: String(firstName).trim(), lastName: String(lastName).trim(), email: String(email).trim().toLowerCase() }, team.members, teamGear && !("error" in teamGear) ? teamGear : []);
  }

  // Link liability waiver signature to the registration
  if (events[0].requireLiabilityWaiver && liabilityWaiverSignatureId && insertedRegs[0]?.id) {
    await db.update(liabilityWaiverSignaturesTable)
      .set({ registrationId: insertedRegs[0].id })
      .where(and(
        eq(liabilityWaiverSignaturesTable.id, liabilityWaiverSignatureId),
        isNull(liabilityWaiverSignaturesTable.registrationId),
      ));
  }

  // Only create the check-in record now if no payment is required.
  // For payment-required registrations, the checkin is created after payment is confirmed.
  // One checkin per rider per event — skip if one already exists (multi-class riders).
  if (!needsPayment) {
    const [existingCheckin] = await db.select({ id: checkinsTable.id })
      .from(checkinsTable)
      .where(and(eq(checkinsTable.eventId, eventId), eq(checkinsTable.riderId, rider.id)))
      .limit(1);
    if (!existingCheckin) {
      await db.insert(checkinsTable).values({
        eventId, riderId: rider.id, raceClass: raceClassList[0],
        bibNumber: bibNumber || rider.bibNumber || null,
        checkedIn: false, rfidLinked: false,
      }).onConflictDoNothing();
    }
    // Auto-link transponder if the rider entered their own (not a rental)
    if (!team && !wantsRental && normalizedTransponderNumber) {
      await autoLinkTransponder(rider.id, eventId, normalizedTransponderNumber);
    }
  }

  // Tell a signed-in rider account which of its profiles this entry is on (a brand
  // new one included), so the app's next attempt names that profile instead of
  // making another. Nobody else is told the profile's id.
  const replyAccount = await requestRiderAccount(req);
  const replyRiderId = replyAccount && (await canManageRider(replyAccount, rider)) ? rider.id : undefined;

  // If payment required, create a single Stripe Checkout session covering all classes
  if (needsPayment) {
    try {
      const [club] = await db.select().from(clubsTable).where(eq(clubsTable.id, events[0].clubId));
      if (club?.stripeAccountId) {
        const stripe = await getUncachableStripeClient();
        const appUrl = getAppUrl();

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const lineItems: any[] = [];

        // One line item per selected class, each at its entry fee minus its share
        // of the discount (the same cents stored on the entry).
        for (const [idx, cls] of raceClassList.entries()) {
          if (classChargeCents[idx] > 0) {
            lineItems.push({
              price_data: {
                currency: "usd",
                product_data: {
                  name: validatedCompCode
                    ? `${events[0].name} — ${cls} Entry (Comp ${validatedCompCode})`
                    : `${events[0].name} — ${cls} Entry`,
                },
                unit_amount: classChargeCents[idx],
              },
              quantity: 1,
            });
          }
        }

        if (rentalUnit > 0 && rentalQty > 0) {
          lineItems.push({
            price_data: {
              currency: "usd",
              product_data: { name: "Active Transponder Rental" },
              unit_amount: Math.round(rentalUnit * 100),
            },
            quantity: rentalQty,
          });
        }
        if (rfidStickerUnit > 0 && rfidQty > 0) {
          lineItems.push({
            price_data: {
              currency: "usd",
              product_data: { name: "RFID Sticker" },
              unit_amount: Math.round(rfidStickerUnit * 100),
            },
            quantity: rfidQty,
          });
        }
        if (trackrUnitCents > 0 && trackrQty > 0) {
          lineItems.push({
            price_data: {
              currency: "usd",
              product_data: { name: RM_TRACKR_NAME },
              unit_amount: trackrUnitCents,
            },
            quantity: trackrQty,
          });
        }

        for (const opt of purchaseOptsList) {
          if (Number(opt.amount) > 0) {
            lineItems.push({
              price_data: {
                currency: "usd",
                product_data: { name: opt.name },
                unit_amount: Math.round(Number(opt.amount) * 100),
              },
              quantity: 1,
            });
          }
        }

        // netCents > 0 is the sum of these line items, so there is always at least
        // one. Never invent a charge the entries don't record.
        const lineItemCents = lineItems.reduce((sum, li) => sum + li.price_data.unit_amount * li.quantity, 0);
        if (lineItems.length === 0 || lineItemCents !== netCents) {
          throw new Error(`Checkout total mismatch (${lineItemCents} vs ${netCents} cents)`);
        }

        const primaryRegId = insertedRegs[0].id;
        const allRegIds = insertedRegs.map(r => r.id).join(",");
        // RM Roost's service fee: one per entry with a paid class fee, added on top of the entries
        // (after the check above, which compares only what the entries record).
        const fee = await serviceFeeForCharge(events[0].clubId, classChargeCents.filter(c => c > 0).length);
        const feeCents = fee.totalCents;
        if (feeCents > 0) lineItems.push(serviceFeeLineItem(fee.perEntryCents, fee.entries));
        const serviceFee = feeCents / 100;
        // Each entry's own charge: its class fee; add-ons ride on the first entry.
        const recordCharge = async (paymentId: string) => {
          for (const [idx, reg] of insertedRegs.entries()) {
            const cents = (classChargeCents[idx] ?? 0) + (idx === 0 ? addOnCents : 0);
            await db.update(registrationsTable)
              .set({ stripeSessionId: paymentId, amountDue: (cents / 100).toFixed(2) })
              .where(eq(registrationsTable.id, reg.id));
          }
        };

        // The rider app takes the card in its own Stripe payment sheet: a
        // PaymentIntent instead of a Checkout page, on the same account and
        // confirmed by the same code (verify-payment, webhooks, sweeper).
        const sheetKey = req.body?.paymentSheet === true
          ? await (await import("../stripeClient")).getStripePublishableKey().catch(() => "")
          : "";
        // The app never sends riders to a web page to pay: without the key, undo and say so.
        if (req.body?.paymentSheet === true && !sheetKey) {
          throw Object.assign(new Error("No publishable key for the payment sheet"), { code: "NO_CHECKOUT" });
        }
        if (sheetKey) {
          const c = clubStripeOf(club)!;
          const pi = await stripe.paymentIntents.create({
            amount: netCents + feeCents,
            currency: "usd",
            // Cards, Apple Pay and Google Pay: settled at once, nothing leaves the app.
            // (Bank debits take days, so the entry would sit unconfirmed; and "link"
            // fails on club accounts that haven't turned Link on.)
            payment_method_types: ["card"],
            description: `${events[0].name}: ${raceClassList.join(", ")}`.slice(0, 200),
            receipt_email: email,
            ...transferTo(c),
            ...applicationFee(feeCents),
            metadata: {
              registrationId: String(primaryRegId),
              registrationIds: allRegIds,
              eventId: String(eventId),
              type: "registration",
              source: RIDER_APP_PAYMENT,
              serviceFeeCents: String(feeCents),
            },
          }, onClub(c));
          await recordCharge(pi.id);
          return res.status(201).json({
            requiresPayment: true,
            checkoutUrl: null,
            clientSecret: null,
            paymentSheet: { clientSecret: pi.client_secret, publishableKey: sheetKey, stripeAccount: browserAccount(c) },
            sessionId: pi.id,
            registrationId: primaryRegId,
            riderName: `${rider.firstName} ${rider.lastName}`,
            riderId: replyRiderId,
            raceClasses: raceClassList,
            eventName: events[0].name,
            entryFee: netFee,
            rentalFee: rentalFeeNum,
            purchaseOptionsTotal,
            serviceFee,
            totalCharged: (netCents + feeCents) / 100,
          });
        }

        const session = await stripe.checkout.sessions.create({
          mode: "payment",
          line_items: lineItems,
          payment_intent_data: {
            ...transferTo(clubStripeOf(club)!),
            ...applicationFee(feeCents),
          },
          // The website shows the form in its own page; other callers (the rider app) get Stripe's page.
          ...checkoutUiParams(await embeddedAllowed(req.body?.embeddedCheckout === true), {
            success_url: `${appUrl}/register/${eventId}?reg_id=${primaryRegId}&session_id={CHECKOUT_SESSION_ID}&payment_success=1`,
            cancel_url: `${appUrl}/register/${eventId}?payment_cancelled=1`,
          }),
          metadata: {
            registrationId: String(primaryRegId),   // backward compat
            registrationIds: allRegIds,              // multi-class: comma-sep
            eventId: String(eventId),
            serviceFeeCents: String(feeCents),
          },
          customer_email: email,
        }, onClub(clubStripeOf(club)!));

        await recordCharge(session.id);

        if (session.url || session.client_secret) {
          return res.status(201).json({
            requiresPayment: true,
            checkoutUrl: session.url ?? null,
            clientSecret: session.client_secret ?? null, stripeAccount: browserAccount(clubStripeOf(club)!),
            sessionId: session.id,
            registrationId: primaryRegId,
            riderName: `${rider.firstName} ${rider.lastName}`,
            riderId: replyRiderId,
            raceClasses: raceClassList,
            eventName: events[0].name,
            entryFee: netFee,
            rentalFee: rentalFeeNum,
            purchaseOptionsTotal,
            serviceFee,
            totalCharged: (netCents + feeCents) / 100,
          });
        }
      }
      // Payment is due but no Stripe Checkout page was created (club has no
      // connected Stripe account, or Stripe returned no URL). Never fall
      // through to a "registered" response: undo it like any payment failure.
      throw Object.assign(new Error("No checkout session"), { code: "NO_CHECKOUT" });
    } catch (err: any) {
      req.log?.error({ err: err?.message }, "[checkout] Failed to create Stripe Checkout session");
      // Roll back ALL pending registrations so the rider can try again cleanly: free the
      // waiver signature for reuse and give back the discount-code use.
      const rolledBackIds = insertedRegs.map(r => r.id);
      await db.update(liabilityWaiverSignaturesTable)
        .set({ registrationId: null })
        .where(inArray(liabilityWaiverSignaturesTable.registrationId, rolledBackIds));
      await db.delete(registrationsTable).where(inArray(registrationsTable.id, rolledBackIds));
      await releaseCompCodeUse();
      if (err?.code === "NO_CHECKOUT") {
        return res.status(503).json({ error: "This event can't take online payments right now, so registration couldn't be completed. Please contact the event organizer." });
      }
      return res.status(500).json({
        error: riderCardError(err, "Card payments aren't working right now. Please try again in a few minutes, or contact the event organizer."),
      });
    }
  }

  return res.status(201).json({
    registrationId: insertedRegs[0].id,
    riderName: `${rider.firstName} ${rider.lastName}`,
    riderId: replyRiderId,
    raceClasses: raceClassList,
    eventName: events[0].name,
    eventDate: events[0].date,
  });
});

// ── Transponder rentals for an event (Transponder Rentals page) ────────────────
// One row per rental: renter contact info for calling or texting, whether they
// can get a push reminder now, and the last reminder's outcome.
async function rentalRows(eventId: number, registrationId?: number) {
  const rows = await db.select({
    registrationId: registrationsTable.id,
    riderId: registrationsTable.riderId,
    firstName: ridersTable.firstName,
    lastName: ridersTable.lastName,
    email: ridersTable.email,
    phone: ridersTable.phone,
    emergencyContact: ridersTable.emergencyContact,
    emergencyPhone: ridersTable.emergencyPhone,
    bibNumber: registrationsTable.bibNumber,
    transponderNumber: registrationsTable.myLapsTransponderNumber,
    transponderReturned: registrationsTable.transponderReturned,
    raceClass: registrationsTable.raceClass,
    reminderStatus: registrationsTable.rentalReminderStatus,
    reminderAt: registrationsTable.rentalReminderAt,
    eventName: eventsTable.name,
    eventDate: eventsTable.date,
  })
    .from(registrationsTable)
    .innerJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
    .innerJoin(eventsTable, eq(registrationsTable.eventId, eventsTable.id))
    .where(and(
      eq(registrationsTable.eventId, eventId),
      eq(registrationsTable.transponderRental, true),
      ne(registrationsTable.status, "void"),
      ...(registrationId != null ? [eq(registrationsTable.id, registrationId)] : []),
    ))
    .orderBy(ridersTable.lastName, ridersTable.firstName, registrationsTable.id);
  const [availability, charge] = await Promise.all([
    reminderAvailability(rows.map(r => r.riderId)),
    rentalReplacementCharge(eventId),
  ]);
  return rows.map(r => {
    const reach = availability.get(r.riderId) ?? "no_app";
    return {
      registrationId: r.registrationId,
      riderId: r.riderId,
      eventId,
      eventName: r.eventName,
      eventDate: String(r.eventDate).slice(0, 10),
      riderName: `${r.firstName ?? ""} ${r.lastName ?? ""}`.trim() || "Rider",
      email: r.email ?? null,
      phone: r.phone ?? null,
      emergencyContact: r.emergencyContact ?? null,
      emergencyPhone: r.emergencyPhone ?? null,
      bibNumber: r.bibNumber ?? null,
      transponderNumber: r.transponderNumber ?? null,
      transponderReturned: r.transponderReturned,
      raceClass: r.raceClass,
      // Can a push reminder reach them now? If not, why (shown on the greyed-out button).
      hasPushToken: reach === "sent",
      notifyBlockedReason: reach === "sent" ? null : reminderStatusText(reach),
      reminderStatus: (r.reminderStatus as ReminderStatus | null) ?? null,
      reminderMessage: reminderStatusText((r.reminderStatus as ReminderStatus | null) ?? null),
      reminderAt: r.reminderAt ? r.reminderAt.toISOString() : null,
      replacementCharge: charge,
    };
  });
}

router.get("/events/:eventId/transponder-rentals", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!eventId) return res.status(400).json({ error: "Choose an event first." });
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  return res.json(await rentalRows(eventId));
});

// One rental, for the renter panel (also opened from Admin → Rentals).
router.get("/events/:eventId/transponder-rentals/registrations/:registrationId", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const [row] = await rentalRows(eventId, Number(req.params.registrationId));
  if (!row) return res.status(404).json({ error: "That rental wasn't found. It may have been cancelled. Refresh the page and try again." });
  return res.json(row);
});

// ── Return reminder to one rental's rider ──────────────────────────────────────
router.post("/events/:eventId/transponder-rentals/registrations/:registrationId/remind", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const rentals = (await unreturnedRentals({ eventId })).filter(r => r.registrationId === Number(req.params.registrationId));
  if (rentals.length === 0) return res.status(404).json({ error: "This transponder is already marked returned, or the rental was cancelled." });
  const [result] = await sendRentalReminders(rentals);
  if (result.status !== "sent") return res.status(409).json({ error: result.message, result });
  return res.json({ result });
});

// Older clients address the reminder by rider.
router.post("/events/:eventId/transponder-rentals/:riderId/remind", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const rentals = (await unreturnedRentals({ eventId })).filter(r => r.riderId === Number(req.params.riderId));
  if (rentals.length === 0) return res.status(404).json({ error: "This rider has no transponder still out at this event." });
  const results = await sendRentalReminders(rentals);
  const sent = results.filter(r => r.status === "sent").length;
  if (sent === 0) return res.status(409).json({ error: results[0].message, results });
  return res.json({ sent, results });
});

// ── Return reminder to everyone at the event with a transponder still out ──────
router.post("/events/:eventId/transponder-rentals/remind-all", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const results = await sendRentalReminders(await unreturnedRentals({ eventId }));
  return res.json({ sent: results.filter(r => r.status === "sent").length, results });
});

// ── Assign transponder number to a rental registration (event-scoped, auto-expires 24h after event) ─
router.post("/events/:eventId/registrations/:regId/assign-rental-transponder", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const regId = Number(req.params.regId);
  if (!eventId || !regId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  const staffCId = getStaffClubId(res);
  if (!await checkEventOwnership(eventId, staffCId, res)) return;

  const { transponderNumber } = req.body;
  const tag = normalizeActiveTransponderIdentifier(transponderNumber);
  if (!tag) {
    return res.status(400).json({
      error: "Enter the ID printed on the transponder (up to 9 numbers or letters A–F).",
    });
  }
  { const registryProblem = await trackrFieldProblem(tag); if (registryProblem) return res.status(422).json({ error: registryProblem }); }

  const [reg] = await db.select({
    id: registrationsTable.id,
    riderId: registrationsTable.riderId,
    transponderRental: registrationsTable.transponderRental,
  }).from(registrationsTable)
    .where(and(eq(registrationsTable.id, regId), eq(registrationsTable.eventId, eventId)));
  if (!reg) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });
  if (!reg.transponderRental) return res.status(400).json({ error: "This registration doesn't have a rental transponder." });

  const [event] = await db.select({ date: eventsTable.date, endDate: eventsTable.endDate, clubId: eventsTable.clubId })
    .from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });

  // The unit is the rider's only for this event: the link expires the morning
  // after the last race day and is then removed automatically (lib/rentalTransponders.ts).
  const expiresAt = rentalExpiry(event);

  // Guard: transponder must not be assigned to a different rider in this event
  const conflict = await db.select({ riderId: rfidAssignmentsTable.riderId })
    .from(rfidAssignmentsTable)
    .where(and(
      sql`lower(trim(${rfidAssignmentsTable.rfidNumber})) = ${tag}`,
      eq(rfidAssignmentsTable.eventId, eventId),
    ));
  if (conflict.length > 0 && conflict[0].riderId !== reg.riderId) {
    return res.status(409).json({ error: `Transponder ${tag} is already assigned to another rider for this event` });
  }

  // A unit still out from an earlier event (not marked returned) can't go to a new rider.
  const stillOut = (await rentalsOut(event.clubId)).get(tag);
  if (stillOut && stillOut.eventId !== eventId) {
    return res.status(409).json({
      error: `Rental ${tag} is still out from ${stillOut.eventName} (${stillOut.eventDate}). Mark it returned on that event's Transponder Rentals tab first.`,
    });
  }
  // Only units RM put in this club's rental pool can be rented out (RM TrackR
  // registry, owner 2026-11-30). A unit handed out isn't missing any more.
  const [poolUnit] = await db.select({ id: rentalTranspondersTable.id, retired: rentalTranspondersTable.retired }).from(rentalTranspondersTable)
    .where(and(eq(rentalTranspondersTable.clubId, event.clubId), eq(rentalTranspondersTable.transponderNumber, tag)));
  if (!poolUnit) return res.status(422).json({ error: `${tag} isn't in your club's rental pool. Rocky Mountain ATV/MC adds rental RM TrackRs to your pool; contact RM to add more.` });
  if (poolUnit.retired) return res.status(422).json({ error: `Rental ${tag} is retired. Choose another unit.` });
  await db.update(rentalTranspondersTable).set({ missing: false }).where(eq(rentalTranspondersTable.id, poolUnit.id));

  // Upsert the rental link: the rider's assignment row with an expiry (rental =
  // temporary, does NOT update riders.rfidNumber). It's kept apart from an RFID
  // sticker row (no expiry), since one event can use both kinds of reader.
  const existing = await db.select({ id: rfidAssignmentsTable.id })
    .from(rfidAssignmentsTable)
    .where(and(eq(rfidAssignmentsTable.riderId, reg.riderId), eq(rfidAssignmentsTable.eventId, eventId), isNotNull(rfidAssignmentsTable.expiresAt)))
    .limit(1);
  if (existing.length > 0) {
    await db.update(rfidAssignmentsTable)
      .set({ rfidNumber: tag, expiresAt })
      .where(eq(rfidAssignmentsTable.id, existing[0].id));
  } else {
    await db.insert(rfidAssignmentsTable).values({ riderId: reg.riderId, rfidNumber: tag, eventId, expiresAt });
  }

  // Update checkin row so the check-in page reflects the number immediately
  await db.update(checkinsTable)
    .set({ rfidNumber: tag, rfidLinked: true })
    .where(and(eq(checkinsTable.eventId, eventId), eq(checkinsTable.riderId, reg.riderId)));

  // Store on all of this rider's rental registrations for this event
  // (multi-class riders have one row per class — update them all).
  await db.update(registrationsTable)
    .set({ myLapsTransponderNumber: tag })
    .where(and(
      eq(registrationsTable.eventId, eventId),
      eq(registrationsTable.riderId, reg.riderId),
      eq(registrationsTable.transponderRental, true),
    ));

  // A rental is not the rider's purchase: never mark a bought RM TrackR fulfilled with it.

  return res.json({ success: true, transponderNumber: tag, expiresAt: expiresAt.toISOString() });
});

// ── Mark transponder returned ───────────────────────────────────────────────────
router.patch("/events/:eventId/registrations/:regId/transponder-returned", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const regId = Number(req.params.regId);
  if (!eventId || !regId) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  const staffCId = getStaffClubId(res);
  if (!await checkEventOwnership(eventId, staffCId, res)) return;

  const { returned } = req.body; // boolean
  if (typeof returned !== "boolean") return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });

  const [reg] = await db.update(registrationsTable)
    .set({ transponderReturned: returned })
    .where(and(eq(registrationsTable.id, regId), eq(registrationsTable.eventId, eventId)))
    .returning({ id: registrationsTable.id, transponderReturned: registrationsTable.transponderReturned, riderId: registrationsTable.riderId });

  if (!reg) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });
  // Returned: the unit is no longer this rider's, so its timing link goes now.
  if (returned && reg.riderId != null) await releaseRentalLink(eventId, reg.riderId);
  return res.json({ registrationId: reg.id, transponderReturned: reg.transponderReturned });
});

// ── Organizer: list rider-initiated cancellations for an event ────────────────
router.get("/events/:eventId/cancellations", async (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const staffCId = getStaffClubId(res);
  const eventId = Number(req.params.eventId);
  if (!eventId || !(await checkEventOwnership(eventId, staffCId, res))) return;

  const rows = await db
    .select({
      id: registrationsTable.id,
      eventId: registrationsTable.eventId,
      riderId: registrationsTable.riderId,
      raceClass: registrationsTable.raceClass,
      bibNumber: registrationsTable.bibNumber,
      amountPaid: registrationsTable.amountPaid,
      paymentMethod: registrationsTable.paymentMethod,
      paymentStatus: registrationsTable.paymentStatus,
      cancelledAt: registrationsTable.cancelledAt,
      refundVerifiedAt: registrationsTable.refundVerifiedAt,
      riderFirstName: ridersTable.firstName,
      riderLastName: ridersTable.lastName,
    })
    .from(registrationsTable)
    .leftJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
    .where(and(
      eq(registrationsTable.eventId, eventId),
      eq(registrationsTable.cancellationSource, "rider"),
    ))
    .orderBy(desc(registrationsTable.cancelledAt));

  const cancellations = rows.map(r => ({
    id: r.id,
    eventId: r.eventId,
    riderId: r.riderId,
    riderName: `${r.riderFirstName ?? ""} ${r.riderLastName ?? ""}`.trim(),
    raceClass: r.raceClass,
    bibNumber: r.bibNumber ?? null,
    amountPaid: r.amountPaid != null ? Number(r.amountPaid) : null,
    paymentMethod: r.paymentMethod ?? null,
    paymentStatus: r.paymentStatus ?? null,
    cancelledAt: r.cancelledAt?.toISOString() ?? "",
    refundVerifiedAt: r.refundVerifiedAt?.toISOString() ?? null,
  }));

  const unverifiedCount = cancellations.filter(c => c.refundVerifiedAt == null).length;

  return res.json({ cancellations, unverifiedCount });
});

// ── Organizer: mark refund as verified ────────────────────────────────────────
router.patch("/events/:eventId/cancellations/:registrationId/verify", async (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const staffCId = getStaffClubId(res);
  const eventId = Number(req.params.eventId);
  const registrationId = Number(req.params.registrationId);
  if (!eventId || !(await checkEventOwnership(eventId, staffCId, res))) return;

  const [reg] = await db
    .select({ id: registrationsTable.id, cancellationSource: registrationsTable.cancellationSource })
    .from(registrationsTable)
    .where(and(
      eq(registrationsTable.id, registrationId),
      eq(registrationsTable.eventId, eventId),
    ));

  if (!reg) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });
  if (reg.cancellationSource !== "rider") return res.status(400).json({ error: "Only cancellations a rider started can be refunded here. Refund it from the registration instead." });

  const now = new Date();
  const [updated] = await db
    .update(registrationsTable)
    .set({ refundVerifiedAt: now })
    .where(eq(registrationsTable.id, registrationId))
    .returning();

  const [rider] = await db
    .select({ firstName: ridersTable.firstName, lastName: ridersTable.lastName })
    .from(ridersTable)
    .where(eq(ridersTable.id, updated.riderId));

  return res.json({
    id: updated.id,
    eventId: updated.eventId,
    riderId: updated.riderId,
    riderName: `${rider?.firstName ?? ""} ${rider?.lastName ?? ""}`.trim(),
    raceClass: updated.raceClass,
    bibNumber: updated.bibNumber ?? null,
    amountPaid: updated.amountPaid != null ? Number(updated.amountPaid) : null,
    paymentMethod: updated.paymentMethod ?? null,
    paymentStatus: updated.paymentStatus ?? null,
    cancelledAt: updated.cancelledAt?.toISOString() ?? "",
    refundVerifiedAt: updated.refundVerifiedAt?.toISOString() ?? null,
  });
});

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

router.post("/public/registrations/:id/verify-payment", async (req, res) => {
  const id = Number(req.params.id);
  const { sessionId } = req.body;
  if (!sessionId) return res.status(400).json({ error: "This payment link is incomplete. Start the payment again." });

  try {
    const stripe = await getUncachableStripeClient();
    const session = await retrievePayment(stripe, sessionId, await registrationClubStripe(id));

    // Support both multi-class (registrationIds comma-sep) and single-class (registrationId)
    const regIdsStr = session.metadata?.registrationIds || session.metadata?.registrationId;
    if (!regIdsStr) {
      return res.status(403).json({ error: "This payment link doesn't match this registration. Start the payment again from the registration." });
    }
    // Add-on sessions (transponder_rental, rfid_sticker, ...) also carry a registrationId;
    // they must never confirm the registration itself.
    const sessionType = session.metadata?.type;
    if (sessionType && sessionType !== "registration") {
      return res.status(403).json({ error: "This payment link doesn't match this registration. Start the payment again from the registration." });
    }
    const regIds = regIdsStr.split(",").map(Number).filter(Boolean);
    if (!regIds.includes(id)) {
      return res.status(403).json({ error: "This payment link doesn't match this registration. Start the payment again from the registration." });
    }

    if (session.payment_status !== "paid") {
      return res.status(402).json({ error: "The payment hasn't finished yet. Finish paying in the Stripe window, then try again.", paymentStatus: session.payment_status });
    }

    const amountPaidTotal = session.amount_total != null ? session.amount_total / 100 : null;
    const updatedRegs = await confirmRegistrationSession(session);
    if (!updatedRegs.length) {
      return res.status(409).json({ error: "This registration was cancelled or no longer exists. Contact the event organizer about your payment." });
    }
    const primaryReg = updatedRegs.find(r => r.id === id) ?? updatedRegs[0];

    const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, primaryReg.riderId));
    const [event] = await db.select().from(eventsTable).where(eq(eventsTable.id, primaryReg.eventId));

    return res.json({
      registrationId: primaryReg.id,
      riderName: rider ? `${rider.firstName} ${rider.lastName}` : "",
      raceClasses: updatedRegs.map(r => r.raceClass),
      eventName: event?.name ?? "",
      eventDate: event?.date ?? "",
      amountPaid: amountPaidTotal,
    });
  } catch (err: any) {
    req.log?.error({ err: err?.message }, "[verify-payment] Error");
    return sendPaymentCheckError(res, err);
  }
});

export default router;
