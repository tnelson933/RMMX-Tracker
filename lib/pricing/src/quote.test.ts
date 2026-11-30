// Run from scripts/: ./node_modules/.bin/tsx --test ../lib/pricing/src/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { entryPriceOn, quoteRegistration, type PricingEvent, type PricingSelection } from "./quote";

const event = (over: Partial<PricingEvent> = {}): PricingEvent => ({
  paymentEnabled: true, entryFee: "40.00", earlyBirdFee: null, earlyBirdEndsAt: null,
  transponderRentalEnabled: true, transponderRentalFee: "15.00", rfidStickerFee: "10.00", serviceFeeCents: 0, ...over,
});
const sel = (over: Partial<PricingSelection> = {}): PricingSelection => ({
  classCount: 1, rentals: 0, rfidStickers: 0, trackrs: 0, trackrUnitCents: 0, options: [], discount: null, ...over,
});

test("one class at the entry fee", () => {
  const q = quoteRegistration(event(), sel(), "2026-12-01");
  assert.equal(q.entryCents, 4000);
  assert.equal(q.totalCents, 4000);
  assert.equal(q.payOnline, true);
  assert.deepEqual(q.lines, [{ label: "Entry", cents: 4000 }]);
});

test("early bird applies through its last day, by the track's date", () => {
  const e = event({ earlyBirdFee: "30", earlyBirdEndsAt: "2026-12-05" });
  assert.deepEqual(entryPriceOn(e, "2026-12-05"), { cents: 3000, earlyBird: true });
  assert.deepEqual(entryPriceOn(e, "2026-12-06"), { cents: 4000, earlyBird: false });
});

test("a $0 early-bird price means no early bird (the organizer form never saves one)", () => {
  const e = event({ earlyBirdFee: "0", earlyBirdEndsAt: "2026-12-05" });
  assert.deepEqual(entryPriceOn(e, "2026-12-01"), { cents: 4000, earlyBird: false });
});

test("a fixed code splits across classes, leftover cents on the first entry", () => {
  const q = quoteRegistration(event(), sel({ classCount: 3, discount: { type: "fixed", amount: 10 } }), "2026-12-01");
  assert.equal(q.discountCents, 1000);
  assert.deepEqual(q.discountShareCents, [334, 333, 333]);
  assert.deepEqual(q.classChargeCents, [3666, 3667, 3667]);
  assert.equal(q.totalCents, 11000);
});

test("a percentage code rounds once, on the entry total", () => {
  const q = quoteRegistration(event({ entryFee: "33.33" }), sel({ classCount: 2, discount: { type: "percentage", amount: 15 } }), "2026-12-01");
  assert.equal(q.discountCents, Math.round(6666 * 0.15));
});

test("codes never discount add-ons, and never go below zero", () => {
  const q = quoteRegistration(event(), sel({ rentals: 1, discount: { type: "fixed", amount: 100 } }), "2026-12-01");
  assert.equal(q.discountCents, 4000);
  assert.equal(q.rentalCents, 1500);
  assert.equal(q.totalCents, 1500);
});

test("free entry with a paid rental: the rental is charged and paid online", () => {
  const q = quoteRegistration(event({ entryFee: null }), sel({ rentals: 1 }), "2026-12-01");
  assert.equal(q.entryCents, 0);
  assert.equal(q.totalCents, 1500);
  assert.equal(q.payOnline, true);
  assert.equal(q.serviceCents, 0);
});

test("service fee per entry still charged after the discount, online payments only", () => {
  const e = event({ serviceFeeCents: 150 });
  // The discount splits evenly: both $40 entries still owe $20, so both pay the fee.
  const q = quoteRegistration(e, sel({ classCount: 2, discount: { type: "fixed", amount: 40 } }), "2026-12-01");
  assert.equal(q.paidEntries, 2);
  assert.equal(q.serviceCents, 300);
  assert.equal(q.clubCents, 4000);
  assert.equal(q.totalCents, 4300);
  // Fully discounted entries pay no fee; an add-on alone carries none either.
  const free = quoteRegistration(e, sel({ classCount: 2, rentals: 1, discount: { type: "fixed", amount: 80 } }), "2026-12-01");
  assert.equal(free.paidEntries, 0);
  assert.equal(free.totalCents, 1500);
  assert.equal(quoteRegistration({ ...e, paymentEnabled: false }, sel(), "2026-12-01").serviceCents, 0);
});

test("payment off: shows the price but nothing is paid online", () => {
  const q = quoteRegistration(event({ paymentEnabled: false }), sel({ rentals: 1 }), "2026-12-01");
  assert.equal(q.totalCents, 5500);
  assert.equal(q.payOnline, false);
});

test("rentals only when the event offers them; stickers only when priced", () => {
  const q = quoteRegistration(event({ transponderRentalEnabled: false, rfidStickerFee: null }), sel({ rentals: 1, rfidStickers: 1 }), "2026-12-01");
  assert.equal(q.rentalCents, 0);
  assert.equal(q.rfidCents, 0);
  assert.equal(q.totalCents, 4000);
});

test("team gear and options add up per item, negative option prices ignored", () => {
  const q = quoteRegistration(event(), sel({
    rentals: 2, rfidStickers: 3, trackrs: 2, trackrUnitCents: 8999,
    options: [{ name: "T-shirt", amount: "20" }, { name: "Bad", amount: -5 }],
  }), "2026-12-01");
  assert.equal(q.rentalCents, 3000);
  assert.equal(q.rfidCents, 3000);
  assert.equal(q.trackrCents, 17998);
  assert.equal(q.optionsCents, 2000);
  assert.equal(q.addOnCents, 3000 + 3000 + 17998 + 2000);
  assert.equal(q.totalCents, 4000 + q.addOnCents);
  assert.ok(q.lines.some(l => l.label === "T-shirt" && l.cents === 2000));
  assert.ok(!q.lines.some(l => l.label === "Bad"));
});
