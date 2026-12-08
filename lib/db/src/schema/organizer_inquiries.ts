import { index, integer, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

/**
 * "Run your races on RM Roost" inquiries from the public /organizers page,
 * followed up by super admins (website /admin/organizer-inquiries). Migration 0053.
 */
export const organizerInquiriesTable = pgTable("organizer_inquiries", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull(),
  phone: text("phone"),
  clubName: text("club_name").notNull(),
  state: text("state").notNull(),
  ridersPerEvent: text("riders_per_event"),
  eventsPerYear: text("events_per_year"),
  message: text("message").notNull(),
  /** "new", "contacted" or "closed". */
  status: text("status").notNull().default("new"),
  /** The super admin's follow-up notes (software, hardware quote, etc.). */
  notes: text("notes"),
  updatedBy: integer("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("organizer_inquiries_status_idx").on(t.status, t.createdAt),
  index("organizer_inquiries_email_idx").on(t.email, t.createdAt),
]);

export type OrganizerInquiry = typeof organizerInquiriesTable.$inferSelect;
