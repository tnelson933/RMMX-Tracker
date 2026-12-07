/**
 * In-memory RM TrackR registry alerts, per club: a crossing from a transponder
 * or reader that isn't on the registry. The race-day pages poll
 * GET /timing/registry-alerts and show them straight away. Like recentTags,
 * alerts live in this process only and expire after an hour.
 */

export interface RegistryAlert {
  id: number;
  kind: "transponder" | "reader";
  key: string;
  message: string;
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

const MAX_PER_CLUB = 50;
const EXPIRE_MS = 60 * 60 * 1000;
let nextId = 1;
const byClub = new Map<number, RegistryAlert[]>();

setInterval(() => {
  const cutoff = Date.now() - EXPIRE_MS;
  for (const [clubId, list] of byClub) {
    const kept = list.filter((a) => Date.parse(a.lastSeenAt) >= cutoff);
    if (kept.length === 0) byClub.delete(clubId); else byClub.set(clubId, kept);
  }
}, 5 * 60 * 1000).unref();

export function recordRegistryAlert(clubId: number, input: { kind: RegistryAlert["kind"]; key: string; message: string }): void {
  if (!clubId) return;
  const list = byClub.get(clubId) ?? [];
  const now = new Date().toISOString();
  const existing = list.find((a) => a.kind === input.kind && a.key === input.key);
  if (existing) {
    // A repeat moves to the top with a fresh id, so pollers see it again.
    existing.count += 1;
    existing.lastSeenAt = now;
    existing.message = input.message;
    existing.id = nextId++;
    list.splice(list.indexOf(existing), 1);
    list.unshift(existing);
  } else {
    list.unshift({ id: nextId++, ...input, count: 1, firstSeenAt: now, lastSeenAt: now });
    if (list.length > MAX_PER_CLUB) list.length = MAX_PER_CLUB;
  }
  byClub.set(clubId, list);
}

/** Newest first. */
export function registryAlerts(clubId: number): RegistryAlert[] {
  return [...(byClub.get(clubId) ?? [])];
}

/** Drops one unit's alerts from every club, e.g. once RM registers that reader. */
export function clearRegistryAlertsFor(kind: RegistryAlert["kind"], key: string): void {
  for (const [clubId, list] of byClub) {
    const kept = list.filter((a) => !(a.kind === kind && a.key === key));
    if (kept.length === 0) byClub.delete(clubId); else if (kept.length !== list.length) byClub.set(clubId, kept);
  }
}

export function clearRegistryAlerts(clubId: number): void {
  byClub.delete(clubId);
}
