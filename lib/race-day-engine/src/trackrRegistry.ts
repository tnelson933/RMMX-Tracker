/**
 * RM TrackR registry rules, written once for the cloud API, the desktop's
 * offline server and the website. Pure: each server looks the numbers up in its
 * own database (cloud: api-server/src/lib/trackrRegistry.ts, offline:
 * local-server/src/lib/trackr-registry.ts) and keeps its own alert list.
 *
 * RM Roost only times RM TrackR transponders and readers RM sold (owner,
 * 2026-11-30). Passive RFID stickers and passive (LLRP) readers stay open.
 *
 * Use: `const keys = registryKeys(origin)`; null means not an RM TrackR read
 * (time it as before). Otherwise look up keys.machineId and keys.tag, then
 * `classifyRead(origin, keys, found)` says whether to time it, and if not, the
 * status, the organizer alert and its key.
 */

const ACTIVE_ID = /^[0-9a-f]{1,9}$/;

/** RM TrackR transponder IDs: 1-9 hex characters, compared trimmed and lower-case. */
export function normalizeTrackrNumber(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  return ACTIVE_ID.test(v) ? v : null;
}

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
  /** Where it was seen, for the alert ("Finish loop"); defaults to "the loop". */
  where?: string | null;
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
  return normalizeTrackrNumber(origin.tag) !== null;
}

export type TrackrUnitState = "registered" | "retired" | "unregistered";

export interface RegistryKeys {
  /** Normalized machine ID to look up, or null when the reader sent none. */
  machineId: string | null;
  /** Normalized transponder number to look up, or null when the tag isn't one. */
  tag: string | null;
}

/** What to look up for this read, or null when it isn't an RM TrackR read. */
export function registryKeys(origin: ReadOrigin): RegistryKeys | null {
  if (!isTrackrRead(origin)) return null;
  return { machineId: normalizeReaderMachineId(origin.machineId), tag: normalizeTrackrNumber(origin.tag) };
}

export type RegistryDecision =
  | { ok: true; trackr: boolean }
  | {
      ok: false;
      /**
       * 401: sent over the internet without a paired RM Connect's key.
       * 403: the reader is the problem. 409: the transponder is (the reader works).
       */
      status: 401 | 403 | 409;
      message: string;
      alert: { kind: "transponder" | "reader"; key: string };
    };

/**
 * May this RM TrackR read be timed? `found` holds the servers' lookups of
 * keys.machineId and keys.tag (anything missing counts as unregistered). It
 * needs a registered, active reader, then a registered, not retired transponder.
 *
 * `paired` is for reads sent over the internet (the website): false when the
 * request carried no reader key or organizer session. A paired RM Connect
 * always sends its key; without one anyone who knows a registered machine ID
 * could pose as that reader. The desktop's own server leaves it out: its reads
 * come from the reader on the same computer.
 */
export function classifyRead(
  origin: ReadOrigin,
  keys: RegistryKeys | null,
  found: { reader?: TrackrUnitState | null; transponder?: TrackrUnitState | null; paired?: boolean },
): RegistryDecision {
  if (!keys) return { ok: true, trackr: false };
  const where = origin.where ?? null;
  if (found.paired === false) {
    return {
      ok: false,
      status: 401,
      message: unpairedReadAlert(where),
      alert: { kind: "reader", key: `unpaired:${keys.machineId ?? where ?? ""}` },
    };
  }
  if (!keys.machineId || found.reader !== "registered") {
    return {
      ok: false,
      status: 403,
      message: unregisteredReaderAlert(keys.machineId, where),
      alert: { kind: "reader", key: keys.machineId ?? `unidentified:${where ?? ""}` },
    };
  }
  const state: TrackrUnitState = keys.tag ? found.transponder ?? "unregistered" : "unregistered";
  if (state !== "registered") {
    const tag = String(origin.tag).trim();
    return {
      ok: false,
      status: 409,
      message: unregisteredTransponderAlert(tag, where, state),
      alert: { kind: "transponder", key: tag.toLowerCase() },
    };
  }
  return { ok: true, trackr: true };
}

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

/** The organizer alert for an RM TrackR read sent without a paired RM Connect's key. */
export function unpairedReadAlert(where: string | null): string {
  return `An RM TrackR read${where ? ` from ${where}` : ""} arrived without RM Connect's pairing key, so it isn't timed. Pair RM Connect with your club again on Reader Setup, or use the RM Roost desktop app.`;
}

/** The organizer alert for reads from a reader that isn't on the registry. */
export function unregisteredReaderAlert(machineId: string | null, where: string | null): string {
  if (!machineId) {
    return `${where || "An RM TrackR reader"} didn't send its machine ID, so its reads aren't timed. Update RM Connect or the RM Roost desktop app.`;
  }
  return `RM TrackR reader ${machineId}${where ? ` (${where})` : ""} isn't registered yet, so its reads aren't timed. Rocky Mountain ATV/MC has been told and will contact you.`;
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
    const n = normalizeTrackrNumber(token.replace(/^0x/i, ""));
    if (!n) { if (invalid.length < 200) invalid.push(token); continue; }
    if (seen.has(n)) continue;
    seen.add(n);
    numbers.push(n);
  }
  return { numbers, invalid };
}
