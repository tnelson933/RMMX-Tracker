/**
 * Keeps the installed app up to date. RM Connect has a copy in
 * artifacts/connector/src/auto-update.ts.
 *
 * Windows: electron-updater downloads the new installer quietly (only the
 * changed blocks when the previous release has a .blockmap) from the feed the
 * RM Roost API serves at <cloud>/api/updates/<app>/latest.yml, then installs it
 * when the app quits, or at once via installNow().
 * macOS: the app isn't code-signed, so it can't replace itself; we only tell
 * the caller a newer version exists and where its .dmg is.
 * Offline or any error: logged, nothing shown; the next check tries again.
 */
import { app } from "electron";
import { autoUpdater } from "electron-updater";
import {
  UPDATE_CHECK_INTERVAL_MS,
  isNewerVersion,
  macDownloadUrl,
  macUpdateUrl,
  parseMacUpdateInfo,
  updateFeedUrl,
  type UpdateFeedApp,
} from "./update-policy";

export interface AutoUpdateOptions {
  feedApp: UpdateFeedApp;
  /** The cloud URL the app is using right now (re-read before every check). */
  cloudUrl: () => string;
  /** Windows: the new version is downloaded and installs on quit (or installNow()). */
  onDownloaded: (version: string) => void;
  /** macOS: a newer version exists; `downloadUrl` is its .dmg (null if none). */
  onMacUpdate: (version: string, downloadUrl: string | null) => void;
}

let downloadedVersion: string | null = null;

export function updateReadyVersion(): string | null {
  return downloadedVersion;
}

/** Windows only: quit now and run the downloaded installer silently, then reopen. */
export function installNow(): void {
  if (!downloadedVersion) return;
  autoUpdater.quitAndInstall(true, true);
}

export function startAutoUpdates(opts: AutoUpdateOptions): void {
  if (!app.isPackaged) return;
  if (process.platform === "win32") startWindows(opts);
  else if (process.platform === "darwin") startMac(opts);
}

function startWindows(opts: AutoUpdateOptions): void {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = {
    info: (m: unknown) => console.log("[updater]", m),
    warn: (m: unknown) => console.warn("[updater]", m),
    error: (m: unknown) => console.error("[updater]", m),
    debug: () => {},
  };

  autoUpdater.on("update-downloaded", info => {
    if (downloadedVersion === info.version) return;
    downloadedVersion = info.version;
    opts.onDownloaded(info.version);
  });
  autoUpdater.on("error", err => console.error("[updater] update error:", err?.message ?? err));

  const check = () => {
    // Once a version is downloaded there is nothing more to do until restart.
    if (downloadedVersion) return;
    try {
      autoUpdater.setFeedURL({ provider: "generic", url: updateFeedUrl(opts.cloudUrl(), opts.feedApp) });
    } catch (err) {
      console.error("[updater] bad feed URL:", err instanceof Error ? err.message : err);
      return;
    }
    autoUpdater.checkForUpdates().catch((err: Error) => console.error("[updater] check failed:", err?.message ?? err));
  };
  check();
  setInterval(check, UPDATE_CHECK_INTERVAL_MS);
}

function startMac(opts: AutoUpdateOptions): void {
  let toldAbout: string | null = null;
  const check = async () => {
    try {
      const res = await fetch(macUpdateUrl(opts.cloudUrl(), opts.feedApp), { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return;
      const info = parseMacUpdateInfo(await res.json());
      if (!info || !isNewerVersion(info.version, app.getVersion()) || toldAbout === info.version) return;
      toldAbout = info.version;
      opts.onMacUpdate(info.version, macDownloadUrl(info, process.arch));
    } catch (err) {
      console.error("[updater] mac check failed:", err instanceof Error ? err.message : err);
    }
  };
  void check();
  setInterval(() => void check(), UPDATE_CHECK_INTERVAL_MS);
}
