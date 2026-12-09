// The RMonitor bridge feed, snapshot and status (rfid_bridge.py --rmonitor).
// Split from routes/timing.ts (Phase F); mounted by it in the original route order.
import { Router } from "express";
import { db } from "@workspace/db";
import { motosTable } from "@workspace/db";
import { eq, and, asc, desc, sql } from "drizzle-orm";
import { getStaffClubId } from "../middleware/staffClub";
import { rmonitorSubscribe, rmonitorUnsubscribe, rmonitorClientCount } from "../services/timing/liveFeeds";
import { buildLeaderboard } from "../services/timing/leaderboard";
import { buildRMonitorLines } from "../services/timing/rmonitor";
import { _processCrossing } from "../services/timing/crossings";
import { checkEventClubAccess } from "./timing-shared";

const router = Router();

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

export default router;
