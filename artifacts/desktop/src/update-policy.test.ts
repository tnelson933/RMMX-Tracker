import test from "node:test";
import assert from "node:assert/strict";
import { isNewerVersion, macDownloadUrl, macUpdateUrl, parseMacUpdateInfo, updateFeedUrl } from "./update-policy";

test("only a strictly higher version counts as an update", () => {
  assert.equal(isNewerVersion("1.0.135", "1.0.134"), true);
  assert.equal(isNewerVersion("1.0.134", "1.0.134"), false);
  assert.equal(isNewerVersion("1.0.99", "1.0.134"), false);
  assert.equal(isNewerVersion("1.1.0", "1.0.999"), true);
  assert.equal(isNewerVersion("2.0.0", "1.9.9"), true);
  assert.equal(isNewerVersion("v1.0.140", "1.0.134"), true);
  assert.equal(isNewerVersion("garbage", "1.0.134"), false);
  assert.equal(isNewerVersion("1.0.140", ""), false);
});

test("feed URLs follow the app's cloud URL", () => {
  assert.equal(updateFeedUrl("https://www.rmroost.com/", "desktop"), "https://www.rmroost.com/api/updates/desktop");
  assert.equal(updateFeedUrl(" http://127.0.0.1:8080 ", "connector"), "http://127.0.0.1:8080/api/updates/connector");
  assert.equal(macUpdateUrl("https://www.rmroost.com", "desktop"), "https://www.rmroost.com/api/updates/desktop/mac");
});

test("mac download picks this Mac's chip, falls back to the other build", () => {
  const info = { version: "1.0.140", macArm: "https://g/arm.dmg", macX64: "https://g/x64.dmg" };
  assert.equal(macDownloadUrl(info, "arm64"), "https://g/arm.dmg");
  assert.equal(macDownloadUrl(info, "x64"), "https://g/x64.dmg");
  assert.equal(macDownloadUrl({ ...info, macArm: null }, "arm64"), "https://g/x64.dmg");
  assert.equal(macDownloadUrl({ version: "1", macArm: null, macX64: null }, "arm64"), null);
});

test("mac info is validated; only https links are opened", () => {
  assert.deepEqual(parseMacUpdateInfo({ version: "1.0.140", tag: "desktop-v1.0.140", macArm: "https://g/a.dmg", macX64: "file:///etc/passwd" }),
    { version: "1.0.140", macArm: "https://g/a.dmg", macX64: null });
  assert.equal(parseMacUpdateInfo({ error: "No update available" }), null);
  assert.equal(parseMacUpdateInfo(null), null);
  assert.equal(parseMacUpdateInfo({ version: "soon" }), null);
});
