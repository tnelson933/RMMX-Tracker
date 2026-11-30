/**
 * When a transponder crossing happened (race-day engine). Reader clocks can be
 * wrong: a crossing is trusted only within MAX_CROSSING_FUTURE_MS of when it
 * reached the server, and a reader whose clock runs ahead by a whole time zone
 * is repaired from the receive times. Pure: each server passes its own logger.
 * See .agents/memory/f2000-loop-readiness.md.
 */

export const MAX_CROSSING_FUTURE_MS = 5 * 60 * 1000;

// The only provenance values emitted by our direct active timing bridges (RM
// Connect, RM Roost, the Python live TCP bridge). Intentionally narrow: a
// facility endpoint also accepts passive/generic hardware payloads, whose
// delayed readings are legitimate.
export const TRUSTED_DIRECT_ACTIVE_TIMING_SOURCES = [
  "connector_live_tcp",
  "f2000_tcp",
  "f2000_device",
  "bridge_live_tcp",
] as const;

/** Where a replaced crossing time is reported (each server's logger). */
export type CrossingTimeWarn = (details: Record<string, unknown>, message: string) => void;

const consoleWarn: CrossingTimeWarn = (details, message) => console.warn(JSON.stringify({ ...details, message }));

export function isTrustedDirectActiveTimingSource(...values: unknown[]): boolean {
  const trusted = new Set<string>(TRUSTED_DIRECT_ACTIVE_TIMING_SOURCES);
  return values.some(value =>
    typeof value === "string" && trusted.has(value.trim().toLowerCase()),
  );
}

/**
 * A crossing's time, or the receive time when the supplied one is invalid,
 * more than 5 minutes in the future, or (rejectPastSkew) more than 5 minutes
 * in the past.
 */
export function canonicalizeCrossingTimestamp(
  value: unknown,
  receivedAt = new Date(),
  context: Record<string, unknown> = {},
  rejectPastSkew = false,
  warn: CrossingTimeWarn = consoleWarn,
): Date {
  const candidate = value instanceof Date ? value : new Date(value as string | number);
  const candidateMs = candidate.getTime();
  const receivedMs = receivedAt.getTime();
  const reason = !Number.isFinite(candidateMs)
    ? "invalid"
    : candidateMs > receivedMs + MAX_CROSSING_FUTURE_MS
      ? "implausibly_future"
      : rejectPastSkew && candidateMs < receivedMs - MAX_CROSSING_FUTURE_MS
        ? "implausibly_past"
        : null;

  if (reason) {
    warn({
      event: "crossing_timestamp_canonicalized",
      reason,
      suppliedTimestamp: Number.isFinite(candidateMs) ? candidate.toISOString() : String(value),
      receivedAt: receivedAt.toISOString(),
      futureOffsetMs: Number.isFinite(candidateMs) ? candidateMs - receivedMs : null,
      ...context,
    }, "crossing timestamp replaced with server receive time");
    return receivedAt;
  }
  return candidate;
}

/** A receive time sent by a bridge, if it is a real time and not in the future. */
export function parseTrustworthyReceivedAt(value: unknown, serverReceivedAt = new Date()): Date | null {
  if (value === undefined || value === null || value === "") return null;
  const supplied = value instanceof Date ? value : new Date(value as string | number);
  return Number.isFinite(supplied.getTime())
    && supplied.getTime() <= serverReceivedAt.getTime() + MAX_CROSSING_FUTURE_MS
    ? supplied
    : null;
}

/**
 * A read from a direct active timing bridge: measured against the bridge's own
 * receive time when it sends one, and corrected both ways (past and future)
 * when the bridge is a trusted live source.
 */
export function directActiveCrossingTime(
  value: unknown,
  body: Record<string, unknown>,
  context: Record<string, unknown>,
  serverReceivedAt = new Date(),
  warn: CrossingTimeWarn = consoleWarn,
): Date {
  const originalReceipt = parseTrustworthyReceivedAt(body.receivedAtUtc ?? body.receivedAt, serverReceivedAt);
  const receivedAt = originalReceipt ?? serverReceivedAt;
  return canonicalizeCrossingTimestamp(
    value ?? receivedAt,
    receivedAt,
    { deviceTimezone: body.deviceTimezone, timeSource: body.timeSource ?? body.source, ...context },
    originalReceipt !== null && isTrustedDirectActiveTimingSource(body.source, body.timeSource),
    warn,
  );
}

export function isImplausiblyFutureCrossing(crossingTime: Date, receivedAt: Date): boolean {
  return crossingTime.getTime() > receivedAt.getTime() + MAX_CROSSING_FUTURE_MS;
}

/** The time a stored crossing counts at: its own time, or when it was stored if that is implausibly later. */
export function effectiveCrossingTime(c: { crossingTime: Date; createdAt: Date }): Date {
  return isImplausiblyFutureCrossing(c.crossingTime, c.createdAt) ? c.createdAt : c.crossingTime;
}

/**
 * A stored time as a real instant. SQLite's datetime('now') writes
 * "YYYY-MM-DD HH:MM:SS" in UTC with no zone, which JavaScript would read as
 * the computer's local time; ISO text and Dates pass through.
 */
export function storedTime(value: Date | string | number | null | undefined): Date | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) return value;
  if (typeof value === "number") return new Date(value);
  const s = value.trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)) return new Date(`${s.replace(" ", "T")}Z`);
  return new Date(s);
}

/**
 * Repair a reader clock that ran ahead by a whole time zone (the 2-hour F2000
 * incident): every crossing of one rider sits the same whole quarter-hour
 * multiple after it was received. Returns the crossings re-timed to their
 * receive times with lap times from the start, or null when this isn't that
 * failure. Past offsets are never repaired (they may be legitimate delayed
 * uploads). `crossings` must be in lap order.
 */
export function deriveClockSkewRepair(
  startedAt: Date,
  crossings: Array<{ id: number; crossingTime: Date; createdAt: Date }>,
): Array<{ id: number; crossingTime: Date; lapTimeMs: number }> | null {
  if (crossings.length < 2) return null;
  const offsets = crossings.map(c => c.crossingTime.getTime() - c.createdAt.getTime());
  if (offsets.some(offset => !Number.isFinite(offset))) return null;
  const sorted = [...offsets].sort((a, b) => a - b);
  const median = sorted.length % 2
    ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const spread = sorted[sorted.length - 1] - sorted[0];
  const quarterHourMs = 15 * 60 * 1000;
  const timezoneDistance = Math.abs(Math.abs(median) - Math.round(Math.abs(median) / quarterHourMs) * quarterHourMs);
  const sameSign = offsets.every(offset => Math.sign(offset) === Math.sign(median));
  if (
    median <= MAX_CROSSING_FUTURE_MS
    || spread > 2 * 60 * 1000
    || !sameSign
    || timezoneDistance > 2 * 60 * 1000
  ) return null;

  let previousMs = startedAt.getTime();
  const repaired: Array<{ id: number; crossingTime: Date; lapTimeMs: number }> = [];
  for (const crossing of crossings) {
    const effective = crossing.createdAt;
    const lapTimeMs = effective.getTime() - previousMs;
    if (!Number.isFinite(lapTimeMs) || lapTimeMs < 0) return null;
    repaired.push({ id: crossing.id, crossingTime: effective, lapTimeMs });
    previousMs = effective.getTime();
  }
  return repaired;
}
