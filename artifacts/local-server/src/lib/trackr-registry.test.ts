/**
 * The offline RM TrackR registry on a real SQLite file built by initDb().
 * better-sqlite3 is built for Electron here, so run with Electron as Node
 * (see scripts/test-local-server.mjs).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-registry-"));
process.env.SQLITE_FILE = path.join(dir, "test.db");

const { getDb } = await import("../db");
const { initDb } = await import("../db-init");
initDb();
const db = getDb();
const lib = await import("./trackr-registry");

after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("before the first sync: RM TrackR reads and numbers are refused with a sync message; passive reads pass", () => {
  assert.equal(lib.registryDownloaded(db), false);
  const r = lib.gateTrackrRead(db, { tag: "1a2b3c", machineId: "0F2A11" });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.message, lib.REGISTRY_NOT_DOWNLOADED);
  assert.equal(lib.trackrFieldProblem(db, "1a2b3c"), lib.REGISTRY_NOT_DOWNLOADED);
  assert.deepEqual(lib.gateTrackrRead(db, { tag: "E28011606000020866D0A1B2" }), { ok: true, trackr: false });
});

test("a pulled registry replaces the old one and enforces the same rules as the cloud", () => {
  lib.applyPulledRegistry(db, { transponders: ["OLD001"], readers: ["OLDREADER"] });
  lib.applyPulledRegistry(db, { transponders: ["1A2B3C", "bad!", "1a2b3d"], readers: [" 0f2a11 "] });
  assert.equal(lib.registryDownloaded(db), true);
  lib.clearRegistryAlerts();

  assert.deepEqual(lib.gateTrackrRead(db, { tag: "1a2b3c", machineId: "0F2A11", source: "f2000_tcp", where: "Finish" }), { ok: true, trackr: true });

  const tag = lib.gateTrackrRead(db, { tag: "9f9f9f", machineId: "0F2A11", where: "Finish" });
  assert.equal(!tag.ok && tag.status, 409);
  assert.equal(!tag.ok && tag.message, "Unregistered transponder 9f9f9f seen at Finish. It isn't timed.");

  // Replaced, not merged: the old reader is gone.
  const old = lib.gateTrackrRead(db, { tag: "1a2b3c", machineId: "OLDREADER" });
  assert.equal(!old.ok && old.status, 403);
  const none = lib.gateTrackrRead(db, { tag: "1a2b3c", source: "f2000_tcp", where: "Finish" });
  assert.equal(!none.ok && none.status, 403);

  const alerts = lib.registryAlerts();
  assert.equal(alerts[0].kind, "reader");
  assert.ok(alerts.some((a) => a.kind === "transponder" && a.key === "9f9f9f"));

  assert.equal(lib.trackrFieldProblem(db, "1A2B3D"), null);
  assert.match(lib.trackrFieldProblem(db, "old001")!, /isn't a registered RM TrackR/);
  assert.equal(lib.trackrFieldProblem(db, " "), null);
});

test("a cloud without the registry (older server) leaves the local copy alone", () => {
  assert.equal(lib.applyPulledRegistry(db, undefined), 0);
  assert.equal(lib.applyPulledRegistry(db, { transponders: ["1a2b3c"] }), 0);
  assert.equal(lib.trackrFieldProblem(db, "1a2b3d"), null);
});

test("one-time reader check: a reader on this computer's registry is verified without the internet; an unknown one offline says so", async () => {
  lib.applyPulledRegistry(db, { transponders: ["1a2b3c"], readers: ["0F2A11"] });
  assert.equal(await lib.verifyReader(db, "0f2a11", "Finish"), "verified");
  // No cloud sign-in in this test: RM Roost can't be asked.
  assert.equal(await lib.verifyReader(db, "NEWREADER", "Finish"), "offline");
  assert.equal(await lib.verifyReader(db, "bad id!", null), "not_registered");
});
