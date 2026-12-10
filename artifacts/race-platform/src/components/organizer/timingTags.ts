import { isValidActiveTransponderIdentifier } from "@workspace/api-zod";

/**
 * Which kinds of tag an event uses (api-server lib/eventTimingTags), from the
 * timing technology the organizer picked. `fromReaders` is false when either
 * kind will do (technology "both").
 */
export interface TimingTags {
  transponder: boolean;
  rfid: boolean;
  fromReaders: boolean;
  /** Every kind any of the club's readers use: what check-in shows and sells. */
  offered?: { transponder: boolean; rfid: boolean };
}

export const ANY_TIMING_TAGS: TimingTags = { transponder: true, rfid: true, fromReaders: false };

/** The tag kinds check-in shows and sells (older servers: the event's own). */
export function offeredTags(tags: TimingTags): { transponder: boolean; rfid: boolean } {
  return tags.offered ?? { transponder: tags.transponder, rfid: tags.rfid };
}

/** An event's timing technology: RM TrackR transponders, RFID stickers or both. */
export type TimingTechnology = "active_transponder" | "rfid" | "both";

export const TIMING_TECHNOLOGY_OPTIONS: Array<{ value: TimingTechnology; label: string; hint: string }> = [
  { value: "active_transponder", label: "RM TrackR transponders", hint: "Check-in asks for RM TrackR numbers only." },
  { value: "rfid", label: "RFID stickers", hint: "Check-in asks for RFID tag numbers only." },
  { value: "both", label: "Both", hint: "Check-in shows both; either one times a rider." },
];

/** A stored value as one of the three (RM TrackR when unknown). */
export function normalizeTimingTechnology(value: unknown): TimingTechnology {
  if (value === "rfid" || value === "both") return value;
  return "active_transponder";
}

/** The tag kinds a technology uses (same as the API's timingTagsForTechnology). */
export function timingTagsForTechnology(value: unknown): TimingTags {
  const tech = normalizeTimingTechnology(value);
  if (tech === "both") return { transponder: true, rfid: true, fromReaders: false, offered: { transponder: true, rfid: true } };
  const transponder = tech === "active_transponder";
  return { transponder, rfid: !transponder, fromReaders: true, offered: { transponder, rfid: !transponder } };
}

/**
 * An event's tags from the API. The desktop app's offline server sends only
 * the timing technology, so the tags come from it there.
 */
export function eventTimingTags(event: unknown): TimingTags {
  const e = (event ?? {}) as { timingTags?: TimingTags | null; timingTechnology?: string | null };
  if (e.timingTags && typeof e.timingTags === "object") return e.timingTags;
  return e.timingTechnology ? timingTagsForTechnology(e.timingTechnology) : ANY_TIMING_TAGS;
}

/**
 * What a rider is missing for "Require transponder (or RFID tag #) for
 * check-in", or null (also when the setting is off).
 */
export function missingCheckinTag(
  requireTransponder: boolean | null | undefined,
  tags: TimingTags,
  held: { transponder: boolean; rfid: boolean },
): "transponder" | "rfid" | "either" | null {
  if (!requireTransponder) return null;
  if (!tags.fromReaders) return held.transponder || held.rfid ? null : "either";
  if (tags.transponder && !held.transponder) return "transponder";
  if (tags.rfid && !held.rfid) return "rfid";
  return null;
}

/** "RM TrackR", "RFID" or "RM TrackR + RFID". */
export function timingTagsLabel(tags: TimingTags): string {
  if (tags.transponder && tags.rfid) return "RM TrackR + RFID";
  return tags.transponder ? "RM TrackR" : "RFID";
}

/**
 * A registration's transponder field, split by what it really holds. Before an
 * event could use both kinds of reader, assigning an RFID sticker also copied
 * its number there, so a value that isn't a valid RM TrackR ID (1–9 hex
 * characters) is an RFID sticker, not a bad transponder number.
 */
export function splitRegistrationTag(value: string | null | undefined): { transponder: string | null; sticker: string | null } {
  const v = value?.trim() || null;
  if (!v) return { transponder: null, sticker: null };
  return isValidActiveTransponderIdentifier(v) ? { transponder: v, sticker: null } : { transponder: null, sticker: v };
}
