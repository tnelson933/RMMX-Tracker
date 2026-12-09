/**
 * Characterization: the desktop's discount codes (public code check in
 * routes/comp-codes.ts, the club's code editor in routes/discount-codes.ts) on
 * the shared fixtures, through the real routers against a real SQLite file.
 * The website's side is api-server/src/lib/discountCharacterization.test.ts.
 * DISCOUNT_REPORT=1 prints each outcome.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { DISCOUNT_FIXTURES, type DiscountOutcome, type DiscountStep } from "@workspace/race-day-engine/discount-fixtures";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-discount-char-"));
process.env.SQLITE_FILE = path.join(dir, "test.db");

const { getDb } = await import("../db");
const { initDb } = await import("../db-init");
initDb();
const db = getDb();
const { default: compCodesRouter } = await import("./comp-codes");
const { default: discountCodesRouter } = await import("./discount-codes");

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as any).session = { userId: Number(req.headers["x-user"]) || undefined };
  next();
});
app.use(compCodesRouter);
app.use(discountCodesRouter);
const server = app.listen(0);
const port = (server.address() as AddressInfo).port;

after(() => {
  server.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

let n = 0;
for (const fx of DISCOUNT_FIXTURES) {
  const i = ++n;
  test(`desktop: ${fx.name}`, async () => {
    const b = 100 + i * 20;
    const club = b, otherClub = b + 1;
    const userId = b;
    const event = b, otherEvent = b + 1, otherClubEvent = b + 2;
    const cat = { entry: b, practice: b + 1, foreign: b + 2 };
    const rider = { clubRider: b, otherClubRider: b + 1, unlinkedRider: b + 2 };

    db.prepare("INSERT INTO clubs (id, name) VALUES (?, 'Discount club'), (?, 'Other club')").run(club, otherClub);
    db.prepare("INSERT INTO users (id, club_id, email, role) VALUES (?, ?, ?, 'organizer')").run(userId, club, `char${userId}@example.test`);
    db.prepare("INSERT INTO discount_categories (id, club_id, name) VALUES (?, ?, 'Entry Fees'), (?, ?, 'Practice'), (?, ?, 'Entry Fees')")
      .run(cat.entry, club, cat.practice, club, cat.foreign, otherClub);
    const entryCat = fx.entryFeeCategory ? cat[fx.entryFeeCategory] : null;
    db.prepare(
      `INSERT INTO events (id, club_id, name, date, entry_fee_category_id) VALUES
         (?, ?, 'Char', '2027-03-01', ?), (?, ?, 'Other', '2027-03-08', NULL), (?, ?, 'Elsewhere', '2027-03-01', NULL)`,
    ).run(event, club, entryCat, otherEvent, club, otherClubEvent, otherClub);
    for (const [name, id] of Object.entries(rider)) {
      db.prepare("INSERT INTO riders (id, first_name, last_name, email) VALUES (?, 'R', ?, ?)").run(id, name, `${name}${id}@example.test`);
    }
    db.prepare("INSERT INTO registrations (event_id, rider_id, race_class) VALUES (?, ?, 'Pro'), (?, ?, 'Pro')")
      .run(event, rider.clubRider, otherClubEvent, rider.otherClubRider);

    const codeIds = new Map<string, number>();
    for (const [k, c] of (fx.codes ?? []).entries()) {
      const id = b + k;
      codeIds.set(c.key, id);
      const scope = c.scope ?? "club";
      const eventId = scope === "event" ? event : scope === "otherEvent" ? otherEvent : null;
      const expires = c.expires === "past" ? new Date(Date.now() - 86400_000).toISOString()
        : c.expires === "future" ? new Date(Date.now() + 30 * 86400_000).toISOString() : null;
      db.prepare(
        `INSERT INTO comp_codes (id, event_id, club_id, rider_id, code, discount_type, amount, max_uses, uses_count, is_active, expires_at, category_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, eventId, scope === "otherClub" ? otherClub : club, c.riderBound ? rider.clubRider : null, c.code,
        c.discountType ?? "fixed", c.amount, c.maxUses ?? 1, c.usesCount ?? 0, c.isActive === false ? 0 : 1, expires,
        JSON.stringify((c.categories ?? []).map(k => cat[k])));
    }

    // Placeholders in, real ids out (and back again for the comparison).
    const refs: Record<string, number> = {
      "@entry": cat.entry, "@practice": cat.practice, "@foreign": cat.foreign,
      "@clubRider": rider.clubRider, "@otherClubRider": rider.otherClubRider, "@unlinkedRider": rider.unlinkedRider,
    };
    const fill = (v: unknown): unknown => Array.isArray(v) ? v.map(fill) : typeof v === "string" && v in refs ? refs[v] : v;
    const catKey = (id: number) => Object.keys(refs).find(k => refs[k] === id && ["@entry", "@practice", "@foreign"].includes(k)) ?? id;
    const riderKey = (id: number | null) => id == null ? null : Object.keys(refs).find(k => refs[k] === id && k.endsWith("Rider")) ?? id;

    const call = async (method: string, url: string, body: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${url}`, {
        method, headers: { "content-type": "application/json", "x-user": String(userId) }, body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() as Record<string, unknown> };
    };
    const shapeSaved = (status: number, j: Record<string, unknown>, generated: boolean): DiscountOutcome => ({
      status,
      body: {
        code: generated && /^[A-Z2-9]{6}$/.test(String(j.code)) ? "(generated)" : j.code,
        discountType: j.discountType, amount: j.amount, maxUses: j.maxUses, usesCount: j.usesCount, isActive: j.isActive,
        categoryIds: (j.categoryIds as number[]).map(catKey), riderId: riderKey(j.riderId as number | null), expiresAt: j.expiresAt,
      },
    });

    const got: DiscountOutcome[] = [];
    for (const step of fx.steps as DiscountStep[]) {
      if ("validate" in step) {
        const r = await call("POST", `/public/events/${event}/validate-comp-code`, { code: step.validate });
        got.push({ status: r.status, body: r.json });
      } else {
        const body = Object.fromEntries(Object.entries("create" in step ? step.create : step.body).map(([k, v]) => [k, fill(v)]));
        const r = "create" in step
          ? await call("POST", "/discount-codes", body)
          : await call("PATCH", `/discount-codes/${codeIds.get(step.patch)}`, body);
        got.push(r.status < 300 ? shapeSaved(r.status, r.json, "create" in step && !("code" in step.create)) : { status: r.status, body: r.json });
      }
    }
    if (process.env.DISCOUNT_REPORT) console.log(fx.name, JSON.stringify(got));
    assert.deepEqual(got, fx.desktop ?? fx.expected);
  });
}
