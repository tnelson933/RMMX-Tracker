import { useEffect, useRef, useState } from "react";
import { AlertTriangle, X } from "lucide-react";

/**
 * RM TrackR registry alerts: a transponder or reader that isn't on the
 * registry was seen at this club's loop. Its reads aren't timed, so the
 * organizer is told straight away, on every organizer page. Polls the server
 * (website: the cloud; desktop app: the local server) every few seconds.
 */
interface Alert {
  id: number;
  kind: "transponder" | "reader";
  key: string;
  message: string;
  count: number;
  lastSeenAt: string;
}

const POLL_MS = 4000;

export function RegistryAlerts() {
  const [alerts, setAlerts] = useState<Alert[]>([]);
  // Alerts dismissed here, by id: a repeat sighting comes back with a new id.
  const dismissed = useRef(new Set<number>());

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        const res = await fetch("/api/timing/registry-alerts", { credentials: "include" });
        if (res.ok) {
          const list = (await res.json()) as Alert[];
          if (!stopped && Array.isArray(list)) setAlerts(list.filter((a) => !dismissed.current.has(a.id)));
        }
      } catch {
        // Offline or signed out: try again on the next tick.
      }
      if (!stopped) timer = setTimeout(load, document.hidden ? POLL_MS * 4 : POLL_MS);
    };
    void load();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, []);

  if (alerts.length === 0) return null;
  const shown = alerts.slice(0, 3);
  const dismiss = (id: number) => {
    dismissed.current.add(id);
    setAlerts((list) => list.filter((a) => a.id !== id));
  };
  const dismissAll = () => {
    for (const a of alerts) dismissed.current.add(a.id);
    setAlerts([]);
    void fetch("/api/timing/registry-alerts", { method: "DELETE", credentials: "include" }).catch(() => {});
  };

  return (
    <div role="alert" aria-live="assertive" className="border-b border-red-300 bg-red-50 px-4 py-2 text-red-900">
      <ul className="space-y-1">
        {shown.map((a) => (
          <li key={a.id} className="flex items-start gap-2 text-sm">
            <AlertTriangle size={16} className="mt-0.5 shrink-0 text-red-700" aria-hidden />
            <span className="flex-1">
              <span className="font-semibold">{a.message}</span>
              {a.count > 1 && <span className="ml-1 text-red-800/80">({a.count} reads)</span>}
              <span className="ml-1 text-red-800/80">
                {new Date(a.lastSeenAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })}
              </span>
            </span>
            <button type="button" onClick={() => dismiss(a.id)} className="rounded p-0.5 hover:bg-red-100" aria-label="Dismiss this alert">
              <X size={14} />
            </button>
          </li>
        ))}
      </ul>
      {alerts.length > 1 && (
        <div className="mt-1 flex items-center gap-3 text-xs text-red-800">
          {alerts.length > shown.length && <span>{alerts.length - shown.length} more</span>}
          <button type="button" onClick={dismissAll} className="underline underline-offset-2">Clear all</button>
        </div>
      )}
    </div>
  );
}
