import express, { type Express } from "express";
import { randomBytes } from "node:crypto";
import path from "node:path";
import cors from "cors";
import pinoHttp from "pino-http";
import session from "express-session";
import ConnectPgSimple from "connect-pg-simple";
import { pool } from "@workspace/db";
import router from "./routes";
import { logger } from "./lib/logger";
import { redactLogUrl } from "./lib/logRedaction";
import stripeWebhooksRouter from "./routes/stripe-webhooks";
import { errorHandler } from "./middleware/errorHandler";
import { accessControlMiddleware } from "./middleware/accessControl";
import { ingestObservationMiddleware } from "./middleware/ingestObservation";
import { sharePageHandler } from "./routes/share-meta";

const app: Express = express();
// The Replit/deployment proxy terminates TLS before requests reach Express.
// Trust it so secure organizer sessions can be created and forwarded correctly.
app.set("trust proxy", 1);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: redactLogUrl(req.url),
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

// Cross-origin browser access (with cookies) only for our own sites. Requests
// without an Origin header (rider app, desktop app and local server, RM Connect,
// curl) aren't browser cross-origin requests and are unaffected. A refused
// origin just gets no Access-Control-Allow-Origin, so its page can't read replies.
const allowedOrigins = buildAllowedOrigins();
const DEV_ORIGIN = /^http:\/\/(rmtracker\.localhost|localhost|127\.0\.0\.1)(:\d+)?$/;
export function isAllowedOrigin(origin: string): boolean {
  if (allowedOrigins.has(origin)) return true;
  return process.env.NODE_ENV !== "production" && DEV_ORIGIN.test(origin);
}
function buildAllowedOrigins(): Set<string> {
  const origins = new Set([
    "https://www.rmroost.com",
    "https://rmroost.com",
    "https://rm-tracker-production-9c47.up.railway.app",
  ]);
  const add = (value: string | undefined) => {
    if (!value) return;
    try { origins.add(new URL(value.includes("://") ? value : `https://${value}`).origin); } catch { /* not a URL */ }
  };
  add(process.env.APP_URL);
  add(process.env.RAILWAY_PUBLIC_DOMAIN);
  // Replit (current production) serves the site from its own domains too.
  for (const d of (process.env.REPLIT_DOMAINS ?? "").split(",")) add(d.trim());
  for (const o of (process.env.CORS_EXTRA_ORIGINS ?? "").split(",")) add(o.trim());
  return origins;
}

app.use(cors({
  origin: (origin, callback) => callback(null, !origin || isAllowedOrigin(origin)),
  credentials: true,
}));

// Content-Security-Policy (audit S-17, owner 2026-12-09). What the website loads
// from elsewhere: Stripe (embedded checkout) and Google Fonts. Rider photos can
// be any https image. Live video, the announcer and timing
// feeds are same-origin (WebSocket / EventSource / blob:). Inline styles stay
// allowed (React style props, chart colours); inline scripts don't.
// Violations are reported to /api/csp-report and logged.
const CSP_BASE = [
  "default-src 'self'",
  "script-src 'self' https://js.stripe.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob:",
  "connect-src 'self' https://api.stripe.com https://*.stripe.com https://fonts.googleapis.com https://fonts.gstatic.com",
  "frame-src 'self' https://js.stripe.com https://*.stripe.com",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "report-uri /api/csp-report",
].join("; ");
export const CONTENT_SECURITY_POLICY = CSP_BASE;
export const CONTENT_SECURITY_POLICY_NOT_FRAMEABLE = `${CSP_BASE}; frame-ancestors 'self'`;
// The logo background remover runs in its own worker (race-platform
// src/lib/backgroundRemoval.worker.ts), which gets this policy instead: it
// downloads its model from staticimgly.com, runs it as WebAssembly through a
// loader it builds in memory (blob:), and its image library compiles code with
// eval. Only that worker file gets it; a worker has no page to inject into.
export const BACKGROUND_REMOVAL_WORKER_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
  "connect-src 'self' blob: data: https://staticimgly.com",
  "worker-src 'self' blob:",
  "report-uri /api/csp-report",
].join("; ");
const BACKGROUND_REMOVAL_WORKER_PATH = /^\/assets\/backgroundRemoval\.worker-[\w-]+\.js$/;

// Standard security headers.
// Pages other sites (and the rider app's web build) show in a frame stay
// frameable: the event/series widgets, Watch Live, live leaderboards, the
// rider live/phone camera pages and the in-app PDF viewer.
const FRAMEABLE_PATH = /^\/(widget|watch|live|rider-live|phone-live|pdf-view)(\/|$)/i;
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  // HTTPS only from now on for browsers that reached us over HTTPS (audit S-18).
  // No includeSubDomains or preload: other rmroost.com names aren't ours to commit.
  if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=15552000");
  if (BACKGROUND_REMOVAL_WORKER_PATH.test(req.path)) {
    res.setHeader("Content-Security-Policy", BACKGROUND_REMOVAL_WORKER_CSP);
  } else if (FRAMEABLE_PATH.test(req.path)) {
    res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  } else {
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY_NOT_FRAMEABLE);
  }
  next();
});

// Browsers POST a report here when the policy blocks something. Log what was
// blocked and on which page (no query strings), at most 30 a minute.
let cspReportsThisMinute = 0;
setInterval(() => { cspReportsThisMinute = 0; }, 60_000).unref();
const stripQuery = (u: unknown) => typeof u === "string" ? u.split(/[?#]/)[0].slice(0, 200) : undefined;
app.post("/api/csp-report", express.json({ type: ["application/csp-report", "application/json", "application/reports+json"], limit: "16kb" }), (req, res) => {
  if (cspReportsThisMinute++ < 30) {
    const r = (req.body?.["csp-report"] ?? req.body?.[0]?.body ?? req.body ?? {}) as Record<string, unknown>;
    logger.warn({
      directive: r["effective-directive"] ?? r["violated-directive"] ?? r["effectiveDirective"],
      blocked: stripQuery(r["blocked-uri"] ?? r["blockedURL"]),
      page: stripQuery(r["document-uri"] ?? r["documentURL"]),
    }, "Content-Security-Policy blocked a resource");
  }
  res.status(204).end();
});

// Artifact workflow readiness probes the service root. Keep it lightweight so
// the API remains routable to the website after restarts and publishes.
// When the API also serves the website (WEB_DIST_DIR), "/" is the home page and
// health checks use /api/healthz instead.
if (!process.env.WEB_DIST_DIR) {
  app.get("/", (_req, res) => {
    res.status(200).json({ status: "ok", service: "race-platform-api" });
  });
}

// Stripe webhooks need the raw body: mounted before express.json().
app.use(stripeWebhooksRouter);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Never fall back to a known secret: anyone could forge session cookies with it.
// Without SESSION_SECRET we use a random per-process secret, so sessions stop
// surviving restarts (everyone signs in again) but cannot be forged.
let sessionSecret = process.env.SESSION_SECRET ?? "";
if (!sessionSecret) {
  logger.error("SESSION_SECRET is not set; using a random secret. Sessions will not survive restarts.");
  sessionSecret = randomBytes(48).toString("hex");
} else if (sessionSecret.length < 32) {
  logger.warn("SESSION_SECRET is shorter than 32 characters; use a long random value.");
}
const PgSession = ConnectPgSimple(session);

app.use(
  session({
    store: new PgSession({
      pool: pool as any,
      tableName: "session",
      createTableIfMissing: true,
      errorLog: (...args) => logger.error({ args }, "Session store error"),
    }),
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      // COOKIE_SECURE=false allows a plain-HTTP test server (no domain/TLS yet).
      secure: process.env.COOKIE_SECURE
        ? process.env.COOKIE_SECURE === "true"
        : process.env.NODE_ENV === "production",
      httpOnly: true,
      // Not sent on cross-site POSTs, iframes or fetches (CSRF); still sent when
      // following a link to the site. The web app and its /api are one site.
      sameSite: "lax",
      // No global maxAge — login route sets it based on rememberMe choice
      // (30 days, or a browser-session cookie); the store expires idle sessions.
    },
  })
);

// Ingest observation runs first so it records every caller, including denied ones.
app.use("/api", ingestObservationMiddleware, accessControlMiddleware, router);

// Single-service hosting (Railway): when WEB_DIST_DIR points at the built website,
// the API also serves it, so the site and /api share one origin (what Caddy does in
// deploy/docker-compose.yml). Unset everywhere else, so nothing changes there.
const webDist = process.env.WEB_DIST_DIR;
if (webDist) {
  const indexHtml = path.join(webDist, "index.html");
  // HTML, service worker and manifest must revalidate so installed PWAs pick up new builds.
  const revalidate = new Set(["/index.html", "/sw.js", "/sw-auto-reload.js", "/manifest.webmanifest"]);
  app.use(express.static(webDist, {
    index: false,
    setHeaders(res, filePath) {
      const rel = "/" + path.relative(webDist, filePath).split(path.sep).join("/");
      if (revalidate.has(rel)) res.setHeader("Cache-Control", "no-cache");
      else if (rel.startsWith("/assets/")) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    },
  }));
  // Pages people share get their own link preview (title, description, card picture).
  app.get(/^\/(results|register|watch|live|racer)\/\d{1,9}\/?$/, sharePageHandler(indexHtml));
  // The rider app's one link (QR codes, flyers): each phone to its own store, anything else to /rider-app.
  // Store ids match race-platform/src/lib/appStores.ts (rider-app eas.json / app.json).
  app.get("/get-app", (req, res) => {
    const ua = String(req.headers["user-agent"] ?? "");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Vary", "User-Agent");
    if (/android/i.test(ua)) return res.redirect(302, "https://play.google.com/store/apps/details?id=com.rockymountain.riderapp");
    if (/iphone|ipad|ipod/i.test(ua)) return res.redirect(302, "https://apps.apple.com/app/id6791718924");
    return res.redirect(302, "/rider-app");
  });
  // SPA fallback for client-side routes; unknown /api paths still 404 as JSON above.
  app.get(/^(?!\/api(\/|$)).*/, (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(indexHtml);
  });
}

// Unknown API paths answer in JSON, like every other API response.
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "Not found" });
});

app.use(errorHandler);

export default app;
