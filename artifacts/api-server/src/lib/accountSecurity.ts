/**
 * Organizer account hygiene (audit S-11): secrets stored as digests, a fresh
 * session id on sign-in, and everything else signed out when a password is set.
 *
 * Password setup links and offline sync tokens are stored as "sha256:<hex>".
 * Rows made before this change are still plaintext and are found by either form
 * (setup links expire within days; a plaintext sync token is rewritten as a
 * digest the first time it's used), so nobody is signed out by the deploy.
 */
import { createHash } from "node:crypto";
import type { Request } from "express";
import { pool } from "@workspace/db";

const STORED_PREFIX = "sha256:";

export function storedSecret(token: string): string {
  return STORED_PREFIX + createHash("sha256").update(token, "utf8").digest("hex");
}

/** Both forms a presented token can have in a table; a digest itself is never accepted as a token. */
export function secretForms(token: string): string[] {
  return token.startsWith(STORED_PREFIX) ? [] : [storedSecret(token), token];
}

/** Give the request a new session id (no session fixation), keeping nothing from the old one. */
export function regenerateSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
}

/** Sign an organizer out everywhere except (optionally) the given session. */
export async function endUserSessions(userId: number, keepSessionId?: string): Promise<void> {
  await pool.query(
    "DELETE FROM session WHERE sess->>'userId' = $1 AND sid <> $2",
    [String(userId), keepSessionId ?? ""],
  );
}

/** Sign a rider account's web sessions out everywhere except (optionally) the given session. */
export async function endRiderSessions(riderAccountId: number, keepSessionId?: string): Promise<void> {
  await pool.query(
    "DELETE FROM session WHERE sess->>'riderAccountId' = $1 AND sid <> $2",
    [String(riderAccountId), keepSessionId ?? ""],
  );
}
