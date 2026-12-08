import { rejectIfThrottled, recordFailedLogin, clearFailedLogins } from "../lib/loginThrottle";
import { endUserSessions, regenerateSession, secretForms, storedSecret } from "../lib/accountSecurity";
import { mirrorInfo } from "./admin-mirror";
import { Router } from "express";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import { db } from "@workspace/db";
import { riderAccountsTable, usersTable, passwordSetupTokensTable, clubsTable } from "@workspace/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { sendSetupEmail } from "../lib/email";
import { resetEmailSendsByAddress, resetEmailSendsByEmail, waitText } from "../lib/emailVerification";
import { canUseOfflineSync } from "../lib/offlineSyncAccess";

const router = Router();

function getAppUrl(): string {
  if (process.env.APP_URL) return process.env.APP_URL;
  const domains = process.env.REPLIT_DOMAINS;
  if (domains) return `https://${domains.split(",")[0]}`;
  return "http://localhost:80";
}

router.post("/auth/login", async (req, res) => {
  const { email, password, rememberMe } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: "Enter both your email address and your password." });
  }

  if (rejectIfThrottled(req, res, "organizer", email)) return;
  const normalizedEmail = String(email).toLowerCase().trim();
  const users = await db.select().from(usersTable).where(eq(usersTable.email, normalizedEmail));
  const user = users[0];

  if (!user) {
    recordFailedLogin(req, "organizer", email);
    // Point riders who landed on the organizer login to the right place.
    const [riderAccount] = await db.select({ id: riderAccountsTable.id }).from(riderAccountsTable)
      .where(eq(riderAccountsTable.email, normalizedEmail));
    return res.status(401).json({
      error: riderAccount
        ? `${normalizedEmail} is a rider account, not an organizer account. Use Rider Login instead.`
        : `There's no organizer account for ${normalizedEmail}. Check the spelling. Organizer accounts are created by invitation, so ask your club admin to invite you; riders should use Rider Login.`,
    });
  }

  if (!user.passwordHash) {
    return res.status(401).json({
      error: "This account hasn't been set up yet. Open the setup link in your invitation email, or use \"First time signing in? Set up your account\" below to get a new link.",
    });
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    recordFailedLogin(req, "organizer", email);
    return res.status(401).json({
      error: "That password doesn't match this account. Check that Caps Lock is off, or use \"Forgot your password?\" below to reset it.",
    });
  }

  // Check if the club is active (non-super_admin users with a club)
  if (user.clubId && user.role !== "super_admin") {
    const [club] = await db.select({ active: clubsTable.active }).from(clubsTable).where(eq(clubsTable.id, user.clubId));
    if (club && club.active === false) {
      return res.status(403).json({
        error: "CLUB_INACTIVE",
        message: "Your club membership has been deactivated. Please call Rocky Mountain ATV/MC to reactivate your membership.",
      });
    }
  }

  clearFailedLogins("organizer", email);
  // New session id on sign-in (no session fixation); a rider sign-in in the same
  // browser carries over.
  const riderAccountId = (req.session as any).riderAccountId;
  await regenerateSession(req);
  if (riderAccountId) (req.session as any).riderAccountId = riderAccountId;
  (req.session as any).userId = user.id;

  if (rememberMe) {
    req.session.cookie.maxAge = 30 * 24 * 60 * 60 * 1000;
  } else {
    req.session.cookie.expires = undefined;
  }

  return res.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      clubId: user.clubId,
      tourCompleted: user.tourCompleted,
      permissions: user.permissions ?? [],
      createdAt: user.createdAt.toISOString(),
    },
    token: "session",
  });
});

router.post("/auth/logout", (req, res) => {
  req.session.destroy(() => {});
  res.json({ ok: true });
});

router.get("/auth/me", async (req, res) => {
  const userId = (req.session as any).userId;
  if (!userId) {
    return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  }

  const users = await db.select().from(usersTable).where(eq(usersTable.id, userId));
  const user = users[0];
  if (!user) {
    return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  }

  return res.json({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    clubId: user.clubId,
    tourCompleted: user.tourCompleted,
    permissions: user.permissions ?? [],
    createdAt: user.createdAt.toISOString(),
    // Set while a super admin is mirroring this organizer.
    mirror: await mirrorInfo(req.session as any, user.clubId),
  });
});

// POST /auth/complete-tour — mark the product tour as done for the current user
router.post("/auth/complete-tour", async (req, res) => {
  const userId = (req.session as any).userId;
  if (!userId) {
    return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  }
  await db.update(usersTable).set({ tourCompleted: true }).where(eq(usersTable.id, userId));
  return res.json({ ok: true });
});

// POST /auth/request-setup — send account setup or password reset email
router.post("/auth/request-setup", async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: "Enter an email address." });

  const trimmed = String(email).toLowerCase().trim();

  // Limited per email (1 a minute, 5 an hour) and per caller, counted whether or
  // not the account exists, so it can't flood an inbox or reveal who has one.
  const cf = req.headers["cf-connecting-ip"];
  const caller = `${req.ip ?? "unknown"}|${typeof cf === "string" ? cf.trim() : ""}`;
  const waitMs = Math.max(resetEmailSendsByAddress.waitMs(caller), resetEmailSendsByEmail.waitMs(`organizer:${trimmed}`));
  if (waitMs > 0) {
    res.setHeader("Retry-After", String(Math.ceil(waitMs / 1000)));
    return res.status(429).json({ error: `An email was just requested. ${waitText(waitMs)}, then try again, and check your spam folder.` });
  }
  resetEmailSendsByAddress.take(caller);
  resetEmailSendsByEmail.take(`organizer:${trimmed}`);

  const [user] = await db.select().from(usersTable).where(eq(usersTable.email, trimmed));

  // Always return 200 to prevent email enumeration
  if (!user) return res.json({ ok: true });

  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000); // 72 hours
  await db.insert(passwordSetupTokensTable).values({ userId: user.id, token: storedSecret(token), expiresAt });

  await sendSetupEmail({
    to: user.email,
    name: user.name,
    token,
    appUrl: getAppUrl(),
    isNew: !user.passwordHash,
  });

  return res.json({ ok: true });
});

// POST /auth/complete-setup — validate token and set password
router.post("/auth/complete-setup", async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) {
    return res.status(400).json({ error: "This reset link is incomplete. Open the link from your email again." });
  }
  if (String(password).length < 8) {
    return res.status(400).json({ error: "Use a password with at least 8 characters." });
  }

  const [record] = await db
    .select()
    .from(passwordSetupTokensTable)
    .where(inArray(passwordSetupTokensTable.token, secretForms(String(token))));

  if (!record || record.usedAt) {
    return res.status(400).json({ error: "This link is invalid or has already been used." });
  }
  if (record.expiresAt < new Date()) {
    return res.status(400).json({ error: "This link has expired. Please request a new one." });
  }

  const hash = await bcrypt.hash(String(password), 12);
  const now = new Date();

  await db.transaction(async (tx) => {
    await tx
      .update(usersTable)
      .set({ passwordHash: hash })
      .where(eq(usersTable.id, record.userId));
    // This link, and every other setup link for the account, is spent.
    await tx
      .update(passwordSetupTokensTable)
      .set({ usedAt: now })
      .where(and(eq(passwordSetupTokensTable.userId, record.userId), isNull(passwordSetupTokensTable.usedAt)));
    // A new password ends the offline sync code too; Offline Mode issues a new one.
    await tx.update(usersTable).set({ offlineSyncToken: null }).where(eq(usersTable.id, record.userId));
  });
  // Whoever knew the old password is signed out everywhere (audit S-11).
  await endUserSessions(record.userId);

  return res.json({ ok: true });
});

// PATCH /auth/me — update own profile (name)
router.patch("/auth/me", async (req, res) => {
  const userId = (req.session as any).userId;
  if (!userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const { name } = req.body;
  if (name !== undefined && (typeof name !== "string" || !name.trim())) {
    return res.status(400).json({ error: "Enter a name." });
  }

  const updates: Record<string, string> = {};
  if (name !== undefined) updates.name = name.trim();

  // Nothing to change: return the current profile instead of running an empty UPDATE.
  const [updated] = Object.keys(updates).length === 0
    ? await db.select().from(usersTable).where(eq(usersTable.id, userId))
    : await db
      .update(usersTable)
      .set(updates)
      .where(eq(usersTable.id, userId))
      .returning();
  if (!updated) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  return res.json({
    id: updated.id,
    email: updated.email,
    name: updated.name,
    role: updated.role,
    clubId: updated.clubId,
    tourCompleted: updated.tourCompleted,
    permissions: updated.permissions ?? [],
    createdAt: updated.createdAt.toISOString(),
  });
});

// POST /auth/offline-token — generate or return an offline sync token for the
// authenticated user. The token is stored on the user row and returned once so
// the Offline Mode page can bake it into the downloaded start script.
router.post("/auth/offline-token", async (req, res) => {
  const userId = (req.session as any).userId as number | undefined;
  if (!userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const [caller] = await db
    .select({ role: usersTable.role, permissions: usersTable.permissions })
    .from(usersTable)
    .where(eq(usersTable.id, userId));
  if (!caller) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  if (!canUseOfflineSync(caller)) {
    return res.status(403).json({ error: "Offline mode needs the Offline Mode permission. Ask your club organizer to grant it." });
  }

  // Shown once; only its digest is stored.
  const token = crypto.randomUUID();
  const [updated] = await db
    .update(usersTable)
    .set({ offlineSyncToken: storedSecret(token) })
    .where(eq(usersTable.id, userId))
    .returning({ id: usersTable.id });

  if (!updated) return res.status(500).json({ error: "Couldn't create a code right now. Try again in a moment." });
  return res.json({ token });
});

export default router;
