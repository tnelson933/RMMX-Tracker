// Who a registration is for: resolving the rider profile from the email, the
// signed-in rider account and a hinted profile, and what a submission may change
// on it. Moved from routes/registrations.ts (Phase F).
import { db } from "@workspace/db";
import { ridersTable, riderAccountsTable } from "@workspace/db";
import { eq, sql, asc } from "drizzle-orm";
import { canManageRider } from "../../lib/riderAccess";
import { profileMatchingName } from "../../lib/registrationIdentity";
import { riderAccountForMobileToken } from "../../lib/riderMobileTokens";
import { isMasked } from "@workspace/race-day-engine/privacy-mask";

export type RiderRow = typeof ridersTable.$inferSelect;

export type RiderResolution =
  | { rider: RiderRow | null }
  | { status: number; error: string };

export async function resolveRegistrationRider(
  email: string | null,
  riderId: unknown,
  /** The signed-in rider account, if any: it may pick a profile it manages whatever email it gives. */
  caller: { id: number; email: string } | null = null,
  /**
   * Public registration: the typed name. When the caller can't manage the
   * profiles on this email (signed out, or another account), only a profile
   * with this name is reused; otherwise a new one is made (profileMatchingName).
   */
  typedName: { firstName: unknown; lastName: unknown } | null = null,
): Promise<RiderResolution> {
  const normalizedEmail = email?.trim().toLowerCase() || null;

  if (riderId !== undefined && riderId !== null && riderId !== "") {
    const parsedRiderId = Number(riderId);
    if (!Number.isInteger(parsedRiderId) || parsedRiderId <= 0) {
      return { status: 400, error: "This link looks broken. Go back and open it again from the list." };
    }
    if (!normalizedEmail) {
      return { status: 400, error: "Enter the rider's email address." };
    }
    const [selected] = await db.select().from(ridersTable).where(eq(ridersTable.id, parsedRiderId));
    if (!selected) {
      return { status: 404, error: "This rider profile couldn't be found. It may have been deleted. Refresh the page and try again." };
    }
    // A managed profile (a child or a rider coached) may have no email of its own,
    // or a different one: its owner or manager registers it from their account.
    if ((selected.email ?? "").trim().toLowerCase() !== normalizedEmail
      && !(caller && await canManageRider(caller, selected))) {
      return { status: 409, error: "The selected rider profile does not match the supplied email" };
    }
    return { rider: selected };
  }

  if (!normalizedEmail) {
    return { status: 400, error: "Enter an email address." };
  }
  const emailMatches = await db.select().from(ridersTable)
    .where(sql`lower(${ridersTable.email}) = ${normalizedEmail}`)
    .orderBy(asc(ridersTable.id));
  if (emailMatches.length === 0) return { rider: null };
  if (typedName) {
    let callerManages = false;
    if (caller) for (const m of emailMatches) if (await canManageRider(caller, m)) { callerManages = true; break; }
    if (!callerManages) return { rider: profileMatchingName(emailMatches, typedName.firstName, typedName.lastName) };
  }
  if (emailMatches.length === 1) return { rider: emailMatches[0] };

  return {
    status: 409,
    error: "profile-selection-required: Multiple rider profiles use this email. Select the correct rider profile before registering.",
  };
}

export function submittedRiderProfile(
  body: Record<string, unknown>,
  normalizedTransponderNumber: string | null,
): Partial<typeof ridersTable.$inferInsert> {
  const profile: Record<string, string | null> = {};
  const copy = (source: string, destination = source) => {
    if (!Object.prototype.hasOwnProperty.call(body, source)) return;
    const value = body[source];
    // A blank field keeps the saved value, and so does one still partly hidden
    // ("***-***-0100"): the public lookup hides contact details from anyone who
    // isn't signed in as that rider.
    if (typeof value === "string" && value.trim() && !isMasked(value)) profile[destination] = value.trim();
  };

  copy("firstName");
  copy("lastName");
  copy("email");
  copy("phone");
  copy("dateOfBirth");
  copy("emergencyContact");
  copy("emergencyPhone");
  copy("streetAddress");
  copy("city");
  copy("homeState");
  copy("zip");
  copy("bibNumber");
  copy("amaNumber");
  copy("bikeBrand", "bikeManufacturer");
  copy("bikeModel");
  copy("bikeYear");
  copy("sponsors");
  // Like the fields above, no number (renting or buying one this time) keeps the saved one.
  if (normalizedTransponderNumber) profile.mylapsTransponderId = normalizedTransponderNumber;

  return profile;
}

/** Rider account behind this request (web session or mobile Bearer token), without touching the session. */
export async function requestRiderAccount(req: any): Promise<{ id: number; email: string } | null> {
  let accountId = (req.session as any)?.riderAccountId as number | undefined;
  if (!accountId) {
    const auth = (req.headers.authorization ?? "") as string;
    if (auth.startsWith("Bearer ")) {
      accountId = (await riderAccountForMobileToken(auth.slice(7))) ?? undefined;
    }
  }
  if (!accountId) return null;
  const [account] = await db.select({ id: riderAccountsTable.id, email: riderAccountsTable.email })
    .from(riderAccountsTable).where(eq(riderAccountsTable.id, accountId));
  return account ?? null;
}

/**
 * For callers who can't manage the matched rider (anonymous or another account),
 * keep only submitted fields the saved profile doesn't have yet. Existing values,
 * including transponder, bib and AMA numbers, are never replaced. The submitted
 * values still go on the registration row.
 */
export function fillOnlyEmptyProfileFields(
  existing: RiderRow,
  submitted: Partial<typeof ridersTable.$inferInsert>,
): Partial<typeof ridersTable.$inferInsert> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(submitted)) {
    const current = (existing as Record<string, unknown>)[key];
    const isEmpty = current == null || (typeof current === "string" && current.trim() === "");
    if (isEmpty && value != null && value !== "") out[key] = value;
  }
  return out as Partial<typeof ridersTable.$inferInsert>;
}

/**
 * Riders (and their managers) may edit their own profile while registering, but
 * a saved RM TrackR or RFID sticker number is only changed by organizers. The
 * number they enter still goes on this registration.
 */
export function keepSavedTimingNumbers(
  existing: RiderRow,
  submitted: Partial<typeof ridersTable.$inferInsert>,
): Partial<typeof ridersTable.$inferInsert> {
  const out = { ...submitted };
  if (existing.mylapsTransponderId?.trim()) delete out.mylapsTransponderId;
  if (existing.rfidNumber?.trim()) delete out.rfidNumber;
  return out;
}
