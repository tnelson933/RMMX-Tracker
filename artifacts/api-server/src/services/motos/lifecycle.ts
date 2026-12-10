// After a race finishes: points, rider notifications, RM Connect stop, Race Gas
// credits and supercross auto-advance to the main. Moved from routes/motos.ts
// (Phase E) so routes/timing.ts can call it without a route-file import cycle.
import { scoreMotoPoints } from "../scoring/points";
import { db } from "@workspace/db";
import { motosTable, eventsTable, raceResultsTable, pointsTablesTable, riderPushTokensTable } from "@workspace/db";
import { eq, and, inArray, asc } from "drizzle-orm";
import {
  allHeatsFinished,
  autoTopPerHeat,
  mainEventLineup,
  type HeatForMain,
  type HeatResult,
  type LineupEntry,
} from "@workspace/race-day-engine/lineups";
import { sendPushNotifications } from "../../lib/push";
import { sendConnectorCommand } from "../../lib/connectorRelay";
import { armEventReaders } from "../../lib/enduroReaders";
import { accountIdsForRiders } from "../../lib/riderAccess";
import { alertFollowersUpNext } from "../../lib/raceStartAlerts";
import { queueRaceGasCredits } from "../../lib/raceGasCredits";

/**
 * Broadcast a moto start/stop command to any RM Connect apps for the club.
 * Fire-and-forget — never blocks the HTTP response.
 */
export async function notifyConnectors(
  moto: { id: number; eventId: number; name: string; type: string },
  action: "start_moto" | "stop_moto",
): Promise<void> {
  const [event] = await db
    .select({ clubId: eventsTable.clubId, readersActiveAt: eventsTable.readersActiveAt })
    .from(eventsTable)
    .where(eq(eventsTable.id, moto.eventId));
  if (!event) return;
  // An enduro with Activate readers on: finishing a test must not turn the
  // readers off. Send them back on instead (the stop would reach every reader).
  if (action === "stop_moto" && event.readersActiveAt) {
    await armEventReaders(moto.eventId);
    return;
  }
  sendConnectorCommand(event.clubId, {
    type: action,
    motoId: moto.id,
    eventId: moto.eventId,
    motoName: moto.name,
    motoType: moto.type,
  });
}

/** Notify riders who are next up or 3 races away after a moto completes. Fire-and-forget. */
export async function sendRaceNotifications(eventId: number): Promise<void> {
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

// Helper: check if event uses Supercross format (mainEventOnly=true)
export async function getEventFormat(eventId: number): Promise<{ isSupercross: boolean; topPerHeat: number }> {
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
export async function buildMainLineup(eventId: number, raceClass: string, topPerHeat: number | "auto"): Promise<{ mainId: number; lineup: LineupEntry[] } | "no_heats" | "no_main" | "heats_running"> {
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
export async function autoAdvanceToMain(eventId: number, raceClass: string) {
  const built = await buildMainLineup(eventId, raceClass, "auto");
  if (typeof built === "string") return;
  await db.update(motosTable).set({ lineup: built.lineup }).where(eq(motosTable.id, built.mainId));
}

/**
 * Follow-ups once a moto is completed, by the organizer or by the race clock:
 * stop the readers, notify riders who are up next, and in Supercross advance
 * heat finishers to the main.
 */
export async function afterMotoCompleted(moto: typeof motosTable.$inferSelect): Promise<void> {
  notifyConnectors(moto, "stop_moto").catch(() => {});
  // Points from the finishing order (live timing never runs the manual results save).
  scoreMotoPoints(moto.id).catch(() => {});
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
