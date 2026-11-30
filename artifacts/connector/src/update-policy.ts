/**
 * Pure rules for the app's update check (no Electron imports, unit tested).
 * Copy of artifacts/desktop/src/update-policy.ts, plus isIdleForUpdate (RM Connect only).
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

/** RM Connect restarts itself to install an update only after this long without a read. */
export const IDLE_BEFORE_UPDATE_MS = 30 * 60 * 1000;

export interface ReaderActivity {
  activeMoto: unknown | null;
  pendingCrossings: number;
  testMode: boolean;
  device: { lastReadAt: string | null };
}

/**
 * Safe moment for RM Connect to restart and install: no reader is timing a
 * moto or running a reader test, no crossings are waiting to be sent, and
 * nothing has been read for
 * IDLE_BEFORE_UPDATE_MS. A read time that can't be parsed counts as busy.
 */
export function isIdleForUpdate(readers: ReaderActivity[], now: number, quietMs = IDLE_BEFORE_UPDATE_MS): boolean {
  return readers.every(r => {
    if (r.activeMoto) return false;
    if (r.testMode) return false;
    if (r.pendingCrossings > 0) return false;
    const last = r.device.lastReadAt;
    if (!last) return true;
    const t = Date.parse(last);
    return Number.isFinite(t) && now - t >= quietMs;
  });
}
