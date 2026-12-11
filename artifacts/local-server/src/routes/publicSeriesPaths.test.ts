/**
 * The desktop's public series routes answer numeric ids only. Other paths, such
 * as /public/series/states (the leaderboard's state filter), fall through to the
 * cloud pass-through like /public/series does, instead of a "couldn't be found" 404.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-public-series-"));
process.env.SQLITE_FILE = path.join(dir, "test.db");

const { getDb } = await import("../db");
const { initDb } = await import("../db-init");
initDb();
const db = getDb();
const { default: seriesRouter } = await import("./series");

const app = express();
app.use(express.json());
app.use(seriesRouter);
// Stands in for the cloud pass-through mounted after every local router.
app.use((req, res) => res.status(299).json({ passedThrough: req.path }));
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

after(() => {
  server.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

db.prepare("INSERT INTO clubs (id, name, state) VALUES (1, 'Club', 'UT')").run();
db.prepare("INSERT INTO series (id, club_id, name, classes, event_ids) VALUES (7, 1, 'Desert Series', '[\"Pro\"]', '[]')").run();

test("/public/series/states is passed to the cloud, not read as a series id", async () => {
  const r = await fetch(`${base}/public/series/states`);
  assert.equal(r.status, 299);
  assert.deepEqual(await r.json(), { passedThrough: "/public/series/states" });
});

test("non-numeric standings path is passed to the cloud too", async () => {
  const r = await fetch(`${base}/public/series/states/standings`);
  assert.equal(r.status, 299);
});

test("a numeric series id is still answered offline", async () => {
  const r = await fetch(`${base}/public/series/7`);
  assert.equal(r.status, 200);
  const body = (await r.json()) as { name: string };
  assert.equal(body.name, "Desert Series");
  const s = await fetch(`${base}/public/series/7/standings`);
  assert.equal(s.status, 200);
});

test("an unknown numeric id is still a local 404", async () => {
  const r = await fetch(`${base}/public/series/999`);
  assert.equal(r.status, 404);
});
