/**
 * The website's binding of the race-day engine's crossing-time rules
 * (lib/race-day-engine/src/crossingTime.ts) to its logger.
 */
import {
  canonicalizeCrossingTimestamp as canonicalize,
  directActiveCrossingTime as directActive,
  type CrossingTimeWarn,
} from "@workspace/race-day-engine/crossing-time";
import { logger } from "./logger";

export {
  MAX_CROSSING_FUTURE_MS,
  TRUSTED_DIRECT_ACTIVE_TIMING_SOURCES,
  deriveClockSkewRepair,
  effectiveCrossingTime,
  isImplausiblyFutureCrossing,
  isTrustedDirectActiveTimingSource,
  parseTrustworthyReceivedAt,
} from "@workspace/race-day-engine/crossing-time";

const warn: CrossingTimeWarn = (details, message) => logger.warn(details, message);

export function canonicalizeCrossingTimestamp(
  value: unknown,
  receivedAt = new Date(),
  context: Record<string, unknown> = {},
  rejectPastSkew = false,
): Date {
  return canonicalize(value, receivedAt, context, rejectPastSkew, warn);
}

export function directActiveCrossingTime(value: unknown, body: Record<string, unknown>, source: string): Date {
  return directActive(value, body, { source }, new Date(), warn);
}
