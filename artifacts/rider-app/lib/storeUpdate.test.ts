// Run from scripts/: ./node_modules/.bin/tsx --test ../artifacts/rider-app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { decideStoreUpdate, isNewerVersion, marketUrl, parseVersionInfo, type RiderAppVersionInfo } from "./storeUpdate";

const IOS = "https://apps.apple.com/app/id6791718924";
const PLAY = "https://play.google.com/store/apps/details?id=com.rockymountain.riderapp";
const info = (ios: string | null, android: string | null, minimum: string | null = null): RiderAppVersionInfo => ({
  ios: { latest: ios, storeUrl: IOS }, android: { latest: android, storeUrl: PLAY }, minimum,
});

test("a newer store version offers an update, on that phone's store", () => {
  assert.deepEqual(decideStoreUpdate(info("1.0.26", null), "ios", "1.0.25", null), { kind: "optional", version: "1.0.26", storeUrl: IOS });
  assert.deepEqual(decideStoreUpdate(info(null, "1.0.26"), "android", "1.0.25", null), { kind: "optional", version: "1.0.26", storeUrl: PLAY });
  assert.deepEqual(decideStoreUpdate(info("1.0.26", null), "android", "1.0.25", null), { kind: "none" }, "Play doesn't have it yet");
});

test("no prompt when up to date, ahead (TestFlight), unknown, or on the web", () => {
  assert.deepEqual(decideStoreUpdate(info("1.0.25", "1.0.25"), "ios", "1.0.25", null), { kind: "none" });
  assert.deepEqual(decideStoreUpdate(info("1.0.25", "1.0.25"), "ios", "1.0.26", null), { kind: "none" });
  assert.deepEqual(decideStoreUpdate(info(null, null), "ios", "1.0.25", null), { kind: "none" });
  assert.deepEqual(decideStoreUpdate(null, "ios", "1.0.25", null), { kind: "none" });
  assert.deepEqual(decideStoreUpdate(info("1.0.26", "1.0.26"), "web", "1.0.25", null), { kind: "none" });
  assert.deepEqual(decideStoreUpdate(info("1.0.26", "1.0.26"), "ios", null, null), { kind: "none" }, "version unknown (dev)");
});

test("Not now hides that version only; the next one asks again", () => {
  assert.deepEqual(decideStoreUpdate(info("1.0.26", null), "ios", "1.0.25", "1.0.26"), { kind: "none" });
  assert.equal(decideStoreUpdate(info("1.0.27", null), "ios", "1.0.25", "1.0.26").kind, "optional");
});

test("below the minimum: must update, even after Not now, but only if the store has a fix", () => {
  assert.deepEqual(decideStoreUpdate(info("1.0.27", null, "1.0.26"), "ios", "1.0.25", "1.0.27"), { kind: "required", version: "1.0.27", storeUrl: IOS });
  assert.equal(decideStoreUpdate(info("1.0.27", null, "1.0.26"), "ios", "1.0.26", null).kind, "optional", "at the minimum: optional");
  assert.equal(decideStoreUpdate(info("1.0.25", null, "1.0.26"), "ios", "1.0.24", null).kind, "optional", "store older than minimum: never block");
  assert.deepEqual(decideStoreUpdate(info(null, null, "1.0.26"), "android", "1.0.20", null), { kind: "none" }, "nothing to install: no block");
});

test("server reply is checked before use", () => {
  assert.deepEqual(parseVersionInfo({ ios: { latest: "1.0.26", storeUrl: IOS }, android: { latest: null, storeUrl: PLAY }, minimum: null }), info("1.0.26", null));
  assert.deepEqual(parseVersionInfo({ ios: { latest: "soon", storeUrl: IOS }, android: { latest: "1.0.26", storeUrl: PLAY }, minimum: "x" }), info(null, "1.0.26"));
  assert.equal(parseVersionInfo({ ios: { latest: "1.0.26", storeUrl: "javascript:alert(1)" }, android: { latest: null, storeUrl: PLAY } }), null);
  assert.equal(parseVersionInfo(null), null);
  assert.equal(parseVersionInfo({ error: "x" }), null);
});

test("versions and store links", () => {
  assert.equal(isNewerVersion("1.0.26", "1.0.25"), true);
  assert.equal(isNewerVersion("1.1.0", "1.0.99"), true);
  assert.equal(isNewerVersion("1.0.9", "1.0.10"), false);
  assert.equal(marketUrl(PLAY), "market://details?id=com.rockymountain.riderapp");
  assert.equal(marketUrl(IOS), null);
});
