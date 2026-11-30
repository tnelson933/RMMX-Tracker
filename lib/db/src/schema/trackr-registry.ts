import { pgTable, serial, integer, text, timestamp, uniqueIndex, index, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { clubsTable } from "./clubs";

/**
 * RM TrackR registry: every RM TrackR transponder and reader RM sold. RM Roost
 * only times units on this list. Super admin only (deploy/migrations/0050).
 */
export const TRACKR_TRANSPONDER_STATUSES = ["in_stock", "sold", "retired"] as const;
export type TrackrTransponderStatus = (typeof TRACKR_TRANSPONDER_STATUSES)[number];

export const trackrTranspondersTable = pgTable("trackr_transponders", {
  id: serial("id").primaryKey(),
  /** Normalized active transponder id (lower-case hex, 1-9 characters). */
  transponderNumber: text("transponder_number").notNull(),
  /** in_stock, sold, or retired (lost/stolen/destroyed: never timed). */
  status: text("status", { enum: TRACKR_TRANSPONDER_STATUSES }).notNull().default("in_stock"),
  /** The club whose rental pool holds this unit (set by the super admin only). */
  clubId: integer("club_id").references(() => clubsTable.id, { onDelete: "set null" }),
  /** Factory packing list it arrived on, e.g. "Dec 2026 shipment". */
  batch: text("batch"),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("trackr_transponders_number_uq").on(t.transponderNumber),
  index("trackr_transponders_club_idx").on(t.clubId),
  check("trackr_transponders_status_ck", sql`${t.status} IN ('in_stock', 'sold', 'retired')`),
]);

export const TRACKR_READER_STATUSES = ["active", "retired"] as const;
export type TrackrReaderStatus = (typeof TRACKR_READER_STATUSES)[number];

export const trackrReadersTable = pgTable("trackr_readers", {
  id: serial("id").primaryKey(),
  /** The machine ID the RM TrackR reader puts in every packet. */
  machineId: text("machine_id").notNull(),
  label: text("label"),
  status: text("status", { enum: TRACKR_READER_STATUSES }).notNull().default("active"),
  notes: text("notes"),
  /** Where it was last used (readers move between clubs freely). */
  lastClubId: integer("last_club_id").references(() => clubsTable.id, { onDelete: "set null" }),
  lastSeenAt: timestamp("last_seen_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("trackr_readers_machine_uq").on(t.machineId),
  check("trackr_readers_status_ck", sql`${t.status} IN ('active', 'retired')`),
]);

/**
 * Readers waiting for review: an RM TrackR reader that sent reads but isn't
 * registered. Admins are emailed; Register removes the row, Reject keeps it
 * refused with no more emails.
 */
export const trackrReaderSightingsTable = pgTable("trackr_reader_sightings", {
  id: serial("id").primaryKey(),
  machineId: text("machine_id").notNull(),
  /** The club whose loop it was last seen at. */
  clubId: integer("club_id").references(() => clubsTable.id, { onDelete: "set null" }),
  /** The reader's name at the club, e.g. "Finish loop". */
  seenAtLabel: text("seen_at_label"),
  reads: integer("reads").notNull().default(1),
  status: text("status", { enum: ["pending", "rejected"] }).notNull().default("pending"),
  firstSeenAt: timestamp("first_seen_at").defaultNow().notNull(),
  lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
  notifiedAt: timestamp("notified_at"),
}, (t) => [
  uniqueIndex("trackr_reader_sightings_machine_uq").on(t.machineId),
  check("trackr_reader_sightings_status_ck", sql`${t.status} IN ('pending', 'rejected')`),
]);

/** A user's permission that gives them the RM TrackR registry (set by a super admin). */
export const TRACKR_REGISTRY_PERMISSION = "trackr_registry";

export type TrackrTransponder = typeof trackrTranspondersTable.$inferSelect;
export type TrackrReader = typeof trackrReadersTable.$inferSelect;
