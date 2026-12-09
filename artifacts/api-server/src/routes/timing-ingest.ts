// Crossing intake: reader, facility, ping, Impinj, Zebra and manual crossings.
// Split from routes/timing.ts (Phase F); mounted by it in the original route order.
import { gateTrackrRead } from "../lib/trackrRegistry";
import { Router } from "express";
import { activePracticeForClub, liveMotoForClub } from "../lib/liveSession";
import { db } from "@workspace/db";
import { motosTable, rfidAssignmentsTable, eventsTable, usersTable } from "@workspace/db";
import { eq, and, asc, desc } from "drizzle-orm";
import type { Request, Response } from "express";
import { authorizeIngest, clubIdForEvent, clubIdForMoto, ingestCallerIsAuthenticated } from "../lib/ingestAuth";
import { riderTiedToClub, RIDER_NOT_IN_CLUB_ERROR } from "../lib/clubRiderAccess";
import { processPracticeCrossing } from "./practice";
import { formatLapTime } from "@workspace/race-day-engine/leaderboard";
import { recordTagSeen } from "../lib/recentTags";
import { EnduroCrossingRejected, publicIngestError, _processCrossing, processCrossing } from "../services/timing/crossings";
import { ingestCrossingTime, ingestDirectActiveCrossingTime } from "./timing-shared";

const router = Router();

// ── Routes ────────────────────────────────────────────────────────────────────

// POST /timing/crossing — called by hardware readers (or simulation)
router.post("/timing/crossing", async (req, res) => {
  const { rfidNumber, motoId, crossingTime, readerId, antennaId } = req.body;
  if (!rfidNumber || !motoId) {
    return res.status(400).json({ error: "rfidNumber and motoId are required" });
  }

  const time = ingestCrossingTime(crossingTime, "direct_crossing_ingest");

  const antenna = antennaId !== undefined ? Number(antennaId) : undefined;

  // Reader token or session must belong to the moto's club (see lib/ingestAuth).
  if (!(await authorizeIngest(req, res, await clubIdForMoto(motoId), "crossing", { motoId }))) return;
  {
    const gateClubId = await clubIdForMoto(motoId);
    const gate = gateClubId ? await gateTrackrRead(gateClubId, { tag: String(rfidNumber), source: req.body?.source, machineId: req.body?.machineId, where: req.body?.readerName ?? null }, { paired: ingestCallerIsAuthenticated(res) }) : { ok: true as const };
    if (!gate.ok) return res.status(gate.status).json({ ok: false, registry: true, error: gate.message, message: gate.message });
  }

  try {
    const result = await processCrossing({ rfidNumber, motoId: Number(motoId), crossingTime: time, readerId, antennaId: antenna });
    if (result.debounced) {
      // Burst duplicate — acknowledge silently so the reader doesn't retry
      return res.json({ ok: true, debounced: true });
    }
    return res.json({
      ok: true,
      crossingId: result.crossing!.id,
      lapNumber: result.lapNumber,
      lapTime: formatLapTime(result.lapTimeMs!),
      lapTimeMs: result.lapTimeMs,
    });
  } catch (err: any) {
    return res.status(409).json({ error: publicIngestError(err) });
  }
});

// ── Helper: find the single in-progress moto for an event ─────────────────────
async function getActiveMotoForEvent(eventId: number) {
  const rows = await db
    .select()
    .from(motosTable)
    .where(and(eq(motosTable.eventId, eventId), eq(motosTable.status, "in_progress")))
    .orderBy(desc(motosTable.startedAt))
    .limit(1);
  return rows[0] ?? null;
}

// ── Helper: find the in-progress moto across ALL events for a club ─────────────
// Used by the stable "facility endpoint" so hardware never needs reconfiguring.
async function getActiveMotoForClub(clubId: number) {
  // A forgotten in-progress moto, or one started before the running practice,
  // must not take the practice's reads (lib/liveSession.ts).
  const live = await liveMotoForClub(clubId);
  if (live) return live;
  if (await activePracticeForClub(clubId)) return null;
  // Enduro fallback: enduro tests have no Start button, so none may be in_progress
  // yet. Route a facility-endpoint crossing to the next scheduled test (lowest
  // motoNumber); _processCrossing activates it atomically inside the moto lock.
  const enduroRows = await db
    .select({ moto: motosTable })
    .from(motosTable)
    .innerJoin(eventsTable, eq(motosTable.eventId, eventsTable.id))
    .where(and(
      eq(eventsTable.clubId, clubId),
      // Only an event that's racing today: never a draft or future event's test.
      eq(eventsTable.status, "race_day"),
      eq(motosTable.status, "scheduled"),
      eq(motosTable.type, "enduro_test"),
    ))
    .orderBy(asc(motosTable.motoNumber))
    .limit(1);
  return enduroRows[0]?.moto ?? null;
}

/** The club's running practice session, if it started within the last 12 hours (lib/liveSession). */
function getActivePracticeSessionForClub(clubId: number) {
  return activePracticeForClub(clubId);
}

// POST /timing/active/crossing?clubId=N — stable "facility" endpoint
// ─────────────────────────────────────────────────────────────────────────────
// Configure your hardware ONCE with this URL + your club ID, then never touch
// it again.  The server automatically routes each crossing to whichever moto is
// currently in_progress for any of your club's events.
//
// Accepts ALL hardware payload formats:
//   • Generic:           { rfidNumber, crossingTime? }
//   • F2000 Active Transponder Timing: { transponder, passingTime? }
//   • Impinj R700:       { events: [{ type:"tagInventoryEvent", tagInventoryEvent:{epcHex,firstSeenTime} }] }
//   • Zebra FX7500:      { data: { tags: [{idHex, firstSeenTimestamp}] } } or { tags:[...] }
router.post("/timing/active/crossing", async (req, res) => {
  const clubId = Number(req.query.clubId);
  if (!clubId || isNaN(clubId)) {
    return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });
  }
  if (!(await authorizeIngest(req, res, clubId, "active_crossing"))) return;
  return handleFacilityCrossing(req, res, clubId);
});

// Shared by /timing/active/crossing?clubId= and the per-reader
// /timing/readers/:token/active/crossing (club taken from the token).
// Callers must authorize the request for clubId first.
export async function handleFacilityCrossing(req: Request, res: Response, clubId: number) {
  const body = req.body as any;

  // ── Impinj R700 native IoT Connector format ─────────────────────────────────
  if (Array.isArray(body?.events)) {
    const tagEvents = (body.events as any[])
      .filter((e: any) => e?.type === "tagInventoryEvent" && e?.tagInventoryEvent?.epcHex)
      .map((e: any) => e.tagInventoryEvent as { epcHex: string; antennaPort?: number; firstSeenTime?: string });

    if (tagEvents.length === 0) {
      return res.json({ ok: true, processed: 0, note: "No tagInventoryEvent entries in payload" });
    }
    for (const t of tagEvents) recordTagSeen(clubId, t.epcHex.toUpperCase());
    const moto = await getActiveMotoForClub(clubId);
    if (!moto) {
      const session = await getActivePracticeSessionForClub(clubId);
      if (!session) {
        return res.status(409).json({ error: "No moto in progress for this club", hint: "Start a moto from the Race Day tab first." });
      }
      const results: unknown[] = [];
      for (const tag of tagEvents) {
        const rfidNumber = tag.epcHex.toUpperCase();
        const crossingTime = ingestCrossingTime(tag.firstSeenTime, "active_ingest_impinj_practice");
        if (isNaN(crossingTime.getTime())) { results.push({ rfidNumber, error: "Invalid firstSeenTime" }); continue; }
        try {
          const r = await processPracticeCrossing(session, rfidNumber, crossingTime);
          results.push("skipped" in r ? { rfidNumber, skipped: true } : { rfidNumber, crossingId: r.crossing?.id });
        } catch (err: any) { results.push({ rfidNumber, error: publicIngestError(err) }); }
      }
      return res.json({ ok: true, processed: tagEvents.length, practiceSessionId: session.id, results });
    }
    const results: unknown[] = [];
    for (const tag of tagEvents) {
      const rfidNumber = tag.epcHex.toUpperCase();
      const crossingTime = ingestCrossingTime(tag.firstSeenTime, "active_ingest_impinj");
      if (isNaN(crossingTime.getTime())) { results.push({ rfidNumber, error: "Invalid firstSeenTime" }); continue; }
      try {
        const r = await processCrossing({ rfidNumber, motoId: moto.id, crossingTime, readerId: "impinj-r700", antennaId: tag.antennaPort });
        results.push(r.debounced ? { rfidNumber, debounced: true } : { rfidNumber, crossingId: r.crossing?.id, lapNumber: r.lapNumber, lapTimeMs: r.lapTimeMs });
      } catch (err: any) { results.push({ rfidNumber, error: publicIngestError(err) }); }
    }
    return res.json({ ok: true, processed: tagEvents.length, motoId: moto.id, results });
  }

  // ── Impinj R700 firmware 10.x IoT Device Interface format ───────────────────
  // Body is a top-level array: [{ timestamp, eventType: "tagInventory", tagInventoryEvent: { epc: "<base64url>", antennaPort } }]
  if (Array.isArray(body)) {
    const fw10Events = (body as any[]).filter(
      (e: any) => e?.eventType === "tagInventory" && e?.tagInventoryEvent?.epc,
    );
    // Empty poll (no tags in range) — return 200 instead of falling through
    if (fw10Events.length === 0) {
      return res.json({ ok: true, processed: 0, note: "No tags in range" });
    }
    const tagEvents = fw10Events.map((e: any) => ({
      epcHex: Buffer.from(e.tagInventoryEvent.epc.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("hex").toUpperCase(),
      antennaPort: e.tagInventoryEvent.antennaPort as number | undefined,
      // Prefer lastSeenTime (exact moment tag was read by antenna) over the
      // top-level event batch timestamp, with fallback to batch timestamp then server time.
      timestamp: (e.tagInventoryEvent.lastSeenTime ?? e.timestamp) as string | undefined,
    }));
    for (const t of tagEvents) recordTagSeen(clubId, t.epcHex);
    const moto = await getActiveMotoForClub(clubId);
    if (!moto) {
      const session = await getActivePracticeSessionForClub(clubId);
      if (!session) {
        return res.status(409).json({ error: "No moto in progress for this club", hint: "Start a moto from the Race Day tab first." });
      }
      const results: unknown[] = [];
      for (const tag of tagEvents) {
        const crossingTime = ingestCrossingTime(tag.timestamp, "active_ingest_tag_practice");
        try {
          const r = await processPracticeCrossing(session, tag.epcHex, crossingTime);
          const outcome = "skipped" in r ? `skipped(${r.reason})` : `recorded(crossing=${r.crossing?.id})`;
          req.log.info({ epc: tag.epcHex, outcome, crossingTime }, "practice crossing");
          results.push("skipped" in r ? { rfidNumber: tag.epcHex, skipped: true, reason: r.reason } : { rfidNumber: tag.epcHex, crossingId: r.crossing?.id });
        } catch (err: any) { results.push({ rfidNumber: tag.epcHex, error: publicIngestError(err) }); }
      }
      return res.json({ ok: true, processed: tagEvents.length, practiceSessionId: session.id, results });
    }
    const results: unknown[] = [];
    for (const tag of tagEvents) {
      const crossingTime = ingestCrossingTime(tag.timestamp, "active_ingest_tag");
      try {
        const r = await processCrossing({ rfidNumber: tag.epcHex, motoId: moto.id, crossingTime, readerId: "impinj-r700-fw10", antennaId: tag.antennaPort });
        results.push(r.debounced ? { rfidNumber: tag.epcHex, debounced: true } : { rfidNumber: tag.epcHex, crossingId: r.crossing?.id, lapNumber: r.lapNumber, lapTimeMs: r.lapTimeMs });
      } catch (err: any) { results.push({ rfidNumber: tag.epcHex, error: publicIngestError(err) }); }
    }
    return res.json({ ok: true, processed: tagEvents.length, motoId: moto.id, results });
  }

  // ── Zebra FX7500 format ─────────────────────────────────────────────────────
  const zebraTags: any[] = Array.isArray(body?.data?.tags) ? body.data.tags
    : Array.isArray(body?.tags) ? body.tags : [];
  if (zebraTags.length > 0) {
    const moto = await getActiveMotoForClub(clubId);
    if (!moto) {
      const session = await getActivePracticeSessionForClub(clubId);
      if (!session) {
        return res.status(409).json({ error: "No moto in progress for this club", hint: "Start a moto from the Race Day tab first." });
      }
      const results: unknown[] = [];
      for (const tag of zebraTags) {
        const rfidNumber = ((tag.idHex || tag.epc) as string | undefined ?? "").toUpperCase();
        if (!rfidNumber) { results.push({ error: "Tag missing idHex/epc field" }); continue; }
        const crossingTime = ingestCrossingTime(tag.firstSeenTimestamp, "active_ingest_zebra_practice");
        try {
          const r = await processPracticeCrossing(session, rfidNumber, crossingTime);
          results.push("skipped" in r ? { rfidNumber, skipped: true } : { rfidNumber, crossingId: r.crossing?.id });
        } catch (err: any) { results.push({ rfidNumber, error: publicIngestError(err) }); }
      }
      return res.json({ ok: true, processed: zebraTags.length, practiceSessionId: session.id, results });
    }
    const results: unknown[] = [];
    for (const tag of zebraTags) {
      const rfidNumber = ((tag.idHex || tag.epc) as string | undefined ?? "").toUpperCase();
      if (!rfidNumber) { results.push({ error: "Tag missing idHex/epc field" }); continue; }
      const crossingTime = ingestCrossingTime(tag.firstSeenTimestamp, "active_ingest_zebra");
      try {
        const r = await processCrossing({ rfidNumber, motoId: moto.id, crossingTime, readerId: "zebra-fx7500", antennaId: tag.antennaPort });
        results.push(r.debounced ? { rfidNumber, debounced: true } : { rfidNumber, crossingId: r.crossing?.id, lapNumber: r.lapNumber, lapTimeMs: r.lapTimeMs });
      } catch (err: any) { results.push({ rfidNumber, error: publicIngestError(err) }); }
    }
    return res.json({ ok: true, processed: zebraTags.length, motoId: moto.id, results });
  }

// ── Generic / Active Transponder Timing format ─────────────────────────────
  const rfidNumber: string | undefined =
    body?.rfidNumber ?? body?.transponder ?? body?.transponderId ?? body?.id;
  if (!rfidNumber) {
    return res.status(400).json({
      error: "Cannot extract tag/transponder ID — expected rfidNumber, transponder, transponderId, Impinj events[], or Zebra tags[]",
    });
  }
  const rawTime: string | undefined =
    body?.crossingTime ?? body?.passingTime ?? body?.timestamp ?? body?.passTime;
  const crossingTime = ingestDirectActiveCrossingTime(rawTime, body, "active_ingest_generic");
  recordTagSeen(clubId, String(rfidNumber).toUpperCase());

  // RM TrackR registry: an RM TrackR read needs a registered reader and
  // transponder. Checked before any rider lookup; refused reads aren't stored.
  const ingestReader = res.locals.ingestReader as { type?: "rfid" | "active_transponder"; name?: string } | undefined;
  const gate = await gateTrackrRead(clubId, {
    tag: String(rfidNumber), source: body?.source, machineId: body?.machineId,
    readerType: ingestReader?.type ?? null, where: ingestReader?.name ?? body?.readerName ?? null,
  }, { paired: !!ingestReader || ingestCallerIsAuthenticated(res) });
  if (!gate.ok) return res.status(gate.status).json({ ok: false, registry: true, error: gate.message, message: gate.message });

  const moto = await getActiveMotoForClub(clubId);
  if (!moto) {
    const session = await getActivePracticeSessionForClub(clubId);
    if (!session) {
      return res.status(409).json({ error: "No moto in progress for this club", hint: "Start a moto from the Race Day tab first." });
    }
    try {
      const r = await processPracticeCrossing(session, String(rfidNumber), crossingTime);
      const outcome = "skipped" in r ? `skipped(${r.reason})` : `recorded(crossing=${r.crossing?.id})`;
      req.log.info({ epc: String(rfidNumber), outcome, crossingTime }, "practice crossing");
      if ("skipped" in r) return res.json({ ok: true, skipped: true, reason: r.reason, practiceSessionId: session.id });
      return res.json({ ok: true, practiceSessionId: session.id, crossingId: r.crossing?.id });
    } catch (err: any) {
      return res.status(409).json({ error: publicIngestError(err) });
    }
  }
  const readerId: string = body?.loopId ?? body?.readerId ?? body?.readername ?? "rfid";

  try {
    const result = await processCrossing({ rfidNumber: String(rfidNumber), motoId: moto.id, crossingTime, readerId, readerReceivedAt: body?.readerReceivedAt });
    if (result.debounced) return res.json({ ok: true, debounced: true, motoId: moto.id });
    return res.json({
      ok: true, motoId: moto.id,
      crossingId: result.crossing?.id,
      lapNumber: result.lapNumber,
      lapTime: result.lapTimeMs != null ? formatLapTime(result.lapTimeMs) : null,
      lapTimeMs: result.lapTimeMs,
    });
  } catch (err: any) {
    return res.status(409).json({ error: publicIngestError(err) });
  }
}

// POST /timing/ping?clubId=N — connectivity test, no moto or session required
// Accepts any tag format; just confirms the server received it.
// Used by the Reader Setup page so organizers can test without starting a moto.
router.post("/timing/ping", async (req, res) => {
  const clubId = Number(req.query.clubId);
  if (!clubId || isNaN(clubId)) {
    return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });
  }
  if (!(await authorizeIngest(req, res, clubId, "ping"))) return;
  return handlePing(req, res, clubId);
});

// Shared by /timing/ping?clubId= and /timing/readers/:token/ping.
export function handlePing(req: Request, res: Response, clubId: number) {
  const body = req.body as any;

  // Impinj R700 firmware 10.x — top-level array with base64url epc
  if (Array.isArray(body)) {
    const fw10 = (body as any[]).find((e: any) => e?.eventType === "tagInventory" && e?.tagInventoryEvent?.epc);
    if (fw10) {
      const epcHex = Buffer.from(fw10.tagInventoryEvent.epc.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("hex").toUpperCase();
      return res.json({ ok: true, received: epcHex, clubId });
    }
    return res.json({ ok: true, received: "(fw10 array — no tagInventory events)", clubId });
  }

  // Impinj R700 IoT Connector format (older firmware)
  if (Array.isArray(body?.events)) {
    const tag = (body.events as any[]).find(
      (e: any) => e?.type === "tagInventoryEvent" && e?.tagInventoryEvent?.epcHex,
    );
    const rfidNumber = tag?.tagInventoryEvent?.epcHex?.toUpperCase() ?? null;
    return res.json({ ok: true, received: rfidNumber ?? "(impinj payload)", clubId });
  }

  // Zebra FX7500 format
  const zebraTags: any[] = Array.isArray(body?.data?.tags) ? body.data.tags
    : Array.isArray(body?.tags) ? body.tags : [];
  if (zebraTags.length > 0) {
    const rfidNumber = ((zebraTags[0]?.idHex || zebraTags[0]?.epc) as string | undefined ?? "").toUpperCase();
    return res.json({ ok: true, received: rfidNumber || "(zebra payload)", clubId });
  }

  // Generic active-transponder payload
  const rfidNumber: string | undefined =
    body?.rfidNumber ?? body?.transponder ?? body?.transponderId ?? body?.id;
  if (!rfidNumber) {
    return res.status(400).json({ error: "Cannot find tag/transponder ID in payload" });
  }

  return res.json({ ok: true, received: String(rfidNumber), clubId });
}

// POST /timing/impinj-crossing?eventId=N — Impinj R700 native IoT Connector format
// Body: { events: [{ type: "tagInventoryEvent", tagInventoryEvent: { epcHex, antennaPort, firstSeenTime } }] }
router.post("/timing/impinj-crossing", async (req, res) => {
  const eventId = Number(req.query.eventId);
  if (!eventId || isNaN(eventId)) {
    return res.status(400).json({ error: "eventId query param is required" });
  }

  if (!(await authorizeIngest(req, res, await clubIdForEvent(eventId), "impinj_crossing", { eventId }))) return;

  const body = req.body as { events?: unknown[] };
  const events = Array.isArray(body.events) ? body.events : [];

  const tagEvents = events
    .filter((e: any) => e?.type === "tagInventoryEvent" && e?.tagInventoryEvent?.epcHex)
    .map((e: any) => e.tagInventoryEvent as { epcHex: string; antennaPort?: number; firstSeenTime?: string });

  if (tagEvents.length === 0) {
    return res.json({ ok: true, processed: 0, note: "No tagInventoryEvent entries in payload" });
  }

  const moto = await getActiveMotoForEvent(eventId);
  if (!moto) {
    return res.status(409).json({ error: "No moto currently in progress for this event" });
  }

  const results: unknown[] = [];
  for (const tag of tagEvents) {
    const rfidNumber = tag.epcHex.toUpperCase();
    const crossingTime = ingestCrossingTime(tag.firstSeenTime, "legacy_impinj_ingest");
    if (isNaN(crossingTime.getTime())) {
      results.push({ rfidNumber, error: "Invalid firstSeenTime" });
      continue;
    }
    try {
      const result = await processCrossing({
        rfidNumber,
        motoId: moto.id,
        crossingTime,
        readerId: "impinj-r700",
        antennaId: tag.antennaPort,
      });
      if (result.debounced) {
        results.push({ rfidNumber, debounced: true });
      } else {
        results.push({ rfidNumber, crossingId: result.crossing?.id, lapNumber: result.lapNumber, lapTimeMs: result.lapTimeMs });
      }
    } catch (err: any) {
      results.push({ rfidNumber, error: publicIngestError(err) });
    }
  }

  return res.json({ ok: true, processed: tagEvents.length, motoId: moto.id, results });
});

// POST /timing/zebra-crossing?eventId=N — Zebra FX7500 IoT Connector format
// Body: { data: { type: "RFID", tags: [{ idHex, antennaPort, firstSeenTimestamp }] } }
//   or: { tags: [...] } (some firmware versions omit the data wrapper)
router.post("/timing/zebra-crossing", async (req, res) => {
  const eventId = Number(req.query.eventId);
  if (!eventId || isNaN(eventId)) {
    return res.status(400).json({ error: "eventId query param is required" });
  }

  if (!(await authorizeIngest(req, res, await clubIdForEvent(eventId), "zebra_crossing", { eventId }))) return;

  const body = req.body as any;
  const tags: any[] = Array.isArray(body?.data?.tags)
    ? body.data.tags
    : Array.isArray(body?.tags)
    ? body.tags
    : [];

  if (tags.length === 0) {
    return res.json({ ok: true, processed: 0, note: "No tags in payload" });
  }

  const moto = await getActiveMotoForEvent(eventId);
  if (!moto) {
    return res.status(409).json({ error: "No moto currently in progress for this event" });
  }

  const results: unknown[] = [];
  for (const tag of tags) {
    const rfidNumber = ((tag.idHex || tag.epc) as string | undefined ?? "").toUpperCase();
    if (!rfidNumber) {
      results.push({ error: "Tag missing idHex/epc field" });
      continue;
    }
    const crossingTime = ingestCrossingTime(tag.firstSeenTimestamp, "legacy_zebra_ingest");
    if (isNaN(crossingTime.getTime())) {
      results.push({ rfidNumber, error: "Invalid firstSeenTimestamp" });
      continue;
    }
    try {
      const result = await processCrossing({
        rfidNumber,
        motoId: moto.id,
        crossingTime,
        readerId: "zebra-fx7500",
        antennaId: tag.antennaPort,
      });
      if (result.debounced) {
        results.push({ rfidNumber, debounced: true });
      } else {
        results.push({ rfidNumber, crossingId: result.crossing?.id, lapNumber: result.lapNumber, lapTimeMs: result.lapTimeMs });
      }
    } catch (err: any) {
      results.push({ rfidNumber, error: publicIngestError(err) });
    }
  }

  return res.json({ ok: true, processed: tags.length, motoId: moto.id, results });
});

// POST /timing/manual-crossing — record a lap for a rider by riderId (no RFID required)
router.post("/timing/manual-crossing", async (req, res) => {
  try {
    const session = req.session as any;
    if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

    const { riderId, motoId } = req.body;
    if (!riderId || !motoId) return res.status(400).json({ error: "Pick a rider and a moto." });

    const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, Number(motoId)));
    if (!moto) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });

    const [sessionUser] = await db
      .select({ clubId: usersTable.clubId, role: usersTable.role })
      .from(usersTable)
      .where(eq(usersTable.id, session.userId));
    if (!sessionUser) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

    if (sessionUser.role !== "super_admin") {
      const [event] = await db
        .select({ clubId: eventsTable.clubId })
        .from(eventsTable)
        .where(eq(eventsTable.id, moto.eventId));
      if (!event || event.clubId !== sessionUser.clubId) {
        return res.status(403).json({ error: "This event belongs to another club. Open one of your club's events instead." });
      }
      // The lap is credited to riderId: it must be one of this club's riders.
      if (!(await riderTiedToClub(riderId, event.clubId))) {
        return res.status(403).json({ error: RIDER_NOT_IN_CLUB_ERROR });
      }
    }

    // Use the rider's assigned RFID if available, so manual and hardware crossings share one sequence
    const assignments = await db
      .select({ rfidNumber: rfidAssignmentsTable.rfidNumber })
      .from(rfidAssignmentsTable)
      .where(and(eq(rfidAssignmentsTable.riderId, Number(riderId)), eq(rfidAssignmentsTable.eventId, moto.eventId)));

    const rfidNumber = assignments[0]?.rfidNumber ?? `MANUAL-${riderId}`;

    const result = await processCrossing({
      rfidNumber,
      motoId: Number(motoId),
      crossingTime: new Date(),
      readerId: "MANUAL",
      bypassDebounce: true,
      overrideRiderId: Number(riderId),
      readerReceivedAt: undefined,
    });
    return res.json({
      ok: true,
      crossingId: result.crossing?.id ?? null,
      lapNumber: result.lapNumber,
      lapTime: result.lapTimeMs != null ? formatLapTime(result.lapTimeMs) : null,
      lapTimeMs: result.lapTimeMs,
      enduroAction: (result as any).enduroAction ?? null,
      elapsedMs: (result as any).elapsedMs ?? null,
      elapsed: (result as any).elapsedMs != null ? formatLapTime((result as any).elapsedMs) : null,
    });
  } catch (err: any) {
    const status = typeof err.status === "number" ? err.status : err instanceof EnduroCrossingRejected ? 409 : 500;
    // Never pass database or library text to the timing screen.
    return res.status(status).json({
      error: status >= 500 || !err?.message
        ? "Couldn't save that lap. Try again in a moment."
        : err.message,
    });
  }
});

export default router;
