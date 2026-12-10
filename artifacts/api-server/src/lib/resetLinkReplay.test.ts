/**
 * Security regression (one-time link replay): an organizer setup/reset link and
 * a rider password-reset link each work exactly once, even when the same link
 * is sent many times at the same moment, and a rider link sent before a newer
 * one or before a password change stops working.
 * Needs DATABASE_URL (local or CI database). Organizer rows use ids
 * 993100-993199; rider accounts use emails ending in @reset-replay.test.
 * Outgoing email is captured in memory; nothing leaves the machine.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import session from "express-session";
import bcrypt from "bcryptjs";
import { pool } from "@workspace/db";

const mail: { to: string; subject: string; html: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init?: any) => {
  if (String(url).startsWith("https://api.resend.com/")) {
    mail.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response("{}", { status: 200 });
  }
  return realFetch(url, init);
}) as typeof fetch;
process.env.RESEND_API_KEY = "test-capture";

const { storedSecret } = await import("./accountSecurity");
const { default: authRouter } = await import("../routes/auth");
const { default: riderPortalRouter } = await import("../routes/rider-portal");

const ORG = 993100;
const RIDER_DOMAIN = "@reset-replay.test";

async function cleanup() {
  await pool.query("DELETE FROM password_setup_tokens WHERE user_id BETWEEN $1 AND $2", [ORG, ORG + 99]);
  await pool.query("DELETE FROM users WHERE id BETWEEN $1 AND $2", [ORG, ORG + 99]);
  await pool.query("DELETE FROM clubs WHERE id BETWEEN $1 AND $2", [ORG, ORG + 99]);
  await pool.query("DELETE FROM rider_mobile_tokens WHERE rider_account_id IN (SELECT id FROM rider_accounts WHERE email LIKE $1)", [`%${RIDER_DOMAIN}`]).catch(() => {});
  await pool.query("DELETE FROM rider_accounts WHERE email LIKE $1", [`%${RIDER_DOMAIN}`]);
}
await cleanup();
// The running app's session store (connect-pg-simple, createTableIfMissing) makes
// this table at startup; password changes end other sessions in it. A fresh CI
// database has never run the app, so make it the same way here.
await pool.query(`CREATE TABLE IF NOT EXISTS "session" (
  "sid" varchar NOT NULL COLLATE "default" PRIMARY KEY,
  "sess" json NOT NULL,
  "expire" timestamp(6) NOT NULL
)`);

const app = express();
app.use(express.json());
app.use(session({ secret: crypto.randomBytes(16).toString("hex"), resave: false, saveUninitialized: false }));
app.use(authRouter);
app.use(riderPortalRouter);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(async () => { server.close(); await cleanup(); await pool.end(); globalThis.fetch = realFetch; });

const post = (path: string, body: unknown) =>
  realFetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const resetTokenFor = (email: string) => {
  const m = [...mail].reverse().find(x => x.to === email && /Reset your/.test(x.subject));
  return m?.html.match(/token=([0-9a-f]{64})/)?.[1];
};

test("organizer setup link: 10 simultaneous uses set the password once", async () => {
  await pool.query("INSERT INTO clubs (id, name, state) VALUES ($1, 'Replay club', 'UT')", [ORG]);
  await pool.query("INSERT INTO users (id, email, name, role, club_id) VALUES ($1, $2, 'Replay', 'club_organizer', $1)", [ORG, `org${ORG}@example.test`]);
  const token = crypto.randomBytes(32).toString("hex");
  await pool.query(
    "INSERT INTO password_setup_tokens (user_id, token, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
    [ORG, storedSecret(token)],
  );
  const statuses = await Promise.all(
    Array.from({ length: 10 }, (_, i) => post("/auth/complete-setup", { token, password: `Replay-${i}-password` }).then(r => r.status)),
  );
  assert.equal(statuses.filter(s => s === 200).length, 1, `statuses: ${statuses}`);
  assert.equal(statuses.filter(s => s === 400).length, 9);
  // The password that won is the only one that signs in.
  const { rows } = await pool.query("SELECT password_hash FROM users WHERE id = $1", [ORG]);
  const matches = await Promise.all(Array.from({ length: 10 }, (_, i) => bcrypt.compare(`Replay-${i}-password`, rows[0].password_hash)));
  assert.equal(matches.filter(Boolean).length, 1);
  assert.equal((await post("/auth/complete-setup", { token, password: "Later-replay-pw" })).status, 400, "replay after use");
});

test("organizer setup link: an expired link is refused", async () => {
  const token = crypto.randomBytes(32).toString("hex");
  await pool.query(
    "INSERT INTO password_setup_tokens (user_id, token, expires_at) VALUES ($1, $2, now() - interval '1 minute')",
    [ORG, storedSecret(token)],
  );
  assert.equal((await post("/auth/complete-setup", { token, password: "Expired-link-pw" })).status, 400);
});

async function riderWithResetLink(tag: string) {
  const email = `${tag}-${Date.now()}${RIDER_DOMAIN}`;
  assert.equal((await post("/rider/auth/register", { email, password: "Synthetic-pass-1", firstName: "Replay", lastName: "Rider" })).status, 200);
  assert.equal((await post("/rider/auth/forgot-password", { email })).status, 200);
  const token = resetTokenFor(email);
  assert.ok(token, "reset email captured");
  return { email, token: token! };
}

test("rider reset link: 10 simultaneous uses reset the password once", async () => {
  const { token } = await riderWithResetLink("race");
  const statuses = await Promise.all(
    Array.from({ length: 10 }, (_, i) => post("/rider/auth/reset-password", { token, password: `Rider-${i}-password` }).then(r => r.status)),
  );
  assert.equal(statuses.filter(s => s === 200).length, 1, `statuses: ${statuses}`);
  assert.equal((await post("/rider/auth/reset-password", { token, password: "Later-replay-pw" })).status, 400, "replay after use");
});

test("rider reset link: a link from before a password change stops working", async () => {
  const { email, token } = await riderWithResetLink("change");
  // Sign in and change the password the normal way.
  const login = await post("/rider/auth/login", { email, password: "Synthetic-pass-1" });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const change = await realFetch(base + "/rider/auth/change-password", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ currentPassword: "Synthetic-pass-1", newPassword: "Changed-pass-22" }),
  });
  assert.equal(change.status, 200);
  assert.equal((await post("/rider/auth/reset-password", { token, password: "Stale-link-pw" })).status, 400);
});
