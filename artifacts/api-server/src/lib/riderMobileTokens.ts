/**
 * Rider app sign-in tokens (Bearer). Stored as a SHA-256 digest, so a database
 * leak doesn't hand out working sign-ins. Tokens issued before this change are
 * still plaintext in the table: they are found by either form and rewritten as
 * a digest the first time they're used, so a deploy never signs riders out.
 * A token unused for MOBILE_TOKEN_IDLE_DAYS stops working (sliding expiry,
 * renewed by use; no app change needed).
 */
import { createHash, randomBytes } from "node:crypto";
import { db, riderMobileTokensTable } from "@workspace/db";
import { and, eq, inArray, notInArray } from "drizzle-orm";

export const MOBILE_TOKEN_IDLE_DAYS = 180;
const IDLE_MS = MOBILE_TOKEN_IDLE_DAYS * 24 * 60 * 60 * 1000;
const TOUCH_EVERY_MS = 60 * 60 * 1000;
const STORED_PREFIX = "sha256:";

export function generateMobileToken(): string {
  return randomBytes(32).toString("hex");
}

/** The form a token is stored in. */
export function storedMobileToken(token: string): string {
  return STORED_PREFIX + createHash("sha256").update(token, "utf8").digest("hex");
}

/** Both forms a presented token can have in the table (digest, or a pre-change plaintext row). */
export function mobileTokenForms(token: string): string[] {
  return token.startsWith(STORED_PREFIX) ? [token] : [storedMobileToken(token), token];
}

export async function insertMobileToken(riderAccountId: number, token: string): Promise<void> {
  await db.insert(riderMobileTokensTable).values({ riderAccountId, token: storedMobileToken(token) });
}

/** Pure expiry rule, separate for tests: idle since last use (or creation if never used). */
export function mobileTokenExpired(row: { lastUsedAt: Date | null; createdAt: Date }, now = Date.now()): boolean {
  return now - (row.lastUsedAt ?? row.createdAt).getTime() > IDLE_MS;
}

/**
 * The rider account a presented token signs in, or null. Rewrites a plaintext
 * row as a digest, drops an expired token, and records use at most hourly.
 */
export async function riderAccountForMobileToken(rawToken: string | null | undefined): Promise<number | null> {
  const token = (rawToken ?? "").trim();
  if (!token || token.startsWith(STORED_PREFIX)) return null;
  const [row] = await db.select().from(riderMobileTokensTable)
    .where(inArray(riderMobileTokensTable.token, mobileTokenForms(token)));
  if (!row) return null;
  const now = Date.now();
  if (mobileTokenExpired(row, now)) {
    await db.delete(riderMobileTokensTable).where(eq(riderMobileTokensTable.id, row.id));
    return null;
  }
  const stored = storedMobileToken(token);
  const touch = !row.lastUsedAt || now - row.lastUsedAt.getTime() > TOUCH_EVERY_MS;
  if (row.token !== stored || touch) {
    await db.update(riderMobileTokensTable)
      .set({ token: stored, ...(touch ? { lastUsedAt: new Date(now) } : {}) })
      .where(eq(riderMobileTokensTable.id, row.id))
      .catch(() => { /* a parallel request rewrote it first */ });
  }
  return row.riderAccountId;
}

/** Sign out one presented token. */
export async function deleteMobileToken(token: string): Promise<void> {
  await db.delete(riderMobileTokensTable).where(inArray(riderMobileTokensTable.token, mobileTokenForms(token)));
}

/** Revoke an account's tokens (password change/reset), optionally keeping the one in use. */
export async function revokeMobileTokens(riderAccountId: number, keepToken: string | null): Promise<void> {
  await db.delete(riderMobileTokensTable).where(and(
    eq(riderMobileTokensTable.riderAccountId, riderAccountId),
    keepToken ? notInArray(riderMobileTokensTable.token, mobileTokenForms(keepToken)) : undefined,
  ));
}
