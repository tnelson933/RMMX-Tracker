import { integer, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { riderAccountsTable } from "./rider_accounts";

export const riderMobileTokensTable = pgTable("rider_mobile_tokens", {
  id: serial("id").primaryKey(),
  riderAccountId: integer("rider_account_id")
    .notNull()
    .references(() => riderAccountsTable.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  /**
   * When the app last used this token (updated at most hourly). Null: never used
   * by the app, e.g. made by a website sign-in (the website uses its session
   * cookie, not the token), so it doesn't count as a phone.
   */
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
});
