/**
 * Content safety for the rider app (Apple guideline 1.2, user-generated content):
 * riders report another rider's profile, photos or live video, and block riders.
 * A blocked rider's profile, photos, live video, results feed and suggestions
 * disappear for the blocking account. Super admins review reports
 * (routes/content-safety.ts, website /admin/content-reports).
 */
import { db, riderBlocksTable, usersTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";

export const REPORT_KINDS = ["profile", "photo", "live"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export const REPORT_REASONS = [
  "Inappropriate photo or video",
  "Hateful or offensive",
  "Harassment or bullying",
  "Spam or fake profile",
  "Something else",
] as const;

export const ADMIN_ACTIONS = ["remove_photos", "make_private", "end_live", "dismiss"] as const;
export type AdminAction = (typeof ADMIN_ACTIONS)[number];

/** Reports one account may send per day: plenty for real use, a stop for floods. */
export const DAILY_REPORT_LIMIT = 20;

export interface ReportInput { kind: ReportKind; reason: string; details: string | null }

/** Validates a report from the app; returns the clean report or a message for the rider. */
export function parseReport(body: unknown): ReportInput | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const kind = String(b.kind ?? "") as ReportKind;
  if (!REPORT_KINDS.includes(kind)) return { error: "Choose what you're reporting: the profile, the photos or the live video." };
  const reason = String(b.reason ?? "");
  if (!(REPORT_REASONS as readonly string[]).includes(reason)) return { error: "Choose a reason for the report." };
  const raw = typeof b.details === "string" ? b.details.trim() : "";
  if (reason === "Something else" && !raw) return { error: "Tell us briefly what's wrong, so we can check it." };
  return { kind, reason, details: raw ? raw.slice(0, 500) : null };
}

/** Riders this account has blocked. */
export async function blockedRiderIds(accountId: number): Promise<Set<number>> {
  const rows = await db.select({ riderId: riderBlocksTable.blockedRiderId }).from(riderBlocksTable)
    .where(eq(riderBlocksTable.riderAccountId, accountId));
  return new Set(rows.map(r => r.riderId));
}

export async function isBlocked(accountId: number, riderId: number): Promise<boolean> {
  const [row] = await db.select({ id: riderBlocksTable.id }).from(riderBlocksTable)
    .where(and(eq(riderBlocksTable.riderAccountId, accountId), eq(riderBlocksTable.blockedRiderId, riderId)));
  return !!row;
}

/** Who gets the new-report email: SUPPORT_ALERT_EMAILS (comma-separated), else every super admin. */
export async function reportAlertRecipients(): Promise<string[]> {
  const configured = (process.env.SUPPORT_ALERT_EMAILS ?? "").split(",").map(s => s.trim()).filter(Boolean);
  if (configured.length > 0) return configured;
  return (await db.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.role, "super_admin")))
    .map(u => u.email).filter((e): e is string => !!e);
}

const KIND_LABEL: Record<ReportKind, string> = { profile: "profile", photo: "photos", live: "live video" };
export const reportKindLabel = (kind: string) => KIND_LABEL[kind as ReportKind] ?? kind;

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
