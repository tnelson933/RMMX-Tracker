/**
 * RM Connect relay — WebSocket command channel between the cloud and the
 * lightweight "RM Connect" tray app running at the track.
 *
 * The connector app opens:  wss://<cloud>/api/connector/ws?token=<readerToken>
 * The reader token (same UUID used by the HTTP ingest endpoint) authenticates
 * the connection and resolves the club.
 *
 * Message flow:
 *   cloud → connector:  { type: "start_moto",  motoId, eventId, motoName, motoType }
 *                       { type: "stop_moto",   motoId, eventId }
 *                       { type: "set_test_mode", readerId, enabled }
 *                       { type: "ping" }
 *   connector → cloud:  { type: "status", hardware, connected, detail? }
 *                       { type: "pong" }
 *
 * Tag crossings do NOT travel over this socket — the connector posts them to
 * the existing HTTP ingest endpoint (POST /api/timing/readers/:token/crossing)
 * so all routing/parity logic stays in one place.
 */
import { WebSocketServer, WebSocket } from "ws";
import { liveMotoForClub } from "./liveSession";
import type { IncomingMessage, Server } from "http";
import { db } from "@workspace/db";
import { readersTable, practiceSessionsTable } from "@workspace/db/schema";
import { eq, and } from "drizzle-orm";
import { logger } from "./logger";

export interface ConnectorStatus {
  readerId: number;
  readerName: string;
    readerType: "rfid" | "active_transponder";
  connectorVersion: string | null;
  connectedAt: string;
  /** Last hardware status reported by the connector app */
  hardware: {
     kind: "impinj" | "zebra" | "generic" | "active_transponder" | null;
    connected: boolean;
    /** RFID: connected. RM TrackR: identified, configured and its enabled loops running. */
    ready: boolean;
    detail: string | null;
    lastReadAt: string | null;
    readCount: number;
    antennaIds: number[];
  };
}

interface ConnectorConn {
  ws: WebSocket;
  clubId: number;
  status: ConnectorStatus;
  alive: boolean;
}

// clubId → set of live connector connections
const connectors = new Map<number, Set<ConnectorConn>>();

function addConn(conn: ConnectorConn): void {
  let set = connectors.get(conn.clubId);
  if (!set) {
    set = new Set();
    connectors.set(conn.clubId, set);
  }
  set.add(conn);
}

function removeConn(conn: ConnectorConn): void {
  const set = connectors.get(conn.clubId);
  if (!set) return;
  set.delete(conn);
  if (set.size === 0) connectors.delete(conn.clubId);
}

/**
 * Broadcast a command to every connector connected for a club.
 * Returns the number of sockets the message was sent to.
 */
export function sendConnectorCommand(
  clubId: number,
  command: Record<string, unknown>,
): number {
  const set = connectors.get(clubId);
  if (!set || set.size === 0) return 0;

  const payload = JSON.stringify(command);
  let sent = 0;
  for (const conn of set) {
    if (conn.ws.readyState === WebSocket.OPEN) {
      try {
        conn.ws.send(payload);
        sent++;
      } catch {
        // Socket died mid-send — cleanup happens on 'close'
      }
    }
  }
  return sent;
}

/** Send a command only to the RM Connect instance paired with one reader. */
export function sendReaderConnectorCommand(
  clubId: number,
  readerId: number,
  command: Record<string, unknown>,
): number {
  const set = connectors.get(clubId);
  if (!set) return 0;

  const payload = JSON.stringify(command);
  let sent = 0;
  for (const conn of set) {
    if (conn.status.readerId !== readerId || conn.ws.readyState !== WebSocket.OPEN) continue;
    try {
      conn.ws.send(payload);
      sent++;
    } catch {
      // Socket cleanup is handled by its close/error listeners.
    }
  }
  return sent;
}

/**
 * Close every live connector socket opened with this reader's token. Used after
 * the token is rotated or the reader deleted, so the old token stops working
 * immediately instead of when the socket next reconnects.
 */
export function disconnectReaderConnectors(readerId: number): number {
  let closed = 0;
  for (const set of connectors.values()) {
    for (const conn of set) {
      if (conn.status.readerId !== readerId) continue;
      conn.ws.close(4001, "Reader token revoked");
      closed++;
    }
  }
  return closed;
}

/** Live connector connections for a club (for the organizer UI). */
export function getConnectorStatus(clubId: number): ConnectorStatus[] {
  const set = connectors.get(clubId);
  if (!set) return [];
  return [...set].map((c) => c.status);
}

export function attachConnectorWebSocket(httpServer: Server): void {
  // Room for a large offline crossing flush; far below ws's 100 MiB default.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

  httpServer.on("upgrade", (req: IncomingMessage, socket, head) => {
    const url = req.url ?? "";
    if (!url.startsWith("/api/connector/ws")) return;

    const token = new URL(url, "http://localhost").searchParams.get("token");
    if (!token) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    // Resolve the reader token → club before accepting the upgrade
    db.select()
      .from(readersTable)
      .where(eq(readersTable.token, token))
      .then(([reader]) => {
        if (!reader) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }

        wss.handleUpgrade(req, socket as any, head, (ws) => {
          const conn: ConnectorConn = {
            ws,
            clubId: reader.clubId,
            alive: true,
            status: {
              readerId: reader.id,
              readerName: reader.name,
               readerType: reader.type as "rfid" | "active_transponder",
              connectorVersion: null,
              connectedAt: new Date().toISOString(),
              hardware: {
                kind: null,
                connected: false,
                ready: false,
                detail: null,
                lastReadAt: null,
                readCount: 0,
                antennaIds: [],
              },
            },
          };

          addConn(conn);
          logger.info(
            { clubId: reader.clubId, readerId: reader.id },
            "Connector app connected",
          );

          // Mark reader as seen
          db.update(readersTable)
            .set({ lastSeenAt: new Date() })
            .where(eq(readersTable.id, reader.id))
            .catch(() => {});

          // Website-managed F2000 settings are replayed whenever RM Connect
          // joins, so reconnecting a laptop never requires re-entering them.
          if (reader.activeTimingConfig) {
            try {
              ws.send(JSON.stringify({
                type: "set_active_timing_config",
                config: reader.activeTimingConfig,
                syncClock: true,
              }));
            } catch {
              // The connector will request/reconnect if this socket has closed.
            }
          }

          // Catch-up: if a moto or practice session is already live for this
          // club, send start_moto immediately so the reader doesn't stay idle
          // when RM Connect reconnects mid-session.
          (async () => {
            try {
              // Check for an active moto first
              // (only a live one: a forgotten in-progress moto must not arm the reader)
              const m = await liveMotoForClub(reader.clubId);
              if (m) {
                ws.send(JSON.stringify({
                  type: "start_moto",
                  motoId: m.id,
                  eventId: m.eventId,
                  motoName: m.name,
                  motoType: m.type,
                }));
                return;
              }

              // An enduro whose organizer pressed Activate readers: back on.
              // (Loaded here: enduroReaders imports this module.)
              const { armCommandForReader } = await import("./enduroReaders");
              const armed = await armCommandForReader(reader.clubId, reader.id);
              if (armed) {
                ws.send(JSON.stringify(armed));
                return;
              }

              // No active moto — check for an active practice session
              const activePractice = await db
                .select({ id: practiceSessionsTable.id, name: practiceSessionsTable.name })
                .from(practiceSessionsTable)
                .where(
                  and(
                    eq(practiceSessionsTable.clubId, reader.clubId),
                    eq(practiceSessionsTable.status, "active"),
                  ),
                )
                .limit(1);

              if (activePractice.length > 0) {
                const p = activePractice[0];
                ws.send(JSON.stringify({
                  type: "start_moto",
                  motoId: p.id,
                  motoName: p.name,
                  motoType: "practice",
                  eventId: null,
                }));
              }
            } catch {
              // Non-fatal — connector will receive next start_moto on demand
            }
          })();

          ws.on("message", (data) => {
            let msg: any;
            try {
              msg = JSON.parse(data.toString());
            } catch {
              return;
            }
            if (msg?.type === "status") {
              conn.status.connectorVersion = typeof msg.connectorVersion === "string"
                ? msg.connectorVersion.slice(0, 40)
                : conn.status.connectorVersion;
              conn.status.hardware = {
                 kind: msg.hardware === "active_transponder"
                   ? "active_transponder"
                   : ["impinj", "zebra", "generic"].includes(msg.hardware) ? msg.hardware : null,
                connected: !!msg.connected,
                // Older RM Connect releases don't send ready; a connected RFID reader is ready.
                ready: typeof msg.ready === "boolean" ? msg.ready : !!msg.connected && msg.hardware !== "active_transponder",
                detail: typeof msg.detail === "string" ? msg.detail.slice(0, 200) : null,
                lastReadAt: typeof msg.lastReadAt === "string" ? msg.lastReadAt.slice(0, 40) : conn.status.hardware.lastReadAt,
                readCount: Number.isFinite(msg.readCount) && Number(msg.readCount) >= 0 ? Math.floor(Number(msg.readCount)) : conn.status.hardware.readCount,
                antennaIds: Array.isArray(msg.antennaIds)
                  ? (msg.antennaIds as unknown[]).filter((v): v is number => typeof v === "number" && Number.isFinite(v)).slice(0, 16)
                  : conn.status.hardware.antennaIds,
              };
            } else if (msg?.type === "pong") {
              conn.alive = true;
            }
          });

          ws.on("close", () => {
            removeConn(conn);
            logger.info(
              { clubId: reader.clubId, readerId: reader.id },
              "Connector app disconnected",
            );
          });

          ws.on("error", () => {
            removeConn(conn);
          });
        });
      })
      .catch((err) => {
        logger.error({ err }, "Connector WS auth lookup failed");
        socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
        socket.destroy();
      });
  });

  // Liveness sweep — drop dead sockets so status stays accurate
  setInterval(() => {
    for (const set of connectors.values()) {
      for (const conn of set) {
        if (conn.ws.readyState !== WebSocket.OPEN) {
          removeConn(conn);
          continue;
        }
        if (!conn.alive) {
          conn.ws.terminate();
          removeConn(conn);
          continue;
        }
        conn.alive = false;
        try {
          conn.ws.send(JSON.stringify({ type: "ping" }));
        } catch {
          // handled by close event
        }
      }
    }
  }, 30_000).unref();

  logger.info("Connector WebSocket relay attached");
}
