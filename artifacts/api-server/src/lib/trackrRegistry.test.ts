import assert from "node:assert/strict";
import test, { after } from "node:test";
import { db, clubsTable, trackrReaderSightingsTable, trackrReadersTable, trackrTranspondersTable, usersTable, TRACKR_REGISTRY_PERMISSION } from "@workspace/db";
import { eq, inArray, sql } from "drizzle-orm";
import { canManageRegistry, noteUnregisteredReader, registryManagerEmails } from "./trackrReaderReview";
import { clearRegistryCache, gateTrackrRead, registrySnapshot, trackrFieldProblem } from "./trackrRegistry";
import { clearRegistryAlerts, registryAlerts } from "./registryAlerts";

// ── Against the database ────────────────────────────────────────────────────

const OK = "ffff00a01";
const RETIRED = "ffff00a02";
const UNKNOWN = "ffff00a03";
const READER = "TEST-REGISTRY-READER";
const RETIRED_READER = "TEST-REGISTRY-OLD";
const PAIRED = { paired: true };
const SIGHTED = "TEST-REGISTRY-SIGHTED";

async function cleanup() {
  await db.delete(trackrTranspondersTable).where(inArray(trackrTranspondersTable.transponderNumber, [OK, RETIRED, UNKNOWN]));
  await db.delete(trackrReadersTable).where(inArray(trackrReadersTable.machineId, [READER, RETIRED_READER]));
  await db.delete(trackrReaderSightingsTable).where(inArray(trackrReaderSightingsTable.machineId, [SIGHTED, "NOT-ON-THE-LIST", READER, RETIRED_READER]));
  clearRegistryCache();
}

// A throwaway club (CI's database starts empty; sightings point at a real club).
let madeClubId: number | null = null;
async function testClubId(): Promise<number> {
  if (madeClubId == null) {
    const [c] = await db.insert(clubsTable).values({ name: "ZZ registry test club", state: "UT" }).returning({ id: clubsTable.id });
    madeClubId = c.id;
  }
  return madeClubId;
}

after(async () => {
  if (!process.env.DATABASE_URL) return;
  await cleanup();
  if (madeClubId != null) {
    await db.delete(trackrReaderSightingsTable).where(eq(trackrReaderSightingsTable.clubId, madeClubId));
    await db.update(trackrReadersTable).set({ lastClubId: null }).where(eq(trackrReadersTable.lastClubId, madeClubId));
    await db.delete(clubsTable).where(eq(clubsTable.id, madeClubId));
  }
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
  const clubId = await testClubId();
  clearRegistryAlerts(clubId);

  // Passive reads never touch the registry.
  assert.deepEqual(await gateTrackrRead(clubId, { tag: "E28011606000020866D0A1B2" }, PAIRED), { ok: true, trackr: false });

  // Registered reader + registered transponder.
  assert.deepEqual(await gateTrackrRead(clubId, { tag: OK.toUpperCase(), machineId: READER.toLowerCase(), where: "Finish" }, PAIRED), { ok: true, trackr: true });

  // Unregistered transponder at a registered reader: 409 (the reader works), alert.
  const unknown = await gateTrackrRead(clubId, { tag: UNKNOWN, machineId: READER, where: "Finish" }, PAIRED);
  assert.equal(unknown.ok, false);
  assert.equal(!unknown.ok && unknown.status, 409);
  assert.equal(!unknown.ok && unknown.message, `Unregistered transponder ${UNKNOWN} seen at Finish. It isn't timed.`);

  // A listed transponder is always usable, whatever its old status (owner, 2026-12-07).
  assert.deepEqual(await gateTrackrRead(clubId, { tag: RETIRED, machineId: READER, where: "Finish" }, PAIRED), { ok: true, trackr: true });

  // Unregistered, retired and unidentified readers: 403, whatever the tag.
  for (const machineId of ["NOT-ON-THE-LIST", RETIRED_READER, undefined]) {
    const r = await gateTrackrRead(clubId, { tag: OK, machineId, source: "connector_live_tcp", where: "Start" }, PAIRED);
    assert.equal(r.ok, false, `reader ${machineId}`);
    assert.equal(!r.ok && r.status, 403);
  }

  // A retired reader stays off RM's review list; a never-registered one goes on it.
  // The sighting is written in the background: wait for it (up to 5 s) rather than a fixed delay.
  const listSightings = () => db.select({ m: trackrReaderSightingsTable.machineId }).from(trackrReaderSightingsTable)
    .where(inArray(trackrReaderSightingsTable.machineId, ["NOT-ON-THE-LIST", RETIRED_READER]));
  let listed = await listSightings();
  for (let waited = 0; listed.length === 0 && waited < 5000; waited += 50) {
    await new Promise((r) => setTimeout(r, 50));
    listed = await listSightings();
  }
  assert.deepEqual(listed.map((r) => r.m), ["NOT-ON-THE-LIST"]);

  // The organizer sees one alert per unit, newest first, with repeat counts.
  await gateTrackrRead(clubId, { tag: UNKNOWN, machineId: READER, where: "Finish" }, PAIRED);
  const alerts = registryAlerts(clubId);
  assert.equal(alerts[0].kind, "transponder");
  assert.equal(alerts[0].key, UNKNOWN);
  assert.equal(alerts[0].count, 2);
  assert.equal(alerts.filter((a) => a.key === UNKNOWN).length, 1);
  assert.ok(alerts.some((a) => a.kind === "reader" && a.key === "NOT-ON-THE-LIST"));
  clearRegistryAlerts(clubId);
});

test("number fields: only registered RM TrackRs are accepted", async (t) => {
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
  assert.equal(await trackrFieldProblem(RETIRED), null);
  assert.match((await trackrFieldProblem("not a number"))!, /isn't a registered RM TrackR/);

  // The desktop gets every listed transponder.
  await db.insert(trackrReadersTable).values({ machineId: READER });
  const snap = await registrySnapshot();
  assert.ok(snap.transponders.includes(OK));
  assert.ok(snap.transponders.includes(RETIRED));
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

test("over the internet, an RM TrackR read needs a paired sender's key (401), even from a registered reader", async (t) => {
  if (!process.env.DATABASE_URL) return t.skip("DATABASE_URL not set");
  await cleanup();
  await db.insert(trackrTranspondersTable).values({ transponderNumber: OK });
  await db.insert(trackrReadersTable).values({ machineId: READER });
  const r = await gateTrackrRead(await testClubId(), { tag: OK, machineId: READER, where: "Finish" }, { paired: false });
  assert.equal(!r.ok && r.status, 401);
  assert.match(!r.ok ? r.message : "", /without RM Connect's pairing key/);
  // Passive reads don't need it.
  assert.deepEqual(await gateTrackrRead(await testClubId(), { tag: "E28011606000020866D0A1B2" }, { paired: false }), { ok: true, trackr: false });
  assert.deepEqual(await gateTrackrRead(await testClubId(), { tag: OK, machineId: READER }, PAIRED), { ok: true, trackr: true });
  clearRegistryAlerts(await testClubId());
});

test("an unregistered reader goes on the review list once, counting its reads", async (t) => {
  if (!process.env.DATABASE_URL) return t.skip("DATABASE_URL not set");
  await cleanup();
  const clubId = await testClubId();
  await noteUnregisteredReader(clubId, SIGHTED, "Finish loop");
  await noteUnregisteredReader(clubId, SIGHTED, "Finish loop"); // within 30 s: not written again
  const [row] = await db.select().from(trackrReaderSightingsTable).where(eq(trackrReaderSightingsTable.machineId, SIGHTED));
  assert.equal(row.status, "pending");
  assert.equal(row.reads, 1);
  assert.equal(row.seenAtLabel, "Finish loop");
  assert.ok(row.notifiedAt, "the people who manage the registry were emailed (or it was attempted)");
});

test("registry access: super admins and people given the registry permission", async (t) => {
  if (!process.env.DATABASE_URL) return t.skip("DATABASE_URL not set");
  const [admin] = await db.select({ id: usersTable.id, email: usersTable.email }).from(usersTable).where(eq(usersTable.role, "super_admin")).limit(1);
  const [other] = await db.select({ id: usersTable.id, email: usersTable.email, permissions: usersTable.permissions }).from(usersTable)
    .where(sql`${usersTable.role} <> 'super_admin' AND NOT (${TRACKR_REGISTRY_PERMISSION} = ANY(${usersTable.permissions}))`).limit(1);
  if (!admin || !other) return t.skip("needs a super admin and another user");
  assert.equal(await canManageRegistry(admin.id), true);
  assert.equal(await canManageRegistry(other.id), false);
  assert.equal(await canManageRegistry(undefined), false);
  await db.update(usersTable).set({ permissions: [...other.permissions, TRACKR_REGISTRY_PERMISSION] }).where(eq(usersTable.id, other.id));
  try {
    assert.equal(await canManageRegistry(other.id), true);
    const emails = await registryManagerEmails();
    assert.ok(emails.includes(other.email) && emails.includes(admin.email));
  } finally {
    await db.update(usersTable).set({ permissions: other.permissions }).where(eq(usersTable.id, other.id));
  }
});
