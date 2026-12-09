import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

// Timestamps are stored "without time zone" and read back as UTC, so every
// session must run in UTC. Production already does; this keeps a database with
// a different default (e.g. local Postgres on Mountain time) from shifting lap
// times and createdAt values by hours.
// onConnect runs before the pool hands a new client to anyone, so the SET finishes
// before the first real query. (A "connect" listener fired it without waiting, and
// the first query then overlapped it: pg's "client is already executing a query"
// deprecation, which pg 9 turns into an error.) A failed SET is logged, as before.
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  onConnect: async (client) => {
    await client.query("SET TIME ZONE 'UTC'").catch((error) => {
      console.error("Could not set PostgreSQL session time zone to UTC", error);
    });
  },
});
// node-postgres emits an "error" event when an idle pooled connection is
// terminated by the database. Without a listener, Node treats that event as
// unhandled and exits the whole API process. The pool already removes the dead
// client, so keep the process alive and let subsequent queries obtain a fresh
// connection.
pool.on("error", (error) => {
  console.error("Unexpected error on idle PostgreSQL client", error);
});
export const db = drizzle(pool, { schema });

export * from "./schema";
