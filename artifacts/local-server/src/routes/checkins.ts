import { Router } from "express";
import { getDb, parseBool } from "../db";
import { paidAddonsAtEvent } from "../lib/addons";
import { isValidActiveTransponderIdentifier } from "@workspace/api-zod";
import { markRiderFieldsDirty } from "../rider-profile-dirty";
import { fulfillRmTrackr } from "../lib/rm-trackr";
import { signedWaiverEmails } from "./waivers";
import { addRiderTransponderIfFree, listTranspondersForRiders } from "../lib/rider-transponders";
import { heldTagsForCheckin, missingCheckinTag, missingCheckinTagMessage } from "../lib/checkin-tag-requirement";

const router = Router();

router.get("/events/:eventId/checkins", (req, res) => {
  const userId = (req.session as any).userId;
  if (!userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const eventId = Number(req.params.eventId);
  const db = getDb();

  const regs = db
    .prepare(
      `SELECT
        r.id          AS registrationId,
        r.rider_id    AS riderId,
        r.race_class  AS raceClass,
        r.bib_number  AS registrationBib,
        r.mylaps_transponder_number AS transponderNumber,
        r.transponder_rental AS transponderRental,
        r.rfid_sticker_purchased AS rfidStickerPurchased,
        r.rm_trackr_purchased AS rmTrackrPurchased,
        r.rm_trackr_fulfilled_at AS rmTrackrFulfilledAt,
        r.rm_trackr_transponder AS rmTrackrTransponder,
        r.payment_status AS paymentStatus,
        r.transponder_returned AS transponderReturned,
        r.addons_paid AS addonsPaid,
        r.team_name AS teamName,
        (SELECT COUNT(*) FROM team_members tm JOIN registrations tr ON tr.id = tm.registration_id
          WHERE tr.event_id = r.event_id AND tr.rider_id = r.rider_id) AS teamRiders,
        (SELECT COUNT(*) FROM team_members tm JOIN registrations tr ON tr.id = tm.registration_id
          WHERE tr.event_id = r.event_id AND tr.rider_id = r.rider_id
            AND (COALESCE(tm.rfid_number, '') != '' OR COALESCE(tm.trackr_number, '') != '')) AS teamRidersWithNumbers,
        ri.first_name AS firstName,
        ri.last_name  AS lastName,
        ri.email,
        ri.phone
       FROM registrations r
       LEFT JOIN riders ri ON r.rider_id = ri.id
       WHERE r.event_id = ? AND COALESCE(r.status, 'confirmed') != 'void'
       ORDER BY ri.last_name`,
    )
    .all(eventId) as Record<string, unknown>[];

  if (regs.length === 0) return res.json([]);

  const checkinRows = db
    .prepare(
      "SELECT * FROM checkins WHERE event_id = ? ORDER BY id ASC",
    )
    .all(eventId) as Record<string, unknown>[];

  const checkinByRider = new Map<number, Record<string, unknown>>();
  // Rider said their RM TrackR / RFID numbers are wrong at Quick Check-In (any class entry).
  const flaggedByRider = new Map<number, string>();
  for (const c of checkinRows) {
    const rid = c.rider_id as number;
    if (!checkinByRider.has(rid)) checkinByRider.set(rid, c);
    if (typeof c.numbers_flagged_at === "string" && c.numbers_flagged_at) flaggedByRider.set(rid, c.numbers_flagged_at);
  }

  // Signed waivers (pulled from the cloud or signed here at check-in), matched
  // by rider email the same way the cloud does.
  const signedEmails = signedWaiverEmails(db, eventId);
  const addonsPaidFor = paidAddonsAtEvent(eventId);

  // RFID stickers assigned for this event. An event can use RM TrackR loops and
  // RFID readers together, so a rider may have a transponder and a sticker.
  // Stickers only: a rental transponder link has an expiry.
  const stickerByRider = new Map<number, string>();
  for (const a of db.prepare("SELECT rider_id, rfid_number FROM rfid_assignments WHERE event_id = ? AND expires_at IS NULL ORDER BY id ASC").all(eventId) as Array<{ rider_id: number; rfid_number: string }>) {
    stickerByRider.set(a.rider_id, a.rfid_number);
  }

  // Every RM TrackR / sticker each rider owns (any of them times them), offered at check-in.
  const ownedByRider = listTranspondersForRiders(db, [...new Set(regs.map((r) => Number(r.riderId)))]);
  return res.json(
    regs.map((r) => {
      const c = checkinByRider.get(r.riderId as number);
      const riderEmail = typeof r.email === "string" ? r.email.toLowerCase() : null;
      const timingNumber = (c?.rfid_number as string | null | undefined) ?? (r.transponderNumber as string | null) ?? null;
      // Same split as the cloud: a value that isn't a valid RM TrackR ID is an RFID sticker.
      const regValue = typeof r.transponderNumber === "string" ? r.transponderNumber.trim() || null : null;
      const regIsTransponder = regValue != null && isValidActiveTransponderIdentifier(regValue);
      const transponderOnly = regIsTransponder ? regValue : null;
      const sticker = stickerByRider.get(r.riderId as number) ?? null;
      const rfidTag = (sticker && sticker.trim().toLowerCase() !== transponderOnly?.toLowerCase() ? sticker : null) ?? (regIsTransponder ? null : regValue);
      return {
        id: c?.id ?? null,
        eventId,
        riderId: r.riderId,
        registrationId: r.registrationId,
        riderName: `${r.firstName ?? ""} ${r.lastName ?? ""}`.trim(),
        raceClass: r.raceClass,
        registrationBib: r.registrationBib ?? null,
        bibNumber: r.registrationBib ?? (c?.bib_number ?? null),
        email: r.email ?? null,
        phone: r.phone ?? null,
        // Each kind of tag on its own (rfidNumber below is whichever was set last).
        transponderNumber: transponderOnly,
        rfidTag,
        myLapsTransponderNumber: r.transponderNumber ?? null,
        transponderRental: parseBool(r.transponderRental as number),
        rfidStickerPurchased: parseBool(r.rfidStickerPurchased as number),
        rmTrackrPurchased: parseBool(r.rmTrackrPurchased as number),
        rmTrackrFulfilledAt: r.rmTrackrFulfilledAt ?? null,
        rmTrackrTransponder: r.rmTrackrTransponder ?? null,
        paymentStatus: r.paymentStatus ?? null,
        // Same fields as the cloud, so check-in knows what still has to be collected.
        transponderReturned: parseBool(r.transponderReturned as number),
        addonsPaid: addonsPaidFor(Number(r.registrationId), Number(r.riderId), r.addonsPaid),
        teamName: r.teamName ?? null,
        teamRiders: Number(r.teamRiders) || 0,
        teamRidersWithNumbers: Number(r.teamRidersWithNumbers) || 0,
        checkedIn: parseBool(c?.checked_in as number),
        checkedInAt: c?.checked_in_at ?? null,
        rfidNumber: timingNumber,
        rfidLinked: parseBool(c?.rfid_linked as number) || !!timingNumber,
        numbersFlaggedAt: flaggedByRider.get(r.riderId as number) ?? null,
        ownedTransponders: (ownedByRider.get(Number(r.riderId)) ?? []).map((t) => ({ number: t.number, kind: t.kind, label: t.label })),
        waiverSigned: riderEmail ? signedEmails.has(riderEmail) : false,
      };
    }),
  );
});

router.post("/events/:eventId/checkins", (req, res) => {
  const userId = (req.session as any).userId;
  if (!userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const eventId = Number(req.params.eventId);
  const { riderId, rfidNumber, bibNumber, checkedIn } = req.body;
  if (!riderId) return res.status(400).json({ error: "Pick a rider first." });
  // `checkedIn: false` un-checks the rider (e.g. dragging a pool rider to the
  // trash). Any other value, including omitted, checks the rider in.
  const uncheck = checkedIn === false;

  const db = getDb();

  const reg = db
    .prepare(
      "SELECT race_class, bib_number FROM registrations WHERE event_id = ? AND rider_id = ? LIMIT 1",
    )
    .get(eventId, Number(riderId)) as
    | { race_class: string; bib_number: string | null }
    | undefined;

  const raceClass = reg?.race_class ?? "Unknown";
  const regBib = reg?.bib_number ?? null;

  const existing = db
    .prepare(
      "SELECT * FROM checkins WHERE event_id = ? AND rider_id = ? ORDER BY id ASC LIMIT 1",
    )
    .get(eventId, Number(riderId)) as Record<string, unknown> | undefined;

  // "Require transponder (or RFID tag #) for check-in", as on the cloud: refuse
  // until the rider has a number of the kind the event's technology uses.
  if (!uncheck && !(existing && Number(existing.checked_in) === 1)) {
    const evt = db.prepare("SELECT require_transponder, timing_technology, group_race FROM events WHERE id = ?")
      .get(eventId) as { require_transponder: number; timing_technology: string | null; group_race: number } | undefined;
    if (evt?.require_transponder === 1) {
      const groupRace = evt.group_race === 1;
      const held = heldTagsForCheckin(db, eventId, Number(riderId), { groupRace, extraNumber: rfidNumber ? String(rfidNumber) : null });
      const missing = missingCheckinTag(true, evt.timing_technology, held);
      if (missing) {
        let name = "";
        if (groupRace) {
          name = (db.prepare("SELECT team_name FROM registrations WHERE event_id = ? AND rider_id = ? LIMIT 1").get(eventId, Number(riderId)) as { team_name: string | null } | undefined)?.team_name ?? "";
        } else {
          const r = db.prepare("SELECT first_name, last_name FROM riders WHERE id = ?").get(Number(riderId)) as { first_name: string; last_name: string } | undefined;
          name = `${r?.first_name ?? ""} ${r?.last_name ?? ""}`;
        }
        return res.status(409).json({ error: missingCheckinTagMessage(missing, name, groupRace), code: "timing_number_required", missing });
      }
    }
  }

  const now = new Date().toISOString();
  const finalBib =
    bibNumber !== undefined ? bibNumber || null : regBib;

  let checkin: Record<string, unknown>;

  if (uncheck && !existing) {
    // Nothing to un-check: never insert a row just to mark it not checked in.
    return res.json({
      id: null,
      eventId,
      riderId: Number(riderId),
      riderName: "",
      raceClass,
      bibNumber: regBib,
      checkedIn: false,
      checkedInAt: null,
      rfidNumber: null,
      rfidLinked: false,
    });
  }

  if (existing) {
    const updates: string[] = uncheck
      ? ["checked_in = 0", "checked_in_at = NULL"]
      : ["checked_in = 1", "checked_in_at = ?"];
    const params: unknown[] = uncheck ? [] : [now];

    if (rfidNumber !== undefined) {
      updates.push("rfid_number = ?", "rfid_linked = ?");
      params.push(rfidNumber || null, rfidNumber ? 1 : 0);
    }
    if (bibNumber !== undefined) {
      updates.push("bib_number = ?");
      params.push(bibNumber || null);
    }

    params.push(existing.id);
    db.prepare(
      `UPDATE checkins SET ${updates.join(", ")} WHERE id = ?`,
    ).run(...(params as any[]));

    checkin = db
      .prepare("SELECT * FROM checkins WHERE id = ?")
      .get(existing.id) as Record<string, unknown>;
  } else {
    const result = db
      .prepare(
        `INSERT INTO checkins
           (event_id, rider_id, race_class, bib_number, checked_in, checked_in_at, rfid_number, rfid_linked)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(
        eventId,
        Number(riderId),
        raceClass,
        finalBib,
        now,
        rfidNumber || null,
        rfidNumber ? 1 : 0,
      );
    checkin = db
      .prepare("SELECT * FROM checkins WHERE id = ?")
      .get(result.lastInsertRowid) as Record<string, unknown>;
  }

  if (rfidNumber) {
    // Joins the rider's transponders (they may own several) unless another rider owns it.
    const isTransponder = !!db.prepare(
      "SELECT 1 FROM registrations WHERE event_id = ? AND rider_id = ? AND lower(trim(mylaps_transponder_number)) = lower(trim(?)) LIMIT 1",
    ).get(eventId, Number(riderId), String(rfidNumber));
    if (addRiderTransponderIfFree(db, Number(riderId), String(rfidNumber), isTransponder ? "trackr" : "rfid")) {
      markRiderFieldsDirty(db, Number(riderId), ["transponders"]);
    }
    fulfillRmTrackr(db, eventId, Number(riderId), rfidNumber);
  }

  const bibToSync = checkin.bib_number as string | null;
  if (bibToSync) {
    db.prepare(
      "UPDATE registrations SET bib_number = ? WHERE event_id = ? AND rider_id = ?",
    ).run(bibToSync, eventId, Number(riderId));
  }

  const rider = db
    .prepare("SELECT first_name, last_name FROM riders WHERE id = ?")
    .get(Number(riderId)) as { first_name: string; last_name: string } | undefined;

  return res.json({
    id: checkin.id,
    eventId: checkin.event_id,
    riderId: checkin.rider_id,
    riderName: rider
      ? `${rider.first_name} ${rider.last_name}`
      : "",
    raceClass: checkin.race_class,
    bibNumber: checkin.bib_number,
    checkedIn: parseBool(checkin.checked_in as number),
    checkedInAt: checkin.checked_in_at ?? null,
    rfidNumber: checkin.rfid_number ?? null,
    rfidLinked: parseBool(checkin.rfid_linked as number),
  });
});

export default router;
