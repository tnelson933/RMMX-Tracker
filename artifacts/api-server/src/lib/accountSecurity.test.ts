import assert from "node:assert/strict";
import test from "node:test";
import { secretForms, storedSecret } from "./accountSecurity";
import { MOBILE_TOKEN_IDLE_DAYS, mobileTokenExpired, mobileTokenForms, storedMobileToken } from "./riderMobileTokens";

const DAY = 24 * 60 * 60 * 1000;

test("secrets are stored as a digest and found in either form", () => {
  const stored = storedSecret("abc");
  assert.match(stored, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(secretForms("abc"), [stored, "abc"]);
  // Presenting the stored digest itself is not a credential.
  assert.deepEqual(secretForms(stored), []);
});

test("rider tokens: digest form, and the digest can't be presented as a token", () => {
  assert.equal(storedMobileToken("t"), storedSecret("t"));
  assert.deepEqual(mobileTokenForms("t"), [storedMobileToken("t"), "t"]);
});

test("rider tokens expire after the idle period, counted from last use", () => {
  const now = Date.UTC(2026, 11, 8);
  const created = new Date(now - 400 * DAY);
  assert.equal(mobileTokenExpired({ lastUsedAt: new Date(now - 10 * DAY), createdAt: created }, now), false);
  assert.equal(mobileTokenExpired({ lastUsedAt: new Date(now - (MOBILE_TOKEN_IDLE_DAYS + 1) * DAY), createdAt: created }, now), true);
  assert.equal(mobileTokenExpired({ lastUsedAt: null, createdAt: new Date(now - 5 * DAY) }, now), false);
  assert.equal(mobileTokenExpired({ lastUsedAt: null, createdAt: created }, now), true);
});
