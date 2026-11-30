import { sql, type AnyColumn, type SQL } from "drizzle-orm";

/**
 * A transponder number column equal to `tag`, ignoring case and spaces around
 * it. Exact: unlike ILIKE, "_" and "%" in a number are ordinary characters
 * (the desktop compares the same way, with COLLATE NOCASE).
 */
export function tagEquals(column: AnyColumn | SQL, tag: string): SQL {
  return sql`lower(${column}) = ${tag.trim().toLowerCase()}`;
}
