/**
 * Choices shared by the lineup dialogs (Motos page and Event Schedule):
 * who goes in the lineups, where a gate pick comes from (an earlier event or
 * a series), and whether enduro races are motos or special tests. The server
 * rules live in lib/race-day-engine/src/lineups.ts.
 */
import { useListEvents, useListSeries } from "@workspace/api-client-react";

export type WhoGoesIn = "checked_in" | "registered";
export type EnduroRaceType = "moto" | "enduro_test";

export interface LineupSourceValue {
  whoGoesIn: WhoGoesIn;
  /** "this" = this event's latest finished round; else an earlier event's id. */
  seedEventId: "this" | number;
  /** "event" = the series this event belongs to; else a series id. */
  seriesId: "event" | number;
  enduroRaceType: EnduroRaceType;
}

export const DEFAULT_LINEUP_SOURCE: LineupSourceValue = { whoGoesIn: "checked_in", seedEventId: "this", seriesId: "event", enduroRaceType: "moto" };

/** The request fields for these choices. */
export function lineupSourceBody(v: LineupSourceValue, gatePick: string, raceStyle?: string | null): Record<string, unknown> {
  return {
    useRegistrations: v.whoGoesIn === "registered",
    ...(gatePick === "prior_round_finish" && v.seedEventId !== "this" ? { seedEventId: v.seedEventId } : {}),
    ...(gatePick === "series_points" && v.seriesId !== "event" ? { seriesId: v.seriesId } : {}),
    ...(raceStyle === "enduro" ? { raceType: v.enduroRaceType } : {}),
  };
}

function Choice({ selected, label, hint, onClick }: { selected: boolean; label: string; hint: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={`w-full flex items-start gap-3 px-4 py-3 text-left transition-colors ${selected ? "bg-primary/5" : "hover:bg-muted/30"}`}
    >
      <span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 ${selected ? "border-primary bg-primary" : "border-muted-foreground/40"}`}>
        {selected && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
      </span>
      <span className="flex flex-col gap-0.5 min-w-0">
        <span className="text-sm font-medium leading-tight">{label}</span>
        <span className="text-xs text-muted-foreground leading-snug">{hint}</span>
      </span>
    </button>
  );
}

const selectClass = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm";

export function LineupOptions({
  value, onChange, gatePick, event, showWhoGoesIn = true, showRaceType = true,
}: {
  value: LineupSourceValue;
  onChange: (v: LineupSourceValue) => void;
  gatePick: string;
  event: { id: number; clubId?: number | null; date?: string | null; raceStyle?: string | null } | null | undefined;
  showWhoGoesIn?: boolean;
  showRaceType?: boolean;
}) {
  const clubId = event?.clubId ?? undefined;
  const { data: events = [] } = useListEvents({ clubId: clubId as any }, { query: { enabled: gatePick === "prior_round_finish" && !!clubId } as any });
  const { data: series = [] } = useListSeries({ query: { enabled: gatePick === "series_points" } as any });
  const earlier = (events as any[])
    .filter((e) => e.id !== event?.id && (!event?.date || String(e.date) <= String(event.date)))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const clubSeries = (series as any[]).filter((s) => clubId == null || s.clubId === clubId);
  const set = (patch: Partial<LineupSourceValue>) => onChange({ ...value, ...patch });

  return (
    <div className="space-y-4">
      {showWhoGoesIn && (
        <div className="space-y-2">
          <label className="text-sm font-medium">Who goes in the lineups</label>
          <div className="rounded-lg border divide-y overflow-hidden">
            <Choice selected={value.whoGoesIn === "checked_in"} onClick={() => set({ whoGoesIn: "checked_in" })}
              label="Checked-in riders only" hint="Build the lineups after check-in is done." />
            <Choice selected={value.whoGoesIn === "registered"} onClick={() => set({ whoGoesIn: "registered" })}
              label="Every registered rider" hint="Build the lineups ahead of time, for example the night before. Riders who haven't checked in show as pending." />
          </div>
        </div>
      )}

      {gatePick === "prior_round_finish" && (
        <div className="space-y-1.5">
          <label className="text-sm font-medium" htmlFor="lineup-seed-event">Gate pick from</label>
          <select id="lineup-seed-event" className={selectClass} value={String(value.seedEventId)}
            onChange={(e) => set({ seedEventId: e.target.value === "this" ? "this" : Number(e.target.value) })}>
            <option value="this">This event's last finished round</option>
            {earlier.map((e) => <option key={e.id} value={e.id}>{e.name} ({String(e.date).slice(0, 10)})</option>)}
          </select>
          <p className="text-xs text-muted-foreground">An earlier event uses each rider's overall finish in their class there.</p>
        </div>
      )}

      {gatePick === "series_points" && (
        <div className="space-y-1.5">
          <label className="text-sm font-medium" htmlFor="lineup-series">Series</label>
          <select id="lineup-series" className={selectClass} value={String(value.seriesId)}
            onChange={(e) => set({ seriesId: e.target.value === "event" ? "event" : Number(e.target.value) })}>
            <option value="event">This event's series</option>
            {clubSeries.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <p className="text-xs text-muted-foreground">Series leaders get the first gate picks. Riders with no points pick after them in random order.</p>
        </div>
      )}

      {showRaceType && event?.raceStyle === "enduro" && (
        <div className="space-y-2">
          <label className="text-sm font-medium">Race kind</label>
          <div className="rounded-lg border divide-y overflow-hidden">
            <Choice selected={value.enduroRaceType === "moto"} onClick={() => set({ enduroRaceType: "moto" })}
              label="Motos" hint="Mass starts, scored by finishing place." />
            <Choice selected={value.enduroRaceType === "enduro_test"} onClick={() => set({ enduroRaceType: "enduro_test" })}
              label="Special tests" hint="Timed tests, scored by total time." />
          </div>
        </div>
      )}
    </div>
  );
}
