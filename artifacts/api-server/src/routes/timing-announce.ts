// Organizer-triggered announcer calls (moto start and manual announcements).
// Split from routes/timing.ts (Phase F); mounted by it in the original route order.
import { announcerSpeechLimit } from "../lib/routeLimits";
import { Router } from "express";
import { textToSpeech } from "@workspace/integrations-openai-ai-server/audio";
import {
  buildAnnouncementScript as buildRaceAnnouncementScript,
  type AnnouncerEntry,
  type AnnouncerPositionChange,
} from "../lib/announcerScript";
import { ANNOUNCER_VOICE_INSTRUCTIONS, buildStartScript } from "../services/timing/announcer";
import { _processCrossing } from "../services/timing/crossings";

const router = Router();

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
