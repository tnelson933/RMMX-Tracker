/**
 * Practice countdown on the desktop: the race clock ends a timed practice when
 * its time is up (same rule as the website, lib/race-day-engine/src/practiceClock.ts).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-practice-clock-"));
process.env.SQLITE_FILE = path.join(dir, "test.db");

const { getDb } = await import("../db");
const { initDb } = await import("../db-init");
initDb();
const db = getDb();
const timing = await import("./timing");

after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("desktop race clock ends a timed practice at its countdown, and leaves untimed ones running", () => {
  const start = Date.now() - 90_000;
  db.prepare("INSERT INTO clubs (id, name) VALUES (1, 'Club')").run();
  const add = (name: string, durationMs: number | null) => Number(db.prepare(
    "INSERT INTO practice_sessions (club_id, name, status, started_at, duration_ms) VALUES (1, ?, 'active', ?, ?)",
  ).run(name, new Date(start).toISOString(), durationMs).lastInsertRowid);
  const timed = add("Timed", 60_000);
  const later = add("Later", 10 * 60_000);
  const open = add("Open", null);

  timing.tickRaceClock();

  const row = (id: number) => db.prepare("SELECT status, ended_at FROM practice_sessions WHERE id = ?").get(id) as { status: string; ended_at: string | null };
  assert.equal(row(timed).status, "ended");
  assert.equal(row(timed).ended_at, new Date(start + 60_000).toISOString());
  assert.equal(row(later).status, "active");
  assert.equal(row(open).status, "active");
});
