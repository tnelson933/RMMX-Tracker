import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { AlertTriangle, Power, Radio } from "lucide-react";
import {
  useGetRaceReaders,
  useListMotos,
  useListEventReaderAssignments,
  useActivateRaceReaders,
  useDeactivateRaceReaders,
  getGetRaceReadersQueryKey,
  type RaceReader,
  type RaceReaders,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { errorText } from "@/lib/friendlyErrors";
import { sectionsMissingGates } from "@/lib/enduroGates";

/** A reader the desktop app is connected to (electronAPI.readers). */
interface DesktopReader {
  id: string;
  name: string;
  kind: "rm_trackr" | "rfid";
  state: string;
  connected: boolean;
  error: string | null;
  readCount: number;
}

type Row = { key: string; name: string; kind: "rfid" | "rm_trackr"; places: string[]; state: RaceReader["state"]; detail: string | null; lastReadAt: string | null; readCount: number | null };

const STATE_LABEL: Record<RaceReader["state"], string> = {
  reading: "Reading",
  connected: "Connected, not reading",
  offline: "Offline",
  hand_scanner: "Hand scanner",
};

const STATE_DOT: Record<RaceReader["state"], string> = {
  reading: "bg-green-500",
  connected: "bg-amber-500",
  offline: "bg-red-500",
  hand_scanner: "bg-muted-foreground",
};

function ago(iso: string | null, now: number): string | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
}

/**
 * Enduro "Activate readers": riders start each test on their own, so every reader
 * on the event is turned on at once and stays on until Deactivate. Under the
 * button, each reader with where it sits and whether it's reading.
 */
export function EnduroReaders({ eventId, eventStatus }: { eventId: number; eventStatus: string | undefined }) {
  const isDesktop = typeof (window as any).electronAPI !== "undefined";
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data } = useGetRaceReaders(eventId, { query: { refetchInterval: 5000, enabled: !!eventId } as any });
  const { data: motos } = useListMotos(eventId, { query: { enabled: !!eventId } as any });
  const { data: assignments } = useListEventReaderAssignments(eventId, { query: { enabled: !!eventId, refetchInterval: 15000 } as any });
  const missingGates = motos && assignments ? sectionsMissingGates(motos as any[], assignments as any[]) : [];
  const activate = useActivateRaceReaders();
  const deactivate = useDeactivateRaceReaders();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  // The desktop drives its readers itself: their state comes from the app.
  const [desktopReaders, setDesktopReaders] = useState<DesktopReader[] | null>(null);
  useEffect(() => {
    const api = (window as any).electronAPI?.readers;
    if (!api) return;
    api.list().then(setDesktopReaders).catch(() => {});
    const offChanged = api.onChanged(setDesktopReaders);
    const offStatus = api.onStatus((status: DesktopReader) =>
      setDesktopReaders(prev => prev ? prev.map(r => (r.id === status.id ? status : r)) : prev));
    return () => { offChanged(); offStatus(); };
  }, []);

  const active = !!data?.active;
  const busy = activate.isPending || deactivate.isPending;
  const raceDay = eventStatus === "race_day";

  const rows: Row[] = isDesktop && desktopReaders
    ? desktopReaders.map(r => ({
        key: r.id,
        name: r.name,
        kind: r.kind,
        places: [],
        // The desktop reads from a connected reader all the time.
        state: r.connected ? "reading" : "offline",
        detail: r.connected ? null : r.error,
        lastReadAt: null,
        readCount: r.readCount,
      }))
    : (data?.readers ?? []).map(r => ({ key: String(r.readerId), ...r }));

  const offline = rows.filter(r => r.state === "offline").length;

  const onDone = (reply: RaceReaders) => queryClient.setQueryData(getGetRaceReadersQueryKey(eventId), reply);
  const toggle = () => {
    const mutation = active ? deactivate : activate;
    mutation.mutate({ eventId }, {
      onSuccess: (reply) => {
        onDone(reply as RaceReaders);
        toast({ title: active ? "Readers deactivated" : "Readers active", description: active ? "RFID readers stop reading. RM TrackR loops keep running." : "Every reader stays on until you deactivate them." });
      },
      onError: (err) => toast({ title: active ? "Couldn't deactivate the readers" : "Couldn't activate the readers", description: errorText(err), variant: "destructive" }),
    });
  };

  return (
    <section aria-labelledby="enduro-readers-title" className="rounded-lg border bg-card p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 id="enduro-readers-title" className="font-heading font-bold uppercase tracking-wider text-sm flex items-center gap-2">
            <Radio size={16} aria-hidden /> Readers
            {active && <span className="rounded-full bg-green-600 px-2 py-0.5 text-[10px] text-white">Active</span>}
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            {active
              ? `On since ${new Date(data!.activatedAt!).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. They stay on for every test until you deactivate them.`
              : raceDay
                ? "Turn every reader on for the whole enduro. Riders start each test on their own."
                : "Set the event to Race Day, then activate the readers."}
          </p>
        </div>
        <Button
          onClick={toggle}
          disabled={busy || (!active && !raceDay)}
          variant={active ? "outline" : "default"}
          className="shrink-0"
        >
          <Power size={16} className="mr-2" aria-hidden />
          {busy ? (active ? "Deactivating…" : "Activating…") : active ? "Deactivate readers" : "Activate readers"}
        </Button>
      </div>

      {missingGates.length > 0 && (
        <div role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-200">
          <p className="flex gap-2 font-medium">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" aria-hidden />
            {missingGates.length === 1 ? "A section isn't timed yet" : `${missingGates.length} sections aren't timed yet`}
          </p>
          <ul className="mt-1 pl-6 list-disc">
            {missingGates.map(line => <li key={line}>{line}.</li>)}
          </ul>
          <p className="mt-1 pl-6">
            Riders' times there won't be recorded. Go to{" "}
            <Link href={`/events/${eventId}/course`} className="font-medium underline underline-offset-2">Course Map</Link>
            {" "}and drag a reader into the section's Start and End boxes, then click Save.
          </p>
        </div>
      )}

      {rows.length === 0 ? (missingGates.length > 0 ? null : (
        <p className="text-sm text-muted-foreground">
          No readers are placed on this event yet.{" "}
          <Link href={`/events/${eventId}/course`} className="underline underline-offset-2">Put them on the tests and time checks on Course Map.</Link>
        </p>
      )) : (
        <>
          {active && offline > 0 && (
            <p role="alert" className="text-sm font-medium text-red-600">
              {offline === 1 ? "1 reader is offline." : `${offline} readers are offline.`} Reads there aren't being recorded until they reconnect.
            </p>
          )}
          <ul className="divide-y rounded-md border">
            {rows.map(r => {
              const last = ago(r.lastReadAt, now);
              return (
                <li key={r.key} className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_minmax(0,12rem)_auto] items-start gap-x-4 gap-y-1 px-3 py-2 text-sm">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${STATE_DOT[r.state]}`} aria-hidden />
                      <span className="font-medium truncate">{r.name}</span>
                    </div>
                    <div className="pl-4 text-xs text-muted-foreground">
                      {[r.kind === "rm_trackr" ? "RM TrackR" : "RFID", ...r.places].join(" · ")}
                    </div>
                  </div>
                  <div className="min-w-0 text-xs" title={r.detail ?? undefined}>
                    <span className={r.state === "offline" ? "font-medium text-red-600" : r.state === "reading" ? "font-medium text-green-700" : undefined}>{STATE_LABEL[r.state]}</span>
                    {r.detail && r.state !== "reading" && r.detail !== STATE_LABEL[r.state] && <span className="block text-muted-foreground truncate">{r.detail}</span>}
                  </div>
                  <div className="col-span-2 sm:col-span-1 text-xs text-muted-foreground tabular-nums sm:text-right whitespace-nowrap">
                    {last ? `Last read ${last}` : "No reads yet"}
                    {r.readCount != null && <span className="sm:block"> · {r.readCount} reads</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
