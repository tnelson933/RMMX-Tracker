/**
 * The RM Roost platform team: super admins, and RM's own employees (staff
 * accounts made on Admin → Users, which have no club). They don't run races, so
 * they get the owner dashboard and no race-day, practice or setup pages
 * (owner, 2026-12-09). A super admin mirroring an organizer is signed in as that
 * organizer, so mirroring still shows the organizer's own menu.
 */
export function isPlatformTeam(user: { role?: string | null; clubId?: number | null } | null | undefined): boolean {
  if (!user) return false;
  return user.role === "super_admin" || (user.role === "staff" && user.clubId == null);
}

/** RM employee (not a super admin): sees the owner dashboard only. */
export function isPlatformStaff(user: { role?: string | null; clubId?: number | null } | null | undefined): boolean {
  return !!user && user.role === "staff" && user.clubId == null;
}

/** Organizer pages the platform team never uses (race day, practice, setup), by their permission key. */
export const RACE_RUNNING_PERM_KEYS = new Set([
  "practice",
  "gate_schedule",
  "series",
  "points_tables",
  "payments",
  "discount_codes",
  "notifications",
  "reader_setup",
  "offline_mode",
]);
