import assert from "node:assert/strict";
import test from "node:test";
import { AI_MESSAGES, DEFAULT_GLOBAL_DAILY_LIMIT, RIDER_AI_DAILY_LIMITS, decideRiderAiQuota, globalDailyLimit } from "./riderAiQuota";

const base = { kind: "mechanic_chat" as const, emailVerified: true, accountCount: 0, globalCount: 0, globalLimit: 100 };

test("a verified rider under every limit may ask Rocky", () => {
  assert.deepEqual(decideRiderAiQuota(base), { ok: true });
  assert.deepEqual(decideRiderAiQuota({ ...base, accountCount: RIDER_AI_DAILY_LIMITS.mechanic_chat - 1, globalCount: 99 }), { ok: true });
});

test("an unverified account can't use paid AI features", () => {
  assert.deepEqual(decideRiderAiQuota({ ...base, emailVerified: false }), { ok: false, status: 403, error: AI_MESSAGES.unverified });
});

test("each feature has its own daily limit per account", () => {
  assert.equal(decideRiderAiQuota({ ...base, accountCount: RIDER_AI_DAILY_LIMITS.mechanic_chat }).ok, false);
  const plan = { ...base, kind: "training_plan" as const };
  assert.equal(decideRiderAiQuota({ ...plan, accountCount: RIDER_AI_DAILY_LIMITS.training_plan - 1 }).ok, true);
  assert.deepEqual(decideRiderAiQuota({ ...plan, accountCount: RIDER_AI_DAILY_LIMITS.training_plan }), { ok: false, status: 429, error: AI_MESSAGES.account });
});

test("the platform-wide daily limit stops everyone", () => {
  assert.deepEqual(decideRiderAiQuota({ ...base, globalCount: 100 }), { ok: false, status: 503, error: AI_MESSAGES.global });
});

test("RIDER_AI_DAILY_GLOBAL_LIMIT overrides the platform limit only with a positive whole number", () => {
  assert.equal(globalDailyLimit({}), DEFAULT_GLOBAL_DAILY_LIMIT);
  assert.equal(globalDailyLimit({ RIDER_AI_DAILY_GLOBAL_LIMIT: "500" }), 500);
  assert.equal(globalDailyLimit({ RIDER_AI_DAILY_GLOBAL_LIMIT: "0" }), DEFAULT_GLOBAL_DAILY_LIMIT);
  assert.equal(globalDailyLimit({ RIDER_AI_DAILY_GLOBAL_LIMIT: "lots" }), DEFAULT_GLOBAL_DAILY_LIMIT);
});
