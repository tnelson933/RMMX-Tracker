/**
 * Practice countdown (owner request 2026-11-30): an organizer can give a
 * practice session a length; when it runs out the session ends on the server
 * (the race clock), whether or not any screen is open. Shared by both servers.
 */

export const PRACTICE_MAX_MINUTES = 240;

/**
 * The countdown length from the organizer's minutes: null for none (blank or 0),
 * "invalid" for anything that isn't 1 to 240 minutes.
 */
export function practiceDurationMs(minutes: unknown): number | null | "invalid" {
  if (minutes === undefined || minutes === null || minutes === "" || minutes === 0 || minutes === "0") return null;
  const n = Number(minutes);
  if (!Number.isFinite(n) || n <= 0 || n > PRACTICE_MAX_MINUTES) return "invalid";
  return Math.round(n * 60_000);
}

export const PRACTICE_DURATION_ERROR = `Enter a practice length from 1 to ${PRACTICE_MAX_MINUTES} minutes, or leave it blank for no timer.`;

function toMs(t: Date | string | null | undefined): number | null {
  if (t == null) return null;
  const ms = t instanceof Date ? t.getTime() : Date.parse(t);
  return Number.isFinite(ms) ? ms : null;
}

/** When a timed practice ends (null without a timer or before it starts). */
export function practiceEndsAt(startedAt: Date | string | null | undefined, durationMs: number | null | undefined): Date | null {
  const start = toMs(startedAt);
  if (start == null || durationMs == null || durationMs <= 0) return null;
  return new Date(start + durationMs);
}

/** Time left on a running timed practice, never below 0; null without a timer or once it's over. */
export function practiceTimeRemainingMs(
  session: { status: string; startedAt: Date | string | null | undefined; durationMs: number | null | undefined },
  nowMs: number,
): number | null {
  if (session.status !== "active") return null;
  const end = practiceEndsAt(session.startedAt, session.durationMs);
  return end ? Math.max(0, end.getTime() - nowMs) : null;
}

/** A running practice whose countdown has run out (the race clock ends it). */
export function practiceTimeUp(
  session: { status: string; startedAt: Date | string | null | undefined; durationMs: number | null | undefined },
  nowMs: number,
): boolean {
  const end = practiceEndsAt(session.startedAt, session.durationMs);
  return session.status === "active" && end != null && end.getTime() <= nowMs;
}

export interface PracticeBoardLap { lapNumber: number; lapTimeMs: number | null }

/**
 * A rider's best lap, which lap it was (1 = the first timed lap; the opening
 * pass over the line only starts the clock), and the second best, as practice
 * timing sheets show them.
 */
export function practiceBestLaps(laps: PracticeBoardLap[]): { bestMs: number | null; bestLap: number | null; secondMs: number | null } {
  const timed = laps
    .filter((l) => l.lapTimeMs != null && l.lapTimeMs > 0)
    .sort((a, b) => a.lapNumber - b.lapNumber)
    .map((l, i) => ({ lap: i + 1, ms: l.lapTimeMs as number }));
  const sorted = [...timed].sort((a, b) => (a.ms - b.ms) || (a.lap - b.lap));
  return { bestMs: sorted[0]?.ms ?? null, bestLap: sorted[0]?.lap ?? null, secondMs: sorted[1]?.ms ?? null };
}
