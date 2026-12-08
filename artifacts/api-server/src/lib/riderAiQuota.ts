/**
 * Limits on the rider app's paid AI features (Rocky coach chat, training plans,
 * maintenance plans). Every rider feature stays free; these limits only stop a
 * script or a stuck app from running up the AI bill.
 *
 * - The account's email must be verified (sign-up is free and unverified).
 * - Per account: a daily number of questions per feature (rider_ai_usage rows,
 *   written by recordRockyQuestion after each answer).
 * - Platform-wide: a daily number across all riders, so a flood of new accounts
 *   can't run costs up either. RIDER_AI_DAILY_GLOBAL_LIMIT overrides it.
 */
import { and, eq, gte, sql } from "drizzle-orm";
import { db, riderAccountsTable, riderAiUsageTable } from "@workspace/db";
import type { RockyKind } from "./rockyUsage";
import { logger } from "./logger";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Questions one account may ask per feature in 24 hours. Far above normal use. */
export const RIDER_AI_DAILY_LIMITS: Record<RockyKind, number> = {
  mechanic_chat: 100,
  training_plan: 10,
  maintenance_plan: 10,
};

/** All riders together, all features, per 24 hours. */
export const DEFAULT_GLOBAL_DAILY_LIMIT = 3000;

/** Training plans draw one picture per gym exercise; never more than this. */
export const MAX_TRAINING_PLAN_IMAGES = 8;

export function globalDailyLimit(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.RIDER_AI_DAILY_GLOBAL_LIMIT);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_GLOBAL_DAILY_LIMIT;
}

export type QuotaDecision =
  | { ok: true }
  | { ok: false; status: 403 | 429 | 503; error: string };

export const AI_MESSAGES = {
  unverified: "Confirm your email first: open the code we emailed you in the app, then try again.",
  account: "You've reached today's limit for this Rocky feature. Try again tomorrow.",
  global: "Rocky is very busy right now. Try again in a few hours.",
} as const;

/** The decision itself, kept pure for tests. */
export function decideRiderAiQuota(input: {
  kind: RockyKind;
  emailVerified: boolean;
  accountCount: number;
  globalCount: number;
  globalLimit: number;
}): QuotaDecision {
  if (!input.emailVerified) return { ok: false, status: 403, error: AI_MESSAGES.unverified };
  if (input.accountCount >= RIDER_AI_DAILY_LIMITS[input.kind]) return { ok: false, status: 429, error: AI_MESSAGES.account };
  if (input.globalCount >= input.globalLimit) return { ok: false, status: 503, error: AI_MESSAGES.global };
  return { ok: true };
}

/**
 * Express middleware for one AI feature. Runs after requireRiderAuth. Loosely
 * typed like requireRiderAuth so routes keep their inferred req.params types.
 */
export function riderAiQuota(kind: RockyKind) {
  return async (req: any, res: any, next: any) => {
    const riderAccountId = Number((req.session as any)?.riderAccountId);
    if (!Number.isInteger(riderAccountId) || riderAccountId <= 0) {
      return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
    }
    try {
      const since = new Date(Date.now() - DAY_MS);
      const [[account], [mine], [all]] = await Promise.all([
        db.select({ verifiedAt: riderAccountsTable.emailVerifiedAt })
          .from(riderAccountsTable).where(eq(riderAccountsTable.id, riderAccountId)),
        db.select({ n: sql<number>`count(*)::int` }).from(riderAiUsageTable).where(and(
          eq(riderAiUsageTable.riderAccountId, riderAccountId),
          eq(riderAiUsageTable.kind, kind),
          gte(riderAiUsageTable.createdAt, since),
        )),
        db.select({ n: sql<number>`count(*)::int` }).from(riderAiUsageTable)
          .where(gte(riderAiUsageTable.createdAt, since)),
      ]);
      if (!account) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
      const globalLimit = globalDailyLimit();
      const decision = decideRiderAiQuota({
        kind,
        emailVerified: account.verifiedAt != null,
        accountCount: Number(mine?.n ?? 0),
        globalCount: Number(all?.n ?? 0),
        globalLimit,
      });
      if (!decision.ok) {
        if (decision.status === 503) logger.warn({ kind, globalLimit }, "Rider AI daily platform limit reached");
        else if (decision.status === 429) logger.info({ kind, riderAccountId }, "Rider AI daily account limit reached");
        return res.status(decision.status).json({ error: decision.error });
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}
