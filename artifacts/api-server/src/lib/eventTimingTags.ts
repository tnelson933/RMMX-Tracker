import { db, eventsTable } from "@workspace/db";
import { inArray } from "drizzle-orm";
import { isValidActiveTransponderIdentifier } from "./riderTimingIdentity";

/**
 * Which kinds of timing tag an event's riders need. The organizer picks the
 * event's timing technology (RM TrackR transponders, RFID stickers or both);
 * check-in shows and asks for only those kinds.
 */
export interface TimingTags {
  /** RM TrackR (active) transponder. */
  transponder: boolean;
  /** Passive RFID sticker. */
  rfid: boolean;
  /**
   * False when either kind will do (an event using both technologies, or
   * readers not set up): then a rider with either kind counts as having one.
   */
  fromReaders: boolean;
  /**
   * Every kind any of the readers use (the event's, its track's course map and
   * the club's): what check-in shows and sells. A club with an RM TrackR loop
   * and an RFID reader can hand out either, even when this event's own readers
   * only need one.
   */
  offered?: { transponder: boolean; rfid: boolean };
}

/** Does a rider holding these tags have what the event's readers need? */
export function hasRequiredTags(tags: TimingTags, held: { transponder: boolean; rfid: boolean }): boolean {
  if (!tags.fromReaders) return held.transponder || held.rfid;
  return (!tags.transponder || held.transponder) && (!tags.rfid || held.rfid);
}

/**
 * Legacy (before organizers picked a technology again): tag kinds from the
 * readers that time the event, most specific first: the
 * event's own course map, else its track's course map, else every reader the
 * club has. With no readers set up yet, either kind may be used.
 */
export function timingTagsFromReaders(sources: Array<Array<string | null | undefined>>): TimingTags {
  const all = sources.flat();
  const offered = all.length > 0
    ? { transponder: all.includes("active_transponder"), rfid: all.some(t => t !== "active_transponder") }
    : { transponder: true, rfid: true };
  const types = sources.find(list => list.length > 0);
  if (types) {
    return {
      transponder: types.includes("active_transponder"),
      rfid: types.some(t => t !== "active_transponder"),
      fromReaders: true,
      offered,
    };
  }
  return { transponder: true, rfid: true, fromReaders: false, offered };
}

/** An event's timing technology: RM TrackR transponders, RFID stickers or both. */
export type TimingTechnology = "active_transponder" | "rfid" | "both";

/** RM TrackR first: a club's first event, and anything unrecognised. */
export const DEFAULT_TIMING_TECHNOLOGY: TimingTechnology = "active_transponder";

/** A stored or submitted value as one of the three ("mylaps" is the old name for RM TrackR). */
export function normalizeTimingTechnology(value: unknown): TimingTechnology {
  if (value === "rfid" || value === "both") return value;
  if (value === "active_transponder" || value === "mylaps") return "active_transponder";
  return DEFAULT_TIMING_TECHNOLOGY;
}

/**
 * A new event's technology: what the club picked on its most recent event,
 * else RM TrackR.
 */
export function defaultTimingTechnology(lastEventTechnology: unknown): TimingTechnology {
  return lastEventTechnology == null ? DEFAULT_TIMING_TECHNOLOGY : normalizeTimingTechnology(lastEventTechnology);
}

/** The tag kinds an event's technology uses. "both": either kind times a rider. */
export function timingTagsForTechnology(value: unknown): TimingTags {
  const tech = normalizeTimingTechnology(value);
  if (tech === "both") return { transponder: true, rfid: true, fromReaders: false, offered: { transponder: true, rfid: true } };
  const transponder = tech === "active_transponder";
  return { transponder, rfid: !transponder, fromReaders: true, offered: { transponder, rfid: !transponder } };
}

export async function eventTimingTags(eventId: number): Promise<TimingTags> {
  return (await eventsTimingTags([eventId])).get(eventId) ?? timingTagsForTechnology("both");
}

/** eventTimingTags for several events: from each event's timing technology. */
export async function eventsTimingTags(eventIds: number[]): Promise<Map<number, TimingTags>> {
  const out = new Map<number, TimingTags>();
  const ids = [...new Set(eventIds)];
  if (ids.length === 0) return out;
  const events = await db.select({ id: eventsTable.id, timingTechnology: eventsTable.timingTechnology })
    .from(eventsTable).where(inArray(eventsTable.id, ids));
  for (const e of events) out.set(e.id, timingTagsForTechnology(e.timingTechnology));
  return out;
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

/** "RM TrackR", "RFID" or "RM TrackR + RFID", for labels. */
export function timingTagsLabel(tags: TimingTags): string {
  if (tags.transponder && tags.rfid) return "RM TrackR + RFID";
  return tags.transponder ? "RM TrackR" : "RFID";
}
