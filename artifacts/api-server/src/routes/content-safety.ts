import { Router } from "express";
import { contentReportsTable, db, riderAccountsTable, riderBlocksTable, riderFollowsTable, ridersTable, usersTable } from "@workspace/db";
import { and, count, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { requireRiderAuth } from "../middleware/riderAuth";
import { canManageRider } from "../lib/riderAccess";
import {
  ADMIN_ACTIONS, DAILY_REPORT_LIMIT, escapeHtml, parseReport, REPORT_REASONS, reportAlertRecipients, reportKindLabel,
  type AdminAction,
} from "../lib/contentSafety";
import { sendEmail } from "../lib/email";
import { riderLiveStatus, stopRiderStream } from "../lib/videoRelay";
import { effectiveVisibility } from "../lib/riderResume";

/**
 * Content safety (Apple guideline 1.2): riders report another rider's profile,
 * photos or live video and block riders (lib/contentSafety.ts); super admins
 * review reports and act on them (website /admin/content-reports).
 */
const router = Router();

const SIGNED_OUT = "You're signed out. Sign in again, then try once more.";
const NOT_FOUND = "This rider couldn't be found. It may have been deleted. Refresh the page and try again.";

const accountId = (req: any): number | null => (req.session as any)?.riderAccountId ?? null;

async function loadRider(id: unknown) {
  const riderId = Number(id);
  if (!Number.isInteger(riderId) || riderId <= 0) return null;
  const [rider] = await db.select({ id: ridersTable.id, email: ridersTable.email, firstName: ridersTable.firstName, lastName: ridersTable.lastName })
    .from(ridersTable).where(eq(ridersTable.id, riderId));
  return rider ?? null;
}

async function loadAccount(id: number) {
  const [account] = await db.select({ id: riderAccountsTable.id, email: riderAccountsTable.email, emailVerifiedAt: riderAccountsTable.emailVerifiedAt })
    .from(riderAccountsTable).where(eq(riderAccountsTable.id, id));
  return account ?? null;
}

// ── Riders ──────────────────────────────────────────────────────────────────

/** The reasons the app offers (kept here so the app and server agree). */
router.get("/rider/reports/reasons", requireRiderAuth, (_req, res) => res.json({ reasons: REPORT_REASONS }));

/** Report a rider's profile, photos or live video. Super admins are emailed. */
router.post("/rider/reports/:riderId", requireRiderAuth, async (req, res) => {
  const id = accountId(req);
  if (!id) return res.status(401).json({ error: SIGNED_OUT });
  const rider = await loadRider(req.params.riderId);
  if (!rider) return res.status(404).json({ error: NOT_FOUND });
  const parsed = parseReport(req.body);
  if ("error" in parsed) return res.status(400).json({ error: parsed.error });

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [{ n }] = await db.select({ n: count() }).from(contentReportsTable)
    .where(and(eq(contentReportsTable.reporterAccountId, id), gte(contentReportsTable.createdAt, since)));
  if (Number(n) >= DAILY_REPORT_LIMIT) {
    return res.status(429).json({ error: "You've sent a lot of reports today. We're reviewing them; try again tomorrow if you need to." });
  }

  const [report] = await db.insert(contentReportsTable).values({
    reporterAccountId: id, riderId: rider.id, kind: parsed.kind, reason: parsed.reason, details: parsed.details,
  }).returning({ id: contentReportsTable.id });

  // Email super admins; a failed email never fails the report.
  void (async () => {
    const recipients = await reportAlertRecipients();
    const base = (process.env.APP_URL ?? "https://www.rmroost.com").replace(/\/$/, "");
    const name = `${rider.firstName} ${rider.lastName}`.trim();
    const html = `<p>A rider reported <strong>${escapeHtml(name)}</strong>'s ${escapeHtml(reportKindLabel(parsed.kind))} in the RM Roost app.</p>
<p><strong>Reason:</strong> ${escapeHtml(parsed.reason)}${parsed.details ? `<br><strong>Details:</strong> ${escapeHtml(parsed.details)}` : ""}</p>
<p>Apple expects reports to be handled within 24 hours. <a href="${base}/admin/content-reports">Review it on RM Roost</a>.</p>`;
    for (const to of recipients) await sendEmail(to, `New report: ${name} (${reportKindLabel(parsed.kind)})`, html).catch(() => {});
  })().catch(() => {});

  return res.status(201).json({ ok: true, reportId: report.id });
});

/** Riders this account has blocked, for the "Blocked riders" list. */
router.get("/rider/blocks", requireRiderAuth, async (req, res) => {
  const id = accountId(req);
  if (!id) return res.status(401).json({ error: SIGNED_OUT });
  const rows = await db.select({
    riderId: riderBlocksTable.blockedRiderId, firstName: ridersTable.firstName, lastName: ridersTable.lastName, blockedAt: riderBlocksTable.createdAt,
  }).from(riderBlocksTable).innerJoin(ridersTable, eq(ridersTable.id, riderBlocksTable.blockedRiderId))
    .where(eq(riderBlocksTable.riderAccountId, id)).orderBy(desc(riderBlocksTable.createdAt));
  return res.json({ riders: rows.map(r => ({ id: r.riderId, name: `${r.firstName} ${r.lastName}`.trim(), blockedAt: r.blockedAt.toISOString() })) });
});

/** Block a rider: their content disappears for this account, and any follow is removed. */
router.post("/rider/blocks/:riderId", requireRiderAuth, async (req, res) => {
  const id = accountId(req);
  if (!id) return res.status(401).json({ error: SIGNED_OUT });
  const [rider, account] = await Promise.all([loadRider(req.params.riderId), loadAccount(id)]);
  if (!rider) return res.status(404).json({ error: NOT_FOUND });
  if (!account) return res.status(401).json({ error: SIGNED_OUT });
  if (await canManageRider(account, rider)) {
    return res.status(400).json({ error: "This rider is on your account, so you can't block them." });
  }
  await db.insert(riderBlocksTable).values({ riderAccountId: id, blockedRiderId: rider.id }).onConflictDoNothing();
  await db.delete(riderFollowsTable).where(and(eq(riderFollowsTable.riderAccountId, id), eq(riderFollowsTable.riderId, rider.id)));
  return res.json({ ok: true, blocked: true });
});

router.delete("/rider/blocks/:riderId", requireRiderAuth, async (req, res) => {
  const id = accountId(req);
  if (!id) return res.status(401).json({ error: SIGNED_OUT });
  const riderId = Number(req.params.riderId);
  if (!Number.isInteger(riderId) || riderId <= 0) return res.status(404).json({ error: NOT_FOUND });
  await db.delete(riderBlocksTable).where(and(eq(riderBlocksTable.riderAccountId, id), eq(riderBlocksTable.blockedRiderId, riderId)));
  return res.json({ ok: true, blocked: false });
});

// ── Super admins ────────────────────────────────────────────────────────────

async function requireSuperAdmin(req: any, res: any): Promise<number | null> {
  const userId = (req.session as any)?.userId;
  if (!userId) { res.status(401).json({ error: SIGNED_OUT }); return null; }
  const [user] = await db.select({ role: usersTable.role }).from(usersTable).where(eq(usersTable.id, userId));
  if (user?.role !== "super_admin") { res.status(403).json({ error: "Only RM Roost admins can review content reports." }); return null; }
  return userId;
}

/** Reports to review: open ones first, then the latest 50 handled. */
router.get("/admin/content-reports", async (req, res) => {
  if (await requireSuperAdmin(req, res) == null) return;
  const rows = await db.select({
    id: contentReportsTable.id, riderId: contentReportsTable.riderId, kind: contentReportsTable.kind, reason: contentReportsTable.reason,
    details: contentReportsTable.details, status: contentReportsTable.status, action: contentReportsTable.action,
    createdAt: contentReportsTable.createdAt, resolvedAt: contentReportsTable.resolvedAt,
    reporterEmail: riderAccountsTable.email,
    firstName: ridersTable.firstName, lastName: ridersTable.lastName, bio: ridersTable.bio, sponsors: ridersTable.sponsors,
    avatarUrl: ridersTable.avatarUrl, coverUrl: ridersTable.coverUrl,
    dateOfBirth: ridersTable.dateOfBirth, profileVisibility: ridersTable.profileVisibility,
  }).from(contentReportsTable)
    .innerJoin(ridersTable, eq(ridersTable.id, contentReportsTable.riderId))
    .leftJoin(riderAccountsTable, eq(riderAccountsTable.id, contentReportsTable.reporterAccountId))
    .orderBy(sql`CASE WHEN ${contentReportsTable.status} = 'open' THEN 0 ELSE 1 END`, desc(contentReportsTable.createdAt))
    .limit(200);
  const today = new Date().toISOString().slice(0, 10);
  const open = rows.filter(r => r.status === "open");
  const handled = rows.filter(r => r.status !== "open").slice(0, 50);
  const out = (r: typeof rows[number]) => ({
    id: r.id, riderId: r.riderId, riderName: `${r.firstName} ${r.lastName}`.trim(), kind: r.kind, reason: r.reason, details: r.details,
    status: r.status, action: r.action, createdAt: r.createdAt.toISOString(), resolvedAt: r.resolvedAt?.toISOString() ?? null,
    reporterEmail: r.reporterEmail ?? null, bio: r.bio ?? null, sponsors: r.sponsors ?? null,
    avatarUrl: r.avatarUrl ?? null, coverUrl: r.coverUrl ?? null,
    visibility: effectiveVisibility(r, today), live: riderLiveStatus(r.riderId).live,
  });
  return res.json({ open: open.map(out), handled: handled.map(out) });
});

/**
 * Act on a report: remove the rider's photos, make the profile private, end
 * their live video, or dismiss. Every open report on the same rider and kind is
 * closed with it, so one decision clears duplicates.
 */
router.post("/admin/content-reports/:id/resolve", async (req, res) => {
  const adminId = await requireSuperAdmin(req, res);
  if (adminId == null) return;
  const action = String(req.body?.action ?? "") as AdminAction;
  if (!ADMIN_ACTIONS.includes(action)) return res.status(400).json({ error: "Choose an action for this report." });
  const [report] = await db.select().from(contentReportsTable).where(eq(contentReportsTable.id, Number(req.params.id)));
  if (!report) return res.status(404).json({ error: "This report couldn't be found. Refresh the page." });

  let note: string | null = null;
  if (action === "remove_photos") {
    await db.update(ridersTable).set({ avatarUrl: null, coverUrl: null }).where(eq(ridersTable.id, report.riderId));
  } else if (action === "make_private") {
    await db.update(ridersTable).set({ profileVisibility: "private" }).where(eq(ridersTable.id, report.riderId));
  } else if (action === "end_live") {
    const ended = stopRiderStream(report.riderId, "This live video was ended by RM Roost.");
    if (!ended) note = "The rider wasn't live any more.";
  }

  const sameKind = await db.select({ id: contentReportsTable.id }).from(contentReportsTable).where(and(
    eq(contentReportsTable.riderId, report.riderId), eq(contentReportsTable.kind, report.kind), eq(contentReportsTable.status, "open"),
  ));
  const ids = [...new Set([report.id, ...sameKind.map(r => r.id)])];
  await db.update(contentReportsTable).set({
    status: action === "dismiss" ? "dismissed" : "resolved", action, resolvedBy: adminId, resolvedAt: new Date(),
  }).where(inArray(contentReportsTable.id, ids));
  return res.json({ ok: true, closed: ids.length, note });
});

export default router;
