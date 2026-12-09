import { pgTable, serial, text, integer, boolean, timestamp, jsonb } from "drizzle-orm/pg-core";
import { clubsTable } from "./clubs";

export const pointsTablesTable = pgTable("points_tables", {
  id: serial("id").primaryKey(),
  clubId: integer("club_id").references(() => clubsTable.id),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  scoringMethod: text("scoring_method").notNull().default("highest_points"),
  mainEventOnly: boolean("main_event_only").notNull().default(false),
  pointsScale: jsonb("points_scale").$type<number[]>().notNull().default([]),
  scoringFormula: text("scoring_formula"),
  isSystemDefault: boolean("is_system_default").notNull().default(false),
  autoDnfEnabled: boolean("auto_dnf_enabled").notNull().default(false),
  autoDnfThreshold: integer("auto_dnf_threshold").notNull().default(75),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type PointsTable = typeof pointsTablesTable.$inferSelect;
