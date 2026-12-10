import { geocodeTrack } from "../lib/geocodeTrack";
import { copyTrackCourseToEvent, resolveTrackId } from "../lib/trackCourse";
import { scoringTableUsable } from "../lib/scoringTables";
import { validateEventInput } from "../lib/validateInput";
import { normalizeRidersPerGroup } from "../lib/teams";
import { advanceEventStatuses } from "../lib/eventStatus";
import { eventToday } from "@workspace/api-zod";
import { Router } from "express";
import { db } from "@workspace/db";
import { eventsTable, clubsTable, registrationsTable, raceResultsTable, motosTable, eventPublicationTable, discountCategoriesTable, checkinsTable, rfidAssignmentsTable, lapCrossingsTable, splitCrossingsTable, compCodesTable, enduroTimeChecksTable, enduroCheckpointArrivalsTable, eventReaderAssignmentsTable, liabilityWaiverSignaturesTable } from "@workspace/db";
import { eq, and, sql, inArray, isNull, ne, desc } from "drizzle-orm";
import { normalizeEventPurchaseOptions } from "../lib/rmTrackr";
import { clubBuiltInPrice, eventTrackrPrice } from "../lib/sellItems";
import { normalizeState } from "../lib/normalizeState";
import { quickCheckinRequirements } from "../lib/quickCheckinRequirements";
import { missingWaiverSetup } from "../lib/waiverSettings";
import { callerOwnsClub } from "../middleware/accessControl";
import { defaultTimingTechnology, eventTimingTags, eventsTimingTags, normalizeTimingTechnology } from "../lib/eventTimingTags";
import { cardPaymentsBlocked } from "../lib/stripePayments";
import { scoringFormatChanged } from "@workspace/race-day-engine/points";
import { SCORING_STYLE_MISMATCH, eventMismatchesSeries, seriesIdsInMap, seriesOfEvent } from "../lib/seriesScoringMatch";
import { getStaffClubId } from "../middleware/staffClub";

const router = Router();
/** A new event's timing technology: the club's most recent event's, else RM TrackR. */
async function clubDefaultTimingTechnology(clubId: number) {
  const [last] = await db.select({ timingTechnology: eventsTable.timingTechnology })
    .from(eventsTable).where(eq(eventsTable.clubId, clubId))
    .orderBy(desc(eventsTable.createdAt), desc(eventsTable.id)).limit(1);
  return defaultTimingTechnology(last?.timingTechnology);
}

type EventRow = { id: number; date: string; endDate?: string | null; status: string; registrationOpen: string | null; registrationClose: string | null; state?: string | null; trackLat?: number | null; trackLng?: number | null };

// Recompute the correct status from scratch based on date + registration window.
function computeCorrectStatus(event: EventRow, rescheduled = false): string | null {
  const { status, registrationOpen, registrationClose } = event;
  // A completed event only reopens when the organizer moves its date: e.g. a
  // test event, or a rain-out rescheduled for a later day.
  const recheckable = rescheduled ? ["draft", "registration_open", "registration_closed", "race_day", "completed"] : ["draft", "registration_open", "registration_closed", "race_day"];
  if (!recheckable.includes(status)) return null;

  const now = new Date();
  const todayStr = eventToday(event, now);
  const eventDateStr = event.date ? String(event.date).substring(0, 10) : null;
  const lastDayStr = event.endDate ? String(event.endDate).substring(0, 10) : eventDateStr;

  // If the event's last day has already passed, it should be completed
  if (lastDayStr && lastDayStr < todayStr) return status !== "completed" ? "completed" : null;

  // If today is on or after the start date, it should be race_day
  if (eventDateStr && eventDateStr <= todayStr) return status !== "race_day" ? "race_day" : null;

  let correct: string;
  if (registrationOpen && now >= new Date(registrationOpen)) {
    if (!registrationClose || now < new Date(registrationClose)) {
      correct = "registration_open";
    } else {
      correct = "registration_closed";
    }
  } else {
    // A rescheduled, already-published event stays visible to its riders.
    correct = status === "completed" ? "registration_closed" : "draft";
  }

  return correct !== status ? correct : null;
}

const advanceStatuses = advanceEventStatuses;

router.get("/events", async (req, res) => {
  const { state, status } = req.query;
  // Staff users are always scoped to their own club; ignore any caller-supplied clubId.
  const staffCId = getStaffClubId(res);
  const clubId: string | undefined = staffCId !== null ? String(staffCId) : (req.query.clubId as string | undefined);

  let query = db.select({
    id: eventsTable.id,
    clubId: eventsTable.clubId,
    name: eventsTable.name,
    date: eventsTable.date,
    state: eventsTable.state,
    location: eventsTable.location,
    trackName: eventsTable.trackName,
    raceClasses: eventsTable.raceClasses,
    raceClassLimits: eventsTable.raceClassLimits,
    raceClassSeriesMap: eventsTable.raceClassSeriesMap,
    registrationOpen: eventsTable.registrationOpen,
    registrationClose: eventsTable.registrationClose,
    status: eventsTable.status,
    paymentEnabled: eventsTable.paymentEnabled,
    requireAma: eventsTable.requireAma,
    noDuplicateBibs: eventsTable.noDuplicateBibs,
    requireClubId: eventsTable.requireClubId,
    requireWaiver: eventsTable.requireWaiver,
    requireTransponder: eventsTable.requireTransponder,
    groupRace: eventsTable.groupRace,
    ridersPerGroup: eventsTable.ridersPerGroup,
    entryFee: eventsTable.entryFee,
    earlyBirdFee: eventsTable.earlyBirdFee,
    earlyBirdEndsAt: eventsTable.earlyBirdEndsAt,
    maxRiders: eventsTable.maxRiders,
    imageUrl: eventsTable.imageUrl,
    timingTechnology: eventsTable.timingTechnology,
    transponderRentalEnabled: eventsTable.transponderRentalEnabled,
    transponderRentalFee: eventsTable.transponderRentalFee,
    rfidStickerFee: eventsTable.rfidStickerFee,
    purchaseOptions: eventsTable.purchaseOptions,
    scoringTableId: eventsTable.scoringTableId,
    trackId: eventsTable.trackId,
    courseSource: eventsTable.courseSource,
    entryFeeCategoryId: eventsTable.entryFeeCategoryId,
    minLapMs: eventsTable.minLapMs,
    amaEventId: eventsTable.amaEventId,
    endDate: eventsTable.endDate,
    raceStyle: eventsTable.raceStyle,
    enduroPenaltyConfig: eventsTable.enduroPenaltyConfig,
    quickCheckinEnabled: eventsTable.quickCheckinEnabled,
    quickCheckinRequirements: eventsTable.quickCheckinRequirements,
    trackLat: eventsTable.trackLat,
    trackLng: eventsTable.trackLng,
    streetAddress: eventsTable.streetAddress,
    zip: eventsTable.zip,
    isTest: eventsTable.isTest,
    createdAt: eventsTable.createdAt,
    clubName: clubsTable.name,
    clubLogoUrl: clubsTable.logoUrl,
  }).from(eventsTable).leftJoin(clubsTable, eq(eventsTable.clubId, clubsTable.id));

  const conditions = [];
  if (state) conditions.push(eq(eventsTable.state, String(state)));
  if (clubId) conditions.push(eq(eventsTable.clubId, Number(clubId)));
  if (status) conditions.push(eq(eventsTable.status, String(status)));

  const events = conditions.length
    ? await query.where(and(...conditions)).orderBy(eventsTable.date)
    : await query.orderBy(eventsTable.date);

  const advanced = await advanceStatuses(events);
  // Drafts and test events are the owning club's only; the public lists never show them.
  const visible = events.filter(e => ((advanced.get(e.id) ?? e.status) !== "draft" && !e.isTest) || callerOwnsClub(res, e.clubId));
  const tagsByEvent = await eventsTimingTags(visible.map(e => e.id));
  return res.json(visible.map(e => ({
    ...e,
    timingTechnology: normalizeTimingTechnology(e.timingTechnology),
    timingTags: tagsByEvent.get(e.id),
    status: advanced.get(e.id) ?? e.status,
    entryFee: e.entryFee ? Number(e.entryFee) : null,
    earlyBirdFee: e.earlyBirdFee ? Number(e.earlyBirdFee) : null,
    transponderRentalFee: e.transponderRentalFee ? Number(e.transponderRentalFee) : null,
    rfidStickerFee: e.rfidStickerFee ? Number(e.rfidStickerFee) : null,
    createdAt: e.createdAt.toISOString(),
  })));
});

router.post("/events", async (req, res) => {
  const invalid = validateEventInput(req.body ?? {});
  if (invalid) return res.status(400).json({ error: invalid });
  const { name, date, state, location, trackName, raceClasses, raceClassLimits, raceClassSeriesMap, registrationOpen, registrationClose, paymentEnabled, requireAma, entryFee, earlyBirdFee, earlyBirdEndsAt, maxRiders, timingTechnology, transponderRentalEnabled, transponderRentalFee, rfidStickerFee, purchaseOptions, scoringTableId, endDate, requireWaiver, requireLiabilityWaiver, requireTransponder, groupRace, ridersPerGroup, raceStyle, quickCheckinEnabled, streetAddress, zip, requireClubId, noDuplicateBibs, raceClassDetails, contingencyBrands, isTest } = req.body;
  // Staff are always scoped to their own club; ignore any caller-supplied clubId.
  const staffCId = getStaffClubId(res);
  const clubId: number = staffCId ?? Number(req.body.clubId);
  const isDraftCreate = req.body.draft === true;
  if (!clubId || !name) return res.status(400).json({ error: "Enter an event name." });
  if (!(await scoringTableUsable(scoringTableId, clubId))) return res.status(400).json({ error: "That scoring table isn't available to this club." });
  // A race only counts toward a series scored the same way.
  if (await eventMismatchesSeries(scoringTableId, seriesIdsInMap(raceClassSeriesMap))) return res.status(400).json({ error: SCORING_STYLE_MISMATCH });
  const waiverSetupProblem = await missingWaiverSetup(clubId, { requireWaiver, requireLiabilityWaiver });
  if (waiverSetupProblem) return res.status(400).json({ error: waiverSetupProblem });
  if (paymentEnabled) {
    const blocked = await cardPaymentsBlocked(clubId);
    if (blocked) return res.status(400).json({ error: blocked });
  }
  if (!isDraftCreate && (!date || !state)) return res.status(400).json({ error: "Enter the event date and choose a state." });

  // For draft saves, default date to today and state to "TBD"
  const now0 = new Date();
  const todayFallback = eventToday({ state }, now0);
  // Strip any time component — always store as plain YYYY-MM-DD
  const cleanDate = isDraftCreate ? (date ? String(date).substring(0, 10) : todayFallback) : String(date).substring(0, 10);
  const cleanState = normalizeState(isDraftCreate ? (state || "TBD") : state);
  const cleanEndDate = endDate ? String(endDate).substring(0, 10) : undefined;
  if (cleanEndDate && cleanEndDate < cleanDate) return res.status(400).json({ error: "The end date must be on or after the start date." });

  // Determine the correct initial status based on the registration window
  const initialStatus = isDraftCreate ? "draft" : (() => {
    const now = new Date();
    if (registrationOpen && now >= new Date(registrationOpen)) {
      if (!registrationClose || now < new Date(registrationClose)) return "registration_open";
      return "registration_closed";
    }
    return "draft";
  })();

  // Auto-assign the club's "Entry Fees" category to the entry fee
  const [entryFeeCat] = await db.select({ id: discountCategoriesTable.id })
    .from(discountCategoriesTable)
    .where(and(eq(discountCategoriesTable.clubId, clubId), eq(discountCategoriesTable.name, "Entry Fees")));

  const { amaEventId } = req.body;
  // Quick Check-In needs the track's coordinates for the 1-mile check.
  const trackCoords = quickCheckinEnabled
    ? await geocodeTrack({ streetAddress, trackName, location, state: cleanState, zip })
    : null;
  const [event] = await db.insert(eventsTable).values({
    clubId, name, date: cleanDate, state: cleanState, location, trackName,
    raceClasses: raceClasses || [],
    raceClassLimits: raceClassLimits || {},
    raceClassSeriesMap: raceClassSeriesMap || {},
    registrationOpen, registrationClose,
    status: initialStatus,
    paymentEnabled: paymentEnabled || false,
    requireAma: requireAma || false,
    requireWaiver: requireWaiver || false,
    requireLiabilityWaiver: requireLiabilityWaiver || false,
    requireTransponder: requireTransponder || false,
    groupRace: !!groupRace,
    ridersPerGroup: groupRace ? normalizeRidersPerGroup(ridersPerGroup) : null,
    requireClubId: !!requireClubId,
    noDuplicateBibs: !!noDuplicateBibs,
    raceClassDetails: raceClassDetails && typeof raceClassDetails === "object" && !Array.isArray(raceClassDetails) ? raceClassDetails : {},
    contingencyBrands: Array.isArray(contingencyBrands) ? contingencyBrands.map(String) : null,
    quickCheckinRequirements: req.body.quickCheckinRequirements ? quickCheckinRequirements(req.body.quickCheckinRequirements) : null,
    entryFee: entryFee ? String(entryFee) : null,
    earlyBirdFee: earlyBirdFee ? String(earlyBirdFee) : null,
    earlyBirdEndsAt: earlyBirdEndsAt ? String(earlyBirdEndsAt).substring(0, 10) : null,
    maxRiders,
    // Not sent: what the club used last time (RM TrackR for its first event).
    timingTechnology: timingTechnology == null || timingTechnology === "" ? await clubDefaultTimingTechnology(clubId) : normalizeTimingTechnology(timingTechnology),
    raceStyle: raceStyle || "motocross",
    transponderRentalEnabled: transponderRentalEnabled || false,
    transponderRentalFee: transponderRentalFee ? String(transponderRentalFee) : null,
    rfidStickerFee: rfidStickerFee ? String(rfidStickerFee) : null,
    purchaseOptions: normalizeEventPurchaseOptions(purchaseOptions, await clubBuiltInPrice(clubId, "rm_trackr") ?? undefined),
    scoringTableId: scoringTableId ?? null,
    entryFeeCategoryId: entryFeeCat?.id ?? null,
    amaEventId: amaEventId ?? null,
    endDate: cleanEndDate ?? null,
    quickCheckinEnabled: !!quickCheckinEnabled,
    isTest: isTest === true,
    streetAddress: streetAddress || null,
    zip: zip || null,
    trackLat: trackCoords?.lat ?? null,
    trackLng: trackCoords?.lng ?? null,
    // The library track (picked, or matched by name): its course map comes along.
    trackId: await resolveTrackId(clubId, req.body.trackId, trackName),
  }).returning();
  if (event.trackId) await copyTrackCourseToEvent(event.id);

  return res.status(201).json({
    ...event,
    timingTechnology: normalizeTimingTechnology(event.timingTechnology),
    entryFee: event.entryFee ? Number(event.entryFee) : null,
    earlyBirdFee: event.earlyBirdFee ? Number(event.earlyBirdFee) : null,
    transponderRentalFee: event.transponderRentalFee ? Number(event.transponderRentalFee) : null,
    rfidStickerFee: event.rfidStickerFee ? Number(event.rfidStickerFee) : null,
    createdAt: event.createdAt.toISOString(),
    clubName: null,
  });
});

router.get("/events/:eventId", async (req, res) => {
  const id = Number(req.params.eventId);
  const events = await db.select({
    id: eventsTable.id,
    clubId: eventsTable.clubId,
    name: eventsTable.name,
    date: eventsTable.date,
    state: eventsTable.state,
    location: eventsTable.location,
    trackName: eventsTable.trackName,
    raceClasses: eventsTable.raceClasses,
    raceClassLimits: eventsTable.raceClassLimits,
    raceClassSeriesMap: eventsTable.raceClassSeriesMap,
    registrationOpen: eventsTable.registrationOpen,
    registrationClose: eventsTable.registrationClose,
    status: eventsTable.status,
    paymentEnabled: eventsTable.paymentEnabled,
    requireAma: eventsTable.requireAma,
    noDuplicateBibs: eventsTable.noDuplicateBibs,
    requireClubId: eventsTable.requireClubId,
    requireWaiver: eventsTable.requireWaiver,
    requireLiabilityWaiver: eventsTable.requireLiabilityWaiver,
    requireTransponder: eventsTable.requireTransponder,
    groupRace: eventsTable.groupRace,
    ridersPerGroup: eventsTable.ridersPerGroup,
    entryFee: eventsTable.entryFee,
    earlyBirdFee: eventsTable.earlyBirdFee,
    earlyBirdEndsAt: eventsTable.earlyBirdEndsAt,
    maxRiders: eventsTable.maxRiders,
    imageUrl: eventsTable.imageUrl,
    timingTechnology: eventsTable.timingTechnology,
    transponderRentalEnabled: eventsTable.transponderRentalEnabled,
    transponderRentalFee: eventsTable.transponderRentalFee,
    rfidStickerFee: eventsTable.rfidStickerFee,
    purchaseOptions: eventsTable.purchaseOptions,
    scoringTableId: eventsTable.scoringTableId,
    trackId: eventsTable.trackId,
    courseSource: eventsTable.courseSource,
    entryFeeCategoryId: eventsTable.entryFeeCategoryId,
    minLapMs: eventsTable.minLapMs,
    amaEventId: eventsTable.amaEventId,
    endDate: eventsTable.endDate,
    raceStyle: eventsTable.raceStyle,
    enduroPenaltyConfig: eventsTable.enduroPenaltyConfig,
    quickCheckinEnabled: eventsTable.quickCheckinEnabled,
    quickCheckinRequirements: eventsTable.quickCheckinRequirements,
    trackLat: eventsTable.trackLat,
    trackLng: eventsTable.trackLng,
    streetAddress: eventsTable.streetAddress,
    zip: eventsTable.zip,
    isTest: eventsTable.isTest,
    createdAt: eventsTable.createdAt,
    clubName: clubsTable.name,
    clubLogoUrl: clubsTable.logoUrl,
    published: eventPublicationTable.published,
  }).from(eventsTable)
    .leftJoin(clubsTable, eq(eventsTable.clubId, clubsTable.id))
    .leftJoin(eventPublicationTable, eq(eventPublicationTable.eventId, eventsTable.id))
    .where(eq(eventsTable.id, id));

  if (!events[0]) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  const staffCId = getStaffClubId(res);
  if (staffCId !== null && events[0].clubId !== staffCId) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  const advanced = await advanceStatuses(events);
  const e = events[0];
  if ((advanced.get(e.id) ?? e.status) === "draft" && !callerOwnsClub(res, e.clubId)) {
    return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  }

  // For enduro events, expose per-class start times from time-check targets (public info).
  let classStartTimes: Record<string, string | null> = {};
  if (e.raceStyle === "enduro") {
    const timeChecks = await db
      .select({ targets: enduroTimeChecksTable.targets })
      .from(enduroTimeChecksTable)
      .where(eq(enduroTimeChecksTable.eventId, id));
    for (const tc of timeChecks) {
      for (const target of (tc.targets ?? [])) {
        if (target.startTimeOfDay != null) {
          classStartTimes[target.raceClass] = target.startTimeOfDay;
        }
      }
    }
  }

  return res.json({
    ...e,
    timingTechnology: normalizeTimingTechnology(e.timingTechnology),
    quickCheckinRequirements: quickCheckinRequirements(e.quickCheckinRequirements),
    // Which kinds of tag the event's readers use (RM TrackR, RFID or both).
    timingTags: await eventTimingTags(id),
    classStartTimes,
    status: advanced.get(e.id) ?? e.status,
    entryFee: e.entryFee ? Number(e.entryFee) : null,
    earlyBirdFee: e.earlyBirdFee ? Number(e.earlyBirdFee) : null,
    transponderRentalFee: e.transponderRentalFee ? Number(e.transponderRentalFee) : null,
    rfidStickerFee: e.rfidStickerFee ? Number(e.rfidStickerFee) : null,
    createdAt: e.createdAt.toISOString(),
  });
});

router.patch("/events/:eventId", async (req, res) => {
  const invalid = validateEventInput(req.body ?? {});
  if (invalid) return res.status(400).json({ error: invalid });
  const id = Number(req.params.eventId);

  // Capture previous status before update; also check club ownership for staff.
  const [before] = await db.select({ status: eventsTable.status, clubId: eventsTable.clubId, date: eventsTable.date, endDate: eventsTable.endDate, trackName: eventsTable.trackName, location: eventsTable.location, state: eventsTable.state, quickCheckinEnabled: eventsTable.quickCheckinEnabled, streetAddress: eventsTable.streetAddress, zip: eventsTable.zip, purchaseOptions: eventsTable.purchaseOptions, paymentEnabled: eventsTable.paymentEnabled, scoringTableId: eventsTable.scoringTableId, raceClassSeriesMap: eventsTable.raceClassSeriesMap }).from(eventsTable).where(eq(eventsTable.id, id));
  const previousStatus = before?.status;
  const staffCId = getStaffClubId(res);
  if (staffCId !== null) {
    if (!before || before.clubId !== staffCId) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  if (req.body.scoringTableId !== undefined && before && !(await scoringTableUsable(req.body.scoringTableId, before.clubId))) {
    return res.status(400).json({ error: "That scoring table isn't available to this club." });
  }
  // Changing the scoring style or the series links: the event must still be
  // scored the same way as every series it counts toward.
  if (before) {
    const styleChanged = req.body.scoringTableId !== undefined && scoringFormatChanged(before.scoringTableId, req.body.scoringTableId);
    const linksChanged = req.body.raceClassSeriesMap !== undefined
      && JSON.stringify(req.body.raceClassSeriesMap ?? {}) !== JSON.stringify(before.raceClassSeriesMap ?? {});
    if (styleChanged || linksChanged) {
      const nextTable = req.body.scoringTableId !== undefined ? req.body.scoringTableId : before.scoringTableId;
      const nextMap = req.body.raceClassSeriesMap !== undefined ? req.body.raceClassSeriesMap : before.raceClassSeriesMap;
      if (await eventMismatchesSeries(nextTable, await seriesOfEvent(id, before.clubId, nextMap))) {
        return res.status(400).json({ error: SCORING_STYLE_MISMATCH });
      }
    }
  }

  if (before) {
    const waiverSetupProblem = await missingWaiverSetup(before.clubId, req.body);
    if (waiverSetupProblem) return res.status(400).json({ error: waiverSetupProblem });
    // Turning card payments on (not keeping them on) needs the club on its own Stripe account after the deadline.
    if (req.body.paymentEnabled === true && !before.paymentEnabled) {
      const blocked = await cardPaymentsBlocked(before.clubId);
      if (blocked) return res.status(400).json({ error: blocked });
    }
  }

  const patchDate = req.body.date ?? before?.date;
  if (req.body.endDate && patchDate && req.body.endDate < patchDate) {
    return res.status(400).json({ error: "The end date must be on or after the start date." });
  }

  const updates: Record<string, unknown> = {};
  const fields = ["name", "date", "state", "location", "trackName", "raceClasses", "raceClassLimits", "raceClassSeriesMap", "raceClassDetails", "registrationOpen", "registrationClose", "status", "paymentEnabled", "requireAma", "noDuplicateBibs", "requireClubId", "requireWaiver", "requireLiabilityWaiver", "requireTransponder", "groupRace", "ridersPerGroup", "earlyBirdEndsAt", "maxRiders", "imageUrl", "timingTechnology", "transponderRentalEnabled", "purchaseOptions", "scoringTableId", "entryFeeCategoryId", "minLapMs", "amaEventId", "defaultGateConfigId", "endDate", "raceStyle", "enduroPenaltyConfig", "classOrder", "contingencyBrands", "quickCheckinEnabled", "streetAddress", "zip", "isTest"];
  for (const f of fields) {
    if (req.body[f] !== undefined) updates[f] = req.body[f];
  }
  if (updates.isTest !== undefined) updates.isTest = updates.isTest === true;
  // Closing registration by hand records the close time, so it stays closed on
  // race day too (race day takes registrations until the close time). Opening
  // it by hand clears a close time that has already passed.
  if (req.body.registrationClose === undefined) {
    const nowIso = new Date().toISOString();
    const [cur] = await db.select({ registrationClose: eventsTable.registrationClose }).from(eventsTable).where(eq(eventsTable.id, id));
    const closesAt = cur?.registrationClose ? new Date(cur.registrationClose) : null;
    if (updates.status === "registration_closed" && (!closesAt || closesAt > new Date())) updates.registrationClose = nowIso;
    if (updates.status === "registration_open" && closesAt && closesAt <= new Date()) updates.registrationClose = null;
  }
  if (updates.groupRace !== undefined) updates.groupRace = !!updates.groupRace;
  if (updates.ridersPerGroup !== undefined) updates.ridersPerGroup = normalizeRidersPerGroup(updates.ridersPerGroup);
  if (updates.groupRace === false) updates.ridersPerGroup = null;
  if (updates.timingTechnology !== undefined) {
    updates.timingTechnology = normalizeTimingTechnology(updates.timingTechnology);
  }
  if (updates.purchaseOptions !== undefined) {
    // An event that already offers the RM TrackR keeps its price; newly added, it takes the club's.
    const trackrPrice = eventTrackrPrice(before?.purchaseOptions) ?? (before ? await clubBuiltInPrice(before.clubId, "rm_trackr") : null);
    updates.purchaseOptions = normalizeEventPurchaseOptions(updates.purchaseOptions, trackrPrice ?? undefined);
  }
  if (req.body.quickCheckinRequirements !== undefined) {
    updates.quickCheckinRequirements = req.body.quickCheckinRequirements === null ? null : quickCheckinRequirements(req.body.quickCheckinRequirements);
  }
  // Always store date fields as plain YYYY-MM-DD — strip any time component that
  // may arrive from a datetime-local input or ISO timestamp (e.g. "2026-06-23T18:00:00.000Z").
  if (typeof updates.date === "string") updates.date = updates.date.substring(0, 10);
  if (typeof updates.endDate === "string") updates.endDate = updates.endDate.substring(0, 10);
  if (typeof updates.state === "string") updates.state = normalizeState(updates.state);
  if (req.body.entryFee !== undefined) updates.entryFee = req.body.entryFee ? String(req.body.entryFee) : null;
  if (req.body.earlyBirdFee !== undefined) updates.earlyBirdFee = req.body.earlyBirdFee ? String(req.body.earlyBirdFee) : null;
  if (req.body.transponderRentalFee !== undefined) updates.transponderRentalFee = req.body.transponderRentalFee ? String(req.body.transponderRentalFee) : null;
  if (req.body.rfidStickerFee !== undefined) updates.rfidStickerFee = req.body.rfidStickerFee ? String(req.body.rfidStickerFee) : null;

  // Auto-geocode when: (a) quick check-in is being enabled, OR (b) quick check-in is
  // already on and the organizer just updated address/location fields.
  const addressFieldsChanged = updates.streetAddress !== undefined || updates.zip !== undefined
    || updates.location !== undefined || updates.state !== undefined || updates.trackName !== undefined;
  const alreadyEnabled = before?.quickCheckinEnabled === true;
  const shouldGeocode = updates.quickCheckinEnabled === true
    || (alreadyEnabled && updates.quickCheckinEnabled !== false && addressFieldsChanged);

  if (shouldGeocode) {
    const eventRow = before ?? (await db.select().from(eventsTable).where(eq(eventsTable.id, id)))[0];
    const streetAddress = (updates.streetAddress as string | undefined) ?? eventRow?.streetAddress;
    const trackName = (updates.trackName as string | undefined) ?? eventRow?.trackName;
    const location = (updates.location as string | undefined) ?? eventRow?.location;
    const state = (updates.state as string | undefined) ?? eventRow?.state;
    const zip = (updates.zip as string | undefined) ?? eventRow?.zip;
    const coords = await geocodeTrack({ streetAddress, trackName, location, state, zip });
    if (coords) {
      updates.trackLat = coords.lat;
      updates.trackLng = coords.lng;
    }
  } else if (updates.quickCheckinEnabled === false) {
    updates.trackLat = null;
    updates.trackLng = null;
  }

  // Changing the track links the event to that library track.
  let trackChanged = false;
  if (before && (req.body.trackId !== undefined || req.body.trackName !== undefined)) {
    const nextTrackId = await resolveTrackId(before.clubId, req.body.trackId, req.body.trackName ?? before.trackName);
    const [current] = await db.select({ trackId: eventsTable.trackId }).from(eventsTable).where(eq(eventsTable.id, id));
    if ((current?.trackId ?? null) !== nextTrackId) {
      updates.trackId = nextTrackId;
      trackChanged = true;
    }
  }

  const [event] = await db.update(eventsTable).set(updates as any).where(eq(eventsTable.id, id)).returning();
  if (!event) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  // A new track brings its course map (unless this event's course is custom).
  if (trackChanged && event.trackId) await copyTrackCourseToEvent(event.id);

  // Recompute status from the updated registration window (bidirectional).
  // A new date also reopens a completed event, unless the organizer changed the
  // status themselves (the edit form always sends the current one back).
  const day10 = (v: unknown) => (v ? String(v).substring(0, 10) : null);
  const statusPicked = req.body.status !== undefined && req.body.status !== previousStatus;
  const rescheduled = !statusPicked && !!before
    && (day10(event.date) !== day10(before.date) || day10(event.endDate) !== day10(before.endDate));
  const nextStatus = computeCorrectStatus({
    id: event.id,
    date: event.date,
    endDate: event.endDate,
    status: event.status,
    registrationOpen: event.registrationOpen,
    registrationClose: event.registrationClose,
    state: event.state,
    trackLat: event.trackLat,
    trackLng: event.trackLng,
  }, rescheduled);
  if (nextStatus) {
    await db.update(eventsTable).set({ status: nextStatus }).where(eq(eventsTable.id, id));
    event.status = nextStatus;
  }
  // Off Race Day: an enduro's activated readers go off with it.
  if (event.status !== "race_day" && event.readersActiveAt) {
    await db.update(eventsTable).set({ readersActiveAt: null }).where(eq(eventsTable.id, id));
    event.readersActiveAt = null;
    const { disarmEventReaders } = await import("../lib/enduroReaders");
    await disarmEventReaders(id);
  }

  // A different Scoring Format: the races already finished are scored again
  // with it (in the background), so stored points match the table now shown.
  if (before && scoringFormatChanged(before.scoringTableId, event.scoringTableId)) {
    const { rescoreEvents } = await import("./points-tables");
    rescoreEvents([event.id]);
  }

  return res.json({ ...event, timingTechnology: normalizeTimingTechnology(event.timingTechnology), entryFee: event.entryFee ? Number(event.entryFee) : null, earlyBirdFee: event.earlyBirdFee ? Number(event.earlyBirdFee) : null, rfidStickerFee: event.rfidStickerFee ? Number(event.rfidStickerFee) : null, createdAt: event.createdAt.toISOString(), clubName: null });
});

router.delete("/events/:eventId", async (req, res) => {
  const id = Number(req.params.eventId);
  const staffCId = getStaffClubId(res);
  if (staffCId !== null) {
    const [ev] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, id));
    if (!ev || ev.clubId !== staffCId) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }
  // Signed liability waivers are legal records and must be kept, so an event that
  // has any can't be deleted (they reference it). Say so instead of failing on the FK.
  const [signedWaiver] = await db.select({ id: liabilityWaiverSignaturesTable.id })
    .from(liabilityWaiverSignaturesTable)
    .where(eq(liabilityWaiverSignaturesTable.eventId, id))
    .limit(1);
  if (signedWaiver) {
    return res.status(409).json({
      error: "This event has signed liability waivers, which must be kept, so it can't be deleted. Set its status to Completed instead, or move the Registration Opens date to the future to make it private.",
    });
  }
  // An event keeps its results: once any race has finished it can't be deleted.
  const [finishedRace] = await db.select({ id: motosTable.id }).from(motosTable)
    .where(and(eq(motosTable.eventId, id), eq(motosTable.status, "completed")))
    .limit(1);
  if (finishedRace) {
    return res.status(409).json({ error: "This event has a finished race, so it can't be deleted: its results are kept. To hide it from riders, move the Registration Opens date to the future." });
  }
  await db.transaction(async (tx) => {
    // Delete deepest dependents first to satisfy FK constraints
    await tx.delete(eventReaderAssignmentsTable).where(eq(eventReaderAssignmentsTable.eventId, id));
    await tx.delete(enduroCheckpointArrivalsTable).where(eq(enduroCheckpointArrivalsTable.eventId, id));
    await tx.delete(enduroTimeChecksTable).where(eq(enduroTimeChecksTable.eventId, id));
    await tx.delete(raceResultsTable).where(eq(raceResultsTable.eventId, id));
    await tx.delete(splitCrossingsTable).where(eq(splitCrossingsTable.eventId, id));
    await tx.delete(lapCrossingsTable).where(eq(lapCrossingsTable.eventId, id));
    await tx.delete(motosTable).where(eq(motosTable.eventId, id));
    await tx.delete(checkinsTable).where(eq(checkinsTable.eventId, id));
    await tx.delete(registrationsTable).where(eq(registrationsTable.eventId, id));
    await tx.delete(rfidAssignmentsTable).where(eq(rfidAssignmentsTable.eventId, id));
    await tx.delete(compCodesTable).where(eq(compCodesTable.eventId, id));
    await tx.delete(eventPublicationTable).where(eq(eventPublicationTable.eventId, id));
    await tx.delete(eventsTable).where(eq(eventsTable.id, id));
  });
  return res.status(204).send();
});

// ── The timing technology a new event starts with ───────────────────────────────
// The club's most recent event's choice, else RM TrackR (its first event).
router.get("/clubs/:clubId/timing-technology-default", async (req, res) => {
  const clubId = Number(req.params.clubId);
  if (!Number.isInteger(clubId) || clubId <= 0) return res.status(400).json({ error: "Pick a club first." });
  const staffCId = getStaffClubId(res);
  if (staffCId !== null && clubId !== staffCId) {
    return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }
  return res.json({ timingTechnology: await clubDefaultTimingTechnology(clubId) });
});

// ── Completed events with unpublished results (>24h after race day) ────────────
router.get("/clubs/:clubId/unpublished-completed-events", async (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const clubId = Number(req.params.clubId);

  // Staff can only query their own club's unpublished events
  const staffCId = getStaffClubId(res);
  if (staffCId !== null && clubId !== staffCId) {
    return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const completedEvents = await db
    .select({
      id: eventsTable.id,
      name: eventsTable.name,
      date: eventsTable.date,
      location: eventsTable.location,
      trackName: eventsTable.trackName,
      state: eventsTable.state,
    })
    .from(eventsTable)
    .where(
      and(
        eq(eventsTable.clubId, clubId),
        eq(eventsTable.status, "completed"),
        sql`${eventsTable.date} < ${cutoff.toISOString()}`,
      )
    );

  if (completedEvents.length === 0) return res.json([]);

  // Events with finished motos whose results aren't finalized (official) yet.
  const eventIds = completedEvents.map(e => e.id);
  const pending = await db
    .select({ eventId: motosTable.eventId })
    .from(motosTable)
    .where(and(
      inArray(motosTable.eventId, eventIds),
      eq(motosTable.status, "completed"),
      ne(motosTable.type, "practice"),
      isNull(motosTable.resultsFinalizedAt),
    ));
  const pendingSet = new Set(pending.map(p => p.eventId));
  const unpublished = completedEvents.filter(e => pendingSet.has(e.id));

  return res.json(unpublished.map(e => ({
    ...e,
    date: typeof e.date === "string" ? e.date : (e.date as Date).toISOString(),
  })));
});

export default router;
