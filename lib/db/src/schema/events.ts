import { pgTable, serial, text, integer, boolean, numeric, timestamp, jsonb, doublePrecision, index } from "drizzle-orm/pg-core";
import { clubsTable } from "./clubs";
import { discountCategoriesTable } from "./discount-categories";

export type PurchaseOption = {
  id: string;
  name: string;
  amount: number;
  /** @deprecated No longer set or shown; kept so older stored options still parse. */
  categoryId?: number | null;
};

/** The RM TrackR active timing transponder: a purchase option with a fixed id and price. */
export const RM_TRACKR_OPTION_ID = "rm-trackr";
export const RM_TRACKR_NAME = "RM TrackR Transponder";
export const RM_TRACKR_PRICE = 40;
export type EnduroPenaltyConfig = {
  earlySecPerMin: number;
  lateSecPerMin: number;
  earlyDqMinutes: number | null;
  lateDqMinutes: number | null;
  timezone: string | null;
};

export const eventsTable = pgTable("events", {
  id: serial("id").primaryKey(),
  clubId: integer("club_id").notNull().references(() => clubsTable.id),
  name: text("name").notNull(),
  date: text("date").notNull(),
  endDate: text("end_date"),
  state: text("state").notNull(),
  location: text("location"),
  trackName: text("track_name"),
  /** Library track this event runs at (tracks.id; FK in deploy/migrations/0011). */
  trackId: integer("track_id"),
  /** "track": course map kept in step with the track's; "custom": changed for this event. */
  courseSource: text("course_source").notNull().default("track"),
  raceClasses: text("race_classes").array().notNull().default([]),
  registrationOpen: text("registration_open"),
  registrationClose: text("registration_close"),
  status: text("status").notNull().default("draft"),
  paymentEnabled: boolean("payment_enabled").notNull().default(false),
  requireAma: boolean("require_ama").notNull().default(false),
  entryFee: numeric("entry_fee", { precision: 10, scale: 2 }),
  maxRiders: integer("max_riders"),
  raceClassLimits: jsonb("race_class_limits").$type<Record<string, number | null>>().default({}),
  raceClassSeriesMap: jsonb("race_class_series_map").$type<Record<string, number[]>>().default({}),
  raceClassDetails: jsonb("race_class_details").$type<Record<string, string>>().default({}),
  classOrder: jsonb("class_order").$type<string[] | null>(),
  contingencyBrands: jsonb("contingency_brands").$type<string[] | null>(),
  purchaseOptions: jsonb("purchase_options").$type<PurchaseOption[]>().notNull().default([]),
  imageUrl: text("image_url"),
  /**
   * "active_transponder" (RM TrackR), "rfid" (RFID stickers) or "both": what
   * check-in shows and asks for (deploy/migrations/0056-event-timing-technology.sql).
   */
  timingTechnology: text("timing_technology").notNull().default("active_transponder"),
  transponderRentalEnabled: boolean("transponder_rental_enabled").notNull().default(false),
  transponderRentalFee: numeric("transponder_rental_fee", { precision: 10, scale: 2 }),
  rfidStickerFee: numeric("rfid_sticker_fee", { precision: 10, scale: 2 }),
  noDuplicateBibs: boolean("no_duplicate_bibs").notNull().default(false),
  requireClubId: boolean("require_club_id").notNull().default(false),
  requireWaiver: boolean("require_waiver").notNull().default(false),
  requireLiabilityWaiver: boolean("require_liability_waiver").notNull().default(false),
  /** "Require transponder (or RFID tag #) for check-in": of the kind timingTechnology uses. */
  requireTransponder: boolean("require_transponder").notNull().default(false),
  /** Enduro "Activate readers": when every reader was turned on for the event; null = off. */
  readersActiveAt: timestamp("readers_active_at", { withTimezone: true }),
  /** Group race: each registration is a team whose members take turns; every member's laps count toward the team. */
  groupRace: boolean("group_race").notNull().default(false),
  ridersPerGroup: integer("riders_per_group"),
  scoringTableId: integer("scoring_table_id"),
  entryFeeCategoryId: integer("entry_fee_category_id").references(() => discountCategoriesTable.id),
  minLapMs: integer("min_lap_ms"),
  amaEventId: text("ama_event_id"),
  earlyBirdFee: numeric("early_bird_fee", { precision: 10, scale: 2 }),
  earlyBirdEndsAt: text("early_bird_ends_at"),
  raceStyle: text("race_style").notNull().default("motocross"),
  enduroPenaltyConfig: jsonb("enduro_penalty_config").$type<EnduroPenaltyConfig | null>(),
  quickCheckinEnabled: boolean("quick_checkin_enabled").notNull().default(false),
  // Requirements riders must meet to Quick Check-In; null or a missing key = on.
  quickCheckinRequirements: jsonb("quick_checkin_requirements").$type<Partial<Record<"paid" | "timing" | "waiver" | "pickup" | "atTrack", boolean>> | null>(),
  quickCheckinNotifiedAt: timestamp("quick_checkin_notified_at"),
  trackLat: doublePrecision("track_lat"),
  trackLng: doublePrecision("track_lng"),
  streetAddress: text("street_address"),
  zip: text("zip"),
  /** When the race day stats emails went out (once, when all results became official). */
  statsEmailsSentAt: timestamp("stats_emails_sent_at", { withTimezone: true }),
  /** When the "finalize your results" reminder went to the organizers (once). */
  finalizeReminderSentAt: timestamp("finalize_reminder_sent_at", { withTimezone: true }),
  /**
   * Test event (deploy/migrations/0049-test-events.sql): kept off every public
   * list and search; still opens by direct link and for its own club.
   */
  isTest: boolean("is_test").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  // deploy/migrations/0048-race-day-indexes.sql
  index("events_club_date_idx").on(table.clubId, table.date),
]);

export type Event = typeof eventsTable.$inferSelect;
