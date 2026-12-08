/**
 * "Run your races on RM Roost" inquiries from the public /organizers page.
 * Validation lives here so it can be unit tested (organizerInquiry.test.ts);
 * the routes are in routes/organizer-inquiries.ts. Migration 0053.
 */

export const INQUIRY_STATUSES = ["new", "contacted", "closed"] as const;
export type InquiryStatus = (typeof INQUIRY_STATUSES)[number];

/** Choices offered on the form for the optional size questions. */
export const RIDERS_PER_EVENT = ["Under 50", "50–100", "100–250", "250–500", "500+"] as const;
export const EVENTS_PER_YEAR = ["1–3", "4–8", "9–15", "16+"] as const;

/** Hidden field real people never fill in; bots that fill every input do. */
export const HONEYPOT_FIELD = "website";

export interface OrganizerInquiryInput {
  name: string;
  email: string;
  phone: string | null;
  clubName: string;
  state: string;
  ridersPerEvent: string | null;
  eventsPerYear: string | null;
  message: string;
}

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;
const LIMITS = { name: 100, email: 200, phone: 30, clubName: 150, state: 40, message: 4000 };

const clean = (v: unknown, max: number): string =>
  typeof v === "string" ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, max) : "";

/** True when the honeypot field was filled in: the caller pretends to succeed and stores nothing. */
export function isHoneypotFilled(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const v = (body as Record<string, unknown>)[HONEYPOT_FIELD];
  return typeof v === "string" && v.trim().length > 0;
}

/** Checks the public form. Messages are shown to the person filling it in. */
export function parseInquiry(body: unknown): OrganizerInquiryInput | { error: string } {
  if (!body || typeof body !== "object") return { error: "Fill in the form, then send it again." };
  const b = body as Record<string, unknown>;
  const name = clean(b.name, LIMITS.name);
  const email = clean(b.email, LIMITS.email).toLowerCase();
  const phone = clean(b.phone, LIMITS.phone);
  const clubName = clean(b.clubName, LIMITS.clubName);
  const state = clean(b.state, LIMITS.state);
  const message = clean(b.message, LIMITS.message);
  const riders = clean(b.ridersPerEvent, 20);
  const events = clean(b.eventsPerYear, 20);

  if (name.length < 2) return { error: "Enter your name." };
  if (!EMAIL_RE.test(email)) return { error: "Enter a valid email address so we can reply." };
  if (phone && !/^[0-9+().\-\s]{7,30}$/.test(phone)) return { error: "Enter a valid phone number, or leave it blank." };
  if (clubName.length < 2) return { error: "Enter your club or track name." };
  if (!state) return { error: "Choose your state." };
  if (message.length < 10) return { error: "Tell us a little about your races (at least 10 characters)." };
  if (riders && !(RIDERS_PER_EVENT as readonly string[]).includes(riders)) return { error: "Choose riders per event from the list." };
  if (events && !(EVENTS_PER_YEAR as readonly string[]).includes(events)) return { error: "Choose events per year from the list." };

  return {
    name, email, phone: phone || null, clubName, state,
    ridersPerEvent: riders || null, eventsPerYear: events || null, message,
  };
}

/** The super admin's status/notes change. Either field may be left out. */
export function parseInquiryUpdate(body: unknown): { status?: InquiryStatus; notes?: string | null } | { error: string } {
  if (!body || typeof body !== "object") return { error: "Nothing to save." };
  const b = body as Record<string, unknown>;
  const out: { status?: InquiryStatus; notes?: string | null } = {};
  if (b.status !== undefined) {
    if (!(INQUIRY_STATUSES as readonly unknown[]).includes(b.status)) return { error: "Status must be New, Contacted or Closed." };
    out.status = b.status as InquiryStatus;
  }
  if (b.notes !== undefined) {
    if (b.notes !== null && typeof b.notes !== "string") return { error: "Notes must be text." };
    const notes = typeof b.notes === "string" ? b.notes.trim().slice(0, 4000) : "";
    out.notes = notes || null;
  }
  if (out.status === undefined && out.notes === undefined) return { error: "Nothing to save." };
  return out;
}

/** Fixed-window limiter keyed by caller address (in memory, per server). */
export class InquiryRateLimiter {
  private hits = new Map<string, { windowStart: number; count: number }>();
  constructor(private max = 5, private windowMs = 60 * 60_000) {}

  allow(key: string, now = Date.now()): boolean {
    const entry = this.hits.get(key);
    if (!entry || now - entry.windowStart >= this.windowMs) {
      if (this.hits.size > 5_000) this.hits.clear();
      this.hits.set(key, { windowStart: now, count: 1 });
      return true;
    }
    entry.count++;
    return entry.count <= this.max;
  }
}
