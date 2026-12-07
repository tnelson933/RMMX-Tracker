import express, { Router } from "express";
import { PHOTO_READER_TYPES, PhotoReadError, readTransponderPhoto } from "../lib/trackrPhotoReader";
import {
  db, clubsTable, rentalTranspondersTable, riderTranspondersTable, ridersTable,
  trackrReadersTable, trackrReaderSightingsTable, trackrTranspondersTable, usersTable,
  TRACKR_TRANSPONDER_STATUSES, TRACKR_READER_STATUSES, TRACKR_REGISTRY_PERMISSION,
} from "@workspace/db";
import { canManageRegistry, noteUnregisteredReader } from "../lib/trackrReaderReview";
import { readerState } from "../lib/trackrRegistry";
import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { normalizeReaderMachineId, parsePackingList } from "@workspace/race-day-engine/trackr-registry";
import { clearRegistryCache } from "../lib/trackrRegistry";
import { clearRegistryAlerts, clearRegistryAlertsFor, registryAlerts } from "../lib/registryAlerts";
import { rentalsOut } from "./rental-transponders";

/**
 * RM TrackR registry (Admin → RM TrackR Registry): the RM TrackR transponders
 * and readers RM sold. RM Roost only times units on this list. Super admins,
 * and the people a super admin gives registry access (owner, 2026-11-30);
 * clubs and organizers otherwise can never change it. A super admin "viewing
 * as" an organizer is that organizer here.
 */
const router = Router();

/** Super admins and users given registry access. */
async function requireRegistryAccess(req: any, res: any): Promise<boolean> {
  const userId = (req.session as any)?.userId;
  if (!userId) { res.status(401).json({ error: "You're signed out. Sign in again, then try once more." }); return false; }
  if (!await canManageRegistry(userId)) { res.status(403).json({ error: "Only RM Roost admins can change the RM TrackR registry." }); return false; }
  return true;
}

/** Super admins only: who else may manage the registry. */
async function requireSuperAdmin(req: any, res: any): Promise<boolean> {
  const userId = (req.session as any)?.userId;
  if (!userId) { res.status(401).json({ error: "You're signed out. Sign in again, then try once more." }); return false; }
  const [user] = await db.select({ role: usersTable.role }).from(usersTable).where(eq(usersTable.id, userId));
  if (user?.role !== "super_admin") { res.status(403).json({ error: "Only RM Roost admins can change the RM TrackR registry." }); return false; }
  return true;
}

const cleanText = (v: unknown, max: number) => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;

// ── Summary ─────────────────────────────────────────────────────────────────

router.get("/admin/trackr-registry/summary", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const [t] = await db.select({
    total: sql<number>`count(*)::int`,
    inStock: sql<number>`count(*) filter (where ${trackrTranspondersTable.status} = 'in_stock')::int`,
    sold: sql<number>`count(*) filter (where ${trackrTranspondersTable.status} = 'sold')::int`,
    retired: sql<number>`count(*) filter (where ${trackrTranspondersTable.status} = 'retired')::int`,
    rental: sql<number>`count(*) filter (where ${trackrTranspondersTable.clubId} is not null)::int`,
  }).from(trackrTranspondersTable);
  const [r] = await db.select({
    total: sql<number>`count(*)::int`,
    retired: sql<number>`count(*) filter (where ${trackrReadersTable.status} = 'retired')::int`,
  }).from(trackrReadersTable);
  const [w] = await db.select({ pending: sql<number>`count(*)::int` }).from(trackrReaderSightingsTable)
    .where(and(eq(trackrReaderSightingsTable.status, "pending"), notRegistered));
  return res.json({ transponders: t, readers: r, waitingForReview: w?.pending ?? 0 });
});

router.get("/admin/trackr-registry/clubs", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const clubs = await db.select({ id: clubsTable.id, name: clubsTable.name }).from(clubsTable).orderBy(asc(clubsTable.name));
  return res.json(clubs);
});

// ── Transponders ────────────────────────────────────────────────────────────

router.get("/admin/trackr-registry/transponders", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
  const status = typeof req.query.status === "string" ? req.query.status : "";
  const conds = [];
  if (q) conds.push(or(ilike(trackrTranspondersTable.transponderNumber, `%${q.replace(/[%_\\]/g, "")}%`), ilike(trackrTranspondersTable.batch, `%${q.replace(/[%_\\]/g, "")}%`)));
  if (status === "rental") conds.push(sql`${trackrTranspondersTable.clubId} is not null`);
  else if ((TRACKR_TRANSPONDER_STATUSES as readonly string[]).includes(status)) conds.push(eq(trackrTranspondersTable.status, status as any));
  const rows = await db.select({
    id: trackrTranspondersTable.id,
    transponderNumber: trackrTranspondersTable.transponderNumber,
    status: trackrTranspondersTable.status,
    clubId: trackrTranspondersTable.clubId,
    clubName: clubsTable.name,
    batch: trackrTranspondersTable.batch,
    notes: trackrTranspondersTable.notes,
    createdAt: trackrTranspondersTable.createdAt,
  }).from(trackrTranspondersTable)
    .leftJoin(clubsTable, eq(clubsTable.id, trackrTranspondersTable.clubId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(trackrTranspondersTable.createdAt), asc(trackrTranspondersTable.transponderNumber))
    .limit(2000);
  // Whose profile each unit is on (riders add their own numbers).
  const numbers = rows.map((r) => r.transponderNumber);
  const owners = numbers.length === 0 ? [] : await db.select({
    number: riderTranspondersTable.transponderNumber, firstName: ridersTable.firstName, lastName: ridersTable.lastName, riderId: ridersTable.id,
  }).from(riderTranspondersTable).innerJoin(ridersTable, eq(ridersTable.id, riderTranspondersTable.riderId))
    .where(inArray(riderTranspondersTable.transponderNumber, numbers));
  const ownerBy = new Map(owners.map((o) => [o.number, { riderId: o.riderId, name: `${o.firstName} ${o.lastName}`.trim() }]));
  return res.json(rows.map((r) => ({ ...r, rider: ownerBy.get(r.transponderNumber) ?? null })));
});

// POST /admin/trackr-registry/transponders/import — paste or upload a factory packing list
router.post("/admin/trackr-registry/transponders/import", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const text = typeof req.body?.text === "string" ? req.body.text : Array.isArray(req.body?.numbers) ? req.body.numbers.join("\n") : "";
  const { numbers, invalid } = parsePackingList(text);
  if (numbers.length === 0) {
    return res.status(400).json({ error: invalid.length ? "None of those are RM TrackR numbers (1 to 9 numbers or letters A–F)." : "Paste or upload the packing list first.", invalid });
  }
  if (numbers.length > 5000) return res.status(400).json({ error: "Add at most 5,000 transponders at a time." });
  const status = req.body?.status === "sold" ? "sold" : "in_stock";
  const batch = cleanText(req.body?.batch, 80);
  let added = 0;
  for (let i = 0; i < numbers.length; i += 500) {
    const chunk = numbers.slice(i, i + 500);
    const inserted = await db.insert(trackrTranspondersTable)
      .values(chunk.map((n) => ({ transponderNumber: n, status: status as "in_stock" | "sold", batch })))
      .onConflictDoNothing()
      .returning({ id: trackrTranspondersTable.id });
    added += inserted.length;
  }
  clearRegistryCache();
  return res.status(201).json({ added, alreadyRegistered: numbers.length - added, invalid });
});

// POST /admin/trackr-registry/transponders/read-file — one photo of the units or a
// PDF listing them, as the raw body (Content-Type = the file's type). The AI reads
// the numbers; nothing is added: the page shows them for a person to check.
router.post(
  "/admin/trackr-registry/transponders/read-file",
  express.raw({ type: Object.keys(PHOTO_READER_TYPES), limit: "20mb" }),
  async (req, res) => {
    if (!await requireRegistryAccess(req, res)) return;
    const mediaType = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (!PHOTO_READER_TYPES[mediaType]) return res.status(415).json({ error: "Use a photo (JPEG, PNG, WebP, GIF) or a PDF. Spreadsheets and text files are read on the page instead." });
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: "No file was received. Choose the file again." });
    try {
      const read = await readTransponderPhoto(req.body, mediaType);
      const numbers = read.found.map((f) => f.number);
      const existing = numbers.length === 0 ? [] : await db.select({ n: trackrTranspondersTable.transponderNumber }).from(trackrTranspondersTable)
        .where(inArray(trackrTranspondersTable.transponderNumber, numbers));
      const registered = new Set(existing.map((e) => e.n));
      return res.json({ ...read, found: read.found.map((f) => ({ ...f, alreadyRegistered: registered.has(f.number) })) });
    } catch (err) {
      if (err instanceof PhotoReadError) return res.status(422).json({ error: err.message });
      throw err;
    }
  },
);

router.patch("/admin/trackr-registry/transponders/:id", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const id = Number(req.params.id);
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (req.body?.status !== undefined) {
    if (!(TRACKR_TRANSPONDER_STATUSES as readonly string[]).includes(req.body.status)) return res.status(400).json({ error: "Choose In stock, Sold or Retired." });
    updates.status = req.body.status;
  }
  if (req.body?.notes !== undefined) updates.notes = cleanText(req.body.notes, 500);
  if (req.body?.batch !== undefined) updates.batch = cleanText(req.body.batch, 80);
  const [row] = await db.update(trackrTranspondersTable).set(updates as any).where(eq(trackrTranspondersTable.id, id)).returning();
  if (!row) return res.status(404).json({ error: "That transponder couldn't be found. Refresh the page and try again." });
  // A retired unit leaves service in its club's rental pool too.
  if (row.status === "retired" && row.clubId != null) {
    await db.update(rentalTranspondersTable).set({ retired: true })
      .where(and(eq(rentalTranspondersTable.clubId, row.clubId), eq(rentalTranspondersTable.transponderNumber, row.transponderNumber)));
  }
  clearRegistryCache();
  return res.json(row);
});

// DELETE — for a number added by mistake. Retire real units instead.
router.delete("/admin/trackr-registry/transponders/:id", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const id = Number(req.params.id);
  const [row] = await db.select().from(trackrTranspondersTable).where(eq(trackrTranspondersTable.id, id));
  if (!row) return res.status(404).json({ error: "That transponder couldn't be found. Refresh the page and try again." });
  if (row.clubId != null) return res.status(409).json({ error: "This transponder is in a club's rental pool. Take it out of the pool first." });
  await db.delete(trackrTranspondersTable).where(eq(trackrTranspondersTable.id, id));
  clearRegistryCache();
  return res.status(204).end();
});

// ── Rental pools (super admin assigns registered units to a club) ───────────

export async function assignToRentalPool(clubId: number, rawNumbers: string[], label: string | null) {
  const { numbers, invalid } = parsePackingList(rawNumbers.join("\n"));
  const units = numbers.length === 0 ? [] : await db.select().from(trackrTranspondersTable)
    .where(inArray(trackrTranspondersTable.transponderNumber, numbers));
  const byNumber = new Map(units.map((u) => [u.transponderNumber, u]));
  const unregistered: string[] = [];
  const retired: string[] = [];
  const inOtherPool: string[] = [];
  const ok: string[] = [];
  for (const n of numbers) {
    const u = byNumber.get(n);
    if (!u) unregistered.push(n);
    else if (u.status === "retired") retired.push(n);
    else if (u.clubId != null && u.clubId !== clubId) inOtherPool.push(n);
    else ok.push(n);
  }
  let added = 0;
  if (ok.length > 0) {
    await db.transaction(async (tx) => {
      await tx.update(trackrTranspondersTable).set({ clubId, updatedAt: new Date() })
        .where(inArray(trackrTranspondersTable.transponderNumber, ok));
      const inserted = await tx.insert(rentalTranspondersTable)
        .values(ok.map((n) => ({ clubId, transponderNumber: n, label: ok.length === 1 ? label : null })))
        .onConflictDoNothing()
        .returning({ id: rentalTranspondersTable.id });
      added = inserted.length;
    });
  }
  return { added, alreadyListed: ok.length - added, invalid, unregistered, retired, inOtherPool };
}

router.post("/admin/trackr-registry/rental-pool", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const clubId = Number(req.body?.clubId);
  if (!Number.isInteger(clubId) || clubId <= 0) return res.status(400).json({ error: "Choose the club." });
  const [club] = await db.select({ id: clubsTable.id }).from(clubsTable).where(eq(clubsTable.id, clubId));
  if (!club) return res.status(404).json({ error: "That club couldn't be found." });
  const raw: string[] = Array.isArray(req.body?.numbers) ? req.body.numbers.map(String) : typeof req.body?.numbers === "string" ? [req.body.numbers] : [];
  if (raw.length === 0) return res.status(400).json({ error: "Choose the transponders to add to the pool." });
  return res.status(201).json(await assignToRentalPool(clubId, raw, cleanText(req.body?.label, 60)));
});

/** Take a unit out of its club's rental pool (refused while it's rented out). */
export async function removeFromRentalPool(registryId: number): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const [unit] = await db.select().from(trackrTranspondersTable).where(eq(trackrTranspondersTable.id, registryId));
  if (!unit) return { ok: false, status: 404, error: "That transponder couldn't be found. Refresh the page and try again." };
  if (unit.clubId == null) return { ok: true };
  const current = (await rentalsOut(unit.clubId)).get(unit.transponderNumber);
  if (current) return { ok: false, status: 409, error: `This unit is out with ${current.riderName} (${current.eventName}). The club must mark it returned first.` };
  await db.transaction(async (tx) => {
    await tx.delete(rentalTranspondersTable).where(and(eq(rentalTranspondersTable.clubId, unit.clubId!), eq(rentalTranspondersTable.transponderNumber, unit.transponderNumber)));
    await tx.update(trackrTranspondersTable).set({ clubId: null, updatedAt: new Date() }).where(eq(trackrTranspondersTable.id, unit.id));
  });
  return { ok: true };
}

router.delete("/admin/trackr-registry/rental-pool/:id", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const result = await removeFromRentalPool(Number(req.params.id));
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  return res.status(204).end();
});

// ── Readers (by machine ID) ─────────────────────────────────────────────────

/** A registered reader is done: off the review list (pending or rejected) and out of every club's alerts. */
async function clearReviewFor(machineId: string, tx: Pick<typeof db, "delete"> = db): Promise<void> {
  await tx.delete(trackrReaderSightingsTable).where(eq(trackrReaderSightingsTable.machineId, machineId));
  clearRegistryAlertsFor("reader", machineId);
}

/** Only readers that aren't registered belong on the review list. */
const notRegistered = sql`not exists (select 1 from ${trackrReadersTable} where ${trackrReadersTable.machineId} = ${trackrReaderSightingsTable.machineId})`;

router.get("/admin/trackr-registry/readers", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const rows = await db.select({
    id: trackrReadersTable.id,
    machineId: trackrReadersTable.machineId,
    label: trackrReadersTable.label,
    status: trackrReadersTable.status,
    notes: trackrReadersTable.notes,
    lastSeenAt: trackrReadersTable.lastSeenAt,
    lastClubName: clubsTable.name,
    createdAt: trackrReadersTable.createdAt,
  }).from(trackrReadersTable).leftJoin(clubsTable, eq(clubsTable.id, trackrReadersTable.lastClubId))
    .orderBy(desc(trackrReadersTable.createdAt));
  return res.json(rows);
});

router.post("/admin/trackr-registry/readers", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const machineId = normalizeReaderMachineId(req.body?.machineId);
  if (!machineId) return res.status(400).json({ error: "Enter the reader's machine ID as RM Connect or the desktop app shows it (letters and numbers)." });
  const row = await db.transaction(async (tx) => {
    // Seen before it was registered: keep where and when, for the Readers list.
    const [seen] = await tx.select().from(trackrReaderSightingsTable).where(eq(trackrReaderSightingsTable.machineId, machineId));
    const [inserted] = await tx.insert(trackrReadersTable)
      .values({
        machineId, label: cleanText(req.body?.label, 80), notes: cleanText(req.body?.notes, 500),
        lastClubId: seen?.clubId ?? null, lastSeenAt: seen?.lastSeenAt ?? null,
      })
      .onConflictDoNothing().returning();
    await clearReviewFor(machineId, tx);
    return inserted;
  });
  clearRegistryCache();
  if (!row) return res.status(409).json({ error: `Reader ${machineId} is already registered.` });
  return res.status(201).json(row);
});

router.patch("/admin/trackr-registry/readers/:id", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (req.body?.status !== undefined) {
    if (!(TRACKR_READER_STATUSES as readonly string[]).includes(req.body.status)) return res.status(400).json({ error: "Choose Active or Retired." });
    updates.status = req.body.status;
  }
  if (req.body?.label !== undefined) updates.label = cleanText(req.body.label, 80);
  if (req.body?.notes !== undefined) updates.notes = cleanText(req.body.notes, 500);
  const [row] = await db.update(trackrReadersTable).set(updates as any).where(eq(trackrReadersTable.id, Number(req.params.id))).returning();
  if (!row) return res.status(404).json({ error: "That reader couldn't be found. Refresh the page and try again." });
  clearRegistryCache();
  if (row.status === "active") clearRegistryAlertsFor("reader", row.machineId);
  return res.json(row);
});

router.delete("/admin/trackr-registry/readers/:id", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const deleted = await db.delete(trackrReadersTable).where(eq(trackrReadersTable.id, Number(req.params.id))).returning({ id: trackrReadersTable.id });
  if (deleted.length === 0) return res.status(404).json({ error: "That reader couldn't be found. Refresh the page and try again." });
  clearRegistryCache();
  return res.status(204).end();
});

// ── Readers waiting for review ──────────────────────────────────────────────

router.get("/admin/trackr-registry/sightings", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const rows = await db.select({
    id: trackrReaderSightingsTable.id,
    machineId: trackrReaderSightingsTable.machineId,
    status: trackrReaderSightingsTable.status,
    reads: trackrReaderSightingsTable.reads,
    seenAtLabel: trackrReaderSightingsTable.seenAtLabel,
    firstSeenAt: trackrReaderSightingsTable.firstSeenAt,
    lastSeenAt: trackrReaderSightingsTable.lastSeenAt,
    clubId: trackrReaderSightingsTable.clubId,
    clubName: clubsTable.name,
    clubEmail: clubsTable.contactEmail,
    clubPhone: clubsTable.contactPhone,
  }).from(trackrReaderSightingsTable)
    .leftJoin(clubsTable, eq(clubsTable.id, trackrReaderSightingsTable.clubId))
    .where(notRegistered)
    .orderBy(asc(trackrReaderSightingsTable.status), desc(trackrReaderSightingsTable.lastSeenAt));
  const clubIds = [...new Set(rows.map((r) => r.clubId).filter((id): id is number => id != null))];
  const organizers = clubIds.length === 0 ? [] : await db.select({ clubId: usersTable.clubId, name: usersTable.name, email: usersTable.email })
    .from(usersTable).where(and(inArray(usersTable.clubId, clubIds), eq(usersTable.role, "club_organizer")));
  return res.json(rows.map((r) => ({
    ...r,
    organizers: organizers.filter((o) => o.clubId === r.clubId).map((o) => ({ name: o.name, email: o.email })),
  })));
});

// Register a reader from the review list (it works from then on).
router.post("/admin/trackr-registry/sightings/:id/register", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const [s] = await db.select().from(trackrReaderSightingsTable).where(eq(trackrReaderSightingsTable.id, Number(req.params.id)));
  if (!s) return res.status(404).json({ error: "That reader couldn't be found. Refresh the page and try again." });
  const [reader] = await db.transaction(async (tx) => {
    const inserted = await tx.insert(trackrReadersTable)
      .values({ machineId: s.machineId, label: cleanText(req.body?.label, 80) ?? s.seenAtLabel, lastClubId: s.clubId, lastSeenAt: s.lastSeenAt })
      .onConflictDoNothing().returning();
    await clearReviewFor(s.machineId, tx);
    return inserted;
  });
  clearRegistryCache();
  return res.status(201).json(reader ?? { machineId: s.machineId, alreadyRegistered: true });
});

// Reject: it stays refused and nobody is emailed about it again.
router.post("/admin/trackr-registry/sightings/:id/reject", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  const [s] = await db.update(trackrReaderSightingsTable).set({ status: "rejected" })
    .where(eq(trackrReaderSightingsTable.id, Number(req.params.id))).returning();
  if (!s) return res.status(404).json({ error: "That reader couldn't be found. Refresh the page and try again." });
  return res.json(s);
});

router.delete("/admin/trackr-registry/sightings/:id", async (req, res) => {
  if (!await requireRegistryAccess(req, res)) return;
  await db.delete(trackrReaderSightingsTable).where(eq(trackrReaderSightingsTable.id, Number(req.params.id)));
  return res.status(204).end();
});

// ── Who may manage the registry (super admins decide) ───────────────────────

router.get("/admin/trackr-registry/access", async (req, res) => {
  if (!await requireSuperAdmin(req, res)) return;
  const rows = await db.select({ id: usersTable.id, name: usersTable.name, email: usersTable.email, role: usersTable.role })
    .from(usersTable)
    .where(or(eq(usersTable.role, "super_admin"), sql`${TRACKR_REGISTRY_PERMISSION} = ANY(${usersTable.permissions})`))
    .orderBy(asc(usersTable.name));
  return res.json(rows.map((u) => ({ ...u, superAdmin: u.role === "super_admin" })));
});

router.post("/admin/trackr-registry/access", async (req, res) => {
  if (!await requireSuperAdmin(req, res)) return;
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (!email) return res.status(400).json({ error: "Enter the person's RM Roost sign-in email." });
  const [user] = await db.select({ id: usersTable.id, permissions: usersTable.permissions }).from(usersTable).where(eq(usersTable.email, email));
  if (!user) return res.status(404).json({ error: "Nobody signs in to RM Roost with that email. Add them as a user first (Admin → Users)." });
  if (!user.permissions.includes(TRACKR_REGISTRY_PERMISSION)) {
    await db.update(usersTable).set({ permissions: [...user.permissions, TRACKR_REGISTRY_PERMISSION] }).where(eq(usersTable.id, user.id));
  }
  return res.status(201).json({ ok: true });
});

router.delete("/admin/trackr-registry/access/:userId", async (req, res) => {
  if (!await requireSuperAdmin(req, res)) return;
  const [user] = await db.select({ id: usersTable.id, permissions: usersTable.permissions }).from(usersTable).where(eq(usersTable.id, Number(req.params.userId)));
  if (!user) return res.status(404).json({ error: "That person couldn't be found. Refresh the page and try again." });
  await db.update(usersTable).set({ permissions: user.permissions.filter((p) => p !== TRACKR_REGISTRY_PERMISSION) }).where(eq(usersTable.id, user.id));
  return res.status(204).end();
});

// ── Desktop app: one-time check of a reader when it's set up ────────────────

// POST /timing/trackr-reader-check { machineId, where } — the desktop's local
// server asks (signed in as the organizer). An unknown reader goes on the
// review list and RM is emailed.
router.post("/timing/trackr-reader-check", async (req, res) => {
  const machineId = normalizeReaderMachineId(req.body?.machineId);
  if (!machineId) return res.status(400).json({ error: "Missing the reader's machine ID." });
  const clubId = alertClubId(req, res);
  const state = await readerState(machineId);
  if (state === "unregistered") await noteUnregisteredReader(clubId, machineId, cleanText(req.body?.where, 80));
  return res.json({ machineId, state });
});

// ── Race-day alerts for the organizer (their own club) ──────────────────────

function alertClubId(req: any, res: any): number | null {
  const staff = res.locals?.staffClubId;
  if (typeof staff === "number") return staff;
  const own = res.locals?.callerClubId;
  if (typeof own === "number") return own;
  const requested = Number(req.query.clubId);
  if (res.locals?.callerIsSuperAdmin === true && Number.isInteger(requested) && requested > 0) return requested;
  return null;
}

// GET /timing/registry-alerts — unregistered RM TrackR transponders/readers seen at this club's loops
router.get("/timing/registry-alerts", (req, res) => {
  const clubId = alertClubId(req, res);
  if (clubId == null) return res.json([]);
  return res.json(registryAlerts(clubId));
});

router.delete("/timing/registry-alerts", (req, res) => {
  const clubId = alertClubId(req, res);
  if (clubId != null) clearRegistryAlerts(clubId);
  return res.status(204).end();
});

export default router;
