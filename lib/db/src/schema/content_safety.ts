import { index, integer, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { riderAccountsTable } from "./rider_accounts";
import { ridersTable } from "./riders";

/**
 * Content safety (Apple guideline 1.2): reports riders make about another
 * rider's profile, photos or live video, reviewed by super admins, and the
 * riders each account has blocked. Migration 0052.
 */
export const contentReportsTable = pgTable("content_reports", {
  id: serial("id").primaryKey(),
  reporterAccountId: integer("reporter_account_id").references(() => riderAccountsTable.id, { onDelete: "set null" }),
  riderId: integer("rider_id").notNull().references(() => ridersTable.id, { onDelete: "cascade" }),
  /** "profile" (name, bio, sponsors), "photo" (headshot or cover) or "live" (Go Live video). */
  kind: text("kind").notNull(),
  reason: text("reason").notNull(),
  details: text("details"),
  /** "open", "resolved" (action taken) or "dismissed". */
  status: text("status").notNull().default("open"),
  /** What the admin did: remove_photos, make_private, end_live or dismiss. */
  action: text("action"),
  resolvedBy: integer("resolved_by"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("content_reports_status_idx").on(t.status, t.createdAt),
  index("content_reports_rider_idx").on(t.riderId),
]);

export const riderBlocksTable = pgTable("rider_blocks", {
  id: serial("id").primaryKey(),
  riderAccountId: integer("rider_account_id").notNull().references(() => riderAccountsTable.id, { onDelete: "cascade" }),
  blockedRiderId: integer("blocked_rider_id").notNull().references(() => ridersTable.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [uniqueIndex("rider_blocks_account_rider_uq").on(t.riderAccountId, t.blockedRiderId)]);

export type ContentReport = typeof contentReportsTable.$inferSelect;
export type RiderBlock = typeof riderBlocksTable.$inferSelect;
