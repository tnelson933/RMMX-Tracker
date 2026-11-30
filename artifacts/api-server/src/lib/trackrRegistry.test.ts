import assert from "node:assert/strict";
import test, { after } from "node:test";
import { db, trackrReadersTable, trackrTranspondersTable } from "@workspace/db";
import { inArray, sql } from "drizzle-orm";
import { clearRegistryCache, gateTrackrRead, registrySnapshot, trackrFieldProblem } from "./trackrRegistry";
import { clearRegistryAlerts, registryAlerts } from "./registryAlerts";

// ── Against the database ────────────────────────────────────────────────────

const OK = "ffff00a01";
const RETIRED = "ffff00a02";
const UNKNOWN = "ffff00a03";
const READER = "TEST-REGISTRY-READER";
const RETIRED_READER = "TEST-REGISTRY-OLD";

async function cleanup() {
  await db.delete(trackrTranspondersTable).where(inArray(trackrTranspondersTable.transponderNumber, [OK, RETIRED, UNKNOWN]));
  await db.delete(trackrReadersTable).where(inArray(trackrReadersTable.machineId, [READER, RETIRED_READER]));
  clearRegistryCache();
}

after(async () => {
  if (process.env.DATABASE_URL) await cleanup();
});

test("crossing gate: registered reader and transponder are timed; anything else is refused and alerted", async (t) => {
  if (!process.env.DATABASE_URL) return t.skip("DATABASE_URL not set");
  await cleanup();
  await db.insert(trackrTranspondersTable).values([
    { transponderNumber: OK, status: "sold" },
    { transponderNumber: RETIRED, status: "retired" },
  ]);
  await db.insert(trackrReadersTable).values([
    { machineId: READER },
    { machineId: RETIRED_READER, status: "retired" },
  ]);
  const club = (await db.execute(sql`SELECT id FROM clubs ORDER BY id LIMIT 1`)) as unknown as { rows: Array<{ id: number }> };
  const clubId = Number(club.rows[0]?.id ?? 1);
  clearRegistryAlerts(clubId);

  // Passive reads never touch the registry.
  assert.deepEqual(await gateTrackrRead(clubId, { tag: "E28011606000020866D0A1B2" }), { ok: true, trackr: false });

  // Registered reader + registered transponder.
  assert.deepEqual(await gateTrackrRead(clubId, { tag: OK.toUpperCase(), machineId: READER.toLowerCase(), where: "Finish" }), { ok: true, trackr: true });

  // Unregistered transponder at a registered reader: 409 (the reader works), alert.
  const unknown = await gateTrackrRead(clubId, { tag: UNKNOWN, machineId: READER, where: "Finish" });
  assert.equal(unknown.ok, false);
  assert.equal(!unknown.ok && unknown.status, 409);
  assert.equal(!unknown.ok && unknown.message, `Unregistered transponder ${UNKNOWN} seen at Finish. It isn't timed.`);

  // Retired transponder: refused too.
  const retired = await gateTrackrRead(clubId, { tag: RETIRED, machineId: READER, where: "Finish" });
  assert.equal(!retired.ok && retired.status, 409);
  assert.match(!retired.ok ? retired.message : "", /^Retired transponder/);

  // Unregistered, retired and unidentified readers: 403, whatever the tag.
  for (const machineId of ["NOT-ON-THE-LIST", RETIRED_READER, undefined]) {
    const r = await gateTrackrRead(clubId, { tag: OK, machineId, source: "connector_live_tcp", where: "Start" });
    assert.equal(r.ok, false, `reader ${machineId}`);
    assert.equal(!r.ok && r.status, 403);
  }

  // The organizer sees one alert per unit, newest first, with repeat counts.
  await gateTrackrRead(clubId, { tag: UNKNOWN, machineId: READER, where: "Finish" });
  const alerts = registryAlerts(clubId);
  assert.equal(alerts[0].kind, "transponder");
  assert.equal(alerts[0].key, UNKNOWN);
  assert.equal(alerts[0].count, 2);
  assert.equal(alerts.filter((a) => a.key === UNKNOWN).length, 1);
  assert.ok(alerts.some((a) => a.kind === "reader" && a.key === "NOT-ON-THE-LIST"));
  clearRegistryAlerts(clubId);
});

test("number fields: only registered, usable RM TrackRs are accepted", async (t) => {
  if (!process.env.DATABASE_URL) return t.skip("DATABASE_URL not set");
  await cleanup();
  await db.insert(trackrTranspondersTable).values([
    { transponderNumber: OK, status: "in_stock" },
    { transponderNumber: RETIRED, status: "retired" },
  ]);
  assert.equal(await trackrFieldProblem(OK.toUpperCase()), null);
  assert.equal(await trackrFieldProblem(""), null);
  assert.equal(await trackrFieldProblem(null), null);
  assert.match((await trackrFieldProblem(UNKNOWN))!, /isn't a registered RM TrackR/);
  assert.match((await trackrFieldProblem(RETIRED))!, /retired/);
  assert.match((await trackrFieldProblem("not a number"))!, /isn't a registered RM TrackR/);

  // The desktop gets every usable unit, never retired ones.
  await db.insert(trackrReadersTable).values({ machineId: READER });
  const snap = await registrySnapshot();
  assert.ok(snap.transponders.includes(OK));
  assert.ok(!snap.transponders.includes(RETIRED));
  assert.ok(snap.readers.includes(READER));
});

test("a registry change takes effect at once (cache cleared)", async (t) => {
  if (!process.env.DATABASE_URL) return t.skip("DATABASE_URL not set");
  await cleanup();
  assert.match((await trackrFieldProblem(OK))!, /isn't a registered/);
  await db.insert(trackrTranspondersTable).values({ transponderNumber: OK });
  clearRegistryCache(); // what every registry route does after a write
  assert.equal(await trackrFieldProblem(OK), null);
});
