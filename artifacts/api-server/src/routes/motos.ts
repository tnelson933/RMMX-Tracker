import { eventToday, practiceInsertNumber } from "@workspace/api-zod";
import { syncEventPublication } from "../lib/resultsVisibility";
import { notifyFollowersOfResults } from "../lib/riderCareer";
import { combineProblem, planCombinedStarts, type CombineCandidate } from "@workspace/api-zod";
import { Router, type Response } from "express";
import { db } from "@workspace/db";
import { motosTable, checkinsTable, ridersTable, eventsTable, raceResultsTable, pointsTablesTable, clubsTable, usersTable, practiceSessionsTable, practiceCrossingsTable, eventPublicationTable, lapCrossingsTable, splitCrossingsTable, registrationsTable, seriesTable, seriesPointsTable, riderAccountsTable, riderPushTokensTable } from "@workspace/db";
import { eq, and, inArray, ne, gte, asc, sql } from "drizzle-orm";
import {
  allHeatsFinished, autoTopPerHeat, gatePickFrom, lineupEntries, mainEventLineup, minRacesBetweenFrom, planEventLineups,
  raceTypeFor, seedRiders, type HeatForMain, type HeatResult, type LineupEntry,
} from "@workspace/race-day-engine/lineups";
import { existingRaces, loadLineupRiders, loadSeedData, optionalId } from "../lib/lineupData";
import { sseBroadcast, buildLeaderboard, publishTimingSnapshot, resetSharedAnnouncer, withMotoLock } from "./timing";
import { shouldPublishAnnouncerSnapshotForMotoPatch } from "../lib/announcerLifecycle";
import { sendPushNotifications } from "../lib/push";
import { sendConnectorCommand } from "../lib/connectorRelay";
import { accountIdsForRiders } from "../lib/riderAccess";
import { alertFollowersUpNext, alertFollowersMotoStarted } from "../lib/raceStartAlerts";
import { callerOwnsClub } from "../middleware/accessControl";
import { sendRaceDayStats } from "../lib/raceDayStats";
import { queueRaceGasCredits } from "../lib/raceGasCredits";

export type NormalizedMotoTiming =
  | { lapCount: number | null; timeLimitMs: number | null; plusLaps: number | null; error?: never }
  | { error: string; lapCount?: never; timeLimitMs?: never; plusLaps?: never };

/** Shared create/generate boundary normalization; kept exported for focused route tests. */
export function normalizeMotoTiming(lapCount: unknown, timeLimitMs: unknown, plusLaps: unknown): NormalizedMotoTiming {
  const normalizedLapCount = lapCount == null ? null : Number(lapCount);
  const normalizedTimeLimitMs = timeLimitMs == null ? null : Number(timeLimitMs);
  if (normalizedLapCount !== null && (!Number.isInteger(normalizedLapCount) || normalizedLapCount <= 0)) {
    return { error: "Enter the number of laps (1 or more)." };
  }
  if (normalizedTimeLimitMs !== null && (!Number.isInteger(normalizedTimeLimitMs) || normalizedTimeLimitMs <= 0)) {
    return { error: "Enter a time limit greater than 0." };
  }
  if (normalizedLapCount !== null && normalizedTimeLimitMs !== null) {
    return { error: "Choose a lap count or a time limit, not both." };
  }
  if (plusLaps != null && normalizedTimeLimitMs === null) {
    return { error: "Extra laps only apply to timed races. Set a time limit first, or remove the extra laps." };
  }
  const normalizedPlusLaps = normalizedTimeLimitMs !== null
    ? (plusLaps == null ? 1 : Number(plusLaps))
    : null;
  if (normalizedPlusLaps !== null && (!Number.isInteger(normalizedPlusLaps) || normalizedPlusLaps < 0)) {
    return { error: "Enter extra laps as a whole number (0 or more)." };
  }
  return { lapCount: normalizedLapCount, timeLimitMs: normalizedTimeLimitMs, plusLaps: normalizedPlusLaps };
}

/**
 * Broadcast a moto start/stop command to any RM Connect apps for the club.
 * Fire-and-forget — never blocks the HTTP response.
 */
async function notifyConnectors(
  moto: { id: number; eventId: number; name: string; type: string },
  action: "start_moto" | "stop_moto",
): Promise<void> {
  const [event] = await db
    .select({ clubId: eventsTable.clubId })
    .from(eventsTable)
    .where(eq(eventsTable.id, moto.eventId));
  if (!event) return;
  sendConnectorCommand(event.clubId, {
    type: action,
    motoId: moto.id,
    eventId: moto.eventId,
    motoName: moto.name,
    motoType: moto.type,
  });
}

/** Notify riders who are next up or 3 races away after a moto completes. Fire-and-forget. */
async function sendRaceNotifications(eventId: number): Promise<void> {
  const scheduled = await db
    .select()
    .from(motosTable)
    .where(and(eq(motosTable.eventId, eventId), eq(motosTable.status, "scheduled")))
    .orderBy(asc(motosTable.motoNumber));

  const toNotify: Array<{ riderIds: number[]; title: string; body: string }> = [];

  if (scheduled[0]) {
    const lineup = (scheduled[0].lineup as Array<{ riderId: number }> | null) ?? [];
    toNotify.push({
      riderIds: lineup.map((l) => l.riderId).filter(Boolean),
      title: "You're up next! 🏁",
      body: `${scheduled[0].name} is about to start — head to staging now!`,
    });
  }
  if (scheduled[2]) {
    const lineup = (scheduled[2].lineup as Array<{ riderId: number }> | null) ?? [];
    toNotify.push({
      riderIds: lineup.map((l) => l.riderId).filter(Boolean),
      title: "3 races away",
      body: `You're in ${scheduled[2].name} — start getting ready!`,
    });
  }

  for (const { riderIds, title, body } of toNotify) {
    if (riderIds.length === 0) continue;

    // Owners and anyone they've added as a manager (second parent, coach).
    const accountIds = await accountIdsForRiders(riderIds);
    if (accountIds.length === 0) continue;

    const pushRows = await db
      .select({ token: riderPushTokensTable.expoPushToken })
      .from(riderPushTokensTable)
      .where(inArray(riderPushTokensTable.riderAccountId, accountIds));
    if (pushRows.length === 0) continue;

    await sendPushNotifications(pushRows.map((r) => ({ to: r.token, title, body })));
  }
}

const router = Router();

const MOTO_STATUSES = new Set(["scheduled", "in_progress", "completed", "cancelled"]);

/** Returns the staff user's club restriction, or null for organizer/admin. */
function getStaffClubId(res: Response): number | null {
  const id = res.locals.staffClubId;
  return typeof id === "number" ? id : null;
}

/**
 * Fetches the clubId of the event that owns a moto.
 * Returns null if the moto doesn't exist.
 */
async function getMotoClubId(motoId: number): Promise<number | null> {
  const [m] = await db.select({ eventId: motosTable.eventId }).from(motosTable).where(eq(motosTable.id, motoId));
  if (!m) return null;
  const [ev] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, m.eventId));
  return ev?.clubId ?? null;
}

/** Returns the clubId of a given event. */
async function getEventClubId(eventId: number): Promise<number | null> {
  const [ev] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, eventId));
  return ev?.clubId ?? null;
}

/**
 * Sends 404/403 and returns true when the caller may not modify this event
 * (wrong club). Organizers and staff are both scoped through staffClubId.
 */
async function rejectOtherClubEvent(res: Response, eventId: number): Promise<boolean> {
  const scopedClubId = getStaffClubId(res);
  if (scopedClubId === null) return false;
  const eventClubId = await getEventClubId(eventId);
  if (eventClubId === null) { res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." }); return true; }
  if (eventClubId !== scopedClubId) { res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." }); return true; }
  return false;
}

// Helper: check if event uses Supercross format (mainEventOnly=true)
async function getEventFormat(eventId: number): Promise<{ isSupercross: boolean; topPerHeat: number }> {
  const [event] = await db.select({ scoringTableId: eventsTable.scoringTableId })
    .from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event?.scoringTableId) return { isSupercross: false, topPerHeat: 5 };

  const [table] = await db.select({ mainEventOnly: pointsTablesTable.mainEventOnly })
    .from(pointsTablesTable).where(eq(pointsTablesTable.id, event.scoringTableId));
  return {
    isSupercross: table?.mainEventOnly ?? false,
    topPerHeat: 5,
  };
}

/** A class's heats and its Main, with the Main's lineup from the heats' top finishers. */
async function buildMainLineup(eventId: number, raceClass: string, topPerHeat: number | "auto"): Promise<{ mainId: number; lineup: LineupEntry[] } | "no_heats" | "no_main" | "heats_running"> {
  const classMotos = await db.select().from(motosTable)
    .where(and(eq(motosTable.eventId, eventId), eq(motosTable.raceClass, raceClass)))
    .orderBy(asc(motosTable.motoNumber), asc(motosTable.id));
  const heats: HeatForMain[] = classMotos.filter(m => m.type === "heat")
    .map(m => ({ id: m.id, motoNumber: m.motoNumber, status: m.status, lineup: (Array.isArray(m.lineup) ? m.lineup : []) as LineupEntry[] }));
  if (heats.length === 0) return "no_heats";
  const main = classMotos.find(m => m.type === "main");
  if (!main) return "no_main";
  if (topPerHeat === "auto" && !allHeatsFinished(heats)) return "heats_running";
  const results = await db.select().from(raceResultsTable).where(inArray(raceResultsTable.motoId, heats.map(h => h.id)));
  const byHeat = new Map<number, HeatResult[]>();
  for (const r of results) byHeat.set(r.motoId, [...(byHeat.get(r.motoId) ?? []), r]);
  return { mainId: main.id, lineup: mainEventLineup(heats, byHeat, topPerHeat === "auto" ? autoTopPerHeat(heats) : topPerHeat) };
}

// Supercross: once every heat of the class is finished, its Main fills by itself.
async function autoAdvanceToMain(eventId: number, raceClass: string) {
  const built = await buildMainLineup(eventId, raceClass, "auto");
  if (typeof built === "string") return;
  await db.update(motosTable).set({ lineup: built.lineup }).where(eq(motosTable.id, built.mainId));
}

router.get("/events/:eventId/motos", async (req, res) => {
  const eventId = Number(req.params.eventId);

  // Callers outside the owning club (anonymous, or another club's organizer/staff on this
  // public route): only published events and active race-day events (gate page).
  const ownsClub = callerOwnsClub(res, await getEventClubId(eventId));
  if (!ownsClub) {
    // Finished motos' results are public (marked unofficial until finalized).
    const [[finished], [evt]] = await Promise.all([
      db.select({ id: motosTable.id }).from(motosTable)
        .where(and(eq(motosTable.eventId, eventId), eq(motosTable.status, "completed"))).limit(1),
      db.select({ status: eventsTable.status })
        .from(eventsTable).where(eq(eventsTable.id, eventId)),
    ]);
    if (!finished && evt?.status !== "race_day") return res.json([]);
  }

  // Staff club scoping: reject if event belongs to a different club
  const staffCId = getStaffClubId(res);
  if (staffCId !== null) {
    const evClubId = await getEventClubId(eventId);
    if (evClubId !== staffCId) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  const motos = await db.select().from(motosTable).where(eq(motosTable.eventId, eventId)).orderBy(motosTable.motoNumber);

  // Build staggeredGroupMembers map: groupId -> motoIds ordered by staggeredOrder
  const groupIdToMembers = new Map<number, number[]>();
  for (const m of motos) {
    if (m.staggeredGroupId != null) {
      if (!groupIdToMembers.has(m.staggeredGroupId)) groupIdToMembers.set(m.staggeredGroupId, []);
      groupIdToMembers.get(m.staggeredGroupId)!.push(m.id);
    }
  }
  for (const [gid, ids] of groupIdToMembers.entries()) {
    const sorted = motos
      .filter(m => m.staggeredGroupId === gid)
      .sort((a, b) => (a.staggeredOrder ?? 0) - (b.staggeredOrder ?? 0))
      .map(m => m.id);
    groupIdToMembers.set(gid, sorted);
  }

  return res.json(motos.map(m => ({
    ...m,
    // Transponder/RFID numbers are private: only the owning club's staff see them.
    lineup: (Array.isArray(m.lineup) ? m.lineup : []).map((l: Record<string, unknown>) => (ownsClub ? l : { ...l, rfidNumber: null })),
    createdAt: m.createdAt.toISOString(),
    startedAt: m.startedAt?.toISOString() ?? null,
    completedAt: m.completedAt?.toISOString() ?? null,
    pausedAt: m.pausedAt?.toISOString() ?? null,
    totalPausedMs: m.totalPausedMs ?? 0,
    staggeredGroupId: m.staggeredGroupId,
    staggeredOrder: m.staggeredOrder,
    staggeredGroupMembers: m.staggeredGroupId != null ? (groupIdToMembers.get(m.staggeredGroupId) ?? null) : null,
  })));
});

/**
 * Make room for `count` new practices just before the next race moto that
 * hasn't been raced (later motos move down); returns the first moto number
 * the practices take. With nothing left to race they go at the end.
 */
async function makeRoomForPractices(eventId: number, count: number): Promise<number> {
  const existing = await db.select({ motoNumber: motosTable.motoNumber, type: motosTable.type, status: motosTable.status })
    .from(motosTable).where(eq(motosTable.eventId, eventId));
  const start = practiceInsertNumber(existing);
  await db.update(motosTable)
    .set({ motoNumber: sql`${motosTable.motoNumber} + ${count}` })
    .where(and(eq(motosTable.eventId, eventId), gte(motosTable.motoNumber, start)));
  return start;
}

router.post("/events/:eventId/motos", async (req, res) => {
  const eventId = Number(req.params.eventId);

  // Staff club scoping
  const staffCIdPost = getStaffClubId(res);
  if (staffCIdPost !== null) {
    const evClubId = await getEventClubId(eventId);
    if (evClubId !== staffCIdPost) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  const { name, type, raceClass, raceClasses, motoNumber, scheduledTime, lineup, lapCount, timeLimitMs, plusLaps, practiceMode, countdownSeconds, enduroHasRfidStart } = req.body;

  // raceClasses (multi-class practice): raceClass can be derived from first entry
  const resolvedRaceClass = raceClass || (Array.isArray(raceClasses) && raceClasses.length > 0 ? raceClasses[0] : null);
  if (!name || !type || !resolvedRaceClass || motoNumber === undefined) return res.status(400).json({ error: "Enter a moto name, type, class and moto number." });
  const timing = normalizeMotoTiming(lapCount, timeLimitMs, plusLaps);
  if ("error" in timing) return res.status(400).json({ error: timing.error });

  // A practice runs before the racing still to come, not after it.
  const runNumber = type === "practice" ? await makeRoomForPractices(eventId, 1) : motoNumber;

  const [moto] = await db.insert(motosTable).values({
    eventId, name, type,
    raceClass: resolvedRaceClass,
    raceClasses: Array.isArray(raceClasses) && raceClasses.length > 0 ? raceClasses : null,
    motoNumber: runNumber, scheduledTime, lineup: lineup || [], status: "scheduled",
    lapCount: timing.lapCount,
    timeLimitMs: timing.timeLimitMs,
    plusLaps: timing.plusLaps,
    practiceMode: practiceMode ?? "lap_count",
    countdownSeconds: countdownSeconds ? Number(countdownSeconds) : null,
    enduroHasRfidStart: enduroHasRfidStart === true,
  }).returning();

  return res.status(201).json({ ...moto, lineup: Array.isArray(moto.lineup) ? moto.lineup : [], createdAt: moto.createdAt.toISOString() });
});

router.patch("/motos/:motoId", async (req, res) => {
  const id = Number(req.params.motoId);

  // Staff club scoping: verify this moto belongs to the staff user's club
  const staffCIdPatch = getStaffClubId(res);
  if (staffCIdPatch !== null) {
    const motoClubId = await getMotoClubId(id);
    if (motoClubId === null) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
    if (motoClubId !== staffCIdPatch) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  const updates: Record<string, unknown> = {};
  const [existingFormat] = await db
    .select({ lapCount: motosTable.lapCount, timeLimitMs: motosTable.timeLimitMs, plusLaps: motosTable.plusLaps, status: motosTable.status, timeExpiredAt: motosTable.timeExpiredAt, type: motosTable.type, practiceMode: motosTable.practiceMode, countdownSeconds: motosTable.countdownSeconds })
    .from(motosTable)
    .where(eq(motosTable.id, id));
  if (!existingFormat) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  // Completing an already completed moto (a second tab, a double tap, a timer)
  // changes nothing: no new finish time, no second round of notifications.
  const alreadyCompleted = req.body.status === "completed" && existingFormat.status === "completed";
  const requestedLapCount = req.body.lapCount === undefined ? undefined : (req.body.lapCount === null ? null : Number(req.body.lapCount));
  const requestedTimeLimitMs = req.body.timeLimitMs === undefined ? undefined : (req.body.timeLimitMs === null ? null : Number(req.body.timeLimitMs));
  if (requestedLapCount !== undefined && requestedLapCount !== null && (!Number.isInteger(requestedLapCount) || requestedLapCount <= 0)) {
    return res.status(400).json({ error: "Enter the number of laps (1 or more)." });
  }
  if (requestedTimeLimitMs !== undefined && requestedTimeLimitMs !== null && (!Number.isInteger(requestedTimeLimitMs) || requestedTimeLimitMs <= 0)) {
    return res.status(400).json({ error: "Enter a time limit greater than 0." });
  }
  if (requestedLapCount != null && requestedTimeLimitMs != null) {
    return res.status(400).json({ error: "Choose a lap count or a time limit, not both." });
  }
  let resultingLapCount = requestedLapCount === undefined ? existingFormat.lapCount : requestedLapCount;
  let resultingTimeLimitMs = requestedTimeLimitMs === undefined ? existingFormat.timeLimitMs : requestedTimeLimitMs;
  if (requestedLapCount != null) resultingTimeLimitMs = null;
  if (requestedTimeLimitMs != null) resultingLapCount = null;
  const requestedPlusLaps = req.body.plusLaps === undefined ? undefined : (req.body.plusLaps === null ? null : Number(req.body.plusLaps));
  const resultingPlusLaps = resultingTimeLimitMs !== null
    ? (requestedPlusLaps === undefined ? (requestedTimeLimitMs != null ? 1 : existingFormat.plusLaps ?? 1) : requestedPlusLaps ?? 1)
    : null;
  if (resultingPlusLaps !== null && (!Number.isInteger(resultingPlusLaps) || resultingPlusLaps < 0)) {
    return res.status(400).json({ error: "Enter extra laps as a whole number (0 or more)." });
  }
  if (requestedPlusLaps != null && resultingTimeLimitMs === null) {
    return res.status(400).json({ error: "Extra laps only apply to timed races. Set a time limit first, or remove the extra laps." });
  }
  if (req.body.lapCount !== undefined || req.body.timeLimitMs !== undefined || req.body.plusLaps !== undefined) {
    updates.lapCount = resultingLapCount;
    updates.timeLimitMs = resultingTimeLimitMs;
    updates.plusLaps = resultingPlusLaps;
  }
  if (req.body.status !== undefined) {
    if (!MOTO_STATUSES.has(req.body.status)) {
      return res.status(400).json({ error: "That moto status isn't valid. Refresh the Motos page and try again." });
    }
    updates.status = req.body.status;
    if (req.body.status === "in_progress") {
      // Idempotent start: only anchor startedAt the first time a moto goes live.
      // Re-issuing in_progress (e.g. enduro tests auto-starting from rider entries)
      // must never reset the timing anchor mid-test. Use /restart to reset.
      const [existing] = await db
        .select({ startedAt: motosTable.startedAt })
        .from(motosTable)
        .where(eq(motosTable.id, id));
      if (!existing?.startedAt) updates.startedAt = new Date();
      // A countdown practice started without a time limit: the server's race clock
      // ends it at the countdown, not an organizer's open browser tab.
      if (existingFormat.type === "practice" && existingFormat.practiceMode === "countdown" && resultingTimeLimitMs == null && (existingFormat.countdownSeconds ?? 0) > 0) {
        updates.timeLimitMs = existingFormat.countdownSeconds! * 1000;
      }
    }
    if (req.body.status === "completed" && !alreadyCompleted) updates.completedAt = new Date();
  }
  if (req.body.lineup !== undefined) updates.lineup = req.body.lineup;
  if (req.body.scheduledTime !== undefined) updates.scheduledTime = req.body.scheduledTime;
  // The race clock (lib/raceClock.ts) drops the flag at the exact time-limit
  // moment. A browser can still send it (older pages), but never move it once set.
  if (req.body.timeExpiredAt !== undefined) {
    if (req.body.timeExpiredAt === null) updates.timeExpiredAt = null;
    else if (!existingFormat.timeExpiredAt) updates.timeExpiredAt = new Date(req.body.timeExpiredAt);
  }
  if (req.body.practiceMode !== undefined) updates.practiceMode = req.body.practiceMode !== null ? String(req.body.practiceMode) : null;
  if (req.body.countdownSeconds !== undefined) updates.countdownSeconds = req.body.countdownSeconds !== null ? Number(req.body.countdownSeconds) : null;
  if (req.body.motoNumber !== undefined) updates.motoNumber = Number(req.body.motoNumber);
  if (req.body.name !== undefined) updates.name = String(req.body.name);

  const [moto] = await db.update(motosTable).set(updates as any).where(eq(motosTable.id, id)).returning();
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });

  if (shouldPublishAnnouncerSnapshotForMotoPatch(req.body)) {
    buildLeaderboard(id).then(snapshot => {
      if (snapshot) publishTimingSnapshot(snapshot);
    }).catch(() => {});
  }

  // RM Connect: tell any connected tray apps to start/stop the reader
  if (req.body.status === "in_progress") {
    notifyConnectors(moto, "start_moto").catch(() => {});
    // Followers not yet told this race was up next (e.g. the day's first race).
    void alertFollowersMotoStarted(moto.id);
  } else if (req.body.status === "completed" && !alreadyCompleted) {
    afterMotoCompleted(moto).catch(() => {});
  }

  return res.json({
    ...moto,
    lineup: Array.isArray(moto.lineup) ? moto.lineup : [],
    createdAt: moto.createdAt.toISOString(),
    startedAt: moto.startedAt?.toISOString() ?? null,
    completedAt: moto.completedAt?.toISOString() ?? null,
    pausedAt: moto.pausedAt?.toISOString() ?? null,
    totalPausedMs: moto.totalPausedMs ?? 0,
  });
});

/**
 * Follow-ups once a moto is completed, by the organizer or by the race clock:
 * stop the readers, notify riders who are up next, and in Supercross advance
 * heat finishers to the main.
 */
export async function afterMotoCompleted(moto: typeof motosTable.$inferSelect): Promise<void> {
  notifyConnectors(moto, "stop_moto").catch(() => {});
  // Points from the finishing order (live timing never runs the manual results save).
  import("./results").then(({ scoreMotoPoints }) => scoreMotoPoints(moto.id)).catch(() => {});
  sendRaceNotifications(moto.eventId).catch(() => {});
  // "<Rider> is about to start their race" to followers of riders in the next race.
  void alertFollowersUpNext(moto.eventId, moto.completedAt);
  // Race Gas: riders in this race earn their website credit now.
  if (moto.type !== "practice") void queueRaceGasCredits(moto.eventId);
  if (moto.type === "heat" && moto.raceClass) {
    getEventFormat(moto.eventId).then(async ({ isSupercross }) => {
      if (isSupercross) await autoAdvanceToMain(moto.eventId, moto.raceClass!);
    }).catch(() => {});
  }
}

// POST /motos/:motoId/finalize — the organizer reviewed this finished moto:
// its results become "Official results" (they're public as "Unofficial" before).
// POST /motos/:motoId/unfinalize — back to unofficial to make more changes.
for (const action of ["finalize", "unfinalize"] as const) {
  router.post(`/motos/:motoId/${action}`, async (req, res) => {
    const id = Number(req.params.motoId);
    const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, id));
    if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
    if (!callerOwnsClub(res, await getEventClubId(moto.eventId))) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
    if (action === "finalize" && moto.status !== "completed") {
      return res.status(409).json({ error: "Finish the race before finalizing its results." });
    }
    const [updated] = await db.update(motosTable)
      .set({ resultsFinalizedAt: action === "finalize" ? (moto.resultsFinalizedAt ?? new Date()) : null })
      .where(eq(motosTable.id, id))
      .returning();
    if (action === "finalize") {
      const { scoreMotoPoints } = await import("./results");
      await scoreMotoPoints(id).catch(() => {});
    }
    const nowOfficial = await syncEventPublication(moto.eventId);
    // Followers hear about a rider's results once the whole event is official.
    if (nowOfficial) {
      void notifyFollowersOfResults(moto.eventId);
      // "Send me my race day stats" riders get their official results, once.
      void sendRaceDayStats(moto.eventId).catch(err => req.log?.error({ err: err?.message }, "[stats-email] failed"));
      void queueRaceGasCredits(moto.eventId);
    }
    buildLeaderboard(id).then(snapshot => { if (snapshot) sseBroadcast(id, snapshot); }).catch(() => {});
    return res.json({ ok: true, motoId: id, resultsFinalizedAt: updated.resultsFinalizedAt?.toISOString() ?? null });
  });
}

// POST /motos/:motoId/reopen — a finished moto or enduro test goes back to
// running, keeping its laps, so missed runs or laps can still be recorded.
// Its results go back to unofficial. A timed race can't: its clock has expired
// and would finish it again straight away.
router.post("/motos/:motoId/reopen", async (req, res) => {
  const id = Number(req.params.motoId);
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, id));
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (!callerOwnsClub(res, await getEventClubId(moto.eventId))) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  if (moto.status !== "completed") return res.status(409).json({ error: "Only a finished moto can be reopened." });
  if (moto.timeLimitMs != null && moto.type !== "enduro_test") {
    return res.status(409).json({ error: "A timed race can't be reopened: its clock has run out and would finish it again. Fix its results in Review & finalize instead." });
  }
  const [updated] = await db.update(motosTable)
    .set({ status: "in_progress", completedAt: null, resultsFinalizedAt: null })
    .where(and(eq(motosTable.id, id), eq(motosTable.status, "completed")))
    .returning();
  if (!updated) return res.status(409).json({ error: "Only a finished moto can be reopened." });
  await syncEventPublication(moto.eventId);
  notifyConnectors(updated, "start_moto").catch(() => {});
  buildLeaderboard(id).then(snapshot => { if (snapshot) publishTimingSnapshot(snapshot); }).catch(() => {});
  return res.json({ ok: true, motoId: id, status: updated.status });
});

// POST /motos/:motoId/restart — wipe all crossings and restart the clock
router.post("/motos/:motoId/restart", async (req, res) => {
  const id = Number(req.params.motoId);
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, id));
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });

  // Staff club scoping
  const staffCIdRestart = getStaffClubId(res);
  if (staffCIdRestart !== null) {
    const evClubId = await getEventClubId(moto.eventId);
    if (evClubId !== staffCIdRestart) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }
  // Under the moto's lock: a read still being processed can't land after the
  // wipe and become "lap 1" of the restarted race.
  const updated = await withMotoLock(id, async () => {
    await db.delete(splitCrossingsTable).where(eq(splitCrossingsTable.motoId, id));
    await db.delete(lapCrossingsTable).where(eq(lapCrossingsTable.motoId, id));
    // Clear timing data from race_results so short-lap flags reset correctly
    await db
      .update(raceResultsTable)
      .set({ lapTimes: [], totalTime: null })
      .where(eq(raceResultsTable.motoId, id));
    const [row] = await db
      .update(motosTable)
      .set({
        status: "scheduled",
        startedAt: null,
        completedAt: null,
        pausedAt: null,
        totalPausedMs: 0,
        timeExpiredAt: null,
      })
      .where(eq(motosTable.id, id))
      .returning();
    return row;
  });
  await resetSharedAnnouncer(id);
  buildLeaderboard(id).then(snap => { if (snap) sseBroadcast(id, snap); }).catch(() => {});
  return res.json({ ok: true, moto: updated });
});

// POST /motos/:motoId/pause — freeze the clock without ending the moto
router.post("/motos/:motoId/pause", async (req, res) => {
  const id = Number(req.params.motoId);
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, id));
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  const staffCIdPause = getStaffClubId(res);
  if (staffCIdPause !== null) {
    const evClubId = await getEventClubId(moto.eventId);
    if (evClubId !== staffCIdPause) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }
  if (moto.status !== "in_progress") return res.status(400).json({ error: "This moto isn't running. Start it on the Motos page first." });
  if (moto.pausedAt) return res.status(400).json({ error: "This moto is already paused." });
  const [updated] = await db
    .update(motosTable)
    .set({ pausedAt: new Date() })
    .where(eq(motosTable.id, id))
    .returning();
  // Live views and the announcer learn about the red flag right away.
  buildLeaderboard(id).then(snapshot => { if (snapshot) publishTimingSnapshot(snapshot); }).catch(() => {});
  return res.json({
    ...updated,
    lineup: Array.isArray(updated.lineup) ? updated.lineup : [],
    createdAt: updated.createdAt.toISOString(),
    startedAt: updated.startedAt?.toISOString() ?? null,
    completedAt: updated.completedAt?.toISOString() ?? null,
    pausedAt: updated.pausedAt?.toISOString() ?? null,
    totalPausedMs: updated.totalPausedMs ?? 0,
  });
});

// POST /motos/:motoId/resume — unfreeze the clock from where it was paused
router.post("/motos/:motoId/resume", async (req, res) => {
  const id = Number(req.params.motoId);
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, id));
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  const staffCIdResume = getStaffClubId(res);
  if (staffCIdResume !== null) {
    const evClubId = await getEventClubId(moto.eventId);
    if (evClubId !== staffCIdResume) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }
  if (moto.status !== "in_progress") return res.status(400).json({ error: "This moto isn't running. Start it on the Motos page first." });
  if (!moto.pausedAt) return res.status(400).json({ error: "This moto isn't paused." });
  const additionalMs = Date.now() - moto.pausedAt.getTime();
  const [updated] = await db
    .update(motosTable)
    .set({ pausedAt: null, totalPausedMs: (moto.totalPausedMs ?? 0) + additionalMs })
    .where(eq(motosTable.id, id))
    .returning();
  // Live views and the announcer learn about the red flag right away.
  buildLeaderboard(id).then(snapshot => { if (snapshot) publishTimingSnapshot(snapshot); }).catch(() => {});
  return res.json({
    ...updated,
    lineup: Array.isArray(updated.lineup) ? updated.lineup : [],
    createdAt: updated.createdAt.toISOString(),
    startedAt: updated.startedAt?.toISOString() ?? null,
    completedAt: updated.completedAt?.toISOString() ?? null,
    pausedAt: updated.pausedAt?.toISOString() ?? null,
    totalPausedMs: updated.totalPausedMs ?? 0,
  });
});

router.delete("/motos/:motoId", async (req, res) => {
  const id = Number(req.params.motoId);

  // Staff club scoping: verify this moto belongs to the staff user's club
  const staffCIdDel = getStaffClubId(res);
  if (staffCIdDel !== null) {
    const motoClubId = await getMotoClubId(id);
    if (motoClubId === null) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
    if (motoClubId !== staffCIdDel) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, id));
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });

  // A finished race keeps its results (they count toward overalls and series).
  // Checked before anything is removed, so a refused delete can't wipe its laps.
  if (moto.status === "completed") {
    const [kept] = await db.select({ id: raceResultsTable.id }).from(raceResultsTable).where(eq(raceResultsTable.motoId, id)).limit(1);
    if (kept) return res.status(409).json({ error: "This race is finished and has results, so it can't be deleted. If it shouldn't count, restart it (that clears its laps) and then delete it." });
  }

  // Delete FK-dependent rows before deleting the moto
  await db.delete(splitCrossingsTable).where(eq(splitCrossingsTable.motoId, id));
  await db.delete(lapCrossingsTable).where(eq(lapCrossingsTable.motoId, id));
  await db.delete(raceResultsTable).where(eq(raceResultsTable.motoId, id));
  await db.delete(motosTable).where(eq(motosTable.id, id));
  return res.status(204).send();
});

/** An event's motos as the combined-start planner sees them (all, or just `onlyIds`). */
async function combineCandidates(eventId: number, onlyIds?: number[]): Promise<CombineCandidate[]> {
  const rows = await db.select().from(motosTable).where(eq(motosTable.eventId, eventId));
  return rows
    .filter(m => !onlyIds || onlyIds.includes(m.id))
    .map(m => ({
      id: m.id,
      raceClass: m.raceClass ?? "",
      type: m.type ?? "heat",
      motoNumber: m.motoNumber ?? 0,
      status: m.status,
      grouped: m.staggeredGroupId != null,
      riderIds: (Array.isArray(m.lineup) ? (m.lineup as Array<{ riderId?: unknown }>) : [])
        .map(l => Number(l.riderId)).filter(Number.isFinite),
    }));
}

/**
 * Link motos into one start group, in this order. `combined`: they leave the
 * gate together (classes sharing a gate); otherwise a staggered start.
 */
async function linkStartGroup(ids: number[], combined: boolean): Promise<void> {
  // Clear any existing group memberships for motos in this list
  const existing = await db.select({ staggeredGroupId: motosTable.staggeredGroupId })
    .from(motosTable).where(inArray(motosTable.id, ids));
  const oldGroupIds = [...new Set(existing.map(m => m.staggeredGroupId).filter((g): g is number => g != null))];
  if (oldGroupIds.length > 0) {
    await db.update(motosTable)
      .set({ staggeredGroupId: null, staggeredOrder: null, combinedStart: false })
      .where(inArray(motosTable.staggeredGroupId, oldGroupIds));
  }

  // Use min ID as stable group identifier
  const groupId = Math.min(...ids);

  // Fetch current moto_numbers for all group members so we can redistribute them
  // in staggeredOrder — ensuring run-order matches stagger-start-order.
  const groupMotos = await db
    .select({ id: motosTable.id, motoNumber: motosTable.motoNumber })
    .from(motosTable)
    .where(inArray(motosTable.id, ids));

  // Sort the existing moto_numbers so the primary slot gets the lowest value.
  const sortedNums = groupMotos
    .map(m => m.motoNumber ?? 0)
    .sort((a, b) => a - b);

  for (let i = 0; i < ids.length; i++) {
    await db.update(motosTable)
      .set({ staggeredGroupId: groupId, staggeredOrder: i + 1, motoNumber: sortedNums[i], combinedStart: combined })
      .where(eq(motosTable.id, ids[i]));
  }
}

// Link N motos as a staggered start group
router.post("/events/:eventId/stagger", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const { orderedMotoIds } = req.body;
  if (!Array.isArray(orderedMotoIds) || orderedMotoIds.length < 2) {
    return res.status(400).json({ error: "Pick at least 2 motos to reorder." });
  }
  const ids = orderedMotoIds.map(Number);
  const unique = new Set(ids);
  if (unique.size !== ids.length) return res.status(400).json({ error: "The same moto is listed twice. Refresh the page and try again." });

  // Verify event exists and user's club owns it
  const [event] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  const staffClubId = getStaffClubId(res);
  if (staffClubId !== null && event.clubId !== staffClubId) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });

  // Verify all provided moto IDs actually belong to this event
  const ownedMotos = await db.select({ id: motosTable.id }).from(motosTable)
    .where(and(inArray(motosTable.id, ids), eq(motosTable.eventId, eventId)));
  if (ownedMotos.length !== ids.length) {
    return res.status(400).json({ error: "Some of these motos are from another event. Refresh the Motos page and try again." });
  }

  // Combined start: classes share the gate and leave together, so no rider may
  // be in two of them (their laps couldn't be told apart) and none may have started.
  const combined = req.body.combined === true;
  if (combined) {
    const problem = combineProblem(await combineCandidates(eventId, ids));
    if (problem) return res.status(400).json({ error: problem });
  }
  await linkStartGroup(ids, combined);
  return res.json({ ok: true });
});

// POST /events/:eventId/combine-starts { gateSize } — "Combine starts for smaller
// classes": link the races still to run into combined starts that fit the gate
// (lib/combinedStarts.ts). Each class stays its own race and is scored separately.
router.post("/events/:eventId/combine-starts", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (await rejectOtherClubEvent(res, eventId)) return;
  const gateSize = Math.trunc(Number(req.body?.gateSize));
  if (!(gateSize >= 2)) return res.status(400).json({ error: "Enter how many gate spots there are (2 or more)." });
  const candidates = await combineCandidates(eventId);
  const groups = planCombinedStarts(candidates, gateSize);
  for (const ids of groups) await linkStartGroup(ids, true);
  const byId = new Map(candidates.map(c => [c.id, c]));
  return res.json({
    ok: true,
    gateSize,
    groups: groups.map(ids => ({
      motoIds: ids,
      classes: ids.map(id => byId.get(id)?.raceClass ?? ""),
      riders: ids.reduce((n, id) => n + (byId.get(id)?.riderIds.length ?? 0), 0),
    })),
  });
});

// Unlink a single moto from its stagger group; re-normalizes the remaining group order
router.delete("/motos/:motoId/stagger", async (req, res) => {
  const id = Number(req.params.motoId);
  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, id));
  if (!moto) return res.status(404).json({ error: "That item couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (await rejectOtherClubEvent(res, moto.eventId)) return;
  if (!moto.staggeredGroupId) return res.json({ ok: true });

  // Find remaining group members (excluding this moto), sorted by current order
  const remaining = await db.select()
    .from(motosTable)
    .where(and(eq(motosTable.staggeredGroupId, moto.staggeredGroupId), ne(motosTable.id, id)))
    .orderBy(asc(motosTable.staggeredOrder));

  // Clear this moto's group membership
  await db.update(motosTable)
    .set({ staggeredGroupId: null, staggeredOrder: null, combinedStart: false })
    .where(eq(motosTable.id, id));

  if (remaining.length <= 1) {
    // Group dissolves — clear the last remaining member too
    if (remaining.length === 1) {
      await db.update(motosTable)
        .set({ staggeredGroupId: null, staggeredOrder: null, combinedStart: false })
        .where(eq(motosTable.id, remaining[0].id));
    }
    return res.json({ ok: true });
  }

  // Re-normalize order for the remaining group members
  for (let i = 0; i < remaining.length; i++) {
    await db.update(motosTable)
      .set({ staggeredOrder: i + 1 })
      .where(eq(motosTable.id, remaining[i].id));
  }
  return res.json({ ok: true });
});

// Bulk-delete all non-completed motos for an event
router.delete("/events/:eventId/motos", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (await rejectOtherClubEvent(res, eventId)) return;

  // Collect the IDs first so we can clean up FK-dependent rows
  const targets = await db
    .select({ id: motosTable.id })
    .from(motosTable)
    .where(and(eq(motosTable.eventId, eventId), ne(motosTable.status, "completed")));

  if (targets.length === 0) return res.status(204).send();

  const ids = targets.map((m) => m.id);

  // Delete FK-dependent rows before deleting motos
  // (lap_crossings and race_results both have non-cascading FKs on moto_id)
  await db.delete(splitCrossingsTable).where(inArray(splitCrossingsTable.motoId, ids));
  await db.delete(lapCrossingsTable).where(inArray(lapCrossingsTable.motoId, ids));
  await db.delete(raceResultsTable).where(inArray(raceResultsTable.motoId, ids));
  await db.delete(motosTable).where(inArray(motosTable.id, ids));

  return res.status(204).send();
});

router.post("/events/:eventId/generate-lineups", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (await rejectOtherClubEvent(res, eventId)) return;

  const [event] = await db.select({
    clubId: eventsTable.clubId, date: eventsTable.date, endDate: eventsTable.endDate, raceStyle: eventsTable.raceStyle,
    state: eventsTable.state, trackLat: eventsTable.trackLat, trackLng: eventsTable.trackLng,
  }).from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  // Guard: do not allow generating motos after the race date has passed.
  if ((event.endDate ?? event.date).substring(0, 10) < eventToday(event)) {
    return res.status(422).json({
      error: "The race date has already passed. Update the event's race date to a future date before generating motos.",
    });
  }

  const body = req.body ?? {};
  const timing = normalizeMotoTiming(body.lapCount, body.timeLimitMs, body.plusLaps);
  if ("error" in timing) return res.status(400).json({ error: timing.error });
  const pick = gatePickFrom(body);
  const { isSupercross } = await getEventFormat(eventId);
  const seeds = await loadSeedData(eventId, event.clubId, pick, { seedEventId: optionalId(body.seedEventId), seriesId: optionalId(body.seriesId) });
  if ("error" in seeds) return res.status(400).json({ error: seeds.error });

  const plan = planEventLineups(await existingRaces(eventId), {
    raceFormat: body.raceFormat,
    classes: Array.isArray(body.classes) ? body.classes : [],
    ridersPerHeat: Number(body.ridersPerHeat) || null,
    pick,
    rounds: Array.isArray(body.rounds) ? body.rounds.map(Number) : null,
    minRacesBetween: minRacesBetweenFrom(body.minRacesBetween),
    supercross: isSupercross,
    raceType: raceTypeFor({ raceStyle: event.raceStyle, supercross: isSupercross, enduroRaceType: body.raceType }),
  }, await loadLineupRiders(eventId, body.useRegistrations === true), seeds.data);
  if (!plan.ok) {
    const one = plan.running.length === 1;
    return res.status(409).json({
      error: `${plan.running.join(", ")} ${one ? "is" : "are"} running right now. Finish ${one ? "it" : "them"} first, or untick ${one ? "its round" : "those rounds"} under Generate Moto(s).`,
    });
  }

  const motos = await db.transaction(async (tx) => {
    if (plan.remove.length > 0) {
      // A replaced race's stray reads and results go with it.
      await tx.delete(splitCrossingsTable).where(inArray(splitCrossingsTable.motoId, plan.remove));
      await tx.delete(lapCrossingsTable).where(inArray(lapCrossingsTable.motoId, plan.remove));
      await tx.delete(raceResultsTable).where(inArray(raceResultsTable.motoId, plan.remove));
      await tx.delete(motosTable).where(inArray(motosTable.id, plan.remove));
    }
    const out: typeof motosTable.$inferSelect[] = [];
    for (const race of plan.create) {
      const [moto] = await tx.insert(motosTable).values({
        eventId, name: race.name, type: race.type, raceClass: race.raceClass, motoNumber: race.motoNumber,
        status: "scheduled", lineup: lineupEntries(race.riders),
        lapCount: timing.lapCount, timeLimitMs: timing.timeLimitMs, plusLaps: timing.plusLaps,
      }).returning();
      out.push(moto);
    }
    return out;
  });

  return res.json(motos.map(m => ({
    ...m,
    lineup: Array.isArray(m.lineup) ? m.lineup : [],
    createdAt: m.createdAt.toISOString(),
  })));
});

// Auto-assign checked-in riders to scheduled practice sessions
router.post("/events/:eventId/generate-practice-sessions", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (await rejectOtherClubEvent(res, eventId)) return;
  const {
    raceClass, raceClasses, maxRidersPerSession, timeLimitMs, scheduledTime,
    name: customName, lapCount, countdownSeconds, practiceMode,
  } = req.body;

  // Accept raceClasses[] (multi-class) or legacy raceClass string
  const targetClasses: string[] = Array.isArray(raceClasses) && raceClasses.length > 0
    ? raceClasses
    : raceClass ? [raceClass] : [];

  if (targetClasses.length === 0 || !maxRidersPerSession) {
    return res.status(400).json({ error: "Choose a class and enter the most riders per session." });
  }

  const max = Number(maxRidersPerSession);
  if (isNaN(max) || max < 1) return res.status(400).json({ error: "Enter the most riders per session (1 or more)." });

  const isAllClasses = targetClasses.includes("All Classes");

  const checkins = await db.select({
    riderId: checkinsTable.riderId,
    raceClass: checkinsTable.raceClass,
    bibNumber: checkinsTable.bibNumber,
    rfidNumber: checkinsTable.rfidNumber,
    firstName: ridersTable.firstName,
    lastName: ridersTable.lastName,
  }).from(checkinsTable)
    .leftJoin(ridersTable, eq(checkinsTable.riderId, ridersTable.id))
    .where(and(
      eq(checkinsTable.eventId, eventId),
      eq(checkinsTable.checkedIn, true),
      ...(!isAllClasses ? [inArray(checkinsTable.raceClass, targetClasses)] : []),
    ));

  if (checkins.length === 0) {
    return res.status(400).json({ error: "No riders are checked in for these classes yet. Check riders in first, then generate motos." });
  }

  type LineupEntry = { position: number; riderId: number; riderName: string; bibNumber: string | null; rfidNumber: string | null };

  const sessionCount = Math.ceil(checkins.length / max);
  const created = [];
  // The sessions run before the racing still to come, in order.
  let nextMotoNumber = await makeRoomForPractices(eventId, sessionCount);

  for (let i = 0; i < checkins.length; i += max) {
    const group = checkins.slice(i, i + max);
    const sessionNum = Math.floor(i / max) + 1;
    const suffix = sessionCount > 1 ? ` – Group ${sessionNum}` : "";

    const baseName = customName?.trim()
      ? customName.trim()
      : isAllClasses
        ? "Open Practice"
        : targetClasses.length > 1
          ? "Mixed Practice"
          : `${targetClasses[0]} Practice`;
    const name = `${baseName}${suffix}`;

    const lineup: LineupEntry[] = group.map((r, idx) => ({
      position: idx + 1,
      riderId: r.riderId,
      riderName: `${r.firstName ?? ""} ${r.lastName ?? ""}`.trim() || `Rider #${r.riderId}`,
      bibNumber: r.bibNumber ?? null,
      rfidNumber: r.rfidNumber ?? null,
    }));

    const [moto] = await db.insert(motosTable).values({
      eventId,
      name,
      type: "practice",
      raceClass: isAllClasses ? "" : targetClasses[0],
      raceClasses: isAllClasses ? null : targetClasses,
      motoNumber: nextMotoNumber++,
      status: "scheduled",
      lineup,
      timeLimitMs: timeLimitMs ? Number(timeLimitMs) : null,
      scheduledTime: scheduledTime ?? null,
      lapCount: lapCount ? Number(lapCount) : null,
      practiceMode: practiceMode ?? "lap_count",
      countdownSeconds: countdownSeconds ? Number(countdownSeconds) : null,
    }).returning();

    created.push({
      ...moto,
      lineup: Array.isArray(moto.lineup) ? moto.lineup : [],
      createdAt: moto.createdAt.toISOString(),
    });
  }

  return res.status(201).json(created);
});

// Bulk reorder motos for an event by reassigning motoNumber values
router.post("/events/:eventId/motos/reorder", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (await rejectOtherClubEvent(res, eventId)) return;
  const { motoIds } = req.body as { motoIds: number[] };
  if (!Array.isArray(motoIds) || motoIds.length === 0) {
    return res.status(400).json({ error: "Pick at least one moto." });
  }

  // Reject duplicate IDs
  const unique = new Set(motoIds);
  if (unique.size !== motoIds.length) {
    return res.status(400).json({ error: "The same moto is listed twice. Refresh the page and try again." });
  }

  // Validate all IDs belong to this event
  const existing = await db.select({ id: motosTable.id })
    .from(motosTable)
    .where(and(eq(motosTable.eventId, eventId), inArray(motosTable.id, motoIds)));

  const existingIds = new Set(existing.map(m => m.id));
  const invalid = motoIds.filter(id => !existingIds.has(id));
  if (invalid.length > 0) {
    return res.status(400).json({ error: "Some of these motos are no longer in this event. Refresh the Motos page and try again." });
  }

  // Fetch current stagger group membership so we can keep staggered_order in sync
  const allEventMotos = await db
    .select({ id: motosTable.id, staggeredGroupId: motosTable.staggeredGroupId })
    .from(motosTable)
    .where(eq(motosTable.eventId, eventId));

  const idToGroupId = new Map(
    allEventMotos
      .filter(m => m.staggeredGroupId != null)
      .map(m => [m.id, m.staggeredGroupId!])
  );

  // Determine new within-group order from the incoming motoIds sequence
  const groupNewOrder = new Map<number, number[]>(); // groupId → motoIds in new order
  for (const id of motoIds) {
    const gid = idToGroupId.get(id);
    if (gid != null) {
      if (!groupNewOrder.has(gid)) groupNewOrder.set(gid, []);
      groupNewOrder.get(gid)!.push(id);
    }
  }

  // Atomically update motoNumber and re-sync staggeredOrder for affected groups
  await db.transaction(async (tx) => {
    await Promise.all(
      motoIds.map((id, index) =>
        tx.update(motosTable)
          .set({ motoNumber: index + 1 })
          .where(and(eq(motosTable.id, id), eq(motosTable.eventId, eventId)))
      )
    );

    // Re-normalise staggeredOrder so it always matches the motoNumber sequence
    for (const [, members] of groupNewOrder.entries()) {
      await Promise.all(
        members.map((id, i) =>
          tx.update(motosTable)
            .set({ staggeredOrder: i + 1 })
            .where(eq(motosTable.id, id))
        )
      );
    }
  });

  const motos = await db.select().from(motosTable)
    .where(eq(motosTable.eventId, eventId))
    .orderBy(motosTable.motoNumber);

  return res.json(motos.map(m => ({
    ...m,
    lineup: Array.isArray(m.lineup) ? m.lineup : [],
    createdAt: m.createdAt.toISOString(),
    startedAt: m.startedAt?.toISOString() ?? null,
    completedAt: m.completedAt?.toISOString() ?? null,
    pausedAt: m.pausedAt?.toISOString() ?? null,
    totalPausedMs: m.totalPausedMs ?? 0,
  })));
});

// Regenerate lineup for a single moto
router.post("/events/:eventId/motos/:motoId/generate-lineup", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (await rejectOtherClubEvent(res, eventId)) return;
  const motoId = Number(req.params.motoId);
  const body = req.body ?? {};

  const [moto] = await db.select().from(motosTable).where(
    and(eq(motosTable.id, motoId), eq(motosTable.eventId, eventId))
  );
  if (!moto) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });
  if (moto.status === "completed") return res.status(409).json({ error: "This moto is finished, so its lineup can't change." });
  if (!moto.raceClass) return res.status(400).json({ error: "This moto has no class set. Edit the moto and choose a class." });
  const [event] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, eventId));
  const raceClass = moto.raceClass;

  const riders = await loadLineupRiders(eventId, body.useRegistrations === true, raceClass);
  if (riders.length === 0) {
    return res.status(400).json({ error: `No riders are checked in for ${raceClass} yet. Check riders in first, then generate motos.` });
  }
  const pick = gatePickFrom({ gatePickMethod: body.gatePickMethod ?? "random" });
  const seeds = await loadSeedData(eventId, event!.clubId, pick, { seedEventId: optionalId(body.seedEventId), seriesId: optionalId(body.seriesId) }, raceClass);
  if ("error" in seeds) return res.status(400).json({ error: seeds.error });
  const lineup = lineupEntries(seedRiders(riders, pick, raceClass, seeds.data));

  const [updated] = await db.update(motosTable)
    .set({ lineup })
    .where(eq(motosTable.id, motoId))
    .returning();

  return res.json({
    ...updated,
    lineup: Array.isArray(updated.lineup) ? updated.lineup : [],
    createdAt: updated.createdAt.toISOString(),
    startedAt: updated.startedAt?.toISOString() ?? null,
    completedAt: updated.completedAt?.toISOString() ?? null,
    pausedAt: updated.pausedAt?.toISOString() ?? null,
    totalPausedMs: updated.totalPausedMs ?? 0,
  });
});

// Advance top heat finishers into the Main Event lineup (manual trigger)
router.post("/events/:eventId/advance-to-main", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (await rejectOtherClubEvent(res, eventId)) return;
  const { raceClass, topPerHeat = 5 } = req.body ?? {};
  if (!raceClass) return res.status(400).json({ error: "Choose a class." });

  const built = await buildMainLineup(eventId, raceClass, Number(topPerHeat) || 5);
  if (built === "no_heats") return res.status(404).json({ error: "This class has no heat motos yet. Generate motos on the Motos page first." });
  if (built === "no_main") return res.status(404).json({ error: "No main event moto found. Generate lineups first." });
  if (typeof built === "string") return res.status(409).json({ error: "Finish every heat of this class first." });

  const [updated] = await db.update(motosTable)
    .set({ lineup: built.lineup })
    .where(eq(motosTable.id, built.mainId))
    .returning();

  return res.json({
    ...updated,
    lineup: Array.isArray(updated.lineup) ? updated.lineup : [],
    createdAt: updated.createdAt.toISOString(),
    startedAt: updated.startedAt?.toISOString() ?? null,
    completedAt: updated.completedAt?.toISOString() ?? null,
    pausedAt: updated.pausedAt?.toISOString() ?? null,
    totalPausedMs: updated.totalPausedMs ?? 0,
  });
});

export default router;
