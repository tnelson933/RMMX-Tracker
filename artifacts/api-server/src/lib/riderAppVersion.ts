/**
 * Newest store version of the rider app, for the app's "Update available"
 * prompt (GET /api/config/rider-app-version).
 *
 * - iPhone: read automatically from Apple's public App Store listing.
 * - Android: Google has no public version lookup, so RIDER_APP_ANDROID_VERSION
 *   is set when a new version is live on Google Play.
 * - RIDER_APP_MIN_VERSION (optional, both phones): older apps are told they
 *   must update before carrying on. Only for a version that no longer works.
 * - RIDER_APP_IOS_VERSION (optional) overrides Apple's listing.
 * Unset or unknown = no prompt. Store pages that aren't public yet = no prompt.
 */

export const RIDER_APP_BUNDLE_ID = "com.rockymountain.riderapp";
export const APP_STORE_URL = "https://apps.apple.com/app/id6791718924";
export const PLAY_STORE_URL = `https://play.google.com/store/apps/details?id=${RIDER_APP_BUNDLE_ID}`;
export const APPLE_LOOKUP_URL = `https://itunes.apple.com/lookup?bundleId=${RIDER_APP_BUNDLE_ID}&country=us`;

export interface StoreVersion {
  /** Newest version in that store, or null (not listed / not set). */
  latest: string | null;
  storeUrl: string;
}

export interface RiderAppVersionInfo {
  ios: StoreVersion;
  android: StoreVersion;
  /** Apps older than this must update. */
  minimum: string | null;
}

const VERSION = /^\d+\.\d+\.\d+$/;

export function cleanVersion(raw: unknown): string | null {
  const v = typeof raw === "string" ? raw.trim().replace(/^v/i, "") : "";
  return VERSION.test(v) ? v : null;
}

/** Apple's lookup reply -> version + listing URL (null when the app isn't public). */
export function parseAppleLookup(body: unknown): { version: string; url: string | null } | null {
  const results = (body as { results?: unknown })?.results;
  if (!Array.isArray(results)) return null;
  const app = results.find(r => (r as { bundleId?: unknown })?.bundleId === RIDER_APP_BUNDLE_ID) as
    { version?: unknown; trackViewUrl?: unknown } | undefined;
  const version = cleanVersion(app?.version);
  if (!version) return null;
  const url = typeof app?.trackViewUrl === "string" && app.trackViewUrl.startsWith("https://apps.apple.com/")
    ? app.trackViewUrl.split("?")[0]
    : null;
  return { version, url };
}

export function buildRiderAppVersion(
  apple: { version: string; url: string | null } | null,
  env: Record<string, string | undefined>,
): RiderAppVersionInfo {
  return {
    ios: {
      latest: cleanVersion(env.RIDER_APP_IOS_VERSION) ?? apple?.version ?? null,
      storeUrl: apple?.url ?? APP_STORE_URL,
    },
    android: { latest: cleanVersion(env.RIDER_APP_ANDROID_VERSION), storeUrl: PLAY_STORE_URL },
    minimum: cleanVersion(env.RIDER_APP_MIN_VERSION),
  };
}
