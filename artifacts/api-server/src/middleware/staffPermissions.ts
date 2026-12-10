import type { Response, NextFunction } from "express";

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

/**
 * A rule for a staff permission check:
 *  - pattern: matched against req.path (already stripped of /api prefix by Express mount)
 *  - permissions: [] = allow any authenticated staff | string[] = any-of match | null = always block
 *  - methods: if provided, rule only applies to those HTTP methods
 */
type RouteRule = {
  pattern: RegExp;
  permissions: string[] | null;
  methods?: HttpMethod[];
};

/**
 * Ordered list of rules for staff users.
 * First matching rule wins.
 * If no rule matches → 403 (default-deny for staff).
 */
const STAFF_RULES: RouteRule[] = [
  // ── Always allowed (auth, health, public data, rider portal) ──────────────
  { pattern: /^\/auth(\/|$)/, permissions: [] },
  { pattern: /^\/healthz(\/|$)/, permissions: [] },
  { pattern: /^\/public(\/|$)/, permissions: [] },
  { pattern: /^\/rider(\/|$)/, permissions: [] },
  { pattern: /^\/stripe\/webhook/, permissions: [] },
  { pattern: /^\/stripe\/connect-webhook$/, permissions: [] },
  { pattern: /^\/stripe\/config$/, permissions: [] },

  // ── Rider-level discount-code assignment (discount_codes, all methods) ────
  // Must come before the clubs read-only rule so POST/DELETE are not blocked.
  { pattern: /^\/clubs\/\d+\/riders\/\d+\/discount-code/, permissions: ["discount_codes"] },

  // ── Clubs: read-only acceptable (used by gate page for event lookup) ──────
  { pattern: /^\/clubs(\/|$)/, permissions: [], methods: ["GET", "HEAD"] },

  // ── Standalone moto actions (/motos/:id, /motos/:id/restart) ─────────────
  // These are PATCH/POST/DELETE routes not under /events/:id path.
  { pattern: /^\/motos(\/|$)/, permissions: ["events"] },

  // ── Motos under events: read-only for gate_schedule; writes need events ───
  // Enduro "Activate readers" on Race Day Management: same rights as the motos.
  { pattern: /^\/events\/\d+\/race-readers/, permissions: ["events", "gate_schedule"], methods: ["GET", "HEAD"] },
  { pattern: /^\/events\/\d+\/race-readers/, permissions: ["events"] }, // non-GET
  { pattern: /^\/events\/\d+\/motos/, permissions: ["events", "gate_schedule"], methods: ["GET", "HEAD"] },
  { pattern: /^\/events\/\d+\/motos/, permissions: ["events"] }, // non-GET

  // ── SSE timing feed: read-only for gate_schedule; write methods need events ─
  { pattern: /^\/timing(\/|$)/, permissions: ["events", "gate_schedule"], methods: ["GET", "HEAD"] },
  { pattern: /^\/timing(\/|$)/, permissions: ["events"] }, // non-GET (crossing ingestion) needs events

  // ── Event-nested organizer data: requires events (NOT gate_schedule) ───────
  // These MUST come before the general ^/events rule so that the broad
  // gate_schedule-read rule does not accidentally match these sub-paths.
  // Comp codes can be 100% off entries: they need Discount Codes, not just Events (audit S-12).
  { pattern: /^\/events\/\d+\/comp-codes/, permissions: ["discount_codes"] },
  // Taking money at the gate (entry fee charge, rental / RFID tag / RM TrackR
  // sales, cash or card) needs Payments (owner decision 2026-12-09, audit S-12).
  { pattern: /^\/events\/\d+\/registrations\/\d+\/(charge|add-transponder-rental|add-rfid-sticker|add-rm-trackr)\/?$/, permissions: ["payments"] },
  { pattern: /^\/events\/\d+\/registrations/, permissions: ["events"] },
  { pattern: /^\/events\/\d+\/checkins/, permissions: ["events"] },
  { pattern: /^\/events\/\d+\/results/, permissions: ["events"] },
  { pattern: /^\/events\/\d+\/ama-export/, permissions: ["events"] },
  { pattern: /^\/events\/\d+\/contingency-report/, permissions: ["events"] },
  // Renter phone numbers and reminders; rental and sales money.
  { pattern: /^\/events\/\d+\/transponder-rentals/, permissions: ["events"] },
  { pattern: /^\/events\/\d+\/addon-sales/, permissions: ["events"] },
  // Check-in card readers: list them, cancel or (test mode) simulate a charge. Payments only.
  { pattern: /^\/events\/\d+\/(card-readers|reader-payments)/, permissions: ["payments"] },

  // ── Events list/detail: read-only for gate_schedule; writes need events ───
  // The event list alone is also readable with notifications (to pick an audience).
  { pattern: /^\/events\/?$/, permissions: ["events", "gate_schedule", "notifications"], methods: ["GET", "HEAD"] },
  { pattern: /^\/events(\/|$)/, permissions: ["events", "gate_schedule"], methods: ["GET", "HEAD"] },
  { pattern: /^\/events(\/|$)/, permissions: ["events"] }, // non-GET

  // ── Direct registration/checkin/result mutations (PATCH /registrations/:id etc.) ─
  { pattern: /^\/registrations(\/|$)/, permissions: ["events"] },
  { pattern: /^\/checkins(\/|$)/, permissions: ["events"] },
  { pattern: /^\/results(\/|$)/, permissions: ["events"] },
  { pattern: /^\/export(\/|$)/, permissions: ["events"] },
  { pattern: /^\/video(\/|$)/, permissions: ["events"] },
  { pattern: /^\/sync(\/|$)/, permissions: ["events"] },
  { pattern: /^\/storage(\/|$)/, permissions: ["events", "riders", "dashboard", "practice"] },

  // ── Dashboard ─────────────────────────────────────────────────────────────
  { pattern: /^\/dashboard(\/|$)/, permissions: ["dashboard"] },

  // ── Practice ─────────────────────────────────────────────────────────────
  { pattern: /^\/practice(\/|$)/, permissions: ["practice"] },

  // ── Riders ────────────────────────────────────────────────────────────────
  { pattern: /^\/riders(\/|$)/, permissions: ["riders"] },

  // ── Reader setup / RFID ───────────────────────────────────────────────────
  { pattern: /^\/rfid(\/|$)/, permissions: ["reader_setup"] },
  { pattern: /^\/readers(\/|$)/, permissions: ["reader_setup"] },

  // ── Event reports ─────────────────────────────────────────────────────────
  { pattern: /^\/reports(\/|$)/, permissions: ["events"] },

  // ── Track library: read for event/practice setup ──────────────────────────
  { pattern: /^\/tracks(\/|$)/, permissions: ["events", "practice"], methods: ["GET", "HEAD"] },

  // ── Offline mode ──────────────────────────────────────────────────────────
  { pattern: /^\/offline(\/|$)/, permissions: ["offline_mode"] },

  // ── Series ────────────────────────────────────────────────────────────────
  { pattern: /^\/series(\/|$)/, permissions: ["series"] },

  // ── Points scoring tables + AI helper ────────────────────────────────────
  { pattern: /^\/points-tables(\/|$)/, permissions: ["points_tables"] },
  { pattern: /^\/ai(\/|$)/, permissions: ["points_tables"] },

  // ── Rental transponder inventory: check-in staff (events) pick from it ──────
  { pattern: /^\/rental-transponders(\/|$)/, permissions: ["events"] },

  // ── Sell items: check-in staff (events) read prices; changing them is Payments ─
  { pattern: /^\/sell-items(\/|$)/, permissions: ["events", "payments"], methods: ["GET", "HEAD"] },
  { pattern: /^\/sell-items(\/|$)/, permissions: ["payments"] },

  // ── Payments / Stripe Connect ─────────────────────────────────────────────
  { pattern: /^\/stripe\/connect(\/|$)/, permissions: ["payments"] },

  // ── Discount codes and discount categories ────────────────────────────────
  // Matches /discount-codes and /discount-categories (note: pattern uses hyphen, not slash).
  { pattern: /^\/discount-/, permissions: ["discount_codes"] },

  // ── Organizer push notifications (club-scoped send, preview, stats, history) ─
  // broadcast-all stays super-admin only (the route checks the role).
  // RM TrackR registry: only staff a super admin gave registry access (the route checks too).
  { pattern: /^\/admin\/trackr-registry(\/|$)/, permissions: ["trackr_registry"] },
  { pattern: /^\/admin\/notifications\/broadcast-all(\/|$)/, permissions: null },
  { pattern: /^\/admin\/notifications(\/|$)/, permissions: ["notifications"] },

  // ── Team management: never for staff ─────────────────────────────────────
  { pattern: /^\/organizer\/team(\/|$)/, permissions: null },

  // ── Support tickets (super admins; emailed links are public): never for staff ─
  { pattern: /^\/support(\/|$)/, permissions: null },

  // ── Super-admin user management: never for staff ──────────────────────────
  { pattern: /^\/users(\/|$)/, permissions: null },
];

/**
 * The path as access rules see it. Express matches routes case-insensitively,
 * so every access check compares the lower-cased path; otherwise
 * /events/5/Registrations would reach the route but skip its rule.
 */
export function normalizeAccessPath(path: string): string {
  return path.toLowerCase();
}

/**
 * Staff branch of accessControlMiddleware: enforce per-permission rules and
 * scope the request to the staff member's club.
 */
export function applyStaffRules(
  user: { permissions: string[] | null; clubId: number | null },
  path: string,
  method: string,
  res: Response,
  next: NextFunction,
) {
  const staffPerms: string[] = user.permissions ?? [];

  // RM's own employees (staff made on Admin → Users, no club) may read the owner
  // dashboard's platform-wide counts and nothing else; the route checks the role too.
  if (user.clubId == null && (method === "GET" || method === "HEAD") && /^\/admin\/platform-stats\/?$/.test(normalizeAccessPath(path))) {
    return next();
  }

  // Safety: a staff account without a clubId would bypass all club-scoping checks.
  if (user.clubId == null) {
    return res.status(403).json({ error: "Your account isn't linked to a club yet. Ask your club's owner to add you on the Team page." });
  }

  // Route handlers read res.locals.staffClubId as the club this caller is limited to,
  // and res.locals.staffPermissions for checks inside a route (staffMayTakePayments).
  res.locals.staffClubId = user.clubId;
  res.locals.staffPermissions = staffPerms;

  // Express routing ignores case (/events/5/Registrations reaches the registrations
  // route), so the rules must too: match on the lower-cased path.
  const matchPath = normalizeAccessPath(path);

  // First rule whose pattern matches AND whose method list (if any) includes this method wins.
  for (const rule of STAFF_RULES) {
    if (!rule.pattern.test(matchPath)) continue;
    if (rule.methods && !rule.methods.includes(method as HttpMethod)) continue;

    if (rule.permissions === null) return res.status(403).json({ error: "Your staff role doesn't include this. Ask your club's organizer to add it on the Staff page." });
    if (rule.permissions.length === 0) return next();
    if (!rule.permissions.some((p) => staffPerms.includes(p))) {
      const onlyPayments = rule.permissions.length === 1 && rule.permissions[0] === "payments";
      return res.status(403).json({ error: onlyPayments ? PAYMENTS_PERMISSION_ERROR : "Your staff role doesn't include this. Ask your club's organizer to add it on the Staff page." });
    }
    return next();
  }

  // Default-deny: no rule matched → staff cannot access this route
  return res.status(403).json({ error: "Your staff role doesn't include this. Ask your club's organizer to add it on the Staff page." });
}

/**
 * False only for a staff member without the Payments permission. Organizers and
 * super admins never pass through applyStaffRules, so staffPermissions is unset.
 */
export function staffMayTakePayments(res: Response): boolean {
  const perms = res.locals.staffPermissions as string[] | undefined;
  return perms === undefined || perms.includes("payments");
}

export const PAYMENTS_PERMISSION_ERROR =
  "Taking or changing payments needs the Payments permission. Ask your club's organizer to add it on the Staff page.";
