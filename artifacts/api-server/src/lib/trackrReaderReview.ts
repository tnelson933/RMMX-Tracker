/**
 * Readers waiting for review (owner, 2026-11-30): when an RM TrackR reader that
 * isn't registered sends reads (online, or the desktop app checks it at setup),
 * it's listed on Admin → RM TrackR Registry and the people who manage the
 * registry are emailed, so RM can contact the club and register it if genuine.
 */
import { db, clubsTable, trackrReaderSightingsTable, usersTable, TRACKR_REGISTRY_PERMISSION } from "@workspace/db";
import { and, eq, or, sql } from "drizzle-orm";
import { brandedEmailHtml, esc } from "./emailLayout";
import { sendEmail } from "./email";
import { supportAppUrl } from "./supportTickets";
import { logger } from "./logger";

/** Emails at most once a day per reader. */
const EMAIL_EVERY_MS = 24 * 60 * 60 * 1000;
/** Count reads in the database at most this often per reader (a race sends many). */
const WRITE_EVERY_MS = 30_000;
const lastWrite = new Map<string, number>();

/** True for a super admin or a user a super admin gave registry access. */
export async function canManageRegistry(userId: unknown): Promise<boolean> {
  if (typeof userId !== "number") return false;
  const [user] = await db.select({ role: usersTable.role, permissions: usersTable.permissions })
    .from(usersTable).where(eq(usersTable.id, userId));
  return user?.role === "super_admin" || !!user?.permissions?.includes(TRACKR_REGISTRY_PERMISSION);
}

/** Who is emailed about a new reader: super admins and everyone with registry access. */
export async function registryManagerEmails(): Promise<string[]> {
  const rows = await db.select({ email: usersTable.email }).from(usersTable).where(or(
    eq(usersTable.role, "super_admin"),
    sql`${TRACKR_REGISTRY_PERMISSION} = ANY(${usersTable.permissions})`,
  ));
  return [...new Set(rows.map((r) => r.email).filter(Boolean))];
}

/**
 * Note a read (or setup check) from an unregistered reader. Never throws:
 * timing must not wait on it or fail because of it.
 */
export async function noteUnregisteredReader(clubId: number | null, machineId: string, where: string | null): Promise<void> {
  const now = Date.now();
  if (now - (lastWrite.get(machineId) ?? 0) < WRITE_EVERY_MS) return;
  lastWrite.set(machineId, now);
  if (lastWrite.size > 2000) lastWrite.clear();
  try {
    const [row] = await db.insert(trackrReaderSightingsTable)
      .values({ machineId, clubId, seenAtLabel: where })
      .onConflictDoUpdate({
        target: trackrReaderSightingsTable.machineId,
        set: {
          reads: sql`${trackrReaderSightingsTable.reads} + 1`,
          lastSeenAt: new Date(),
          clubId: sql`coalesce(${clubId}, ${trackrReaderSightingsTable.clubId})`,
          seenAtLabel: sql`coalesce(${where}, ${trackrReaderSightingsTable.seenAtLabel})`,
        },
      })
      .returning();
    if (!row || row.status !== "pending") return;
    if (row.notifiedAt && now - row.notifiedAt.getTime() < EMAIL_EVERY_MS) return;
    // Claim the email so two servers or two reads don't both send it.
    const claimed = await db.update(trackrReaderSightingsTable).set({ notifiedAt: new Date() })
      .where(and(eq(trackrReaderSightingsTable.id, row.id),
        row.notifiedAt ? eq(trackrReaderSightingsTable.notifiedAt, row.notifiedAt) : sql`${trackrReaderSightingsTable.notifiedAt} is null`))
      .returning({ id: trackrReaderSightingsTable.id });
    if (claimed.length === 0) return;
    await emailManagers(row.machineId, row.clubId, row.seenAtLabel, !row.notifiedAt);
  } catch (err) {
    logger.warn({ err, machineId }, "trackr registry: couldn't record an unregistered reader");
  }
}

async function emailManagers(machineId: string, clubId: number | null, where: string | null, first: boolean): Promise<void> {
  const to = await registryManagerEmails();
  if (to.length === 0) return;
  const [club] = clubId == null ? [] : await db.select({ name: clubsTable.name, email: clubsTable.contactEmail, phone: clubsTable.contactPhone })
    .from(clubsTable).where(eq(clubsTable.id, clubId));
  const organizers = clubId == null ? [] : await db.select({ name: usersTable.name, email: usersTable.email }).from(usersTable)
    .where(and(eq(usersTable.clubId, clubId), eq(usersTable.role, "club_organizer")));
  const appUrl = supportAppUrl();
  const contact = [
    club?.email ? `Club email: ${esc(club.email)}` : null,
    club?.phone ? `Club phone: ${esc(club.phone)}` : null,
    ...organizers.map((o) => `Organizer: ${esc(o.name)} (${esc(o.email)})`),
  ].filter(Boolean).join("<br>");
  const html = brandedEmailHtml({
    preheader: `Reader ${machineId} at ${club?.name ?? "a club"} isn't registered`,
    eyebrow: "RM TrackR registry",
    heading: first ? "A new RM TrackR reader needs review" : "An RM TrackR reader is still waiting for review",
    paragraphs: [
      `An RM TrackR reader with machine ID <strong>${esc(machineId)}</strong> is being used${club ? ` by <strong>${esc(club.name)}</strong>` : ""}${where ? ` (${esc(where)})` : ""}, but it isn't on the registry, so its reads aren't timed.`,
      "Contact the club to check it's a reader RM sold, then register or reject it on the registry page.",
      contact || "No club contact details on file.",
    ],
    button: { label: "Review the reader", url: `${appUrl}/admin/trackr-registry?tab=readers` },
    note: "You get this because you manage the RM TrackR registry. One email a day at most per reader.",
    appUrl,
  });
  for (const email of to) {
    await sendEmail(email, `RM TrackR reader ${machineId} needs review${club ? ` (${club.name})` : ""}`, html);
  }
}
