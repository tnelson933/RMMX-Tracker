import { entryPriceOn, quoteRegistration, toCents } from "@workspace/pricing/quote";
// In-app registration: the event's options, what the rider picked, and the
// total. The total comes from the shared price calculator (lib/pricing), the
// same one the website shows and the server charges with.

export const RM_TRACKR_OPTION_ID = "rm-trackr";

export interface PurchaseOption { id: string; name: string; amount: number | string }

export interface RegisterInfo {
  id: number;
  clubId: number;
  name: string;
  date: string;
  location: string | null;
  trackName: string | null;
  clubName: string | null;
  status: string;
  raceClasses: string[] | null;
  classDetails: Record<string, string> | null;
  entryFee: number | null;
  /** Today's entry fee (early-bird when it applies), from servers that send it. */
  currentEntryFee?: number | null;
  earlyBirdActive?: boolean;
  earlyBirdFee: number | null;
  earlyBirdEndsAt: string | null;
  paymentEnabled: boolean | null;
  /** RM Roost's service fee per paid entry, in cents (0 or missing when off). */
  serviceFeeCents?: number | null;
  requireAma: boolean | null;
  requireClubId: boolean | null;
  requireWaiver: boolean | null;
  requireLiabilityWaiver: boolean | null;
  requireTransponder: boolean | null;
  registrationOpen: string | null;
  registrationClose: string | null;
  transponderRentalEnabled: boolean | null;
  transponderRentalFee: number | null;
  rfidStickerFee: number | null;
  purchaseOptions: PurchaseOption[] | null;
  contingencyBrands: string[] | null;
  noDuplicateBibs: boolean | null;
  groupRace: boolean | null;
  ridersPerGroup: number | null;
  timingTags?: { transponder: boolean; rfid: boolean; fromReaders?: boolean } | null;
  waiverText: string | null;
  waiverPdfUrl: string | null;
  liabilityWaiverText: string | null;
  liabilityWaiverPdfUrl: string | null;
}

/**
 * One of the account's rider profiles with what its form starts with
 * (GET /api/rider/registration-prefill). Never card details or waiver answers.
 */
export interface RiderPrefill {
  riderId: number;
  firstName: string; lastName: string; email: string; phone: string; dateOfBirth: string;
  emergencyContact: string; emergencyPhone: string;
  streetAddress: string; city: string; homeState: string; zip: string;
  bibNumber: string; amaNumber: string; clubIdNumber: string;
  bikeBrand: string; bikeModel: string; bikeYear: string; sponsors: string;
  transponderNumber: string; rfidNumber: string; statsEmailOptIn: boolean;
  /** All the rider's own RM TrackRs (one per bike), lower-case. Older servers omit it. */
  transponderOptions?: string[];
  isMinor: boolean; avatarUrl: string | null;
  usualClasses: string[]; registeredClasses: string[]; hasRaced: boolean;
}

/** The saved profile (GET /api/rider/profiles/:id) in prefill form, for servers without the prefill route. */
export function prefillFromProfile(p: any, registeredClasses: string[]): RiderPrefill {
  const str = (v: unknown) => (v == null ? "" : String(v));
  return {
    riderId: Number(p.id), firstName: str(p.firstName), lastName: str(p.lastName), email: str(p.email), phone: str(p.phone),
    dateOfBirth: str(p.dateOfBirth), emergencyContact: str(p.emergencyContact), emergencyPhone: str(p.emergencyPhone),
    streetAddress: str(p.streetAddress), city: str(p.city), homeState: str(p.homeState), zip: str(p.zip),
    bibNumber: str(p.bibNumber), amaNumber: str(p.amaNumber), clubIdNumber: str(p.lastClubIdNumber),
    bikeBrand: str(p.bikeManufacturer), bikeModel: str(p.bikeModel), bikeYear: str(p.bikeYear), sponsors: str(p.sponsors),
    transponderNumber: str(p.myLapsTransponderNumber), rfidNumber: str(p.rfidNumber), statsEmailOptIn: !!p.lastStatsEmailOptIn,
    isMinor: !!p.isMinor, avatarUrl: p.avatarUrl ?? null, usualClasses: [], registeredClasses, hasRaced: false,
  };
}

export type TrackrChoice = "" | "own" | "rent" | "buy";

export interface TeamMember { firstName: string; lastName: string; email: string }
export interface TeamGear { trackrChoice: TrackrChoice; trackrNumber: string; rfidNumber: string; buyRfid: boolean }
export const EMPTY_GEAR: TeamGear = { trackrChoice: "", trackrNumber: "", rfidNumber: "", buyRfid: false };

export interface Selection {
  classes: string[];
  /** Solo riders: own number, rent, buy, or nothing. */
  trackrChoice: TrackrChoice;
  rfidSticker: boolean;
  /** Add-on ids (never the RM TrackR when the transponder section shows). */
  options: string[];
  team: TeamGear[];
  comp: { amount: number; discountType: "fixed" | "percentage" } | null;
}

const money = (v: number | string | null | undefined) => (v == null || v === "" ? 0 : Number(v) || 0);

export const teamSize = (ridersPerGroup: number | null | undefined) => Math.max(2, ridersPerGroup ?? 2);

/** One to nine hex characters, lower-cased (an RM TrackR's printed ID). */
export function normalizeTransponder(value: string | null | undefined): string | null {
  const v = (value ?? "").trim().toLowerCase();
  return /^[0-9a-f]{1,9}$/.test(v) ? v : null;
}

export function trackrOption(info: RegisterInfo): PurchaseOption | null {
  return (info.purchaseOptions ?? []).find(o => o.id === RM_TRACKR_OPTION_ID) ?? null;
}

/** The transponder section: the event times with RM TrackR, needs one, rents or sells them. */
export function showsTransponder(info: RegisterInfo): boolean {
  const tags = info.timingTags ?? { transponder: true, rfid: true };
  return !!(tags.transponder || info.requireTransponder || info.transponderRentalEnabled || trackrOption(info));
}

/** Add-ons offered as plain checkboxes. */
export function addOnOptions(info: RegisterInfo): PurchaseOption[] {
  const tx = showsTransponder(info);
  return (info.purchaseOptions ?? []).filter(o => !(o.id === RM_TRACKR_OPTION_ID && tx));
}

export function hasGearStep(info: RegisterInfo): boolean {
  if (info.groupRace) return showsTransponder(info) || money(info.rfidStickerFee) > 0 || addOnOptions(info).length > 0;
  return showsTransponder(info) || money(info.rfidStickerFee) > 0 || addOnOptions(info).length > 0;
}

/** Today's entry fee per class. */
export function entryFeeToday(info: RegisterInfo, today = new Date().toISOString().slice(0, 10)): number {
  if (info.currentEntryFee !== undefined) return money(info.currentEntryFee);
  return entryPriceOn(info, today).cents / 100;
}

export interface Quote {
  entryCents: number;
  discountCents: number;
  rentalCents: number;
  rfidCents: number;
  trackrCents: number;
  optionsCents: number;
  /** RM Roost's service fee: per entry still charged after the discount, card payments only. */
  serviceCents: number;
  totalCents: number;
  /** True when the rider pays online now; false = nothing due, or pay at the gate. */
  payOnline: boolean;
  lines: Array<{ label: string; cents: number }>;
}

/**
 * The shared price calculator (lib/pricing), the same one the server charges
 * with and the website shows. The server tells the app today's entry fee
 * (early bird by the track's date), so the app needn't know time zones.
 */
export function quote(info: RegisterInfo, sel: Selection): Quote {
  const group = !!info.groupRace;
  const size = group ? teamSize(info.ridersPerGroup) : 0;
  const gear = group ? Array.from({ length: size }, (_, i) => sel.team[i] ?? EMPTY_GEAR) : [];
  const rentals = group ? gear.filter(g => g.trackrChoice === "rent").length : (sel.trackrChoice === "rent" ? 1 : 0);
  const trackrs = group ? gear.filter(g => g.trackrChoice === "buy").length : (sel.trackrChoice === "buy" ? 1 : 0);
  const rfids = group ? gear.filter(g => g.buyRfid && !g.rfidNumber.trim()).length : (sel.rfidSticker ? 1 : 0);
  const trackr = trackrOption(info);
  const event = info.currentEntryFee !== undefined
    ? { ...info, entryFee: info.currentEntryFee, earlyBirdFee: null, earlyBirdEndsAt: null }
    : info;
  const q = quoteRegistration(event, {
    classCount: sel.classes.length,
    rentals,
    rfidStickers: rfids,
    trackrs,
    trackrUnitCents: trackr ? toCents(trackr.amount) : 0,
    options: addOnOptions(info).filter(o => sel.options.includes(o.id)),
    discount: sel.comp ? { type: sel.comp.discountType, amount: sel.comp.amount } : null,
  }, new Date().toISOString().slice(0, 10));
  const lines = q.lines.map(l => (trackr && l.label.startsWith("RM TrackR") ? { ...l, label: l.label.replace("RM TrackR", trackr.name) } : l));
  return {
    entryCents: q.entryCents, discountCents: q.discountCents, rentalCents: q.rentalCents, rfidCents: q.rfidCents,
    trackrCents: q.trackrCents, optionsCents: q.optionsCents, serviceCents: q.serviceCents, totalCents: q.totalCents,
    payOnline: q.payOnline, lines,
  };
}

export const dollars = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toFixed(2)}`;

/**
 * Registration is open now by status and its date window (the server checks again).
 * Race day counts: it runs until 11:59 PM on the event's last day.
 */
export function registrationIsOpen(info: Pick<RegisterInfo, "status" | "registrationOpen" | "registrationClose"> & { registrationOpenNow?: boolean }, now = new Date()): boolean {
  if (typeof info.registrationOpenNow === "boolean") return info.registrationOpenNow;
  if (info.status !== "registration_open" && info.status !== "race_day") return false;
  if (info.registrationOpen && new Date(info.registrationOpen) > now) return false;
  if (info.registrationClose && new Date(info.registrationClose) < now) return false;
  return true;
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** What's missing on the team step, or null. */
export function teamProblem(teamName: string, members: TeamMember[], ridersPerGroup: number | null | undefined): string | null {
  if (!teamName.trim()) return "Enter a team name.";
  for (let i = 0; i < teamSize(ridersPerGroup) - 1; i++) {
    const m = members[i];
    if (!m?.firstName.trim() || !m?.lastName.trim()) return `Enter rider ${i + 2}'s first and last name.`;
    if (!EMAIL_RE.test((m?.email ?? "").trim())) return `Enter a valid email for rider ${i + 2}.`;
  }
  return null;
}

/** A group race's gear problem (bad number, missing required transponder, a number used twice), or null. */
export function teamGearProblem(info: RegisterInfo, gear: TeamGear[]): string | null {
  const size = teamSize(info.ridersPerGroup);
  for (let i = 0; i < size; i++) {
    const g = gear[i] ?? EMPTY_GEAR;
    const who = i === 0 ? "your" : `rider ${i + 1}'s`;
    if (g.trackrChoice === "own" && !normalizeTransponder(g.trackrNumber)) {
      return `Enter ${who} RM TrackR number as printed on it (up to 9 numbers or letters A–F), or pick another option.`;
    }
    if (info.requireTransponder && !g.trackrChoice) {
      return `This event needs a transponder for every rider. Choose one for ${i === 0 ? "yourself" : `rider ${i + 1}`}.`;
    }
  }
  const seen = new Set<string>();
  for (let i = 0; i < size; i++) {
    const g = gear[i] ?? EMPTY_GEAR;
    for (const t of [g.rfidNumber.trim(), g.trackrChoice === "own" ? g.trackrNumber.trim() : ""]) {
      if (!t) continue;
      if (seen.has(t.toLowerCase())) return `Number ${t} is entered twice. Each rider needs their own.`;
      seen.add(t.toLowerCase());
    }
  }
  return null;
}

/** Solo rider's transponder problem, or null. */
export function soloGearProblem(info: RegisterInfo, choice: TrackrChoice, number: string): string | null {
  if (choice === "own" && !normalizeTransponder(number)) {
    return "Enter your RM TrackR number as printed on it (up to 9 numbers or letters A–F), or pick another option.";
  }
  if (info.requireTransponder && !choice) {
    const canGet = !!info.transponderRentalEnabled || !!trackrOption(info);
    return canGet ? "This event needs a transponder. Enter yours, or rent or buy one." : "This event needs a transponder. Enter your transponder number.";
  }
  return null;
}
