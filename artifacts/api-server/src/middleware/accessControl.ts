import type { Request, Response, NextFunction } from "express";
import { db } from "@workspace/db";
import { usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { applyStaffRules, normalizeAccessPath } from "./staffPermissions";

/**
 * Default-deny access control for everything mounted under /api.
 *
 * 1. Routes in PUBLIC_RULES are reachable without an organizer session. Route
 *    handlers that need a rider session or a token still enforce it themselves.
 * 2. Desktop/local-server sync routes accept a Bearer sync token, validated by
 *    the handler (resolveClubUser / sync.ts).
 * 3. Everything else requires an organizer-portal session (users table).
 *    - super_admin: unrestricted.
 *    - staff: per-permission rules in staffPermissions.ts, scoped to their club.
 *    - club_organizer and any other role: scoped to their own club by setting
 *      res.locals.staffClubId, which every route's ownership helper reads as
 *      "the club this caller is limited to".
 *
 * Public read routes stay unscoped (no staffClubId) for organizers and staff so a
 * signed-in user can still browse other clubs' public results, as before. For
 * every signed-in user res.locals.callerClubId / callerIsSuperAdmin are set
 * first; use callerOwnsClub() wherever a public route shows the owner more.
 */

type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";
type PublicRule = { pattern: RegExp; methods?: HttpMethod[]; reason: string };

const READ: HttpMethod[] = ["GET", "HEAD"];

export const PUBLIC_RULES: PublicRule[] = [
  // Handlers own their auth (login/setup/me return 401 themselves; rider routes use rider sessions/tokens).
  { pattern: /^\/healthz$/, reason: "health check" },
  { pattern: /^\/healthz\/deep$/, methods: READ, reason: "uptime monitor: database ok/fail and timing only (rate limited in handler)" },
  { pattern: /^\/auth(\/|$)/, reason: "login, setup, me" },
  { pattern: /^\/rider(\/|$)/, reason: "rider portal + mobile app (rider auth in handlers)" },
  { pattern: /^\/public\/og\/(event|racer)\/\d{1,9}\.png$/, methods: READ, reason: "link-preview share cards: events that aren't drafts or tests, public racer profiles only (private profiles 404)" },
  { pattern: /^\/public\/og\/result\/\d{1,9}\/\d{1,9}\.png$/, methods: READ, reason: "per-rider result share cards: public profiles with a finished result at an event that isn't a draft or test (private/under-18 profiles 404)" },
  { pattern: /^\/public(\/|$)/, reason: "public website and registration" },
  { pattern: /^\/account-deletion-request$/, methods: ["POST"], reason: "public account deletion request" },
  { pattern: /^\/organizer-inquiries$/, methods: ["POST"], reason: "public \"run your races on RM Roost\" form: validated, honeypot, rate limited in handler; reading inquiries is super admin only" },
  { pattern: /^\/app-errors$/, methods: ["POST"], reason: "rider app JS error reports: allowlisted fields, size-capped, rate limited in handler, logged only" },
  { pattern: /^\/stripe\/webhook$/, methods: ["POST"], reason: "Stripe webhook (signature checked)" },
  { pattern: /^\/stripe\/connect-webhook$/, methods: ["POST"], reason: "Stripe Connect webhook for clubs' own accounts (signature checked)" },
  { pattern: /^\/stripe\/config$/, methods: READ, reason: "Stripe publishable key for the in-page payment form (public by design)" },
  { pattern: /^\/stripe\/connect\/return$/, methods: READ, reason: "Stripe onboarding redirect" },
  { pattern: /^\/stripe\/clubs\/\d+\/status$/, methods: READ, reason: "club Stripe connected yes/no (desktop local server)" },
  { pattern: /^\/events\/\d+\/quick-checkin$/, methods: ["POST"], reason: "rider quick check-in (rider session checked in handler)" },

  // Read-only race data shown on public pages, gate pages, widgets and the rider app.
  { pattern: /^\/config\/(desktop|connector)-release$/, methods: READ, reason: "download links" },
  { pattern: /^\/config\/rider-app-version$/, methods: READ, reason: "rider app's update prompt: public store version numbers only" },
  { pattern: /^\/updates\/(desktop|connector)\/(latest\.yml|mac)$/, methods: READ, reason: "installed apps' update check: public release info from GitHub only" },
  { pattern: /^\/connector\/pair$/, methods: ["POST"], reason: "RM Connect pairing (code-authenticated, rate limited)" },
  { pattern: /^\/events$/, methods: READ, reason: "public results list" },
  { pattern: /^\/events\/\d+$/, methods: READ, reason: "public event page" },
  { pattern: /^\/events\/\d+\/(motos|results|penalty-summary)$/, methods: READ, reason: "public schedule/results/penalties (unpublished shown to the owning club only)" },
  { pattern: /^\/series\/\d+\/leaderboard$/, methods: READ, reason: "public series leaderboard" },
  { pattern: /^\/timing\/(live|leaderboard|announcer-live|crossings)\/\d+$/, methods: READ, reason: "live timing views" },
  { pattern: /^\/timing\/announcer-audio\/\d+$/, methods: READ, reason: "watch-live announcer audio" },
  { pattern: /^\/timing\/rmonitor-(feed|snapshot|status)$/, methods: READ, reason: "scoreboard feed" },
  { pattern: /^\/video\/(live-events|live-now|status\/\d+)$/, methods: READ, reason: "watch-live video status and the rider app Live now list" },
  { pattern: /^\/practice\/\d+\/live$/, methods: READ, reason: "practice live SSE (handler: own club, or a rider account's own riders only)" },
  { pattern: /^\/storage\/(objects|public-objects|uploads)\//, methods: READ, reason: "images and logos" },

  // Timing hardware ingest (audit S11). The handlers verify a reader token
  // (Bearer) or organizer session through lib/ingestAuth: a credential for another
  // club gets 403; none (older RM Connect / bridges, hand-programmed facility URLs)
  // is logged as timing_ingest_unauthenticated and refused once TIMING_INGEST_ENFORCE
  // (or the club's timing_ingest_auth) is set to enforce.
  { pattern: /^\/timing\/(crossing|impinj-crossing|zebra-crossing|active\/crossing|ping)$/, methods: ["POST"], reason: "reader ingest (credential checked in handler; enforced by TIMING_INGEST_ENFORCE)" },
  { pattern: /^\/timing\/readers\/[^/]+\/(crossing|active\/crossing|ping)$/, methods: ["POST"], reason: "per-reader token ingest (token checked in handler)" },
  { pattern: /^\/timing\/readers\/[^/]+\/scanner$/, methods: READ, reason: "hand scanner page: name, placement, server clock (token checked in handler)" },
  { pattern: /^\/scanner\/pair$/, methods: ["POST"], reason: "hand scanner pairing (6-digit code checked in handler)" },
  { pattern: /^\/support\/tickets\/\d+\/email-decision$/, methods: ["GET", "POST"], reason: "emailed approve/decline link for a support ticket (single-use token checked in handler)" },
  { pattern: /^\/twilio\/sms$/, methods: ["POST"], reason: "Twilio's incoming-text webhook for support-alert replies (Twilio signature and alert-list number checked in handler)" },
  { pattern: /^\/practice\/(\d+|active)\/crossing$/, methods: ["POST"], reason: "practice reader ingest (credential checked in handler; enforced by TIMING_INGEST_ENFORCE)" },
];

const BEARER_SYNC_ROUTE = /^\/clubs\/\d+\/(sync|sync-pull|desktop-push)$/;
// Paired RM Connect laptops send their laptop key; the handler validates it.
const BEARER_LAPTOP_ROUTE = /^\/connector\/laptop\//;

export function isPublicRoute(path: string, method: string): boolean {
  const m = method.toUpperCase() as HttpMethod;
  const p = normalizeAccessPath(path);
  return PUBLIC_RULES.some(r => r.pattern.test(p) && (!r.methods || r.methods.includes(m)));
}

export async function accessControlMiddleware(req: Request, res: Response, next: NextFunction) {
  // Lower-cased because Express routes ignore case: every check below (bearer
  // routes, the mirror block, staff rules) must see /Auth/Offline-Token as /auth/offline-token.
  const path = normalizeAccessPath(req.path);
  const method = req.method.toUpperCase();
  if (method === "OPTIONS") return next();

  const isPublic = isPublicRoute(path, method);
  const sessionUserId = (req.session as any)?.userId as number | undefined;

  if (!sessionUserId) {
    if (isPublic) return next();
    const auth = req.headers.authorization ?? "";
    if (BEARER_SYNC_ROUTE.test(path) && auth.startsWith("Bearer ")) return next();
    if (BEARER_LAPTOP_ROUTE.test(path) && auth.startsWith("Bearer ")) return next();
    return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  }

  // Mirroring (a super admin acting as an organizer): Quit always works, the
  // mirror picker answers the super admin, and the desktop app's offline sign-in
  // and sync can't be used to take the organizer's credentials or data away.
  if ((req.session as any)?.mirrorBy) {
    if (path === "/admin/mirror/stop" || path === "/admin/mirror/organizers") return next();
    // Includes pairing codes: a laptop key is a lasting club credential.
    if (path === "/auth/offline-token" || path === "/readers/pairing-codes" || /^\/clubs\/\d+\/(sync-pull|desktop-push)$/.test(path)) {
      return res.status(403).json({ error: "You can't do this while viewing an organizer's account. Exit that view first." });
    }
  }

  const [user] = await db
    .select({ role: usersTable.role, permissions: usersTable.permissions, clubId: usersTable.clubId })
    .from(usersTable)
    .where(eq(usersTable.id, sessionUserId));

  if (!user) {
    // Stale session (user deleted): treat as logged out.
    if (isPublic) return next();
    return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
  }

  // Who the signed-in caller is, set before any public-route return so public
  // handlers can tell the owning club (e.g. unpublished results) from everyone else.
  res.locals.callerIsSuperAdmin = user.role === "super_admin";
  if (user.clubId != null) res.locals.callerClubId = user.clubId;

  if (user.role === "super_admin") return next();

  // Public read routes stay reachable for organizers and staff (whatever their
  // permissions) and unscoped, so they can browse any club's public pages.
  // Handlers that reveal more to the owning club check res.locals.callerClubId.
  if (isPublic) return next();

  if (user.role === "staff") return applyStaffRules(user, path, method, res, next);

  if (user.clubId == null) {
    return res.status(403).json({ error: "Your account isn't linked to a club yet. Ask your club's owner to add you on the Team page." });
  }
  res.locals.staffClubId = user.clubId;
  return next();
}

/**
 * True when the signed-in caller belongs to this club (or is a super admin).
 * Works on public routes too, where staffClubId is deliberately not set.
 */
export function callerOwnsClub(res: Response, clubId: number | null | undefined): boolean {
  if (res.locals.callerIsSuperAdmin === true) return true;
  const callerClubId = res.locals.callerClubId;
  return typeof callerClubId === "number" && clubId != null && callerClubId === clubId;
}
