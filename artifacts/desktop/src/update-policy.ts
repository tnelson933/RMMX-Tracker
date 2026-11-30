/**
 * Pure rules for the app's update check (no Electron imports, unit tested).
 * RM Connect keeps a copy in artifacts/connector/src/update-policy.ts.
 */

export type UpdateFeedApp = "desktop" | "connector";

/** How often a running app checks for a new version. */
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Windows feed folder for electron-updater's generic provider (serves latest.yml). */
export function updateFeedUrl(cloudUrl: string, feedApp: UpdateFeedApp): string {
  return `${cloudUrl.trim().replace(/\/+$/, "")}/api/updates/${feedApp}`;
}

/** macOS check: newest version + .dmg links. */
export function macUpdateUrl(cloudUrl: string, feedApp: UpdateFeedApp): string {
  return `${updateFeedUrl(cloudUrl, feedApp)}/mac`;
}

function parts(version: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True only when `candidate` is a strictly higher x.y.z than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parts(candidate);
  const b = parts(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export interface MacUpdateInfo {
  version: string;
  macArm: string | null;
  macX64: string | null;
}

/** The .dmg for this Mac (Apple silicon = arm64), else whichever exists. */
export function macDownloadUrl(info: MacUpdateInfo, arch: string): string | null {
  return arch === "arm64" ? info.macArm ?? info.macX64 : info.macX64 ?? info.macArm;
}

export function parseMacUpdateInfo(body: unknown): MacUpdateInfo | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const link = (v: unknown) => (typeof v === "string" && /^https:\/\//.test(v) ? v : null);
  if (typeof b.version !== "string" || !parts(b.version)) return null;
  return { version: b.version, macArm: link(b.macArm), macX64: link(b.macX64) };
}
