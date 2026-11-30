import { Router } from "express";
import {
  RELEASE_REPO as REPO,
  UPDATE_APPS,
  absolutizeFeed,
  downloadBase,
  isDmg,
  isWindowsFeed,
  parsePin,
  pickRelease,
  versionFromTag,
  type GithubRelease,
  type UpdateApp,
} from "../lib/releaseFeed";
import { APPLE_LOOKUP_URL, buildRiderAppVersion, parseAppleLookup } from "../lib/riderAppVersion";

const router = Router();

const CACHE_TTL_MS = 5 * 60 * 1000;
const GITHUB_HEADERS = { "User-Agent": "rm-roost-server", Accept: "application/vnd.github+json" };

/**
 * One cached copy of the repo's release list for every endpoint below, so the
 * download links and both apps' update checks together stay well under
 * GitHub's 60 unauthenticated requests per hour. On a GitHub error the last
 * good list is reused.
 */
let releasesCache: { releases: GithubRelease[]; fetchedAt: number } | null = null;
let releasesInFlight: Promise<GithubRelease[]> | null = null;

async function listReleases(): Promise<GithubRelease[]> {
  if (releasesCache && Date.now() - releasesCache.fetchedAt < CACHE_TTL_MS) return releasesCache.releases;
  releasesInFlight ??= (async () => {
    try {
      const r = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=50`, { headers: GITHUB_HEADERS });
      if (!r.ok) throw new Error(`GitHub ${r.status}`);
      const releases = (await r.json()) as GithubRelease[];
      releasesCache = { releases, fetchedAt: Date.now() };
      return releases;
    } catch (err) {
      if (releasesCache) return releasesCache.releases;
      throw err;
    } finally {
      releasesInFlight = null;
    }
  })();
  return releasesInFlight;
}

interface ReleaseLinks {
  tag: string;
  macArm: string;
  macX64: string;
  windows: string;
}

/**
 * Download links for the newest published release whose tag starts with
 * `prefix` ("desktop-v" / "connector-v"). Links come from the release's own
 * assets, so installer renames (RM-Tracker → RM-Roost) don't break them.
 * The repo holds both apps, so GitHub's single "latest" release can't be used.
 */
function releaseEndpoint(prefix: string, fallbackTag: string, fallbackStem: string) {
  const fromNames = (tag: string, stem: string): ReleaseLinks => {
    const base = `https://github.com/${REPO}/releases/download/${tag}`;
    return { tag, macArm: `${base}/${stem}-arm64.dmg`, macX64: `${base}/${stem}-x64.dmg`, windows: `${base}/${stem}-Setup.exe` };
  };

  return async (_req: any, res: any) => {
    try {
      const releases = await listReleases();
      const latest = releases.find(rel => !rel.draft && !rel.prerelease && rel.tag_name.startsWith(prefix));
      if (!latest) throw new Error(`no ${prefix} release`);
      const find = (test: (n: string) => boolean) => latest.assets.find(a => test(a.name))?.browser_download_url;
      const named = fromNames(latest.tag_name, fallbackStem);
      const links: ReleaseLinks = {
        tag: latest.tag_name,
        macArm: find(n => n.endsWith(".dmg") && n.includes("arm64")) ?? named.macArm,
        macX64: find(n => n.endsWith(".dmg") && n.includes("x64")) ?? named.macX64,
        windows: find(n => n.endsWith(".exe")) ?? named.windows,
      };
      return res.json(links);
    } catch {
      return res.json(fromNames(fallbackTag, fallbackStem));
    }
  };
}

router.get("/config/connector-release", releaseEndpoint("connector-v", "connector-v1.0.17", "RM-Connect"));
router.get("/config/desktop-release", releaseEndpoint("desktop-v", "desktop-v1.0.113", "RM-Roost"));

// ── Update feeds (see lib/releaseFeed.ts) ─────────────────────────────────────

const ymlCache = new Map<string, string>();

function updateApp(raw: unknown): UpdateApp | null {
  return raw === "desktop" || raw === "connector" ? raw : null;
}

/** Windows: electron-updater's latest.yml for the newest release of that app. */
router.get("/updates/:app/latest.yml", async (req, res) => {
  const app = updateApp(req.params.app);
  if (!app) return res.status(404).type("text/plain").send("Not found");
  res.set("Cache-Control", "no-store");
  try {
    const { prefix, pinEnv } = UPDATE_APPS[app];
    const release = pickRelease(await listReleases(), prefix, parsePin(process.env[pinEnv]), isWindowsFeed);
    if (!release) return res.status(404).type("text/plain").send("No update available");
    const asset = release.assets.find(a => isWindowsFeed(a.name))!;
    // A re-uploaded (--clobber) yml gets a new updated_at, so it isn't served stale.
    const key = `${asset.browser_download_url}@${asset.updated_at ?? ""}`;
    let yml = ymlCache.get(key);
    if (yml === undefined) {
      const r = await fetch(asset.browser_download_url, { headers: { "User-Agent": GITHUB_HEADERS["User-Agent"] } });
      if (!r.ok) throw new Error(`GitHub ${r.status}`);
      yml = absolutizeFeed(await r.text(), downloadBase(release.tag_name));
      ymlCache.set(key, yml);
    }
    return res.type("text/yaml").send(yml);
  } catch {
    // The updater logs this and tries again on its next check.
    return res.status(503).type("text/plain").send("Update check unavailable");
  }
});

/** macOS (unsigned, can't self-install): newest version + its .dmg links. */
router.get("/updates/:app/mac", async (req, res) => {
  const app = updateApp(req.params.app);
  if (!app) return res.status(404).json({ error: "Not found" });
  res.set("Cache-Control", "no-store");
  try {
    const { prefix, pinEnv } = UPDATE_APPS[app];
    const release = pickRelease(await listReleases(), prefix, parsePin(process.env[pinEnv]), isDmg);
    if (!release) return res.status(404).json({ error: "No update available" });
    const dmg = (arch: string) => release.assets.find(a => isDmg(a.name) && a.name.includes(arch))?.browser_download_url ?? null;
    return res.json({
      version: versionFromTag(release.tag_name, prefix),
      tag: release.tag_name,
      macArm: dmg("arm64"),
      macX64: dmg("x64"),
    });
  } catch {
    return res.status(503).json({ error: "Update check unavailable" });
  }
});

// ── Rider app: newest store version for its "Update available" prompt ────────

const APPLE_TTL_MS = 60 * 60 * 1000;
let appleCache: { value: { version: string; url: string | null } | null; fetchedAt: number } | null = null;

async function appleListing(): Promise<{ version: string; url: string | null } | null> {
  if (appleCache && Date.now() - appleCache.fetchedAt < APPLE_TTL_MS) return appleCache.value;
  try {
    const r = await fetch(APPLE_LOOKUP_URL, { headers: { "User-Agent": GITHUB_HEADERS["User-Agent"] }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`Apple ${r.status}`);
    const value = parseAppleLookup(await r.json());
    appleCache = { value, fetchedAt: Date.now() };
    return value;
  } catch {
    // Keep the last answer; with none, no iPhone prompt until Apple answers.
    return appleCache?.value ?? null;
  }
}

router.get("/config/rider-app-version", async (_req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  res.json(buildRiderAppVersion(await appleListing(), process.env));
});

export default router;
