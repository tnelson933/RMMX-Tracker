#!/usr/bin/env node
// Publish an over-the-air update to riders' phones, safely.
//
//   pnpm --filter @workspace/rider-app run publish:update -- "What changed"
//   (or: node scripts/publish-update.mjs "What changed" [--channel preview] [--dry-run])
//
// Why this exists: an update's server address is baked in from the publishing
// computer's environment. On 2026-11-04 an emulator address from .env.local went
// out in a production update and broke login for everyone. This script:
//   1. refuses to run while any .env* file in this folder sets EXPO_PUBLIC_API_URL
//      (Expo loads it even when the shell doesn't);
//   2. builds with a clean environment: EXPO_PUBLIC_API_URL removed,
//      EXPO_PUBLIC_DOMAIN=www.rmroost.com, and the bundler cache cleared;
//   3. scans the iOS and Android bundles and stops if either contains a test
//      address (localhost, 127.0.0.1, 10.0.2.2, a LAN address) or lacks
//      www.rmroost.com;
//   4. only then runs `eas update` from those exact bundles, and removes dist/.
//
// Update versions (runtime versions) are the native-code fingerprint
// (app.json runtimeVersion.policy = "fingerprint"), not the store version, so
// one update reaches every store build with the same native code (1.0.27,
// 1.0.28 … as long as only JavaScript changed). Before publishing, this script
// compares this computer's fingerprint with the latest store build's for each
// platform and stops if they differ: either native code changed (a new store
// build is needed for it) or EAS computed it differently (the update would
// reach nobody). --allow-new-runtime publishes anyway.
//
// Older store builds (1.0.26 and earlier) use the app version as their update
// version. LEGACY_RUNTIMES lists them with the fingerprint of their native
// code; while this code still has that fingerprint, the same bundles are
// published to them too (app.config.js RM_RUNTIME_OVERRIDE).
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOMAIN = "www.rmroost.com";
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const dryRun = args.includes("--dry-run") ? (args.splice(args.indexOf("--dry-run"), 1), true) : false;
const allowNewRuntime = args.includes("--allow-new-runtime") ? (args.splice(args.indexOf("--allow-new-runtime"), 1), true) : false;

/** Store builds from before fingerprint update versions, and their native-code fingerprints. */
const LEGACY_RUNTIMES = [
  // iOS build 15 and Android code 31 (2026-11-30). The hashes are this native code's
  // fingerprints with the fingerprint policy and app.config.js in place (commit after
  // cc7be218); EAS's own fingerprint of build 15 (554c8c82…, appVersion policy) matches
  // this computer's for that config, so local and EAS fingerprints agree.
  { runtime: "1.0.26", ios: "1d27cb9a4ef0e2204b42fade48c08c6a6f4e1086", android: "5a65681f0c8489d805137394fc1a23ef1d0739b1" },
];
const channel = flag("--channel") ?? "production";
const message = args.join(" ").trim();

const fail = (msg) => { console.error(`\n✖ ${msg}\n`); process.exit(1); };
if (!message && !dryRun) fail('Say what changed: node scripts/publish-update.mjs "Fix the Go Live card"');

// 1. No .env file may point the app somewhere else.
for (const f of readdirSync(appDir).filter((n) => n.startsWith(".env"))) {
  const text = readFileSync(path.join(appDir, f), "utf8");
  if (/^\s*EXPO_PUBLIC_API_URL\s*=/m.test(text)) {
    fail(`${f} sets EXPO_PUBLIC_API_URL (a test server). Move it aside first:\n  Rename-Item ${f} ${f}.testing-bak`);
  }
}

// 2. Clean build.
const env = { ...process.env, EXPO_PUBLIC_DOMAIN: DOMAIN, NODE_ENV: "production" };
delete env.EXPO_PUBLIC_API_URL;
const dist = path.join(appDir, "dist");
rmSync(dist, { recursive: true, force: true });
// Windows needs the shell to find npx.cmd, and the shell splits arguments on
// spaces: quote each one (the update message has spaces).
const quote = (a) => (/^[\w@./:=-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`);
const run = (cmd, cmdArgs) => {
  const win = process.platform === "win32";
  const r = win
    ? spawnSync([cmd, ...cmdArgs].map(quote).join(" "), { cwd: appDir, env, stdio: "inherit", shell: true })
    : spawnSync(cmd, cmdArgs, { cwd: appDir, env, stdio: "inherit" });
  if (r.status !== 0) fail(`${cmd} ${cmdArgs[0]} failed (exit ${r.status}).`);
};
console.log(`Building the update for ${DOMAIN}…`);
run("npx", ["expo", "export", "--platform", "all", "--output-dir", "dist", "--clear"]);

// 3. Check both bundles.
const bundles = [];
const walk = (d) => { for (const n of readdirSync(d)) { const p = path.join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.(hbc|js)$/.test(n) && !n.endsWith(".map")) bundles.push(p); } };
walk(path.join(dist, "_expo", "static", "js"));
const native = bundles.filter((b) => /[\\/](ios|android)[\\/]/.test(b));
if (native.length < 2) fail("Expected an iOS and an Android bundle in dist/_expo/static/js.");
const BAD = [/10\.0\.2\.2/, /\blocalhost:\d/, /127\.0\.0\.1/, /http:\/\/192\.168\./, /\.localhost:\d/];
for (const b of native) {
  // Library defaults that are in every bundle and never used to reach our API:
  // React Native's dev server (Libraries/Core/Devtools/getDevServer.js) and Expo
  // Router's web-preview origin (expo-router/build/head/url.js). Any OTHER local
  // address still stops the publish.
  const LIBRARY_DEFAULTS = ["http://localhost:8081", "http://localhost:3000"];
  let text = readFileSync(b).toString("latin1");
  for (const known of LIBRARY_DEFAULTS) text = text.split(known).join("");
  const bad = BAD.find((re) => re.test(text));
  if (bad) fail(`${path.relative(appDir, b)} contains a test address (${bad}). Nothing was published.`);
  if (!text.includes(DOMAIN)) fail(`${path.relative(appDir, b)} doesn't contain ${DOMAIN}. Nothing was published.`);
}
console.log(`✔ Bundles checked: ${native.length} native bundles point at ${DOMAIN} and contain no test addresses.`);

// 4. Which phones will get it: compare fingerprints with the latest store builds.
const capture = (cmd, cmdArgs) => {
  const win = process.platform === "win32";
  const r = win
    ? spawnSync([cmd, ...cmdArgs].map(quote).join(" "), { cwd: appDir, env, encoding: "utf8", shell: true, maxBuffer: 64 * 1024 * 1024 })
    : spawnSync(cmd, cmdArgs, { cwd: appDir, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) fail(`${cmd} ${cmdArgs.slice(0, 2).join(" ")} failed (exit ${r.status}).\n${(r.stderr ?? "").slice(-800)}`);
  return r.stdout;
};
const jsonOf = (text) => JSON.parse(text.slice(Math.min(...["{", "["].map((c) => text.indexOf(c)).filter((i) => i >= 0))));
const fingerprint = {};
for (const platform of ["ios", "android"]) {
  fingerprint[platform] = jsonOf(capture("npx", ["expo-updates", "fingerprint:generate", "--platform", platform])).hash;
}
const isFingerprint = (rv) => typeof rv === "string" && /^[0-9a-f]{40}$/.test(rv);
const problems = [];
for (const platform of ["ios", "android"]) {
  const builds = jsonOf(capture("npx", ["eas", "build:list", "--platform", platform, "--build-profile", channel, "--status", "finished", "--limit", "1", "--json", "--non-interactive"]));
  const latest = builds[0];
  const rv = latest?.runtime?.version ?? latest?.runtimeVersion;
  const label = latest ? `${platform} ${latest.appVersion} (${latest.appBuildVersion})` : platform;
  if (!isFingerprint(rv)) { console.log(`  ${label}: an older store build (update version ${rv ?? latest?.appVersion ?? "?"}), reached through LEGACY_RUNTIMES.`); continue; }
  if (rv === fingerprint[platform]) console.log(`✔ ${label} matches this code's fingerprint: its phones get this update.`);
  else problems.push(`${label} has fingerprint ${rv.slice(0, 10)}…, this code has ${fingerprint[platform].slice(0, 10)}…`);
}
if (problems.length && !allowNewRuntime) {
  fail(`The native code differs from the latest store build, so this update would reach none of its phones:\n  ${problems.join("\n  ")}\n` +
    "Native code changed (an Expo module, permission, plugin or SDK)? Make a store build first. " +
    "If nothing native changed, EAS and this computer disagree: compare `npx expo-updates fingerprint:generate` with the build. " +
    "--allow-new-runtime publishes anyway.");
}
const legacy = LEGACY_RUNTIMES.filter((l) => l.ios === fingerprint.ios && l.android === fingerprint.android);
for (const l of LEGACY_RUNTIMES.filter((x) => !legacy.includes(x))) {
  console.log(`  Phones on store build ${l.runtime} won't get this update: the native code changed since that build. They need the store update.`);
}

// 5. Publish exactly what was checked.
if (dryRun) {
  console.log(`Dry run: not publishing. Would publish to fingerprints ios ${fingerprint.ios.slice(0, 10)}…, android ${fingerprint.android.slice(0, 10)}…` +
    (legacy.length ? ` and to store build ${legacy.map((l) => l.runtime).join(", ")}.` : ".") + " dist/ left in place for inspection.");
  process.exit(0);
}
// SDK 55+ requires --environment; the EAS environments share the channel names.
const publish = (extraEnv) => {
  const e = { ...env, ...extraEnv };
  const a = ["eas", "update", "--channel", channel, "--environment", channel, "--skip-bundler", "--input-dir", "dist", "--non-interactive", "--message", message];
  const r = process.platform === "win32"
    ? spawnSync(["npx", ...a].map(quote).join(" "), { cwd: appDir, env: e, stdio: "inherit", shell: true })
    : spawnSync("npx", a, { cwd: appDir, env: e, stdio: "inherit" });
  if (r.status !== 0) fail(`eas update failed (exit ${r.status}).`);
};
publish({});
for (const l of legacy) {
  console.log(`\nAlso publishing to phones on store build ${l.runtime}…`);
  publish({ RM_RUNTIME_OVERRIDE: l.runtime });
}
rmSync(dist, { recursive: true, force: true });
console.log(`\n✔ Published to the ${channel} channel. Phones get it on the next open (sometimes a second relaunch).`);
