// Live feeds: who is connected to each moto's leaderboard SSE, its announcer
// SSE and each event's RMonitor bridge feed, and broadcasting to them. One set
// of registries per process. Moved from routes/timing.ts (Phase F).
import type { Request, Response } from "express";

// ── SSE registry: motoId → connected Response objects ─────────────────────────
export const sseClients = new Map<number, Set<Response>>();

export type AnnouncerEvent = {
  id: string;
  sequence: number;
  kind: "start" | "lap" | "time_expired" | "extra_lap" | "finish";
  lap: number;
  createdAt: string;
  /** When the race moment happened (leader's crossing, start, flag); players drop calls that arrive too late. */
  eventAt: string;
  audioUrl: string;
  label: string;
};

export function sseSubscribe(motoId: number, res: Response) {
  if (!sseClients.has(motoId)) sseClients.set(motoId, new Set());
  sseClients.get(motoId)!.add(res);
}

export function sseUnsubscribe(motoId: number, res: Response) {
  sseClients.get(motoId)?.delete(res);
}

export function sseBroadcast(motoId: number, data: object) {
  const clients = sseClients.get(motoId);
  if (!clients?.size) return;
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  for (const client of [...clients]) {
    try {
      (client as any).write(payload);
    } catch {
      clients.delete(client);
    }
  }
}

export function broadcastAnnouncement(motoId: number, announcement: AnnouncerEvent) {
  const clients = announcerClients.get(motoId);
  if (!clients?.size) return;
  const payload = `data: ${JSON.stringify({ type: "announcement", announcement })}\n\n`;
  for (const client of [...clients]) {
    try {
      (client as any).write(payload);
    } catch {
      clients.delete(client);
    }
  }
}

export const announcerClients = new Map<number, Set<Response>>();

export function announcerSubscribe(motoId: number, res: Response) {
  if (!announcerClients.has(motoId)) announcerClients.set(motoId, new Set());
  announcerClients.get(motoId)!.add(res);
}

export function announcerUnsubscribe(motoId: number, res: Response) {
  announcerClients.get(motoId)?.delete(res);
}

export function broadcastCrossingAccepted(input: {
  motoId: number;
  crossingId: number;
  lapNumber: number;
  lapTimeMs: number;
  crossingTime: Date;
  readerId?: string;
  readerReceivedAt?: string;
  ingestStartedAt: string;
}) {
  sseBroadcast(input.motoId, {
    type: "crossing_accepted",
    motoId: input.motoId,
    crossingId: input.crossingId,
    lapNumber: input.lapNumber,
    lapTimeMs: input.lapTimeMs,
    crossingTime: input.crossingTime.toISOString(),
    readerReceivedAt: input.readerReceivedAt ?? null,
    ingestStartedAt: input.ingestStartedAt,
    acknowledgedAt: new Date().toISOString(),
    readerId: input.readerId ?? null,
  });
}

// ── RMonitor SSE registry: eventId → bridge connections ───────────────────────
// Each entry is a bridge running rfid_bridge.py with --rmonitor enabled.
// Messages are RMonitor protocol lines (\r\n terminated) wrapped as JSON arrays.
export const rmonitorClients = new Map<number, Set<Response>>();

export function rmonitorSubscribe(eventId: number, res: Response) {
  if (!rmonitorClients.has(eventId)) rmonitorClients.set(eventId, new Set());
  rmonitorClients.get(eventId)!.add(res);
}

export function rmonitorUnsubscribe(eventId: number, res: Response) {
  rmonitorClients.get(eventId)?.delete(res);
}

export function rmonitorBroadcast(eventId: number, lines: string[]) {
  const clients = rmonitorClients.get(eventId);
  if (!clients?.size) return;
  const payload = `data: ${JSON.stringify({ lines })}\n\n`;
  for (const client of [...clients]) {
    try {
      (client as any).write(payload);
    } catch {
      clients.delete(client);
    }
  }
}

export function rmonitorClientCount(eventId: number): number {
  return rmonitorClients.get(eventId)?.size ?? 0;
}
