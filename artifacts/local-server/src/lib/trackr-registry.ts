import type Database from "better-sqlite3";
import {
  classifyRead,
  normalizeReaderMachineId,
  normalizeTrackrNumber as normalizeActiveTransponderIdentifier,
  registryKeys,
  trackrNumberMessage,
  type ReadOrigin,
  type TrackrUnitState,
} from "@workspace/race-day-engine/trackr-registry";
import { cloudReachable } from "./cloud-proxy";
import { cloudBaseUrl, getCloudAuthHeader } from "./cloud-session";

/**
 * The RM TrackR registry offline: lookups and alerts for the desktop's local
 * server (rules: lib/race-day-engine/src/trackrRegistry.ts, cloud lookups:
 * api-server/src/lib/trackrRegistry.ts).
 * The desktop downloads the whole usable registry in sync-pull (`trackrRegistry`:
 * transponder numbers and reader machine IDs) and keeps it here, so the same
 * rules hold with no internet: only registered RM TrackR transponders and
 * readers are timed or accepted in number fields.
 */

export function ensureTrackrRegistrySchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trackr_registry (
      kind TEXT NOT NULL CHECK (kind IN ('transponder', 'reader')),
      value TEXT NOT NULL,
      PRIMARY KEY (kind, value)
    );
    CREATE TABLE IF NOT EXISTS trackr_registry_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      pulled_at TEXT NOT NULL
    );
  `);
}

export interface RegistrySnapshot { transponders?: unknown; readers?: unknown }

/** Replace the local registry with the one the cloud sent. Returns rows written. */
export function applyPulledRegistry(db: Database.Database, snapshot: RegistrySnapshot | null | undefined): number {
  if (!snapshot || !Array.isArray(snapshot.transponders) || !Array.isArray(snapshot.readers)) return 0;
  ensureTrackrRegistrySchema(db);
  const transponders = (snapshot.transponders as unknown[])
    .map((n) => normalizeActiveTransponderIdentifier(typeof n === "string" ? n : ""))
    .filter((n): n is string => !!n);
  const readers = (snapshot.readers as unknown[])
    .map((m) => normalizeReaderMachineId(m))
    .filter((m): m is string => !!m);
  const insert = db.prepare("INSERT OR IGNORE INTO trackr_registry (kind, value) VALUES (?, ?)");
  db.transaction(() => {
    db.prepare("DELETE FROM trackr_registry").run();
    for (const n of transponders) insert.run("transponder", n);
    for (const m of readers) insert.run("reader", m);
    db.prepare(
      "INSERT INTO trackr_registry_meta (id, pulled_at) VALUES (1, datetime('now')) ON CONFLICT(id) DO UPDATE SET pulled_at = excluded.pulled_at",
    ).run();
  })();
  return transponders.length + readers.length;
}

/** True once this computer has downloaded the registry at least once. */
export function registryDownloaded(db: Database.Database): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM trackr_registry_meta WHERE id = 1").get();
  } catch {
    return false;
  }
}

function has(db: Database.Database, kind: "transponder" | "reader", value: string): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM trackr_registry WHERE kind = ? AND value = ?").get(kind, value);
  } catch {
    return false;
  }
}

/** Offline the registry carries usable units only, so "retired" reads as unregistered. */
export function localTransponderState(db: Database.Database, number: string): TrackrUnitState {
  return has(db, "transponder", number) ? "registered" : "unregistered";
}

export const REGISTRY_NOT_DOWNLOADED =
  "This computer hasn't downloaded the RM TrackR registry yet. Connect to the internet and sync, then try again.";

/** For an RM TrackR number field: null when blank or registered, else the message to show. */
export function trackrFieldProblem(db: Database.Database, raw: unknown): string | null {
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (!registryDownloaded(db)) return REGISTRY_NOT_DOWNLOADED;
  const number = normalizeActiveTransponderIdentifier(text);
  if (!number) return trackrNumberMessage(text, "unregistered");
  return trackrNumberMessage(number, localTransponderState(db, number));
}

// ── Alerts (this computer is one club) ──────────────────────────────────────

export interface RegistryAlert {
  id: number;
  kind: "transponder" | "reader";
  key: string;
  message: string;
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

let nextId = 1;
let alerts: RegistryAlert[] = [];

export function recordRegistryAlert(input: { kind: RegistryAlert["kind"]; key: string; message: string }): void {
  const now = new Date().toISOString();
  const cutoff = Date.now() - 60 * 60 * 1000;
  alerts = alerts.filter((a) => Date.parse(a.lastSeenAt) >= cutoff);
  const existing = alerts.find((a) => a.kind === input.kind && a.key === input.key);
  if (existing) {
    existing.count += 1;
    existing.lastSeenAt = now;
    existing.message = input.message;
    existing.id = nextId++;
    alerts = [existing, ...alerts.filter((a) => a !== existing)];
  } else {
    alerts = [{ id: nextId++, ...input, count: 1, firstSeenAt: now, lastSeenAt: now }, ...alerts].slice(0, 50);
  }
}

export function registryAlerts(): RegistryAlert[] {
  return [...alerts];
}

export function clearRegistryAlerts(): void {
  alerts = [];
}

export type GateResult = { ok: true; trackr: boolean } | { ok: false; status: 401 | 403 | 409; message: string };

/**
 * May this read be timed? Same rules as the cloud: reads that aren't from an RM
 * TrackR pass; an RM TrackR read needs a registered reader (machine ID) and a
 * registered transponder. 403 = the reader, 409 = the transponder.
 */
export function gateTrackrRead(db: Database.Database, origin: ReadOrigin): GateResult {
  const keys = registryKeys(origin);
  if (!keys) return { ok: true, trackr: false };
  if (!registryDownloaded(db)) {
    recordRegistryAlert({ kind: "reader", key: "registry-missing", message: REGISTRY_NOT_DOWNLOADED });
    return { ok: false, status: 403, message: REGISTRY_NOT_DOWNLOADED };
  }
  // Offline the registry holds usable units only: present = registered.
  const reader = keys.machineId && has(db, "reader", keys.machineId) ? "registered" : "unregistered";
  const transponder = keys.tag && has(db, "transponder", keys.tag) ? "registered" : "unregistered";
  const decision = classifyRead(origin, keys, { reader, transponder });
  // An unknown reader: ask RM Roost now if this computer is online (it may have
  // been registered since the last sync), and put it on RM's review list.
  if (!decision.ok && decision.status === 403 && keys.machineId) void verifyReader(db, keys.machineId, origin.where ?? null);
  if (!decision.ok) {
    recordRegistryAlert({ ...decision.alert, message: decision.message });
    return { ok: false, status: decision.status, message: decision.message };
  }
  return decision;
}

// ── One-time reader check (desktop Reader Setup) ────────────────────────────

export type ReaderCheck =
  /** On this computer's registry: works online and offline. */
  | "verified"
  /** RM Roost says it isn't registered; it's on RM's review list. */
  | "not_registered"
  /** Not on this computer's registry and RM Roost can't be reached right now. */
  | "offline";

const checked = new Map<string, { at: number; result: ReaderCheck }>();
const RECHECK_MS = 60_000;

/**
 * Is this reader registered? Answered from this computer's registry when it's
 * there (so a verified reader keeps working offline for good). Otherwise RM
 * Roost is asked once a minute at most; a registered answer is remembered on
 * this computer straight away, an unregistered one puts the reader on RM's
 * review list. The next sync replaces the list as usual (a reader RM retires
 * stops working then).
 */
export async function verifyReader(db: Database.Database, rawMachineId: unknown, where: string | null): Promise<ReaderCheck> {
  const machineId = normalizeReaderMachineId(rawMachineId);
  if (!machineId) return "not_registered";
  if (has(db, "reader", machineId)) return "verified";
  const recent = checked.get(machineId);
  if (recent && Date.now() - recent.at < RECHECK_MS) return recent.result;
  let result: ReaderCheck = "offline";
  try {
    if (await cloudReachable()) {
      const res = await fetch(`${cloudBaseUrl()}/api/timing/trackr-reader-check`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(await getCloudAuthHeader()) },
        body: JSON.stringify({ machineId, where }),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as { state?: string };
        if (body.state === "registered") {
          ensureTrackrRegistrySchema(db);
          db.prepare("INSERT OR IGNORE INTO trackr_registry (kind, value) VALUES ('reader', ?)").run(machineId);
          result = "verified";
        } else {
          result = "not_registered";
        }
      }
    }
  } catch {
    result = "offline";
  }
  checked.set(machineId, { at: Date.now(), result });
  return result;
}
