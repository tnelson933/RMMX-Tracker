import { riderAccountForMobileToken } from "../lib/riderMobileTokens";

// Rider sign-in for rider-portal routes: the rider app's Bearer token, or a
// website rider session. Moved from routes/rider-portal.ts (Phase E).
export function requireRiderAuth(req: any, res: any, next: any) {
  // Bearer token auth (mobile app) is checked first whenever a token is presented,
  // so a revoked token (logout, password change) stops working even if the app's
  // cookie jar still carries a session from an earlier request.
  const auth = req.headers.authorization as string | undefined;
  if (!auth?.startsWith("Bearer ") && (req.session as any).riderAccountId) return next();

  if (auth?.startsWith("Bearer ")) {
    riderAccountForMobileToken(auth.slice(7))
      .then((riderAccountId) => {
        if (!riderAccountId) return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
        // For this request only: a non-enumerable property isn't serialized, so a
        // Bearer request never creates or changes a cookie session (audit S-11).
        Object.defineProperty(req.session, "riderAccountId", { value: riderAccountId, writable: true, configurable: true, enumerable: false });
        next();
      })
      .catch(() => res.status(500).json({ error: "Something went wrong on our end. Please try again in a minute." }));
    return;
  }

  return res.status(401).json({ error: "You're signed out. Sign in again, then try once more." });
}
