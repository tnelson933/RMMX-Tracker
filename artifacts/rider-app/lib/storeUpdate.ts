/**
 * "Update available" prompt rules (pure, unit tested). The website reports the
 * newest App Store / Google Play version at /api/config/rider-app-version.
 * Small fixes reach riders over the air without this; the prompt is only for a
 * new store version, which over-the-air updates can't deliver.
 */

export interface StoreVersion {
  latest: string | null;
  storeUrl: string;
}

export interface RiderAppVersionInfo {
  ios: StoreVersion;
  android: StoreVersion;
  minimum: string | null;
}

export type StoreUpdateDecision =
  | { kind: "none" }
  | { kind: "optional" | "required"; version: string; storeUrl: string };

/** Check again after this long in the background. */
export const STORE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

function parts(version: string | null | undefined): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec((version ?? "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True only when `candidate` is a strictly higher x.y.z than `current`. */
export function isNewerVersion(candidate: string | null | undefined, current: string | null | undefined): boolean {
  const a = parts(candidate);
  const b = parts(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export function parseVersionInfo(body: unknown): RiderAppVersionInfo | null {
  const b = body as Partial<RiderAppVersionInfo> | null;
  const store = (s: unknown): StoreVersion | null => {
    const v = s as Partial<StoreVersion> | null;
    if (!v || typeof v.storeUrl !== "string" || !/^https:\/\//.test(v.storeUrl)) return null;
    return { latest: parts(v.latest as string) ? (v.latest as string) : null, storeUrl: v.storeUrl };
  };
  const ios = store(b?.ios);
  const android = store(b?.android);
  if (!ios || !android) return null;
  return { ios, android, minimum: parts(b?.minimum as string) ? (b!.minimum as string) : null };
}

/**
 * - required: this app is older than the minimum and the store has a version
 *   at or above it (never block with nothing to install).
 * - optional: the store has a newer version the rider hasn't closed the prompt for.
 */
export function decideStoreUpdate(
  info: RiderAppVersionInfo | null,
  platform: string,
  current: string | null,
  dismissedVersion: string | null,
): StoreUpdateDecision {
  if (!info || !current || (platform !== "ios" && platform !== "android")) return { kind: "none" };
  const store = platform === "ios" ? info.ios : info.android;
  const latest = store.latest;
  if (!latest || !isNewerVersion(latest, current)) return { kind: "none" };
  if (info.minimum && isNewerVersion(info.minimum, current) && !isNewerVersion(info.minimum, latest)) {
    return { kind: "required", version: latest, storeUrl: store.storeUrl };
  }
  if (dismissedVersion === latest) return { kind: "none" };
  return { kind: "optional", version: latest, storeUrl: store.storeUrl };
}

/** Android opens the Play Store app directly; the https page is the fallback. */
export function marketUrl(storeUrl: string): string | null {
  const id = /[?&]id=([\w.]+)/.exec(storeUrl)?.[1];
  return id && storeUrl.startsWith("https://play.google.com/") ? `market://details?id=${id}` : null;
}
