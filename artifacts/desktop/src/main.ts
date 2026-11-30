// Must stay the first import: pins the data folder before anything reads it.
import "./user-data-path";
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  powerMonitor,
  shell,
  dialog,
} from "electron";
import { installNow, startAutoUpdates } from "./auto-update";
import path from "path";
import fs from "fs";
import http from "http";
import crypto from "crypto";
import dns from "dns";
import { ChildProcess, spawn } from "child_process";
import { SyncEngine } from "./sync-engine";
import {
  loadCredentials,
  saveCredentials,
  clearCredentials,
  getPublicCredentials,
  loadSessionCookie,
  saveSessionCookie,
  clearSessionCookie,
  migrateLegacyCloudUrl,
  resolveCloudUrl,
} from "./auth-manager";
import {
  listPorts,
  getSerialStatus,
  connectPort,
  disconnectPort,
} from "./serial";
import type { ActiveTransponderConfiguration } from "./active-transponder";
import { getNetworkInfo, scanLocalNetwork, probeDevice } from "./network-discovery";
import type { RfidHardware } from "./rfid-network";
import { ReaderManager, type ReaderInput, type ReaderStatus, type SavedReader } from "./reader-manager";
import { postCrossingToLocalServer } from "./crossing-post";

// ── Constants ─────────────────────────────────────────────────────────────────

const LOCAL_PORT = 9090;
const STARTUP_TIMEOUT_MS = 15_000;
const WINDOW_TITLE = "RM Roost";
const LOCAL_TIMING_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 4 });
// Origins the main window may navigate within (the bundled local server).
const LOCAL_APP_ORIGINS = new Set([
  `http://127.0.0.1:${LOCAL_PORT}`,
  `http://localhost:${LOCAL_PORT}`,
]);

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isLocalAppUrl(raw: string): boolean {
  const url = parseUrl(raw);
  return url != null && LOCAL_APP_ORIGINS.has(url.origin);
}

function isExternalWebUrl(raw: string): boolean {
  const url = parseUrl(raw);
  return url != null && (url.protocol === "https:" || url.protocol === "http:");
}

/**
 * Validates a cloud URL before credentials are sent to it. Production clouds
 * must use https; plain http is allowed only for local development hosts.
 * Returns the normalized URL (no trailing slash) or throws.
 */
function validateCloudUrl(raw: string): string {
  const url = parseUrl(String(raw ?? "").trim());
  if (!url) throw new Error("Cloud URL is not a valid URL.");
  const host = url.hostname.toLowerCase();
  const isLocalDevHost =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host.endsWith(".localhost");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalDevHost)) {
    throw new Error("Cloud URL must use https:// (http:// is allowed only for localhost development).");
  }
  return url.toString().replace(/\/$/, "");
}

// ── State ─────────────────────────────────────────────────────────────────────

let mainWindow: BrowserWindow | null = null;
let localServerProcess: ChildProcess | null = null;
// Per-launch secret that lets only this process hand the signed-in cloud
// account to the local server (for its cloud pass-through).
const LOCAL_CONTROL_TOKEN = crypto.randomBytes(32).toString("base64url");
let syncEngine: SyncEngine | null = null;
let readerStatePollTimer: ReturnType<typeof setInterval> | null = null;
let lastReaderState: boolean | null = null;

// ── App paths ─────────────────────────────────────────────────────────────────

function getResourcesPath(): string {
  if (app.isPackaged) {
    return process.resourcesPath;
  }
  return path.resolve(__dirname, "..", "..");
}

function getLocalServerDist(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "local-server", "dist");
  }
  return path.resolve(__dirname, "../../local-server/dist");
}

function getRacePlatformDist(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "race-platform");
  }
  return path.resolve(__dirname, "../../race-platform/dist/public");
}

function getDbPath(): string {
  return path.join(app.getPath("userData"), "race_data.db");
}

// ── Timing readers ────────────────────────────────────────────────────────────

let readerManager: ReaderManager | null = null;

/**
 * Every timing reader this computer connects to (several RM TrackRs and RFID
 * readers at once). Readers that were connected when the app last closed
 * reconnect at launch and keep retrying in the background.
 */
function readers(): ReaderManager {
  readerManager ??= new ReaderManager({
    settingsDir: app.getPath("userData"),
    localServerPort: LOCAL_PORT,
    httpAgent: LOCAL_TIMING_HTTP_AGENT,
    onStatus: sendReaderStatus,
    onCrossingResponse: flushSyncSoon,
    rediscover: findMovedReader,
    log: (message) => console.log(`[readers] ${message}`),
  });
  return readerManager;
}

function sendReaderStatus(status: ReaderStatus): void {
  const contents = mainWindow?.webContents;
  if (!contents || contents.isDestroyed()) return;
  contents.send("readers:status", status);
  // Single-reader pages (and older bundled ones) follow the first reader of each kind.
  if (status.active && readerManager?.firstOfKind("rm_trackr")?.id === status.id) {
    contents.send("active-transponder:status", status.active);
  } else if (status.rfid && readerManager?.firstOfKind("rfid")?.id === status.id) {
    contents.send("rfid-network:status", status.rfid);
  }
}

/** After the list changed (added, removed, renamed, connected, disconnected). */
function sendReaderList(): void {
  const contents = mainWindow?.webContents;
  if (!contents || contents.isDestroyed()) return;
  contents.send("readers:changed", readers().list());
  contents.send("active-transponder:status", readers().activeStatus(readers().firstOfKind("rm_trackr")?.id));
  contents.send("rfid-network:status", readers().rfidStatus(readers().firstOfKind("rfid")?.id));
}

/** The local server stored a crossing: push it now (a push, not a full pull). */
function flushSyncSoon(): void {
  syncEngine?.notifyLocalWrite();
}

/** No keyboard/mouse input for this long counts as nobody using the computer. */
const SYNC_USER_IDLE_SECONDS = 120;

/** Someone is using RM Roost: the window is showing and the computer had input recently. */
function isUserActive(): boolean {
  const win = mainWindow;
  if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return false;
  return powerMonitor.getSystemIdleTime() < SYNC_USER_IDLE_SECONDS;
}

/** Resolve a host name (e.g. impinj-xx-xx-xx.local) to its IP; null if it can't be found quickly. */
function resolveReaderHost(address: string): Promise<string | null> {
  const bare = address.trim().replace(/^\[([^\]]+)\](?::\d+)?$/, "$1").replace(/:\d+$/, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(bare)) return Promise.resolve(bare);
  return Promise.race([
    dns.promises.lookup(bare, { family: 4 }).then(r => r.address).catch(() => null),
    new Promise<null>(resolve => setTimeout(() => resolve(null), 3000)),
  ]);
}

/**
 * A reader that keeps failing may have been given a new address (router
 * restarted). Scan this computer's network; when exactly one reader of the
 * same kind answers at an address no other saved reader uses, that is it.
 */
async function findMovedReader(reader: SavedReader, others: SavedReader[]): Promise<string | null> {
  const claimed = new Set<string>();
  for (const other of others) {
    const ip = await resolveReaderHost(other.address);
    if (ip) claimed.add(ip);
  }
  const { devices } = await scanLocalNetwork(readers().connectedAddresses());
  const wantedKind = reader.kind === "rm_trackr" ? "active_transponder" : "rfid";
  const candidates = devices.filter(d => d.kind === wantedKind && !claimed.has(d.address));
  return candidates.length === 1 ? candidates[0].address : null;
}

function idArg(id: unknown): string {
  if (typeof id !== "string" || !id) throw new Error("Choose a reader first.");
  return id;
}

// ── Local server management ───────────────────────────────────────────────────

function startLocalServer(): Promise<void> {
  const indexMjs = path.join(getLocalServerDist(), "index.mjs");

  if (!fs.existsSync(indexMjs)) {
    const msg = `Local server not found at ${indexMjs}.\nRun "pnpm --filter @workspace/local-server run build" first.`;
    dialog.showErrorBox("Startup Error", msg);
    app.quit();
    return Promise.reject(new Error(msg));
  }

  const staticDir = getRacePlatformDist();
  const dbPath = getDbPath();

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(LOCAL_PORT),
    SQLITE_FILE: dbPath,
    SESSION_SECRET: deriveSessionSecret(),
    NODE_ENV: "production",
    DESKTOP_CONTROL_TOKEN: LOCAL_CONTROL_TOKEN,
  };

  if (fs.existsSync(staticDir)) {
    env.STATIC_FILES_DIR = staticDir;
  }

  // Pass CLOUD_URL (but NOT auth credentials) to the local server so it can
  // redirect /register/:id requests to the cloud registration page.
  // CLOUD_URL alone does not activate startAutoSync() — that requires CLUB_ID
  // plus auth credentials too. Falls back to the built-in production URL.
  env.CLOUD_URL = resolveCloudUrl(loadCredentials()?.cloudUrl);

  // Do NOT pass CLOUD_EMAIL / CLOUD_PASSWORD / CLUB_ID / SYNC_TOKEN to the
  // local-server subprocess — those would activate local-server's startAutoSync()
  // and create two competing sync loops hitting different API endpoints.

  // ELECTRON_RUN_AS_NODE=1 is required in packaged builds: process.execPath
  // points to the Electron binary, not a bare Node executable. This flag makes
  // Electron skip its GUI bootstrap and behave exactly like `node <script>`.
  // The local server stores uploaded images in "<cwd>/.uploads". Run it from
  // the data folder: a packaged app's own working directory can be read-only
  // ("/" when a macOS app is opened from Finder) or replaced on upgrade.
  const dataDir = app.getPath("userData");
  migrateLocalUploads(dataDir);
  localServerProcess = spawn(process.execPath, [indexMjs], {
    cwd: dataDir,
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Collect stderr so we can show the real crash reason in the error dialog.
  const stderrLines: string[] = [];

  localServerProcess.stdout?.on("data", (data: Buffer) => {
    process.stdout.write(`[local-server] ${data.toString()}`);
  });

  localServerProcess.stderr?.on("data", (data: Buffer) => {
    const text = data.toString();
    process.stderr.write(`[local-server] ${text}`);
    stderrLines.push(...text.split("\n").filter(Boolean));
    if (stderrLines.length > 40) stderrLines.splice(0, stderrLines.length - 40);
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    function fail(err: Error) {
      if (!settled) {
        settled = true;
        reject(err);
      }
    }
    function succeed() {
      if (!settled) {
        settled = true;
        resolve();
      }
    }

    // Fail fast if the process exits before the healthcheck passes.
    localServerProcess!.on("exit", (code) => {
      localServerProcess = null;
      if (!settled) {
        const detail = stderrLines.slice(-20).join("\n") || "(no output)";
        fail(
          new Error(
            `Local server exited with code ${code ?? "null"}.\n\nOutput:\n${detail}`,
          ),
        );
      }
    });

    // Poll the healthcheck endpoint until the server is up.
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    function probe() {
      if (settled) return;
      const req = http.get(
        `http://127.0.0.1:${LOCAL_PORT}/api/healthz`,
        (res) => {
          if (res.statusCode === 200) {
            succeed();
          } else if (Date.now() < deadline) {
            setTimeout(probe, 300);
          } else {
            const detail = stderrLines.slice(-20).join("\n") || "(no output)";
            fail(
              new Error(
                `Local server did not start in time.\n\nOutput:\n${detail}`,
              ),
            );
          }
        },
      );
      req.on("error", () => {
        if (settled) return;
        if (Date.now() < deadline) {
          setTimeout(probe, 300);
        } else {
          const detail = stderrLines.slice(-20).join("\n") || "(no output)";
          fail(
            new Error(
              `Local server did not respond in time.\n\nOutput:\n${detail}`,
            ),
          );
        }
      });
      req.end();
    }
    probe();
  });
}

/**
 * Earlier builds ran the local server from the app's working directory, so
 * uploaded images landed in "<cwd>/.uploads". Copy them into the data folder
 * once so logos and event images that were never synced keep displaying.
 */
function migrateLocalUploads(dataDir: string): void {
  const target = path.join(dataDir, ".uploads");
  if (fs.existsSync(target)) return;
  const candidates = new Set([
    path.join(process.cwd(), ".uploads"),
    path.join(path.dirname(process.execPath), ".uploads"),
  ]);
  for (const source of candidates) {
    if (path.resolve(source) === path.resolve(target) || !fs.existsSync(source)) continue;
    try {
      fs.cpSync(source, target, { recursive: true, force: false, errorOnExist: false });
      console.log(`[main] Copied local uploads from ${source} to ${target}`);
    } catch (err) {
      console.warn(
        `[main] Could not copy local uploads from ${source}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

function stopLocalServer(): Promise<void> {
  return new Promise((resolve) => {
    if (!localServerProcess) {
      resolve();
      return;
    }
    localServerProcess.once("exit", () => resolve());
    localServerProcess.kill("SIGTERM");
    setTimeout(() => {
      if (localServerProcess) {
        localServerProcess.kill("SIGKILL");
      }
    }, 3000);
  });
}

function startReaderStatePolling(): void {
  if (readerStatePollTimer) return;

  const poll = () => {
    const req = http.get(
      `http://127.0.0.1:${LOCAL_PORT}/api/timing/reader-state`,
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) return;
          try {
            const state = JSON.parse(body) as { reading?: unknown };
            if (typeof state.reading === "boolean" && state.reading !== lastReaderState) {
              lastReaderState = state.reading;
              readers().setReading(state.reading);
            }
          } catch {
            // Ignore a malformed poll response and try again on the next tick.
          }
        });
      },
    );
    req.setTimeout(900, () => req.destroy());
    req.on("error", () => {
      // The local server may be stopping; leave the last known state unchanged.
    });
  };

  poll();
  readerStatePollTimer = setInterval(poll, 1_000);
}

function stopReaderStatePolling(): void {
  if (readerStatePollTimer) {
    clearInterval(readerStatePollTimer);
    readerStatePollTimer = null;
  }
  lastReaderState = null;
}

// ── Session secret (derived from machine-stable data) ─────────────────────────

function deriveSessionSecret(): string {
  const configDir = app.getPath("userData");
  const secretFile = path.join(configDir, ".session-secret");
  if (fs.existsSync(secretFile)) {
    return fs.readFileSync(secretFile, "utf8").trim();
  }
  const secret = crypto.randomBytes(36).toString("base64url");
  fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  return secret;
}

// ── Cloud account for the local server's pass-through ─────────────────────────

/**
 * Hands the saved cloud account (or a sign-out) to the local server, which uses
 * it to forward /api requests it can't answer offline to the cloud. Sent over
 * loopback with the per-launch control token; never via environment variables,
 * which would also start the local server's own auto-sync loop.
 */
function sendCloudCredentialsToLocalServer(): void {
  const creds = loadCredentials();
  const payload = creds?.email && creds.password
    ? { email: creds.email, password: creds.password, cloudUrl: resolveCloudUrl(creds.cloudUrl) }
    : { clear: true };
  const body = JSON.stringify(payload);
  const req = http.request(
    {
      host: "127.0.0.1",
      port: LOCAL_PORT,
      path: "/api/desktop/cloud-credentials",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        "X-RM-Desktop-Control": LOCAL_CONTROL_TOKEN,
      },
    },
    (res) => {
      if (res.statusCode !== 200) {
        console.error(`[auth] Local server rejected cloud credentials: HTTP ${res.statusCode}`);
      }
      res.resume();
    },
  );
  req.on("error", (err) => {
    console.error(`[auth] Could not pass cloud credentials to the local server: ${err.message}`);
  });
  req.end(body);
}

// ── Sync engine management ────────────────────────────────────────────────────

function startSyncEngine(): void {
  const creds = loadCredentials();
  if (!creds?.email || !creds.password) return;

  syncEngine = new SyncEngine({
    dbPath: getDbPath(),
    cloudUrl: resolveCloudUrl(creds.cloudUrl),
    clubId: creds.clubId,
    email: creds.email,
    password: creds.password,
    loadCachedCookie:  loadSessionCookie,
    saveCachedCookie:  saveSessionCookie,
    clearCachedCookie: clearSessionCookie,
    isUserActive,
  });

  syncEngine.onChange((state) => {
    mainWindow?.webContents.send("sync:stateChange", state);
  });

  syncEngine.start();
}

function stopSyncEngine(): void {
  syncEngine?.destroy();
  syncEngine = null;
}

// ── Window creation ───────────────────────────────────────────────────────────

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 800,
    title: WINDOW_TITLE,
    backgroundColor: "#0f172a",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // The preload only uses contextBridge/ipcRenderer (plus process.platform,
      // which sandboxed preloads still expose), so it runs fine sandboxed.
      sandbox: true,
      // Allow Web Audio API (AudioContext) to play without requiring a prior
      // user gesture — needed so RFID crossing pings fire reliably even when
      // the organizer hasn't clicked recently.
      autoplayPolicy: "no-user-gesture-required",
    },
  });

  mainWindow.loadURL(`http://127.0.0.1:${LOCAL_PORT}/login`);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Only hand real web links to the OS browser; never file:, custom
    // protocol handlers, or other schemes.
    if (isExternalWebUrl(url) && !isLocalAppUrl(url)) {
      void shell.openExternal(url);
    } else if (!isExternalWebUrl(url)) {
      console.warn(`[security] Blocked window.open to non-web URL: ${url}`);
    }
    return { action: "deny" };
  });

  // Keep the main window on the local app origin. Off-origin web links open in
  // the system browser instead of replacing the app (and its preload bridge).
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isLocalAppUrl(url)) return;
    event.preventDefault();
    if (isExternalWebUrl(url)) {
      void shell.openExternal(url);
    } else {
      console.warn(`[security] Blocked navigation to non-web URL: ${url}`);
    }
  });
  mainWindow.webContents.on("will-redirect", (event, url) => {
    if (isLocalAppUrl(url)) return;
    event.preventDefault();
    console.warn(`[security] Blocked redirect away from the local app: ${url}`);
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  buildMenu();
}

// ── Application menu ──────────────────────────────────────────────────────────

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        {
          label: "Cloud Sync Settings…",
          click: () => openSyncSettings(),
        },
        {
          label: "Serial / RFID Settings…",
          click: () => openSerialSettings(),
        },
        { type: "separator" },
        {
          label: "Open Database File",
          click: () => shell.showItemInFolder(getDbPath()),
        },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "File",
      submenu: [
        {
          label: "Force Sync Now",
          accelerator: "CmdOrCtrl+Shift+S",
          click: () => void syncEngine?.flush(),
        },
        { type: "separator" },
        { role: "close" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [{ role: "minimize" }, { role: "zoom" }],
    },
  ];

  if (process.env.NODE_ENV === "development" || !app.isPackaged) {
    (template[2].submenu as Electron.MenuItemConstructorOptions[]).push(
      { type: "separator" },
      { role: "toggleDevTools" },
    );
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function openSyncSettings(): void {
  mainWindow?.webContents.executeJavaScript(
    `window.dispatchEvent(new CustomEvent('rm-open-sync-settings'))`,
  );
}

function openSerialSettings(): void {
  mainWindow?.webContents.executeJavaScript(
    `window.dispatchEvent(new CustomEvent('rm-open-serial-settings'))`,
  );
}

// ── IPC handlers ──────────────────────────────────────────────────────────────

function registerIpcHandlers(): void {
  ipcMain.handle("sync:getState", () => {
    return (
      syncEngine?.getState() ?? {
        status: "idle" as const,
        pendingCount: 0,
        lastSyncedAt: null,
        lastError: null,
        cloudUrl: null,
        clubId: null,
      }
    );
  });

  ipcMain.handle("sync:flush", async () => {
    await syncEngine?.flush();
  });

  ipcMain.handle("sync:setInterval", (_event, ms: number) => {
    syncEngine?.setInterval(ms);
  });

  ipcMain.handle("serial:listPorts", async () => {
    return listPorts();
  });

  ipcMain.handle("serial:connect", async (_event, portPath: string, baudRate?: number) => {
    await connectPort(portPath, baudRate, (rfidNumber) => {
      postCrossingToLocalServer(
        { port: LOCAL_PORT, agent: LOCAL_TIMING_HTTP_AGENT },
        { tag: rfidNumber, readerId: `serial:${portPath}`, readerName: "Serial reader" },
        { onResponse: flushSyncSoon },
      );
      mainWindow?.webContents.send("serial:status", getSerialStatus());
    });
    mainWindow?.webContents.send("serial:status", getSerialStatus());
  });

  ipcMain.handle("serial:disconnect", () => {
    disconnectPort();
    mainWindow?.webContents.send("serial:status", getSerialStatus());
  });

  ipcMain.handle("serial:getStatus", () => getSerialStatus());

  // ── Timing readers: several at once, each with its own id and name ──────────
  ipcMain.handle("readers:list", () => readers().list());
  ipcMain.handle("readers:add", (_event, input: ReaderInput) => {
    const added = readers().add({
      name: typeof input?.name === "string" ? input.name : undefined,
      kind: input?.kind,
      address: String(input?.address ?? ""),
      hardware: input?.hardware,
    });
    sendReaderList();
    return added;
  });
  ipcMain.handle("readers:update", (_event, id: string, changes: { name?: string; address?: string; hardware?: RfidHardware }) => {
    const updated = readers().update(idArg(id), {
      name: typeof changes?.name === "string" ? changes.name : undefined,
      address: typeof changes?.address === "string" ? changes.address : undefined,
      hardware: changes?.hardware,
    });
    sendReaderList();
    return updated;
  });
  ipcMain.handle("readers:remove", (_event, id: string) => {
    readers().remove(idArg(id));
    sendReaderList();
  });
  ipcMain.handle("readers:connect", async (_event, id: string) => {
    try {
      await readers().connect(idArg(id));
    } finally {
      sendReaderList();
    }
  });
  ipcMain.handle("readers:disconnect", (_event, id: string) => {
    readers().disconnect(idArg(id));
    sendReaderList();
  });
  ipcMain.handle("readers:startTest", (_event, id: string) => readers().startTest(idArg(id)));
  ipcMain.handle("readers:stopTest", (_event, id: string) => readers().stopTest(idArg(id)));
  ipcMain.handle("readers:configure", (_event, id: string, configuration: ActiveTransponderConfiguration) => {
    readers().configure(idArg(id), configuration);
    sendReaderList();
  });
  ipcMain.handle("readers:syncClock", (_event, id: string) => readers().syncClock(idArg(id)));

  // ── Single-reader channels: the first reader of each kind ───────────────────
  // Kept so single-reader pages and older bundled pages keep working.
  const firstRmTrackrId = (): string => {
    const reader = readers().firstOfKind("rm_trackr");
    if (!reader) throw new Error("Connect to the RM TrackR first.");
    return reader.id;
  };

  ipcMain.handle("active-transponder:connect", async (_event, ip?: string) => {
    const address = typeof ip === "string" ? ip.trim() : "";
    let id = readers().firstOfKind("rm_trackr")?.id;
    if (!id) {
      id = readers().add({ kind: "rm_trackr", address }).id;
    } else if (address) {
      readers().update(id, { address });
    }
    try {
      await readers().connect(id);
    } finally {
      sendReaderList();
    }
  });

  ipcMain.handle("active-transponder:disconnect", () => {
    const reader = readers().firstOfKind("rm_trackr");
    // Turned off on purpose: don't reconnect by itself at the next launch.
    if (reader) readers().disconnect(reader.id);
    sendReaderList();
  });

  ipcMain.handle("active-transponder:getStatus", () => readers().activeStatus(readers().firstOfKind("rm_trackr")?.id));
  ipcMain.handle("active-transponder:startTest", () => readers().startTest(firstRmTrackrId()));
  ipcMain.handle("active-transponder:stopTest", () => readers().stopTest(firstRmTrackrId()));
  ipcMain.handle("active-transponder:configure", (_event, configuration: ActiveTransponderConfiguration) => {
    readers().configure(firstRmTrackrId(), configuration);
  });
  ipcMain.handle("active-transponder:syncClock", () => readers().syncClock(firstRmTrackrId()));

  // Local-network (no internet) hardware setup
  ipcMain.handle("network:getInfo", () => getNetworkInfo());
  ipcMain.handle("network:scan", () => {
    // Never probe readers this app already holds a session with.
    return scanLocalNetwork(readers().connectedAddresses());
  });
  ipcMain.handle("network:probe", (_event, host: string) => probeDevice(String(host ?? "")));

  ipcMain.handle("rfid-network:getSettings", () => {
    const reader = readers().firstOfKind("rfid");
    return reader ? { address: reader.address, hardware: reader.hardware ?? "impinj" } : {};
  });
  ipcMain.handle("rfid-network:getStatus", () => readers().rfidStatus(readers().firstOfKind("rfid")?.id));
  ipcMain.handle("rfid-network:connect", async (_event, address: string, hardware: RfidHardware) => {
    if (!["impinj", "zebra", "generic"].includes(hardware)) throw new Error("Unknown RFID reader type.");
    let id = readers().firstOfKind("rfid")?.id;
    if (!id) {
      id = readers().add({ kind: "rfid", address: String(address ?? ""), hardware }).id;
    } else {
      readers().update(id, { address: String(address ?? ""), hardware });
    }
    try {
      await readers().connect(id);
    } finally {
      sendReaderList();
    }
  });
  ipcMain.handle("rfid-network:disconnect", () => {
    const reader = readers().firstOfKind("rfid");
    if (reader) readers().disconnect(reader.id);
    sendReaderList();
  });

  ipcMain.handle("auth:getCredentials", () => getPublicCredentials());

  ipcMain.handle(
    "auth:setCredentials",
    (_event, email: string, password: string, rawCloudUrl: string, clubId: string) => {
      const cloudUrl = validateCloudUrl(resolveCloudUrl(rawCloudUrl));
      saveCredentials({ email, password, cloudUrl, clubId });
      sendCloudCredentialsToLocalServer();
      stopSyncEngine();
      startSyncEngine();
    },
  );

  ipcMain.handle("auth:clearCredentials", () => {
    clearCredentials();
    sendCloudCredentialsToLocalServer();
    stopSyncEngine();
  });

  ipcMain.handle(
    "auth:cloudLogin",
    async (_event, email: string, password: string, fallbackCloudUrl: string) => {
      const saved = loadCredentials();
      // A saved URL wins; otherwise the renderer's built-in URL; otherwise the
      // production default. Retired Replit URLs resolve to the default.
      const rawCloudUrl = resolveCloudUrl(saved?.cloudUrl || fallbackCloudUrl);
      let cloudUrl: string;
      try {
        cloudUrl = validateCloudUrl(rawCloudUrl);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }

      try {
        const loginRes = await fetch(`${cloudUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        });

        if (!loginRes.ok) {
          const body = await loginRes.text().catch(() => "");
          return { ok: false, error: `Cloud login failed (${loginRes.status}): ${body}` };
        }

        const data = (await loginRes.json()) as { user?: { clubId?: number } };
        const clubId = data?.user?.clubId;
        if (!clubId) {
          return { ok: false, error: "Cloud login succeeded but no club ID was returned." };
        }

        saveCredentials({ email, password, cloudUrl, clubId: String(clubId) });
        sendCloudCredentialsToLocalServer();
        stopSyncEngine();
        startSyncEngine();

        if (syncEngine) {
          await syncEngine.flush();
          // Surface any sync error so the UI can warn the user that data may be
          // incomplete, without blocking the login flow.
          const syncState = syncEngine.getState();
          if (syncState.status === "error" && syncState.lastError) {
            return { ok: true, syncWarning: syncState.lastError };
          }
        }

        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  ipcMain.handle(
    "ai:suggestPointsTable",
    async (
      _event,
      body: { scoringDescription: string; motoDescription?: string },
    ) => {
      if (!syncEngine) {
        return {
          ok: false,
          status: 503,
          data: {
            error:
              "Cloud sync not configured. Please open Cloud Sync Settings and connect to your server first.",
          },
        };
      }
      try {
        return await syncEngine.cloudFetch("/api/ai/suggest-points-table", {
          method: "POST",
          body,
        });
      } catch (err) {
        return {
          ok: false,
          status: 500,
          data: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    },
  );

  ipcMain.handle(
    "ai:tweakPointsTable",
    async (_event, body: { instruction: string; currentTable: unknown }) => {
      if (!syncEngine) {
        return {
          ok: false,
          status: 503,
          data: { error: "Cloud sync not configured." },
        };
      }
      try {
        return await syncEngine.cloudFetch("/api/ai/tweak-points-table", {
          method: "POST",
          body,
        });
      } catch (err) {
        return {
          ok: false,
          status: 500,
          data: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    },
  );

  ipcMain.handle("app:getVersion", () => app.getVersion());

  // Synchronous IPC — preload calls this with sendSync to expose cloudUrl
  // to the renderer before any React code runs (needed by getPublicOrigin()).
  ipcMain.on("auth:getCloudUrlSync", (event) => {
    event.returnValue = resolveCloudUrl(loadCredentials()?.cloudUrl);
  });

  // ── AI Assistant conversation handlers (AIAssistant component) ───────────────
  // These route through the sync engine's authenticated cloudFetch so that the
  // floating AI Assistant panel works on desktop exactly as it does on the web.

  ipcMain.handle("ai:listConversations", async () => {
    if (!syncEngine) return { ok: false, status: 503, data: [] };
    try {
      return await syncEngine.cloudFetch("/api/anthropic/conversations");
    } catch (err) {
      return { ok: false, status: 500, data: [] };
    }
  });

  ipcMain.handle("ai:createConversation", async (_event, title: string) => {
    if (!syncEngine) return { ok: false, status: 503, data: null };
    try {
      return await syncEngine.cloudFetch("/api/anthropic/conversations", {
        method: "POST",
        body: { title },
      });
    } catch (err) {
      return { ok: false, status: 500, data: null };
    }
  });

  ipcMain.handle("ai:getConversation", async (_event, id: number) => {
    if (!syncEngine) return { ok: false, status: 503, data: null };
    try {
      return await syncEngine.cloudFetch(`/api/anthropic/conversations/${id}`);
    } catch (err) {
      return { ok: false, status: 500, data: null };
    }
  });

  ipcMain.handle("ai:deleteConversation", async (_event, id: number) => {
    if (!syncEngine) return { ok: false, status: 503, data: null };
    try {
      return await syncEngine.cloudFetch(`/api/anthropic/conversations/${id}`, {
        method: "DELETE",
      });
    } catch (err) {
      return { ok: false, status: 500, data: null };
    }
  });

  // ai:sendMessage collects the full SSE stream from the cloud streaming endpoint
  // and returns the assembled text in one shot — no token-by-token streaming on desktop.
  ipcMain.handle("ai:sendMessage", async (_event, convId: number, content: string, eventId?: number) => {
    if (!syncEngine) {
      return { ok: false, error: "Cloud sync not configured. Please connect via Cloud Sync Settings." };
    }
    try {
      const body: Record<string, unknown> = { content };
      if (eventId) body.eventId = eventId;
      const result = await syncEngine.cloudFetch(
        `/api/anthropic/conversations/${convId}/messages`,
        { method: "POST", body },
      );
      if (!result.ok) {
        const errData = result.data as any;
        return { ok: false, error: errData?.error ?? `Server error (${result.status})` };
      }
      // The cloud endpoint streams SSE; cloudFetch buffers it all into a string.
      const sseText = typeof result.data === "string" ? result.data : "";
      let full = "";
      for (const line of sseText.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        try {
          const payload = JSON.parse(line.slice(6)) as {
            content?: string;
            done?: boolean;
            error?: string;
          };
          if (payload.content) full += payload.content;
          else if (payload.error) return { ok: false, error: payload.error };
        } catch { /* skip malformed SSE lines */ }
      }
      return { ok: true, text: full };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

// ── Auto-updater ──────────────────────────────────────────────────────────────

function setupAutoUpdater(): void {
  // Visible window if there is one, so the prompt sits on top of RM Roost.
  const parent = () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined);
  const show = (options: Electron.MessageBoxOptions) => {
    const win = parent();
    return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
  };

  startAutoUpdates({
    feedApp: "desktop",
    cloudUrl: () => resolveCloudUrl(loadCredentials()?.cloudUrl),
    // Downloaded quietly in the background; ask once. "Later" installs it the
    // next time RM Roost is closed, so a race in progress is never interrupted.
    onDownloaded: version => {
      void show({
        type: "info",
        title: "Update ready",
        message: `RM Roost ${version} is ready to install.`,
        detail: "Restart now to finish, or it installs the next time you close RM Roost. Your events and results stay on this computer.",
        buttons: ["Restart now", "Later"],
        defaultId: 1,
        cancelId: 1,
      }).then(({ response }) => {
        if (response === 0) installNow();
      });
    },
    // macOS builds aren't code-signed, so they can't install updates themselves.
    onMacUpdate: (version, downloadUrl) => {
      void show({
        type: "info",
        title: "Update available",
        message: `RM Roost ${version} is available.`,
        detail: "Download it, then drag RM Roost into Applications to replace this version. Your events and results stay on this computer.",
        buttons: downloadUrl ? ["Download", "Later"] : ["OK"],
        defaultId: 0,
        cancelId: downloadUrl ? 1 : 0,
      }).then(({ response }) => {
        if (downloadUrl && response === 0) void shell.openExternal(downloadUrl);
      });
    },
  });
}

// ── Electron app lifecycle ────────────────────────────────────────────────────

app.whenReady().then(async () => {
  registerIpcHandlers();
  // Before anything reads the saved cloud URL (local server env, sync engine).
  migrateLegacyCloudUrl();

  try {
    await startLocalServer();
    console.log(`[main] Local server ready on :${LOCAL_PORT}`);
    sendCloudCredentialsToLocalServer();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    dialog.showErrorBox("Failed to start local server", msg);
    app.quit();
    return;
  }

  createWindow();
  startSyncEngine();
  // Waking from sleep: sync at once instead of waiting out an idle interval or backoff.
  powerMonitor.on("resume", () => void syncEngine?.flush());
  startReaderStatePolling();
  readers().connectSavedReaders();
  setupAutoUpdater();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    cleanupAndQuit();
  }
});

app.on("before-quit", () => {
  cleanupAndQuit();
});

function cleanupAndQuit(): void {
  stopReaderStatePolling();
  stopSyncEngine();
  disconnectPort();
  readerManager?.dispose();
  void stopLocalServer().finally(() => {
    app.quit();
  });
}
