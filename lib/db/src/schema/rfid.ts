import { pgTable, serial, integer, text, timestamp } from "drizzle-orm/pg-core";
import { ridersTable } from "./riders";
import { eventsTable } from "./events";

export const rfidAssignmentsTable = pgTable("rfid_assignments", {
  id: serial("id").primaryKey(),
  riderId: integer("rider_id").notNull().references(() => ridersTable.id),
  rfidNumber: text("rfid_number").notNull(),
  eventId: integer("event_id").references(() => eventsTable.id),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  assignedAt: timestamp("assigned_at").defaultNow().notNull(),
});

export type RfidAssignment = typeof rfidAssignmentsTable.$inferSelect;
