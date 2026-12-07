import { advanceEventStatuses, registrationOpenNow } from "../lib/eventStatus";
import { eventToday } from "@workspace/api-zod";
import { computeEventOverall } from "../lib/eventOverall";
import { Router } from "express";
import { db } from "@workspace/db";
import { clubsTable, eventsTable, ridersTable, registrationsTable, checkinsTable, motosTable, raceResultsTable, eventPublicationTable, lapCrossingsTable, liabilityWaiverSignaturesTable } from "@workspace/db";
import { eq, and, or, ne, count, countDistinct, sql, inArray, desc, asc, gt, lte } from "drizzle-orm";
import { eventHasActivity, listableFinishedEvent, notTestEvent } from "../lib/publicEvents";
import { buildLeaderboard } from "./timing";
import { parseLapMs } from "../lib/careerStats";
import { addonCollected, eventAddonSales } from "../lib/addonPayments";

const router = Router();

router.get("/dashboard/club/:clubId", async (req, res) => {
  const clubId = Number(req.params.clubId);

  // Staff club scoping: reject if requesting another club's dashboard
  const staffCId = res.locals.staffClubId;
  if (typeof staffCId === "number" && staffCId !== clubId) {
    return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  const [eventsCount] = await db.select({ count: count() }).from(eventsTable).where(eq(eventsTable.clubId, clubId));
  const [upcomingCount] = await db.select({ count: count() }).from(eventsTable).where(
    and(
      eq(eventsTable.clubId, clubId),
      sql`SUBSTRING(COALESCE(${eventsTable.endDate}, ${eventsTable.date}), 1, 10) >= to_char(CURRENT_DATE, 'YYYY-MM-DD')`,
    )
  );

  const clubEvents = await db.select({ id: eventsTable.id }).from(eventsTable).where(eq(eventsTable.clubId, clubId));
  const eventIdList = clubEvents.map(e => e.id);

  let totalRegistrations = 0;
  let uniqueRegistrations = 0;
  let checkedInToday = 0;
  if (eventIdList.length > 0) {
    const regCount = await db.select({ count: count() }).from(registrationsTable)
      .where(inArray(registrationsTable.eventId, eventIdList));
    totalRegistrations = regCount[0]?.count || 0;

    const [uqRow] = await db.select({
      count: sql<number>`COUNT(DISTINCT ${ridersTable.email})`,
    }).from(registrationsTable)
      .innerJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
      .where(inArray(registrationsTable.eventId, eventIdList));
    uniqueRegistrations = Number(uqRow?.count || 0);

    const checkinCount = await db.select({ count: count() }).from(checkinsTable)
      .where(and(
        inArray(checkinsTable.eventId, eventIdList),
        eq(checkinsTable.checkedIn, true),
      ));
    checkedInToday = checkinCount[0]?.count || 0;
  }

  let ridersCount = { count: 0 };
  if (eventIdList.length > 0) {
    const [row] = await db.select({ count: countDistinct(registrationsTable.riderId) })
      .from(registrationsTable)
      .where(inArray(registrationsTable.eventId, eventIdList));
    ridersCount = { count: Number(row?.count || 0) };
  }

  const upcomingEvents = await db.select({
    id: eventsTable.id,
    clubId: eventsTable.clubId,
    name: eventsTable.name,
    date: eventsTable.date,
    state: eventsTable.state,
    location: eventsTable.location,
    trackName: eventsTable.trackName,
    raceClasses: eventsTable.raceClasses,
    registrationOpen: eventsTable.registrationOpen,
    registrationClose: eventsTable.registrationClose,
    trackLat: eventsTable.trackLat,
    trackLng: eventsTable.trackLng,
    status: eventsTable.status,
    paymentEnabled: eventsTable.paymentEnabled,
    requireWaiver: eventsTable.requireWaiver,
    requireLiabilityWaiver: eventsTable.requireLiabilityWaiver,
    requireTransponder: eventsTable.requireTransponder,
    groupRace: eventsTable.groupRace,
    ridersPerGroup: eventsTable.ridersPerGroup,
    entryFee: eventsTable.entryFee,
    maxRiders: eventsTable.maxRiders,
    endDate: eventsTable.endDate,
    createdAt: eventsTable.createdAt,
  }).from(eventsTable)
    .where(and(
      eq(eventsTable.clubId, clubId),
      sql`SUBSTRING(COALESCE(${eventsTable.endDate}, ${eventsTable.date}), 1, 10) >= to_char(CURRENT_DATE, 'YYYY-MM-DD')`,
    ))
    .orderBy(eventsTable.date)
    .limit(5);

  const nextEvent = upcomingEvents[0] ?? null;
  let nextEventSnapshot = null;
  const actionItems: Array<{
    type: "unpaid" | "waiver" | "transponder";
    label: string;
    count: number;
    href: string;
    severity: "warning" | "urgent";
  }> = [];

  if (nextEvent) {
    const [registrationSummary] = await db.select({
      registrationCount: sql<number>`COUNT(*) FILTER (WHERE ${registrationsTable.status} <> 'void')`,
      newRegistrationsLast7Days: sql<number>`COUNT(*) FILTER (WHERE ${registrationsTable.status} <> 'void' AND ${registrationsTable.createdAt} >= NOW() - INTERVAL '7 days')`,
      paidCount: sql<number>`COUNT(*) FILTER (WHERE ${registrationsTable.status} <> 'void' AND ${registrationsTable.paymentStatus} = 'paid')`,
      unpaidCount: sql<number>`COUNT(*) FILTER (WHERE ${registrationsTable.status} <> 'void' AND ${registrationsTable.paymentStatus} = 'unpaid')`,
      missingStandardWaivers: sql<number>`COUNT(*) FILTER (WHERE ${registrationsTable.status} <> 'void' AND ${registrationsTable.waiverAcknowledgedAt} IS NULL)`,
      // Riders renting or buying one get it at check-in, so they aren't missing one.
      missingTransponders: sql<number>`COUNT(*) FILTER (WHERE ${registrationsTable.status} <> 'void' AND NULLIF(TRIM(${registrationsTable.myLapsTransponderNumber}), '') IS NULL AND NOT ${registrationsTable.transponderRental} AND NOT ${registrationsTable.rmTrackrPurchased})`,
    }).from(registrationsTable).where(eq(registrationsTable.eventId, nextEvent.id));

    const [liabilitySummary] = await db.select({
      count: count(),
    }).from(registrationsTable).where(and(
      eq(registrationsTable.eventId, nextEvent.id),
      ne(registrationsTable.status, "void"),
      sql`NOT EXISTS (
        SELECT 1 FROM ${liabilityWaiverSignaturesTable}
        WHERE ${liabilityWaiverSignaturesTable.registrationId} = ${registrationsTable.id}
      )`,
    ));

    const registrationCount = Number(registrationSummary?.registrationCount ?? 0);
    const unpaidCount = nextEvent.paymentEnabled ? Number(registrationSummary?.unpaidCount ?? 0) : 0;
    const missingWaiversCount = nextEvent.requireLiabilityWaiver
      ? Number(liabilitySummary?.count ?? 0)
      : nextEvent.requireWaiver
        ? Number(registrationSummary?.missingStandardWaivers ?? 0)
        : 0;
    const missingTranspondersCount = nextEvent.requireTransponder
      ? Number(registrationSummary?.missingTransponders ?? 0)
      : 0;
    const registrationsHref = `/events/${nextEvent.id}/registrations`;

    if (unpaidCount > 0) actionItems.push({
      type: "unpaid",
      label: "Unpaid registrations",
      count: unpaidCount,
      href: registrationsHref,
      severity: "urgent",
    });
    if (missingWaiversCount > 0) actionItems.push({
      type: "waiver",
      label: "Missing waivers",
      count: missingWaiversCount,
      href: registrationsHref,
      severity: "urgent",
    });
    if (missingTranspondersCount > 0) actionItems.push({
      type: "transponder",
      label: "Missing transponder numbers",
      count: missingTranspondersCount,
      href: registrationsHref,
      severity: "warning",
    });

    nextEventSnapshot = {
      id: nextEvent.id,
      name: nextEvent.name,
      date: nextEvent.date,
      location: nextEvent.location,
      trackName: nextEvent.trackName,
      registrationClose: nextEvent.registrationClose,
      maxRiders: nextEvent.maxRiders,
      registrationCount,
      newRegistrationsLast7Days: Number(registrationSummary?.newRegistrationsLast7Days ?? 0),
      paidCount: Number(registrationSummary?.paidCount ?? 0),
      unpaidCount,
      missingWaiversCount,
      missingTranspondersCount,
    };
  }

  // Real recent activity: last 10 registrations + check-ins across club events
  let recentActivity: { type: string; description: string; timestamp: string }[] = [];
  if (eventIdList.length > 0) {
    const recentRegs = await db
      .select({
        id: registrationsTable.id,
        raceClass: registrationsTable.raceClass,
        createdAt: registrationsTable.createdAt,
        firstName: ridersTable.firstName,
        lastName: ridersTable.lastName,
        eventName: eventsTable.name,
      })
      .from(registrationsTable)
      .innerJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
      .innerJoin(eventsTable, eq(registrationsTable.eventId, eventsTable.id))
      .where(inArray(registrationsTable.eventId, eventIdList))
      .orderBy(desc(registrationsTable.createdAt))
      .limit(10);

    const recentCheckins = await db
      .select({
        id: checkinsTable.id,
        raceClass: checkinsTable.raceClass,
        checkedInAt: checkinsTable.checkedInAt,
        firstName: ridersTable.firstName,
        lastName: ridersTable.lastName,
        eventName: eventsTable.name,
      })
      .from(checkinsTable)
      .innerJoin(ridersTable, eq(checkinsTable.riderId, ridersTable.id))
      .innerJoin(eventsTable, eq(checkinsTable.eventId, eventsTable.id))
      .where(and(inArray(checkinsTable.eventId, eventIdList), eq(checkinsTable.checkedIn, true)))
      .orderBy(desc(checkinsTable.checkedInAt))
      .limit(10);

    const activityItems = [
      ...recentRegs.map(r => ({
        type: "registration" as const,
        description: `${r.firstName} ${r.lastName} registered for ${r.eventName} — ${r.raceClass}`,
        timestamp: r.createdAt.toISOString(),
      })),
      ...recentCheckins.map(c => ({
        type: "checkin" as const,
        description: `${c.firstName} ${c.lastName} checked in at ${c.eventName} — ${c.raceClass}`,
        timestamp: c.checkedInAt ? c.checkedInAt.toISOString() : new Date().toISOString(),
      })),
    ];
    recentActivity = activityItems
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 10);
  }

  return res.json({
    totalEvents: eventsCount.count,
    upcomingEvents: upcomingCount.count,
    totalRiders: ridersCount.count,
    totalRegistrations,
    uniqueRegistrations,
    checkedInToday,
    recentActivity,
    nextEventSnapshot,
    actionItems,
    upcomingEventList: upcomingEvents.map(e => ({
      ...e,
      entryFee: e.entryFee ? Number(e.entryFee) : null,
      createdAt: e.createdAt.toISOString(),
      clubName: null,
    })),
  });
});

router.get("/events/:eventId/raceday-summary", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const events = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!events[0]) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  const staffCId = res.locals.staffClubId;
  if (typeof staffCId === "number" && events[0].clubId !== staffCId) {
    return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  const [regCount] = await db.select({ count: count() }).from(registrationsTable).where(and(eq(registrationsTable.eventId, eventId), ne(registrationsTable.status, "void")));
  // Count registrations (not checkin rows) whose rider is checked in — so multi-class
  // riders (1 checkin row, N registration rows) are counted once per class entry.
  const [checkedInCount] = await db.select({ count: count() })
    .from(registrationsTable)
    .innerJoin(checkinsTable, and(
      eq(checkinsTable.riderId, registrationsTable.riderId),
      eq(checkinsTable.eventId, registrationsTable.eventId),
    ))
    .where(and(
      eq(registrationsTable.eventId, eventId),
      ne(registrationsTable.status, "void"),
      eq(checkinsTable.checkedIn, true),
    ));
  const [rfidCount] = await db.select({ count: count() }).from(checkinsTable).where(and(eq(checkinsTable.eventId, eventId), eq(checkinsTable.rfidLinked, true)));
  const [uniqueRegCount] = await db.select({ count: countDistinct(registrationsTable.riderId) }).from(registrationsTable).where(and(eq(registrationsTable.eventId, eventId), ne(registrationsTable.status, "void")));
  const [uniqueCheckinCount] = await db.select({ count: countDistinct(checkinsTable.riderId) }).from(checkinsTable).where(and(eq(checkinsTable.eventId, eventId), eq(checkinsTable.checkedIn, true)));
  const [motosTotal] = await db.select({ count: count() }).from(motosTable).where(eq(motosTable.eventId, eventId));
  const [motosCompleted] = await db.select({ count: count() }).from(motosTable).where(and(eq(motosTable.eventId, eventId), eq(motosTable.status, "completed")));

  const total = regCount.count;
  const checkedIn = checkedInCount.count;

  // Class summary
  const classData = await db.select({
    raceClass: registrationsTable.raceClass,
    total: count(),
  }).from(registrationsTable).where(eq(registrationsTable.eventId, eventId))
    .groupBy(registrationsTable.raceClass);

  const classSummary = await Promise.all(classData.map(async (cls) => {
    // Join registrations → checkins so multi-class riders count once per class.
    const [checkinCls] = await db.select({ count: count() })
      .from(registrationsTable)
      .innerJoin(checkinsTable, and(
        eq(checkinsTable.riderId, registrationsTable.riderId),
        eq(checkinsTable.eventId, registrationsTable.eventId),
      ))
      .where(and(
        eq(registrationsTable.eventId, eventId),
        eq(registrationsTable.raceClass, cls.raceClass),
        ne(registrationsTable.status, "void"),
        eq(checkinsTable.checkedIn, true),
      ));
    return {
      className: cls.raceClass,
      registered: cls.total,
      checkedIn: checkinCls.count,
    };
  }));

  // Payment summary — aggregate by method; NULL method treated as "card"
  const paymentRows = await db.select({
    paymentMethod: sql<string>`COALESCE(${registrationsTable.paymentMethod}, 'card')`,
    total: sql<string>`COALESCE(SUM(${registrationsTable.amountPaid}), 0)`,
    cnt: count(),
  }).from(registrationsTable)
    .where(and(eq(registrationsTable.eventId, eventId), eq(registrationsTable.paymentStatus, "paid")))
    .groupBy(sql`COALESCE(${registrationsTable.paymentMethod}, 'card')`);

  let cardTotal = 0, cashTotal = 0, cardCount = 0, cashCount = 0;
  for (const row of paymentRows) {
    if (row.paymentMethod === "card") { cardTotal = Number(row.total); cardCount = row.cnt; }
    else if (row.paymentMethod === "cash") { cashTotal = Number(row.total); cashCount = row.cnt; }
  }

  return res.json({
    eventId,
    eventName: events[0].name,
    totalRegistered: total,
    checkedIn,
    notCheckedIn: total - checkedIn,
    uniqueRegistrants: uniqueRegCount.count,
    uniqueCheckedIn: uniqueCheckinCount.count,
    rfidLinked: rfidCount.count,
    motosScheduled: motosTotal.count,
    motosCompleted: motosCompleted.count,
    classSummary,
    paymentSummary: {
      cardTotal,
      cashTotal,
      totalCollected: cardTotal + cashTotal,
      cardCount,
      cashCount,
    },
  });
});

// Event report: transponder rentals and RM TrackR / RFID tag sales, with
// what was collected by cash and card (paid at check-in or with the entry).
router.get("/events/:eventId/addon-sales", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const [event] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  const staffCId = res.locals.staffClubId;
  if (typeof staffCId === "number" && event.clubId !== staffCId) {
    return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }
  const [sales, atCheckin] = await Promise.all([eventAddonSales(eventId), addonCollected(eventId)]);
  return res.json({ ...sales, collectedAtCheckin: atCheckin });
});

/** Events whose racing is over: completed, or the older "results published" status. */
const FINISHED_STATUSES = ["completed", "results_published"];

router.get("/public/states", async (req, res) => {
  const stateData = await db.select({
    state: sql<string>`trim(${eventsTable.state})`,
    count: count(),
  }).from(eventsTable)
    .where(and(inArray(eventsTable.status, FINISHED_STATUSES), listableFinishedEvent))
    .groupBy(sql`trim(${eventsTable.state})`)
    .orderBy(sql`trim(${eventsTable.state})`);

  return res.json(stateData.map(s => ({ state: s.state, eventCount: s.count })));
});

const _advanceStatuses = advanceEventStatuses;

router.get("/public/upcoming", async (req, res) => {
  // Fetch including registration window fields needed for status auto-advancement.
  const events = await db.select({
    id: eventsTable.id,
    name: eventsTable.name,
    state: eventsTable.state,
    date: eventsTable.date,
    endDate: eventsTable.endDate,
    location: eventsTable.location,
    trackName: eventsTable.trackName,
    status: eventsTable.status,
    registrationOpen: eventsTable.registrationOpen,
    registrationClose: eventsTable.registrationClose,
    trackLat: eventsTable.trackLat,
    trackLng: eventsTable.trackLng,
    clubName: clubsTable.name,
  }).from(eventsTable)
    .leftJoin(clubsTable, eq(eventsTable.clubId, clubsTable.id))
    .where(and(
      // Test events stay off public lists (lib/publicEvents.ts).
      notTestEvent,
      // Include draft events too so we can advance their status below; filter
      // them back out after advancement.
      sql`${eventsTable.status} not in ('completed', 'results_published')`,
      // Exclude events whose race day has already passed — even if the
      // organizer hasn't finalized/published the event yet.  Use endDate
      // when set (multi-day events) so they show until the last day.
      // SUBSTRING(...,1,10) guards against dates stored as full ISO timestamps
      // (e.g. "2026-06-23T18:00:00.000Z") vs plain "YYYY-MM-DD" strings.
      // A day of slack for the server's own clock; each event's local date decides below.
      sql`SUBSTRING(COALESCE(${eventsTable.endDate}, ${eventsTable.date}), 1, 10) >= to_char(CURRENT_DATE - 1, 'YYYY-MM-DD')`,
    ))
    .orderBy(eventsTable.date);

  // Advance statuses (draft→registration_open→registration_closed→race_day)
  // so the public page always reflects the current registration window state.
  const advanced = await _advanceStatuses(events);

  return res.json(
    events
      // Apply any status advances computed above, then filter out drafts.
      .map(e => ({ ...e, status: advanced.get(e.id) ?? e.status, localToday: eventToday(e) }))
      .filter(e => e.status !== "draft" && e.status !== "completed")
      // Still racing or ahead by the event's own local date (its track's time zone).
      .filter(e => (e.endDate ?? e.date).substring(0, 10) >= e.localToday)
      .map(e => ({
        eventId: e.id,
        name: e.name,
        state: (e.state ?? "").trim(),
        date: e.date,
        endDate: e.endDate ?? null,
        location: e.location,
        trackName: e.trackName,
        status: e.status,
        clubName: e.clubName || "",
        phase: e.date.substring(0, 10) <= e.localToday ? "today" as const : "upcoming" as const,
        // Riders can register now: race day included, until 11:59 PM on the last day.
        registrationOpenNow: registrationOpenNow(e),
      }))
  );
});

router.get("/public/recent-results", async (req, res) => {
  const { state, limit = "10" } = req.query;
  // No test events, and no finished event where nothing happened (lib/publicEvents.ts).
  const baseCondition = and(inArray(eventsTable.status, FINISHED_STATUSES), listableFinishedEvent)!;
  const events = await db.select({
    id: eventsTable.id,
    name: eventsTable.name,
    state: eventsTable.state,
    date: eventsTable.date,
    endDate: eventsTable.endDate,
    location: eventsTable.location,
    trackName: eventsTable.trackName,
    clubName: clubsTable.name,
    // Official once every finished race is finalized (kept in step by syncEventPublication).
    official: eventPublicationTable.published,
  }).from(eventsTable)
    .leftJoin(clubsTable, eq(eventsTable.clubId, clubsTable.id))
    .leftJoin(eventPublicationTable, eq(eventPublicationTable.eventId, eventsTable.id))
    .where(state ? and(baseCondition, sql`trim(${eventsTable.state}) = ${String(state).trim()}`) : baseCondition)
    .orderBy(desc(eventsTable.date), desc(eventsTable.id))
    .limit(Math.min(Number(limit) || 10, 200));

  // Each event's winner of its last finished race (practice isn't a race), in one query.
  const winners = events.length ? await db.execute(sql`
    select distinct on (rr.event_id) rr.event_id as "eventId", rr.race_class as "raceClass",
           r.first_name as "firstName", r.last_name as "lastName"
    from race_results rr
    join motos m on m.id = rr.moto_id
    left join riders r on r.id = rr.rider_id
    where rr.event_id in (${sql.join(events.map(e => sql`${e.id}`), sql`, `)})
      and rr.position = 1 and coalesce(rr.dnf, false) = false and coalesce(rr.dns, false) = false
      and m.status = 'completed' and coalesce(m.type, 'heat') <> 'practice'
    order by rr.event_id, m.completed_at desc nulls last, m.moto_number desc
  `) : { rows: [] };
  const winnerByEvent = new Map((winners.rows as Array<{ eventId: number; raceClass: string | null; firstName: string | null; lastName: string | null }>).map(w => [Number(w.eventId), w]));

  const results = [];
  for (const e of events) {
    const w = winnerByEvent.get(e.id);
    const topResult = w ? [w] : [];

    results.push({
      eventId: e.id,
      eventName: e.name,
      state: e.state,
      date: e.date,
      endDate: e.endDate ?? null,
      location: e.location || "",
      trackName: e.trackName || "",
      clubName: e.clubName || "",
      topRider: topResult[0] ? `${topResult[0].firstName} ${topResult[0].lastName}` : "TBD",
      raceClass: topResult[0]?.raceClass || "All Classes",
      // No label when the event has no results yet.
      ...(topResult[0] ? { official: e.official === true } : {}),
    });
  }

  return res.json(results);
});

router.get("/reports/event/:eventId", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const events = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!events[0]) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  const staffCId = res.locals.staffClubId;
  if (typeof staffCId === "number" && events[0].clubId !== staffCId) {
    return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  const [regCount] = await db.select({ count: count() }).from(registrationsTable).where(eq(registrationsTable.eventId, eventId));
  const [checkinCount] = await db.select({ count: count() }).from(checkinsTable).where(and(eq(checkinsTable.eventId, eventId), eq(checkinsTable.checkedIn, true)));
  const [rfidCount] = await db.select({ count: count() }).from(checkinsTable).where(and(eq(checkinsTable.eventId, eventId), eq(checkinsTable.rfidLinked, true)));

  return res.json({
    eventId,
    eventName: events[0].name,
    type: "summary",
    generatedAt: new Date().toISOString(),
    data: {
      totalRegistrations: regCount.count,
      totalCheckedIn: checkinCount.count,
      rfidLinked: rfidCount.count,
      noShow: regCount.count - checkinCount.count,
    },
  });
});

// ─── Public Race Results browser ─────────────────────────────────────────────

// GET /public/events/browse — live (race_day) + completed events, optional text search
router.get("/public/events/browse", async (req, res) => {
  const q = String(req.query.q ?? "").trim().toLowerCase();

  // Auto-advance stale statuses: promote pre-race events whose date arrived, and
  // complete race_day events whose last day has already passed.
  const advanceCandidates = await db.select({
    id: eventsTable.id,
    date: eventsTable.date,
    endDate: eventsTable.endDate,
    status: eventsTable.status,
    registrationOpen: eventsTable.registrationOpen,
    registrationClose: eventsTable.registrationClose,
    state: eventsTable.state,
    trackLat: eventsTable.trackLat,
    trackLng: eventsTable.trackLng,
  }).from(eventsTable)
    .where(sql`
      (${eventsTable.status} NOT IN ('race_day', 'completed')
        AND SUBSTRING(COALESCE(${eventsTable.endDate}, ${eventsTable.date}), 1, 10) >= to_char(CURRENT_DATE, 'YYYY-MM-DD'))
      OR
      (${eventsTable.status} = 'race_day'
        AND SUBSTRING(COALESCE(${eventsTable.endDate}, ${eventsTable.date}), 1, 10) < to_char(CURRENT_DATE, 'YYYY-MM-DD'))
    `);
  if (advanceCandidates.length > 0) {
    // First pass: advance each event one step (race_day→completed, or registration→race_day).
    await _advanceStatuses(advanceCandidates);
    // Second pass: catch events that need two steps (e.g. draft → registration_open → registration_closed → race_day).
    // Only apply to pre-race candidates — do not reclassify the race_day ones we just completed.
    const preRaceCandidates = advanceCandidates.filter(e => e.status !== "race_day");
    if (preRaceCandidates.length > 0) {
      await _advanceStatuses(preRaceCandidates.map(e => ({ ...e, status: "registration_closed" as const })));
    }
  }

  const events = await db.select({
    id: eventsTable.id,
    name: eventsTable.name,
    state: eventsTable.state,
    date: eventsTable.date,
    endDate: eventsTable.endDate,
    location: eventsTable.location,
    trackName: eventsTable.trackName,
    status: eventsTable.status,
    clubName: clubsTable.name,
  }).from(eventsTable)
    .leftJoin(clubsTable, eq(eventsTable.clubId, clubsTable.id))
    // Live today, or finished with something to show; never test events (lib/publicEvents.ts).
    .where(and(
      notTestEvent,
      or(eq(eventsTable.status, "race_day"), and(eq(eventsTable.status, "completed"), eventHasActivity)),
    ))
    .orderBy(desc(eventsTable.date));

  const out = events
    .filter(e =>
      !q ||
      (e.name ?? "").toLowerCase().includes(q) ||
      (e.state ?? "").toLowerCase().includes(q) ||
      (e.location ?? "").toLowerCase().includes(q) ||
      (e.trackName ?? "").toLowerCase().includes(q) ||
      (e.clubName ?? "").toLowerCase().includes(q)
    )
    .map(e => ({
      eventId: e.id,
      name: e.name ?? "",
      state: (e.state ?? "").trim(),
      date: e.date ?? "",
      endDate: e.endDate ?? null,
      location: e.location ?? "",
      trackName: e.trackName ?? "",
      status: e.status,
      clubName: e.clubName ?? "",
    }));

  return res.json(out);
});

// GET /public/events/:eventId/schedule — event schedule with motos for public viewing
router.get("/public/events/:eventId/schedule", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (isNaN(eventId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [event] = await db.select({
    id: eventsTable.id,
    name: eventsTable.name,
    state: eventsTable.state,
    date: eventsTable.date,
    endDate: eventsTable.endDate,
    location: eventsTable.location,
    trackName: eventsTable.trackName,
    status: eventsTable.status,
    raceStyle: eventsTable.raceStyle,
  }).from(eventsTable)
    .where(and(
      eq(eventsTable.id, eventId),
      ne(eventsTable.status, "draft"),
    ));

  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });

  const motos = await db.select().from(motosTable)
    .where(eq(motosTable.eventId, eventId))
    .orderBy(asc(motosTable.motoNumber));

  return res.json({
    eventId: event.id,
    name: event.name ?? "",
    state: (event.state ?? "").trim(),
    date: event.date ?? "",
    endDate: event.endDate ?? null,
    location: event.location ?? "",
    trackName: event.trackName ?? "",
    status: event.status,
    raceStyle: event.raceStyle ?? null,
    motos: motos
      .filter(m => m.type !== "practice")
      .map(m => ({
        motoId: m.id,
        motoNumber: m.motoNumber,
        name: m.name,
        raceClass: m.raceClass ?? null,
        status: m.status,
        type: m.type ?? "heat",
        scheduledTime: m.scheduledTime ?? null,
        startedAt: m.startedAt?.toISOString() ?? null,
        completedAt: m.completedAt?.toISOString() ?? null,
        lineup: ((Array.isArray(m.lineup) ? m.lineup : []) as Array<{ position: number; riderName: string; bibNumber?: string | null }>)
          .sort((a, b) => a.position - b.position)
          .map(e => ({ gate: e.position, riderName: e.riderName, bibNumber: e.bibNumber ?? null })),
      })),
  });
});

// GET /public/events/:eventId/overall-standings — per-class aggregate standings for an event
router.get("/public/events/:eventId/overall-standings", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (isNaN(eventId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  // Finished races only; Olympic tables rank lowest first (lib/eventOverall.ts).
  return res.json(await computeEventOverall(eventId));
});

// GET /public/motos/:motoId/laps/:riderId — public rider lap times (no auth)
router.get("/public/motos/:motoId/laps/:riderId", async (req, res) => {
  const motoId = Number(req.params.motoId);
  const riderId = Number(req.params.riderId);
  if (isNaN(motoId) || isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [moto] = await db.select({ lapCount: motosTable.lapCount })
    .from(motosTable).where(eq(motosTable.id, motoId));

  const conditions = [
    eq(lapCrossingsTable.motoId, motoId),
    eq(lapCrossingsTable.riderId, riderId),
    gt(lapCrossingsTable.lapTimeMs, 0),
    ...(moto?.lapCount != null ? [lte(lapCrossingsTable.lapNumber, moto.lapCount)] : []),
  ];

  const laps = await db.select({
    lapNumber: lapCrossingsTable.lapNumber,
    lapTimeMs: lapCrossingsTable.lapTimeMs,
  })
  .from(lapCrossingsTable)
  .where(and(...conditions))
  .orderBy(asc(lapCrossingsTable.lapNumber));

  // Results entered by hand or imported have no reader crossings: fall back to
  // the lap times stored with the result, so the sheet matches the Race Report.
  if (laps.length === 0) {
    const [result] = await db.select({ lapTimes: raceResultsTable.lapTimes })
      .from(raceResultsTable)
      .where(and(eq(raceResultsTable.motoId, motoId), eq(raceResultsTable.riderId, riderId)));
    const stored = ((result?.lapTimes as unknown[]) ?? []).map((lt, i) => ({ lapNumber: i + 1, lapTimeMs: parseLapMs(lt) }))
      .filter((l): l is { lapNumber: number; lapTimeMs: number } => l.lapTimeMs != null && l.lapTimeMs > 0)
      .filter(l => moto?.lapCount == null || l.lapNumber <= moto.lapCount);
    return res.json(stored);
  }

  return res.json(laps);
});

// GET /public/motos/:motoId/detail — public moto detail (leaderboard + lineup, no auth)
router.get("/public/motos/:motoId/detail", async (req, res) => {
  const motoId = Number(req.params.motoId);
  if (isNaN(motoId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const snapshot = await buildLeaderboard(motoId);
  if (!snapshot) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });

  const [moto] = await db.select({ lineup: motosTable.lineup }).from(motosTable).where(eq(motosTable.id, motoId));
  const rawLineup = (Array.isArray(moto?.lineup) ? moto.lineup : []) as Array<{
    position: number; riderName: string; bibNumber?: string | null;
  }>;
  const lineup = rawLineup
    .sort((a, b) => a.position - b.position)
    .map(e => ({ gate: e.position, riderName: e.riderName, bibNumber: e.bibNumber ?? null }));

  return res.json({ ...snapshot, lineup });
});

export default router;
