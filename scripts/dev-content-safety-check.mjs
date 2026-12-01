#!/usr/bin/env node
// Local check of rider reports, blocks and the super-admin review (LOCAL API only).
//   node scripts/dev-content-safety-check.mjs <riderId-with-published-results> [apiPort]
// Creates throwaway rider accounts (safety-*@local.test). Signs in as the local
// test super admin from .local-pg/e2e-credentials.txt. Never run against production.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));
const dbUrl = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost", "::1"].includes(dbUrl.hostname)) { console.error("Refusing: not a local DB"); process.exit(1); }
const riderId = Number(process.argv[2]);
if (!riderId) { console.error("Usage: node scripts/dev-content-safety-check.mjs <riderId> [apiPort]"); process.exit(1); }
const api = `http://127.0.0.1:${process.argv[3] ?? "8080"}/api`;

const credFile = [path.join(root, ".local-pg", "e2e-credentials.txt"), path.join(root, "..", "RM-Tracker", ".local-pg", "e2e-credentials.txt")].find(existsSync);
const creds = readFileSync(credFile, "utf8");
const adminEmail = creds.match(/SUPERADMIN_EMAIL=(\S+)/)?.[1];
const adminPw = creds.match(/SUPERADMIN_PASSWORD=(\S+)/)?.[1];

const { Client } = createRequire(path.join(root, "lib", "db", "package.json"))("pg");
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

const stamp = Date.now();
const pw = "LocalCheck-" + stamp;
let failures = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}`}`); if (!ok) failures++; };

async function register(email) {
  const r = await fetch(`${api}/rider/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: pw }) });
  const j = await r.json();
  if (!j.mobileToken) throw new Error(`register ${email}: ${r.status} ${JSON.stringify(j)}`);
  return j.mobileToken;
}
async function call(token, method, p, body) {
  const r = await fetch(api + p, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json };
}
async function adminSession() {
  const r = await fetch(`${api}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: adminEmail, password: adminPw }) });
  const cookie = (r.headers.getSetCookie?.() ?? []).map(c => c.split(";")[0]).join("; ");
  if (!r.ok || !cookie) throw new Error(`super admin login: ${r.status}`);
  return async (method, p, body) => {
    const res = await fetch(api + p, { method, headers: { Cookie: cookie, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let json = null; try { json = await res.json(); } catch {}
    return { status: res.status, json };
  };
}

const [before] = (await db.query("SELECT avatar_url, cover_url, profile_visibility FROM riders WHERE id = $1", [riderId])).rows;
try {
  const viewer = await register(`safety-viewer-${stamp}@local.test`);
  // Give the rider a photo so "remove photos" has something to remove.
  await db.query("UPDATE riders SET avatar_url = '/api/storage/objects/test-avatar.jpg', profile_visibility = 'public' WHERE id = $1", [riderId]);

  console.log("\n== reports");
  check("bad reason refused", (await call(viewer, "POST", `/rider/reports/${riderId}`, { kind: "profile", reason: "nope" })).status === 400);
  check("'Something else' needs details", (await call(viewer, "POST", `/rider/reports/${riderId}`, { kind: "photo", reason: "Something else" })).status === 400);
  check("unknown rider 404", (await call(viewer, "POST", `/rider/reports/999999999`, { kind: "profile", reason: "Spam or fake profile" })).status === 404);
  const rep = await call(viewer, "POST", `/rider/reports/${riderId}`, { kind: "photo", reason: "Inappropriate photo or video", details: "<b>test</b>" });
  check("photo report accepted", rep.status === 201 && rep.json?.reportId > 0, JSON.stringify(rep.json));
  const rep2 = await call(viewer, "POST", `/rider/reports/${riderId}`, { kind: "photo", reason: "Hateful or offensive" });
  check("second photo report accepted", rep2.status === 201);
  check("signed-out report refused", (await fetch(`${api}/rider/reports/${riderId}`, { method: "POST" })).status === 401);

  console.log("\n== blocks");
  check("follow before block", (await call(viewer, "POST", `/rider/follows/${riderId}`)).status === 201);
  check("block", (await call(viewer, "POST", `/rider/blocks/${riderId}`)).json?.blocked === true);
  check("block twice is fine", (await call(viewer, "POST", `/rider/blocks/${riderId}`)).status === 200);
  const list = await call(viewer, "GET", "/rider/blocks");
  check("blocked list has the rider", list.json?.riders?.some(r => r.id === riderId), JSON.stringify(list.json));
  const pub = await call(viewer, "GET", `/rider/riders/${riderId}/public`);
  check("profile says blocked, no photo/bio, can't follow",
    pub.status === 200 && pub.json?.blockedByMe === true && pub.json?.profile?.avatarUrl === null && pub.json?.profile?.bio === null && pub.json?.canFollow === false && pub.json?.following === false,
    JSON.stringify({ s: pub.status, b: pub.json?.blockedByMe, p: pub.json?.profile }));
  check("block removed the follow", !(await call(viewer, "GET", "/rider/follows")).json?.following?.some(f => f.riderId === riderId));
  check("can't re-follow while blocked", (await call(viewer, "POST", `/rider/follows/${riderId}`)).status === 409);
  const [{ first_name }] = (await db.query("SELECT first_name FROM riders WHERE id = $1", [riderId])).rows;
  const search = await call(viewer, "GET", `/rider/riders/search?q=${encodeURIComponent(first_name)}`);
  check("search hides the blocked rider", search.status === 200 && !search.json?.riders?.some(r => r.id === riderId));
  const live = await call(viewer, "GET", `/rider/live/${riderId}`);
  check("live video can't be watched", live.status === 200 && live.json?.canWatch === false && live.json?.watchTicket === null, JSON.stringify(live.json));
  const sugg = await call(viewer, "GET", "/rider/riders/suggested");
  check("suggestions skip the blocked rider", sugg.status === 200 && !JSON.stringify(sugg.json).includes(`"id":${riderId},`));
  check("unblock", (await call(viewer, "DELETE", `/rider/blocks/${riderId}`)).json?.blocked === false);
  const pub2 = await call(viewer, "GET", `/rider/riders/${riderId}/public`);
  check("profile back to normal after unblock", pub2.json?.blockedByMe === false && pub2.json?.canFollow === true, JSON.stringify(pub2.json?.blockedByMe));

  console.log("\n== super admin");
  check("rider token can't open admin reports", (await call(viewer, "GET", "/admin/content-reports")).status === 401);
  const admin = await adminSession();
  const open = await admin("GET", "/admin/content-reports");
  const mine = open.json?.open?.filter(r => r.riderId === riderId && r.kind === "photo") ?? [];
  check("admin sees the open reports", open.status === 200 && mine.length >= 2, JSON.stringify(open.json).slice(0, 200));
  check("admin sees the photo to judge", mine[0]?.avatarUrl?.includes("test-avatar"));
  check("bad action refused", (await admin("POST", `/admin/content-reports/${rep.json.reportId}/resolve`, { action: "ban" })).status === 400);
  const done = await admin("POST", `/admin/content-reports/${rep.json.reportId}/resolve`, { action: "remove_photos" });
  check("remove photos closes both reports", done.status === 200 && done.json?.closed >= 2, JSON.stringify(done.json));
  const [after] = (await db.query("SELECT avatar_url, cover_url FROM riders WHERE id = $1", [riderId])).rows;
  check("photos removed", after.avatar_url === null && after.cover_url === null);
  const end = await admin("POST", `/admin/content-reports/${rep.json.reportId}/resolve`, { action: "end_live" });
  check("ending a stream that isn't live says so", end.status === 200 && /wasn't live/.test(end.json?.note ?? ""), JSON.stringify(end.json));
  const left = (await admin("GET", "/admin/content-reports")).json;
  check("report moved to handled", !left.open.some(r => r.id === rep.json.reportId) && left.handled.some(r => r.id === rep.json.reportId));

  console.log("\n== organizers");
  const orgCreds = { email: creds.match(/email: (\S+)/)?.[1], password: creds.match(/password: (\S+)/)?.[1] };
  const lr = await fetch(`${api}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(orgCreds) });
  const orgCookie = (lr.headers.getSetCookie?.() ?? []).map(c => c.split(";")[0]).join("; ");
  const orgTry = await fetch(`${api}/admin/content-reports`, { headers: { Cookie: orgCookie } });
  check("club organizer can't open reports", lr.ok && orgTry.status === 403, `${lr.status} ${orgTry.status}`);
} finally {
  await db.query("UPDATE riders SET avatar_url = $1, cover_url = $2, profile_visibility = $3 WHERE id = $4",
    [before.avatar_url, before.cover_url, before.profile_visibility, riderId]);
  await db.query("DELETE FROM content_reports WHERE rider_id = $1 AND reporter_account_id IN (SELECT id FROM rider_accounts WHERE email LIKE 'safety-%@local.test')", [riderId]);
  await db.end();
}
console.log(failures ? `\n${failures} FAILED` : "\nAll content safety checks passed.");
process.exit(failures ? 1 : 0);
