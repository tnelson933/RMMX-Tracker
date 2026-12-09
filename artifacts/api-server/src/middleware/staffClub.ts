import type { Response } from "express";

/** The organizer's club, set by accessControlMiddleware (null for super admins and public routes). */
export function getStaffClubId(res: Response): number | null {
  const id = res.locals?.staffClubId;
  return typeof id === "number" ? id : null;
}
