// RMonitor protocol lines for the rfid_bridge.py --rmonitor feed. Moved from
// routes/timing.ts (Phase F).
import { formatLapTime } from "@workspace/race-day-engine/leaderboard";
import type { buildLeaderboard } from "./leaderboard";

export function rmonitorEscape(s: string): string {
  return s.replace(/"/g, "'");
}

export function buildRMonitorLines(
  snapshot: NonNullable<Awaited<ReturnType<typeof buildLeaderboard>>>,
  crossing?: { riderId: number | null; bibNumber?: string | null; lapTimeMs: number; lapNumber: number }
): string[] {
  const lines: string[] = [];

  // $B — session info
  lines.push(`$B,"1","${rmonitorEscape(snapshot.motoName)}"`);

  // $A — one competitor record per known rider
  for (const e of snapshot.leaderboard) {
    const reg = e.bibNumber ?? String(e.riderId ?? "?");
    const name = rmonitorEscape(e.riderName ?? "");
    const [first = "", ...rest] = name.split(" ");
    const last = rest.join(" ");
    lines.push(`$A,"${reg}","${reg}",0,"${first}","${last}","USA",1`);
  }

  // $F — new crossing (the lap that just happened)
  if (crossing) {
    const entry = snapshot.leaderboard.find((e) => e.riderId === crossing.riderId);
    const reg = crossing.bibNumber ?? (entry?.bibNumber ?? String(crossing.riderId ?? "?"));
    const lapStr = formatLapTime(crossing.lapTimeMs);
    const totalMs = entry?.totalMs ?? crossing.lapTimeMs;
    lines.push(`$F,"${reg}","${reg}","${lapStr}","${formatLapTime(totalMs)}",${crossing.lapNumber}`);
  }

  // $G — full leaderboard positions
  for (const e of snapshot.leaderboard) {
    const reg = e.bibNumber ?? String(e.riderId ?? "?");
    lines.push(
      `$G,${e.position},"${reg}","${reg}","${e.bestLap ?? ""}","${e.lastLap ?? ""}","${e.totalTime ?? ""}",${e.laps}`
    );
  }

  return lines;
}
