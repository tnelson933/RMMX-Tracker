import { Router, type Request } from "express";
import { db, organizerInquiriesTable, usersTable } from "@workspace/db";
import { and, count, desc, eq, gte, sql } from "drizzle-orm";
import {
  InquiryRateLimiter, isHoneypotFilled, parseInquiry, parseInquiryUpdate,
} from "../lib/organizerInquiry";
import { escapeHtml, reportAlertRecipients } from "../lib/contentSafety";
import { sendEmail } from "../lib/email";
import { logger } from "../lib/logger";

/**
 * "Run your races on RM Roost": the public /organizers form stores an inquiry
 * (lib/organizerInquiry.ts validates it); super admins follow up on the
 * website (/admin/organizer-inquiries). Migration 0053.
 */
const router = Router();

const SIGNED_OUT = "You're signed out. Sign in again, then try once more.";

// 10 requests an hour per address (rejected ones count too), and 3 inquiries a day per email (checked in the database).
const limiter = new InquiryRateLimiter(10, 60 * 60_000);
const PER_EMAIL_PER_DAY = 3;

/** Rate-limit key only (never stored or logged). */
function clientKey(req: Request): string {
  const cf = req.headers["cf-connecting-ip"];
  return `${req.ip ?? "unknown"}|${typeof cf === "string" ? cf.trim() : ""}`;
}

/** Public: send an inquiry. Super admins are emailed; a failed email never fails the inquiry. */
router.post("/organizer-inquiries", async (req, res) => {
  if (!limiter.allow(clientKey(req))) {
    res.setHeader("Retry-After", "3600");
    return res.status(429).json({ error: "We've received several messages from you already. Try again in an hour, or email us." });
  }
  // Bots that fill every field get a normal-looking answer and nothing is stored.
  if (isHoneypotFilled(req.body)) return res.status(201).json({ ok: true });

  const parsed = parseInquiry(req.body);
  if ("error" in parsed) return res.status(400).json({ error: parsed.error });

  const since = new Date(Date.now() - 24 * 60 * 60_000);
  const [{ n }] = await db.select({ n: count() }).from(organizerInquiriesTable)
    .where(and(eq(organizerInquiriesTable.email, parsed.email), gte(organizerInquiriesTable.createdAt, since)));
  if (Number(n) >= PER_EMAIL_PER_DAY) {
    // Already on file: don't store duplicates, but don't tell a stranger which emails we have.
    return res.status(201).json({ ok: true });
  }

  const [row] = await db.insert(organizerInquiriesTable).values(parsed).returning({ id: organizerInquiriesTable.id });
  logger.info({ event: "organizer_inquiry", inquiryId: row.id }, "organizer_inquiry");

  void (async () => {
    const recipients = await reportAlertRecipients();
    const base = (process.env.APP_URL ?? "https://www.rmroost.com").replace(/\/$/, "");
    const size = [parsed.ridersPerEvent && `${parsed.ridersPerEvent} riders per event`, parsed.eventsPerYear && `${parsed.eventsPerYear} events a year`]
      .filter(Boolean).join(", ");
    const html = `<p><strong>${escapeHtml(parsed.clubName)}</strong> (${escapeHtml(parsed.state)}) wants to run races on RM Roost.</p>
<p><strong>Contact:</strong> ${escapeHtml(parsed.name)}, ${escapeHtml(parsed.email)}${parsed.phone ? `, ${escapeHtml(parsed.phone)}` : ""}${size ? `<br><strong>Size:</strong> ${escapeHtml(size)}` : ""}</p>
<p style="white-space:pre-wrap">${escapeHtml(parsed.message)}</p>
<p><a href="${base}/admin/organizer-inquiries">Open organizer inquiries on RM Roost</a></p>`;
    for (const to of recipients) await sendEmail(to, `New organizer inquiry: ${parsed.clubName}`, html).catch(() => {});
  })().catch(() => {});

  return res.status(201).json({ ok: true });
});

// ── Super admins ────────────────────────────────────────────────────────────

async function requireSuperAdmin(req: Request, res: any): Promise<number | null> {
  const userId = (req.session as any)?.userId;
  if (!userId) { res.status(401).json({ error: SIGNED_OUT }); return null; }
  const [user] = await db.select({ role: usersTable.role }).from(usersTable).where(eq(usersTable.id, userId));
  if (user?.role !== "super_admin") { res.status(403).json({ error: "Only RM Roost admins can see organizer inquiries." }); return null; }
  return userId;
}

const out = (r: typeof organizerInquiriesTable.$inferSelect) => ({
  id: r.id, name: r.name, email: r.email, phone: r.phone, clubName: r.clubName, state: r.state,
  ridersPerEvent: r.ridersPerEvent, eventsPerYear: r.eventsPerYear, message: r.message,
  status: r.status, notes: r.notes, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt?.toISOString() ?? null,
});

/** Newest first (latest 500), plus how many are New for the sidebar badge. */
router.get("/admin/organizer-inquiries", async (req, res) => {
  if (await requireSuperAdmin(req, res) == null) return;
  const rows = await db.select().from(organizerInquiriesTable).orderBy(desc(organizerInquiriesTable.createdAt)).limit(500);
  const [{ n }] = await db.select({ n: count() }).from(organizerInquiriesTable).where(eq(organizerInquiriesTable.status, "new"));
  return res.json({ inquiries: rows.map(out), newCount: Number(n) });
});

/** Count of New inquiries only (sidebar badge). */
router.get("/admin/organizer-inquiries/new-count", async (req, res) => {
  if (await requireSuperAdmin(req, res) == null) return;
  const [{ n }] = await db.select({ n: count() }).from(organizerInquiriesTable).where(eq(organizerInquiriesTable.status, "new"));
  return res.json({ newCount: Number(n) });
});

/** Change status and/or notes. */
router.patch("/admin/organizer-inquiries/:id", async (req, res) => {
  const userId = await requireSuperAdmin(req, res);
  if (userId == null) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: "This inquiry couldn't be found. Refresh the page." });
  const parsed = parseInquiryUpdate(req.body);
  if ("error" in parsed) return res.status(400).json({ error: parsed.error });
  const [row] = await db.update(organizerInquiriesTable)
    .set({ ...parsed, updatedBy: userId, updatedAt: sql`now()` })
    .where(eq(organizerInquiriesTable.id, id)).returning();
  if (!row) return res.status(404).json({ error: "This inquiry couldn't be found. Refresh the page." });
  return res.json({ inquiry: out(row) });
});

export default router;
