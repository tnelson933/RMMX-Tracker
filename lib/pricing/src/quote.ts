/**
 * The registration price calculator: the one place that works out what a
 * registration costs. The server's checkout, the website's Register page and
 * the rider app all call it, so the total a rider sees is the total charged.
 *
 * All money is in whole cents. Rules:
 * - Early-bird pricing applies through its last day, by the track's own date
 *   (the caller passes that date). A $0 early-bird price means none.
 * - A discount code reduces entry fees only, never add-ons, and is rounded to
 *   the cent once on the entry total. Each entry carries its share (leftover
 *   cents on the first), so per-entry amounts add up to the real total.
 * - Add-ons (rental, RFID sticker, RM TrackR, purchase options) are always
 *   charged, even when the entry is free.
 * - RM Roost's service fee is per entry still charged after the discount, and
 *   only when the rider pays online.
 */

type Money = number | string | null | undefined;

export interface PricingEvent {
  paymentEnabled?: boolean | null | undefined;
  entryFee?: Money;
  earlyBirdFee?: Money;
  /** Last early-bird day, YYYY-MM-DD in the track's time zone. */
  earlyBirdEndsAt?: string | null | undefined;
  transponderRentalEnabled?: boolean | null | undefined;
  transponderRentalFee?: Money;
  rfidStickerFee?: Money;
  /** RM Roost's service fee per paid entry, in cents (0 when off). */
  serviceFeeCents?: number | null;
}

export interface PricingSelection {
  classCount: number;
  rentals: number;
  rfidStickers: number;
  /** RM TrackRs bought per rider (group races); a single rider's is a purchase option. */
  trackrs: number;
  trackrUnitCents: number;
  /** Chosen purchase options, priced from the event's configuration (never from the request). */
  options: Array<{ name: string; amount: Money }>;
  discount: { type: "fixed" | "percentage"; amount: number } | null;
}

export interface Quote {
  entryCentsPerClass: number;
  earlyBird: boolean;
  entryCents: number;
  discountCents: number;
  /** Each entry's share of the discount (leftover cents on the first). */
  discountShareCents: number[];
  /** What each entry costs after its share of the discount. */
  classChargeCents: number[];
  rentalCents: number;
  rfidCents: number;
  trackrCents: number;
  optionsCents: number;
  addOnCents: number;
  /** Entries still charged after the discount, when paying online. */
  paidEntries: number;
  serviceCents: number;
  /** What the club receives: entries after discount plus add-ons. */
  clubCents: number;
  /** What the rider pays: clubCents plus the service fee. */
  totalCents: number;
  /** True when the rider pays online now; false = nothing due, or pay at the gate. */
  payOnline: boolean;
  lines: Array<{ label: string; cents: number }>;
}

export function toCents(v: Money): number {
  const n = typeof v === "string" ? Number(v) : v ?? 0;
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** The per-class entry price on a given track-local date. */
export function entryPriceOn(event: Pick<PricingEvent, "entryFee" | "earlyBirdFee" | "earlyBirdEndsAt">, today: string): { cents: number; earlyBird: boolean } {
  const early = toCents(event.earlyBirdFee);
  const earlyBird = !!event.earlyBirdEndsAt && today <= event.earlyBirdEndsAt && early > 0;
  return { cents: earlyBird ? early : Math.max(0, toCents(event.entryFee)), earlyBird };
}

export function quoteRegistration(event: PricingEvent, sel: PricingSelection, today: string): Quote {
  const { cents: perClass, earlyBird } = entryPriceOn(event, today);
  const n = Math.max(0, Math.floor(sel.classCount));
  const entryCents = perClass * n;

  let discountCents = 0;
  if (sel.discount && entryCents > 0) {
    discountCents = Math.min(entryCents, Math.max(0, sel.discount.type === "percentage"
      ? Math.round(entryCents * sel.discount.amount / 100)
      : Math.round(sel.discount.amount * 100)));
  }
  const discountShareCents = Array.from({ length: n }, (_, i) =>
    Math.floor(discountCents / n) + (i === 0 ? discountCents % n : 0));
  const classChargeCents = discountShareCents.map(share => perClass - share);

  const rentalUnit = event.transponderRentalEnabled ? Math.max(0, toCents(event.transponderRentalFee)) : 0;
  const rfidUnit = Math.max(0, toCents(event.rfidStickerFee));
  const rentalCents = rentalUnit * Math.max(0, sel.rentals);
  const rfidCents = rfidUnit * Math.max(0, sel.rfidStickers);
  const trackrCents = Math.max(0, sel.trackrUnitCents) * Math.max(0, sel.trackrs);
  const pricedOptions = sel.options.map(o => ({ name: o.name, cents: toCents(o.amount) })).filter(o => o.cents > 0);
  const optionsCents = pricedOptions.reduce((s, o) => s + o.cents, 0);
  const addOnCents = rentalCents + rfidCents + trackrCents + optionsCents;

  const clubCents = classChargeCents.reduce((a, b) => a + b, 0) + addOnCents;
  const payOnline = !!event.paymentEnabled && clubCents > 0;
  const paidEntries = payOnline ? classChargeCents.filter(c => c > 0).length : 0;
  const feePerEntry = Math.max(0, Math.round(Number(event.serviceFeeCents ?? 0)) || 0);
  const serviceCents = feePerEntry * paidEntries;
  const totalCents = clubCents + serviceCents;

  const lines: Quote["lines"] = [];
  if (entryCents) lines.push({ label: n > 1 ? `Entry (${n} classes)` : "Entry", cents: entryCents });
  if (discountCents) lines.push({ label: "Discount", cents: -discountCents });
  const each = (label: string, qty: number, cents: number) => {
    if (cents) lines.push({ label: qty > 1 ? `${label} ×${qty}` : label, cents });
  };
  each("Transponder rental", sel.rentals, rentalCents);
  each("RM TrackR", sel.trackrs, trackrCents);
  each("RFID sticker", sel.rfidStickers, rfidCents);
  for (const o of pricedOptions) lines.push({ label: o.name, cents: o.cents });
  each("Service fee", paidEntries, serviceCents);

  return {
    entryCentsPerClass: perClass, earlyBird, entryCents, discountCents, discountShareCents, classChargeCents,
    rentalCents, rfidCents, trackrCents, optionsCents, addOnCents, paidEntries, serviceCents, clubCents, totalCents,
    payOnline, lines,
  };
}

/** "$12.50", "-$5.00". */
export const formatCents = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toFixed(2)}`;
