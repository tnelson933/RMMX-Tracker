import { isValidActiveTransponderIdentifier } from "@workspace/api-zod";
import type { getDb } from "../db";

/**
 * Offline copy of the cloud's event timing technology and "Require transponder
 * (or RFID tag #) for check-in" rules (artifacts/api-server/src/lib/
 * eventTimingTags.ts and checkinTagRequirement.ts), so check-in works the same
 * on the desktop app.
 */
export type TimingTechnology = "active_transponder" | "rfid" | "both";

export function normalizeTimingTechnology(value: unknown): TimingTechnology {
  if (value === "rfid" || value === "both") return value;
  return "active_transponder";
}

/** A new event's technology: the club's most recent event's, else RM TrackR. */
export function clubDefaultTimingTechnology(db: ReturnType<typeof getDb>, clubId: number | null | undefined): TimingTechnology {
  const last = db.prepare(
    "SELECT timing_technology FROM events WHERE club_id IS ? ORDER BY created_at DESC, id DESC LIMIT 1",
  ).get(clubId ?? null) as { timing_technology: string | null } | undefined;
  return normalizeTimingTechnology(last?.timing_technology);
}

export type MissingTag = "transponder" | "rfid" | "either" | null;

export function missingCheckinTag(requireTransponder: boolean, timingTechnology: unknown, held: { transponder: boolean; rfid: boolean }): MissingTag {
  if (!requireTransponder) return null;
  const tech = normalizeTimingTechnology(timingTechnology);
  if (tech === "both") return held.transponder || held.rfid ? null : "either";
  if (tech === "active_transponder") return held.transponder ? null : "transponder";
  return held.rfid ? null : "rfid";
}

export function missingCheckinTagMessage(missing: Exclude<MissingTag, null>, name: string, groupRace = false): string {
  const who = name.trim() || "This rider";
  const what = missing === "transponder" ? "an RM TrackR transponder number"
    : missing === "rfid" ? "an RFID tag number"
    : "an RM TrackR transponder or RFID tag number";
  if (groupRace) return `Team ${who} can't be checked in yet: every team member needs ${what}. Enter the team's numbers, then check them in.`;
  return `${who} can't be checked in yet: this event requires ${what} for check-in. Enter it on their check-in card, then check them in.`;
}

/** Same sources as the cloud: registration, event stickers, check-in row, the rider's own numbers. */
export function heldTagsForCheckin(
  db: ReturnType<typeof getDb>,
  eventId: number,
  riderId: number,
  opts: { groupRace?: boolean; extraNumber?: string | null } = {},
): { transponder: boolean; rfid: boolean } {
  const regs = db.prepare(
    "SELECT id, mylaps_transponder_number, rm_trackr_transponder FROM registrations WHERE event_id = ? AND rider_id = ? AND status != 'void'",
  ).all(eventId, riderId) as Array<{ id: number; mylaps_transponder_number: string | null; rm_trackr_transponder: string | null }>;

  if (opts.groupRace) {
    const ids = regs.map(r => r.id);
    const members = ids.length === 0 ? [] : db.prepare(
      `SELECT rfid_number, trackr_number FROM team_members WHERE event_id = ? AND registration_id IN (${ids.map(() => "?").join(",")})`,
    ).all(eventId, ...ids) as Array<{ rfid_number: string | null; trackr_number: string | null }>;
    const all = members.length > 0;
    return {
      transponder: all && members.every(m => !!m.trackr_number?.trim()),
      rfid: all && members.every(m => !!m.rfid_number?.trim()),
    };
  }

  let transponder = false;
  let rfid = false;
  const regTransponders = new Set<string>();
  for (const r of regs) {
    const v = r.mylaps_transponder_number?.trim();
    if (v && isValidActiveTransponderIdentifier(v)) { transponder = true; regTransponders.add(v.toLowerCase()); }
    else if (v) rfid = true; // an old sticker number copied into the transponder field
    if (r.rm_trackr_transponder?.trim()) transponder = true;
  }
  const notTransponder = (n: string | null | undefined) => !!n?.trim() && !regTransponders.has(n.trim().toLowerCase());

  const stickers = db.prepare(
    "SELECT rfid_number FROM rfid_assignments WHERE event_id = ? AND rider_id = ? AND expires_at IS NULL",
  ).all(eventId, riderId) as Array<{ rfid_number: string }>;
  if (stickers.some(s => notTransponder(s.rfid_number))) rfid = true;

  const checkin = db.prepare("SELECT rfid_number FROM checkins WHERE event_id = ? AND rider_id = ? LIMIT 1")
    .get(eventId, riderId) as { rfid_number: string | null } | undefined;
  if (notTransponder(checkin?.rfid_number) || notTransponder(opts.extraNumber)) rfid = true;

  const profile = db.prepare("SELECT mylaps_transponder_id, rfid_number FROM riders WHERE id = ?")
    .get(riderId) as { mylaps_transponder_id: string | null; rfid_number: string | null } | undefined;
  const mylaps = profile?.mylaps_transponder_id?.trim();
  if (mylaps && isValidActiveTransponderIdentifier(mylaps)) transponder = true;
  if (profile?.rfid_number?.trim()) rfid = true;
  const owned = db.prepare("SELECT kind FROM rider_transponders WHERE rider_id = ?").all(riderId) as Array<{ kind: string }>;
  for (const t of owned) {
    if (t.kind === "trackr") transponder = true;
    else rfid = true;
  }
  return { transponder, rfid };
}
