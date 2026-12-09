import type { NextFunction, Request, Response } from "express";
import { clientAddress } from "./clientAddress";
import { SendLimiter, waitText } from "./emailVerification";

/**
 * Per-caller limits for routes that send email, cost money (speech) or could
 * be used to sweep codes (audit S-16). Kept in memory like the login throttle:
 * the API runs as one instance and a restart only resets the counts.
 *
 * Set well above real use: a whole race-day venue can share one address
 * (the track's Wi-Fi), so these only stop scripted floods.
 */
const MIN = 60_000;
const limiters: SendLimiter[] = [];

function limit(
  limits: Array<{ max: number; windowMs: number }>,
  keyOf: (req: Request) => string,
  what: string,
) {
  const limiter = new SendLimiter(limits);
  limiters.push(limiter);
  return (req: Request, res: Response, next: NextFunction) => {
    const wait = limiter.take(keyOf(req));
    if (wait === 0) return next();
    res.setHeader("Retry-After", String(Math.ceil(wait / 1000)));
    return res.status(429).json({ error: `Too many ${what} from this connection. ${waitText(wait)} and try again.` });
  };
}

const byAddress = (req: Request) => clientAddress(req);
const byUser = (req: Request) => `user:${(req.session as any)?.userId ?? clientAddress(req)}`;

/** Public entry form: a venue's Wi-Fi may carry a whole gate line. */
export const publicRegistrationLimit = limit([{ max: 120, windowMs: 10 * MIN }], byAddress, "registrations");
/** Rider app/website sign-ups (each sends a verification email). */
export const riderSignupLimit = limit([{ max: 30, windowMs: 60 * MIN }], byAddress, "sign-ups");
/** Account deletion requests email support. */
export const deletionRequestLimit = limit([{ max: 5, windowMs: 60 * MIN }], byAddress, "requests");
/** Discount code checks (stops sweeping for valid codes). */
export const compCodeCheckLimit = limit([{ max: 60, windowMs: 10 * MIN }], byAddress, "code checks");
/** Signed waivers email a copy. */
export const waiverSignLimit = limit([{ max: 120, windowMs: 10 * MIN }], byAddress, "waivers");
/** Announcer speech is paid per call: per signed-in organizer. */
export const announcerSpeechLimit = limit([{ max: 240, windowMs: 10 * MIN }], byUser, "announcements");

setInterval(() => { for (const l of limiters) l.prune(); }, 10 * MIN).unref();
