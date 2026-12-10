/**
 * Security regression (guesses sent all at once): the sign-in and pairing
 * limits count every attempt, not every finished request, so 40 guesses sent
 * at the same moment can't get past a limit of 10 (or 20 for pairing codes).
 * A correct password still signs in and doesn't use up the address's allowance.
 * Needs DATABASE_URL (local or CI database). Rows use ids 993200-993299.
 */
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import session from "express-session";
import bcrypt from "bcryptjs";
import { pool } from "@workspace/db";
import { resetLoginThrottleForTests } from "./loginThrottle";

const { default: authRouter } = await import("../routes/auth");
const { default: connectorLaptopsRouter } = await import("../routes/connector-laptops");
const { default: handScannersRouter } = await import("../routes/hand-scanners");

const ID = 993200;
const EMAIL = `burst${ID}@example.test`;
const PASSWORD = "Burst-correct-pw";

async function cleanup() {
  await pool.query("DELETE FROM users WHERE id BETWEEN $1 AND $2", [ID, ID + 99]);
  await pool.query("DELETE FROM clubs WHERE id BETWEEN $1 AND $2", [ID, ID + 99]);
}
await cleanup();
await pool.query("INSERT INTO clubs (id, name, state) VALUES ($1, 'Burst club', 'UT')", [ID]);
await pool.query(
  "INSERT INTO users (id, email, name, role, club_id, password_hash) VALUES ($1, $2, 'Burst', 'club_organizer', $1, $3)",
  [ID, EMAIL, bcrypt.hashSync(PASSWORD, 4)],
);

const app = express();
app.use(express.json());
app.use(session({ secret: crypto.randomBytes(16).toString("hex"), resave: false, saveUninitialized: false }));
app.use(authRouter);
app.use(connectorLaptopsRouter);
app.use(handScannersRouter);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(async () => { server.close(); await cleanup(); await pool.end(); });
beforeEach(() => resetLoginThrottleForTests());

const post = (path: string, body: unknown) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(r => r.status);
const count = (statuses: number[], code: number) => statuses.filter(s => s === code).length;

test("40 wrong passwords sent at once: at most 10 are checked", async () => {
  const statuses = await Promise.all(Array.from({ length: 40 }, (_, i) => post("/auth/login", { email: EMAIL, password: `wrong-${i}` })));
  assert.ok(count(statuses, 401) <= 10, `checked ${count(statuses, 401)}: ${statuses}`);
  assert.equal(count(statuses, 401) + count(statuses, 429), 40);
});

test("40 guesses for an unknown email sent at once: at most 10 are checked", async () => {
  const statuses = await Promise.all(Array.from({ length: 40 }, (_, i) => post("/auth/login", { email: `nobody${ID}@example.test`, password: `wrong-${i}` })));
  assert.ok(count(statuses, 401) <= 10, `checked ${count(statuses, 401)}: ${statuses}`);
});

test("correct passwords keep working and don't use up the address's allowance", async () => {
  for (let i = 0; i < 60; i++) assert.equal(await post("/auth/login", { email: EMAIL, password: PASSWORD }), 200, `sign-in ${i + 1}`);
});

for (const path of ["/connector/pair", "/scanner/pair"]) {
  test(`${path}: 40 codes sent at once, at most 20 are checked`, async () => {
    const statuses = await Promise.all(Array.from({ length: 40 }, (_, i) => post(path, { code: String(100000 + i) })));
    assert.ok(count(statuses, 400) <= 20, `checked ${count(statuses, 400)}: ${statuses}`);
    assert.equal(count(statuses, 400) + count(statuses, 429), 40);
  });
}
