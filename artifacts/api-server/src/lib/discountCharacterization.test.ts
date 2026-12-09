/**
 * Characterization: the website's discount codes (public code check in
 * routes/comp-codes.ts, the club's code editor in routes/discount-codes.ts) on
 * the shared fixtures, through the real routers against a real Postgres. The
 * desktop's side is local-server/src/routes/discountCharacterization.test.ts.
 * Needs DATABASE_URL (local or CI database). Rows are inserted with ids
 * 994000-994999; codes the routes create get serial ids but belong to clubs
 * in that block, and everything is removed before and after.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { pool } from "@workspace/db";
import { DISCOUNT_FIXTURES, type DiscountOutcome, type DiscountStep } from "@workspace/race-day-engine/discount-fixtures";

const { default: compCodesRouter } = await import("../routes/comp-codes");
const { default: discountCodesRouter } = await import("../routes/discount-codes");

const BASE = 994000;
const TOP = 994999;

async function cleanup() {
  const r = [BASE, TOP];
  await pool.query("DELETE FROM comp_codes WHERE club_id BETWEEN $1 AND $2 OR id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM registrations WHERE event_id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM events WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM discount_categories WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM riders WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM users WHERE id BETWEEN $1 AND $2", r);
  await pool.query("DELETE FROM clubs WHERE id BETWEEN $1 AND $2", r);
}

await cleanup();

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

after(async () => { server.close(); await cleanup(); await pool.end(); });

let n = 0;
for (const fx of DISCOUNT_FIXTURES) {
  const i = ++n;
  test(`website: ${fx.name}`, async () => {
    const b = BASE + i * 20;
    const club = b, otherClub = b + 1;
    const userId = b;
    const event = b, otherEvent = b + 1, otherClubEvent = b + 2;
    const cat = { entry: b, practice: b + 1, foreign: b + 2 };
    const rider = { clubRider: b, otherClubRider: b + 1, unlinkedRider: b + 2 };

    await pool.query("INSERT INTO clubs (id, name, state) VALUES ($1, 'Discount club', 'UT'), ($2, 'Other club', 'UT')", [club, otherClub]);
    await pool.query("INSERT INTO users (id, email, name, role, club_id) VALUES ($1, $2, 'Char', 'club_organizer', $3)", [userId, `char${userId}@example.test`, club]);
    await pool.query(
      "INSERT INTO discount_categories (id, club_id, name) VALUES ($1, $4, 'Entry Fees'), ($2, $4, 'Practice'), ($3, $5, 'Entry Fees')",
      [cat.entry, cat.practice, cat.foreign, club, otherClub],
    );
    const entryCat = fx.entryFeeCategory ? cat[fx.entryFeeCategory] : null;
    await pool.query(
      `INSERT INTO events (id, club_id, name, date, state, entry_fee_category_id) VALUES
         ($1, $4, 'Char', '2027-03-01', 'UT', $6), ($2, $4, 'Other', '2027-03-08', 'UT', NULL), ($3, $5, 'Elsewhere', '2027-03-01', 'UT', NULL)`,
      [event, otherEvent, otherClubEvent, club, otherClub, entryCat],
    );
    for (const [name, id] of Object.entries(rider)) {
      await pool.query("INSERT INTO riders (id, first_name, last_name, email) VALUES ($1, 'R', $2, $3)", [id, name, `${name}${id}@example.test`]);
    }
    await pool.query("INSERT INTO registrations (event_id, rider_id, race_class) VALUES ($1, $2, 'Pro'), ($3, $4, 'Pro')",
      [event, rider.clubRider, otherClubEvent, rider.otherClubRider]);

    const codeIds = new Map<string, number>();
    for (const [k, c] of (fx.codes ?? []).entries()) {
      const id = b + k;
      codeIds.set(c.key, id);
      const scope = c.scope ?? "club";
      const eventId = scope === "event" ? event : scope === "otherEvent" ? otherEvent : null;
      const expires = c.expires === "past" ? new Date(Date.now() - 86400_000) : c.expires === "future" ? new Date(Date.now() + 30 * 86400_000) : null;
      await pool.query(
        `INSERT INTO comp_codes (id, event_id, club_id, rider_id, code, discount_type, amount, max_uses, uses_count, is_active, expires_at, category_ids)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [id, eventId, scope === "otherClub" ? otherClub : club, c.riderBound ? rider.clubRider : null, c.code,
          c.discountType ?? "fixed", c.amount.toFixed(2), c.maxUses ?? 1, c.usesCount ?? 0, c.isActive ?? true, expires,
          JSON.stringify((c.categories ?? []).map(k => cat[k]))],
      );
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
    assert.deepEqual(got, fx.cloud ?? fx.expected);
  });
}
