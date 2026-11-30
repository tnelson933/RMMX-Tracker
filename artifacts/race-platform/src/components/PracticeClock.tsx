/**
 * Practice countdown clock. The server sends how long is left
 * (timeRemainingMs) with every session update; the clock counts down from
 * there on this device's own timer, so a wrong computer clock can't move it.
 * The server ends the session when it reaches 0 (race clock).
 */
import { useEffect, useState } from "react";

export function formatClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

/** Milliseconds left, ticking, from the last server value (null: no timer running). */
export function usePracticeTimeLeft(session: { status: string; timeRemainingMs?: number | null } | null | undefined): number | null {
  const remaining = session?.status === "active" ? session?.timeRemainingMs ?? null : null;
  const [deadline, setDeadline] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setDeadline(remaining == null ? null : Date.now() + remaining);
  }, [remaining, session]);
  useEffect(() => {
    if (deadline == null) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [deadline]);
  return deadline == null ? null : Math.max(0, deadline - now);
}

/** "Time left" text: color turns amber in the last 2 minutes and red in the last 30 seconds. */
export function PracticeClock({ msLeft, className = "" }: { msLeft: number; className?: string }) {
  const tone = msLeft <= 30_000 ? "text-red-500" : msLeft <= 120_000 ? "text-amber-400" : "";
  return (
    <span className={`font-mono tabular-nums ${tone} ${className}`} role="timer" aria-label={`${formatClock(msLeft)} left`}>
      {formatClock(msLeft)}
    </span>
  );
}
