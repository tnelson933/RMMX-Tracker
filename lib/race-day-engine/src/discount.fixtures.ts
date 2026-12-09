/**
 * Characterization fixtures for discount ("comp") codes.
 *
 * The same club, events, categories, riders and codes are loaded into the
 * website's database (Postgres, api-server/src/lib/discountCharacterization.test.ts)
 * and the desktop's (SQLite, local-server/src/routes/discountCharacterization.test.ts).
 * Each side's real routes then run the fixture's steps: the public code check
 * (POST /public/events/:id/validate-comp-code) and the club's code editor
 * (POST / PATCH /discount-codes). Every step's status and reply is compared
 * with `expected`; `cloud` / `desktop` pin a side's own answer where they differ.
 *
 * Not compared: what a code takes off a registration. Only the website applies
 * codes to entries (services/registrations/publicRegister.ts claimDiscountCode
 * and lib/pricing quoteRegistration); the desktop's registrations never read one.
 *
 * Placeholders in request bodies and replies, filled in by each test:
 * categories "@entry" (the club's "Entry Fees"), "@practice" (the club's
 * "Practice"), "@foreign" (another club's category); riders "@clubRider"
 * (registered at this club's event), "@otherClubRider" (registered only at
 * another club's event), "@unlinkedRider" (no registrations, no club).
 * A generated code reads "(generated)".
 *
 * Pure data: no imports, so both servers' tests can load it.
 */

export type DiscountCategoryKey = "entry" | "practice";

export interface DiscountFixtureCode {
  /** Name a patch step uses. */
  key: string;
  /** Stored as is (both servers store codes upper-case). Unique across all fixtures. */
  code: string;
  /** club: club-wide (no event); event: this event's own; otherEvent: another event of this club; otherClub: another club's club-wide code. */
  scope?: "club" | "event" | "otherEvent" | "otherClub";
  discountType?: "fixed" | "percentage";
  amount: number;
  /** 999999 = unlimited (what -1 is stored as). Default 1. */
  maxUses?: number;
  usesCount?: number;
  isActive?: boolean;
  expires?: "past" | "future";
  categories?: DiscountCategoryKey[];
  /** Bound to "@clubRider". */
  riderBound?: boolean;
}

export type DiscountStep =
  | { validate: string }
  | { create: Record<string, unknown> }
  | { patch: string; body: Record<string, unknown> };

export interface DiscountOutcome {
  status: number;
  body: Record<string, unknown>;
}

export interface DiscountFixture {
  name: string;
  /** The event's entry-fee category (null = none set). */
  entryFeeCategory?: DiscountCategoryKey | null;
  codes?: DiscountFixtureCode[];
  steps: DiscountStep[];
  /** One outcome per step, when both servers agree. */
  expected?: DiscountOutcome[];
  /** Today's answer on each side, when they differ. */
  cloud?: DiscountOutcome[];
  desktop?: DiscountOutcome[];
}

const NOT_FOUND = { valid: false, error: "That discount code isn't valid. Check the spelling and try again." };
const ok = (amount: number, discountType = "fixed", riderSpecific = false): DiscountOutcome =>
  ({ status: 200, body: { valid: true, amount, discountType, riderSpecific } });
const refused = (status: number, error: string): DiscountOutcome => ({ status, body: { error } });
const invalid = (error: string): DiscountOutcome => ({ status: 409, body: { valid: false, error } });

/** A created or patched code, as compared (ids and timestamps left out). */
const saved = (status: number, fields: Record<string, unknown>): DiscountOutcome => ({
  status,
  body: {
    discountType: "fixed", maxUses: 1, usesCount: 0, isActive: true,
    categoryIds: [], riderId: null, expiresAt: null, ...fields,
  },
});

export const DISCOUNT_FIXTURES: DiscountFixture[] = [
  {
    name: "club-wide fixed code: lower-case with spaces still matches",
    codes: [{ key: "a", code: "ZZPAR01A", amount: 10 }],
    steps: [{ validate: "  zzpar01a " }, { validate: "" }],
    expected: [ok(10), refused(400, "Enter a code.")],
  },
  {
    name: "event's own percentage code is valid at that event",
    codes: [{ key: "a", code: "ZZPAR02A", scope: "event", discountType: "percentage", amount: 25 }],
    steps: [{ validate: "ZZPAR02A" }],
    expected: [ok(25, "percentage")],
  },
  {
    name: "a code for another event of the same club is not valid here",
    codes: [{ key: "a", code: "ZZPAR03A", scope: "otherEvent", amount: 10 }],
    steps: [{ validate: "ZZPAR03A" }],
    expected: [{ status: 404, body: NOT_FOUND }],
  },
  {
    name: "another club's club-wide code is not valid here",
    codes: [{ key: "a", code: "ZZPAR04A", scope: "otherClub", amount: 10 }],
    steps: [{ validate: "ZZPAR04A" }],
    expected: [{ status: 404, body: NOT_FOUND }],
  },
  {
    name: "expired code refused, future expiry accepted",
    codes: [
      { key: "old", code: "ZZPAR05A", amount: 10, expires: "past" },
      { key: "new", code: "ZZPAR05B", amount: 10, expires: "future" },
    ],
    steps: [{ validate: "ZZPAR05A" }, { validate: "ZZPAR05B" }],
    expected: [invalid("This discount code has expired"), ok(10)],
  },
  {
    name: "all uses taken refused; unlimited code with many uses accepted",
    codes: [
      { key: "used", code: "ZZPAR06A", amount: 10, maxUses: 3, usesCount: 3 },
      { key: "unl", code: "ZZPAR06B", amount: 5, maxUses: 999999, usesCount: 500 },
    ],
    steps: [{ validate: "ZZPAR06A" }, { validate: "ZZPAR06B" }],
    expected: [invalid("This discount code has already been used"), ok(5)],
  },
  {
    name: "switched-off code refused",
    codes: [{ key: "a", code: "ZZPAR07A", amount: 10, isActive: false }],
    steps: [{ validate: "ZZPAR07A" }],
    expected: [invalid("This discount code is no longer active")],
  },
  {
    name: "category-limited codes follow the event's entry-fee category (Entry Fees)",
    entryFeeCategory: "entry",
    codes: [
      { key: "entry", code: "ZZPAR08A", amount: 10, categories: ["entry"] },
      { key: "practice", code: "ZZPAR08B", amount: 10, categories: ["practice"] },
      { key: "both", code: "ZZPAR08C", amount: 10, categories: ["practice", "entry"] },
    ],
    steps: [{ validate: "ZZPAR08A" }, { validate: "ZZPAR08B" }, { validate: "ZZPAR08C" }],
    expected: [ok(10), invalid("This discount code is not valid for this event's entry fee"), ok(10)],
  },
  {
    name: "event without an entry-fee category: only unrestricted codes work",
    entryFeeCategory: null,
    codes: [
      { key: "entry", code: "ZZPAR09A", amount: 10, categories: ["entry"] },
      { key: "any", code: "ZZPAR09B", amount: 10 },
    ],
    steps: [{ validate: "ZZPAR09A" }, { validate: "ZZPAR09B" }],
    expected: [invalid("This discount code is not valid for this event's entry fee"), ok(10)],
  },
  {
    name: "rider-bound code checks as rider-specific",
    codes: [{ key: "a", code: "ZZPAR10A", amount: 100, discountType: "percentage", riderBound: true }],
    steps: [{ validate: "ZZPAR10A" }],
    expected: [ok(100, "percentage", true)],
  },
  {
    name: "create: custom code trimmed and upper-cased, unlimited, Entry Fees only; generated code defaults",
    steps: [
      { create: { code: " zzpar11a ", discountType: "percentage", amount: 50, maxUses: -1, categoryIds: ["@entry"], expiresAt: "2027-06-01" } },
      { create: { amount: "7.5" } },
    ],
    expected: [
      saved(201, { code: "ZZPAR11A", discountType: "percentage", amount: 50, maxUses: 999999, categoryIds: ["@entry"], expiresAt: "2027-06-01T00:00:00.000Z" }),
      saved(201, { code: "(generated)", amount: 7.5 }),
    ],
  },
  {
    name: "create: bad inputs refused with the same messages",
    steps: [
      { create: { code: "ZZPAR12A", amount: 0 } },
      { create: { code: "ZZPAR12A", discountType: "free", amount: 5 } },
      { create: { code: "ZZPAR12A", discountType: "percentage", amount: 150 } },
      { create: { code: "ZZPAR12A", amount: 5, maxUses: 0 } },
      { create: { code: "ZZPAR12A", amount: 5, maxUses: 2.5 } },
      { create: { code: "ZZPAR12A", amount: 5, maxUses: true } },
      { create: { code: "ZZPAR12A", amount: 5, maxUses: 1000000 } },
      { create: { code: "ZZPAR12A", amount: 5, categoryIds: "1" } },
      { create: { code: "ZZPAR12A", amount: 5, categoryIds: ["@foreign"] } },
      { create: { code: "ZZPAR12A", amount: 5, expiresAt: "not a date" } },
      { create: { code: "   ", amount: 5 } },
    ],
    expected: [
      refused(400, "Enter an amount greater than $0."),
      refused(400, "Choose a dollar amount or a percentage discount."),
      refused(400, "A percentage discount can't be more than 100%."),
      refused(400, "Enter how many times the code can be used (1 or more), or choose Unlimited."),
      refused(400, "Enter how many times the code can be used (1 or more), or choose Unlimited."),
      refused(400, "Enter how many times the code can be used (1 or more), or choose Unlimited."),
      refused(400, "Enter how many times the code can be used (1 or more), or choose Unlimited."),
      refused(400, "categoryIds must be a list"),
      refused(400, "One or more categories were not found"),
      refused(400, "Enter a valid expiry date."),
      refused(400, "Enter a code."),
    ],
  },
  {
    name: "create: a code may only be tied to one of the club's riders",
    steps: [
      { create: { code: "ZZPAR13A", amount: 20, riderId: "@clubRider" } },
      { create: { code: "ZZPAR13B", amount: 20, riderId: "@otherClubRider" } },
      { create: { code: "ZZPAR13C", amount: 20, riderId: "@unlinkedRider" } },
      { create: { code: "ZZPAR13D", amount: 20, riderId: "abc" } },
    ],
    // The website needs the rider to be the club's (riders.club_id or an entry at
    // the club); the desktop has no rider club column and only refuses riders
    // registered solely at other clubs, so a rider with no entries is accepted.
    cloud: [
      saved(201, { code: "ZZPAR13A", amount: 20, riderId: "@clubRider" }),
      refused(400, "Rider not found"),
      refused(400, "Rider not found"),
      refused(400, "Invalid rider"),
    ],
    desktop: [
      saved(201, { code: "ZZPAR13A", amount: 20, riderId: "@clubRider" }),
      refused(400, "Rider not found"),
      saved(201, { code: "ZZPAR13C", amount: 20, riderId: "@unlinkedRider" }),
      refused(400, "Invalid rider"),
    ],
  },
  {
    name: "create: a code already in use is refused (any case)",
    codes: [{ key: "a", code: "ZZPAR14A", amount: 10 }],
    steps: [{ create: { code: "zzpar14a", amount: 5 } }],
    expected: [refused(409, "That code is already in use. Pick a different code.")],
  },
  {
    name: "patch: checks apply to the code as it will be after the change",
    codes: [{ key: "a", code: "ZZPAR15A", amount: 150 }],
    steps: [
      { patch: "a", body: { discountType: "percentage" } },
      { patch: "a", body: { maxUses: "abc" } },
      { patch: "a", body: { isActive: "no" } },
      { patch: "a", body: { categoryIds: ["@foreign"] } },
      { patch: "a", body: { expiresAt: "soon" } },
      { patch: "a", body: {} },
      { patch: "a", body: { discountType: "percentage", amount: 40, maxUses: -1, categoryIds: ["@practice", "@practice"], isActive: false, riderId: "@clubRider" } },
      { patch: "a", body: { riderId: null, expiresAt: "2027-01-15T12:00:00Z", categoryIds: [] } },
    ],
    expected: [
      refused(400, "A percentage discount can't be more than 100%."),
      refused(400, "Enter how many times the code can be used (1 or more), or choose Unlimited."),
      refused(400, "Something was missing from that request. Refresh the page and try again."),
      refused(400, "One or more categories were not found"),
      refused(400, "Enter a valid expiry date."),
      refused(400, "Nothing was changed. Edit a field, then save."),
      saved(200, { code: "ZZPAR15A", discountType: "percentage", amount: 40, maxUses: 999999, isActive: false, categoryIds: ["@practice"], riderId: "@clubRider" }),
      saved(200, { code: "ZZPAR15A", discountType: "percentage", amount: 40, maxUses: 999999, isActive: false, expiresAt: "2027-01-15T12:00:00.000Z" }),
    ],
  },
];
