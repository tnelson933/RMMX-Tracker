import { db, ridersTable, registrationsTable, rfidAssignmentsTable, checkinsTable, teamMembersTable } from "@workspace/db";
import { and, eq, isNull, ne } from "drizzle-orm";
import { hasRequiredTags, splitRegistrationTag, timingTagsForTechnology } from "./eventTimingTags";
import { listTranspondersForRiders } from "./riderTransponders";
import { isValidActiveTransponderIdentifier } from "./riderTimingIdentity";

/**
 * "Require transponder (or RFID tag #) for check-in": with it on, a rider can't
 * be checked in until their registration or account has a number of the kind
 * the event's timing technology uses (either kind when it uses both).
 */
export interface CheckinTagEvent {
  requireTransponder: boolean | null | undefined;
  timingTechnology: string | null | undefined;
  groupRace?: boolean | null;
}

/** Which kinds of number a rider (or, in a group race, every team member) has. */
export interface HeldTags {
  transponder: boolean;
  rfid: boolean;
}

/** What the rider is missing, for the message: null when they can be checked in. */
export type MissingTag = "transponder" | "rfid" | "either" | null;

export function missingCheckinTag(event: CheckinTagEvent, held: HeldTags): MissingTag {
  if (!event.requireTransponder) return null;
  const tags = timingTagsForTechnology(event.timingTechnology);
  if (hasRequiredTags(tags, held)) return null;
  if (!tags.fromReaders) return "either";
  return tags.transponder ? "transponder" : "rfid";
}

/** The check-in API's refusal, naming the rider and what to enter. */
export function missingCheckinTagMessage(missing: Exclude<MissingTag, null>, riderName: string, groupRace = false): string {
  const who = riderName.trim() || "This rider";
  const what = missing === "transponder" ? "an RM TrackR transponder number"
    : missing === "rfid" ? "an RFID tag number"
    : "an RM TrackR transponder or RFID tag number";
  if (groupRace) return `Team ${who} can't be checked in yet: every team member needs ${what}. Enter the team's numbers, then check them in.`;
  return `${who} can't be checked in yet: this event requires ${what} for check-in. Enter it on their check-in card, then check them in.`;
}

/**
 * The kinds of number a rider holds for an event: their registration (its
 * transponder, a sold RM TrackR), the event's RFID sticker rows, their
 * check-in row, and every number on their account. `extraNumber` is a
 * number sent with the check-in itself (stored as the rider's RFID tag).
 * Group race: held only when every team member has a number.
 */
export async function heldTagsForCheckin(eventId: number, riderId: number, opts: { groupRace?: boolean | null; extraNumber?: string | null } = {}): Promise<HeldTags> {
  const regs = await db.select({
    id: registrationsTable.id,
    myLapsTransponderNumber: registrationsTable.myLapsTransponderNumber,
    rmTrackrTransponder: registrationsTable.rmTrackrTransponder,
  }).from(registrationsTable)
    .where(and(eq(registrationsTable.eventId, eventId), eq(registrationsTable.riderId, riderId), ne(registrationsTable.status, "void")));

  if (opts.groupRace) {
    const regIds = new Set(regs.map(r => r.id));
    const members = regIds.size === 0 ? [] : (await db.select({
      registrationId: teamMembersTable.registrationId, rfidNumber: teamMembersTable.rfidNumber, trackrNumber: teamMembersTable.trackrNumber,
    }).from(teamMembersTable).where(eq(teamMembersTable.eventId, eventId))).filter(m => regIds.has(m.registrationId));
    const all = members.length > 0;
    return {
      transponder: all && members.every(m => !!m.trackrNumber?.trim()),
      rfid: all && members.every(m => !!m.rfidNumber?.trim()),
    } satisfies HeldTags;
  }

  let transponder = false;
  let rfid = false;
  for (const r of regs) {
    const tag = splitRegistrationTag(r.myLapsTransponderNumber);
    if (tag.transponder || r.rmTrackrTransponder?.trim()) transponder = true;
    if (tag.sticker) rfid = true;
  }
  const regTransponders = new Set(regs.map(r => splitRegistrationTag(r.myLapsTransponderNumber).transponder?.toLowerCase()).filter(Boolean));
  const notTransponder = (n: string | null | undefined) => !!n?.trim() && !regTransponders.has(n.trim().toLowerCase());

  // Stickers only: a rental transponder link has an expiry.
  const stickers = await db.select({ rfidNumber: rfidAssignmentsTable.rfidNumber }).from(rfidAssignmentsTable)
    .where(and(eq(rfidAssignmentsTable.eventId, eventId), eq(rfidAssignmentsTable.riderId, riderId), isNull(rfidAssignmentsTable.expiresAt)));
  if (stickers.some(s => notTransponder(s.rfidNumber))) rfid = true;

  const [checkin] = await db.select({ rfidNumber: checkinsTable.rfidNumber }).from(checkinsTable)
    .where(and(eq(checkinsTable.eventId, eventId), eq(checkinsTable.riderId, riderId))).limit(1);
  if (notTransponder(checkin?.rfidNumber) || notTransponder(opts.extraNumber)) rfid = true;

  // Numbers on the rider's account time them at any event.
  const [profile] = await db.select({ mylaps: ridersTable.mylapsTransponderId, rfid: ridersTable.rfidNumber })
    .from(ridersTable).where(eq(ridersTable.id, riderId));
  if (profile?.mylaps?.trim() && isValidActiveTransponderIdentifier(profile.mylaps.trim())) transponder = true;
  if (profile?.rfid?.trim()) rfid = true;
  for (const t of (await listTranspondersForRiders([riderId])).get(riderId) ?? []) {
    if (t.kind === "trackr") transponder = true;
    else rfid = true;
  }
  return { transponder, rfid };
}
