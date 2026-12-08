import { Router } from "express";
import { eq, and, isNull, sql } from "drizzle-orm";
import { replaceRiderTransponders, type SyncedTransponder } from "../lib/riderTransponders";
import { db } from "@workspace/db";
import { resolveSyncUser } from "../lib/offlineSyncAccess";
import { ridersTiedToClub } from "../lib/clubRiderAccess";
import {
  usersTable,
  eventsTable,
  checkinsTable,
  rfidAssignmentsTable,
  registrationsTable,
  ridersTable,
  offlineRiderIdentitiesTable,
} from "@workspace/db";

const router = Router();

// ─── Types ────────────────────────────────────────────────────────────────────

interface SyncCheckin {
  id: number;
  eventId: number;
  riderId: number;
  raceClass: string;
  bibNumber?: string | null;
  checkedIn: boolean | number;
  checkedInAt?: string | null;
  rfidNumber?: string | null;
  rfidLinked: boolean | number;
}

interface SyncRfidAssignment {
  id: number;
  riderId: number;
  eventId?: number | null;
  rfidNumber: string;
  assignedAt?: string | null;
}

interface SyncRegistration {
  id: number;
  eventId: number;
  riderId: number;
  raceClass: string;
  status?: string | null;
  bibNumber?: string | null;
}

interface SyncRider {
  id: number;
  localRiderId?: number;
  cloudRiderId?: number;
  clientIdentity?: string;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
  dateOfBirth?: string | null;
  emergencyContact?: string | null;
  emergencyPhone?: string | null;
  rfidNumber?: string | null;
  streetAddress?: string | null;
  city?: string | null;
  homeState?: string | null;
  zip?: string | null;
  bibNumber?: string | null;
  amaNumber?: string | null;
  bikeManufacturer?: string | null;
  bikeModel?: string | null;
  bikeYear?: string | null;
  sponsors?: string | null;
  mylapsTransponderId?: string | null;
  /** The rider's whole transponder list after offline edits (desktop 1.0.129+). */
  transponders?: SyncedTransponder[];
}

interface SyncWatermarks {
  checkins?: number;
  rfid_assignments?: number;
  registrations?: number;
  riders?: number;
  [key: string]: number | undefined;
}

// ─── POST /clubs/:clubId/sync ─────────────────────────────────────────────────

router.post("/clubs/:clubId/sync", async (req, res) => {
  const clubId = Number(req.params.clubId);
  if (isNaN(clubId)) {
    return res.status(400).json({ error: "This link looks broken. Go back and open it again from the list." });
  }

  // Accept either a session cookie (browser) or a Bearer sync token (local server).
  // Staff need the offline_mode permission (checked on every use, not only at issue).
  const sessionUserId = (req.session as any).userId as number | undefined;
  const authHeader = (req.headers.authorization ?? "") as string;
  if (!sessionUserId && !authHeader.startsWith("Bearer ")) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  const user = await resolveSyncUser(req);
  if (!user && !sessionUserId) return res.status(401).json({ error: "Invalid sync token" });

  if (!user || user.clubId !== clubId) {
    return res.status(403).json({ error: "This club isn't on your account. Sign in with an organizer account for this club." });
  }

  const {
    watermarks = {} as SyncWatermarks,
    checkins   = [] as SyncCheckin[],
    rfidAssignments = [] as SyncRfidAssignment[],
    registrations   = [] as SyncRegistration[],
    riders          = [] as SyncRider[],
  } = req.body as {
    watermarks?: SyncWatermarks;
    checkins?: SyncCheckin[];
    rfidAssignments?: SyncRfidAssignment[];
    registrations?: SyncRegistration[];
    riders?: SyncRider[];
  };

  const results = {
    checkinsUpdated:       0,
    checkinsInserted:      0,
    rfidUpserted:          0,
    registrationsUpdated:  0,
    registrationsInserted: 0,
    ridersUpdated:         0,
    skipped:               0,
    /** Rows refused because their rider isn't tied to this club (see clubRiderAccess). */
    refusedRiderIds:       [] as number[],
    /** Transponders the desktop added that another rider already owns (left with them). */
    transponderConflicts:  [] as Array<{ riderId: number; number: string; ownerRiderId: number }>,
  };
  const riderIdMap: Record<string, number> = {};

  // Verify all event IDs in the payload belong to this club
  const allEventIds = [
    ...new Set([
      ...checkins.map((c) => c.eventId),
      ...rfidAssignments.filter((r) => r.eventId).map((r) => r.eventId as number),
      ...registrations.map((r) => r.eventId),
    ].filter(Boolean)),
  ];

  if (allEventIds.length > 0) {
    const ownedEvents = await db
      .select({ id: eventsTable.id })
      .from(eventsTable)
      .where(eq(eventsTable.clubId, clubId));
    const ownedSet = new Set(ownedEvents.map((e) => e.id));
    const unauthorized = allEventIds.filter((id) => !ownedSet.has(id));
    if (unauthorized.length > 0) {
      return res.status(403).json({
        error: `Event IDs not owned by this club: ${unauthorized.join(", ")}`,
      });
    }
  }

  // The watermarks only say which rows the desktop got from the cloud. They come
  // from the client, so every id-based UPDATE below is also scoped to this club's
  // events (or, for event-less tag rows, to a rider tied to this club): a forged
  // watermark can never reach another club's rows.
  const checkinWatermark      = watermarks["checkins"]          ?? 0;
  const rfidWatermark         = watermarks["rfid_assignments"]   ?? 0;
  const registrationWatermark = watermarks["registrations"]      ?? 0;

  await db.transaction(async (tx) => {
    // ── Riders first: establish local-ID -> cloud-ID translation before any
    // dependent registration/check-in is interpreted. Never resolve by email:
    // a selected profile is represented by its stable clientIdentity.
    const resolvedRiderIds = new Map<number, number>();
    const riderFields = [
      "firstName", "lastName", "email", "phone", "dateOfBirth", "emergencyContact",
      "emergencyPhone", "rfidNumber", "streetAddress", "city", "homeState", "zip",
      "bibNumber", "amaNumber", "bikeManufacturer", "bikeModel", "bikeYear",
      "sponsors", "mylapsTransponderId",
    ] as const;
    for (const r of riders) {
      const localId = Number(r.localRiderId ?? r.id);
      if (!localId || !r.clientIdentity) { results.skipped++; continue; }

      const [identity] = await tx.select({ riderId: offlineRiderIdentitiesTable.riderId })
        .from(offlineRiderIdentitiesTable)
        .where(and(
          eq(offlineRiderIdentitiesTable.clubId, clubId),
          eq(offlineRiderIdentitiesTable.clientIdentity, r.clientIdentity),
        ));
      let cloudId = identity?.riderId;
      if (!cloudId) {
        // Legacy cloud-origin rider: an ID is valid only when it is already on
        // this club's roster. A numeric collision is never trusted.
        const assertedCloudId = Number(r.cloudRiderId);
        if (assertedCloudId) {
          const [roster] = await tx.select({ id: registrationsTable.riderId })
            .from(registrationsTable)
            .innerJoin(eventsTable, eq(registrationsTable.eventId, eventsTable.id))
            .where(and(eq(registrationsTable.riderId, assertedCloudId), eq(eventsTable.clubId, clubId)));
          cloudId = roster?.id;
          if (!cloudId) {
            // A rider the club added itself (Riders tab) who hasn't entered an
            // event yet is on its roster too (the desktop pulls them); without
            // this an offline edit made a blank duplicate rider.
            const [own] = await tx.select({ id: ridersTable.id }).from(ridersTable)
              .where(and(eq(ridersTable.id, assertedCloudId), eq(ridersTable.clubId, clubId)));
            cloudId = own?.id;
          }
        }
      }

      const supplied: Record<string, unknown> = {};
      for (const field of riderFields) {
        // Rider names are NOT NULL in the cloud schema. Empty strings are valid
        // explicit blanks; null cannot be represented for these two fields.
        if (r[field] !== undefined && !((field === "firstName" || field === "lastName") && r[field] === null)) {
          supplied[field] = r[field];
        }
      }
      if (cloudId && supplied.email !== undefined) {
        // Email is the rider profile ownership key (riderAccess.ts). As on
        // PATCH /riders/:id, only the club that added the rider may change it.
        const [existing] = await tx.select({ email: ridersTable.email, clubId: ridersTable.clubId })
          .from(ridersTable).where(eq(ridersTable.id, cloudId));
        const current = (existing?.email ?? "").trim().toLowerCase();
        const next = (supplied.email == null ? "" : String(supplied.email)).trim().toLowerCase();
        if (existing && existing.clubId !== clubId && next !== current) delete supplied.email;
      }
      if (cloudId) {
        // Empty strings and nulls are intentional profile edits; only omitted
        // fields are excluded from the update.
        if (Object.keys(supplied).length) {
          await tx.update(ridersTable).set(supplied as any).where(eq(ridersTable.id, cloudId));
        }
      } else {
        const [created] = await tx.insert(ridersTable).values({
          clubId,
          firstName: r.firstName ?? "",
          lastName: r.lastName ?? "",
          ...Object.fromEntries(Object.entries(supplied).filter(([key]) => key !== "firstName" && key !== "lastName")),
        }).returning({ id: ridersTable.id });
        cloudId = created.id;
      }
      if (Array.isArray(r.transponders)) {
        const conflicts = await replaceRiderTransponders(tx as unknown as typeof db, cloudId, r.transponders);
        for (const c of conflicts) results.transponderConflicts.push({ riderId: cloudId, ...c });
      }
      await tx.insert(offlineRiderIdentitiesTable).values({
        clubId, clientIdentity: r.clientIdentity, riderId: cloudId,
      }).onConflictDoNothing();
      resolvedRiderIds.set(localId, cloudId);
      riderIdMap[String(localId)] = cloudId;
      results.ridersUpdated++;
    }
    const cloudRiderId = (id: number) => resolvedRiderIds.get(id) ?? id;

    // Every check-in, tag and registration must be for a rider this club may act
    // on: one resolved or created by this sync, or one already tied to the club.
    // Otherwise a numeric id (an unmapped local id, or a forged one) could attach
    // another club's rider to this club and expose or change their profile.
    const syncedRiderIds = new Set(resolvedRiderIds.values());
    const otherRiderIds = new Set<number>();
    for (const row of [...checkins, ...rfidAssignments, ...registrations]) {
      const id = cloudRiderId(Number(row.riderId));
      if (!syncedRiderIds.has(id)) otherRiderIds.add(id);
    }
    const tiedRiderIds = await ridersTiedToClub(otherRiderIds, clubId);
    const riderAllowed = (id: number) => syncedRiderIds.has(id) || tiedRiderIds.has(id);
    const refuse = (riderId: number) => {
      results.skipped++;
      if (!results.refusedRiderIds.includes(riderId)) results.refusedRiderIds.push(riderId);
    };

    // ── Checkins ──────────────────────────────────────────────────────────────
    for (const c of checkins) {
      c.riderId = cloudRiderId(Number(c.riderId));
      if (!c.eventId) { results.skipped++; continue; }
      if (!riderAllowed(c.riderId)) { refuse(c.riderId); continue; }
      const checkedIn  = Boolean(c.checkedIn);
      const rfidLinked = Boolean(c.rfidLinked);
      const checkedInAt = c.checkedInAt ? new Date(c.checkedInAt) : null;

      if (c.id <= checkinWatermark) {
        // Cloud-originated row — UPDATE in place
        await tx
          .update(checkinsTable)
          .set({
            checkedIn,
            checkedInAt,
            rfidNumber: c.rfidNumber ?? null,
            rfidLinked,
            bibNumber:  c.bibNumber  ?? null,
          })
          .where(and(eq(checkinsTable.id, c.id), eq(checkinsTable.eventId, c.eventId)));
        results.checkinsUpdated++;
      } else {
        // Locally-created row — find by natural key, then INSERT or UPDATE
        const [existing] = await tx
          .select({ id: checkinsTable.id })
          .from(checkinsTable)
          .where(
            and(
              eq(checkinsTable.eventId, c.eventId),
              eq(checkinsTable.riderId, c.riderId),
            ),
          );

        if (existing) {
          await tx
            .update(checkinsTable)
            .set({
              checkedIn,
              checkedInAt,
              rfidNumber: c.rfidNumber ?? null,
              rfidLinked,
              bibNumber:  c.bibNumber  ?? null,
            })
            .where(eq(checkinsTable.id, existing.id));
          results.checkinsUpdated++;
        } else {
          await tx.insert(checkinsTable).values({
            eventId:    c.eventId,
            riderId:    c.riderId,
            raceClass:  c.raceClass,
            bibNumber:  c.bibNumber  ?? null,
            checkedIn,
            checkedInAt,
            rfidNumber: c.rfidNumber ?? null,
            rfidLinked,
          });
          results.checkinsInserted++;
        }
      }
    }

    // ── RFID Assignments ──────────────────────────────────────────────────────
    // Always upsert by natural key (rider_id, event_id) — avoids ID conflicts
    for (const r of rfidAssignments) {
      r.riderId = cloudRiderId(Number(r.riderId));
      if (!riderAllowed(r.riderId)) { refuse(r.riderId); continue; }
      if (r.id <= rfidWatermark) {
        // Cloud-originated — UPDATE rfid_number by id, within this club's event
        // (or, with no event, only the same allowed rider's row).
        await tx
          .update(rfidAssignmentsTable)
          .set({ rfidNumber: r.rfidNumber })
          .where(r.eventId != null
            ? and(eq(rfidAssignmentsTable.id, r.id), eq(rfidAssignmentsTable.eventId, r.eventId))
            : and(eq(rfidAssignmentsTable.id, r.id), isNull(rfidAssignmentsTable.eventId), eq(rfidAssignmentsTable.riderId, r.riderId)));
        results.rfidUpserted++;
      } else {
        // Locally-created — find by (rider_id, event_id), INSERT or UPDATE
        const conditions = r.eventId != null
          ? and(
              eq(rfidAssignmentsTable.riderId, r.riderId),
              eq(rfidAssignmentsTable.eventId, r.eventId),
            )
          : eq(rfidAssignmentsTable.riderId, r.riderId);

        const [existing] = await tx
          .select({ id: rfidAssignmentsTable.id })
          .from(rfidAssignmentsTable)
          .where(conditions!);

        if (existing) {
          await tx
            .update(rfidAssignmentsTable)
            .set({ rfidNumber: r.rfidNumber })
            .where(eq(rfidAssignmentsTable.id, existing.id));
        } else {
          await tx.insert(rfidAssignmentsTable).values({
            riderId:    r.riderId,
            rfidNumber: r.rfidNumber,
            eventId:    r.eventId ?? null,
            assignedAt: r.assignedAt ? new Date(r.assignedAt) : new Date(),
          });
        }
        results.rfidUpserted++;
      }
    }

    // ── Registrations ─────────────────────────────────────────────────────────
    for (const r of registrations) {
      r.riderId = cloudRiderId(Number(r.riderId));
      if (!r.eventId) { results.skipped++; continue; }
      if (!riderAllowed(r.riderId)) { refuse(r.riderId); continue; }
      if (r.id <= registrationWatermark) {
        // Cloud-originated — UPDATE only race-day fields (bib + status)
        await tx
          .update(registrationsTable)
          .set({
            bibNumber: r.bibNumber ?? null,
            // A cancellation (void) made online stays void; the desktop's copy
            // may be from before it.
            status: sql`case when ${registrationsTable.status} = 'void' then 'void' else ${r.status ?? "confirmed"} end`,
          })
          .where(and(eq(registrationsTable.id, r.id), eq(registrationsTable.eventId, Number(r.eventId))));
        results.registrationsUpdated++;
      } else {
        // Locally-created walk-in — INSERT if not already present by (event, rider, class)
        const [existing] = await tx
          .select({ id: registrationsTable.id })
          .from(registrationsTable)
          .where(
            and(
              eq(registrationsTable.eventId,   r.eventId),
              eq(registrationsTable.riderId,   r.riderId),
              eq(registrationsTable.raceClass, r.raceClass),
            ),
          );

        if (existing) {
          await tx
            .update(registrationsTable)
            .set({
              bibNumber: r.bibNumber ?? null,
              status:    r.status    ?? "confirmed",
            })
            .where(eq(registrationsTable.id, existing.id));
          results.registrationsUpdated++;
        } else {
          await tx.insert(registrationsTable).values({
            eventId:   r.eventId,
            riderId:   r.riderId,
            raceClass: r.raceClass,
            bibNumber: r.bibNumber ?? null,
            status:    r.status    ?? "confirmed",
          });
          results.registrationsInserted++;
        }
      }
    }

  });

  const syncedAt = new Date().toISOString();

  req.log.info({ clubId, results }, "local-mode sync complete");

  return res.json({ ok: true, syncedAt, results, riderIdMap });
});

export default router;
