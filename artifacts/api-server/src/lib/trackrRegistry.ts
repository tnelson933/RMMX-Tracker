/**
 * RM TrackR registry lookups for the cloud API. The rules are written once in
 * lib/race-day-engine/src/trackrRegistry.ts; the desktop's offline server does
 * its own lookups in local-server/src/lib/trackr-registry.ts.
 *
 * Two uses:
 *  - entry points (rider/organizer/rental number fields): trackrNumberProblem()
 *  - crossing ingest: gateTrackrRead(), called by the ingest ROUTES before any
 *    rider lookup or processCrossing, never inside the per-moto lock.
 *
 * Lookups are cached for a short time; every registry write clears the cache.
 */
import { db, trackrReadersTable, trackrTranspondersTable } from "@workspace/db";
import { eq, inArray, sql } from "drizzle-orm";
import {
  classifyRead,
  normalizeTrackrNumber as normalizeActiveTransponderIdentifier,
  registryKeys,
  trackrNumberMessage,
  type ReadOrigin,
  type TrackrUnitState,
} from "@workspace/race-day-engine/trackr-registry";
import { recordRegistryAlert } from "./registryAlerts";
import { noteUnregisteredReader } from "./trackrReaderReview";
import { logger } from "./logger";

const CACHE_MS = 30_000;
const cache = new Map<string, { value: TrackrUnitState; at: number }>();

/** Clear cached lookups (after any registry change). */
export function clearRegistryCache(): void {
  cache.clear();
}

function cached(key: string): TrackrUnitState | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_MS) { cache.delete(key); return undefined; }
  return hit.value;
}

function remember(key: string, value: TrackrUnitState): TrackrUnitState {
  if (cache.size > 5000) cache.clear();
  cache.set(key, { value, at: Date.now() });
  return value;
}

/** Registry state of a normalized RM TrackR number. */
export async function transponderState(number: string): Promise<TrackrUnitState> {
  const key = `t:${number}`;
  const hit = cached(key);
  if (hit) return hit;
  const [row] = await db.select({ status: trackrTranspondersTable.status }).from(trackrTranspondersTable)
    .where(eq(trackrTranspondersTable.transponderNumber, number)).limit(1);
  return remember(key, !row ? "unregistered" : row.status === "retired" ? "retired" : "registered");
}

/** Registry state of a normalized reader machine ID. */
export async function readerState(machineId: string): Promise<TrackrUnitState> {
  const key = `r:${machineId}`;
  const hit = cached(key);
  if (hit) return hit;
  const [row] = await db.select({ status: trackrReadersTable.status }).from(trackrReadersTable)
    .where(eq(trackrReadersTable.machineId, machineId)).limit(1);
  return remember(key, !row ? "unregistered" : row.status === "retired" ? "retired" : "registered");
}

/**
 * For entry points: the message to show when a typed RM TrackR number can't be
 * used, or null when it's a registered unit. Call it with the raw value; a
 * number that isn't even shaped like an RM TrackR is left to the caller's own
 * format check (returns null).
 */
export async function trackrNumberProblem(raw: string | null | undefined): Promise<string | null> {
  const number = normalizeActiveTransponderIdentifier(raw ?? "");
  if (!number) return null;
  return trackrNumberMessage(number, await transponderState(number));
}

/**
 * For an RM TrackR number field: null when blank or a registered unit,
 * otherwise the message to show (a malformed number counts as unregistered).
 */
export async function trackrFieldProblem(raw: unknown): Promise<string | null> {
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const number = normalizeActiveTransponderIdentifier(text);
  if (!number) return trackrNumberMessage(text, "unregistered");
  return trackrNumberMessage(number, await transponderState(number));
}

/** Which of these numbers are registered and not retired. */
export async function registeredNumbers(numbers: string[]): Promise<Set<string>> {
  if (numbers.length === 0) return new Set();
  const rows = await db.select({ n: trackrTranspondersTable.transponderNumber, status: trackrTranspondersTable.status })
    .from(trackrTranspondersTable).where(inArray(trackrTranspondersTable.transponderNumber, numbers));
  return new Set(rows.filter((r) => r.status !== "retired").map((r) => r.n));
}

const seenWrites = new Map<string, number>();
/** Note where a registered reader was used (at most once a minute per reader and club). */
function noteReaderSeen(machineId: string, clubId: number): void {
  const key = `${machineId}:${clubId}`;
  const last = seenWrites.get(key) ?? 0;
  if (Date.now() - last < 60_000) return;
  seenWrites.set(key, Date.now());
  db.update(trackrReadersTable).set({ lastSeenAt: new Date(), lastClubId: clubId })
    .where(eq(trackrReadersTable.machineId, machineId))
    .catch((err) => logger.warn({ err }, "trackr registry: reader last-seen update failed"));
}

export type GateResult = { ok: true; trackr: boolean } | { ok: false; status: 401 | 403 | 409; message: string };

/**
 * May this read be timed? Reads that aren't from an RM TrackR pass. An RM
 * TrackR read needs a registered reader (by machine ID) and a registered
 * transponder; otherwise it's refused and the organizer is alerted.
 * 403 = the reader is the problem, 409 = the transponder is (the reader works).
 */
/**
 * `paired`: the request carried a reader key (token URL or Bearer) or an
 * organizer session. An RM TrackR read without one is refused (owner, 2026-11-30).
 */
export async function gateTrackrRead(clubId: number, origin: ReadOrigin, opts: { paired: boolean }): Promise<GateResult> {
  const keys = registryKeys(origin);
  if (!keys) return { ok: true, trackr: false };
  const reader = opts.paired && keys.machineId ? await readerState(keys.machineId) : null;
  const transponder = reader === "registered" && keys.tag ? await transponderState(keys.tag) : null;
  const decision = classifyRead(origin, keys, { reader, transponder, paired: opts.paired });
  if (!decision.ok) {
    recordRegistryAlert(clubId, { ...decision.alert, message: decision.message });
    // Only readers RM has never registered go on the review list (a retired one was retired on purpose).
    if (decision.status === 403 && keys.machineId && reader === "unregistered") void noteUnregisteredReader(clubId, keys.machineId, origin.where ?? null);
    if (decision.status !== 409) logger.warn({ clubId, machineId: keys.machineId, where: origin.where ?? null }, "trackr registry: read from an unregistered reader refused");
    return { ok: false, status: decision.status, message: decision.message };
  }
  noteReaderSeen(keys.machineId!, clubId);
  return decision;
}

/** The registry for the desktop app (sync-pull): every usable unit. */
export async function registrySnapshot() {
  const [transponders, readers] = await Promise.all([
    db.select({ number: trackrTranspondersTable.transponderNumber }).from(trackrTranspondersTable)
      .where(sql`${trackrTranspondersTable.status} <> 'retired'`),
    db.select({ machineId: trackrReadersTable.machineId }).from(trackrReadersTable)
      .where(eq(trackrReadersTable.status, "active")),
  ]);
  return {
    transponders: transponders.map((t) => t.number),
    readers: readers.map((r) => r.machineId),
  };
}
