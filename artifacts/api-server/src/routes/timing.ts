import { scoreMotoPoints } from "../services/scoring/points";
import { withMotoLock } from "../services/timing/motoLock";
import { announcerSpeechLimit } from "../lib/routeLimits";
import { gateTrackrRead } from "../lib/trackrRegistry";
import { Router } from "express";
import { activePracticeForClub, liveMotoForClub } from "../lib/liveSession";
import { db } from "@workspace/db";
import {
  lapCrossingsTable,
  splitCrossingsTable,
  motosTable,
  raceResultsTable,
  rfidAssignmentsTable,
  ridersTable,
  eventsTable,
  usersTable,
} from "@workspace/db";
import { rerankEnduroTest } from "../lib/scoring/enduro";
import { pairEnduroRuns } from "../lib/enduroOverall";
import { logger } from "../lib/logger";
import { eq, and, asc, desc, isNotNull, sql, inArray } from "drizzle-orm";
import type { Request, Response } from "express";
import { authorizeIngest, clubIdForEvent, clubIdForMoto, ingestCallerIsAuthenticated } from "../lib/ingestAuth";
import { riderTiedToClub, RIDER_NOT_IN_CLUB_ERROR } from "../lib/clubRiderAccess";
import { callerOwnsClub } from "../middleware/accessControl";
import { textToSpeech } from "@workspace/integrations-openai-ai-server/audio";
import { processPracticeCrossing } from "./practice";
import { planSplitRefile } from "@workspace/race-day-engine/sectors";
import { formatLapTime } from "@workspace/race-day-engine/leaderboard";
import { recordTagSeen } from "../lib/recentTags";
import { canonicalizeCrossingTimestamp, directActiveCrossingTime } from "../lib/crossingTimestamp";
import {
  buildAnnouncementScript as buildRaceAnnouncementScript,
  type AnnouncerEntry,
  type AnnouncerPositionChange,
} from "../lib/announcerScript";
import { getStaffClubId } from "../middleware/staffClub";
import { sseSubscribe, sseUnsubscribe, sseBroadcast, announcerSubscribe, announcerUnsubscribe, rmonitorSubscribe, rmonitorUnsubscribe, rmonitorClientCount } from "../services/timing/liveFeeds";
import { buildLeaderboard } from "../services/timing/leaderboard";
import { buildRMonitorLines } from "../services/timing/rmonitor";
import { announcerAudio, getAnnouncerState, activeAnnouncement, ANNOUNCER_VOICE_INSTRUCTIONS, buildStartScript, buildAnnouncementScript, updateSharedAnnouncer, startSharedAnnouncer, publishTimingSnapshot, resetSharedAnnouncer } from "../services/timing/announcer";
import { rescoreRiderInMoto, completeMotoNow, completeTimedMotoIfFinished, resolveCrossingRider, EnduroCrossingRejected, publicIngestError, rescoreEnduroRider, _processCrossing, processCrossing, RiderMotoFinishedError, motoForRider } from "../services/timing/crossings";

const router = Router();

function ingestCrossingTime(value: unknown, source: string): Date {
  const receivedAt = new Date();
  return canonicalizeCrossingTimestamp(value ?? receivedAt, receivedAt, { source });
}

function ingestDirectActiveCrossingTime(value: unknown, body: Record<string, unknown>, source: string): Date {
  return directActiveCrossingTime(value, body, source);
}

async function checkMotoClubAccess(motoId: number, staffCId: number | null): Promise<boolean> {
  if (staffCId === null) return true;
  const [moto] = await db.select({ eventId: motosTable.eventId }).from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) return false;
  const [event] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, moto.eventId));
  return !!event && event.clubId === staffCId;
}

async function checkEventClubAccess(eventId: number, staffCId: number | null): Promise<boolean> {
  if (staffCId === null) return true;
  const [event] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, eventId));
  return !!event && event.clubId === staffCId;
}


// ── Re-exports ─────────────────────────────────────────────────────────────────
// The timing services live in services/timing/ (Phase F split). This file keeps
// the routes and re-exports what it exported before, so importers are unchanged.
//   liveFeeds   SSE client registries (leaderboard, announcer, RMonitor) and broadcasts
//   leaderboard live leaderboard snapshot
//   rmonitor    RMonitor protocol lines
//   announcer   shared announcer state, scripts and speech
//   crossings   crossing processing inside the per-moto lock (motoLock)
export { formatLapTime };
export { withMotoLock };
export { sseBroadcast, rmonitorClientCount };
export { buildLeaderboard };
export { buildAnnouncementScript, updateSharedAnnouncer, startSharedAnnouncer, publishTimingSnapshot, resetSharedAnnouncer };
export { rescoreRiderInMoto, completeMotoNow, completeTimedMotoIfFinished, resolveCrossingRider, EnduroCrossingRejected, publicIngestError, rescoreEnduroRider, processCrossing, RiderMotoFinishedError, motoForRider };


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

// GET /timing/live/:motoId — SSE stream for live leaderboard
router.get("/timing/live/:motoId", async (req, res) => {
  const motoId = Number(req.params.motoId);
  const staffCId = getStaffClubId(res);
  if (!await checkMotoClubAccess(motoId, staffCId)) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  const sock = (req as any).socket;
  sock?.setNoDelay?.(true);
  sock?.setTimeout?.(0);
  sock?.setKeepAlive?.(true, 1_000);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("X-Accel-Buffering", "no");
  (res as any).flushHeaders?.();

  // Serialize the baseline/subscription handoff with crossing ingestion. A
  // crossing is therefore either represented in this historical baseline or
  // delivered live after subscription, never both and never neither.
  await withMotoLock(motoId, async () => {
    const snapshot = await buildLeaderboard(motoId);
    if (snapshot) {
      (res as any).write(`data: ${JSON.stringify(snapshot)}\n\n`);
    } else {
      (res as any).write(`data: ${JSON.stringify({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." })}\n\n`);
    }
    sseSubscribe(motoId, res);
  });

  // Heartbeat every 20s to prevent proxy timeouts
  const heartbeat = setInterval(() => {
    try {
      (res as any).write(": heartbeat\n\n");
    } catch {
      clearInterval(heartbeat);
    }
  }, 20_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    sseUnsubscribe(motoId, res);
  });

  return;
});

router.get("/timing/announcer-live/:motoId", async (req, res) => {
  const motoId = Number(req.params.motoId);
  const staffCId = getStaffClubId(res);
  if (!await checkMotoClubAccess(motoId, staffCId)) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("Access-Control-Allow-Origin", "*");
  (res as any).flushHeaders?.();

  const state = getAnnouncerState(motoId);
  const [persisted] = await db
    .select({ sequence: motosTable.announcerSequence })
    .from(motosTable)
    .where(eq(motosTable.id, motoId));
  state.sequence = Math.max(state.sequence, persisted?.sequence ?? 0);
  (res as any).write(`data: ${JSON.stringify({
    type: "announcement-state",
    announcement: activeAnnouncement(state),
    sequence: state.sequence,
  })}\n\n`);
  announcerSubscribe(motoId, res);

  const heartbeat = setInterval(() => {
    try {
      (res as any).write(": heartbeat\n\n");
    } catch {
      clearInterval(heartbeat);
    }
  }, 20_000);
  req.on("close", () => {
    clearInterval(heartbeat);
    announcerUnsubscribe(motoId, res);
  });
  return;
});

router.get("/timing/announcer-audio/:eventId", (req, res) => {
  const audio = announcerAudio.get(req.params.eventId);
  if (!audio) return res.status(404).json({ error: "Announcement audio expired" });
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "public, max-age=300, immutable");
  return res.send(audio.buffer);
});

// GET /timing/crossings/:motoId — all raw crossings (debug / replay)
// Public route (live timing views). Transponder/RFID numbers are shown only to the
// owning club's organizers/staff (and super admins): everyone else, signed out or
// another club, gets the laps and names without the tag numbers.
router.get("/timing/crossings/:motoId", async (req, res) => {
  const motoId = Number(req.params.motoId);
  const staffCId = getStaffClubId(res);
  if (!await checkMotoClubAccess(motoId, staffCId)) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  const showTagNumbers = callerOwnsClub(res, await clubIdForMoto(motoId));
  const crossings = await db
    .select({
      id: lapCrossingsTable.id,
      rfidNumber: lapCrossingsTable.rfidNumber,
      riderId: lapCrossingsTable.riderId,
      eventId: lapCrossingsTable.eventId,
      crossingTime: lapCrossingsTable.crossingTime,
      lapNumber: lapCrossingsTable.lapNumber,
      lapTimeMs: lapCrossingsTable.lapTimeMs,
      readerId: lapCrossingsTable.readerId,
      firstName: ridersTable.firstName,
      lastName: ridersTable.lastName,
    })
    .from(lapCrossingsTable)
    .leftJoin(ridersTable, eq(lapCrossingsTable.riderId, ridersTable.id))
    .where(eq(lapCrossingsTable.motoId, motoId))
    .orderBy(asc(lapCrossingsTable.crossingTime));

  // Fallback: crossings recorded before the RFID assignment existed have riderId=null
  // and therefore miss the join above. Look them up via rfid_assignments so the feed
  // always shows a name when the rider is registered for this event.
  const nameByRfid = new Map<string, { firstName: string | null; lastName: string | null }>();
  const unnamedRfids = [...new Set(crossings.filter(c => !c.firstName).map(c => c.rfidNumber))];
  if (unnamedRfids.length > 0) {
    const eventId = crossings.find(c => !c.firstName)!.eventId;
    const assignments = await db
      .select({
        rfidNumber: rfidAssignmentsTable.rfidNumber,
        firstName: ridersTable.firstName,
        lastName: ridersTable.lastName,
      })
      .from(rfidAssignmentsTable)
      .leftJoin(ridersTable, eq(rfidAssignmentsTable.riderId, ridersTable.id))
      .where(and(
        eq(rfidAssignmentsTable.eventId, eventId),
        inArray(rfidAssignmentsTable.rfidNumber, unnamedRfids),
      ));
    for (const a of assignments) nameByRfid.set(a.rfidNumber, { firstName: a.firstName, lastName: a.lastName });
  }

  return res.json(
    crossings.map((c) => {
      const firstName = c.firstName ?? nameByRfid.get(c.rfidNumber)?.firstName ?? null;
      const lastName = c.lastName ?? nameByRfid.get(c.rfidNumber)?.lastName ?? null;
      return {
        id: c.id,
        rfidNumber: showTagNumbers ? c.rfidNumber : null,
        riderId: c.riderId,
        crossingTime: c.crossingTime.toISOString(),
        lapNumber: c.lapNumber,
        lapTimeMs: c.lapTimeMs,
        readerId: c.readerId,
        riderName: firstName ? `${firstName} ${lastName}` : null,
        lapTime: c.lapTimeMs ? formatLapTime(c.lapTimeMs) : null,
      };
    })
  );
});

// DELETE /timing/crossings/:crossingId — remove a phantom/bad crossing and recalculate results
router.delete("/timing/crossings/:crossingId", async (req, res) => {
  // ── Auth: must be a logged-in organizer ──────────────────────────────────
  const session = req.session as any;
  if (!session?.userId) {
    return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  }

  const crossingId = Number(req.params.crossingId);
  if (!crossingId || isNaN(crossingId)) {
    return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  }

  // Load the crossing to delete
  const [crossing] = await db
    .select()
    .from(lapCrossingsTable)
    .where(eq(lapCrossingsTable.id, crossingId));

  if (!crossing) {
    return res.status(404).json({ error: "This lap couldn't be found. It may have been deleted. Refresh the page." });
  }

  const { motoId, rfidNumber, riderId } = crossing;

  // Load the moto (need startedAt for lap time recalculation)
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });

  // ── Ownership check: session user must belong to the same club as the event ──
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
  }

  // Motocross: rebuild the rider's laps from everything left (every tag and
  // manual entry), inside the moto's lock so a lap arriving now can't interleave.
  if (moto.type !== "enduro_test") {
    await withMotoLock(motoId, () => db.transaction(async (tx) => {
      await tx.delete(lapCrossingsTable).where(eq(lapCrossingsTable.id, crossingId));
      const remaining = await tx
        .select()
        .from(lapCrossingsTable)
        .where(and(
          eq(lapCrossingsTable.motoId, motoId),
          riderId ? eq(lapCrossingsTable.riderId, riderId) : eq(lapCrossingsTable.rfidNumber, rfidNumber),
        ));
      // Split reads are filed under the lap in progress; refile them for the new
      // numbering (race-day engine planSplitRefile).
      const splits = await tx.select({ id: splitCrossingsTable.id, splitSequence: splitCrossingsTable.splitSequence, crossingTime: splitCrossingsTable.crossingTime })
        .from(splitCrossingsTable)
        .where(and(eq(splitCrossingsTable.motoId, motoId), eq(splitCrossingsTable.rfidNumber, rfidNumber)))
        .orderBy(asc(splitCrossingsTable.crossingTime), asc(splitCrossingsTable.id));
      const plan = planSplitRefile(remaining.map(c => new Date(c.crossingTime)), splits.map(s => ({ ...s, crossingTime: new Date(s.crossingTime) })));
      for (const id of plan.remove) await tx.delete(splitCrossingsTable).where(eq(splitCrossingsTable.id, id));
      for (const { id } of plan.keep) await tx.update(splitCrossingsTable).set({ lapNumber: -id }).where(eq(splitCrossingsTable.id, id));
      for (const { id, lapNumber } of plan.keep) await tx.update(splitCrossingsTable).set({ lapNumber }).where(eq(splitCrossingsTable.id, id));

      // Rebuilds the laps; a rider with no laps left loses their result before places are worked out.
      await rescoreRiderInMoto(moto, riderId, rfidNumber, undefined, tx);
    }));
  } else {
    // Enduro: rebuild the rider's runs as start/finish pairs (by rider, not tag,
    // so RFID and manual reads stay one sequence) inside the moto's lock, then
    // re-rank the test per class.
    await withMotoLock(motoId, () => db.transaction(async (tx) => {
      await tx.delete(lapCrossingsTable).where(eq(lapCrossingsTable.id, crossingId));
      if (riderId) await rescoreEnduroRider(moto, riderId, tx);
      await rerankEnduroTest(motoId, undefined, tx);
    }));
  }

  // A lap removed after the race finished changes the finishing order: the
  // points follow it (a running race is scored when it finishes).
  if (moto.status === "completed" && moto.type !== "practice") {
    await scoreMotoPoints(motoId).catch(() => {});
  }

  // Broadcast updated leaderboard (outside transaction — read-only)
  // Include correction: true so live viewers know a crossing was removed
  const snapshot = await buildLeaderboard(motoId);
  if (snapshot) sseBroadcast(motoId, { ...snapshot, correction: true });

  return res.json({ ok: true });
});

// GET /motos/:motoId/open-runs — enduro riders currently on course (a start
// read with no finish yet). Organizer only (default-deny), club-checked.
router.get("/motos/:motoId/open-runs", async (req, res) => {
  const motoId = Number(req.params.motoId);
  if (!Number.isInteger(motoId) || motoId <= 0) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  if (!await checkMotoClubAccess(motoId, getStaffClubId(res))) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });
  if (moto.type !== "enduro_test") return res.json([]);
  const rows = await db
    .select({
      id: lapCrossingsTable.id,
      riderId: lapCrossingsTable.riderId,
      crossingTime: lapCrossingsTable.crossingTime,
      firstName: ridersTable.firstName,
      lastName: ridersTable.lastName,
    })
    .from(lapCrossingsTable)
    .leftJoin(ridersTable, eq(lapCrossingsTable.riderId, ridersTable.id))
    .where(and(eq(lapCrossingsTable.motoId, motoId), isNotNull(lapCrossingsTable.riderId)))
    .orderBy(asc(lapCrossingsTable.id));
  const byRider = new Map<number, typeof rows>();
  for (const r of rows) {
    const list = byRider.get(r.riderId!) ?? [];
    list.push(r);
    byRider.set(r.riderId!, list);
  }
  const results = await db
    .select({ riderId: raceResultsTable.riderId, bibNumber: raceResultsTable.bibNumber })
    .from(raceResultsTable)
    .where(eq(raceResultsTable.motoId, motoId));
  const bibs = new Map(results.map((r) => [r.riderId, r.bibNumber]));
  const now = Date.now();
  const open = [...byRider.entries()]
    .map(([riderId, list]) => ({ riderId, list, run: pairEnduroRuns(list) }))
    .filter((x) => x.run.open != null)
    .map(({ riderId, list, run }) => ({
      riderId,
      riderName: [list[0].firstName, list[0].lastName].filter(Boolean).join(" ") || `Rider #${riderId}`,
      bibNumber: bibs.get(riderId) ?? null,
      runNumber: run.runs.length + 1,
      startCrossingId: run.open!.id,
      startedAt: new Date(run.open!.crossingTime).toISOString(),
    }))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return res.json(open);
});

// POST /motos/:motoId/riders/:riderId/close-run — void a rider's open start on
// an enduro test (missed finish read), so their next read starts a fresh run.
// Organizer only (default-deny), club-checked; runs inside the moto lock.
router.post("/motos/:motoId/riders/:riderId/close-run", async (req, res) => {
  const motoId = Number(req.params.motoId);
  const riderId = Number(req.params.riderId);
  if (!Number.isInteger(motoId) || motoId <= 0 || !Number.isInteger(riderId) || riderId <= 0) {
    return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  }
  if (!await checkMotoClubAccess(motoId, getStaffClubId(res))) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });
  if (moto.type !== "enduro_test") return res.status(400).json({ error: "Only enduro tests have open runs" });

  const voided = await withMotoLock(motoId, () => db.transaction(async (tx) => {
    const crossings = await tx
      .select()
      .from(lapCrossingsTable)
      .where(and(eq(lapCrossingsTable.motoId, motoId), eq(lapCrossingsTable.riderId, riderId)))
      .orderBy(asc(lapCrossingsTable.id));
    const { open } = pairEnduroRuns(crossings);
    if (!open) return null;
    await tx.delete(lapCrossingsTable).where(eq(lapCrossingsTable.id, open.id));
    await rescoreEnduroRider(moto, riderId, tx);
    await rerankEnduroTest(motoId, undefined, tx);
    return open;
  }));
  if (!voided) return res.status(409).json({ error: "This rider has no open run on this test" });
  logger.info({ motoId, riderId, crossingId: voided.id, startedAt: voided.crossingTime }, "enduro open start voided by organizer");

  const snapshot = await buildLeaderboard(motoId);
  if (snapshot) sseBroadcast(motoId, { ...snapshot, correction: true });
  return res.json({ ok: true, voidedCrossingId: voided.id, startedAt: new Date(voided.crossingTime).toISOString() });
});

// GET /timing/leaderboard/:motoId — snapshot (polling fallback)
router.get("/timing/leaderboard/:motoId", async (req, res) => {
  const motoId = Number(req.params.motoId);
  const staffCId = getStaffClubId(res);
  if (!await checkMotoClubAccess(motoId, staffCId)) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  const snapshot = await buildLeaderboard(motoId);
  if (!snapshot) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });
  return res.json(snapshot);
});

// ── RMonitor live feed (SSE) — consumed by rfid_bridge.py --rmonitor ──────────
// Each SSE event carries a JSON payload: { lines: string[] }
// Lines are raw RMonitor protocol strings WITHOUT \r\n (bridge adds them on TCP send).
router.get("/timing/rmonitor-feed", async (req, res) => {
  const eventId = Number(req.query.eventId);
  if (!eventId || isNaN(eventId)) {
    return res.status(400).json({ error: "Choose an event first." });
  }
  const staffCId = getStaffClubId(res);
  if (!await checkEventClubAccess(eventId, staffCId)) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("Access-Control-Allow-Origin", "*");
  (res as any).flushHeaders?.();

  // Send initial snapshot so the bridge can greet newly-connected TCP clients
  const activeMoto = await db
    .select()
    .from(motosTable)
    .where(and(eq(motosTable.eventId, eventId), eq(motosTable.status, "in_progress")))
    .limit(1);

  if (activeMoto[0]) {
    const snap = await buildLeaderboard(activeMoto[0].id);
    if (snap) {
      const lines = buildRMonitorLines(snap);
      (res as any).write(`data: ${JSON.stringify({ lines, snapshot: true })}\n\n`);
    }
  }

  rmonitorSubscribe(eventId, res);

  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      const hh = String(now.getHours()).padStart(2, "0");
      const mm = String(now.getMinutes()).padStart(2, "0");
      const ss = String(now.getSeconds()).padStart(2, "0");
      const heartLine = `$E,"DATE","${now.toLocaleDateString("en-US")}","${hh}:${mm}:${ss}"`;
      (res as any).write(`data: ${JSON.stringify({ lines: [heartLine], heartbeat: true })}\n\n`);
    } catch {
      clearInterval(heartbeat);
    }
  }, 20_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    rmonitorUnsubscribe(eventId, res);
  });

  return;
});

// ── RMonitor snapshot — returns full initial state as array of protocol lines ──
// Called by the bridge on new TCP client connect to pre-load state.
router.get("/timing/rmonitor-snapshot", async (req, res) => {
  const eventId = Number(req.query.eventId);
  if (!eventId || isNaN(eventId)) {
    return res.status(400).json({ error: "Choose an event first." });
  }
  const staffCId = getStaffClubId(res);
  if (!await checkEventClubAccess(eventId, staffCId)) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });

  // Prefer in-progress moto; fall back to most recent completed
  const [activeMoto] = await db
    .select()
    .from(motosTable)
    .where(and(eq(motosTable.eventId, eventId), eq(motosTable.status, "in_progress")))
    .limit(1);

  const [lastCompletedMoto] = activeMoto ? [] : await db
    .select()
    .from(motosTable)
    .where(and(eq(motosTable.eventId, eventId), eq(motosTable.status, "completed")))
    .orderBy(sql`${motosTable.completedAt} DESC NULLS LAST`, desc(motosTable.id))
    .limit(1);

  // Before anything has run, show the first moto of the day as before.
  const moto = activeMoto ?? lastCompletedMoto ?? (await db
    .select()
    .from(motosTable)
    .where(eq(motosTable.eventId, eventId))
    .orderBy(asc(motosTable.id))
    .limit(1))[0];

  if (!moto) return res.json({ lines: [] });

  const snap = await buildLeaderboard(moto.id);
  if (!snap) return res.json({ lines: [] });

  return res.json({ lines: buildRMonitorLines(snap) });
});

// ── RMonitor status — how many bridge SSE subscribers are active ───────────────
router.get("/timing/rmonitor-status", async (req, res) => {
  const eventId = Number(req.query.eventId);
  if (!eventId || isNaN(eventId)) {
    return res.status(400).json({ error: "Choose an event first." });
  }
  const staffCId = getStaffClubId(res);
  if (!await checkEventClubAccess(eventId, staffCId)) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  return res.json({ bridges: rmonitorClientCount(eventId) });
});

// POST /timing/announce-moto-start — hype intro when organizer starts a moto
router.post("/timing/announce-moto-start", announcerSpeechLimit, async (req, res) => {
  try {
    const { motoName, motoType, raceClass, lineup } = req.body as {
      motoName: string;
      motoType: string;
      raceClass: string | null;
      motoNumber: number | null;
      lineup: Array<{ bibNumber: string | null; riderName: string | null }>;
    };

    const typeLabel =
      motoType === "heat" ? "heat race" :
      motoType === "moto" ? "moto" :
      motoType === "main" ? "main event" :
      motoType === "practice" ? "practice session" :
      motoType === "lcq" ? "last chance qualifier" :
      (motoType ?? "race");

    const script = buildStartScript({
      typeLabel,
      raceClass: raceClass ?? null,
      motoName: motoName ?? null,
      riders: lineup ?? [],
    });

    const audioBuffer = await textToSpeech(script, "onyx", "mp3", ANNOUNCER_VOICE_INSTRUCTIONS);
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Cache-Control", "no-store");
    return res.send(audioBuffer);
  } catch (err: any) {
    req.log.error({ err }, "announce-moto-start TTS error");
    return res.status(500).json({ error: "Couldn't create the announcement. Try again in a moment." });
  }
});

// POST /timing/announce — generate AI voice announcement for current leaderboard
router.post("/timing/announce", announcerSpeechLimit, async (req, res) => {
  try {
    const {
      lapCompleted,
      top5,
      positionChanges = [],
      isComplete = false,
      kind,
      timeRemainingMs,
      lapsRemaining,
      extraLapsRemaining,
    } = req.body as {
      lapCompleted: number;
      top5: AnnouncerEntry[];
      positionChanges: AnnouncerPositionChange[];
      isComplete: boolean;
      kind?: "lap" | "extra_lap" | "time_expired" | "finish";
      timeRemainingMs?: number | null;
      lapsRemaining?: number | null;
      extraLapsRemaining?: number;
    };

    if (!Array.isArray(top5) || top5.length === 0) {
      return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });
    }

    const script = buildRaceAnnouncementScript({
      lapCompleted,
      top5,
      positionChanges,
      kind: kind ?? (isComplete ? "finish" : "lap"),
      timeRemainingMs,
      lapsRemaining,
      extraLapsRemaining,
    });
    const audioBuffer = await textToSpeech(script, "onyx", "mp3", ANNOUNCER_VOICE_INSTRUCTIONS);

    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Cache-Control", "no-store");
    return res.send(audioBuffer);
  } catch (err: any) {
    req.log.error({ err }, "announce TTS error");
    return res.status(500).json({ error: "Couldn't create the announcement. Try again in a moment." });
  }
});

export default router;
