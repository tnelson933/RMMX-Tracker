import test from "node:test";
import assert from "node:assert/strict";
import { APP_STORE_URL, PLAY_STORE_URL, buildRiderAppVersion, cleanVersion, parseAppleLookup } from "./riderAppVersion";

test("Apple's listing gives the iPhone version once the app is public", () => {
  assert.equal(parseAppleLookup({ resultCount: 0, results: [] }), null, "not public yet");
  assert.deepEqual(parseAppleLookup({
    resultCount: 1,
    results: [{ bundleId: "com.rockymountain.riderapp", version: "1.0.26", trackViewUrl: "https://apps.apple.com/us/app/rm-roost/id6791718924?uo=4" }],
  }), { version: "1.0.26", url: "https://apps.apple.com/us/app/rm-roost/id6791718924" });
  assert.equal(parseAppleLookup({ results: [{ bundleId: "com.other.app", version: "9.9.9" }] }), null, "someone else's app");
  assert.equal(parseAppleLookup({ results: [{ bundleId: "com.rockymountain.riderapp", version: "beta" }] }), null);
  assert.deepEqual(parseAppleLookup({ results: [{ bundleId: "com.rockymountain.riderapp", version: "1.0.26", trackViewUrl: "https://evil.example/x" }] }),
    { version: "1.0.26", url: null }, "only Apple's own store links are passed on");
  assert.equal(parseAppleLookup("<html>"), null);
});

test("Android version and the must-update minimum come from settings", () => {
  const info = buildRiderAppVersion({ version: "1.0.26", url: null }, { RIDER_APP_ANDROID_VERSION: " 1.0.26 ", RIDER_APP_MIN_VERSION: "1.0.20" });
  assert.deepEqual(info, {
    ios: { latest: "1.0.26", storeUrl: APP_STORE_URL },
    android: { latest: "1.0.26", storeUrl: PLAY_STORE_URL },
    minimum: "1.0.20",
  });
});

test("nothing set and not listed: no version, so no prompt", () => {
  assert.deepEqual(buildRiderAppVersion(null, {}), {
    ios: { latest: null, storeUrl: APP_STORE_URL },
    android: { latest: null, storeUrl: PLAY_STORE_URL },
    minimum: null,
  });
});

test("a typo in a setting is ignored rather than prompting everyone", () => {
  assert.equal(cleanVersion("1.0"), null);
  assert.equal(cleanVersion("latest"), null);
  assert.equal(cleanVersion("v1.0.27"), "1.0.27");
  assert.equal(buildRiderAppVersion({ version: "1.0.26", url: null }, { RIDER_APP_IOS_VERSION: "1.0.27" }).ios.latest, "1.0.27", "override wins");
  assert.equal(buildRiderAppVersion({ version: "1.0.26", url: null }, { RIDER_APP_IOS_VERSION: "oops" }).ios.latest, "1.0.26");
});
