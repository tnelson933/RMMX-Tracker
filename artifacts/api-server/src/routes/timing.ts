import { withMotoLock } from "../services/timing/motoLock";
import { Router } from "express";
import { formatLapTime } from "@workspace/race-day-engine/leaderboard";
import { sseBroadcast, rmonitorClientCount } from "../services/timing/liveFeeds";
import { buildLeaderboard } from "../services/timing/leaderboard";
import { buildAnnouncementScript, updateSharedAnnouncer, startSharedAnnouncer, publishTimingSnapshot, resetSharedAnnouncer } from "../services/timing/announcer";
import { rescoreRiderInMoto, completeMotoNow, completeTimedMotoIfFinished, resolveCrossingRider, EnduroCrossingRejected, publicIngestError, rescoreEnduroRider, _processCrossing, processCrossing, RiderMotoFinishedError, motoForRider } from "../services/timing/crossings";
import ingestRoutes from "./timing-ingest";
import liveRoutes from "./timing-live";
import rmonitorRoutes from "./timing-rmonitor";
import announceRoutes from "./timing-announce";
export { handleFacilityCrossing, handlePing } from "./timing-ingest";

// ── Re-exports ─────────────────────────────────────────────────────────────────
// routes/timing.ts was split in Phase F. The routes are in timing-ingest,
// timing-live, timing-rmonitor and timing-announce (mounted below); the services
// are in services/timing/. This file re-exports what it exported before, so
// importers are unchanged.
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

// Route order matters to Express: the groups are mounted in the order they were
// declared in when this was one file.
const router = Router();
router.use(ingestRoutes);
router.use(liveRoutes);
router.use(rmonitorRoutes);
router.use(announceRoutes);

export default router;
