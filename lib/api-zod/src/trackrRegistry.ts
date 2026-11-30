import { normalizeActiveTransponderIdentifier } from "./activeTransponder";

/**
 * RM TrackR registry rules shared by the cloud API, the offline server and the
 * website. No database access: each server looks the numbers up itself.
 *
 * RM Roost only times RM TrackR transponders and readers RM sold (owner,
 * 2026-11-30). Passive RFID stickers and passive (LLRP) readers stay open.
 */

/** Crossing sources that only an RM TrackR (F2000) reader produces. */
export const TRACKR_READ_SOURCES: ReadonlySet<string> = new Set([
  "connector_live_tcp", // RM Connect, live socket
  "connector_rewind",   // RM Connect, resent after a dropout
  "f2000_tcp",          // desktop app, live socket
  "f2000_rewind",       // desktop app, resent after a dropout
]);

/** Machine IDs are compared trimmed and upper-case. */
export function normalizeReaderMachineId(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const v = String(value).trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9_.:-]{0,63}$/.test(v) ? v : null;
}

export interface ReadOrigin {
  tag: string;
  /** The crossing's `source` field, when the sender gave one. */
  source?: unknown;
  /** The reader's machine ID, when the sender gave one. */
  machineId?: unknown;
  /** The reader row's type when the read came in on a reader token. */
  readerType?: "rfid" | "active_transponder" | null;
}

/**
 * Is this read from an RM TrackR (and so subject to the registry)? Yes when the
 * sender names a machine ID or an RM TrackR source, or the reader is set up as
 * an RM TrackR. A passive reader's reads never are. A read with no reader
 * identity (the facility URL) counts when the tag is shaped like an RM TrackR
 * ID (1-9 hex characters): passive sticker EPCs are much longer.
 */
export function isTrackrRead(origin: ReadOrigin): boolean {
  if (normalizeReaderMachineId(origin.machineId)) return true;
  if (typeof origin.source === "string" && TRACKR_READ_SOURCES.has(origin.source)) return true;
  if (origin.readerType === "active_transponder") return true;
  if (origin.readerType === "rfid") return false;
  return normalizeActiveTransponderIdentifier(origin.tag) !== null;
}

export type TrackrUnitState = "registered" | "retired" | "unregistered";

/** What a person is told when they enter a number that isn't a usable RM TrackR. */
export function trackrNumberMessage(number: string, state: TrackrUnitState): string | null {
  if (state === "registered") return null;
  if (state === "retired") {
    return `RM TrackR ${number} has been retired (reported lost or out of service), so it can't be used. Check the number, or use another RM TrackR.`;
  }
  return `${number} isn't a registered RM TrackR transponder. RM Roost only times RM TrackR transponders sold by Rocky Mountain ATV/MC. Check the number printed on the transponder.`;
}

/** The organizer alert for a crossing from a transponder that isn't on the registry. */
export function unregisteredTransponderAlert(tag: string, where: string | null, state: TrackrUnitState = "unregistered"): string {
  const what = state === "retired" ? "Retired transponder" : "Unregistered transponder";
  return `${what} ${tag.toLowerCase()} seen at ${where || "the loop"}. It isn't timed.`;
}

/** The organizer alert for reads from a reader that isn't on the registry. */
export function unregisteredReaderAlert(machineId: string | null, where: string | null): string {
  if (!machineId) {
    return `${where || "An RM TrackR reader"} didn't send its machine ID, so its reads aren't timed. Update RM Connect or the RM Roost desktop app.`;
  }
  return `RM TrackR reader ${machineId}${where ? ` (${where})` : ""} isn't registered with RM Roost, so its reads aren't timed. Contact Rocky Mountain ATV/MC.`;
}

export interface PackingList {
  /** Valid, normalized, de-duplicated transponder numbers in list order. */
  numbers: string[];
  /** Pieces that aren't RM TrackR IDs (headers, typos). */
  invalid: string[];
}

/**
 * Read a factory packing list: pasted text or a CSV. Any separator works
 * (new lines, commas, semicolons, tabs, spaces); a "0x" prefix is dropped.
 * Header words and anything else that isn't a 1-9 character hex ID is
 * reported as invalid, not silently added.
 */
export function parsePackingList(text: string): PackingList {
  const numbers: string[] = [];
  const seen = new Set<string>();
  const invalid: string[] = [];
  for (const raw of String(text ?? "").split(/[\s,;|"']+/)) {
    const token = raw.trim();
    if (!token) continue;
    const n = normalizeActiveTransponderIdentifier(token.replace(/^0x/i, ""));
    if (!n) { if (invalid.length < 200) invalid.push(token); continue; }
    if (seen.has(n)) continue;
    seen.add(n);
    numbers.push(n);
  }
  return { numbers, invalid };
}
