import test from "node:test";
import assert from "node:assert/strict";
import { absolutizeFeed, downloadBase, isWindowsFeed, parsePin, pickRelease, versionFromTag, type GithubRelease } from "./releaseFeed";

const rel = (tag: string, names: string[], extra: Partial<GithubRelease> = {}): GithubRelease => ({
  tag_name: tag, draft: false, prerelease: false,
  assets: names.map(name => ({ name, browser_download_url: `https://github.com/x/y/releases/download/${tag}/${name}` })),
  ...extra,
});

// GitHub lists newest first; RM Connect is often the repo's "latest".
const releases = [
  rel("connector-v1.0.27", ["RM-Connect-Setup.exe", "latest.yml"]),
  rel("desktop-v1.0.136", ["RM-Roost-arm64.dmg"]), // Windows build still uploading
  rel("desktop-v1.0.135", ["RM-Roost-Setup.exe", "RM-Roost-Setup.exe.blockmap", "latest.yml", "RM-Roost-arm64.dmg"]),
  rel("desktop-v1.0.134", ["RM-Roost-Setup.exe", "latest.yml"]),
  rel("connector-v1.0.26", ["RM-Connect-Setup.exe", "latest.yml"]),
];

test("each app only sees its own releases, newest one that has the feed file", () => {
  assert.equal(pickRelease(releases, "desktop-v", { kind: "newest" }, isWindowsFeed)?.tag_name, "desktop-v1.0.135");
  assert.equal(pickRelease(releases, "connector-v", { kind: "newest" }, isWindowsFeed)?.tag_name, "connector-v1.0.27");
  assert.equal(pickRelease(releases, "desktop-v", { kind: "newest" }, n => n.endsWith(".dmg"))?.tag_name, "desktop-v1.0.136");
});

test("drafts and prereleases are never offered", () => {
  const list = [rel("desktop-v2.0.0", ["latest.yml"], { draft: true }), rel("desktop-v1.9.0", ["latest.yml"], { prerelease: true }), ...releases];
  assert.equal(pickRelease(list, "desktop-v", { kind: "newest" }, isWindowsFeed)?.tag_name, "desktop-v1.0.135");
});

test("pause and pin", () => {
  assert.deepEqual(parsePin(undefined), { kind: "newest" });
  assert.deepEqual(parsePin("  "), { kind: "newest" });
  assert.deepEqual(parsePin("off"), { kind: "off" });
  assert.deepEqual(parsePin("PAUSED"), { kind: "off" });
  assert.equal(pickRelease(releases, "desktop-v", parsePin("off"), isWindowsFeed), null);
  assert.equal(pickRelease(releases, "desktop-v", parsePin("desktop-v1.0.134"), isWindowsFeed)?.tag_name, "desktop-v1.0.134");
  // A pin with the other app's tag (or a typo) offers nothing rather than the wrong app.
  assert.equal(pickRelease(releases, "desktop-v", parsePin("connector-v1.0.27"), isWindowsFeed), null);
  assert.equal(pickRelease(releases, "desktop-v", parsePin("desktop-v9.9.9"), isWindowsFeed), null);
});

test("feed file links point at the same release on GitHub; checksums untouched", () => {
  const yml = [
    "version: 1.0.135",
    "files:",
    "  - url: RM-Roost-Setup.exe",
    "    sha512: abc+/=",
    "    size: 123456",
    "path: RM-Roost-Setup.exe",
    "sha512: abc+/=",
    "releaseDate: '2026-12-01T10:00:00.000Z'",
    "",
  ].join("\n");
  const base = downloadBase("desktop-v1.0.135", "tnelson933/RMMX-Tracker");
  const out = absolutizeFeed(yml, base);
  assert.equal(out, yml
    .replace("  - url: RM-Roost-Setup.exe", "  - url: https://github.com/tnelson933/RMMX-Tracker/releases/download/desktop-v1.0.135/RM-Roost-Setup.exe")
    .replace("path: RM-Roost-Setup.exe", "path: https://github.com/tnelson933/RMMX-Tracker/releases/download/desktop-v1.0.135/RM-Roost-Setup.exe"));
});

test("quoted names, CRLF and already-absolute links", () => {
  const yml = "files:\r\n  - url: 'RM Connect Setup.exe'\r\n    size: 1\r\npath: https://example.com/x.exe\r\n";
  const out = absolutizeFeed(yml, "https://h/t");
  assert.equal(out, "files:\r\n  - url: https://h/t/RM%20Connect%20Setup.exe\r\n    size: 1\r\npath: https://example.com/x.exe\r\n");
});

test("the updater's old-blockmap guess lands on the previous release", () => {
  // electron-updater finds the installed version's blockmap by swapping the
  // version inside the new file URL; with the version only in the tag that is
  // the previous release's own blockmap.
  const newUrl = `${downloadBase("desktop-v1.0.135")}/RM-Roost-Setup.exe`;
  assert.equal(newUrl.replace(/1\.0\.135/g, "1.0.134"), `${downloadBase("desktop-v1.0.134")}/RM-Roost-Setup.exe`);
});

test("version from tag", () => {
  assert.equal(versionFromTag("desktop-v1.0.135", "desktop-v"), "1.0.135");
  assert.equal(versionFromTag("connector-v1.0.27", "connector-v"), "1.0.27");
});
