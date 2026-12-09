// The shared race announcer: per-moto announcer state and sequencing, call
// scripts, speech generation and the published timing snapshot that drives it.
// Moved from routes/timing.ts (Phase F); behaviour unchanged.
import { db } from "@workspace/db";
import { motosTable } from "@workspace/db";
import { eq, and, isNotNull, isNull, lt, sql, inArray } from "drizzle-orm";
import { speakScript } from "@workspace/integrations-openai-ai-server/audio";
import {
  advanceAnnouncerLifecycle,
  createAnnouncerLifecycleState,
  hydrateAnnouncerLifecycle,
  type AnnouncerLifecycleState,
} from "../../lib/announcerLifecycle";
import {
  buildAnnouncement,
  type AnnouncementMood,
  type AnnouncerEntry,
} from "../../lib/announcerScript";
import { type AnnouncerEvent, sseBroadcast, broadcastAnnouncement } from "./liveFeeds";
import type { LeaderboardSnapshot } from "./leaderboard";

type AnnouncerState = {
  sequence: number;
  lifecycle: AnnouncerLifecycleState;
  currentEvent: AnnouncerEvent | null;
  pending: Promise<void>;
  retrySnapshot: LeaderboardSnapshot | null;
};

const announcerStates = new Map<number, AnnouncerState>();
export const announcerAudio = new Map<string, { buffer: Buffer; createdAt: number }>();
const ANNOUNCER_CLIP_WINDOW_MS = 20_000;

export function getAnnouncerState(motoId: number): AnnouncerState {
  let state = announcerStates.get(motoId);
  if (!state) {
    state = {
      sequence: 0,
      lifecycle: createAnnouncerLifecycleState(),
      currentEvent: null,
      pending: Promise.resolve(),
      retrySnapshot: null,
    };
    announcerStates.set(motoId, state);
  }
  return state;
}

export function activeAnnouncement(state: AnnouncerState): AnnouncerEvent | null {
  if (!state.currentEvent) return null;
  const ageMs = Date.now() - new Date(state.currentEvent.createdAt).getTime();
  return ageMs <= ANNOUNCER_CLIP_WINDOW_MS ? state.currentEvent : null;
}

// ── Announcer voice & script generation ──────────────────────────────────────

export const ANNOUNCER_VOICE_INSTRUCTIONS = `You are a booming, deep-voiced professional motorsports announcer — the voice of Supercross and AMA motocross. \
Deliver every word with maximum energy, drama, and passion. \
Speak in a powerful, resonant baritone. Vary your pacing — build tension, pause on big moments, then hit the crowd with explosive energy. \
Sound like you are in a packed stadium with 60,000 fans on their feet. Every race is the most important race in the world.`;

// The live race calls build like a real broadcast: steady and conversational on
// routine laps, lifting for battles and passes, big at the white flag and the
// checkered flag. Shouting every line flattens it.
const CALL_VOICE_BASE = "Voice: a seasoned American motocross and supercross TV play-by-play announcer, calling the race live from the booth. \
Natural, fluent and quick, like reacting to what you see, never reading. Say rider numbers the racing way. \
Read the text exactly as written; add nothing.";
const CALL_VOICE_MOOD: Record<AnnouncementMood | "start", string> = {
  start: "Delivery: sudden burst of excitement as the gate drops; fast, punchy, rising.",
  steady: "Delivery: confident, brisk and conversational; medium energy, clear and crisp.",
  rising: "Delivery: building excitement, a little faster and louder, urgency in the voice.",
  excited: "Delivery: big excitement, fast and emphatic, punch the key words.",
  peak: "Delivery: peak excitement on the first sentence, a roar of celebration, then settle slightly for the rest.",
};
const callVoice = (mood: AnnouncementMood | "start") => `${CALL_VOICE_BASE}\n${CALL_VOICE_MOOD[mood]}`;

/** How late a call may be produced and still be worth playing. */
const CALL_MAX_AGE_MS: Record<AnnouncerEvent["kind"], number> = {
  start: 20_000,
  lap: 25_000,
  extra_lap: 25_000,
  time_expired: 20_000,
  finish: 120_000,
};

/** Pick a random element from an array. */
export function pick<T>(arr: T[]): T { return arr[Math.floor(Math.random() * arr.length)]; }

/**
 * Expand common abbreviations in moto/class names so the TTS engine
 * pronounces them correctly.
 *   "Div 1" → "Division 1"   "Div1" → "Division 1"
 *   "Div." → "Division"
 */
function expandAbbrev(s: string | null): string | null {
  if (!s) return s;
  return s.replace(/\bDiv\.?\s*(\d*)/gi, (_, n) => n ? `Division ${n}` : "Division").trim();
}

/** Build a fact-only race-start script from known data — no invented history or countdowns. */
export function buildStartScript(opts: {
  typeLabel: string;
  raceClass: string | null;
  motoName: string | null;
  riders: Array<{ bibNumber: string | null; riderName: string | null }>;
}): string {
  const { typeLabel, riders } = opts;
  const raceClass = expandAbbrev(opts.raceClass);
  const motoName  = expandAbbrev(opts.motoName);

  const openings = [
    "Alright folks, eyes on the track — it is race time!",
    "Your attention please everyone — we are about to get underway!",
    "Let's get loud in here — it's time to race!",
    "Alright ladies and gentlemen — here we go!",
    "Listen up everybody — this next moto is ready to go!",
  ];

  const classIntros = raceClass
    ? [
        `Coming to the gate right now — ${raceClass}, ${typeLabel}!`,
        `Up next on track — the ${raceClass} ${typeLabel}!`,
        `We have the ${raceClass} ${typeLabel} ready to go!`,
        `The gate is set — ${raceClass}, ${typeLabel} is up!`,
        `Next up — ${raceClass} in the ${typeLabel}!`,
      ]
    : [
        `Coming to the gate — the ${typeLabel} is up!`,
        `Next on track — the ${typeLabel} is ready to go!`,
        `The ${typeLabel} is set — here we go!`,
      ];

  const validRiders = riders.filter(r => r.riderName);

  let riderLine = "";
  if (validRiders.length > 0) {
    const names = validRiders.map(r =>
      r.bibNumber ? `number ${r.bibNumber}, ${r.riderName}` : r.riderName!
    );
    const listStr = names.length === 1
      ? names[0]
      : names.slice(0, -1).join("; ") + "; and " + names[names.length - 1];
    const riderIntros = [
      `Taking the gate today: ${listStr}.`,
      `At the gate we have: ${listStr}.`,
      `Lined up and ready: ${listStr}.`,
      `Our competitors for this moto: ${listStr}.`,
    ];
    riderLine = pick(riderIntros);
  }

  const closings = [
    "Let's hear it for these riders — let's race!",
    "Give it up for the competitors — it's race time!",
    "Get on your feet, folks — this moto is about to get underway!",
    "What a field — let's see what they've got on track today!",
    "Buckle up — this one is about to go!",
  ];

  const parts = [pick(openings), pick(classIntros)];
  if (motoName) parts.push(`This is ${motoName}.`);
  if (riderLine) parts.push(riderLine);
  parts.push(pick(closings));
  return parts.join(" ");
}

function buildRaceUnderwayScript(opts: {
  typeLabel: string;
  raceClass: string | null;
  motoName: string | null;
}): string {
  const raceClass = expandAbbrev(opts.raceClass);
  const motoName = expandAbbrev(opts.motoName);
  return [
    pick([
      "The gate has dropped — we are racing!",
      "And they are off — this race is underway!",
      "Here we go — racing is live on track!",
    ]),
    raceClass ? `${raceClass}, ${opts.typeLabel} is underway.` : `The ${opts.typeLabel} is underway.`,
    motoName ? `This is ${motoName}.` : null,
  ].filter(Boolean).join(" ");
}

// ── Announcement script builder (pure code — no LLM needed) ───────────────────

interface Top5Entry {
  position: number;
  riderName: string;
  laps: number;
  lastLap: string | null;
  gap: string;
  dnf?: boolean;
  dns?: boolean;
}

interface PositionChange {
  riderName: string;
  from: number;
  to: number;
}

export function buildAnnouncementScript(opts: {
  lapCompleted: number;
  top5: Top5Entry[];
  positionChanges: PositionChange[];
  kind: "lap" | "extra_lap" | "time_expired" | "finish";
  timeRemainingMs?: number | null;
  lapsRemaining?: number | null;
  extraLapsRemaining?: number;
}): string {
  const {
    lapCompleted,
    top5,
    positionChanges,
    kind,
    timeRemainingMs = null,
    lapsRemaining = null,
    extraLapsRemaining,
  } = opts;
  const isComplete = kind === "finish";

  const ORDINALS = ["", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
  const CARDINALS = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];

  function posWord(n: number): string {
    return n <= 5 ? ORDINALS[n] : `${n}th`;
  }

  // Parse "M:SS.cc" gap string → natural English
  function gapToSpeech(gap: string): string | null {
    if (!gap || gap === "Leader" || gap === "—") return null;
    // Never say "N laps back" — lap-down riders are excluded by the caller;
    // if one slips through, silently omit rather than speak confusing lap counts.
    if (/^\+\d+\s+laps?/.test(gap)) return null;
    const timeMatch = gap.match(/^\+(\d+):(\d+)\.(\d+)/);
    if (!timeMatch) return null;
    const mins = parseInt(timeMatch[1]);
    const secs = parseInt(timeMatch[2]);
    const cents = parseInt(timeMatch[3]);
    if (mins === 0) {
      const tenths = Math.round(cents / 10);
      return tenths > 0 ? `${secs} point ${tenths} seconds back` : `${secs} seconds back`;
    }
    const tenths = Math.round(cents / 10);
    const secStr = tenths > 0 ? `${secs} point ${tenths} seconds` : `${secs} seconds`;
    return `${mins} minute${mins > 1 ? "s" : ""} and ${secStr} back`;
  }

  // Format one lap time "M:SS.cc" → natural speech. Never use total race time
  // in an announcer script: the useful facts are a lap and a same-lap gap.
  function lapToSpeech(t: string | null): string | null {
    if (!t) return null;
    const m = t.match(/^(\d+):(\d+)\.(\d+)/);
    if (!m) return null;
    const mins = parseInt(m[1]);
    const secs = parseInt(m[2]);
    const cents = parseInt(m[3]);
    const tenths = Math.round(cents / 10);
    const secStr = tenths > 0 ? `${secs} point ${tenths}` : String(secs);
    if (mins === 0) return `${secStr} seconds`;
    return `${mins} minute${mins > 1 ? "s" : ""} and ${secStr} seconds`;
  }

  function numberWord(n: number): string {
    return n >= 0 && n < CARDINALS.length ? CARDINALS[n] : String(n);
  }

  function remainingLapsSpeech(n: number): string {
    if (n <= 0) return "No laps remain";
    return `${numberWord(n)} lap${n === 1 ? "" : "s"} remaining`;
  }

  function remainingExtraLapsSpeech(n: number): string {
    if (n <= 0) return "No extra laps remain";
    return `${numberWord(n)} extra lap${n === 1 ? "" : "s"} remaining`;
  }

  function remainingTimeSpeech(ms: number): string {
    const totalSeconds = Math.max(0, Math.round(ms / 1_000));
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    if (mins > 0) {
      return `${mins} minute${mins === 1 ? "" : "s"}${secs ? ` and ${secs} second${secs === 1 ? "" : "s"}` : ""} remaining`;
    }
    return `${secs} second${secs === 1 ? "" : "s"} remaining`;
  }

  const parts: string[] = [];

  if (kind === "time_expired") {
    const extra = Math.max(0, extraLapsRemaining ?? 0);
    parts.push(pick([
      "Time is up!",
      "The race clock has expired!",
      "The time limit is up!",
    ]));
    parts.push(`${remainingExtraLapsSpeech(extra)}.`);
    return parts.join(" ");
  }

  if (kind === "extra_lap") {
    const extra = Math.max(0, extraLapsRemaining ?? 0);
    parts.push(pick([
      "An extra lap is complete.",
      "That's another extra lap in the books.",
      "They have completed another extra lap.",
    ]));
    parts.push(`${remainingExtraLapsSpeech(extra)}.`);
  }

  if (isComplete) {
    parts.push(pick([
      "Checkered flag!",
      "That's the checkered flag!",
      "And there it is — checkered flag!",
      "We have a winner!",
    ]));
    const winner = top5[0];
    if (winner) {
      const lapStr = lapToSpeech(winner.lastLap);
      parts.push(pick([
        `${winner.riderName} takes the win${lapStr ? ` after a final lap of ${lapStr}` : ""}!`,
        `${winner.riderName} crosses the line first${lapStr ? ` with a ${lapStr} final lap` : ""}!`,
        `It's ${winner.riderName} for the win${lapStr ? ` after a ${lapStr} lap` : ""}!`,
      ]));
    }
    if (top5[1]) parts.push(pick([
      `${top5[1].riderName} crosses in second.`,
      `${top5[1].riderName} finishes second.`,
      `Second place goes to ${top5[1].riderName}.`,
    ]));
    if (top5[2]) parts.push(pick([
      `${top5[2].riderName} rounds out the podium.`,
      `${top5[2].riderName} takes third.`,
      `And ${top5[2].riderName} in third — completing the podium.`,
    ]));
    if (top5[3]) parts.push(`${top5[3].riderName} finishes fourth.`);
  } else {
    // Lead with position changes first — most dramatic
    for (const change of positionChanges) {
      if (change.to < change.from) {
        parts.push(pick([
          `${change.riderName} makes a move — up to ${posWord(change.to)}!`,
          `${change.riderName} is charging — moving up to ${posWord(change.to)}!`,
          `What a pass — ${change.riderName} into ${posWord(change.to)}!`,
          `${change.riderName} makes it happen — up to ${posWord(change.to)} position!`,
        ]));
      }
    }

    if (kind === "lap") {
      // Lap callout
      const lapStr = lapCompleted < CARDINALS.length ? CARDINALS[lapCompleted] : String(lapCompleted);
      parts.push(pick([
        `Lap ${lapStr} is complete.`,
        `That's lap ${lapStr} in the books.`,
        `Through lap ${lapStr} now.`,
        `Lap ${lapStr} done.`,
      ]));
    }

    // Leader
    const leader = top5[0];
    if (leader) {
      const lapStr = lapToSpeech(leader.lastLap);
      parts.push(pick([
        `${leader.riderName} leads${lapStr ? ` with a ${lapStr} lap` : ""}.`,
        `${leader.riderName} out front${lapStr ? ` on a ${lapStr} lap` : ""}.`,
        `${leader.riderName} in the lead${lapStr ? ` after a ${lapStr} lap` : ""}.`,
      ]));
    }

    if (kind === "lap") {
      if (timeRemainingMs != null) {
        parts.push(`The clock shows ${remainingTimeSpeech(timeRemainingMs)}.`);
      } else if (lapsRemaining != null) {
        parts.push(`${remainingLapsSpeech(Math.max(0, lapsRemaining))}.`);
      }
    }

    // P2–P5: only call out riders who are on the same lap as the leader.
    // A rider who is laps down does not have a meaningful positional
    // relationship to the leader — saying "in second, 2 laps back" is
    // both misleading and incorrect when most of the field hasn't yet
    // crossed the timing line.
    const leaderLaps = leader?.laps ?? 0;
    for (let i = 1; i < Math.min(top5.length, 5); i++) {
      const r = top5[i];
      if (r.dnf || r.dns) continue;
      if (r.laps < leaderLaps) continue; // skip riders who are a lap or more behind
      const gapStr = gapToSpeech(r.gap);
      if (gapStr) {
        parts.push(pick([
          `${r.riderName} running ${posWord(r.position)}, ${gapStr}.`,
          `${r.riderName} in ${posWord(r.position)}, ${gapStr}.`,
          `${posWord(r.position).charAt(0).toUpperCase() + posWord(r.position).slice(1)} place — ${r.riderName}, ${gapStr}.`,
        ]));
      } else {
        parts.push(`${r.riderName} in ${posWord(r.position)}.`);
      }
    }
  }

  return parts.join(" ");
}

async function createSharedAnnouncement(
  motoId: number,
  state: AnnouncerState,
  kind: AnnouncerEvent["kind"],
  lap: number,
  call: { script: string; mood: AnnouncementMood | "start"; eventAtMs: number },
  label: string,
  persistMarker?: () => Promise<number | null>,
) {
  const tooOld = () => Date.now() - call.eventAtMs > CALL_MAX_AGE_MS[kind];
  // Nothing worth saying (a quiet lap), or the moment has passed (e.g. reads
  // that arrived late in a desktop sync): mark it handled so it never replays.
  if (!call.script || tooOld()) {
    if (persistMarker) await persistMarker();
    return;
  }
  const audioBuffer = await speakScript(call.script, { voice: "onyx", instructions: callVoice(call.mood) });
  const persistedSequence = persistMarker ? await persistMarker() : null;
  if (persistMarker && persistedSequence == null) return;
  if (tooOld()) return;
  const sequence = persistedSequence ?? state.sequence + 1;
  state.sequence = Math.max(state.sequence, sequence);
  const id = `${motoId}-${Date.now()}-${sequence}`;
  announcerAudio.set(id, { buffer: audioBuffer, createdAt: Date.now() });
  const announcement: AnnouncerEvent = {
    id,
    sequence,
    kind,
    lap,
    createdAt: new Date().toISOString(),
    eventAt: new Date(call.eventAtMs).toISOString(),
    audioUrl: `/api/timing/announcer-audio/${id}`,
    label,
  };
  state.currentEvent = announcement;
  broadcastAnnouncement(motoId, announcement);
  setTimeout(() => announcerAudio.delete(id), 10 * 60_000).unref?.();
}

async function processSharedAnnouncer(snapshot: LeaderboardSnapshot): Promise<void> {
  const state = getAnnouncerState(snapshot.motoId);
  state.sequence = Math.max(state.sequence, snapshot.announcerSequence);
  const active = snapshot.leaderboard.filter(r => !r.dnf && !r.dns);
  hydrateAnnouncerLifecycle(state.lifecycle, {
    started: !!snapshot.announcerStartedAt,
    finished: !!snapshot.announcerFinishedAt,
    lastAnnouncedLap: snapshot.announcerLastLap,
    timeExpiredAnnounced: !!snapshot.announcerTimeExpiredAt,
    expiryLeaderLap: snapshot.announcerExpiryLeaderLap,
    lastAnnouncedExtraLap: snapshot.announcerLastExtraLap,
  });
  if (state.lifecycle.previousPositions.size === 0 && state.lifecycle.lastAnnouncedLap > 0) {
    state.lifecycle.previousPositions = new Map(
      active.map(rider => [rider.riderId, rider.position ?? 9999]),
    );
  }
  const nextLifecycle: AnnouncerLifecycleState = {
    ...state.lifecycle,
    previousPositions: new Map(state.lifecycle.previousPositions),
  };
  const action = advanceAnnouncerLifecycle(
    nextLifecycle,
    snapshot.status,
    snapshot.leaderboard,
    snapshot.fieldSize,
    {
      timeExpired: !!snapshot.timeExpiredAt,
      plusLaps: snapshot.plusLaps,
      paused: !!snapshot.pausedAt,
    },
  );
  // Practice motos have no race to call.
  if (snapshot.motoType === "practice") {
    state.lifecycle = nextLifecycle;
    return;
  }
  const typeLabel =
    snapshot.motoType === "heat" ? "heat race" :
    snapshot.motoType === "moto" ? "moto" :
    snapshot.motoType === "main" ? "main event" :
    snapshot.motoType === "lcq" ? "last chance qualifier" :
    "race";
  if (action.kind === "start") {
    const script = buildRaceUnderwayScript({
      typeLabel,
      raceClass: snapshot.raceClass,
      motoName: snapshot.motoName,
    });
    await createSharedAnnouncement(
      snapshot.motoId,
      state,
      "start",
      0,
      { script, mood: "start", eventAtMs: snapshot.startedAt ? Date.parse(snapshot.startedAt) : Date.now() },
      "Race starting!",
      async () => {
        const claimed = await db.update(motosTable)
          .set({
            announcerStartedAt: new Date(),
            announcerSequence: sql`${motosTable.announcerSequence} + 1`,
          })
          .where(and(
            eq(motosTable.id, snapshot.motoId),
            eq(motosTable.status, "in_progress"),
            isNull(motosTable.announcerStartedAt),
          ))
          .returning({ sequence: motosTable.announcerSequence });
        return claimed[0]?.sequence ?? null;
      },
    );
    state.lifecycle = nextLifecycle;
    return;
  }
  if (action.kind === "none") {
    state.lifecycle = nextLifecycle;
    return;
  }
  const call = buildAnnouncement({
    lapCompleted: action.lap,
    top5: active.slice(0, 5) as AnnouncerEntry[],
    positionChanges: action.kind === "lap" ? action.positionChanges : [],
    kind: action.kind,
    raceClass: expandAbbrev(snapshot.raceClass),
    typeLabel,
    timeRemainingMs: action.kind === "lap" && snapshot.timeLimitMs != null && !snapshot.timeExpiredAt
      ? snapshot.timeRemainingMs
      : null,
    lapsRemaining: action.kind === "lap" && snapshot.lapCount != null
      ? Math.max(0, snapshot.lapCount - action.lap)
      : null,
    extraLapsRemaining:
      action.kind === "time_expired" || action.kind === "extra_lap"
        ? action.extraLapsRemaining
        : undefined,
  });
  // When the moment happened: the leader's crossing (start + race time, plus
  // any red-flag time), the flag, or the finish.
  const startedMs = snapshot.startedAt ? Date.parse(snapshot.startedAt) : null;
  const leaderTotalMs = (active[0] as { totalMs?: number } | undefined)?.totalMs ?? 0;
  const eventAtMs =
    action.kind === "finish" ? (snapshot.completedAt ? Date.parse(snapshot.completedAt) : Date.now()) :
    action.kind === "time_expired" ? (snapshot.timeExpiredAt ? Date.parse(snapshot.timeExpiredAt) : Date.now()) :
    startedMs != null && leaderTotalMs > 0 ? startedMs + leaderTotalMs + (snapshot.totalPausedMs ?? 0) :
    Date.now();
  await createSharedAnnouncement(
    snapshot.motoId,
    state,
    action.kind,
    action.lap,
    { script: call.text, mood: call.mood, eventAtMs },
    action.kind === "finish"
      ? "Race complete!"
      : action.kind === "time_expired"
        ? `Time is up — ${action.extraLapsRemaining} extra lap${action.extraLapsRemaining === 1 ? "" : "s"} remaining`
        : action.kind === "extra_lap"
          ? `${action.extraLapsRemaining} extra lap${action.extraLapsRemaining === 1 ? "" : "s"} remaining`
          : `Lap ${action.lap} announced`,
    action.kind === "finish"
      ? async () => {
          const claimed = await db.update(motosTable)
            .set({
              announcerFinishedAt: new Date(),
              announcerSequence: sql`${motosTable.announcerSequence} + 1`,
            })
            .where(and(
              eq(motosTable.id, snapshot.motoId),
              eq(motosTable.status, "completed"),
              isNull(motosTable.announcerFinishedAt),
            ))
            .returning({ sequence: motosTable.announcerSequence });
          return claimed[0]?.sequence ?? null;
        }
      : action.kind === "time_expired"
        ? async () => {
            const claimed = await db.update(motosTable)
              .set({
                announcerTimeExpiredAt: new Date(),
                announcerExpiryLeaderLap: action.lap,
                announcerLastExtraLap: 0,
                announcerLastLap: action.lap,
                announcerSequence: sql`${motosTable.announcerSequence} + 1`,
              })
              .where(and(
                eq(motosTable.id, snapshot.motoId),
                eq(motosTable.status, "in_progress"),
                eq(motosTable.timeExpiredAt, new Date(snapshot.timeExpiredAt!)),
                isNull(motosTable.announcerTimeExpiredAt),
              ))
              .returning({ sequence: motosTable.announcerSequence });
            return claimed[0]?.sequence ?? null;
          }
        : action.kind === "extra_lap"
          ? async () => {
              const claimed = await db.update(motosTable)
                .set({
                  announcerLastExtraLap: action.extraLapsCompleted,
                  announcerLastLap: action.lap,
                  announcerSequence: sql`${motosTable.announcerSequence} + 1`,
                })
                .where(and(
                  eq(motosTable.id, snapshot.motoId),
                  inArray(motosTable.status, ["in_progress", "completed"]),
                  eq(motosTable.timeExpiredAt, new Date(snapshot.timeExpiredAt!)),
                  isNotNull(motosTable.announcerTimeExpiredAt),
                  eq(motosTable.announcerExpiryLeaderLap, nextLifecycle.expiryLeaderLap!),
                  lt(motosTable.announcerLastExtraLap, action.extraLapsCompleted),
                ))
                .returning({ sequence: motosTable.announcerSequence });
              return claimed[0]?.sequence ?? null;
            }
          : async () => {
              const claimed = await db.update(motosTable)
                .set({
                  announcerLastLap: action.lap,
                  announcerSequence: sql`${motosTable.announcerSequence} + 1`,
                })
                .where(and(
                  eq(motosTable.id, snapshot.motoId),
                  eq(motosTable.status, "in_progress"),
                  lt(motosTable.announcerLastLap, action.lap),
                ))
                .returning({ sequence: motosTable.announcerSequence });
              return claimed[0]?.sequence ?? null;
            },
  );
  state.lifecycle = nextLifecycle;
}

const announcerRetryAttempts = new WeakMap<LeaderboardSnapshot, number>();

export function updateSharedAnnouncer(snapshot: LeaderboardSnapshot): Promise<void> {
  const state = getAnnouncerState(snapshot.motoId);
  // A newer snapshot replaces a failed one: replaying the old one first would
  // play an outdated call right before the current one. The lifecycle only
  // advances on success, so the newer snapshot still makes the missed call.
  state.retrySnapshot = null;
  state.pending = state.pending.catch(() => {}).then(async () => {
    try {
      await processSharedAnnouncer(snapshot);
    } catch (error) {
      // Nothing newer may arrive (e.g. the finish): try once more shortly.
      const attempts = (announcerRetryAttempts.get(snapshot) ?? 0) + 1;
      announcerRetryAttempts.set(snapshot, attempts);
      if (attempts <= 2) {
        state.retrySnapshot = snapshot;
        setTimeout(() => {
          if (state.retrySnapshot === snapshot) void updateSharedAnnouncer(snapshot).catch(() => {});
        }, 3_000).unref?.();
      }
      throw error;
    }
  });
  return state.pending;
}

export function startSharedAnnouncer(snapshot: LeaderboardSnapshot): Promise<void> {
  return updateSharedAnnouncer({
    ...snapshot,
    status: "in_progress",
    leaderboard: snapshot.leaderboard.map(rider => ({ ...rider, laps: 0 })),
  });
}

export function publishTimingSnapshot(snapshot: LeaderboardSnapshot) {
  sseBroadcast(snapshot.motoId, snapshot);
  void updateSharedAnnouncer(snapshot).catch(() => {});
}

export async function resetSharedAnnouncer(motoId: number) {
  announcerStates.delete(motoId);
  await db.update(motosTable)
    .set({
      announcerStartedAt: null,
      announcerLastLap: 0,
      announcerTimeExpiredAt: null,
      announcerExpiryLeaderLap: null,
      announcerLastExtraLap: 0,
      announcerFinishedAt: null,
    })
    .where(eq(motosTable.id, motoId));
}
