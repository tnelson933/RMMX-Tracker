import { teamsForRiders, teamMotoBreakdown, teamRegistrationId } from "../lib/teams";
import { riderSignupLimit } from "../lib/routeLimits";
import { clientAddress } from "../lib/clientAddress";
import { trackrFieldProblem } from "../lib/trackrRegistry";
import { checkBirthDate, isEmail } from "../lib/validateInput";
import { releaseCompCodeIfCheckoutInactive } from "./registrations";
import { isLowerBetter } from "@workspace/race-day-engine/overall-order";
import { loadSeriesScoring } from "../lib/scoringTables";
import { computeSeriesStandings } from "../lib/seriesStandings";
import { riderSeriesEntries, sortRiderSeries, type RiderSeriesEntry } from "../lib/riderSeriesCore";
import { practiceSectors } from "../lib/practiceSplits";
import { computeMotoSectors } from "../lib/sectors";
import { APPROVED_LINKS_RULES, enforceApprovedLinks, enforceApprovedLinksDeep } from "../lib/approvedLinks";

/** The reply's text: newer models put their (hidden) thinking before it. */
function replyText(content: Array<{ type: string; text?: string }>): string {
  return content.filter(b => b.type === "text").map(b => b.text ?? "").join("");
}

/** One rider's sector times in one race (rider app history). */
type RiderMotoSectors = {
  names: string[];
  laps: Array<{ lapNumber: number; sectorsMs: Array<number | null> }>;
  bestMs: Array<number | null>;
  fieldBestMs: Array<number | null>;
};
import { rejectIfThrottled, recordFailedLogin, clearFailedLogins } from "../lib/loginThrottle";
import { eventDateReached, scheduleShowsEvent } from "../lib/eventStatus";
import { eventToday } from "@workspace/api-zod";
import { recordRockyQuestion } from "../lib/rockyUsage";
import { MAX_TRAINING_PLAN_IMAGES, riderAiQuota } from "../lib/riderAiQuota";
import { Router } from "express";
import bcrypt from "bcryptjs";
import { randomBytes, randomUUID } from "crypto";
import { endRiderSessions, regenerateSession } from "../lib/accountSecurity";
import { deleteMobileToken, generateMobileToken, insertMobileToken, revokeMobileTokens, riderAccountForMobileToken } from "../lib/riderMobileTokens";
import { writeFile, mkdir } from "fs/promises";
import { join } from "path";
import { formatLapTime, buildLeaderboard } from "./timing";
import {
  buildTimingIdentityResolver,
  crossingBelongsToRider,
  normalizeTimingIdentifier,
  resolveCrossingRiderId,
  type TimingIdentityResolver,
} from "../lib/riderTimingIdentity";
import { anthropic } from "@workspace/integrations-anthropic-ai";
import { db } from "@workspace/db";
import { sendEmail, sendRiderVerificationCodeEmail } from "../lib/email";
import { brandedEmailHtml } from "../lib/emailLayout";
import {
  riderAccountsTable,
  usersTable,
  ridersTable,
  raceResultsTable,
  motosTable,
  eventsTable,
  practiceCrossingsTable,
  practiceSessionsTable,
  practiceSplitCrossingsTable,
  splitCrossingsTable,
  registrationsTable,
  lapCrossingsTable,
  checkinsTable,
  riderPushTokensTable,
  seriesTable,
  seriesPointsTable,
  riderMaintenanceTable,
  riderMaintenanceHistoryTable,
  riderNotificationPrefsTable,
  clubsTable,
  enduroTimeChecksTable,
  riderBikesTable,
  rfidAssignmentsTable,
  enduroCheckpointArrivalsTable,
  compCodesTable,
  riderProfileManagersTable,
} from "@workspace/db";
import { eq, desc, asc, or, and, ne, inArray, sql, ilike, isNull, isNotNull } from "drizzle-orm";
import { canManageRider, managedRiderIds, managedRiderWhere, ownsRider } from "../lib/riderAccess";
import {
  checkCode, codeCheckMessage, CODE_TTL_MS, generateCode, hashCode, MAX_CODE_ATTEMPTS, normalizeCode,
  resetEmailSendsByAddress, resetEmailSendsByEmail, verificationCodeSends, waitText,
} from "../lib/emailVerification";
import { EXPO_PUSH_TOKEN_RE } from "../lib/push";
import { eventsTimingTags, type TimingTags } from "../lib/eventTimingTags";
import { ageOn, BIO_MAX, effectiveVisibility, PLATE_COLORS } from "../lib/riderResume";
import { buildRegistrationPrefill } from "../lib/registrationPrefill";
import { teamMembersTable, riderTranspondersTable } from "@workspace/db";
import { addRiderTransponder, listRiderTransponders, listTranspondersForRiders, parseTransponderInput, removeRiderTransponder } from "../lib/riderTransponders";

const router = Router();

/** Riders can add a missing RFID sticker or RM TrackR number, but only organizers change one. */
export const TIMING_NUMBER_LOCKED = "Your RM TrackR and RFID sticker numbers can only be changed by the organizer. See the check-in booth if one is wrong.";

async function loadTimingIdentityResolver(
  eventIds: number[],
  timingIdentifiers: string[],
): Promise<TimingIdentityResolver> {
  const normalizedIdentifiers = [...new Set(
    timingIdentifiers
      .map(normalizeTimingIdentifier)
      .filter((value): value is string => value !== null),
  )];
  const assignmentRows = eventIds.length > 0 && normalizedIdentifiers.length > 0
    ? await db
      .select({
        eventId: eventsTable.id,
        assignmentId: rfidAssignmentsTable.id,
        riderId: rfidAssignmentsTable.riderId,
        firstName: ridersTable.firstName,
        lastName: ridersTable.lastName,
        bibNumber: ridersTable.bibNumber,
        timingIdentifier: rfidAssignmentsTable.rfidNumber,
      })
      .from(rfidAssignmentsTable)
      .innerJoin(eventsTable, eq(rfidAssignmentsTable.eventId, eventsTable.id))
      .innerJoin(ridersTable, eq(rfidAssignmentsTable.riderId, ridersTable.id))
      .where(and(
        inArray(eventsTable.id, eventIds),
        inArray(
          sql<string>`LOWER(TRIM(${rfidAssignmentsTable.rfidNumber}))`,
          normalizedIdentifiers,
        ),
      ))
      .orderBy(asc(rfidAssignmentsTable.id), asc(rfidAssignmentsTable.riderId))
    : [];
  const registrationRows = eventIds.length > 0 && normalizedIdentifiers.length > 0
    ? await db
      .select({
        eventId: registrationsTable.eventId,
        registrationId: registrationsTable.id,
        riderId: registrationsTable.riderId,
        firstName: ridersTable.firstName,
        lastName: ridersTable.lastName,
        registrationBibNumber: registrationsTable.bibNumber,
        riderBibNumber: ridersTable.bibNumber,
        registrationTransponderNumber: registrationsTable.myLapsTransponderNumber,
        profileRfidNumber: ridersTable.rfidNumber,
        profileActiveTransponderNumber: ridersTable.mylapsTransponderId,
      })
      .from(registrationsTable)
      .innerJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
      .where(and(
        inArray(registrationsTable.eventId, eventIds),
        inArray(
          sql<string>`LOWER(TRIM(${registrationsTable.myLapsTransponderNumber}))`,
          normalizedIdentifiers,
        ),
      ))
      .orderBy(asc(registrationsTable.id), asc(registrationsTable.riderId))
    : [];

  const directRiderRows = normalizedIdentifiers.length > 0
    ? await db
      .select({
        riderId: ridersTable.id,
        firstName: ridersTable.firstName,
        lastName: ridersTable.lastName,
        bibNumber: ridersTable.bibNumber,
        profileRfidNumber: ridersTable.rfidNumber,
        profileActiveTransponderNumber: ridersTable.mylapsTransponderId,
      })
      .from(ridersTable)
      .where(or(
        inArray(sql<string>`LOWER(TRIM(${ridersTable.rfidNumber}))`, normalizedIdentifiers),
        inArray(sql<string>`LOWER(TRIM(${ridersTable.mylapsTransponderId}))`, normalizedIdentifiers),
      ))
      .orderBy(asc(ridersTable.id))
    : [];

  return buildTimingIdentityResolver(assignmentRows, registrationRows, directRiderRows, await listedTransponderRows(normalizedIdentifiers));
}

async function loadClubTimingIdentityResolver(
  clubIds: number[],
  timingIdentifiers: string[],
): Promise<TimingIdentityResolver> {
  const normalizedIdentifiers = [...new Set(
    timingIdentifiers
      .map(normalizeTimingIdentifier)
      .filter((value): value is string => value !== null),
  )];
  const assignmentRows = clubIds.length > 0 && normalizedIdentifiers.length > 0
    ? await db
      .select({
        // The shared resolver accepts an integer scope. For standalone practice,
        // that scope is the club instead of a specific race event.
        eventId: eventsTable.clubId,
        assignmentId: rfidAssignmentsTable.id,
        riderId: rfidAssignmentsTable.riderId,
        firstName: ridersTable.firstName,
        lastName: ridersTable.lastName,
        bibNumber: ridersTable.bibNumber,
        timingIdentifier: rfidAssignmentsTable.rfidNumber,
      })
      .from(rfidAssignmentsTable)
      .innerJoin(eventsTable, eq(rfidAssignmentsTable.eventId, eventsTable.id))
      .innerJoin(ridersTable, eq(rfidAssignmentsTable.riderId, ridersTable.id))
      .where(and(
        inArray(eventsTable.clubId, clubIds),
        inArray(
          sql<string>`LOWER(TRIM(${rfidAssignmentsTable.rfidNumber}))`,
          normalizedIdentifiers,
        ),
      ))
      .orderBy(asc(rfidAssignmentsTable.id), asc(rfidAssignmentsTable.riderId))
    : [];
  const registrationRows = clubIds.length > 0 && normalizedIdentifiers.length > 0
    ? await db
      .select({
        // The shared resolver accepts an integer scope. For standalone practice,
        // that scope is the club instead of a specific race event.
        eventId: eventsTable.clubId,
        registrationId: registrationsTable.id,
        riderId: registrationsTable.riderId,
        firstName: ridersTable.firstName,
        lastName: ridersTable.lastName,
        registrationBibNumber: registrationsTable.bibNumber,
        riderBibNumber: ridersTable.bibNumber,
        registrationTransponderNumber: registrationsTable.myLapsTransponderNumber,
        profileRfidNumber: ridersTable.rfidNumber,
        profileActiveTransponderNumber: ridersTable.mylapsTransponderId,
      })
      .from(registrationsTable)
      .innerJoin(eventsTable, eq(registrationsTable.eventId, eventsTable.id))
      .innerJoin(ridersTable, eq(registrationsTable.riderId, ridersTable.id))
      .where(and(
        inArray(eventsTable.clubId, clubIds),
        inArray(
          sql<string>`LOWER(TRIM(${registrationsTable.myLapsTransponderNumber}))`,
          normalizedIdentifiers,
        ),
      ))
      .orderBy(asc(registrationsTable.id), asc(registrationsTable.riderId))
    : [];
  const directRiderRows = normalizedIdentifiers.length > 0
    ? await db
      .select({
        riderId: ridersTable.id,
        firstName: ridersTable.firstName,
        lastName: ridersTable.lastName,
        bibNumber: ridersTable.bibNumber,
        profileRfidNumber: ridersTable.rfidNumber,
        profileActiveTransponderNumber: ridersTable.mylapsTransponderId,
      })
      .from(ridersTable)
      .where(or(
        inArray(sql<string>`LOWER(TRIM(${ridersTable.rfidNumber}))`, normalizedIdentifiers),
        inArray(sql<string>`LOWER(TRIM(${ridersTable.mylapsTransponderId}))`, normalizedIdentifiers),
      ))
      .orderBy(asc(ridersTable.id))
    : [];

  return buildTimingIdentityResolver(assignmentRows, registrationRows, directRiderRows, await listedTransponderRows(normalizedIdentifiers));
}

/** Owners of these (normalized) numbers in riders' transponder lists. */
async function listedTransponderRows(normalizedIdentifiers: string[]) {
  if (normalizedIdentifiers.length === 0) return [];
  return db
    .select({
      riderId: riderTranspondersTable.riderId,
      firstName: ridersTable.firstName,
      lastName: ridersTable.lastName,
      bibNumber: ridersTable.bibNumber,
      transponderNumber: riderTranspondersTable.transponderNumber,
    })
    .from(riderTranspondersTable)
    .innerJoin(ridersTable, eq(riderTranspondersTable.riderId, ridersTable.id))
    .where(inArray(riderTranspondersTable.transponderNumber, normalizedIdentifiers));
}

export function requireRiderAuth(req: any, res: any, next: any) {
  // Bearer token auth (mobile app) is checked first whenever a token is presented,
  // so a revoked token (logout, password change) stops working even if the app's
  // cookie jar still carries a session from an earlier request.
  const auth = req.headers.authorization as string | undefined;
  if (!auth?.startsWith("Bearer ") && (req.session as any).riderAccountId) return next();

  if (auth?.startsWith("Bearer ")) {
    riderAccountForMobileToken(auth.slice(7))
      .then((riderAccountId) => {
        if (!riderAccountId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
        // For this request only: a non-enumerable property isn't serialized, so a
        // Bearer request never creates or changes a cookie session (audit S-11).
        Object.defineProperty(req.session, "riderAccountId", { value: riderAccountId, writable: true, configurable: true, enumerable: false });
        next();
      })
      .catch(() => res.status(500).json({ error: "Something went wrong on our end. Please try again in a minute." }));
    return;
  }

  return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
}

/** The mobile Bearer token presented on this request, if any. */
function presentedMobileToken(req: any): string | null {
  const auth = req.headers.authorization as string | undefined;
  return auth?.startsWith("Bearer ") ? auth.slice(7).trim() || null : null;
}


// POST /rider/auth/register
router.post("/rider/auth/register", riderSignupLimit, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: "Enter both your email address and your password." });
  }
  if (String(password).length < 8) {
    return res.status(400).json({ error: "Use a password with at least 8 characters." });
  }
  if (!isEmail(email)) {
    return res.status(400).json({ error: "Enter a valid email address, like name@example.com" });
  }

  const normalized = String(email).toLowerCase().trim();
  const existing = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.email, normalized));
  if (existing.length > 0) {
    return res.status(409).json({ error: "An account with this email already exists. Switch to Sign In, or use Forgot password if you don't remember it." });
  }

  const hash = await bcrypt.hash(String(password), 12);
  // New accounts start unverified: they own no rider profiles until they type the
  // code emailed to them (riderAccess), so knowing a rider's email isn't enough.
  const [account] = await db.insert(riderAccountsTable).values({ email: normalized, passwordHash: hash }).returning();

  { // New session id on sign-in (no session fixation); an organizer sign-in in the same browser carries over.
    const organizerUserId = (req.session as any).userId;
    await regenerateSession(req);
    if (organizerUserId) (req.session as any).userId = organizerUserId;
  }
  (req.session as any).riderAccountId = account.id;
  req.session.cookie.maxAge = 30 * 24 * 60 * 60 * 1000;

  const mobileToken = generateMobileToken();
  await insertMobileToken(account.id, mobileToken);

  await sendVerificationCode(account);

  // No linkedProfiles until the email is verified: the count would tell a stranger
  // whether a rider uses this email. (Older apps read a missing count as "unknown"
  // and skip their "no rider profiles" warning; /verify-email returns it.)
  return res.json({ ...accountJson(account), mobileToken, codeSent: true });
});

/** Where the rider website lives, for links in emails. */
function riderSiteUrl(): string {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "");
  const domains = process.env.REPLIT_DOMAINS;
  if (domains) return `https://${domains.split(",")[0]}`;
  return "http://localhost:80";
}

/** The code is printed to the server log for local testing only, never in production. */
const LOG_CODES_FOR_DEV = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";

/**
 * Email a fresh 6-digit code (replacing any earlier one) unless this account has
 * had one in the last minute or 5 in the last hour. Returns how long to wait when limited.
 */
async function sendVerificationCode(account: { id: number; email: string }): Promise<{ sent: boolean; waitMs: number }> {
  const waitMs = verificationCodeSends.take(String(account.id));
  if (waitMs > 0) return { sent: false, waitMs };
  const code = generateCode();
  await db.update(riderAccountsTable).set({
    emailVerifyCodeHash: hashCode(account.id, code),
    emailVerifyExpiresAt: new Date(Date.now() + CODE_TTL_MS),
    emailVerifyAttempts: 0,
  }).where(eq(riderAccountsTable.id, account.id));
  if (LOG_CODES_FOR_DEV) console.info(`[email] DEV ONLY: rider account ${account.id} verification code ${code}`);
  await sendRiderVerificationCodeEmail({ to: account.email, code, appUrl: riderSiteUrl() });
  return { sent: true, waitMs: 0 };
}

/** The account answer every sign-in path returns (the mobile app keys off these fields). */
function accountJson(account: { id: number; email: string; createdAt: Date; emailVerifiedAt: Date | null }) {
  return { id: account.id, email: account.email, createdAt: account.createdAt.toISOString(), emailVerified: account.emailVerifiedAt != null };
}

// POST /rider/auth/verify-email { code } - confirm the signed-in account's email with the emailed code.
router.post("/rider/auth/verify-email", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const [current] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!current) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  if (current.emailVerifiedAt) {
    return res.json({ ok: true, emailVerified: true, linkedProfiles: (await managedRiderIds(current)).length });
  }
  const code = normalizeCode(req.body?.code);
  if (!code) return res.status(400).json({ error: "Enter the 6-digit code from the email we sent you." });

  // Use up one try before checking, so parallel guesses can't get past the limit.
  const [reserved] = await db.update(riderAccountsTable)
    .set({ emailVerifyAttempts: sql`${riderAccountsTable.emailVerifyAttempts} + 1` })
    .where(and(
      eq(riderAccountsTable.id, current.id),
      isNotNull(riderAccountsTable.emailVerifyCodeHash),
      sql`${riderAccountsTable.emailVerifyAttempts} < ${MAX_CODE_ATTEMPTS}`,
    ))
    .returning();
  const result = reserved
    ? checkCode({ accountId: reserved.id, codeHash: reserved.emailVerifyCodeHash, expiresAt: reserved.emailVerifyExpiresAt, attempts: reserved.emailVerifyAttempts }, code)
    : { ok: false as const, reason: current.emailVerifyCodeHash ? "locked" as const : "none" as const };
  if (!result.ok) {
    return res.status(400).json({ error: codeCheckMessage(result), reason: result.reason });
  }

  const [verified] = await db.update(riderAccountsTable).set({
    emailVerifiedAt: new Date(),
    emailVerifyCodeHash: null,
    emailVerifyExpiresAt: null,
    emailVerifyAttempts: 0,
  }).where(eq(riderAccountsTable.id, current.id)).returning();
  // Profiles linked to this email now appear. Zero usually means the rider entered
  // races with a different email, so the app can say so.
  return res.json({ ok: true, emailVerified: true, linkedProfiles: (await managedRiderIds(verified)).length });
});

// POST /rider/auth/verify-email/resend - email a new code (1 a minute, 5 an hour).
router.post("/rider/auth/verify-email/resend", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const [current] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!current) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  if (current.emailVerifiedAt) return res.json({ ok: true, emailVerified: true });
  const { sent, waitMs } = await sendVerificationCode(current);
  if (!sent) {
    res.setHeader("Retry-After", String(Math.ceil(waitMs / 1000)));
    return res.status(429).json({ error: `We just sent a code. ${waitText(waitMs)} before asking for another, and check your spam folder.` });
  }
  return res.json({ ok: true, emailVerified: false, codeSent: true });
});

// POST /rider/auth/login
router.post("/rider/auth/login", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: "Enter both your email address and your password." });
  }

  if (rejectIfThrottled(req, res, "rider", email)) return;
  const normalized = String(email).toLowerCase().trim();
  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.email, normalized));
  // One answer for an unknown email and a wrong password, so sign-in can't be used
  // to find out who has an account. (A bcrypt compare runs either way for the same timing.)
  const valid = await bcrypt.compare(String(password), account?.passwordHash ?? DUMMY_PASSWORD_HASH);
  if (!account || !valid) {
    recordFailedLogin(req, "rider", email);
    return res.status(401).json({ error: RIDER_LOGIN_FAILED });
  }

  clearFailedLogins("rider", email);
  { // New session id on sign-in (no session fixation); an organizer sign-in in the same browser carries over.
    const organizerUserId = (req.session as any).userId;
    await regenerateSession(req);
    if (organizerUserId) (req.session as any).userId = organizerUserId;
  }
  (req.session as any).riderAccountId = account.id;
  req.session.cookie.maxAge = 30 * 24 * 60 * 60 * 1000;

  const mobileToken = generateMobileToken();
  await insertMobileToken(account.id, mobileToken);

  // Not verified yet: send a code now unless one is still waiting to be used.
  let codeSent = false;
  if (!account.emailVerifiedAt) {
    const pending = !!account.emailVerifyCodeHash && !!account.emailVerifyExpiresAt
      && account.emailVerifyExpiresAt.getTime() > Date.now() && account.emailVerifyAttempts < MAX_CODE_ATTEMPTS;
    codeSent = pending || (await sendVerificationCode(account)).sent;
  }

  return res.json({ ...accountJson(account), mobileToken, ...(account.emailVerifiedAt ? {} : { codeSent }) });
});

const RIDER_LOGIN_FAILED = "Your email or password is incorrect. Check the spelling and that Caps Lock is off, or use \"Forgot password\" to reset it. Organizers sign in on Organizer Login.";
// Compared when the email has no account, so that answer takes as long as a wrong password.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("not-a-real-password", 12);

// In-memory store for rider password reset tokens (expires in 1 hour)
const riderResetTokens = new Map<string, { riderAccountId: number; expiresAt: Date }>();

function getRiderAppUrl(): string {
  if (process.env.APP_URL) return process.env.APP_URL;
  const domains = process.env.REPLIT_DOMAINS;
  if (domains) return `https://${domains.split(",")[0]}`;
  return "http://localhost:80";
}

/** The caller's address for send limits (the proxy's view plus Cloudflare's visitor address). */
function callerAddress(req: any): string {
  return clientAddress(req);
}

// POST /rider/auth/forgot-password
router.post("/rider/auth/forgot-password", async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: "Enter an email address." });
  const normalized = String(email).toLowerCase().trim();

  // Limited per email (1 a minute, 5 an hour) and per caller, whether or not the
  // account exists, so it can't flood an inbox or reveal who has an account.
  const waitMs = Math.max(resetEmailSendsByAddress.waitMs(callerAddress(req)), resetEmailSendsByEmail.waitMs(`rider:${normalized}`));
  if (waitMs > 0) {
    res.setHeader("Retry-After", String(Math.ceil(waitMs / 1000)));
    return res.status(429).json({ error: `A reset email was just requested. ${waitText(waitMs)}, then try again, and check your spam folder.` });
  }
  resetEmailSendsByAddress.take(callerAddress(req));
  resetEmailSendsByEmail.take(`rider:${normalized}`);

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.email, normalized));

  if (account) {
    const token = randomBytes(32).toString("hex");
    riderResetTokens.set(token, { riderAccountId: account.id, expiresAt: new Date(Date.now() + 60 * 60 * 1000) });

    const resetUrl = `${getRiderAppUrl()}/rider/reset-password?token=${token}`;
    const html = brandedEmailHtml({
      appUrl: getRiderAppUrl(),
      preheader: "Choose a new password for your RM Roost rider account.",
      eyebrow: "Password reset",
      heading: "Reset your password",
      paragraphs: ["We received a request to reset your RM Roost password. Click the button below to choose a new one."],
      button: { label: "Reset Password", url: resetUrl },
      note: "This link expires in 1 hour. If you didn't ask to reset your password, you can ignore this email; your password won't change.",
    });
    await sendEmail(normalized, "Reset your RM Roost password", html);
  }

  // Always return success to prevent email enumeration
  return res.json({ ok: true });
});

// POST /rider/auth/reset-password
router.post("/rider/auth/reset-password", async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: "This reset link is incomplete. Open the link from your email again." });
  if (String(password).length < 8) return res.status(400).json({ error: "Use a password with at least 8 characters." });

  const record = riderResetTokens.get(String(token));
  if (!record || record.expiresAt < new Date()) {
    riderResetTokens.delete(String(token));
    return res.status(400).json({ error: "This link has expired or is invalid. Please request a new one." });
  }

  const hash = await bcrypt.hash(String(password), 12);
  // The link came to the account's email, so opening it also proves the email is theirs.
  await db.update(riderAccountsTable)
    .set({ passwordHash: hash, emailVerifiedAt: sql`COALESCE(${riderAccountsTable.emailVerifiedAt}, now())` })
    .where(eq(riderAccountsTable.id, record.riderAccountId));
  riderResetTokens.delete(String(token));
  // Signed-in phones and browsers may belong to whoever caused the reset: sign them all out.
  await revokeMobileTokens(record.riderAccountId, null);
  await endRiderSessions(record.riderAccountId);

  return res.json({ ok: true });
});

// POST /rider/auth/change-password
router.post("/rider/auth/change-password", requireRiderAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) return res.status(400).json({ error: "Enter your current password and a new password." });
  if (String(newPassword).length < 8) return res.status(400).json({ error: "Use a new password with at least 8 characters." });

  const riderAccountId = (req.session as any).riderAccountId;
  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const valid = await bcrypt.compare(String(currentPassword), account.passwordHash);
  if (!valid) return res.status(401).json({ error: "Your current password isn't right. Check that Caps Lock is off and try again." });

  const hash = await bcrypt.hash(String(newPassword), 12);
  await db.update(riderAccountsTable).set({ passwordHash: hash }).where(eq(riderAccountsTable.id, riderAccountId));
  // Sign out every other phone; the device making the change (if it's the app) stays signed in.
  await revokeMobileTokens(riderAccountId, presentedMobileToken(req));
  await endRiderSessions(riderAccountId, req.sessionID);

  return res.json({ ok: true });
});

// POST /rider/auth/logout
// Revokes the presented mobile Bearer token (the app's sign-out) and ends the rider
// session. If the same browser session also holds an organizer login, only the rider
// part is cleared so the organizer isn't signed out too.
router.post("/rider/auth/logout", async (req, res) => {
  const token = presentedMobileToken(req);
  if (token) {
    try {
      await deleteMobileToken(token);
    } catch (err) {
      req.log?.error({ err }, "Failed to revoke mobile token on logout");
      return res.status(500).json({ error: "Couldn't sign you out. Try again, or close the browser to end your session." });
    }
  }
  if ((req.session as any).userId) {
    delete (req.session as any).riderAccountId;
    return req.session.save(() => res.json({ ok: true }));
  }
  return req.session.destroy(() => {
    res.clearCookie("connect.sid");
    res.json({ ok: true });
  });
});

// GET /rider/auth/me
router.get("/rider/auth/me", async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  if (!riderAccountId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  return res.json(accountJson(account));
});

// GET /rider/auth/mobile-me — Bearer token auth check for mobile app startup
router.get("/rider/auth/mobile-me", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  return res.json(accountJson(account));
});

// POST /rider/push-token — register Expo push token for the authenticated rider account
router.post("/rider/push-token", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const { expoPushToken } = req.body as { expoPushToken?: string };
  if (!expoPushToken || typeof expoPushToken !== "string") {
    return res.status(400).json({ error: "expoPushToken required" });
  }
  if (!EXPO_PUSH_TOKEN_RE.test(expoPushToken.trim())) {
    return res.status(400).json({ error: "expoPushToken is not a valid Expo push token" });
  }

  await db
    .insert(riderPushTokensTable)
    .values({ riderAccountId, expoPushToken: expoPushToken.trim() })
    .onConflictDoUpdate({
      target: riderPushTokensTable.expoPushToken,
      set: { riderAccountId },
    });

  req.log.info({ riderAccountId }, "Push token registered");
  return res.json({ ok: true });
});

// DELETE /rider/push-token — stop push notifications to this device. Body: { token }.
// Only removes the token if it belongs to the signed-in account.
router.delete("/rider/push-token", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const { token } = (req.body ?? {}) as { token?: string };
  if (!token || typeof token !== "string") {
    return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });
  }
  const removed = await db
    .delete(riderPushTokensTable)
    .where(and(
      eq(riderPushTokensTable.riderAccountId, riderAccountId),
      eq(riderPushTokensTable.expoPushToken, token),
    ))
    .returning({ id: riderPushTokensTable.id });
  return res.json({ ok: true, removed: removed.length });
});

// GET /rider/my-event-ids — lightweight list of event IDs any family rider is registered for
router.get("/rider/my-event-ids", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const familyRiders = await db
    .select({ id: ridersTable.id })
    .from(ridersTable)
    .where(await managedRiderWhere(account));

  if (familyRiders.length === 0) return res.json({ eventIds: [] });

  const familyRiderIds = familyRiders.map(r => r.id);

  const regs = await db
    .selectDistinct({ eventId: registrationsTable.eventId })
    .from(registrationsTable)
    .where(and(
      inArray(registrationsTable.riderId, familyRiderIds),
      ne(registrationsTable.status, "void"),
    ));
  // Group races the account's riders are on as team members.
  const teamEventIds = (await teamsForRiders(familyRiderIds)).map(t => t.eventId);

  return res.json({ eventIds: [...new Set([...regs.map(r => r.eventId), ...teamEventIds])] });
});

// GET /rider/events/:eventId/my-registrations — classes this account's riders are registered for
router.get("/rider/events/:eventId/my-registrations", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const eventId = parseInt(req.params.eventId ?? "", 10);
  if (isNaN(eventId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const familyRiders = await db
    .select({ id: ridersTable.id, firstName: ridersTable.firstName, lastName: ridersTable.lastName })
    .from(ridersTable)
    .where(await managedRiderWhere(account));

  if (familyRiders.length === 0) return res.json({ registeredClasses: [], registrations: [] });

  const familyRiderIds = familyRiders.map(r => r.id);
  const riderNameMap = new Map(familyRiders.map(r => [r.id, `${r.firstName ?? ""} ${r.lastName ?? ""}`.trim()]));

  const regs = await db
    .select({
      id: registrationsTable.id,
      raceClass: registrationsTable.raceClass,
      riderId: registrationsTable.riderId,
      status: registrationsTable.status,
    })
    .from(registrationsTable)
    .where(and(
      eq(registrationsTable.eventId, eventId),
      inArray(registrationsTable.riderId, familyRiderIds),
      ne(registrationsTable.status, "void"),
      // A payment the rider backed out of doesn't hold the class; registering again clears it.
      or(eq(registrationsTable.paymentStatus, "paid"), eq(registrationsTable.status, "confirmed")),
    ));

  return res.json({
    registeredClasses: regs.map(r => r.raceClass).filter(Boolean),
    registrations: regs.map(r => ({
      id: r.id,
      raceClass: r.raceClass,
      riderId: r.riderId,
      riderName: r.riderId != null ? (riderNameMap.get(r.riderId) ?? "") : "",
      status: r.status,
    })),
  });
});

// PATCH /rider/events/:eventId/my-registrations/:regId — rider changes their own registered class
router.patch("/rider/events/:eventId/my-registrations/:regId", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const eventId = parseInt(req.params.eventId ?? "", 10);
  const regId = parseInt(req.params.regId ?? "", 10);
  if (isNaN(eventId) || isNaN(regId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const { raceClass } = req.body;
  if (!raceClass || typeof raceClass !== "string") return res.status(400).json({ error: "Choose a class." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const familyRiders = await db
    .select({ id: ridersTable.id })
    .from(ridersTable)
    .where(await managedRiderWhere(account));
  const familyRiderIds = familyRiders.map(r => r.id);

  const [reg] = await db.select().from(registrationsTable)
    .where(and(eq(registrationsTable.id, regId), eq(registrationsTable.eventId, eventId)));

  if (!reg) return res.status(404).json({ error: "This registration couldn't be found. It may have been cancelled. Refresh the page and try again." });
  if (reg.riderId == null || !familyRiderIds.includes(reg.riderId)) {
    return res.status(403).json({ error: "This registration isn't on your account. Sign in with the account that registered." });
  }
  if (reg.status === "void") return res.status(400).json({ error: "This registration was voided. Contact the event organizer if you think that's a mistake." });

  const [event] = await db.select({ status: eventsTable.status, raceClasses: eventsTable.raceClasses, date: eventsTable.date })
    .from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  if (event.status !== "registration_open" || eventDateReached(event)) {
    return res.status(409).json({ error: "Classes can only be changed while registration is open. Contact the event organizer for help." });
  }

  const availableClasses = (event.raceClasses as string[] | null) ?? [];
  if (availableClasses.length > 0 && !availableClasses.includes(raceClass)) {
    return res.status(400).json({ error: `${raceClass} is not available at this event` });
  }

  const oldRaceClass = reg.raceClass;
  if (oldRaceClass === raceClass) {
    return res.json({ id: reg.id, raceClass });
  }

  const [updated] = await db.update(registrationsTable)
    .set({ raceClass })
    .where(eq(registrationsTable.id, regId))
    .returning();

  if (oldRaceClass && updated && reg.riderId != null) {
    // One check-in per rider and class: if the new class already has one, keep it.
    const [already] = await db.select({ id: checkinsTable.id }).from(checkinsTable).where(and(
      eq(checkinsTable.eventId, eventId),
      eq(checkinsTable.riderId, reg.riderId),
      eq(checkinsTable.raceClass, raceClass),
    ));
    if (already) {
      await db.delete(checkinsTable).where(and(
        eq(checkinsTable.eventId, eventId),
        eq(checkinsTable.riderId, reg.riderId),
        eq(checkinsTable.raceClass, oldRaceClass),
      ));
    } else {
      await db.update(checkinsTable)
        .set({ raceClass })
        .where(and(
          eq(checkinsTable.eventId, eventId),
          eq(checkinsTable.riderId, reg.riderId),
          eq(checkinsTable.raceClass, oldRaceClass),
        ));
    }
    await db.update(raceResultsTable)
      .set({ raceClass })
      .where(and(
        eq(raceResultsTable.eventId, eventId),
        eq(raceResultsTable.riderId, reg.riderId),
        eq(raceResultsTable.raceClass, oldRaceClass),
      ));
  }

  return res.json({ id: updated.id, raceClass: updated.raceClass });
});

// POST /rider/events/:eventId/registrations/cancel — rider cancels their own registration(s)
router.post("/rider/events/:eventId/registrations/cancel", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const eventId = parseInt(req.params.eventId ?? "", 10);
  if (isNaN(eventId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const { registrationIds } = req.body as { registrationIds?: unknown };
  if (!Array.isArray(registrationIds) || registrationIds.length === 0) {
    return res.status(400).json({ error: "Pick at least one registration." });
  }
  const ids = (registrationIds as unknown[]).map(Number).filter(n => !isNaN(n));
  if (ids.length === 0) return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const familyRiders = await db
    .select({ id: ridersTable.id })
    .from(ridersTable)
    .where(await managedRiderWhere(account));
  const familyRiderIds = familyRiders.map(r => r.id);

  // Verify ownership — all IDs must belong to a family rider for this event
  const regs = await db
    .select({ id: registrationsTable.id, riderId: registrationsTable.riderId, status: registrationsTable.status, compCode: registrationsTable.compCode })
    .from(registrationsTable)
    .where(and(
      inArray(registrationsTable.id, ids),
      eq(registrationsTable.eventId, eventId),
    ));

  for (const reg of regs) {
    if (reg.riderId == null || !familyRiderIds.includes(reg.riderId)) {
      return res.status(403).json({ error: "This registration isn't on your account. Sign in with the account that registered." });
    }
    if (reg.status === "void") {
      return res.status(400).json({ error: "This registration is already cancelled. Refresh the page to see it." });
    }
  }
  if (regs.length !== ids.length) {
    return res.status(404).json({ error: "Some of these registrations no longer exist. Refresh the page and try again." });
  }

  // After registration closes (lineups built, race day, results), a rider
  // can't cancel online any more: they talk to the organizer.
  const [cancelEvent] = await db.select({ status: eventsTable.status, date: eventsTable.date })
    .from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!cancelEvent) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });
  if (cancelEvent.status !== "registration_open" || eventDateReached(cancelEvent)) {
    return res.status(409).json({ error: "Registration has closed, so entries can't be cancelled online. Contact the event organizer." });
  }

  const now = new Date();

  await db.update(registrationsTable)
    .set({ status: "void", cancelledAt: now, cancellationSource: "rider" })
    .where(inArray(registrationsTable.id, ids));
  // Give discount-code uses back once nothing active carries the code.
  const codeHolders = new Map<string, { riderId: number; code: string }>();
  for (const r of regs) {
    const code = r.compCode;
    if (r.riderId != null && code) codeHolders.set(`${r.riderId}:${code}`, { riderId: r.riderId, code });
  }
  for (const { riderId, code } of codeHolders.values()) {
    await releaseCompCodeIfCheckoutInactive(eventId, riderId, code).catch(() => {});
  }

  // Remove check-in records for these registrations so riders don't appear on race-day lists
  const cancelledRiderIds = [...new Set(regs.map(r => r.riderId!))];
  for (const riderId of cancelledRiderIds) {
    const remaining = await db
      .select({ id: registrationsTable.id })
      .from(registrationsTable)
      .where(and(
        eq(registrationsTable.eventId, eventId),
        eq(registrationsTable.riderId, riderId),
        ne(registrationsTable.status, "void"),
      ));
    if (remaining.length === 0) {
      await db.delete(checkinsTable).where(and(
        eq(checkinsTable.eventId, eventId),
        eq(checkinsTable.riderId, riderId),
      ));
    }
  }

  return res.json({ cancelled: regs.length });
});

// GET /rider/profiles — all rider profiles linked to this account's email
router.get("/rider/profiles", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const riders = await db.select().from(ridersTable)
    .where(await managedRiderWhere(account));

  // For each rider, compute summary stats from race results
  const profilesWithStats = await Promise.all(
    riders.map(async (rider) => {
      const results = await db
        .select({
          eventId: raceResultsTable.eventId,
          position: raceResultsTable.position,
          points: raceResultsTable.points,
          dnf: raceResultsTable.dnf,
          dns: raceResultsTable.dns,
          eventDate: eventsTable.date,
        })
        .from(raceResultsTable)
        .leftJoin(eventsTable, eq(raceResultsTable.eventId, eventsTable.id))
        .where(or(
          eq(raceResultsTable.riderId, rider.id),
          // Group races this rider rode on as a team member (filed under the captain).
          ...(await teamsForRiders([rider.id])).map(t => and(eq(raceResultsTable.riderId, t.captainRiderId), eq(raceResultsTable.eventId, t.eventId))),
        ));

      const uniqueEvents = new Set(results.map((r) => r.eventId));
      const finishes = results.filter((r) => !r.dnf && !r.dns);
      const totalPoints = finishes.reduce((s, r) => s + (r.points ?? 0), 0);
      const bestPosition = finishes.length > 0 ? Math.min(...finishes.map((r) => r.position)) : null;
      const dates = results.map((r) => r.eventDate).filter(Boolean) as string[];
      const lastRaced = dates.length > 0 ? dates.sort().at(-1) : null;

      return {
        id: rider.id,
        firstName: rider.firstName,
        lastName: rider.lastName,
        email: rider.email,
        bibNumber: rider.bibNumber,
        rfidNumber: rider.rfidNumber,
        dateOfBirth: rider.dateOfBirth,
        bikeManufacturer: rider.bikeManufacturer ?? null,
        bikeModel: rider.bikeModel ?? null,
        bikeYear: rider.bikeYear ?? null,
        skillLevel: rider.skillLevel ?? null,
        raceTypes: (rider.raceTypes as string[] | null) ?? [],
        aiMaintenanceSuggestions: rider.aiMaintenanceSuggestions ?? false,
        avatarUrl: rider.avatarUrl ?? null,
        coverUrl: rider.coverUrl ?? null,
        eventsRaced: uniqueEvents.size,
        totalPoints,
        bestPosition,
        lastRaced,
      };
    })
  );

  // Attach bikes for each rider
  const riderIds = profilesWithStats.map(p => p.id);
  const allBikes = riderIds.length > 0
    ? await db.select().from(riderBikesTable).where(inArray(riderBikesTable.riderId, riderIds)).orderBy(asc(riderBikesTable.createdAt))
    : [];
  const bikesMap = new Map<number, typeof allBikes>();
  for (const bike of allBikes) {
    const arr = bikesMap.get(bike.riderId) ?? [];
    arr.push(bike);
    bikesMap.set(bike.riderId, arr);
  }
  return res.json(profilesWithStats.map(p => ({ ...p, bikes: bikesMap.get(p.id) ?? [] })));
});

// GET /rider/registration-prefill?eventId= — every rider profile this account
// owns or manages, each with what its registration form for this event starts
// with (profile, then latest entries, usual classes). Signed-in app and website
// registration use it so a returning rider has next to nothing to type. Only
// this account's own riders (riderAccess) — never anyone found by email.
router.get("/rider/registration-prefill", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const eventId = Number(req.query.eventId);
  if (!Number.isInteger(eventId) || eventId <= 0) return res.status(400).json({ error: "This link looks broken. Go back and open the event again." });
  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const [event] = await db.select({ id: eventsTable.id, raceClasses: eventsTable.raceClasses }).from(eventsTable).where(eq(eventsTable.id, eventId));
  if (!event) return res.status(404).json({ error: "This event couldn't be found. It may have been deleted. Go back to Events and open it again." });

  const ids = await managedRiderIds(account);
  if (ids.length === 0) return res.json({ accountEmail: account.email, riders: [] });
  const riders = await db.select().from(ridersTable).where(inArray(ridersTable.id, ids)).orderBy(asc(ridersTable.id));
  const entries = await db.select({
    riderId: registrationsTable.riderId,
    eventId: registrationsTable.eventId,
    raceClass: registrationsTable.raceClass,
    status: registrationsTable.status,
    paymentStatus: registrationsTable.paymentStatus,
    createdAt: registrationsTable.createdAt,
    id: registrationsTable.id,
    bibNumber: registrationsTable.bibNumber,
    amaNumber: registrationsTable.amaNumber,
    clubIdNumber: registrationsTable.clubIdNumber,
    bikeBrand: registrationsTable.bikeBrand,
    bikeModel: registrationsTable.bikeModel,
    bikeYear: registrationsTable.bikeYear,
    sponsors: registrationsTable.sponsors,
    statsEmailOptIn: registrationsTable.statsEmailOptIn,
    transponderRental: registrationsTable.transponderRental,
    myLapsTransponderNumber: registrationsTable.myLapsTransponderNumber,
    rmTrackrTransponder: registrationsTable.rmTrackrTransponder,
  }).from(registrationsTable)
    .where(inArray(registrationsTable.riderId, ids))
    .orderBy(desc(registrationsTable.createdAt), desc(registrationsTable.id))
    .limit(500);
  const team = await db.select({ riderId: teamMembersTable.riderId, rfidNumber: teamMembersTable.rfidNumber, trackrNumber: teamMembersTable.trackrNumber, trackrChoice: teamMembersTable.trackrChoice })
    .from(teamMembersTable)
    .where(inArray(teamMembersTable.riderId, ids))
    .orderBy(desc(teamMembersTable.updatedAt), desc(teamMembersTable.id));

  const today = new Date().toISOString().slice(0, 10);
  const owned = await listTranspondersForRiders(riders.map(r => r.id));
  const list = riders.map(r => buildRegistrationPrefill(
    { ...r, trackrNumbers: (owned.get(r.id) ?? []).filter(t => t.kind === "trackr").map(t => t.number.toLowerCase()) },
    entries.filter(e => e.riderId === r.id),
    team.filter(t => t.riderId === r.id),
    { id: event.id, raceClasses: event.raceClasses ?? null },
    today,
  ));
  // Most recently raced first, so the usual rider is the first choice.
  const lastAt = new Map<number, number>();
  for (const e of entries) if (!lastAt.has(e.riderId) && e.status !== "void") lastAt.set(e.riderId, new Date(e.createdAt).getTime());
  list.sort((a, b) => (lastAt.get(b.riderId) ?? 0) - (lastAt.get(a.riderId) ?? 0));
  return res.json({ accountEmail: account.email, riders: list });
});

// GET /rider/profiles/:riderId/history
router.get("/rider/profiles/:riderId/history", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  // Verify this rider belongs to the account's email
  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider) return res.status(404).json({ error: "This rider couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (!(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  const eventIdFilter = req.query.eventId ? parseInt(req.query.eventId as string, 10) : null;
  // Group races: a team's results are filed under its captain, so a team member
  // also sees the captain's results at that event.
  const teamLinks = await teamsForRiders([riderId]);
  const ownOrTeam = or(
    eq(raceResultsTable.riderId, riderId),
    ...teamLinks.map(t => and(eq(raceResultsTable.riderId, t.captainRiderId), eq(raceResultsTable.eventId, t.eventId))),
  )!;
  const historyWhere = eventIdFilter && !isNaN(eventIdFilter)
    ? and(ownOrTeam, eq(raceResultsTable.eventId, eventIdFilter))
    : ownOrTeam;

  const rows = await db
    .select({
      resultId: raceResultsTable.id,
      resultRiderId: raceResultsTable.riderId,
      eventId: raceResultsTable.eventId,
      eventName: eventsTable.name,
      eventDate: eventsTable.date,
      eventEndDate: eventsTable.endDate,
      eventState: eventsTable.state,
      eventLocation: eventsTable.location,
      eventImageUrl: eventsTable.imageUrl,
      timingTechnology: eventsTable.timingTechnology,
      raceStyle: eventsTable.raceStyle,
      motoId: raceResultsTable.motoId,
      motoName: motosTable.name,
      motoNumber: motosTable.motoNumber,
      motoType: motosTable.type,
      raceClass: raceResultsTable.raceClass,
      position: raceResultsTable.position,
      points: raceResultsTable.points,
      totalTime: raceResultsTable.totalTime,
      lapTimes: raceResultsTable.lapTimes,
      dnf: raceResultsTable.dnf,
      dns: raceResultsTable.dns,
      bibNumber: raceResultsTable.bibNumber,
      resultsFinalizedAt: motosTable.resultsFinalizedAt,
    })
    .from(raceResultsTable)
    .leftJoin(motosTable, eq(raceResultsTable.motoId, motosTable.id))
    .leftJoin(eventsTable, eq(raceResultsTable.eventId, eventsTable.id))
    .where(historyWhere)
    .orderBy(desc(eventsTable.date), asc(motosTable.motoNumber));

  // ── Per-lap gap computation ────────────────────────────────────────────────
  // For each moto this rider raced, load ALL riders' lap times so we can
  // compute, per lap, the gap to the leader and to the rider directly ahead
  // (based on cumulative race time at the end of that lap).
  const parseLapValueMs = (lt: unknown): number | null => {
    if (typeof lt === "number") return lt > 0 ? lt : null;
    const s = lt && typeof lt === "object" && "time" in lt ? String((lt as { time: string }).time) : String(lt ?? "");
    const m = s.trim().match(/^(\d+):(\d{2})\.(\d{1,3})$/);
    if (m) return parseInt(m[1]) * 60_000 + parseInt(m[2]) * 1_000 + parseInt(m[3].padEnd(3, "0"));
    if (/^\d+$/.test(s.trim()) && parseInt(s.trim(), 10) > 1000) return parseInt(s.trim(), 10); // ms as text
    const sec = s.trim().replace(/s$/i, "").match(/^(\d+)(?:\.(\d{1,3}))?$/);
    if (sec) return parseInt(sec[1]) * 1_000 + (sec[2] ? parseInt(sec[2].padEnd(3, "0")) : 0);
    return null;
  };

  const motoIds = [...new Set(rows.map((r) => r.motoId))];
  const competitorRows = motoIds.length
    ? await db
        .select({
          motoId: raceResultsTable.motoId,
          riderId: raceResultsTable.riderId,
          lapTimes: raceResultsTable.lapTimes,
          dns: raceResultsTable.dns,
          dnf: raceResultsTable.dnf,
          position: raceResultsTable.position,
        })
        .from(raceResultsTable)
        .where(inArray(raceResultsTable.motoId, motoIds))
    : [];

  // Riders who started each moto, for "P4 of 18".
  const fieldSizeByMoto = new Map<number, number>();
  for (const cr of competitorRows) {
    if (!cr.dns) fieldSizeByMoto.set(cr.motoId, (fieldSizeByMoto.get(cr.motoId) ?? 0) + 1);
  }

  // motoId → array of { riderId, cum: cumulative ms at end of each lap }
  const cumByMoto = new Map<number, Array<{ riderId: number; cum: number[] }>>();
  for (const cr of competitorRows) {
    const laps = ((cr.lapTimes as unknown[]) ?? []).map(parseLapValueMs);
    if (laps.some((l) => l == null) || laps.length === 0) continue;
    const cum: number[] = [];
    let t = 0;
    for (const l of laps) { t += l!; cum.push(t); }
    if (!cumByMoto.has(cr.motoId)) cumByMoto.set(cr.motoId, []);
    cumByMoto.get(cr.motoId)!.push({ riderId: cr.riderId, cum });
  }

  /** Gap (ms) to leader and to the rider directly ahead at the end of each lap. */
  const computeLapGaps = (motoId: number, lapCount: number, resultRiderId: number): Array<{ leader: number | null; ahead: number | null }> => {
    const field = cumByMoto.get(motoId) ?? [];
    const me = field.find((f) => f.riderId === resultRiderId);
    const gaps: Array<{ leader: number | null; ahead: number | null }> = [];
    for (let i = 0; i < lapCount; i++) {
      if (!me || me.cum[i] == null) { gaps.push({ leader: null, ahead: null }); continue; }
      const myCum = me.cum[i];
      // Everyone who has completed at least i+1 laps, ranked by cumulative time
      const ranked = field.filter((f) => f.cum[i] != null).map((f) => f.cum[i]).sort((a, b) => a - b);
      const leaderCum = ranked[0];
      if (leaderCum == null || myCum <= leaderCum) { gaps.push({ leader: 0, ahead: null }); continue; }
      // Rider directly ahead = largest cumulative time strictly below mine
      const aheadCum = [...ranked].reverse().find((c) => c < myCum) ?? null;
      gaps.push({
        leader: myCum - leaderCum,
        ahead: aheadCum != null ? myCum - aheadCum : null,
      });
    }
    return gaps;
  };

  /**
   * Running position at the end of each lap (1 = leading), ranked by cumulative
   * time among riders who had completed that lap. Null where this rider's laps
   * can't be read.
   */
  const computePositionByLap = (motoId: number, lapCount: number, resultRiderId: number): Array<number | null> => {
    const field = cumByMoto.get(motoId) ?? [];
    const me = field.find((f) => f.riderId === resultRiderId);
    const out: Array<number | null> = [];
    for (let i = 0; i < lapCount; i++) {
      const myCum = me?.cum[i];
      if (myCum == null) { out.push(null); continue; }
      out.push(1 + field.filter((f) => f.cum[i] != null && f.cum[i] < myCum).length);
    }
    return out;
  };

  /**
   * The winner's average lap (ms) in each moto, for "% off the winner's pace",
   * which compares across tracks where raw lap times can't. Motocross skips
   * lap 1 (it includes the start), the same as the rider's own laps in the app.
   */
  const styleByMoto = new Map(rows.map((r) => [r.motoId, r.raceStyle]));
  const winnerAvgLapByMoto = new Map<number, number>();
  for (const cr of competitorRows) {
    if (cr.position !== 1 || cr.dnf || cr.dns) continue;
    const parsed = ((cr.lapTimes as unknown[]) ?? []).map(parseLapValueMs);
    if (parsed.length === 0 || parsed.some((l) => l == null)) continue;
    const laps = parsed as number[];
    const counted = styleByMoto.get(cr.motoId) === "motocross" && laps.length > 1 ? laps.slice(1) : laps;
    winnerAvgLapByMoto.set(cr.motoId, Math.round(counted.reduce((a, b) => a + b, 0) / counted.length));
  }

  // Group by event
  const eventMap = new Map<number, {
    eventId: number;
    eventName: string;
    eventDate: string;
    eventEndDate: string | null;
    eventState: string;
    eventLocation: string | null;
    /** Organizer's event image ("/api/storage/..." path), for the Race Report hero. */
    eventImageUrl: string | null;
    timingTechnology: string | null;
    timingTags?: TimingTags;
    raceStyle: string | null;
    raceClass: string;
    /** Group races: the team this rider rode on. */
    teamName: string | null;
    motos: Array<{
      motoId: number;
      motoName: string;
      motoNumber: number;
      motoType: string;
      position: number;
      points: number | null;
      totalTime: string | null;
      lapTimes: string[];
      lapGaps: Array<{ leader: number | null; ahead: number | null }>;
      /** Running position at the end of each lap (1 = leading). */
      positionByLap: Array<number | null>;
      /** Riders who started this moto (DNS excluded). */
      fieldSize: number;
      /** The moto winner's average lap in ms (motocross skips lap 1); null without readable laps. */
      winnerAvgLapMs: number | null;
      dnf: boolean;
      dns: boolean;
      bibNumber: string | null;
      /** Finalized by the organizer; otherwise these are unofficial results. */
      official: boolean;
      /** This rider's sector (split) times per lap, when the course had split readers. */
      sectors: RiderMotoSectors | null;
      /** Group races: the team's riders and the laps each of them rode. */
      team: {
        name: string | null;
        members: Array<{ position: number; name: string; isYou: boolean; lapCount: number; lapTimes: string[]; totalTime: string | null; bestLap: string | null }>;
      } | null;
    }>;
  }>();

  // Sector times only for the races where this rider was read at a split.
  const splitMotoIds = motoIds.length
    ? new Set((await db.selectDistinct({ motoId: splitCrossingsTable.motoId }).from(splitCrossingsTable)
      .where(and(inArray(splitCrossingsTable.riderId, [riderId, ...teamLinks.map(t => t.captainRiderId)]), inArray(splitCrossingsTable.motoId, motoIds)))).map(r => r.motoId))
    : new Set<number>();
  const resultRiderByMoto = new Map(rows.map(r => [r.motoId, r.resultRiderId]));
  const sectorsByMoto = new Map<number, RiderMotoSectors | null>();
  for (const motoId of splitMotoIds) {
    const moto = await computeMotoSectors(motoId).catch(() => null);
    const mine = moto?.byRider.get(resultRiderByMoto.get(motoId) ?? riderId);
    sectorsByMoto.set(motoId, moto && mine ? {
      names: moto.names,
      laps: mine.laps.filter(l => l.complete).map(l => ({ lapNumber: l.lapNumber, sectorsMs: l.sectorsMs })),
      bestMs: mine.best,
      fieldBestMs: moto.fieldBest,
    } : null);
  }

  // Team breakdowns: the roster for each team result (this rider's own team, or one they rode on).
  const teamNames = new Map<string, string>();
  const teamRosterReg = new Map<string, number>();
  for (const key of new Set(rows.map(r => `${r.eventId}:${r.resultRiderId}`))) {
    const [eventId, resultRiderId] = key.split(":").map(Number);
    const [teamReg] = await db.select({ teamName: registrationsTable.teamName }).from(registrationsTable)
      .where(and(eq(registrationsTable.eventId, eventId), eq(registrationsTable.riderId, resultRiderId), ne(registrationsTable.status, "void"), isNotNull(registrationsTable.teamName)))
      .limit(1);
    if (!teamReg) continue;
    teamNames.set(key, teamReg.teamName!);
    const rosterReg = await teamRegistrationId(eventId, resultRiderId);
    if (rosterReg) teamRosterReg.set(key, rosterReg);
  }
  const msOrNull = (laps: number[]) => (laps.length ? formatLapTime(laps.reduce((a, b) => a + b, 0)) : null);
  const teamBreakdown = async (row: (typeof rows)[number]) => {
    const key = `${row.eventId}:${row.resultRiderId}`;
    const rosterReg = teamRosterReg.get(key);
    if (!teamNames.has(key)) return null;
    const members = rosterReg ? await teamMotoBreakdown(row.motoId, rosterReg, row.resultRiderId) : [];
    return {
      name: teamNames.get(key) ?? null,
      members: members.map(m => ({
        position: m.position,
        name: m.name,
        isYou: m.riderId === riderId,
        lapCount: m.lapsMs.length,
        lapTimes: m.lapsMs.map(formatLapTime),
        totalTime: msOrNull(m.lapsMs),
        bestLap: m.lapsMs.length ? formatLapTime(Math.min(...m.lapsMs)) : null,
      })),
    };
  };

  for (const row of rows) {
    if (!eventMap.has(row.eventId)) {
      eventMap.set(row.eventId, {
        eventId: row.eventId,
        eventName: row.eventName ?? `Event ${row.eventId}`,
        eventDate: row.eventDate ?? "",
        eventEndDate: row.eventEndDate ?? null,
        eventState: row.eventState ?? "",
        eventLocation: row.eventLocation ?? null,
        eventImageUrl: row.eventImageUrl ?? null,
        timingTechnology: row.timingTechnology ?? null,
        raceStyle: row.raceStyle ?? null,
        raceClass: row.raceClass,
        teamName: teamNames.get(`${row.eventId}:${row.resultRiderId}`) ?? null,
        motos: [],
      });
    }
    const lapTimesFormatted = ((row.lapTimes as unknown[]) ?? []).map((lt) => {
      if (typeof lt === "number") return formatLapTime(lt);
      // Some imports store milliseconds as text ("119386"): format those like numbers.
      if (typeof lt === "string" && /^\d+$/.test(lt.trim()) && parseInt(lt.trim(), 10) > 1000) return formatLapTime(parseInt(lt.trim(), 10));
      if (lt && typeof lt === "object" && "time" in lt) return (lt as { time: string }).time;
      return String(lt ?? "");
    }).filter(Boolean);
    eventMap.get(row.eventId)!.motos.push({
      motoId: row.motoId,
      motoName: row.motoName ?? `Moto ${row.motoNumber}`,
      motoNumber: row.motoNumber ?? 0,
      motoType: row.motoType ?? "heat",
      position: row.position,
      points: row.points,
      totalTime: row.totalTime,
      lapTimes: lapTimesFormatted,
      lapGaps: computeLapGaps(row.motoId, lapTimesFormatted.length, row.resultRiderId),
      positionByLap: computePositionByLap(row.motoId, lapTimesFormatted.length, row.resultRiderId),
      fieldSize: fieldSizeByMoto.get(row.motoId) ?? 0,
      winnerAvgLapMs: winnerAvgLapByMoto.get(row.motoId) ?? null,
      dnf: row.dnf,
      dns: row.dns,
      bibNumber: row.bibNumber,
      official: row.resultsFinalizedAt != null || row.motoType === "practice",
      sectors: sectorsByMoto.get(row.motoId) ?? null,
      team: await teamBreakdown(row),
    });
  }

  // Which kinds of tag timed each event (RM TrackR, RFID or both), for its label.
  const tagsByEvent = await eventsTimingTags([...eventMap.keys()]);
  const history = Array.from(eventMap.values()).map((ev) => {
    const finishes = ev.motos.filter((m) => !m.dnf && !m.dns);
    return {
      ...ev,
      timingTags: tagsByEvent.get(ev.eventId),
      totalPoints: finishes.reduce((s, m) => s + (m.points ?? 0), 0),
      bestPosition: finishes.length > 0 ? Math.min(...finishes.map((m) => m.position)) : null,
    };
  });

  return res.json({
    rider: {
      ...rider,
      rfidNumber: rider.rfidNumber ?? null,
      myLapsTransponderNumber: rider.mylapsTransponderId ?? null,
    },
    history,
  });
});

// GET /rider/profiles/:riderId — full profile detail
router.get("/rider/profiles/:riderId", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider) return res.status(404).json({ error: "This rider couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (!(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  // What the profile has no column for, from the rider's latest entry (registration prefill).
  const [lastEntry] = await db.select({ clubIdNumber: registrationsTable.clubIdNumber, statsEmailOptIn: registrationsTable.statsEmailOptIn })
    .from(registrationsTable)
    .where(and(eq(registrationsTable.riderId, riderId), ne(registrationsTable.status, "void")))
    .orderBy(desc(registrationsTable.createdAt))
    .limit(1);

  return res.json({
    id: rider.id,
    firstName: rider.firstName,
    lastName: rider.lastName,
    email: rider.email,
    lastClubIdNumber: lastEntry?.clubIdNumber ?? null,
    lastStatsEmailOptIn: lastEntry?.statsEmailOptIn ?? false,
    phone: rider.phone ?? null,
    dateOfBirth: rider.dateOfBirth ?? null,
    emergencyContact: rider.emergencyContact ?? null,
    emergencyPhone: rider.emergencyPhone ?? null,
    rfidNumber: rider.rfidNumber ?? null,
    bibNumber: rider.bibNumber ?? null,
    amaNumber: rider.amaNumber ?? null,
    bikeManufacturer: rider.bikeManufacturer ?? null,
    bikeModel: rider.bikeModel ?? null,
    bikeYear: rider.bikeYear ?? null,
    sponsors: rider.sponsors ?? null,
    myLapsTransponderNumber: rider.mylapsTransponderId ?? null,
    streetAddress: rider.streetAddress ?? null,
    city: rider.city ?? null,
    homeState: rider.homeState ?? null,
    zip: rider.zip ?? null,
    raceTypes: (rider.raceTypes as string[] | null) ?? [],
    // Racer profile
    bio: rider.bio ?? null,
    plateColor: rider.plateColor ?? null,
    profileVisibility: rider.profileVisibility ?? null,
    avatarUrl: rider.avatarUrl ?? null,
    coverUrl: rider.coverUrl ?? null,
    effectiveVisibility: effectiveVisibility(rider, new Date().toISOString().slice(0, 10)),
    isMinor: (() => { const a = ageOn(rider.dateOfBirth, new Date().toISOString().slice(0, 10)); return a != null && a < 18; })(),
    // Every RM TrackR / RFID sticker this rider owns (e.g. one per bike).
    transponders: await listRiderTransponders(rider.id),
  });
});

// PATCH /rider/profiles/:riderId/rfid — rider self-service RFID update
router.patch("/rider/profiles/:riderId/rfid", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider) return res.status(404).json({ error: "This rider couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (!(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  const { rfidNumber } = req.body;
  const value = typeof rfidNumber === "string" ? rfidNumber.trim() : null;

  // Riders can add a sticker number when none is on file; only organizers change or clear one.
  const current = rider.rfidNumber?.trim() || null;
  if (current) {
    if ((value ?? "").toUpperCase() === current.toUpperCase()) return res.json({ rfidNumber: current });
    return res.status(403).json({ error: TIMING_NUMBER_LOCKED });
  }
  if (!value) return res.json({ rfidNumber: null });

  const [updated] = await db
    .update(ridersTable)
    .set({ rfidNumber: value || null })
    .where(eq(ridersTable.id, riderId))
    .returning();

  return res.json({ rfidNumber: updated.rfidNumber ?? null });
});

// PATCH /rider/profiles/:riderId — rider self-service profile update
router.patch("/rider/profiles/:riderId", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider) return res.status(404).json({ error: "This rider couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (!(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  const invalidDob = checkBirthDate(req.body?.dateOfBirth);
  if (invalidDob) return res.status(400).json({ error: invalidDob });

  const allowed = [
    "firstName", "lastName", "phone", "dateOfBirth",
    "emergencyContact", "emergencyPhone",
    "bibNumber", "amaNumber", "bikeManufacturer", "bikeModel", "bikeYear", "sponsors",
    "streetAddress", "city", "homeState", "zip",
    "skillLevel",
  ] as const;

  type AllowedKey = typeof allowed[number];
  const patch: Partial<Record<AllowedKey, string | null>> & { mylapsTransponderId?: string | null; raceTypes?: string[] | null } = {};

  for (const key of allowed) {
    if (key in req.body) {
      const val = req.body[key];
      patch[key] = typeof val === "string" ? val.trim() || null : null;
    }
  }

  // The legacy API property maps to the retained DB property. Riders can add an
  // RM TrackR number when none is on file; only organizers change or clear one.
  // Sending the saved number back unchanged (older app forms do) is fine.
  if ("myLapsTransponderNumber" in req.body) {
    const val = req.body.myLapsTransponderNumber;
    const next = typeof val === "string" ? val.trim() || null : null;
    const current = rider.mylapsTransponderId?.trim() || null;
    if (current) {
      if (next != null && next.toUpperCase() !== current.toUpperCase()) {
        return res.status(403).json({ error: TIMING_NUMBER_LOCKED });
      }
    } else if (next) {
    { const registryProblem = await trackrFieldProblem(next); if (registryProblem) return res.status(422).json({ error: registryProblem }); }
      patch.mylapsTransponderId = next;
    }
  }

  // Racer profile: bio, number-plate colour and who can see the profile.
  const profilePatch: { bio?: string | null; plateColor?: string | null; profileVisibility?: string | null } = {};
  if ("bio" in req.body) {
    const bio = typeof req.body.bio === "string" ? req.body.bio.trim() : "";
    if (bio.length > BIO_MAX) return res.status(400).json({ error: `Keep the bio to ${BIO_MAX} characters or fewer.` });
    profilePatch.bio = bio || null;
  }
  if ("plateColor" in req.body) {
    const c = req.body.plateColor;
    if (c != null && !(PLATE_COLORS as readonly string[]).includes(c)) return res.status(400).json({ error: "Pick one of the plate colors shown." });
    profilePatch.plateColor = c ?? null;
  }
  if ("profileVisibility" in req.body) {
    const v = req.body.profileVisibility;
    if (v != null && v !== "public" && v !== "private") return res.status(400).json({ error: "Choose public or private for the racer profile." });
    profilePatch.profileVisibility = v ?? null;
  }
  Object.assign(patch, profilePatch);

  // raceTypes: array of discipline strings
  if ("raceTypes" in req.body) {
    const val = req.body.raceTypes;
    if (Array.isArray(val)) {
      patch.raceTypes = val.filter((v: unknown) => typeof v === "string") as string[];
    } else {
      patch.raceTypes = null;
    }
  }

  if (("firstName" in patch && !patch.firstName) || ("lastName" in patch && !patch.lastName)) {
    return res.status(400).json({ error: "Enter the rider's first and last name." });
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: "Nothing was changed. Edit a field, then save." });
  }

  const [updated] = await db
    .update(ridersTable)
    .set(patch as any)
    .where(eq(ridersTable.id, riderId))
    .returning();

  return res.json({
    ...updated,
    myLapsTransponderNumber: updated.mylapsTransponderId ?? null,
    raceTypes: (updated.raceTypes as string[] | null) ?? [],
    effectiveVisibility: effectiveVisibility(updated, new Date().toISOString().slice(0, 10)),
    // Same as GET: the app replaces its copy of the profile with this reply.
    isMinor: (() => { const a = ageOn(updated.dateOfBirth, new Date().toISOString().slice(0, 10)); return a != null && a < 18; })(),
  });
});

// ── The rider's transponders (several RM TrackRs / stickers, e.g. one per bike) ──
// Riders add numbers nobody owns yet and delete their own; a number already on
// another rider's profile is refused with TRANSPONDER_TAKEN_FOR_RIDER (that user
// deletes it from their account first).
// A number on an event entry still times the rider at that event even after
// it's removed here.
async function riderTransponderAccess(req: any, res: any): Promise<{ account: any; riderId: number } | null> {
  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) { res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." }); return null; }
  const ownership = await verifyRiderOwnership((req.session as any).riderAccountId, riderId);
  if (!ownership) { res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." }); return null; }
  return { account: ownership.account, riderId };
}

router.get("/rider/profiles/:riderId/transponders", requireRiderAuth, async (req, res) => {
  const access = await riderTransponderAccess(req, res);
  if (!access) return;
  return res.json(await listRiderTransponders(access.riderId));
});

router.post("/rider/profiles/:riderId/transponders", requireRiderAuth, async (req, res) => {
  const access = await riderTransponderAccess(req, res);
  if (!access) return;
  const input = parseTransponderInput(req.body ?? {});
  if (!input.ok) return res.status(400).json({ error: input.error });
  if (input.kind === "trackr") { const registryProblem = await trackrFieldProblem(input.number); if (registryProblem) return res.status(422).json({ error: registryProblem }); }
  const result = await addRiderTransponder(access.riderId, input, "rider");
  if (!result.ok) return res.status(409).json({ error: result.error });
  return res.status(result.created ? 201 : 200).json(result.transponders);
});

router.delete("/rider/profiles/:riderId/transponders/:transponderId", requireRiderAuth, async (req, res) => {
  const access = await riderTransponderAccess(req, res);
  if (!access) return;
  const remaining = await removeRiderTransponder(access.riderId, Number(req.params.transponderId));
  if (!remaining) return res.status(404).json({ error: "That transponder isn't on this profile any more. Pull down to refresh." });
  return res.json(remaining);
});

// ── Bike garage CRUD ───────────────────────────────────────────────────────

async function verifyRiderOwnership(riderAccountId: number, riderId: number): Promise<{ account: any; rider: any } | null> {
  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return null;
  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider) return null;
  if (!(await canManageRider(account, rider))) return null;
  return { account, rider };
}

// GET /rider/profiles/:riderId/bikes
router.get("/rider/profiles/:riderId/bikes", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  const ownership = await verifyRiderOwnership(riderAccountId, riderId);
  if (!ownership) return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  const bikes = await db.select().from(riderBikesTable)
    .where(eq(riderBikesTable.riderId, riderId))
    .orderBy(asc(riderBikesTable.createdAt));
  return res.json(bikes);
});

// POST /rider/profiles/:riderId/bikes
router.post("/rider/profiles/:riderId/bikes", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  const ownership = await verifyRiderOwnership(riderAccountId, riderId);
  if (!ownership) return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  const { bikeManufacturer, bikeModel, bikeYear } = req.body;
  const existing = await db.select({ id: riderBikesTable.id }).from(riderBikesTable).where(eq(riderBikesTable.riderId, riderId));
  const isFirst = existing.length === 0;
  const [newBike] = await db.insert(riderBikesTable).values({
    riderId,
    bikeManufacturer: typeof bikeManufacturer === "string" ? bikeManufacturer.trim() || null : null,
    bikeModel: typeof bikeModel === "string" ? bikeModel.trim() || null : null,
    bikeYear: typeof bikeYear === "string" ? bikeYear.trim() || null : null,
    isDefault: isFirst,
  }).returning();
  return res.status(201).json(newBike);
});

// PATCH /rider/profiles/:riderId/bikes/:bikeId
router.patch("/rider/profiles/:riderId/bikes/:bikeId", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  const bikeId = parseInt(req.params.bikeId, 10);
  if (isNaN(riderId) || isNaN(bikeId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  const ownership = await verifyRiderOwnership(riderAccountId, riderId);
  if (!ownership) return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  const patch: Record<string, string | null> = {};
  if ("bikeManufacturer" in req.body) patch.bikeManufacturer = typeof req.body.bikeManufacturer === "string" ? req.body.bikeManufacturer.trim() || null : null;
  if ("bikeModel" in req.body) patch.bikeModel = typeof req.body.bikeModel === "string" ? req.body.bikeModel.trim() || null : null;
  if ("bikeYear" in req.body) patch.bikeYear = typeof req.body.bikeYear === "string" ? req.body.bikeYear.trim() || null : null;
  if (Object.keys(patch).length === 0) return res.status(400).json({ error: "Nothing was changed. Edit a field, then save." });
  const [updated] = await db.update(riderBikesTable).set(patch)
    .where(and(eq(riderBikesTable.id, bikeId), eq(riderBikesTable.riderId, riderId)))
    .returning();
  if (!updated) return res.status(404).json({ error: "This bike couldn't be found. It may have been deleted. Refresh the page and try again." });
  return res.json(updated);
});

// DELETE /rider/profiles/:riderId/bikes/:bikeId
router.delete("/rider/profiles/:riderId/bikes/:bikeId", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  const bikeId = parseInt(req.params.bikeId, 10);
  if (isNaN(riderId) || isNaN(bikeId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  const ownership = await verifyRiderOwnership(riderAccountId, riderId);
  if (!ownership) return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  const [deleted] = await db.delete(riderBikesTable)
    .where(and(eq(riderBikesTable.id, bikeId), eq(riderBikesTable.riderId, riderId)))
    .returning();
  if (!deleted) return res.status(404).json({ error: "This bike couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (deleted.isDefault) {
    const [next] = await db.select().from(riderBikesTable)
      .where(eq(riderBikesTable.riderId, riderId))
      .orderBy(desc(riderBikesTable.createdAt))
      .limit(1);
    if (next) await db.update(riderBikesTable).set({ isDefault: true }).where(eq(riderBikesTable.id, next.id));
  }
  return res.json({ ok: true });
});

// DELETE /rider/profiles/:riderId — remove a rider profile from this account.
// If the profile has race history (registrations, results, crossings, check-ins),
// we DETACH it instead of deleting: the club keeps its records and series points
// intact, but the profile disappears from this account. A clean profile with no
// history is deleted outright (bikes cascade).
router.delete("/rider/profiles/:riderId", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  const ownership = await verifyRiderOwnership(riderAccountId, riderId);
  if (!ownership) return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });

  // Only the owner may detach or delete the profile. A manager (second parent, coach)
  // removing it just stops managing it: drop their own manager row and nothing else.
  if (!ownsRider(ownership.account, ownership.rider)) {
    const accountEmail = String(ownership.account.email).trim().toLowerCase();
    await db.delete(riderProfileManagersTable).where(and(
      eq(riderProfileManagersTable.riderId, riderId),
      or(
        eq(riderProfileManagersTable.riderAccountId, ownership.account.id),
        eq(riderProfileManagersTable.invitedEmail, accountEmail),
      ),
    ));
    return res.json({ ok: true, mode: "unlinked" });
  }

  // Block removal while registered for an upcoming event (today counts as upcoming).
  // "Today" in the westernmost US zone, so a race still running anywhere counts.
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Pacific/Honolulu" });
  const [upcomingReg] = await db
    .select({ id: registrationsTable.id })
    .from(registrationsTable)
    .innerJoin(eventsTable, eq(registrationsTable.eventId, eventsTable.id))
    .where(and(
      eq(registrationsTable.riderId, riderId),
      ne(registrationsTable.status, "void"),
      sql`SUBSTRING(COALESCE(${eventsTable.endDate}, ${eventsTable.date}), 1, 10) >= ${today}`,
    ))
    .limit(1);
  if (upcomingReg) {
    return res.status(409).json({
      error: "This rider is registered for an upcoming event. Cancel the registration first, then remove the profile.",
    });
  }

  const [[reg], [result], [checkin], [lap], [practice], [rfidAssign], [enduroArrival], [seriesPoint]] = await Promise.all([
    db.select({ id: registrationsTable.id }).from(registrationsTable).where(eq(registrationsTable.riderId, riderId)).limit(1),
    db.select({ id: raceResultsTable.id }).from(raceResultsTable).where(eq(raceResultsTable.riderId, riderId)).limit(1),
    db.select({ id: checkinsTable.id }).from(checkinsTable).where(eq(checkinsTable.riderId, riderId)).limit(1),
    db.select({ id: lapCrossingsTable.id }).from(lapCrossingsTable).where(eq(lapCrossingsTable.riderId, riderId)).limit(1),
    db.select({ id: practiceCrossingsTable.id }).from(practiceCrossingsTable).where(eq(practiceCrossingsTable.riderId, riderId)).limit(1),
    db.select({ id: rfidAssignmentsTable.id }).from(rfidAssignmentsTable).where(eq(rfidAssignmentsTable.riderId, riderId)).limit(1),
    db.select({ id: enduroCheckpointArrivalsTable.id }).from(enduroCheckpointArrivalsTable).where(eq(enduroCheckpointArrivalsTable.riderId, riderId)).limit(1),
    db.select({ id: seriesPointsTable.id }).from(seriesPointsTable).where(eq(seriesPointsTable.riderId, riderId)).limit(1),
  ]);
  const hasHistory = !!(reg || result || checkin || lap || practice || rfidAssign || enduroArrival || seriesPoint);

  if (hasHistory) {
    // Detach: clear the email link so it no longer appears under this account.
    // Club-side records (results, registrations, series points) stay intact.
    await db.update(ridersTable).set({ email: null }).where(eq(ridersTable.id, riderId));
    return res.json({ ok: true, mode: "detached" });
  }

  // No history — safe to hard delete. Clean up rider-owned rows first
  // (bikes cascade via FK; maintenance tables have no cascade).
  await db.delete(riderMaintenanceHistoryTable).where(eq(riderMaintenanceHistoryTable.riderId, riderId));
  await db.delete(riderMaintenanceTable).where(eq(riderMaintenanceTable.riderId, riderId));
  // A rider-locked comp code would become usable by anyone once unlinked, so deactivate it too.
  await db.update(compCodesTable).set({ riderId: null, isActive: false }).where(eq(compCodesTable.riderId, riderId));
  await db.delete(ridersTable).where(eq(ridersTable.id, riderId));
  return res.json({ ok: true, mode: "deleted" });
});

// PATCH /rider/profiles/:riderId/maintenance-suggestions — toggle Rocky AI suggestions on/off
router.patch("/rider/profiles/:riderId/maintenance-suggestions", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = Number(req.params.riderId);
  const { enabled } = req.body as { enabled?: boolean };
  if (typeof enabled !== "boolean") return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db
    .select({ id: ridersTable.id, email: ridersTable.email })
    .from(ridersTable)
    .where(eq(ridersTable.id, riderId));

  if (!rider || !(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  await db.update(ridersTable).set({ aiMaintenanceSuggestions: enabled }).where(eq(ridersTable.id, riderId));
  return res.json({ ok: true });
});

// POST /rider/profiles/:riderId/bikes/:bikeId/set-default
router.post("/rider/profiles/:riderId/bikes/:bikeId/set-default", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  const bikeId = parseInt(req.params.bikeId, 10);
  if (isNaN(riderId) || isNaN(bikeId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  const ownership = await verifyRiderOwnership(riderAccountId, riderId);
  if (!ownership) return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  await db.update(riderBikesTable).set({ isDefault: false }).where(eq(riderBikesTable.riderId, riderId));
  const [updated] = await db.update(riderBikesTable).set({ isDefault: true })
    .where(and(eq(riderBikesTable.id, bikeId), eq(riderBikesTable.riderId, riderId)))
    .returning();
  if (!updated) return res.status(404).json({ error: "This bike couldn't be found. It may have been deleted. Refresh the page and try again." });
  return res.json(updated);
});

// POST /rider/profiles — create a new rider profile linked to this account's email
router.post("/rider/profiles", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  { const registryProblem = await trackrFieldProblem(req.body?.myLapsTransponderNumber); if (registryProblem) return res.status(422).json({ error: registryProblem }); }
  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  // A new profile takes the account's email, which makes the account its owner:
  // only once that email is proven (otherwise a stranger could add riders to
  // someone else's family).
  if (!account.emailVerifiedAt) {
    return res.status(403).json({ error: "Confirm your email first: enter the 6-digit code we emailed you, then add riders.", reason: "email_unverified" });
  }

  const { firstName, lastName, phone, dateOfBirth, bibNumber, amaNumber,
    bikeManufacturer, bikeModel, bikeYear, sponsors, streetAddress, city, homeState, zip, myLapsTransponderNumber } = req.body;
  const text = (v: unknown) => (typeof v === "string" ? v.trim() || null : null);
  const invalidNewDob = checkBirthDate(dateOfBirth);
  if (invalidNewDob) return res.status(400).json({ error: invalidNewDob });

  if (!firstName?.trim() || !lastName?.trim()) {
    return res.status(400).json({ error: "Enter the rider's first and last name." });
  }

  const [rider] = await db.insert(ridersTable).values({
    firstName: firstName.trim(),
    lastName: lastName.trim(),
    email: account.email,
    phone: phone?.trim() || null,
    dateOfBirth: dateOfBirth?.trim() || null,
    bibNumber: bibNumber?.trim() || null,
    amaNumber: amaNumber?.trim() || null,
    bikeManufacturer: bikeManufacturer?.trim() || null,
    // The app's "Add rider" form sends these too; they used to be dropped.
    bikeModel: text(bikeModel),
    bikeYear: text(bikeYear),
    sponsors: sponsors?.trim() || null,
    streetAddress: streetAddress?.trim() || null,
    city: city?.trim() || null,
    homeState: homeState?.trim() || null,
    zip: zip?.trim() || null,
    mylapsTransponderId: myLapsTransponderNumber?.trim() || null,
  }).returning();

  return res.status(201).json({ id: rider.id });
});

// GET /rider/profiles/:riderId/practice — practice session history for a rider
router.get("/rider/profiles/:riderId/practice", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider) return res.status(404).json({ error: "This rider couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (!(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  const [registrationAssignments, rfidAssignments] = await Promise.all([
    db
      .select({
        clubId: eventsTable.clubId,
        timingIdentifier: registrationsTable.myLapsTransponderNumber,
      })
      .from(registrationsTable)
      .innerJoin(eventsTable, eq(registrationsTable.eventId, eventsTable.id))
      // Rental units aren't the rider's: they go to other riders at later events.
      .where(and(eq(registrationsTable.riderId, riderId), eq(registrationsTable.transponderRental, false))),
    db
      .select({
        clubId: eventsTable.clubId,
        timingIdentifier: rfidAssignmentsTable.rfidNumber,
      })
      .from(rfidAssignmentsTable)
      .innerJoin(eventsTable, eq(rfidAssignmentsTable.eventId, eventsTable.id))
      .where(and(eq(rfidAssignmentsTable.riderId, riderId), isNull(rfidAssignmentsTable.expiresAt))),
  ]);

  // Fetch only exact candidate identifiers. The resolver below applies club
  // registration precedence before deciding whether an unlinked crossing is
  // actually this rider's; LIKE wildcards must never broaden this query.
  const candidateIdentifiers = [...new Set(
    [
      rider.rfidNumber,
      rider.mylapsTransponderId,
      ...rfidAssignments.map(assignment => assignment.timingIdentifier),
      ...registrationAssignments.map(assignment => assignment.timingIdentifier),
    ]
      .map(normalizeTimingIdentifier)
      .filter((value): value is string => value !== null),
  )];
  const conditions = [eq(practiceCrossingsTable.riderId, riderId)];
  if (candidateIdentifiers.length > 0) {
    conditions.push(and(
      isNull(practiceCrossingsTable.riderId),
      inArray(
        sql<string>`LOWER(TRIM(${practiceCrossingsTable.rfidNumber}))`,
        candidateIdentifiers,
      ),
    )!);
  }

  const crossings = await db.select({
    id: practiceCrossingsTable.id,
    sessionId: practiceCrossingsTable.sessionId,
    riderId: practiceCrossingsTable.riderId,
    rfidNumber: practiceCrossingsTable.rfidNumber,
    lapNumber: practiceCrossingsTable.lapNumber,
    lapTimeMs: practiceCrossingsTable.lapTimeMs,
    crossingTime: practiceCrossingsTable.crossingTime,
    sessionName: practiceSessionsTable.name,
    sessionStatus: practiceSessionsTable.status,
    sessionStartedAt: practiceSessionsTable.startedAt,
    sessionEndedAt: practiceSessionsTable.endedAt,
    sessionVenueName: practiceSessionsTable.venueName,
    sessionClubId: practiceSessionsTable.clubId,
  })
    .from(practiceCrossingsTable)
    .leftJoin(practiceSessionsTable, eq(practiceCrossingsTable.sessionId, practiceSessionsTable.id))
    .where(or(...conditions))
    .orderBy(asc(practiceCrossingsTable.sessionId), asc(practiceCrossingsTable.crossingTime));
  const resolveTimingIdentity = await loadClubTimingIdentityResolver(
    [...new Set(
      crossings
        .map(crossing => crossing.sessionClubId)
        .filter((clubId): clubId is number => clubId !== null),
    )],
    crossings.map(crossing => crossing.rfidNumber),
  );
  const ownedCrossings = crossings.filter(crossing => crossingBelongsToRider(
    crossing.riderId,
    crossing.sessionClubId ?? 0,
    crossing.rfidNumber,
    riderId,
    resolveTimingIdentity,
  ));

  // Group by session
  const sessionMap = new Map<number, {
    sessionId: number;
    sessionName: string;
    venueName: string | null;
    status: string;
    startedAt: string | null;
    endedAt: string | null;
    laps: { lapNumber: number; lapTimeMs: number | null; crossingTime: string }[];
  }>();

  for (const c of ownedCrossings) {
    if (!sessionMap.has(c.sessionId)) {
      sessionMap.set(c.sessionId, {
        sessionId: c.sessionId,
        sessionName: c.sessionName ?? `Session ${c.sessionId}`,
        venueName: c.sessionVenueName ?? null,
        status: c.sessionStatus ?? "ended",
        startedAt: c.sessionStartedAt?.toISOString() ?? null,
        endedAt: c.sessionEndedAt?.toISOString() ?? null,
        laps: [],
      });
    }
    sessionMap.get(c.sessionId)!.laps.push({
      lapNumber: c.lapNumber,
      lapTimeMs: c.lapTimeMs,
      crossingTime: c.crossingTime.toISOString(),
    });
  }

  const sessions = Array.from(sessionMap.values())
    .sort((a, b) => {
      // Most recent session first
      const aTime = a.startedAt ?? "";
      const bTime = b.startedAt ?? "";
      return bTime.localeCompare(aTime);
    })
    .map(s => {
      const lapTimes = s.laps.filter(
        l => l.lapNumber >= 1 && l.lapTimeMs !== null && l.lapTimeMs > 0,
      );
      const bestLapMs = lapTimes.length > 0 ? Math.min(...lapTimes.map(l => l.lapTimeMs!)) : null;
      return {
        ...s,
        lapCount: lapTimes.length,
        bestLapMs,
      };
    });

  // Sector times for sessions at a track with split readers.
  const sessionIds = sessions.map(s => s.sessionId);
  const courses = sessionIds.length === 0 ? [] : await db.select({ id: practiceSessionsTable.id, course: practiceSessionsTable.course })
    .from(practiceSessionsTable).where(inArray(practiceSessionsTable.id, sessionIds));
  const withSplits = courses.filter(c => c.course?.splits.length);
  const splitRows = withSplits.length === 0 ? [] : await db.select().from(practiceSplitCrossingsTable)
    .where(inArray(practiceSplitCrossingsTable.sessionId, withSplits.map(c => c.id)));
  const withSectors = sessions.map(s => {
    const course = withSplits.find(c => c.id === s.sessionId)?.course;
    if (!course) return s;
    const mine = ownedCrossings.filter(c => c.sessionId === s.sessionId);
    const tags = new Set(mine.map(c => c.rfidNumber.toLowerCase()));
    const sectors = practiceSectors(
      course,
      mine.map(c => ({ rfidNumber: c.rfidNumber, crossingTime: c.crossingTime })),
      splitRows.filter(r => r.sessionId === s.sessionId && tags.has(r.rfidNumber.toLowerCase())),
    );
    // One tag per rider per session in practice; take the first that has sectors.
    const rider = sectors ? [...sectors.byTag.values()][0] : undefined;
    return sectors && rider
      ? { ...s, sectorNames: sectors.names, sectorLaps: rider.laps, bestSectors: rider.best }
      : s;
  });

  return res.json({ rider: { id: rider.id, firstName: rider.firstName, lastName: rider.lastName }, sessions: withSectors });
});

// GET /rider/profiles/:riderId/event-practice — class gate-pick leaderboard from event practice motos
router.get("/rider/profiles/:riderId/event-practice", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider) return res.status(404).json({ error: "This rider couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (!(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  const registrations = await db
    .select({ eventId: registrationsTable.eventId, raceClass: registrationsTable.raceClass })
    .from(registrationsTable)
    .where(and(eq(registrationsTable.riderId, riderId), eq(registrationsTable.status, "confirmed")));

  if (registrations.length === 0) return res.json({ events: [] });

  const eventIds = [...new Set(registrations.map(r => r.eventId))];
  const events = await db.select().from(eventsTable).where(inArray(eventsTable.id, eventIds));

  const practiceMotos = await db.select().from(motosTable)
    .where(and(inArray(motosTable.eventId, eventIds), eq(motosTable.type, "practice")))
    .orderBy(asc(motosTable.id));

  if (practiceMotos.length === 0) return res.json({ events: [] });

  const motoIds = practiceMotos.map(m => m.id);

  const crossings = await db.select({
    motoId: lapCrossingsTable.motoId,
    riderId: lapCrossingsTable.riderId,
    rfidNumber: lapCrossingsTable.rfidNumber,
    lapNumber: lapCrossingsTable.lapNumber,
    lapTimeMs: lapCrossingsTable.lapTimeMs,
    crossingTime: lapCrossingsTable.crossingTime,
    firstName: ridersTable.firstName,
    lastName: ridersTable.lastName,
    bibNumber: ridersTable.bibNumber,
  })
    .from(lapCrossingsTable)
    .leftJoin(ridersTable, eq(lapCrossingsTable.riderId, ridersTable.id))
    .where(inArray(lapCrossingsTable.motoId, motoIds))
    .orderBy(asc(lapCrossingsTable.motoId), asc(lapCrossingsTable.crossingTime));

  const crossingsByMoto = new Map<number, typeof crossings>();
  for (const c of crossings) {
    if (!crossingsByMoto.has(c.motoId)) crossingsByMoto.set(c.motoId, []);
    crossingsByMoto.get(c.motoId)!.push(c);
  }

  const resolveTimingIdentity = await loadTimingIdentityResolver(
    eventIds,
    crossings.map(c => c.rfidNumber),
  );
  const eventIdByMoto = new Map(practiceMotos.map(moto => [moto.id, moto.eventId]));

  // Track which practice motos this specific rider has crossings in. Stored
  // rider links win; only unlinked crossings use timing-identifier fallback.
  const riderCrossingMotoIds = new Set<number>(
    crossings
      .filter(c => crossingBelongsToRider(
        c.riderId,
        eventIdByMoto.get(c.motoId) ?? 0,
        c.rfidNumber,
        riderId,
        resolveTimingIdentity,
      ))
      .map(c => c.motoId)
  );

  const result = [];

  for (const event of events) {
    const reg = registrations.find(r => r.eventId === event.id);
    const riderClass = reg?.raceClass ?? null;

    const eventMotos = practiceMotos.filter(m => {
      if (m.eventId !== event.id) return false;
      // Always include motos where this rider has crossings, regardless of class tag
      if (riderCrossingMotoIds.has(m.id)) return true;
      // For motos without rider crossings (e.g. live sessions not yet started), apply class filter
      if (!riderClass) return true;
      const mc = (m.raceClass as string | null) ?? "";
      return mc === riderClass || mc === "" || mc === "All Classes";
    });

    if (eventMotos.length === 0) continue;

    const sessions = [];

    for (const moto of eventMotos) {
      const motoCrossings = crossingsByMoto.get(moto.id) ?? [];
      if (motoCrossings.length === 0 && moto.status !== "in_progress") continue;

      const riderMap = new Map<string, {
        riderId: number | null;
        riderName: string;
        bibNumber: string | null;
        laps: { lapNumber: number; lapTimeMs: number | null; crossingTime: string }[];
        bestLapMs: number | null;
      }>();

      for (const c of motoCrossings) {
        const resolvedIdentity = c.riderId === null
          ? resolveTimingIdentity(event.id, c.rfidNumber)
          : null;
        const effectiveRiderId = c.riderId ?? resolvedIdentity?.riderId ?? null;
        const normalizedIdentifier = normalizeTimingIdentifier(c.rfidNumber) ?? c.rfidNumber;
        const key = effectiveRiderId !== null
          ? `rider:${effectiveRiderId}`
          : `rfid:${normalizedIdentifier}`;
        if (!riderMap.has(key)) {
          riderMap.set(key, {
            riderId: effectiveRiderId,
            riderName: c.firstName
              ? `${c.firstName} ${c.lastName ?? ""}`.trim()
              : resolvedIdentity?.riderName ?? c.rfidNumber,
            bibNumber: c.bibNumber ?? resolvedIdentity?.bibNumber ?? null,
            laps: [],
            bestLapMs: null,
          });
        }
        const entry = riderMap.get(key)!;
        if (effectiveRiderId !== null && entry.riderId === null) entry.riderId = effectiveRiderId;
        if (c.firstName) {
          entry.riderName = `${c.firstName} ${c.lastName ?? ""}`.trim();
          entry.bibNumber = c.bibNumber ?? entry.bibNumber;
        } else if (resolvedIdentity) {
          entry.riderName = resolvedIdentity.riderName;
          entry.bibNumber = resolvedIdentity.bibNumber ?? entry.bibNumber;
        }
        entry.laps.push({
          lapNumber: c.lapNumber ?? 0,
          lapTimeMs: c.lapTimeMs,
          crossingTime: c.crossingTime.toISOString(),
        });
        if (
          (event.raceStyle !== "motocross" || (c.lapNumber ?? 0) >= 2)
          && c.lapTimeMs !== null
          && c.lapTimeMs > 0
        ) {
          entry.bestLapMs = entry.bestLapMs === null ? c.lapTimeMs : Math.min(entry.bestLapMs, c.lapTimeMs);
        }
      }

      // Rank by fastest single lap ascending — this is the gate pick order
      const sorted = [...riderMap.values()].sort((a, b) => {
        if (a.bestLapMs === null && b.bestLapMs === null) return 0;
        if (a.bestLapMs === null) return 1;
        if (b.bestLapMs === null) return -1;
        return a.bestLapMs - b.bestLapMs;
      });

      const leaderboard = sorted.map((r, i) => ({
        rank: i + 1,
        riderId: r.riderId,
        riderName: r.riderName,
        bibNumber: r.bibNumber,
        bestLapMs: r.bestLapMs,
        lapCount: r.laps.length,
        isMe: r.riderId === riderId,
      }));

      const myEntry = [...riderMap.values()].find(r => r.riderId === riderId);
      const riderLaps = (myEntry?.laps ?? []).sort((a, b) => a.lapNumber - b.lapNumber);

      sessions.push({
        motoId: moto.id,
        sessionName: moto.name as string,
        status: moto.status as string,
        leaderboard,
        myLaps: riderLaps,
      });
    }

    if (sessions.length === 0) continue;

    result.push({
      eventId: event.id,
      eventName: event.name,
      eventDate: (event.date as string | null) ?? null,
      eventState: (event.state as string | null) ?? null,
      raceStyle: event.raceStyle ?? null,
      raceClass: riderClass,
      sessions,
    });
  }

  return res.json({ events: result });
});

// GET /rider/profiles/:riderId/schedule — events for all riders sharing this account's email
router.get("/rider/profiles/:riderId/schedule", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider) return res.status(404).json({ error: "This rider couldn't be found. It may have been deleted. Refresh the page and try again." });
  if (!(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  // Find ALL riders whose email matches this account (family members included)
  const familyRiders = await db
    .select({ id: ridersTable.id, firstName: ridersTable.firstName, lastName: ridersTable.lastName })
    .from(ridersTable)
    .where(await managedRiderWhere(account));

  const familyRiderIds = familyRiders.map(r => r.id);
  const familyRiderMap = new Map(familyRiders.map(r => [r.id, `${r.firstName} ${r.lastName}`]));
  if (!familyRiderMap.has(riderId)) familyRiderMap.set(riderId, `${rider.firstName} ${rider.lastName}`);
  // Every rider on the account: the app asks with its first selected profile and shows
  // the whole family's races (each registration carries the rider's name).
  const scheduleRiderIds = [...new Set([riderId, ...familyRiderIds])];
  // Group races the account's riders ride on as team members: the team's entry
  // (under its captain) is theirs too, and its motos are theirs.
  const scheduleTeams = await teamsForRiders(scheduleRiderIds);
  const teamCaptainByEvent = new Map<number, Set<number>>();
  for (const t of scheduleTeams) {
    if (!teamCaptainByEvent.has(t.eventId)) teamCaptainByEvent.set(t.eventId, new Set());
    teamCaptainByEvent.get(t.eventId)!.add(t.captainRiderId);
    if (!familyRiderMap.has(t.captainRiderId)) familyRiderMap.set(t.captainRiderId, `Team ${t.teamName ?? ""}`.trim());
  }
  const isMine = (eventId: number, id: number) => id === riderId || !!teamCaptainByEvent.get(eventId)?.has(id);

  // Confirmed registrations of the account's riders
  const regs = await db
    .select({
      id: registrationsTable.id,
      riderId: registrationsTable.riderId,
      eventId: registrationsTable.eventId,
      raceClass: registrationsTable.raceClass,
      status: registrationsTable.status,
    })
    .from(registrationsTable)
    .where(and(
      or(
        inArray(registrationsTable.riderId, scheduleRiderIds),
        ...scheduleTeams.map(t => and(eq(registrationsTable.riderId, t.captainRiderId), eq(registrationsTable.eventId, t.eventId))),
      ),
      eq(registrationsTable.status, "confirmed"),
    ));

  if (regs.length === 0) return res.json({ familyRiderIds, events: [] });

  const eventIds = [...new Set(regs.map(r => r.eventId))];

  // Fetch events — exclude drafts and events whose race day has fully passed
  // (completed events are kept so registeredEventIds stays correct for history display)
  const events = (await db
    .select()
    .from(eventsTable)
    .where(and(
      inArray(eventsTable.id, eventIds),
      ne(eventsTable.status, "draft"),
      // A day of slack for the database's own clock (UTC); each event's local date decides below.
      sql`(
        ${eventsTable.status} = 'completed'
        OR SUBSTRING(COALESCE(${eventsTable.endDate}, ${eventsTable.date}), 1, 10) >= to_char(CURRENT_DATE - 1, 'YYYY-MM-DD')
      )`,
    ))
    .orderBy(asc(eventsTable.date)))
    // Still racing or ahead by the track's own date. The database runs in UTC, so
    // without this an evening race day (after 5 or 6 pm Mountain) dropped off My Races.
    .filter(e => scheduleShowsEvent(e, eventToday(e)));

  if (events.length === 0) return res.json({ familyRiderIds, events: [] });

  // For enduro events, fetch per-class start times from time check targets
  const enduroEventIds = events.filter(e => e.raceStyle === "enduro").map(e => e.id);
  const enduroTimeChecks = enduroEventIds.length > 0
    ? await db
      .select({ eventId: enduroTimeChecksTable.eventId, targets: enduroTimeChecksTable.targets })
      .from(enduroTimeChecksTable)
      .where(inArray(enduroTimeChecksTable.eventId, enduroEventIds))
    : [];
  const classStartTimesByEvent = new Map<number, Record<string, string | null>>();
  for (const tc of enduroTimeChecks) {
    if (!classStartTimesByEvent.has(tc.eventId)) classStartTimesByEvent.set(tc.eventId, {});
    const map = classStartTimesByEvent.get(tc.eventId)!;
    for (const target of (tc.targets ?? [])) {
      if (target.startTimeOfDay != null) map[target.raceClass] = target.startTimeOfDay;
    }
  }

  // Fetch all race motos (non-practice) for these events
  const motos = await db
    .select()
    .from(motosTable)
    .where(and(
      inArray(motosTable.eventId, eventIds),
      ne(motosTable.type, "practice"),
    ))
    .orderBy(asc(motosTable.motoNumber));

  // Fetch practice motos for these events (shown for checked-in riders)
  const practiceMotos = await db
    .select()
    .from(motosTable)
    .where(and(
      inArray(motosTable.eventId, eventIds),
      eq(motosTable.type, "practice"),
    ))
    .orderBy(asc(motosTable.motoNumber));

  // Fetch checkins to know if one of these riders is checked into each event
  const familyCheckins = await db
    .select({ riderId: checkinsTable.riderId, eventId: checkinsTable.eventId })
    .from(checkinsTable)
    .where(and(
      inArray(checkinsTable.riderId, [...new Set(regs.map(r => r.riderId))]),
      inArray(checkinsTable.eventId, eventIds),
      eq(checkinsTable.checkedIn, true),
    ));

  const checkedInEventIds = new Set(familyCheckins.map(c => c.eventId));

  // Fetch lap crossings for practice motos (for lap time / rank display in schedule)
  const practiceMotoIds = practiceMotos.map(m => m.id);
  type PracticeCrossing = { motoId: number; riderId: number | null; rfidNumber: string; lapNumber: number | null; lapTimeMs: number | null };
  const practiceAllCrossings: PracticeCrossing[] = practiceMotoIds.length > 0
    ? await db
      .select({
        motoId: lapCrossingsTable.motoId,
        riderId: lapCrossingsTable.riderId,
        rfidNumber: lapCrossingsTable.rfidNumber,
        lapNumber: lapCrossingsTable.lapNumber,
        lapTimeMs: lapCrossingsTable.lapTimeMs,
      })
      .from(lapCrossingsTable)
      .where(inArray(lapCrossingsTable.motoId, practiceMotoIds))
      .orderBy(asc(lapCrossingsTable.motoId), asc(lapCrossingsTable.crossingTime))
    : [];

  const crossingsByMoto = new Map<number, PracticeCrossing[]>();
  for (const c of practiceAllCrossings) {
    if (!crossingsByMoto.has(c.motoId)) crossingsByMoto.set(c.motoId, []);
    crossingsByMoto.get(c.motoId)!.push(c);
  }
  const resolveTimingIdentity = await loadTimingIdentityResolver(
    eventIds,
    practiceAllCrossings.map(c => c.rfidNumber),
  );

  // Build response grouped by event (one section per event regardless of how many family members)
  const results = events.map(event => {
    const eventRegs = regs.filter(r => r.eventId === event.id);
    const registrations = eventRegs.map(r => ({
      id: r.id,
      riderId: r.riderId,
      riderName: familyRiderMap.get(r.riderId) ?? "Unknown",
      raceClass: r.raceClass ?? null,
    }));

    const eventMotos = motos.filter(m => m.eventId === event.id);
    const isCheckedIn = checkedInEventIds.has(event.id);

    // Practice motos — shown to any family member checked into this event
    const eventPracticeMotos = practiceMotos
      .filter(m => m.eventId === event.id)
      .map(moto => {
        const motoLineup = (Array.isArray(moto.lineup) ? moto.lineup : []) as Array<{
          position: number; riderId: number; riderName: string; bibNumber?: string | null;
        }>;
        const familyInLineup = motoLineup.filter(e => scheduleRiderIds.includes(e.riderId));
        // If the moto has an assigned lineup, only this rider IN the lineup sees it as "their" moto
        const hasAssignedLineup = motoLineup.length > 0;
        const isAnyFamilyMemberInMoto = hasAssignedLineup ? familyInLineup.length > 0 : isCheckedIn;

        // Build leaderboard from lap crossings
        const motoCrossings = crossingsByMoto.get(moto.id) ?? [];
        const resolvedCrossings = motoCrossings.map(c => {
          const resolvedIdentity = c.riderId === null
            ? resolveTimingIdentity(event.id, c.rfidNumber)
            : null;
          return {
            ...c,
            effectiveRiderId: resolveCrossingRiderId(
              c.riderId,
              event.id,
              c.rfidNumber,
              resolveTimingIdentity,
            ),
            resolvedIdentity,
          };
        });
        const riderBestMap = new Map<string, { riderId: number | null; riderName: string; bestLapMs: number }>();
        for (const c of resolvedCrossings) {
          if (
            (event.raceStyle === "motocross" && (c.lapNumber ?? 0) < 2)
            || (c.lapTimeMs ?? 0) <= 0
          ) continue;
          const key = c.effectiveRiderId !== null
            ? `rider:${c.effectiveRiderId}`
            : `rfid:${normalizeTimingIdentifier(c.rfidNumber) ?? c.rfidNumber}`;
          const lineupEntry = motoLineup.find(e => e.riderId === c.effectiveRiderId);
          const riderName = lineupEntry?.riderName
            ?? c.resolvedIdentity?.riderName
            ?? (c.effectiveRiderId !== null
              ? familyRiderMap.get(c.effectiveRiderId) ?? `Rider #${c.effectiveRiderId}`
              : `Transponder ${c.rfidNumber}`);
          const existing = riderBestMap.get(key);
          if (!existing || c.lapTimeMs! < existing.bestLapMs) {
            riderBestMap.set(key, {
              riderId: c.effectiveRiderId,
              riderName,
              bestLapMs: c.lapTimeMs!,
            });
          }
        }
        const practiceLeaderboard = [...riderBestMap.values()]
          .sort((a, b) => a.bestLapMs - b.bestLapMs)
          .map((e, i) => ({
            rank: i + 1,
            riderId: e.riderId,
            riderName: e.riderName,
            bestLapMs: e.bestLapMs,
            isMe: e.riderId === riderId,
          }));

        // My lap times
        const practiceLaps = resolvedCrossings
          .filter(c => c.effectiveRiderId === riderId)
          .map(c => ({ riderId, lapNumber: c.lapNumber ?? 0, lapTimeMs: c.lapTimeMs }))
          .sort((a, b) => a.lapNumber - b.lapNumber);

        return {
          motoId: moto.id,
          motoNumber: moto.motoNumber,
          name: moto.name,
          type: moto.type,
          raceClass: moto.raceClass,
          status: moto.status,
          lapCount: moto.lapCount,
          timeLimitMs: (moto as any).timeLimitMs ?? null,
          scheduledTime: moto.scheduledTime ?? null,
          startedAt: moto.startedAt?.toISOString() ?? null,
          completedAt: moto.completedAt?.toISOString() ?? null,
          isAnyFamilyMemberInMoto,
          familyGates: familyInLineup
            .sort((a, b) => a.position - b.position)
            .map(e => ({ gate: e.position, riderId: e.riderId, riderName: e.riderName })),
          lineup: motoLineup
            .sort((a, b) => a.position - b.position)
            .map(e => ({
              gate: e.position,
              riderId: e.riderId,
              riderName: e.riderName,
              bibNumber: e.bibNumber ?? null,
              isFamilyMember: scheduleRiderIds.includes(e.riderId),
            })),
          practiceLaps,
          practiceLeaderboard,
        };
      });

    const motosWithFamily = eventMotos.map(moto => {
      const lineup = (Array.isArray(moto.lineup) ? moto.lineup : []) as Array<{
        position: number; riderId: number; riderName: string; bibNumber?: string | null;
      }>;
      const familyInLineup = lineup.filter(e => isMine(event.id, e.riderId));

      return {
        motoId: moto.id,
        motoNumber: moto.motoNumber,
        name: moto.name,
        type: moto.type,
        raceClass: moto.raceClass,
        status: moto.status,
        lapCount: moto.lapCount,
        scheduledTime: moto.scheduledTime ?? null,
        startedAt: moto.startedAt?.toISOString() ?? null,
        completedAt: moto.completedAt?.toISOString() ?? null,
        isAnyFamilyMemberInMoto: familyInLineup.length > 0,
        familyGates: familyInLineup
          .sort((a, b) => a.position - b.position)
          .map(e => ({ gate: e.position, riderId: e.riderId, riderName: e.riderName })),
        lineup: lineup
          .sort((a, b) => a.position - b.position)
          .map(e => ({
            gate: e.position,
            riderId: e.riderId,
            riderName: e.riderName,
            bibNumber: e.bibNumber ?? null,
            isFamilyMember: isMine(event.id, e.riderId),
          })),
      };
    });

    // Combine race motos and practice motos, sorted by motoNumber
    const allMotos = [...motosWithFamily, ...eventPracticeMotos]
      .sort((a, b) => (a.motoNumber ?? 0) - (b.motoNumber ?? 0));

    return {
      eventId: event.id,
      eventName: event.name,
      eventDate: event.date ?? null,
      eventEndDate: event.endDate ?? null,
      eventState: event.state ?? null,
      eventLocation: event.location ?? null,
      /** Organizer's event image ("/api/storage/..." path), for the app's next-race hero. */
      eventImageUrl: event.imageUrl ?? null,
      status: event.status,
      raceStyle: event.raceStyle ?? null,
      classStartTimes: classStartTimesByEvent.get(event.id) ?? {},
      registrations,
      motos: allMotos,
    };
  });

  // Sort: race_day first, then registration_open, then by date desc
  const statusOrder: Record<string, number> = { race_day: 0, registration_open: 1, completed: 2 };
  results.sort((a, b) => {
    const oa = statusOrder[a.status] ?? 3;
    const ob = statusOrder[b.status] ?? 3;
    if (oa !== ob) return oa - ob;
    return (b.eventDate ?? "").localeCompare(a.eventDate ?? "");
  });

  return res.json({ familyRiderIds, events: results });
});

// GET /rider/motos/:motoId/detail — leaderboard (live/completed) or lineup (scheduled)
router.get("/rider/motos/:motoId/detail", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const motoId = parseInt(req.params.motoId, 10);
  if (isNaN(motoId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [moto] = await db.select().from(motosTable).where(eq(motosTable.id, motoId));
  if (!moto) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });

  const familyRiders = await db
    .select({ id: ridersTable.id })
    .from(ridersTable)
    .where(await managedRiderWhere(account));
  const familyRiderIds = familyRiders.map(r => r.id);

  const reg = await db
    .select({ id: registrationsTable.id })
    .from(registrationsTable)
    .where(and(
      inArray(registrationsTable.riderId, familyRiderIds),
      eq(registrationsTable.eventId, moto.eventId),
      eq(registrationsTable.status, "confirmed"),
    ))
    .limit(1);
  if (reg.length === 0) return res.status(403).json({ error: "Live timing for this race is only open to riders entered in it." });

  const snapshot = await buildLeaderboard(motoId);
  if (!snapshot) return res.status(404).json({ error: "This moto couldn't be found. Motos may have been regenerated. Refresh the Motos page." });

  const leaderboard = snapshot.leaderboard.map(e => ({
    ...e,
    isFamilyMember: e.riderId != null && familyRiderIds.includes(e.riderId),
  }));

  const rawLineup = (Array.isArray(moto.lineup) ? moto.lineup : []) as Array<{
    position: number; riderId: number; riderName: string; bibNumber?: string | null;
  }>;
  const lineup = rawLineup
    .sort((a, b) => a.position - b.position)
    .map(e => ({
      gate: e.position,
      riderId: e.riderId,
      riderName: e.riderName,
      bibNumber: e.bibNumber ?? null,
      isFamilyMember: familyRiderIds.includes(e.riderId),
    }));

  return res.json({ ...snapshot, leaderboard, lineup });
});

// GET /rider/memory — return the server-side Rocky memory blob for this account
router.get("/rider/memory", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const [account] = await db
    .select({ rockyMemory: riderAccountsTable.rockyMemory })
    .from(riderAccountsTable)
    .where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  return res.json({ memory: account.rockyMemory ?? "" });
});

// PATCH /rider/memory — overwrite the server-side Rocky memory blob
router.patch("/rider/memory", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const { memory } = req.body;
  if (typeof memory !== "string") {
    return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });
  }
  await db
    .update(riderAccountsTable)
    .set({ rockyMemory: memory || null })
    .where(eq(riderAccountsTable.id, riderAccountId));
  return res.json({ ok: true });
});

// GET /rider/rm-cash-balance — returns the rider's current RM Cash balance
router.get("/rider/rm-cash-balance", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const [account] = await db.select({ rmCashBalance: riderAccountsTable.rmCashBalance }).from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  return res.json({ balance: parseFloat(account.rmCashBalance ?? "0"), currency: "USD" });
});

// POST /rider/training-plan — AI-powered MX/SX workout plan generator
const MX_TRAINING_SYSTEM_PROMPT = `You are an elite Supercross and Motocross physical conditioning coach with 20+ years of experience training professional and amateur racers at all levels from local amateur to AMA Pro.

Your knowledge is deeply specialized in the unique physical demands of SX/MX racing:
- Arm pump (forearm compartment syndrome) — the #1 complaint of MX racers — prevention, treatment, and long-term conditioning
- Explosive power for holeshots, ruts, and whoops sections
- Cardiovascular endurance for 30–35 minute outdoor motos and 20-minute Supercross races
- Core stability and anti-rotation strength for absorbing G-forces through rough terrain
- Grip strength, wrist conditioning, and forearm endurance for technical sections
- Knee and ankle stability for the standing riding position over rough terrain
- Neck and shoulder strength for helmet loads and crash recovery
- Hip flexor and posterior chain power for pumping the bike
- Balance and proprioception for sand, ruts, and off-cambers

Professional MX/SX athletes (Eli Tomac, Cooper Webb, Ken Roczen, Chase Sexton) follow periodized training programs combining:
- HIIT intervals mimicking the variable intensity of a moto (sprint → recovery → sprint)
- Strength training emphasizing push/pull balance, hip hinge, and posterior chain
- Grip-specific forearm work: reverse curls, farmer carries, wrist rollers, dead hangs
- Aerobic base building: cycling, running, swimming at conversational pace
- Plyometric explosive power for starts (box jumps, broad jumps, med ball slams)
- Core anti-rotation: Pallof press, single-arm carries, plank variations

RULES:
1. ONLY use standard commercial gym equipment: treadmills, free weights (barbells, dumbbells, EZ-curl bars), cable machines, pull-up bars, bench, squat rack, battle ropes, plyo boxes, resistance bands, foam rollers, exercise bikes, rowing machines
2. NEVER reference motocross bikes, moto simulators, tracks, or specialized MX equipment
3. EVERY exercise must include a specific, practical mxBenefit explaining exactly why it helps SX/MX performance — MAX 15 words, extremely specific (e.g. "Builds forearm endurance to fight pump in the final moto minutes")
4. formTips must be exactly 2–3 cues, each ≤ 12 words — brief, actionable, no fluff
5. exerciseNote is ONE short sentence (≤ 20 words) combining the key setup detail AND the next-session progression tip
6. Time the workout realistically: warm-up 8–12 min, main work proportional to total duration, cool-down 5–8 min
7. For HIIT/cardio exercises use treadmill or bike with specific speed/resistance settings
8. mxRelevance must be an array of exactly 2–3 short bullet strings, each ≤ 15 words
9. proTip, nutritionTip, recoveryTip must each be ≤ 20 words — one punchy sentence

Respond with ONLY a valid JSON object — no markdown fences, no explanation, no prefix text. Schema:
{"planTitle":"string","totalMinutes":number,"focus":["3-4 specific focuses"],"mxRelevance":["bullet 1 ≤15 words","bullet 2 ≤15 words","optional bullet 3 ≤15 words"],"phases":[{"name":"string","duration":number,"phaseColor":"hex (#22c55e warm-up, #3b82f6 strength, #ef4444 HIIT, #f97316 finisher, #8b5cf6 cool-down)","exercises":[{"name":"string","equipment":"string","duration":"string or null","sets":number_or_null,"reps":"string or null","restSeconds":number,"intensity":"string","muscleGroups":["string"],"mxBenefit":"≤15 word specific MX benefit","formTips":["cue ≤12 words","cue ≤12 words","optional cue ≤12 words"],"exerciseNote":"one sentence setup+progression ≤20 words","equipmentSetup":"string","progressionTip":"string"}]}],"proTip":"≤20 word pro tip","nutritionTip":"≤20 word nutrition tip","recoveryTip":"≤20 word recovery tip"}`;

const BIKE_PRACTICE_SYSTEM_PROMPT = `You are an elite Supercross and Motocross riding coach with 20+ years of professional on-track coaching experience. You design structured track practice sessions for amateur and professional MX/SX racers.

Your practice plans are built around timed drill blocks on the track — not gym exercises. Every drill should be something a rider on their bike can do during a practice session at an MX track.

RULES:
1. ALL drills are performed ON A MOTOCROSS BIKE on a real MX/SX track — no gym equipment
2. Each drill block must specify: name, durationMinutes, reps (number of attempts/runs per set), technique cues (2-3 bullet cues for what to focus on), mxFocus (the specific skill being trained, ≤12 words), and a trackSection (where on the track to do this — e.g. "gate area", "rhythm section", "corner exit", "whoops", "full lap")
3. Structure the plan: warm-up lap(s), technique drill blocks, race-simulation blocks, cool-down
4. Time the session realistically — warm-up 5-10 min, main drills proportional to total time, cool-down 5 min
5. mxRelevance must be an array of exactly 2–3 short bullet strings, each ≤ 15 words
6. phaseColor: use #22c55e for warm-up, #f97316 for technique drills, #ef4444 for race simulation/intensity blocks, #8b5cf6 for cool-down
7. proTip, nutritionTip, recoveryTip must each be ≤ 20 words — one punchy sentence
8. Each phase uses "drillBlocks" (not "exercises")

Respond with ONLY a valid JSON object — no markdown fences, no explanation. Schema:
{"planTitle":"string","totalMinutes":number,"focus":["3-4 specific focuses"],"mxRelevance":["bullet 1","bullet 2","optional bullet 3"],"phases":[{"name":"string","duration":number,"phaseColor":"hex color","drillBlocks":[{"name":"string","durationMinutes":number,"reps":number,"trackSection":"string","mxFocus":"≤12 word skill focus","cues":["cue 1","cue 2","optional cue 3"]}]}],"proTip":"≤20 words","nutritionTip":"≤20 words","recoveryTip":"≤20 words"}`;

const MIX_SYSTEM_PROMPT = `You are an elite Supercross and Motocross coach who designs combined track + gym sessions. You split the rider's available time roughly 50/50: the FIRST half is an on-bike practice block at the track, and the SECOND half is a gym workout targeting the same goal.

RULES:
1. First half of phases are ON-BIKE DRILL BLOCKS (same rules as a pure bike session) — use "drillBlocks" array in those phases
2. Second half of phases are GYM EXERCISES (same rules as a pure gym session) — use "exercises" array in those phases
3. Do NOT mix drillBlocks and exercises within the same phase
4. Mark bike phases with phaseColor: #f97316 (drills) or #22c55e (warm-up ride) or #8b5cf6 (cool-down stretch)
5. Mark gym phases with phaseColor: #3b82f6 (strength), #ef4444 (HIIT/finisher), #8b5cf6 (cool-down)
6. Time the plan so total bike time ≈ total gym time (50/50 split); include a short transition note in the plan title
7. mxRelevance must be an array of exactly 2–3 short bullet strings, each ≤ 15 words
8. proTip, nutritionTip, recoveryTip must each be ≤ 20 words
9. For gym exercises: include name, equipment, duration, sets, reps, restSeconds, intensity, muscleGroups, mxBenefit, formTips, exerciseNote
10. For drill blocks: include name, durationMinutes, reps, trackSection, mxFocus, cues

Respond with ONLY a valid JSON object — no markdown fences, no explanation. Schema:
{"planTitle":"string","totalMinutes":number,"focus":["3-4 specific focuses"],"mxRelevance":["bullet 1","bullet 2","optional bullet 3"],"phases":[{"name":"string","duration":number,"phaseColor":"hex","drillBlocks":[...] or "exercises":[...]}],"proTip":"≤20 words","nutritionTip":"≤20 words","recoveryTip":"≤20 words"}`;

const EXERCISE_IMG_DIR = join(process.cwd(), ".uploads");
mkdir(EXERCISE_IMG_DIR, { recursive: true }).catch(() => {});

async function generateExerciseImageBuffer(exerciseName: string, equipment: string): Promise<Buffer | null> {
  try {
    const { generateImageBuffer } = await import("@workspace/integrations-openai-ai-server/image");
    const prompt = `Flat design illustration of a person performing ${exerciseName} using ${equipment}. Clean minimalist style, simple solid background, bold colors, no text, athletic figure showing correct form, equipment clearly visible. Vector art look.`;
    return await generateImageBuffer(prompt, "1024x1024");
  } catch {
    return null;
  }
}

router.post("/rider/training-plan", requireRiderAuth, riderAiQuota("training_plan"), async (req, res) => {
  const { goal, durationMinutes, workoutType } = req.body as {
    goal?: string;
    durationMinutes?: number;
    workoutType?: string;
  };

  if (!goal?.trim()) return res.status(400).json({ error: "Enter a goal for your training plan." });
  const planAccountId = (req.session as any).riderAccountId as number;
  if (!durationMinutes || durationMinutes < 15 || durationMinutes > 180) {
    return res.status(400).json({ error: "Choose a session length between 15 and 180 minutes." });
  }

  const type = workoutType === "bike" ? "bike" : workoutType === "mix" ? "mix" : "gym";

  const systemPrompt = `${
    type === "bike" ? BIKE_PRACTICE_SYSTEM_PROMPT :
    type === "mix"  ? MIX_SYSTEM_PROMPT :
    MX_TRAINING_SYSTEM_PROMPT}

${APPROVED_LINKS_RULES}`;

  const userPrompt =
    type === "gym"
      ? `Generate a complete ${durationMinutes}-minute gym workout plan for a Supercross/Motocross racer who wants to improve: "${goal.trim()}"

Make this workout extremely targeted to what they asked about. If they mention arm pump, make the grip/forearm work the centerpiece. If they mention starts, make explosive power the focus. If they mention endurance, structure it as interval-based cardio with strength support.

Total workout time: ${durationMinutes} minutes. Distribute phases logically (warm-up ~10 min, main work proportional, finisher and cool-down at end).`

      : type === "bike"
      ? `Generate a complete ${durationMinutes}-minute on-bike practice session plan for a Supercross/Motocross racer who wants to improve: "${goal.trim()}"

Build a structured track session with timed drill blocks. Make it extremely targeted — if they mention gate starts, center the session on start drills. If they mention cornering, focus on corner entry/exit drills.

Total practice time: ${durationMinutes} minutes. Include a warm-up lap block, 3-5 focused drill blocks, and a cool-down.`

      : `Generate a complete ${durationMinutes}-minute combined track + gym session for a Supercross/Motocross racer who wants to improve: "${goal.trim()}"

Split the time roughly 50/50: approximately ${Math.round(durationMinutes / 2)} minutes of on-bike practice at the track first, then approximately ${Math.round(durationMinutes / 2)} minutes of gym work targeting the same goal.

For the bike half: structured drill blocks on the track. For the gym half: targeted exercises using standard gym equipment. Both halves should reinforce each other toward the stated goal.

Total session time: ${durationMinutes} minutes.`;

  try {
    const message = await anthropic.messages.create({
      model: "claude-haiku-5-5",
      // Thinking shares this room with the plan.
      max_tokens: 16000,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    });

    const raw = replyText(message.content);
    const cleaned = raw
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```\s*$/i, "")
      .trim();

    // Only Rocky Mountain ATV/MC links reach the rider (lib/approvedLinks).
    const plan = enforceApprovedLinksDeep(JSON.parse(cleaned));

    // Only generate exercise images for gym phases (phases with "exercises", not "drillBlocks")
    type ExerciseRef = { phaseIdx: number; exIdx: number; name: string; equipment: string };
    const exerciseRefs: ExerciseRef[] = [];
    for (let pi = 0; pi < (plan.phases ?? []).length; pi++) {
      const phase = plan.phases[pi];
      if (!Array.isArray(phase.exercises)) continue;
      for (let ei = 0; ei < phase.exercises.length; ei++) {
        const ex = phase.exercises[ei];
        exerciseRefs.push({ phaseIdx: pi, exIdx: ei, name: ex.name, equipment: ex.equipment });
      }
    }

    // One picture per exercise costs money; the rest keep their text only.
    exerciseRefs.splice(MAX_TRAINING_PLAN_IMAGES);
    if (exerciseRefs.length > 0) {
      const imageBuffers = await Promise.allSettled(
        exerciseRefs.map(ref => generateExerciseImageBuffer(ref.name, ref.equipment))
      );

      const proto = (req.headers["x-forwarded-proto"] as string) || "https";
      const host = req.headers.host as string;
      const baseUrl = `${proto}://${host}`;

      await Promise.allSettled(
        exerciseRefs.map(async (ref, i) => {
          const result = imageBuffers[i];
          if (result.status !== "fulfilled" || !result.value) return;
          const filename = `exercise-${randomUUID()}.png`;
          const filepath = join(EXERCISE_IMG_DIR, filename);
          await writeFile(filepath, result.value);
          plan.phases[ref.phaseIdx].exercises[ref.exIdx].imageUrl =
            `${baseUrl}/api/storage/uploads/${filename}`;
        })
      );
    }

    await recordRockyQuestion(planAccountId, "training_plan").catch(() => {});
    return res.json(plan);
  } catch (err) {
    req.log.error({ err }, "Training plan generation failed");
    return res.status(500).json({ error: "Couldn't create the training plan. Try again in a moment." });
  }
});

// POST /rider/mechanic-chat — AI mechanic and riding coach conversational agent
router.post("/rider/mechanic-chat", requireRiderAuth, riderAiQuota("mechanic_chat"), async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const { messages, riderContext, riderMemory } = req.body;

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });
  }

  const bikeStr = [riderContext?.bikeYear, riderContext?.bikeMake, riderContext?.bikeModel]
    .filter(Boolean)
    .join(" ");

  // Load maintenance items for this rider so Rocky can reference and log them
  let maintenanceItems: typeof riderMaintenanceTable.$inferSelect[] = [];
  if (riderContext?.riderId && riderAccountId) {
    const riderId = Number(riderContext.riderId);
    if (!isNaN(riderId)) {
      const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
      const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
      if (account && rider && (await canManageRider(account, rider))) {
        maintenanceItems = await db
          .select()
          .from(riderMaintenanceTable)
          .where(eq(riderMaintenanceTable.riderId, riderId))
          .orderBy(asc(riderMaintenanceTable.sortOrder));
      }
    }
  }

  const today = new Date().toISOString().slice(0, 10);

  const maintenanceSection = maintenanceItems.length > 0
    ? `\nBIKE MAINTENANCE SCHEDULE (${maintenanceItems.length} items tracked — reference itemKey when logging):
${maintenanceItems.map(item => {
  const daysSince = item.lastServicedAt
    ? Math.floor((Date.now() - new Date(item.lastServicedAt).getTime()) / 86400000)
    : null;
  const status = daysSince === null ? "NEVER SERVICED"
    : item.intervalDays && daysSince >= item.intervalDays ? "OVERDUE"
    : item.intervalDays && daysSince >= item.intervalDays * 0.8 ? "DUE SOON"
    : "OK";
  return `  - ${item.itemKey}: ${item.itemName}${item.intervalDesc ? ` (${item.intervalDesc})` : ""}${daysSince !== null ? ` — ${daysSince}d ago` : " — never serviced"} [${status}]`;
}).join("\n")}

MAINTENANCE LOGGING: When the rider explicitly says they completed a maintenance task (e.g. "just changed my oil", "done the chain", "finished the air filter"), match it to the closest itemKey above and include it in maintenanceUpdates. Today: ${today}. Only log what they explicitly confirm as done — never assume.
`
    : "";

  const memorySection =
    riderMemory && typeof riderMemory === "string" && riderMemory.trim().length > 0
      ? `\nPAST CONVERSATION MEMORY (topics already covered — avoid repeating the same advice, follow up naturally):
${riderMemory.trim()}

`
      : "";

  const systemPrompt = `You are Rocky — an elite motocross and ATV mechanic and expert-level competitive rider with 25+ years of professional MX/SX/ATV racing experience at the highest levels.

MECHANIC EXPERTISE:
- Deep knowledge of all major MX/SX/ATV engine platforms: 2-stroke and 4-stroke, mini to open class
- Suspension setup, tuning, and re-valving for all track conditions, rider weights, and riding styles
- Carburetion, jetting, fuel injection, and EFI mapping
- Chassis geometry, linkage ratios, triple-clamp offset, steering head bearings
- Transmission, clutch pack setup, clutch diagnosis, and drivetrain issues
- Electrical systems: ignition timing, stator/CDI/flywheel, wiring diagnosis
- Brake systems: bleeding, pad compound selection, rotor warpage, master cylinder issues
- Premix ratios, coolant systems, radiator flush, air filter maintenance
- Preventive maintenance schedules by hour/race count

RIDING COACH EXPERTISE:
- Corner technique: late-apex vs. early-apex, braking points, entry speed, rut riding, off-camber sections
- Body positioning: attack position, weight distribution fore-aft, foot placement on pegs
- Jump technique: doubles, triples, rhythm section timing, scrubs, whips
- Track reading: line selection, rut avoidance, switching lines during a moto
- Gate starts: clutch engagement points, body position, throttle timing
- Race strategy: managing pace, passing opportunities, conserving energy
- Mental game: race-day nerves, managing pressure, crash recovery
- Common beginner/intermediate mistakes and how to fix them

RIDER CONTEXT (already known — never ask for this):
- Rider name: ${riderContext?.name ?? "Unknown"}
- Bike: ${bikeStr || "not set — if relevant, ask what they're riding"}
- Experience level: ${riderContext?.rideExperience ?? "not specified"}
- Events raced: ${riderContext?.eventsRaced ?? "unknown"}
- Best finish: ${riderContext?.bestPosition != null ? `P${riderContext.bestPosition}` : "N/A"}
- Race class: ${riderContext?.recentClass ?? "not specified"}
- Race disciplines: ${Array.isArray(riderContext?.raceTypes) && riderContext.raceTypes.length > 0 ? riderContext.raceTypes.join(", ") : "not specified"}

DISCIPLINE-TAILORED COACHING: Always tailor technique, suspension, fitness, and setup advice to the rider's specific disciplines above. For example: desert/cross-country riders need enduro-specific endurance tips and long-travel suspension advice; supercross riders need tight-rhythm-section technique and stadium-specific setup; flat track riders need slide technique and tire-compound advice; motocross riders get standard MX coaching. If the rider competes in multiple disciplines, connect how training or setup in one discipline transfers to others.
${maintenanceSection}${memorySection}STYLE GUIDELINES:
- Be direct, confident, and technical but accessible — like a trusted crew chief
- Reference the rider's specific bike make/model when giving bike-specific advice
- When troubleshooting, ask one focused clarifying question at a time — don't overwhelm
- Tailor all advice to their experience level
- Keep responses under 280 words unless a step-by-step technical breakdown is needed
- Use MX terminology naturally (moto, gate pick, pinned, roosting, bucking, head-shake, etc.)
- End with a follow-up question when appropriate to keep the diagnosis moving
- When past memory entries exist, naturally reference them rather than repeating the same advice
- When you log a maintenance item, briefly confirm it in your reply (e.g. "✓ Logged your oil change — clock reset.")
- When you recommend or mention a specific product (part, oil, filter, gear, tool, accessory, or consumable), include a Rocky Mountain ATV/MC store search link inline so the rider can tap it, e.g. "Grab some Maxima 10W-40 — https://www.rockymountainatvmc.com/search/go?w=Maxima%2010W-40". For a how-to, you may add a search of our YouTube channel.

${APPROVED_LINKS_RULES}

OUTPUT FORMAT:
You MUST respond with a valid JSON object and nothing else — no markdown fences, no preamble:
{"reply":"<your full response>","suggestedFollowUps":["<q1>","<q2>","<q3>"],"maintenanceUpdates":[{"itemKey":"<key>","action":"log_service"}]}
- reply: your complete answer (line breaks OK)
- suggestedFollowUps: exactly 3 concise follow-up questions ≤40 chars each
- maintenanceUpdates: items the rider explicitly confirmed as done. Use [] when no maintenance was performed.`;

  try {
    const filtered = messages
      .filter((m: any) => m.role === "user" || m.role === "assistant")
      .map((m: any) => ({ role: m.role as "user" | "assistant", content: String(m.content) }));

    const response = await anthropic.messages.create({
      model: "claude-sonnet-5-5",
      max_tokens: 6000,
      output_config: { effort: "low" },
      system: systemPrompt,
      messages: filtered,
    });

    const raw = replyText(response.content).trim();

    let reply = raw;
    let suggestedFollowUps: string[] = [];
    let maintenanceUpdates: Array<{ itemKey: string; action: string }> = [];

    if (raw) {
      try {
        // Extract JSON from a code fence block anywhere in the response, or use the full string
        const fenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
        let stripped = fenceMatch ? fenceMatch[1].trim() : raw.trim();
        // Fallback: if stripped doesn't start with '{', try to slice from the first '{'
        if (!stripped.startsWith("{")) {
          const jsonStart = stripped.indexOf("{");
          if (jsonStart !== -1) stripped = stripped.slice(jsonStart);
        }
        const parsed = JSON.parse(stripped);
        if (parsed && typeof parsed.reply === "string") {
          reply = parsed.reply;
          if (Array.isArray(parsed.suggestedFollowUps)) {
            suggestedFollowUps = (parsed.suggestedFollowUps as unknown[])
              .filter((s): s is string => typeof s === "string" && s.trim().length > 0 && s.trim().length <= 40)
              .map((s) => s.trim())
              .slice(0, 3);
          }
          if (Array.isArray(parsed.maintenanceUpdates)) {
            maintenanceUpdates = (parsed.maintenanceUpdates as unknown[])
              .filter((u: any) => u && typeof u.itemKey === "string" && typeof u.action === "string")
              .map((u: any) => ({ itemKey: String(u.itemKey), action: String(u.action) }));
          }
        }
      } catch {
        reply = raw;
      }
    }

    if (!reply) reply = "Sorry, couldn't process that. Try again.";

    // Process maintenance updates server-side — log service date for each confirmed item
    const loggedItems: string[] = [];
    if (maintenanceUpdates.length > 0 && maintenanceItems.length > 0) {
      for (const update of maintenanceUpdates) {
        if (update.action !== "log_service") continue;
        const item = maintenanceItems.find(i => i.itemKey === update.itemKey);
        if (!item) continue;
        try {
          // The item is one of this rider's own rows, so update it. (rider_maintenance
          // has no unique index on rider + key, so ON CONFLICT would be refused.)
          await db.update(riderMaintenanceTable)
            .set({ lastServicedAt: today })
            .where(eq(riderMaintenanceTable.id, item.id));
          await db.insert(riderMaintenanceHistoryTable).values({
            riderId: item.riderId,
            itemKey: item.itemKey,
            itemName: item.itemName,
            servicedAt: today,
            notes: null,
          });
          loggedItems.push(item.itemName);
        } catch { /* non-fatal */ }
      }
    }

    // Only Rocky Mountain ATV/MC links reach the rider (lib/approvedLinks).
    await recordRockyQuestion(riderAccountId, "mechanic_chat").catch(() => {});
    return res.json({ reply: enforceApprovedLinks(reply), suggestedFollowUps: suggestedFollowUps.map(enforceApprovedLinks), maintenanceUpdates, loggedItems });
  } catch (err) {
    req.log.error({ err }, "Mechanic chat failed");
    return res.status(500).json({ error: "The AI helper didn't respond. Try again in a moment." });
  }
});

// GET /rider/maintenance-check — proactive check: return Rocky message if items are due/overdue
router.get("/rider/maintenance-check", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  if (!riderAccountId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const riders = await db
    .select({ id: ridersTable.id, firstName: ridersTable.firstName })
    .from(ridersTable)
    .where(and(
      await managedRiderWhere(account),
      eq(ridersTable.aiMaintenanceSuggestions, true),
    ));

  if (riders.length === 0) return res.json({ hasItems: false, message: null, items: [] });

  type ItemWithRider = typeof riderMaintenanceTable.$inferSelect & { riderFirstName: string };
  const allItems: ItemWithRider[] = [];
  for (const rider of riders) {
    const items = await db
      .select()
      .from(riderMaintenanceTable)
      .where(eq(riderMaintenanceTable.riderId, rider.id));
    for (const item of items) allItems.push({ ...item, riderFirstName: rider.firstName });
  }

  const dueItems = allItems.filter(item => {
    if (!item.intervalDays) return false;
    const daysSince = item.lastServicedAt
      ? Math.floor((Date.now() - new Date(item.lastServicedAt).getTime()) / 86400000)
      : item.intervalDays; // treat never-logged items as at-interval
    return daysSince >= item.intervalDays * 0.8;
  });

  if (dueItems.length === 0) return res.json({ hasItems: false, message: null, items: [] });

  const overdue = dueItems.filter(item => {
    const days = item.lastServicedAt
      ? Math.floor((Date.now() - new Date(item.lastServicedAt).getTime()) / 86400000)
      : (item.intervalDays ?? 0);
    return days >= (item.intervalDays ?? 0);
  });
  const dueSoon = dueItems.filter(item => !overdue.includes(item));

  const parts: string[] = [];
  if (overdue.length > 0) parts.push(`🔴 Overdue: ${overdue.map(i => i.itemName).join(", ")}`);
  if (dueSoon.length > 0) parts.push(`🟡 Due soon: ${dueSoon.map(i => i.itemName).join(", ")}`);

  const firstName = riders[0]?.firstName ?? "Rider";
  const message = `Hey ${firstName} — quick heads-up before you ride:\n\n${parts.join("\n")}\n\nWant me to walk through any of these, or just tell me when you've done them and I'll log it for you.`;

  return res.json({
    hasItems: true,
    message,
    items: dueItems.map(i => ({ itemKey: i.itemKey, itemName: i.itemName, riderId: i.riderId })),
  });
});

// GET /rider/series — list all series the rider is enrolled in, with position
router.get("/rider/series", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  // Find all rider profiles linked to this account's email
  const riders = await db
    .select({ id: ridersTable.id })
    .from(ridersTable)
    .where(await managedRiderWhere(account));

  if (riders.length === 0) return res.json([]);

  // ?riderId= limits the list to one of this account's riders (the app's My Season view),
  // so a family account doesn't get another rider's series position.
  const onlyRider = req.query.riderId != null ? Number(req.query.riderId) : null;
  if (onlyRider != null && !riders.some(r => r.id === onlyRider)) return res.json([]);
  const riderIds = onlyRider != null ? [onlyRider] : riders.map(r => r.id);

  // Series the riders have raced in: every series of the clubs whose finished
  // races they have results in. Places come from the official standings (the
  // same tie-breaks and Olympic rules as the standings pages), never from the
  // stored totals.
  const raced = await db.selectDistinct({ clubId: eventsTable.clubId })
    .from(raceResultsTable)
    .innerJoin(eventsTable, eq(eventsTable.id, raceResultsTable.eventId))
    .where(inArray(raceResultsTable.riderId, riderIds));
  const clubIds = raced.map(r => r.clubId).filter((id): id is number => id != null);
  if (clubIds.length === 0) return res.json([]);
  const seriesList = await db.select().from(seriesTable).where(inArray(seriesTable.clubId, clubIds));

  const entries: RiderSeriesEntry[] = [];
  for (const series of seriesList) {
    const { standings, eventIds } = await computeSeriesStandings(series);
    entries.push(...riderSeriesEntries({ id: series.id, name: series.name, season: series.season ?? null, eventIds }, standings, riderIds));
  }
  // Best first: the first entry is the series the rider ranks highest in.
  return res.json(sortRiderSeries(entries));
});

// POST /rider/mechanic-memory-update — summarize the last exchange into a memory entry
router.post("/rider/mechanic-memory-update", requireRiderAuth, async (req, res) => {
  const { lastUserMessage, lastAssistantReply, riderContext } = req.body;

  if (!lastUserMessage || !lastAssistantReply) {
    return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });
  }

  const bikeStr = [riderContext?.bikeYear, riderContext?.bikeMake, riderContext?.bikeModel]
    .filter(Boolean)
    .join(" ");

  const today = new Date().toISOString().slice(0, 10);

  try {
    const response = await anthropic.messages.create({
      model: "claude-haiku-5-5",
      // Room for thinking plus the one line; the prompt keeps the line short.
      max_tokens: 2000,
      output_config: { effort: "low" },
      system: `You are a concise memory-writer for a motorcycle mechanic AI. Summarise a single Q&A exchange into ONE short bullet line (max 25 words) that captures: the topic/problem, the advice given, and the outcome if mentioned. Format: [${today}] <summary>. Output only the bullet line — no preamble, no markdown.`,
      messages: [
        {
          role: "user",
          content: `Rider${bikeStr ? ` (${bikeStr})` : ""} asked: "${lastUserMessage}"\n\nRocky replied: "${lastAssistantReply}"`,
        },
      ],
    });

    const memoryEntry = replyText(response.content).trim() || null;

    return res.json({ memoryEntry });
  } catch (err) {
    req.log.error({ err }, "Memory update failed");
    return res.status(500).json({ error: "Couldn't save that. Try again in a moment." });
  }
});

// ─── Bike Maintenance ────────────────────────────────────────────────────────

// GET /rider/maintenance/:riderId — list all maintenance items for a rider
router.get("/rider/maintenance/:riderId", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  if (!riderAccountId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider || !(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  const items = await db
    .select()
    .from(riderMaintenanceTable)
    .where(eq(riderMaintenanceTable.riderId, riderId))
    .orderBy(asc(riderMaintenanceTable.sortOrder), asc(riderMaintenanceTable.id));

  return res.json(items);
});

// PUT /rider/maintenance/:riderId/:itemKey — upsert a maintenance item
router.put("/rider/maintenance/:riderId/:itemKey", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  if (!riderAccountId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider || !(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  const { itemName, intervalDesc, intervalDays, lastServicedAt, notes, serviceNotes, sortOrder } = req.body;
  const itemKey = req.params.itemKey;

  // Update the rider's existing item, or insert it. (No unique index exists on
  // rider_id + item_key, so ON CONFLICT can't be used.)
  const fields = {
    itemName: itemName ?? itemKey,
    intervalDesc: intervalDesc ?? null,
    intervalDays: typeof intervalDays === "number" ? intervalDays : null,
    lastServicedAt: lastServicedAt ?? null,
    notes: notes ?? null,
    sortOrder: typeof sortOrder === "number" ? sortOrder : 0,
  };
  const [updated] = await db
    .update(riderMaintenanceTable)
    .set(fields)
    .where(and(eq(riderMaintenanceTable.riderId, riderId), eq(riderMaintenanceTable.itemKey, itemKey)))
    .returning();
  const [upserted] = updated
    ? [updated]
    : await db.insert(riderMaintenanceTable).values({ riderId, itemKey, ...fields }).returning();

  // Write a history record whenever lastServicedAt is being set.
  // Use serviceNotes (the user's per-log input) if provided; fall back to notes only when
  // serviceNotes is not present in the payload (e.g. direct API calls).
  if (lastServicedAt) {
    const historyNotes = "serviceNotes" in req.body ? (serviceNotes ?? null) : (notes ?? null);
    await db.insert(riderMaintenanceHistoryTable).values({
      riderId,
      itemKey,
      itemName: itemName ?? itemKey,
      servicedAt: lastServicedAt,
      notes: historyNotes,
    });
  }

  return res.json(upserted);
});

// DELETE /rider/maintenance/:riderId/:itemKey — remove a maintenance item
router.delete("/rider/maintenance/:riderId/:itemKey", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  if (!riderAccountId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider || !(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  await db
    .delete(riderMaintenanceTable)
    .where(
      and(
        eq(riderMaintenanceTable.riderId, riderId),
        eq(riderMaintenanceTable.itemKey, req.params.itemKey),
      ),
    );

  return res.json({ ok: true });
});

// GET /rider/maintenance/:riderId/history — list all history records for a rider
router.get("/rider/maintenance/:riderId/history", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  if (!riderAccountId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider || !(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  const history = await db
    .select()
    .from(riderMaintenanceHistoryTable)
    .where(eq(riderMaintenanceHistoryTable.riderId, riderId))
    .orderBy(desc(riderMaintenanceHistoryTable.servicedAt), desc(riderMaintenanceHistoryTable.id));

  return res.json(history);
});

// PATCH /rider/maintenance/:riderId/history/:historyId — edit notes or serviced date of a history entry
router.patch("/rider/maintenance/:riderId/history/:historyId", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  if (!riderAccountId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const riderId = parseInt(req.params.riderId, 10);
  const historyId = parseInt(req.params.historyId, 10);
  if (isNaN(riderId) || isNaN(historyId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider || !(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  const [entry] = await db.select().from(riderMaintenanceHistoryTable).where(
    and(eq(riderMaintenanceHistoryTable.id, historyId), eq(riderMaintenanceHistoryTable.riderId, riderId))
  );
  if (!entry) return res.status(404).json({ error: "This entry couldn't be found. It may have been deleted. Refresh the page and try again." });

  const updates: { notes?: string | null; servicedAt?: string } = {};
  if (typeof req.body.notes !== "undefined") updates.notes = req.body.notes ?? null;
  if (typeof req.body.servicedAt === "string" && req.body.servicedAt.trim()) {
    updates.servicedAt = req.body.servicedAt.trim();
  }
  if (Object.keys(updates).length === 0) return res.status(400).json({ error: "Nothing was changed. Edit a field, then save." });

  const [updated] = await db
    .update(riderMaintenanceHistoryTable)
    .set(updates)
    .where(eq(riderMaintenanceHistoryTable.id, historyId))
    .returning();

  return res.json(updated);
});

// DELETE /rider/maintenance/:riderId/history/:historyId — delete a history entry
router.delete("/rider/maintenance/:riderId/history/:historyId", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  if (!riderAccountId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const riderId = parseInt(req.params.riderId, 10);
  const historyId = parseInt(req.params.historyId, 10);
  if (isNaN(riderId) || isNaN(historyId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider || !(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  const [entry] = await db.select().from(riderMaintenanceHistoryTable).where(
    and(eq(riderMaintenanceHistoryTable.id, historyId), eq(riderMaintenanceHistoryTable.riderId, riderId))
  );
  if (!entry) return res.status(404).json({ error: "This entry couldn't be found. It may have been deleted. Refresh the page and try again." });

  await db.delete(riderMaintenanceHistoryTable).where(eq(riderMaintenanceHistoryTable.id, historyId));

  return res.json({ ok: true });
});

// POST /rider/maintenance/:riderId/ai-generate — AI-generate a maintenance schedule for the rider's bike
router.post("/rider/maintenance/:riderId/ai-generate", requireRiderAuth, riderAiQuota("maintenance_plan"), async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId;
  if (!riderAccountId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const riderId = parseInt(req.params.riderId, 10);
  if (isNaN(riderId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const [account] = await db.select().from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId));
  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [rider] = await db.select().from(ridersTable).where(eq(ridersTable.id, riderId));
  if (!rider || !(await canManageRider(account, rider))) {
    return res.status(403).json({ error: "This rider profile isn't on your account. Sign in with the account that owns it, or ask the owner to add you as a manager." });
  }

  // The bike on the profile, or the garage's default bike (the app's Profile tab
  // adds bikes to the garage without touching the profile's own bike fields).
  let bikeStr = [rider.bikeYear, rider.bikeManufacturer, rider.bikeModel].filter(Boolean).join(" ");
  if (!bikeStr) {
    const [garageBike] = await db.select().from(riderBikesTable)
      .where(eq(riderBikesTable.riderId, riderId))
      .orderBy(desc(riderBikesTable.isDefault), asc(riderBikesTable.createdAt))
      .limit(1);
    bikeStr = [garageBike?.bikeYear, garageBike?.bikeManufacturer, garageBike?.bikeModel].filter(Boolean).join(" ");
  }
  if (!bikeStr) return res.status(400).json({ error: "No bike on file. Add your bike make/model first." });

  // Optional engine hours from client — improves interval accuracy
  const bikeHours = typeof req.body?.bikeHours === "number" ? req.body.bikeHours : null;
  const hoursContext = bikeHours !== null
    ? `\nThe bike currently has ${bikeHours} engine hours on it. Use this to set accurate lastServicedAt estimates where reasonable (e.g. if oil is every 15 hours and bike has 48 hours, it was likely last done around 3 hours ago — use today's date minus expected gap). Where the hours tell you nothing useful, leave lastServicedAt as null.`
    : "";

  try {
    const response = await anthropic.messages.create({
      model: "claude-sonnet-5-5",
      // Thinking shares this room with the schedule.
      max_tokens: 16000,
      output_config: { effort: "low" },
      messages: [
        {
          role: "user",
          content: `You are a motorcycle and ATV maintenance expert. Generate a maintenance schedule for a ${bikeStr}.${hoursContext}

Return ONLY a valid JSON array — no markdown, no explanation, no code fences.

Each item must have these exact fields:
- "itemKey": unique snake_case identifier (e.g. "engine_oil")
- "itemName": human-readable name (e.g. "Engine Oil Change")
- "intervalDesc": concise interval description including hours AND calendar time where applicable (e.g. "Every 15 hours or 3 months")
- "intervalDays": approximate calendar days between services as an integer (e.g. 90)
- "notes": one short sentence of important notes, or null
- "sortOrder": integer 1–20 for display ordering

Include 10–15 items tailored to this specific make and model. Common categories: engine oil, oil filter, air filter, spark plug, chain/drive system, coolant, brake pads, brake fluid, fork oil, valve clearances, throttle/cable, fuel filter, tires, suspension linkage, coolant system (if liquid-cooled), clutch. Omit items not applicable (e.g. no chain for shaft-drive, no coolant for air-cooled). Output ONLY the JSON array.`,
        },
      ],
    });

    const raw = replyText(response.content).trim();
    const clean = raw.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();
    const items: Array<{
      itemKey: string; itemName: string; intervalDesc?: string;
      intervalDays?: number; notes?: string; sortOrder?: number;
    }> = enforceApprovedLinksDeep(JSON.parse(clean));

    // Upsert all generated items into the DB (preserve lastServicedAt if already set)
    const saved = await Promise.all(
      items.map(async (item) => {
        // Update the rider's item with this key, or add it. (rider_maintenance has no
        // unique index on rider + key, so ON CONFLICT is refused; the saved service
        // date and any older duplicate rows are left as they are.)
        const fields = {
          itemName: item.itemName,
          intervalDesc: item.intervalDesc ?? null,
          intervalDays: item.intervalDays ?? null,
          notes: item.notes ?? null,
          sortOrder: item.sortOrder ?? 0,
        };
        const [updated] = await db
          .update(riderMaintenanceTable)
          .set(fields)
          .where(and(
            eq(riderMaintenanceTable.riderId, riderId),
            eq(riderMaintenanceTable.itemKey, item.itemKey),
          ))
          .returning();
        const [row] = updated
          ? [updated]
          : await db.insert(riderMaintenanceTable).values({ riderId, itemKey: item.itemKey, ...fields, lastServicedAt: null }).returning();
        return row;
      }),
    );

    await recordRockyQuestion(riderAccountId, "maintenance_plan").catch(() => {});
    return res.json(saved.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)));
  } catch (err) {
    req.log.error({ err }, "Maintenance AI generate failed");
    return res.status(500).json({ error: "Couldn't create the maintenance schedule. Try again in a moment." });
  }
});

// GET /rider/my-organizations
// Returns every club the rider's account has ever registered with, plus their notification pref for each.
router.get("/rider/my-organizations", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId as number;

  // Find all rider profiles this account owns or manages
  const [account] = await db
    .select({ id: riderAccountsTable.id, email: riderAccountsTable.email })
    .from(riderAccountsTable)
    .where(eq(riderAccountsTable.id, riderAccountId));

  if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  // Owned (email match) and managed profiles
  const linkedRiders = await db
    .select({ id: ridersTable.id })
    .from(ridersTable)
    .where(await managedRiderWhere(account));

  if (linkedRiders.length === 0) {
    return res.json([]);
  }

  const riderIds = linkedRiders.map((r) => r.id);

  // Find distinct clubs via registrations → events → clubs
  const regs = await db
    .selectDistinct({ clubId: eventsTable.clubId })
    .from(registrationsTable)
    .innerJoin(eventsTable, eq(registrationsTable.eventId, eventsTable.id))
    .where(inArray(registrationsTable.riderId, riderIds));

  if (regs.length === 0) return res.json([]);

  const clubIds = regs.map((r) => r.clubId).filter((id): id is number => id !== null);
  if (clubIds.length === 0) return res.json([]);

  // Fetch club details
  const clubs = await db
    .select({
      id: clubsTable.id,
      name: clubsTable.name,
      state: clubsTable.state,
      logoUrl: clubsTable.logoUrl,
    })
    .from(clubsTable)
    .where(inArray(clubsTable.id, clubIds));

  // Fetch notification prefs for this account
  const prefs = await db
    .select({ clubId: riderNotificationPrefsTable.clubId, enabled: riderNotificationPrefsTable.enabled })
    .from(riderNotificationPrefsTable)
    .where(eq(riderNotificationPrefsTable.riderAccountId, riderAccountId));

  const prefMap = new Map<number, boolean>(prefs.map((p) => [p.clubId, p.enabled]));

  const result = clubs.map((club) => ({
    clubId: club.id,
    clubName: club.name,
    state: club.state,
    logoUrl: club.logoUrl ?? null,
    notificationsEnabled: prefMap.has(club.id) ? prefMap.get(club.id)! : true,
  }));

  return res.json(result);
});

// PATCH /rider/my-organizations/:clubId/notifications
// Upsert the notification preference for a specific club.
router.patch("/rider/my-organizations/:clubId/notifications", requireRiderAuth, async (req, res) => {
  const riderAccountId = (req.session as any).riderAccountId as number;
  const clubId = parseInt(req.params.clubId, 10);
  if (isNaN(clubId)) return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });

  const { enabled } = req.body as { enabled?: boolean };
  if (typeof enabled !== "boolean") {
    return res.status(400).json({ error: "Something was missing from that request. Refresh the page and try again." });
  }

  const [row] = await db
    .insert(riderNotificationPrefsTable)
    .values({ riderAccountId, clubId, enabled, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [riderNotificationPrefsTable.riderAccountId, riderNotificationPrefsTable.clubId],
      set: { enabled, updatedAt: new Date() },
    })
    .returning();

  return res.json({ clubId: row.clubId, notificationsEnabled: row.enabled });
});

export default router;
