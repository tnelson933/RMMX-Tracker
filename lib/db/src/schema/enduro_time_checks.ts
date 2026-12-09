import { pgTable, serial, integer, text, jsonb, timestamp } from "drizzle-orm/pg-core";
import { eventsTable } from "./events";

export type TimeCheckTarget = { raceClass: string; durationMs: number; startTimeOfDay?: string | null };

export const enduroTimeChecksTable = pgTable("enduro_time_checks", {
  id: serial("id").primaryKey(),
  eventId: integer("event_id").notNull().references(() => eventsTable.id),
  checkNumber: integer("check_number").notNull(),
  name: text("name").notNull(),
  targets: jsonb("targets").$type<TimeCheckTarget[]>().notNull().default([]),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type EnduroTimeCheck = typeof enduroTimeChecksTable.$inferSelect;
