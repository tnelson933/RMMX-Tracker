// POST /public/events/:eventId/register, in stages. Split from the route handler in
// routes/registrations.ts (Phase F); each stage's code is the handler's, unchanged,
// except that a refusal throws RegistrationRefused (the route answers with it) and the
// checkout stage returns its reply instead of sending it.
import type { Request } from "express";
import { eventToday } from "@workspace/api-zod";
import { trackrFieldProblem } from "../../lib/trackrRegistry";
import { registrationOpenNow } from "../../lib/eventStatus";
import { db } from "@workspace/db";
import { registrationsTable, ridersTable, checkinsTable, eventsTable, clubsTable, compCodesTable, liabilityWaiverSignaturesTable } from "@workspace/db";
import { eq, and, sql, ne, isNull, inArray, lt } from "drizzle-orm";
import { getUncachableStripeClient } from "../../lib/payments/stripeClient";
import { normalizeActiveTransponderIdentifier } from "../../lib/riderTimingIdentity";
import { isRegistrationTransponderRequirementSatisfied, requiresTransponderAtRegistration } from "../../lib/registrationTransponderRequirement";
import { resolvePurchaseOptions } from "../../lib/purchaseOptions";
import { includesRmTrackr } from "../../lib/rmTrackr";
import { riderCardError } from "../../lib/stripeErrors";
import { RM_TRACKR_NAME, RM_TRACKR_OPTION_ID } from "@workspace/db";
import { canManageRider } from "../../lib/riderAccess";
import { parseTeamInput, parseTeamGear, saveTeamRoster, teamTagConflict, teamGearCounts } from "../../lib/teams";
import { eventTrackrPrice } from "../../lib/sellItems";
import { browserAccount, embeddedAllowed, checkoutUiParams, clubStripeOf, onClub, onClubOrPlatform, registrationClubStripe, transferTo, RIDER_APP_PAYMENT, paymentIntentAsPaid, applicationFee, serviceFeeForCharge, serviceFeeLineItem } from "../../lib/stripePayments";
import { acknowledgementSnapshot, clubWaiverSettings } from "../../lib/waiverSettings";
import { riderIdForTransponder, TRANSPONDER_TAKEN_FOR_RIDER } from "../../lib/riderTransponders";
import { quoteRegistration, toCents } from "@workspace/pricing/quote";
import { getAppUrl } from "../../lib/appUrl";
import { confirmRegistrationSession } from "./payments";
import { type RiderRow, type RiderResolution, resolveRegistrationRider, submittedRiderProfile, requestRiderAccount, fillOnlyEmptyProfileFields, keepSavedTimingNumbers } from "./riders";
import { autoLinkTransponder, releaseCompCodeIfCheckoutInactive } from "./entries";

/** A refusal: the route answers with this status and body, exactly as before the split. */
export class RegistrationRefused extends Error {
  constructor(readonly status: number, readonly body: { error: string }) { super(body.error); }
}
function refuse(status: number, body: { error: string }): never {
  throw new RegistrationRefused(status, body);
}
export type RegisterReply = { status: number; body: unknown };
function reply(status: number, body: unknown): RegisterReply {
  return { status, body };
}
export type PublicRegistration = Awaited<ReturnType<typeof validatePublicRegistration>>;
export type DiscountClaim = Awaited<ReturnType<typeof claimDiscountCode>>;
export type RegistrationPrice = ReturnType<typeof priceRegistration>;

/** The checks before anything is saved: the request, the event, its requirements, the waiver, the registration window, the classes and (group races) the team. */
export async function validatePublicRegistration(req: Request) {
  const eventId = Number(req.params.eventId);
  const { firstName, lastName, email, raceClass, bibNumber, amaNumber, clubIdNumber, statsEmailOptIn, sponsors, rentTransponder, myLapsTransponderNumber, selectedPurchaseOptions, compCode, waiverAcknowledgedAt, purchaseRfidSticker, riderId: hintedRiderId } = req.body;

  // Accept raceClasses[] (new multi-class) or raceClass string (backward compat)
  const rawClasses = Array.isArray(req.body.raceClasses) ? (req.body.raceClasses as string[]) : null;
  const raceClassList: string[] = rawClasses ?? (raceClass ? [raceClass] : []);

  if (!firstName || !lastName || !email || raceClassList.length === 0) {
    return refuse(400, { error: "Enter the rider's first name, last name and email, and choose at least one class." });
  }
  if (raceClassList.length !== new Set(raceClassList).size) {
    return refuse(400, { error: "The same class is picked twice. Remove the duplicate and try again." });
  }

  // Confirm event exists and is open for registration
  const [event] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event) return refuse(404, { error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  const normalizedTransponderNumber =
    normalizeActiveTransponderIdentifier(myLapsTransponderNumber);
  const hasNonblankTransponder =
    myLapsTransponderNumber != null &&
    (typeof myLapsTransponderNumber !== "string" || myLapsTransponderNumber.trim() !== "");
  if (hasNonblankTransponder && !normalizedTransponderNumber) {
    return refuse(400, {
      error: "Enter the ID printed on the transponder (up to 9 numbers or letters A–F).",
    });
  }
  { const registryProblem = await trackrFieldProblem(normalizedTransponderNumber); if (registryProblem) return refuse(422, { error: registryProblem }); }
  if (!event.groupRace && !isRegistrationTransponderRequirementSatisfied(
    event,
    {
      transponderNumber: normalizedTransponderNumber,
      rentTransponder,
      buyTransponder: includesRmTrackr(resolvePurchaseOptions(selectedPurchaseOptions, event.purchaseOptions)),
    },
  )) {
    return refuse(400, {
      error: "Enter your transponder number, or choose to rent or buy one.",
    });
  }
  if (event.requireAma && !amaNumber) {
    return refuse(400, { error: "AMA # is required for this event" });
  }
  if (event.requireClubId && !clubIdNumber) {
    return refuse(400, { error: "Club ID # is required for this event" });
  }
  if (event.requireWaiver && !waiverAcknowledgedAt) {
    return refuse(400, { error: "You must accept the club waiver to complete registration" });
  }

  const liabilityWaiverSignatureId = req.body.liabilityWaiverSignatureId ? Number(req.body.liabilityWaiverSignatureId) : null;
  if (event.requireLiabilityWaiver) {
    if (!liabilityWaiverSignatureId) {
      return refuse(400, { error: "You must sign the liability waiver to complete registration" });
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
      return refuse(400, { error: "The waiver signature couldn't be confirmed. Sign the waiver again." });
    }
    // A signature belongs to one registration and to the person registering: it must be
    // unused and signed with the registration email (or the signed-in rider account's email).
    if (sig.registrationId != null) {
      return refuse(400, { error: "This liability waiver signature was already used for another registration. Please sign the waiver again." });
    }
    const signer = sig.signerEmail.trim().toLowerCase();
    const riderAccountForWaiver = await requestRiderAccount(req);
    const allowedSignerEmails = [String(email).trim().toLowerCase(), riderAccountForWaiver?.email.trim().toLowerCase()].filter(Boolean);
    if (!allowedSignerEmails.includes(signer)) {
      return refuse(400, { error: "The liability waiver was signed with a different email address. Please sign it with the email you are registering with." });
    }
  }

  // Fetch waiver text server-side so the snapshot can't be spoofed by the client
  let serverWaiverSnapshot: string | null = null;
  if (event.requireWaiver && waiverAcknowledgedAt) {
    serverWaiverSnapshot = acknowledgementSnapshot(await clubWaiverSettings(event.clubId));
    if (!serverWaiverSnapshot) {
      return refuse(400, { error: "This event's acknowledgement form isn't set up yet. Contact the organizer." });
    }
  }
  // Open through 11:59 PM on the event's last day at the track (race day included),
  // unless the organizer closes it earlier (lib/eventStatus.ts).
  const now = new Date();
  if (event.registrationOpen && now < new Date(event.registrationOpen)) {
    return refuse(409, { error: "Registration for this event hasn't opened yet. Check the event page for when it opens." });
  }
  if (event.registrationClose && now > new Date(event.registrationClose)) {
    return refuse(409, { error: "Registration for this event has closed. Contact the event organizer if you still want to race." });
  }
  if (!registrationOpenNow(event, now)) {
    return refuse(409, { error: "Registration for this event isn't open. Check the event page for registration dates." });
  }
  // Validate each selected class against the event's class list
  if (event.raceClasses) {
    for (const cls of raceClassList) {
      if (!event.raceClasses.includes(cls)) {
        return refuse(400, { error: `${cls} isn't a class at this event. Choose a class from the list.` });
      }
    }
  }

  // Group race: the registration is a team. The rider registering is the captain
  // (member 1); the form also gives the team name and every other member.
  const team = event.groupRace ? parseTeamInput(req.body ?? {}, event.ridersPerGroup) : null;
  if (team && "error" in team) return refuse(400, { error: team.error });
  // Each rider's own numbers, or a rental / RM TrackR / RFID tag for them.
  const teamTrackrPrice = eventTrackrPrice(event.purchaseOptions);
  const teamGear = team
    ? parseTeamGear(req.body?.teamGear, team.members.length + 1,
        [`${String(firstName).trim()} ${String(lastName).trim()}`, ...team.members.map(m => `${m.firstName} ${m.lastName}`)],
        { rental: !!event.transponderRentalEnabled, trackr: teamTrackrPrice != null, rfidTag: !!(event.rfidStickerFee && Number(event.rfidStickerFee) > 0) })
    : null;
  if (teamGear && "error" in teamGear) return refuse(400, { error: teamGear.error });
  if (teamGear) {
    for (const g of teamGear) {
      const registryProblem = await trackrFieldProblem(g.trackrNumber);
      if (registryProblem) return refuse(422, { error: registryProblem });
    }
  }
  if (teamGear && requiresTransponderAtRegistration(event) && teamGear.some(g => !g.trackrChoice)) {
    const missing = teamGear.findIndex(g => !g.trackrChoice);
    return refuse(400, { error: `Every rider needs a transponder for this event. Enter rider ${missing + 1}'s RM TrackR number, or choose to rent or buy one.` });
  }
  if (teamGear) {
    const tags = teamGear.flatMap(g => [g.rfidNumber, g.trackrNumber]).filter((t): t is string => !!t);
    const conflict = await teamTagConflict(eventId, null, null, tags);
    if (conflict) return refuse(409, { error: conflict });
  }
  const gearCounts = teamGear ? teamGearCounts(teamGear) : null;
  return { amaNumber, bibNumber, clubIdNumber, compCode, email, event, eventId, firstName, gearCounts, hintedRiderId, lastName, liabilityWaiverSignatureId, normalizedTransponderNumber, purchaseRfidSticker, raceClassList, rentTransponder, selectedPurchaseOptions, serverWaiverSnapshot, sponsors, statsEmailOptIn, team, teamGear, teamTrackrPrice, waiverAcknowledgedAt };
}

/** Who the entry is for, and clearing this rider's own unfinished checkouts for these classes (paid ones are recorded). */
export async function resolveRegisteringRider(r: PublicRegistration, req: Request) {
  const { email, eventId, firstName, hintedRiderId, lastName, normalizedTransponderNumber, raceClassList, rentTransponder, team } = r;
  // Resolve identity before duplicate-bib checks. A selected profile is authoritative
  // as long as its email matches; typed names are profile edits, not identity checks.
  // "Register a different rider on this email" (a family's second child) makes a
  // new profile, so the entry never lands on the profile already on that email.
  const riderResolution: RiderResolution = req.body.newRider === true && !hintedRiderId
    ? { rider: null }
    : await resolveRegistrationRider(String(email), hintedRiderId, await requestRiderAccount(req), { firstName, lastName }, r.event.clubId);
  if ("error" in riderResolution) {
    return refuse(riderResolution.status, { error: riderResolution.error });
  }
  const resolvedExistingRider = riderResolution.rider;

  // A transponder is assigned to one rider at a time: a rider registering with
  // their own number can't use one that's on someone else's profile.
  if (normalizedTransponderNumber && !rentTransponder) {
    const owner = await riderIdForTransponder(normalizedTransponderNumber);
    if (owner != null && owner !== resolvedExistingRider?.id) {
      return refuse(409, { error: TRANSPONDER_TAKEN_FOR_RIDER });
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
      return refuse(409, { error: `Already registered for ${[...new Set(settled.map(r => r.raceClass))].join(", ")} at this event.` });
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
        return refuse(409, { error: `${firstName} ${lastName} already registered ${which} at this event. Each team needs its own captain: have another team member register this team.` });
      }
    }
  }
  return resolvedExistingRider;
}

/** Class limits and bib uniqueness, before saving. */
export async function checkClassSpaceAndBib(r: PublicRegistration, resolvedExistingRider: RiderRow | null) {
  const { bibNumber, event, eventId, raceClassList } = r;
  // Enforce per-class rider limits for each selected class
  const limits = (event.raceClassLimits ?? {}) as Record<string, number | null>;
  for (const cls of raceClassList) {
    const classLimit = limits[cls];
    if (classLimit != null && classLimit > 0) {
      const classCount = await db.select({ count: sql<number>`count(*)::int` })
        .from(registrationsTable)
        .where(and(eq(registrationsTable.eventId, eventId), eq(registrationsTable.raceClass, cls), ne(registrationsTable.status, "void")));
      if ((classCount[0]?.count ?? 0) >= classLimit) {
        return refuse(409, { error: `${cls} is full (${classLimit} riders). Choose another class, or contact the event organizer.` });
      }
    }
  }

  // Enforce unique bib numbers if the event requires it
  // Exclude the registering rider — same rider registering for multiple classes can keep the same bib
  if (event.noDuplicateBibs && bibNumber) {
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
      return refuse(409, { error: `Bib #${bibNumber} is already taken for this event` });
    }
  }
  return limits;
}

/** Checks the discount code and claims one use of it atomically. */
export async function claimDiscountCode(r: PublicRegistration) {
  const { compCode, email, event, eventId, firstName, lastName } = r;
  // Validate discount code if provided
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
      const eventClubId = event?.clubId;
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
      return refuse(400, { error: "That discount code isn't valid or has already been used. Check the code and try again." });
    }
    if (codeRow.isActive === false) {
      return refuse(400, { error: "This discount code is no longer active" });
    }
    if (codeRow.expiresAt && new Date() > codeRow.expiresAt) {
      return refuse(400, { error: "This discount code has expired" });
    }
    if (codeRow.usesCount >= codeRow.maxUses) {
      return refuse(400, { error: "That discount code isn't valid or has already been used. Check the code and try again." });
    }
    // Category restriction: codes only discount entry fees, so a code limited to
    // categories applies only when this event's entry-fee category is one of them.
    // The category comes from the event, never from the request.
    const codeCatIds = ((codeRow.categoryIds as number[]) ?? []).map(Number);
    if (codeCatIds.length > 0) {
      const entryCat = event.entryFeeCategoryId;
      if (entryCat == null || !codeCatIds.includes(Number(entryCat))) {
        return refuse(400, { error: "This discount code is not valid for this event's entry fee" });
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
        return refuse(400, { error: "That comp code isn't valid. Check the spelling and try again." });
      }

      const normalize = (s: string) => s.trim().toLowerCase();
      const firstMatch = normalize(firstName) === normalize(assignedRider.firstName);
      const lastMatch = normalize(lastName) === normalize(assignedRider.lastName);
      const emailMatch = normalize(email) === normalize(assignedRider.email ?? "");

      if (!firstMatch || !lastMatch || !emailMatch) {
        return refuse(400, { error: "This discount code is reserved for a specific rider. Check that your name and email match the code's rider." });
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
      return refuse(400, { error: "That discount code isn't valid or has already been used. Check the code and try again." });
    }
  }
  const releaseCompCodeUse = async () => {
    if (validatedCompCodeId == null) return;
    await db.update(compCodesTable)
      .set({ usesCount: sql`GREATEST(${compCodesTable.usesCount} - 1, 0)` })
      .where(eq(compCodesTable.id, validatedCompCodeId));
  };
  return { validatedCompCode, compDiscountType, compDiscountRaw, releaseCompCodeUse };
}

/** Creates the rider profile, or updates it as far as the caller may. */
export async function saveRiderProfile(r: PublicRegistration, req: Request, resolvedExistingRider: RiderRow | null): Promise<RiderRow> {
  const { email, firstName, lastName, normalizedTransponderNumber } = r;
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
      // Owned by this club, so its next entry here finds it (resolveRegistrationRider).
      clubId: r.event.clubId,
    }).returning();
    rider = created;
  }
  return rider;
}

/** What the entries cost: the shared price calculator, from the event's own prices (never the request's). */
export function priceRegistration(r: PublicRegistration, code: DiscountClaim) {
  const { event, gearCounts, purchaseRfidSticker, raceClassList, rentTransponder, selectedPurchaseOptions, team, teamTrackrPrice } = r;
  const { compDiscountRaw, compDiscountType, validatedCompCode } = code;
  // Determine if payment is required (accounting for comp discount and purchase options)
  // A rental is recorded even when the event charges nothing for it.
  // Group races rent and buy per rider; anyone else gets one of each at most.
  const rentalQty = gearCounts ? gearCounts.rentals : (rentTransponder ? 1 : 0);
  const rfidQty = gearCounts ? gearCounts.rfidTags : (purchaseRfidSticker ? 1 : 0);
  const trackrQty = gearCounts ? gearCounts.trackrs : 0;
  const wantsRental = rentalQty > 0 && !!event.transponderRentalEnabled;
  const wantsRfidSticker = rfidQty > 0 && !!event.rfidStickerFee;
  // Prices come from the event's configured options, never from the request body.
  // A team's RM TrackRs are counted per rider below, not as one purchase option.
  const purchaseOptsList = resolvePurchaseOptions(selectedPurchaseOptions, event.purchaseOptions)
    .filter(o => !(team && String(o.id) === RM_TRACKR_OPTION_ID));
  const trackrUnitCents = trackrQty > 0 && teamTrackrPrice != null ? Math.round(teamTrackrPrice * 100) : 0;
  // The shared price calculator (lib/pricing): the same total the Register page
  // and the rider app showed. Codes discount entry fees only; add-ons are always
  // paid; each entry carries its share of the discount (leftover cents on the first).
  const quote = quoteRegistration(event, {
    classCount: raceClassList.length,
    rentals: rentalQty,
    rfidStickers: rfidQty,
    trackrs: trackrQty,
    trackrUnitCents,
    options: purchaseOptsList,
    discount: validatedCompCode ? { type: compDiscountType, amount: compDiscountRaw } : null,
  }, eventToday(event));
  const rentalUnit = wantsRental ? toCents(event.transponderRentalFee) / 100 : 0;
  const rfidStickerUnit = wantsRfidSticker ? toCents(event.rfidStickerFee) / 100 : 0;
  const rentalFeeNum = quote.rentalCents / 100;
  const purchaseOptionsTotal = quote.optionsCents / 100;
  const discountCents = quote.discountCents;
  const discountShareCents = quote.discountShareCents;
  const classChargeCents = quote.classChargeCents;
  const addOnCents = quote.addOnCents;
  const netCents = quote.clubCents;
  const netFee = netCents / 100;
  const needsPayment = !!event.paymentEnabled && netCents > 0;
  const regStatus = needsPayment ? "pending" : "confirmed";
  return { addOnCents, classChargeCents, discountCents, discountShareCents, needsPayment, netCents, netFee, purchaseOptionsTotal, purchaseOptsList, quote, regStatus, rentalFeeNum, rentalQty, rentalUnit, rfidQty, rfidStickerUnit, trackrQty, trackrUnitCents, wantsRental, wantsRfidSticker };
}

/** Saves one entry per class; if a simultaneous submission won the last spot (or this rider's entry), undoes it and refuses. */
export async function insertEntries(r: PublicRegistration, req: Request, rider: RiderRow, code: DiscountClaim, price: RegistrationPrice, limits: Record<string, number | null>) {
  const { amaNumber, bibNumber, clubIdNumber, event, eventId, normalizedTransponderNumber, raceClassList, serverWaiverSnapshot, sponsors, statsEmailOptIn, team, waiverAcknowledgedAt } = r;
  const { releaseCompCodeUse, validatedCompCode } = code;
  const { discountShareCents, purchaseOptsList, regStatus, trackrQty, wantsRental, wantsRfidSticker } = price;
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
  // The same for a bib at an event that forbids duplicates: two riders who picked
  // the same number at the same moment both pass the bib check; the earlier keeps it.
  if (!lostRace.length && event.noDuplicateBibs && bibNumber) {
    const firstId = Math.min(...insertedRegs.map(reg => reg.id));
    const [earlierBib] = await db.select({ id: registrationsTable.id }).from(registrationsTable).where(and(
      eq(registrationsTable.eventId, eventId),
      eq(registrationsTable.bibNumber, String(bibNumber)),
      ne(registrationsTable.riderId, rider.id),
      ne(registrationsTable.status, "void"),
      lt(registrationsTable.id, firstId),
    )).limit(1);
    if (earlierBib) lostRace.push(`Bib #${bibNumber} is already taken for this event`);
  }
  if (lostRace.length) {
    await db.delete(registrationsTable).where(inArray(registrationsTable.id, insertedRegs.map(r => r.id)));
    await releaseCompCodeUse();
    return refuse(409, { error: lostRace[0] });
  }
  return insertedRegs;
}

/** Team roster, waiver signature link, and (when nothing is owed) the check-in row and the rider's own transponder. */
export async function afterEntriesSaved(r: PublicRegistration, rider: RiderRow, insertedRegs: Array<typeof registrationsTable.$inferSelect>, price: RegistrationPrice) {
  const { bibNumber, email, event, eventId, firstName, lastName, liabilityWaiverSignatureId, normalizedTransponderNumber, raceClassList, team, teamGear } = r;
  const { needsPayment, wantsRental } = price;
  if (team && insertedRegs[0]) {
    await saveTeamRoster(eventId, insertedRegs[0].id, { riderId: rider.id, firstName: String(firstName).trim(), lastName: String(lastName).trim(), email: String(email).trim().toLowerCase() }, team.members, teamGear && !("error" in teamGear) ? teamGear : []);
  }

  // Link liability waiver signature to the registration
  if (event.requireLiabilityWaiver && liabilityWaiverSignatureId && insertedRegs[0]?.id) {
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
}

/** Payment: a Stripe Checkout session (website) or a payment sheet (rider app); on any failure, the saved entries are undone. */
export async function startCheckout(r: PublicRegistration, req: Request, rider: RiderRow, replyRiderId: number | undefined, insertedRegs: Array<typeof registrationsTable.$inferSelect>, code: DiscountClaim, price: RegistrationPrice): Promise<RegisterReply> {
  const { email, event, eventId, raceClassList } = r;
  const { releaseCompCodeUse, validatedCompCode } = code;
  const { addOnCents, classChargeCents, netCents, netFee, purchaseOptionsTotal, purchaseOptsList, rentalFeeNum, rentalQty, rentalUnit, rfidQty, rfidStickerUnit, trackrQty, trackrUnitCents } = price;
  // If payment required, create a single Stripe Checkout session covering all classes
  try {
    const [club] = await db.select().from(clubsTable).where(eq(clubsTable.id, event.clubId));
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
                  ? `${event.name} — ${cls} Entry (Comp ${validatedCompCode})`
                  : `${event.name} — ${cls} Entry`,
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
      const fee = await serviceFeeForCharge(event.clubId, classChargeCents.filter(c => c > 0).length);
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
        ? await (await import("../../lib/payments/stripeClient")).getStripePublishableKey().catch(() => "")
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
          description: `${event.name}: ${raceClassList.join(", ")}`.slice(0, 200),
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
        return reply(201, {
          requiresPayment: true,
          checkoutUrl: null,
          clientSecret: null,
          paymentSheet: { clientSecret: pi.client_secret, publishableKey: sheetKey, stripeAccount: browserAccount(c) },
          sessionId: pi.id,
          registrationId: primaryRegId,
          riderName: `${rider.firstName} ${rider.lastName}`,
          riderId: replyRiderId,
          raceClasses: raceClassList,
          eventName: event.name,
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
        return reply(201, {
          requiresPayment: true,
          checkoutUrl: session.url ?? null,
          clientSecret: session.client_secret ?? null, stripeAccount: browserAccount(clubStripeOf(club)!),
          sessionId: session.id,
          registrationId: primaryRegId,
          riderName: `${rider.firstName} ${rider.lastName}`,
          riderId: replyRiderId,
          raceClasses: raceClassList,
          eventName: event.name,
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
      return reply(503, { error: "This event can't take online payments right now, so registration couldn't be completed. Please contact the event organizer." });
    }
    return reply(500, {
      error: riderCardError(err, "Card payments aren't working right now. Please try again in a few minutes, or contact the event organizer."),
    });
  }
}
