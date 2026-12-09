import { teamNamesByRider } from "../lib/teams";
import { Router } from "express";
import { computeEventOverall, eventLowerIsBetter } from "../lib/eventOverall";
import { buildContingencyReport } from "../lib/contingencyReport";
import { ENDURO_ALL_CLASSES, loadEnduroRiderClasses, rerankEnduroTest } from "../lib/scoring/enduro";
import { syncEventPublication } from "../lib/resultsVisibility";
import { lapTimeToMs } from "@workspace/race-day-engine/lap-scoring";
import { db } from "@workspace/db";
import { raceResultsTable, motosTable, ridersTable, registrationsTable, eventsTable } from "@workspace/db";
import { eq, and, ne, isNull, isNotNull } from "drizzle-orm";
import { missingPlaceMessage, resultsMissingPlace, scoreMoto } from "@workspace/race-day-engine/points";
import { notifyFollowersOfResults } from "../lib/riderCareer";
import { callerOwnsClub } from "../middleware/accessControl";
import { withMotoLock } from "../services/timing/motoLock";
import { sendRaceDayStats } from "../lib/raceDayStats";
import { queueRaceGasCredits } from "../lib/raceGasCredits";
import { loadScoringSettings, awardSeriesPoints, scoreEnduroEventPoints } from "../services/scoring/points";


/** Slice a lapTimes array to at most lapCount entries. Handles null/undefined gracefully. */
function capLapTimes(lapTimes: unknown, lapCount: number | null | undefined): unknown[] {
  const arr = Array.isArray(lapTimes) ? lapTimes : [];
  if (lapCount != null && lapCount > 0) return arr.slice(0, lapCount);
  return arr;
}

/**
 * Compute points for a single finisher given the event's scoring configuration.
 *
 * scoringMethod values:
 *   "formula"         — evaluate scoringFormula with {position, riders} in scope.
 *   "per_rider"       — 1st gets N pts (total starters), 2nd gets N-1, …, last gets 1.
 *   "highest_points"  — look up position in pointsScale (first entry = 1st place).
 *   "lowest_positions"— look up position in pointsScale; lower total is better (Olympic).
 *   (fallback)        — use hardcoded FALLBACK_POINTS array.
 *
 * mainEventOnly — if true, heats score 0; only moto type "main" scores points.
 * autoDnfEnabled/autoDnfThreshold — riders completing < threshold% of leader laps score 0.
 */

const router = Router();

function getStaffClubId(res: any): number | null {
  const v = res.locals?.staffClubId;
  return typeof v === "number" ? v : null;
}

/**
 * AMA number and bike per rider for an event, taken from non-void registrations.
 * Looked up separately instead of joined so a rider with several class entries
 * never duplicates result rows. Prefers the entry in the result's class.
 */
async function registrationDetailsLookup(eventId: number) {
  const regs = await db.select({
    riderId: registrationsTable.riderId,
    raceClass: registrationsTable.raceClass,
    amaNumber: registrationsTable.amaNumber,
    bikeBrand: registrationsTable.bikeBrand,
  }).from(registrationsTable)
    .where(and(eq(registrationsTable.eventId, eventId), ne(registrationsTable.status, "void")))
    .orderBy(registrationsTable.id);
  const byClass = new Map<string, { amaNumber: string | null; bikeBrand: string | null }>();
  const byRider = new Map<number, { amaNumber: string | null; bikeBrand: string | null }>();
  for (const r of regs) {
    const details = { amaNumber: r.amaNumber ?? null, bikeBrand: r.bikeBrand ?? null };
    const key = `${r.riderId}|${r.raceClass}`;
    if (!byClass.has(key)) byClass.set(key, details);
    if (!byRider.has(r.riderId)) byRider.set(r.riderId, details);
  }
  return (riderId: number, raceClass: string | null) =>
    byClass.get(`${riderId}|${raceClass}`) ?? byRider.get(riderId) ?? { amaNumber: null, bikeBrand: null };
}

/** The signed-in caller's club owns this event (or the caller is a super admin). */
async function callerOwnsEvent(eventId: number, res: any): Promise<boolean> {
  if (res.locals?.callerIsSuperAdmin === true) return true;
  if (typeof res.locals?.callerClubId !== "number") return false;
  const [evt] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, eventId));
  return !!evt && callerOwnsClub(res, evt.clubId);
}

async function checkEventOwnership(eventId: number, staffCId: number | null, res: any): Promise<boolean> {
  if (staffCId === null) return true;
  const [evt] = await db.select({ clubId: eventsTable.clubId }).from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!evt || evt.clubId !== staffCId) { res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." }); return false; }
  return true;
}

router.get("/events/:eventId/results", async (req, res) => {
  const eventId = Number(req.params.eventId);

  // Everyone sees finished motos' results, each marked official (finalized by
  // the organizer) or unofficial. The owning club also sees motos in progress.
  const ownerView = await callerOwnsEvent(eventId, res);

  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  if (!ownerView) {
    const [evt] = await db.select({ status: eventsTable.status }).from(eventsTable).where(eq(eventsTable.id, eventId));
    if (!evt || evt.status === "draft") return res.json([]);
  }

  const results = await db.select({
    id: raceResultsTable.id,
    eventId: raceResultsTable.eventId,
    motoId: raceResultsTable.motoId,
    riderId: raceResultsTable.riderId,
    raceClass: raceResultsTable.raceClass,
    position: raceResultsTable.position,
    totalTime: raceResultsTable.totalTime,
    lapTimes: raceResultsTable.lapTimes,
    points: raceResultsTable.points,
    dnf: raceResultsTable.dnf,
    dns: raceResultsTable.dns,
    bibNumber: raceResultsTable.bibNumber,
    motoName: motosTable.name,
    lapCount: motosTable.lapCount,
    timeLimitMs: motosTable.timeLimitMs,
    motoStatus: motosTable.status,
    motoType: motosTable.type,
    resultsFinalizedAt: motosTable.resultsFinalizedAt,
    firstName: ridersTable.firstName,
    lastName: ridersTable.lastName,
  }).from(raceResultsTable)
    .leftJoin(motosTable, eq(raceResultsTable.motoId, motosTable.id))
    .leftJoin(ridersTable, eq(raceResultsTable.riderId, ridersTable.id))
    .where(eq(raceResultsTable.eventId, eventId))
    .orderBy(raceResultsTable.position);
  const regDetails = await registrationDetailsLookup(eventId);
  // Group race: the team's result is filed under its captain; show the team.
  const teamNames = await teamNamesByRider(eventId);
  // Olympic tables rank the overall lowest first; the pages need to know.
  const lowerIsBetter = await eventLowerIsBetter(eventId);

  return res.json(results.filter(r => ownerView || r.motoStatus === "completed").map(r => ({
    id: r.id,
    eventId: r.eventId,
    motoId: r.motoId,
    // Practice isn't finalized; everything else is unofficial until it is.
    official: r.resultsFinalizedAt != null || r.motoType === "practice",
    motoType: r.motoType ?? "heat",
    lowerIsBetter,
    motoName: r.motoName || "",
    riderId: r.riderId,
    riderName: teamNames.get(r.riderId) ?? `${r.firstName} ${r.lastName}`,
    raceClass: r.raceClass,
    position: r.position,
    totalTime: r.totalTime,
    lapTimes: capLapTimes(r.lapTimes, r.timeLimitMs ? null : r.lapCount),
    points: r.points,
    dnf: r.dnf,
    dns: r.dns,
    bibNumber: r.bibNumber,
    amaNumber: regDetails(r.riderId, r.raceClass).amaNumber,
    bikeBrand: regDetails(r.riderId, r.raceClass).bikeBrand,
  })));
});

router.post("/events/:eventId/results", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const { motoId, results: riderResults } = req.body;
  if (!motoId || !Array.isArray(riderResults)) return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });

  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, Number(motoId)));
  // The moto must belong to this (ownership-checked) event, or results could be written into another club's race.
  if (!moto || moto.eventId !== eventId) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });
  const raceClass = moto.raceClass;
  const motoType: string = (moto as any).type ?? "heat";
  const isEnduroTest = motoType === "enduro_test";
  // Enduro tests are "All Classes"; each result is scored in the rider's class.
  const enduroClasses = isEnduroTest ? await loadEnduroRiderClasses(eventId) : null;
  const classFor = (r: any): string => {
    if (!enduroClasses) return raceClass;
    const sent = typeof r.raceClass === "string" ? r.raceClass.trim() : "";
    return enduroClasses.get(Number(r.riderId)) ?? (sent && sent !== ENDURO_ALL_CLASSES ? sent : raceClass);
  };

  // Every rider needs a finishing place (enduro places come from run times).
  const unplaced = isEnduroTest ? [] : resultsMissingPlace(riderResults as Array<{ position?: unknown }>);
  if (unplaced.length > 0) return res.status(400).json({ error: missingPlaceMessage(unplaced[0] as { riderName?: unknown; bibNumber?: unknown }) });

  // Points from the finishing order, with the event's table and the club's Auto DNF (race-day engine).
  const settings = await loadScoringSettings(eventId);
  const pointsFor = scoreMoto(riderResults.map((r: any) => ({
    position: r.position,
    dnf: !!r.dnf,
    dns: !!r.dns,
    lapsCompleted: Array.isArray(r.lapTimes) ? r.lapTimes.length : 0,
  })), settings, motoType);

  // ── Delete existing results for this moto then re-insert (atomic) ────────
  const inserted: Record<string, unknown>[] = [];
  // Under the moto's lock so a late crossing can't rewrite a rider's laps mid-save.
  await withMotoLock(motoId, () => db.transaction(async (tx) => {
    await tx.delete(raceResultsTable).where(eq(raceResultsTable.motoId, motoId));

    for (const [i, r] of (riderResults as any[]).entries()) {
      const points = pointsFor[i];

      // Don't cap laps by lapCount for time-limit motos — extra laps after the flag are valid
      // Stored as milliseconds, like live timing (the page sends "1:05.32" text).
      const cappedLaps = capLapTimes(r.lapTimes || [], (moto as any).timeLimitMs ? null : (moto as any).lapCount)
        .map(lapTimeToMs)
        .filter((ms): ms is number => ms != null);
      const [result] = await tx.insert(raceResultsTable).values({
        eventId, motoId, riderId: r.riderId, raceClass: classFor(r),
        position:  r.position,
        totalTime: r.totalTime || null,
        lapTimes:  cappedLaps,
        points,
        dnf:       r.dnf || false,
        dns:       r.dns || false,
        bibNumber: r.bibNumber || null,
      }).returning();
      inserted.push(result as Record<string, unknown>);
    }

    // Mark moto as completed
    await tx.update(motosTable).set({ status: "completed" }).where(eq(motosTable.id, motoId));
  }));

  if (isEnduroTest) {
    // Positions come from run times within each class; points from the event overall.
    await withMotoLock(Number(motoId), () => rerankEnduroTest(Number(motoId)));
    await scoreEnduroEventPoints(eventId);
    const fresh = await db.select().from(raceResultsTable).where(eq(raceResultsTable.motoId, Number(motoId)));
    const byId = new Map(fresh.map(r => [r.id, r]));
    for (let i = 0; i < inserted.length; i++) {
      const latest = byId.get(inserted[i].id as number);
      if (latest) inserted[i] = latest as unknown as Record<string, unknown>;
    }
  } else {
    awardSeriesPoints(eventId, raceClass, motoId);
  }

  return res.status(201).json(inserted.map(r => ({
    id: r.id,
    eventId: r.eventId,
    motoId: r.motoId,
    motoName: moto.name,
    riderId: r.riderId,
    riderName: "",
    raceClass: r.raceClass,
    position: r.position,
    totalTime: r.totalTime,
    lapTimes: Array.isArray(r.lapTimes) ? r.lapTimes : [],
    points: r.points,
    dnf: r.dnf,
    dns: r.dns,
    bibNumber: r.bibNumber,
  })));
});

function formatMs(ms: number): string {
  if (ms <= 0) return "0:00.00";
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const centis = Math.floor((ms % 1000) / 10);
  return `${minutes}:${String(seconds).padStart(2, "0")}.${String(centis).padStart(2, "0")}`;
}

router.patch("/events/:eventId/results/:resultId/laps", async (req, res) => {
  const userId = (req.session as any).userId;
  if (!userId) { res.status(401).json({ error: "You're signed out. Sign in again, then try once more." }); return; }

  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;

  const resultId = Number(req.params.resultId);
  const { lapTimes } = req.body as { lapTimes?: unknown };

  if (!Array.isArray(lapTimes) || lapTimes.some((t) => typeof t !== "number")) {
    res.status(400).json({ error: "Some lap times aren't valid. Check the times and try again." });
    return;
  }

  // Fetch the moto's lapCount to enforce the cap
  const [existingResult] = await db.select({ motoId: raceResultsTable.motoId })
    .from(raceResultsTable)
    .where(and(eq(raceResultsTable.id, resultId), eq(raceResultsTable.eventId, eventId)));
  if (!existingResult) { res.status(404).json({ error: "This result couldn't be found. It may have been deleted. Refresh the page and try again." }); return; }

  const [lapMoto] = await db.select({ lapCount: motosTable.lapCount, type: motosTable.type, status: motosTable.status })
    .from(motosTable).where(eq(motosTable.id, existingResult.motoId));

  const cappedLapTimes = capLapTimes(lapTimes as number[], lapMoto?.lapCount) as number[];
  const totalMs = cappedLapTimes.reduce((s, t) => s + t, 0);
  const totalTime = cappedLapTimes.length > 0 ? formatMs(totalMs) : null;

  const [updated] = await db
    .update(raceResultsTable)
    .set({ lapTimes: cappedLapTimes, totalTime })
    .where(and(eq(raceResultsTable.id, resultId), eq(raceResultsTable.eventId, eventId)))
    .returning();

  if (!updated) { res.status(404).json({ error: "This result couldn't be found. It may have been deleted. Refresh the page and try again." }); return; }

  if (lapMoto?.type === "enduro_test") {
    await withMotoLock(existingResult.motoId, () => rerankEnduroTest(existingResult.motoId));
    if (lapMoto.status === "completed") await scoreEnduroEventPoints(eventId);
  }

  res.json({ id: updated.id, lapTimes: updated.lapTimes, totalTime: updated.totalTime });
});

router.post("/events/:eventId/results/publish", async (req, res) => {
  const eventId = Number(req.params.eventId);
  if (!await checkEventOwnership(eventId, getStaffClubId(res), res)) return;
  const { published } = req.body;

  // Results are finalized moto by moto now; this switch (older pages and the
  // desktop app) finalizes, or reopens, every finished moto at once.
  await db.update(motosTable)
    .set({ resultsFinalizedAt: published === true ? new Date() : null })
    .where(and(
      eq(motosTable.eventId, eventId),
      eq(motosTable.status, "completed"),
      ne(motosTable.type, "practice"),
      published === true ? isNull(motosTable.resultsFinalizedAt) : isNotNull(motosTable.resultsFinalizedAt),
    ));
  const newlyPublished = await syncEventPublication(eventId);
  // Tell followers their riders' results are in (only when the event first becomes official).
  if (newlyPublished) {
    void notifyFollowersOfResults(eventId);
    void sendRaceDayStats(eventId).catch(err => req.log?.error({ err: err?.message }, "[stats-email] failed"));
    void queueRaceGasCredits(eventId);
  }

  return res.json({ ok: true, published });
});

// ── Brand contingency report ─────────────────────────────────────────────────
// Each brand the event offers contingency with, and the finishers who ran it
// (bike brand or a listed sponsor), from the class overall. Promoters send this
// to each brand (or upload it to XTRM); the brand applies its own rules.
router.get("/events/:eventId/contingency-report", async (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const eventId = Number(req.params.eventId);
  const [event] = await db.select({
    id: eventsTable.id, clubId: eventsTable.clubId, name: eventsTable.name, date: eventsTable.date,
    contingencyBrands: eventsTable.contingencyBrands,
  }).from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  const staffCId = getStaffClubId(res);
  if (staffCId !== null) {
    if (event.clubId !== staffCId) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  } else if (event.clubId !== session.clubId && session.role !== "super_admin") {
    return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  const overall = await computeEventOverall(eventId);
  // Official once every finished race counted here has been finalized.
  const counted = await db.select({ finalizedAt: motosTable.resultsFinalizedAt }).from(motosTable)
    .where(and(eq(motosTable.eventId, eventId), eq(motosTable.status, "completed"), ne(motosTable.type, "practice")));
  const official = overall.format === "enduro"
    ? !!overall.official
    : counted.length > 0 && counted.every(m => m.finalizedAt != null);

  const regs = await db.select({
    riderId: registrationsTable.riderId,
    raceClass: registrationsTable.raceClass,
    amaNumber: registrationsTable.amaNumber,
    bikeBrand: registrationsTable.bikeBrand,
    bikeModel: registrationsTable.bikeModel,
    bikeYear: registrationsTable.bikeYear,
    sponsors: registrationsTable.sponsors,
    firstName: ridersTable.firstName,
    lastName: ridersTable.lastName,
  }).from(registrationsTable)
    .innerJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
    .where(and(eq(registrationsTable.eventId, eventId), ne(registrationsTable.status, "void")))
    .orderBy(registrationsTable.id);
  const teamNames = await teamNamesByRider(eventId);
  // The entry in the result's class, else the rider's first entry.
  const details = (riderId: number, raceClass: string) => {
    const r = regs.find(x => x.riderId === riderId && x.raceClass === raceClass) ?? regs.find(x => x.riderId === riderId);
    const team = teamNames.get(riderId);
    return r ? {
      firstName: team ?? r.firstName ?? "", lastName: team ? "" : r.lastName ?? "", amaNumber: r.amaNumber ?? null,
      bikeBrand: r.bikeBrand, bikeModel: r.bikeModel ?? null, bikeYear: r.bikeYear ?? null, sponsors: r.sponsors,
    } : null;
  };

  return res.json({
    eventId,
    eventName: event.name,
    eventDate: String(event.date).slice(0, 10),
    official,
    brands: buildContingencyReport((event.contingencyBrands as string[] | null) ?? [], overall.classes, details),
  });
});

// ── AMA Export CSV ─────────────────────────────────────────────────────────────
router.get("/events/:eventId/ama-export", async (req, res) => {
  const session = req.session as any;
  if (!session?.userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const eventId = Number(req.params.eventId);

  const [event] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  const staffCId = getStaffClubId(res);
  if (staffCId !== null) {
    if (event.clubId !== staffCId) return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  } else if ((event as any).clubId !== session.clubId && session.role !== "super_admin") {
    return res.status(403).json({ error: "Your account doesn't have access to this. If it should, ask your club's owner to check your role on the Team page." });
  }

  const results = await db.select({
    riderId: raceResultsTable.riderId,
    motoId: raceResultsTable.motoId,
    position: raceResultsTable.position,
    raceClass: motosTable.raceClass,
    motoNumber: motosTable.motoNumber,
    firstName: ridersTable.firstName,
    lastName: ridersTable.lastName,
    city: ridersTable.city,
    homeState: ridersTable.homeState,
    resultClass: raceResultsTable.raceClass,
    bibNumber: raceResultsTable.bibNumber,
  }).from(raceResultsTable)
    .innerJoin(motosTable, eq(raceResultsTable.motoId, motosTable.id))
    .innerJoin(ridersTable, eq(raceResultsTable.riderId, ridersTable.id))
    .where(eq(motosTable.eventId, eventId));
  const amaRegDetails = await registrationDetailsLookup(eventId);

  // Also get homeState from riders (stored as separate column)
  const riderIds = [...new Set(results.map(r => r.riderId))];

  // Collect homeState via raw column access
  const riderHomeStateMap = new Map<number, string>();
  if (riderIds.length > 0) {
    const { sql: sqlTag } = await import("drizzle-orm");
    const homeStateRows = await db.execute(
      // Build "IN ($1, $2, …)": interpolating the array directly made "ANY(($1,$2))", which Postgres rejects.
      sqlTag`SELECT id, home_state FROM riders WHERE id IN (${sqlTag.join(riderIds.map(id => sqlTag`${id}`), sqlTag`, `)})`
    );
    for (const row of homeStateRows.rows as Array<{ id: number; home_state: string | null }>) {
      riderHomeStateMap.set(Number(row.id), row.home_state ?? "");
    }
  }

  const amaEventId = (event as any).amaEventId ?? "";
  const eventDate = event.date ? String(event.date).substring(0, 10) : "";
  const trackName = event.trackName ?? event.name;

  const escCsv = (v: unknown): string => {
    const s = String(v ?? "");
    if (s.includes(",") || s.includes('"') || s.includes("\n")) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };

  const header = ["AMA Event ID", "Event Name", "Event Date", "Track Name", "Class", "Moto", "AMA #", "Bib #", "First Name", "Last Name", "Hometown", "State", "Overall Position"].join(",");

  const rows: string[] = [header];
  for (const r of results) {
    rows.push([
      escCsv(amaEventId),
      escCsv(event.name),
      escCsv(eventDate),
      escCsv(trackName),
      escCsv(r.raceClass),
      escCsv(r.motoNumber),
      escCsv(amaRegDetails(r.riderId, r.resultClass ?? r.raceClass).amaNumber ?? ""),
      escCsv(r.bibNumber ?? ""),
      escCsv(r.firstName ?? ""),
      escCsv(r.lastName ?? ""),
      escCsv(r.city ?? ""),
      escCsv(r.homeState ?? riderHomeStateMap.get(r.riderId) ?? ""),
      escCsv(r.position ?? ""),
    ].join(","));
  }

  const filename = `ama-export-event-${eventId}.csv`;
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  return res.send(rows.join("\n"));
});

export default router;
