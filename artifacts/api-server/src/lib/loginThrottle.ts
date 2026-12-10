import type { Request, Response } from "express";
import { clientAddress } from "./clientAddress";

// Limits password guessing on sign-in. Kept in memory: the API runs as a single
// instance, and a restart only resets the counters.
//
// Gentle on purpose, and scoped so a stranger can't lock a real organizer out:
//   - 10 wrong passwords for one account from one address in 5 minutes pauses
//     that account on that address only (someone else typing your email
//     elsewhere doesn't stop you);
//   - 100 for one account from anywhere is a backstop against wide guessing;
//   - 50 from one address (any accounts) slows sweeping many accounts.
// A correct password clears the account's counts.
const WINDOW_MS = 5 * 60_000;
const MAX_FAILURES_PER_ACCOUNT_AND_ADDRESS = 10;
const MAX_FAILURES_PER_ACCOUNT = 100;
const MAX_FAILURES_PER_ADDRESS = 50;


type Bucket = { failures: number[] };
const byAccount = new Map<string, Bucket>();
const byAccountAndAddress = new Map<string, Bucket>();
const byAddress = new Map<string, Bucket>();

function recent(bucket: Bucket | undefined, now: number): number[] {
  return bucket ? bucket.failures.filter((t) => now - t < WINDOW_MS) : [];
}

function accountKey(scope: string, email: unknown): string {
  return `${scope}:${String(email ?? "").toLowerCase().trim()}`;
}

/**
 * Sends 429 and returns true when this sign-in attempt must wait. Call before
 * checking the password. An attempt that may go ahead is counted as a failure
 * right away, before the (slow) password check, so many attempts sent at the
 * same moment can't all slip past the limit; a correct password takes it back
 * (clearFailedLogins).
 */
export function rejectIfThrottled(req: Request, res: Response, scope: string, email: unknown): boolean {
  const now = Date.now();
  const account = accountKey(scope, email);
  const address = clientAddress(req);
  const checks: Array<[number[], number]> = [
    [recent(byAccountAndAddress.get(`${account}@${address}`), now), MAX_FAILURES_PER_ACCOUNT_AND_ADDRESS],
    [recent(byAccount.get(account), now), MAX_FAILURES_PER_ACCOUNT],
    [recent(byAddress.get(address), now), MAX_FAILURES_PER_ADDRESS],
  ];
  const blocked = checks.find(([failures, max]) => failures.length >= max)?.[0];
  if (!blocked) {
    recordAttempt(account, address, now);
    return false;
  }

  const retryMs = WINDOW_MS - (now - blocked[0]);
  const minutes = Math.max(1, Math.ceil(retryMs / 60_000));
  res.setHeader("Retry-After", String(Math.ceil(retryMs / 1000)));
  res.status(429).json({
    error: `Too many wrong passwords in a row. Wait ${minutes} minute${minutes === 1 ? "" : "s"} and try again, or use "Forgot your password?" to reset it.`,
  });
  return true;
}

function recordAttempt(account: string, address: string, now: number): void {
  for (const [map, key] of [[byAccountAndAddress, `${account}@${address}`], [byAccount, account], [byAddress, address]] as const) {
    const failures = recent(map.get(key), now);
    failures.push(now);
    map.set(key, { failures });
  }
}

/**
 * A correct password: clears the account's counts and takes back the attempt
 * this request reserved against its address.
 */
export function clearFailedLogins(req: Pick<Request, "ip" | "headers">, scope: string, email: unknown): void {
  const account = accountKey(scope, email);
  byAccount.delete(account);
  for (const key of byAccountAndAddress.keys()) if (key.startsWith(`${account}@`)) byAccountAndAddress.delete(key);
  const address = clientAddress(req);
  const bucket = byAddress.get(address);
  if (bucket?.failures.length) bucket.failures.pop();
}

/** Test helper: forget every count. */
export function resetLoginThrottleForTests(): void {
  byAccount.clear();
  byAccountAndAddress.clear();
  byAddress.clear();
}

// Drop expired entries so the maps don't grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const map of [byAccount, byAccountAndAddress, byAddress]) {
    for (const [key, bucket] of map) {
      if (recent(bucket, now).length === 0) map.delete(key);
    }
  }
}, WINDOW_MS).unref();
