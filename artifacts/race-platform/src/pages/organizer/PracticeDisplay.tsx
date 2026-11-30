/**
 * Practice TV screen (/practice/:id/display): a big-screen board for a running
 * practice session, laid out like Supercross practice timing. Riders are
 * ranked by best lap, with the lap it came on, the gap to the fastest rider,
 * second-best and last laps, and a large time-left clock when the session has
 * a countdown. Open it on the screen or TV the organizer's computer drives.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "wouter";
import { practiceBestLaps } from "@workspace/race-day-engine/practice-clock";
import { PracticeClock, usePracticeTimeLeft } from "@/components/PracticeClock";

type Session = {
  id: number; name: string; status: "idle" | "active" | "ended"; venueName: string | null;
  durationMs?: number | null; timeRemainingMs?: number | null;
};
type Row = {
  rfidNumber: string; riderName: string | null; bibNumber: string | null; lapCount: number;
  lastLapMs: number | null; laps: { lapNumber: number; lapTimeMs: number | null }[];
};
type Board = { session: Session; riders: Row[] };

function lap(ms: number | null | undefined): string {
  if (ms == null || ms <= 0) return "—";
  const s = ms / 1000;
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}:${(s % 60).toFixed(3).padStart(6, "0")}` : (s % 60).toFixed(3);
}

export default function PracticeDisplay() {
  const { id } = useParams<{ id: string }>();
  const [board, setBoard] = useState<Board | null>(null);
  const [connected, setConnected] = useState(false);
  const lastBest = useRef(new Map<string, number>());
  const [flash, setFlash] = useState<Set<string>>(new Set());

  useEffect(() => {
    const es = new EventSource(`/api/practice/${id}/live`, { withCredentials: true });
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (e) => {
      try { setBoard(JSON.parse(e.data)); setConnected(true); } catch { /* ignore */ }
    };
    return () => es.close();
  }, [id]);

  const rows = useMemo(() => {
    const ranked = (board?.riders ?? []).map((r) => ({ ...r, ...practiceBestLaps(r.laps) }))
      .sort((a, b) => (a.bestMs ?? Infinity) - (b.bestMs ?? Infinity) || b.lapCount - a.lapCount);
    const leader = ranked[0]?.bestMs ?? null;
    return ranked.map((r, i) => ({ ...r, pos: r.bestMs != null ? i + 1 : null, gap: r.bestMs != null && leader != null && i > 0 ? r.bestMs - leader : null }));
  }, [board]);

  // A rider's new personal best lights up their row for a few seconds.
  useEffect(() => {
    const fresh = new Set<string>();
    for (const r of rows) {
      const had = lastBest.current.get(r.rfidNumber);
      if (r.bestMs != null && had != null && r.bestMs < had) fresh.add(r.rfidNumber);
      if (r.bestMs != null) lastBest.current.set(r.rfidNumber, r.bestMs);
    }
    if (fresh.size === 0) return;
    setFlash(fresh);
    const t = setTimeout(() => setFlash(new Set()), 4000);
    return () => clearTimeout(t);
  }, [rows]);

  const session = board?.session;
  const msLeft = usePracticeTimeLeft(session);

  return (
    <div className="min-h-screen bg-[#141414] text-white flex flex-col">
      <header className="flex items-center justify-between gap-6 px-6 md:px-10 py-5 border-b border-white/10">
        <div className="min-w-0">
          <Link href="/practice" className="text-xs text-white/50 hover:text-white underline-offset-4 hover:underline">← Practice</Link>
          <div className="text-xs md:text-sm uppercase tracking-[0.3em] text-white/60">Practice{session?.venueName ? ` · ${session.venueName}` : ""}</div>
          <h1 className="font-heading font-bold uppercase text-3xl md:text-5xl truncate">{session?.name ?? "Practice"}</h1>
        </div>
        <div className="text-right shrink-0">
          {session?.status === "active" && msLeft != null ? (
            <>
              <div className="text-xs md:text-sm uppercase tracking-[0.3em] text-white/60">Time left</div>
              <PracticeClock msLeft={msLeft} className="block font-bold text-6xl md:text-8xl leading-none" />
            </>
          ) : session?.status === "ended" ? (
            <div className="font-heading font-bold uppercase text-4xl md:text-6xl">Session over</div>
          ) : session?.status === "active" ? (
            <div className="font-heading font-bold uppercase text-3xl md:text-5xl text-white/80">On track</div>
          ) : null}
          {!connected && <div className="text-sm text-amber-400 mt-1">Reconnecting…</div>}
        </div>
      </header>

      <main className="flex-1 overflow-y-auto px-4 md:px-10 py-4">
        {rows.length === 0 ? (
          <div className="h-full flex items-center justify-center text-2xl md:text-4xl text-white/60">
            {board ? "Waiting for riders to cross the line…" : "Connecting to live timing…"}
          </div>
        ) : (
          <table className="w-full text-left border-separate border-spacing-y-1">
            <thead>
              <tr className="text-xs md:text-base uppercase tracking-widest text-white/60">
                <th className="px-3 py-2 w-16">Pos</th>
                <th className="px-3 py-2 w-24">#</th>
                <th className="px-3 py-2">Rider</th>
                <th className="px-3 py-2 text-right">Best lap</th>
                <th className="px-3 py-2 text-right hidden md:table-cell">On lap</th>
                <th className="px-3 py-2 text-right">Gap</th>
                <th className="px-3 py-2 text-right hidden lg:table-cell">2nd best</th>
                <th className="px-3 py-2 text-right hidden md:table-cell">Last lap</th>
                <th className="px-3 py-2 text-right">Laps</th>
              </tr>
            </thead>
            <tbody className="text-xl md:text-3xl">
              {rows.map((r) => (
                <tr key={r.rfidNumber} className={`transition-colors duration-700 ${flash.has(r.rfidNumber) ? "bg-emerald-600/40" : r.pos === 1 ? "bg-[#B30000]" : "bg-white/[0.06]"}`}>
                  <td className="px-3 py-2 font-bold rounded-l-md">{r.pos ?? "—"}</td>
                  <td className="px-3 py-2 font-bold">{r.bibNumber ?? ""}</td>
                  <td className="px-3 py-2 font-heading uppercase truncate max-w-[40vw]">{r.riderName ?? `Tag ${r.rfidNumber}`}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums font-bold">{lap(r.bestMs)}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums hidden md:table-cell text-white/80">{r.bestLap ?? "—"}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums">{r.pos === 1 ? "—" : r.gap != null ? `+${(r.gap / 1000).toFixed(3)}` : "—"}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums hidden lg:table-cell text-white/80">{lap(r.secondMs)}</td>
                  <td className={`px-3 py-2 text-right font-mono tabular-nums hidden md:table-cell ${r.lastLapMs != null && r.lastLapMs === r.bestMs ? "text-emerald-300" : "text-white/80"}`}>{lap(r.lastLapMs)}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums rounded-r-md">{r.lapCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </main>
    </div>
  );
}
