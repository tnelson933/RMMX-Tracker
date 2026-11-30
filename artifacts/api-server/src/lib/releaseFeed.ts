/**
 * Update feeds for the two installed apps (RM Roost desktop, RM Connect).
 *
 * Both apps' releases live in one GitHub repo, so GitHub's single "latest"
 * release is often the other app. These helpers pick the newest release by tag
 * prefix ("desktop-v" / "connector-v") that already carries the file the
 * updater needs, so a release whose builds are still uploading is skipped.
 *
 * Windows: electron-updater (generic provider) reads latest.yml from
 * /api/updates/<app>/. The yml lists the installer by bare file name; it is
 * rewritten to the absolute GitHub download URL of that same release, so the
 * installer and its .blockmap download straight from GitHub.
 *
 * macOS: the apps are not code-signed, so they cannot install updates
 * themselves. They read /api/updates/<app>/mac and open the new .dmg.
 *
 * DESKTOP_UPDATE_TAG / CONNECTOR_UPDATE_TAG (optional): "off" pauses that
 * app's updates; a tag (e.g. "desktop-v1.0.140") holds every install at that
 * release. Unset = newest release.
 */

export const RELEASE_REPO = "tnelson933/RMMX-Tracker";

export interface GithubAsset {
  name: string;
  browser_download_url: string;
  updated_at?: string;
}

export interface GithubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: GithubAsset[];
}

export type UpdateApp = "desktop" | "connector";

export const UPDATE_APPS: Record<UpdateApp, { prefix: string; pinEnv: string }> = {
  desktop: { prefix: "desktop-v", pinEnv: "DESKTOP_UPDATE_TAG" },
  connector: { prefix: "connector-v", pinEnv: "CONNECTOR_UPDATE_TAG" },
};

export type FeedPin = { kind: "newest" } | { kind: "off" } | { kind: "tag"; tag: string };

export function parsePin(raw: string | undefined): FeedPin {
  const value = (raw ?? "").trim();
  if (!value) return { kind: "newest" };
  if (/^(off|pause|paused|none|false|0)$/i.test(value)) return { kind: "off" };
  return { kind: "tag", tag: value };
}

/**
 * Newest published release for `prefix` that has an asset passing `hasAsset`.
 * GitHub lists releases newest first. A pinned tag must also match the prefix,
 * so a typo can't hand the desktop an RM Connect build.
 */
export function pickRelease(
  releases: GithubRelease[],
  prefix: string,
  pin: FeedPin,
  hasAsset: (name: string) => boolean,
): GithubRelease | null {
  if (pin.kind === "off") return null;
  return releases.find(rel =>
    !rel.draft &&
    !rel.prerelease &&
    rel.tag_name.startsWith(prefix) &&
    (pin.kind === "newest" || rel.tag_name === pin.tag) &&
    rel.assets.some(a => hasAsset(a.name)),
  ) ?? null;
}

export function downloadBase(tag: string, repo = RELEASE_REPO): string {
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`;
}

/**
 * Point every `url:` / `path:` entry in an electron-builder update yml at the
 * release's own download URL. Everything else (version, sha512, size) is left
 * byte-for-byte, so the updater's checksum check is unchanged.
 */
export function absolutizeFeed(yml: string, base: string): string {
  return yml.replace(
    /^(\s*(?:-\s+)?(?:url|path):[ \t]*)(['"]?)([^'"\r\n]+?)\2([ \t]*)$/gm,
    (whole, lead: string, _quote: string, value: string, trail: string) => {
      const name = value.trim();
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(name)) return whole;
      return `${lead}${base}/${encodeURIComponent(name)}${trail}`;
    },
  );
}

/** "desktop-v1.0.140" -> "1.0.140" */
export function versionFromTag(tag: string, prefix: string): string {
  return tag.startsWith(prefix) ? tag.slice(prefix.length) : tag;
}

export const isWindowsFeed = (name: string) => name === "latest.yml";
export const isDmg = (name: string) => name.toLowerCase().endsWith(".dmg");
