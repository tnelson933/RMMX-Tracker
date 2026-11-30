import { Router } from "express";
import { trackrFieldProblem } from "../lib/trackr-registry";
import { normalizeActiveTransponderIdentifier } from "@workspace/api-zod";
import { getDb, parseJsonArr } from "../db";
import { formatLapTime } from "./timing";
import { markRiderFieldsDirty } from "../rider-profile-dirty";
import { fulfillRmTrackr } from "../lib/rm-trackr";
import { addRiderTransponder, addRiderTransponderIfFree } from "../lib/rider-transponders";

const router = Router();

router.get("/rfid", (req, res) => {
  const userId = (req.session as any).userId;
  if (!userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const db = getDb();
  const user = db
    .prepare("SELECT club_id FROM users WHERE id = ?")
    .get(userId) as { club_id: number } | undefined;
  if (!user) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const { eventId, riderId, assignmentType } = req.query;
  const isActiveTransponder = assignmentType === "active_transponder";
  if (assignmentType != null && assignmentType !== "rfid" && !isActiveTransponder) {
    return res.status(400).json({ error: "Choose RFID sticker or active transponder." });
  }

  if (isActiveTransponder) {
    if (!eventId) {
      return res.status(400).json({
        error: "Choose an event for this transponder.",
      });
    }
    const activeRows = db
      .prepare(
        `SELECT reg.id, reg.rider_id, reg.mylaps_transponder_number,
                reg.created_at, r.first_name, r.last_name
         FROM registrations reg
         LEFT JOIN riders r ON r.id = reg.rider_id
         INNER JOIN events e ON e.id = reg.event_id
         WHERE reg.event_id = ? AND e.club_id = ?
           AND reg.mylaps_transponder_number IS NOT NULL
         ORDER BY reg.id`,
      )
      .all(Number(eventId), user.club_id) as Record<string, unknown>[];
    const byRider = new Map<number, Record<string, unknown>>();
    for (const row of activeRows) {
      const activeRiderId = Number(row.rider_id);
      if (!byRider.has(activeRiderId)) byRider.set(activeRiderId, row);
    }
    return res.json(
      [...byRider.values()].map((row) => ({
        id: row.id,
        riderId: row.rider_id,
        riderName: `${row.first_name ?? ""} ${row.last_name ?? ""}`.trim(),
        rfidNumber: row.mylaps_transponder_number,
        eventId: Number(eventId),
        assignedAt: row.created_at ?? null,
      })),
    );
  }

  let sql =
    "SELECT ra.id, ra.rider_id, ra.event_id, ra.rfid_number, ra.assigned_at, " +
    "r.first_name, r.last_name " +
    "FROM rfid_assignments ra " +
    "LEFT JOIN riders r ON r.id = ra.rider_id " +
    "INNER JOIN events e ON e.id = ra.event_id " +
    // A rental's tag link ends when its rental expires (as on the website).
    "WHERE e.club_id = ? AND (ra.expires_at IS NULL OR julianday(ra.expires_at) > julianday('now'))";
  const params: (number | string)[] = [user.club_id];

  if (eventId) {
    sql += " AND ra.event_id = ?";
    params.push(Number(eventId));
  }
  if (riderId) {
    sql += " AND ra.rider_id = ?";
    params.push(Number(riderId));
  }

  const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];

  return res.json(
    rows.map((r) => ({
      id: r.id,
      riderId: r.rider_id,
      riderName: `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim(),
      rfidNumber: r.rfid_number,
      eventId: r.event_id,
      assignedAt: r.assigned_at ?? null,
    })),
  );
});

router.post("/rfid", (req, res) => {
  const userId = (req.session as any).userId;
  if (!userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const { riderId, rfidNumber, eventId, assignmentType } = req.body;
  if (!riderId || !rfidNumber) {
    return res.status(400).json({ error: "Pick a rider and enter a tag number." });
  }
  const isActiveTransponder = assignmentType === "active_transponder";
  if (assignmentType != null && assignmentType !== "rfid" && !isActiveTransponder) {
    return res.status(400).json({ error: "Choose RFID sticker or active transponder." });
  }

  const db = getDb();
  const numRiderId = Number(riderId);
  const numEventId = eventId ? Number(eventId) : null;

  if (isActiveTransponder) {
    const activeTransponderNumber =
      normalizeActiveTransponderIdentifier(rfidNumber);
    if (!activeTransponderNumber) {
      return res.status(400).json({
        error: "Enter the ID printed on the transponder (up to 9 numbers or letters A–F).",
      });
    }
    { const registryProblem = trackrFieldProblem(getDb(), activeTransponderNumber); if (registryProblem) return res.status(422).json({ error: registryProblem }); }

    if (numEventId) {
      const conflict = db
        .prepare(
          `SELECT rider_id FROM registrations
           WHERE event_id = ?
             AND lower(trim(mylaps_transponder_number)) = ?
             AND rider_id != ?
           LIMIT 1`,
        )
        .get(numEventId, activeTransponderNumber, numRiderId) as
        | { rider_id: number }
        | undefined;
      if (conflict) {
        return res.status(409).json({
          error: `Transponder ${activeTransponderNumber} is already assigned to another rider for this event`,
        });
      }
    }

    // Joins the rider's transponders (they may own several); never replaces a saved one
    // or takes one another rider owns (the event entry still times them here).
    if (!numEventId) {
      // Straight onto the profile: a number another rider owns is refused, saying whose.
      const taken = addRiderTransponder(db, numRiderId, { number: activeTransponderNumber, kind: "trackr", label: null });
      if (!taken.ok) return res.status(409).json({ error: taken.error });
      if (taken.created) markRiderFieldsDirty(db, numRiderId, ["transponders"]);
    } else if (addRiderTransponderIfFree(db, Number(numRiderId), activeTransponderNumber, "trackr")) {
      markRiderFieldsDirty(db, numRiderId, ["transponders"]);
    }

    if (numEventId) {
      db.prepare(
        `UPDATE registrations SET mylaps_transponder_number = ?
         WHERE event_id = ? AND rider_id = ?`,
      ).run(activeTransponderNumber, numEventId, numRiderId);
      db.prepare(
        `UPDATE checkins SET rfid_number = ?, rfid_linked = 1
         WHERE event_id = ? AND rider_id = ?`,
      ).run(activeTransponderNumber, numEventId, numRiderId);
      fulfillRmTrackr(db, numEventId, numRiderId, activeTransponderNumber);
    }

    const rider = db
      .prepare("SELECT first_name, last_name FROM riders WHERE id = ?")
      .get(numRiderId) as
      | { first_name: string; last_name: string }
      | undefined;
    return res.status(201).json({
      id: numRiderId,
      riderId: numRiderId,
      riderName: rider
        ? `${rider.first_name ?? ""} ${rider.last_name ?? ""}`.trim()
        : "",
      rfidNumber: activeTransponderNumber,
      eventId: numEventId,
      assignedAt: new Date().toISOString(),
    });
  }

  if (numEventId) {
    const conflict = db
      .prepare(
        "SELECT id FROM rfid_assignments WHERE rfid_number = ? AND event_id = ? AND rider_id != ?",
      )
      .get(rfidNumber, numEventId, numRiderId) as Record<string, unknown> | undefined;

    if (conflict) {
      return res
        .status(409)
        .json({ error: `Tag ${rfidNumber} is already assigned to another rider for this event` });
    }

    const existing = db
      .prepare("SELECT id FROM rfid_assignments WHERE rider_id = ? AND event_id = ?")
      .get(numRiderId, numEventId) as { id: number } | undefined;

    if (existing) {
      db.prepare("UPDATE rfid_assignments SET rfid_number = ? WHERE id = ?").run(
        rfidNumber,
        existing.id,
      );
    } else {
      db.prepare(
        "INSERT INTO rfid_assignments (rider_id, event_id, rfid_number) VALUES (?, ?, ?)",
      ).run(numRiderId, numEventId, rfidNumber);
    }
  }

  // Joins the rider's transponders (they may own several); never replaces a saved one
  // or takes one another rider owns (the event entry still times them here).
  if (addRiderTransponderIfFree(db, Number(numRiderId), rfidNumber, "rfid")) markRiderFieldsDirty(db, numRiderId, ["transponders"]);

  if (numEventId) {
    db.prepare(
      "UPDATE checkins SET rfid_number = ?, rfid_linked = 1 WHERE event_id = ? AND rider_id = ?",
    ).run(rfidNumber, numEventId, numRiderId);
    // A sticker never fulfils an RM TrackR purchase (a rider may have both).
  }

  const assignmentRow = numEventId
    ? (db
        .prepare("SELECT * FROM rfid_assignments WHERE rider_id = ? AND event_id = ? LIMIT 1")
        .get(numRiderId, numEventId) as any)
    : null;

  const rider = db.prepare("SELECT * FROM riders WHERE id = ?").get(numRiderId) as any;
  const riderName = rider
    ? `${rider.first_name ?? ""} ${rider.last_name ?? ""}`.trim()
    : "";

  if (rider) {
    db.prepare(
      "UPDATE practice_crossings SET rider_id = ?, rider_name = ?, bib_number = ? WHERE rfid_number = ? AND rider_id IS NULL",
    ).run(numRiderId, riderName, rider.bib_number ?? null, rfidNumber);

    const unidentifiedMotos = db
      .prepare(
        "SELECT DISTINCT moto_id FROM lap_crossings WHERE rfid_number = ? AND rider_id IS NULL",
      )
      .all(rfidNumber) as { moto_id: number }[];

    if (unidentifiedMotos.length > 0) {
      db.prepare(
        "UPDATE lap_crossings SET rider_id = ? WHERE rfid_number = ? AND rider_id IS NULL",
      ).run(numRiderId, rfidNumber);

      for (const { moto_id } of unidentifiedMotos) {
        const moto = db.prepare("SELECT * FROM motos WHERE id = ?").get(moto_id) as any;
        if (!moto) continue;

        const riderCrossings = db
          .prepare(
            "SELECT * FROM lap_crossings WHERE moto_id = ? AND rider_id = ? ORDER BY crossing_time ASC",
          )
          .all(moto_id, numRiderId) as any[];

        const checkin =
          (db
            .prepare(
              "SELECT bib_number FROM checkins WHERE event_id = ? AND rider_id = ? AND race_class = ? LIMIT 1",
            )
            .get(moto.event_id, numRiderId, moto.race_class) as any) ??
          (db
            .prepare(
              "SELECT bib_number FROM checkins WHERE event_id = ? AND rider_id = ? LIMIT 1",
            )
            .get(moto.event_id, numRiderId) as any);

        const allLapTimes = riderCrossings
          .map((c: any) => c.lap_time_ms)
          .filter((t: any): t is number => t !== null && t !== undefined);
        // Only a fixed-lap race is capped to its lap count; a timed race keeps every lap (as on the website).
        const lapCap = moto.lap_count != null && moto.lap_count > 0 && !moto.time_limit_ms ? Number(moto.lap_count) : null;
        const lapTimes = lapCap != null ? allLapTimes.slice(0, lapCap) : allLapTimes;
        const totalMs = lapTimes.reduce((s: number, t: number) => s + t, 0);

        const existing = db
          .prepare("SELECT * FROM race_results WHERE moto_id = ? AND rider_id = ? LIMIT 1")
          .get(moto_id, numRiderId) as any;

        if (existing) {
          // The rider's laps are rebuilt from every crossing now theirs, as on the website.
          db.prepare(
            "UPDATE race_results SET lap_times = ?, total_time = ?, bib_number = ? WHERE id = ?",
          ).run(
            JSON.stringify(lapTimes),
            lapTimes.length ? formatLapTime(totalMs) : null,
            checkin?.bib_number ?? null,
            existing.id,
          );
        } else {
          db.prepare(
            `INSERT INTO race_results
               (event_id, moto_id, rider_id, race_class, position, bib_number, lap_times, total_time, dnf, dns)
             VALUES (?, ?, ?, ?, 999, ?, ?, ?, 0, 0)`,
          ).run(
            moto.event_id,
            moto_id,
            numRiderId,
            moto.race_class,
            checkin?.bib_number ?? null,
            JSON.stringify(lapTimes),
            lapTimes.length ? formatLapTime(totalMs) : null,
          );
        }

        const allResults = db
          .prepare("SELECT id, lap_times FROM race_results WHERE moto_id = ?")
          .all(moto_id) as any[];

        const sorted = allResults
          .map((r: any) => {
            const laps = parseJsonArr<number>(r.lap_times);
            return {
              id: r.id,
              laps: laps.length,
              totalMs: laps.reduce((s: number, t: number) => s + t, 0),
            };
          })
          .sort((a, b) => b.laps - a.laps || a.totalMs - b.totalMs);

        const updatePos = db.prepare("UPDATE race_results SET position = ? WHERE id = ?");
        for (let i = 0; i < sorted.length; i++) {
          updatePos.run(i + 1, sorted[i].id);
        }
      }
    }
  }

  return res.status(201).json({
    id: assignmentRow?.id ?? null,
    riderId: numRiderId,
    riderName,
    rfidNumber,
    eventId: numEventId,
    assignedAt: assignmentRow?.assigned_at ?? null,
  });
});

router.post("/rfid/assign", (req, res) => {
  const userId = (req.session as any).userId;
  if (!userId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });

  const { riderId, rfidNumber, eventId } = req.body;
  if (!riderId || !rfidNumber) {
    return res.status(400).json({ error: "riderId and rfidNumber required" });
  }

  const db = getDb();
  const numRiderId = Number(riderId);
  const numEventId = eventId ? Number(eventId) : null;

  if (numEventId) {
    const conflict = db
      .prepare(
        "SELECT id FROM rfid_assignments WHERE rfid_number = ? AND event_id = ? AND rider_id != ?",
      )
      .get(rfidNumber, numEventId, numRiderId) as Record<string, unknown> | undefined;

    if (conflict) {
      return res
        .status(409)
        .json({ error: `Tag ${rfidNumber} is already assigned to another rider for this event` });
    }

    const existing = db
      .prepare("SELECT id FROM rfid_assignments WHERE rider_id = ? AND event_id = ?")
      .get(numRiderId, numEventId) as { id: number } | undefined;

    if (existing) {
      db.prepare("UPDATE rfid_assignments SET rfid_number = ? WHERE id = ?").run(
        rfidNumber,
        existing.id,
      );
    } else {
      db.prepare(
        "INSERT INTO rfid_assignments (rider_id, event_id, rfid_number) VALUES (?, ?, ?)",
      ).run(numRiderId, numEventId, rfidNumber);
    }
  }

  // Joins the rider's transponders (they may own several); never replaces a saved one
  // or takes one another rider owns (the event entry still times them here).
  if (addRiderTransponderIfFree(db, Number(numRiderId), rfidNumber, "rfid")) markRiderFieldsDirty(db, numRiderId, ["transponders"]);
  return res.json({ ok: true, riderId: numRiderId, rfidNumber, eventId: numEventId });
});

export default router;
