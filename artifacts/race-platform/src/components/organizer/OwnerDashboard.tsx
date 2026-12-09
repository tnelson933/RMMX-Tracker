/**
 * Owner dashboard: RM Roost across every club, for super admins and RM staff
 * (owner, 2026-12-09). Counts only; no rider's name or contact is ever shown.
 * Data: GET /api/admin/platform-stats (platform-stats.ts in the API).
 */
import { useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { format, parseISO, startOfYear, subDays, subMonths, startOfMonth } from "date-fns";
import {
  Building2, Users, CalendarDays, Smartphone, CreditCard, Radio, MapPin, Trophy, RefreshCw,
  ArrowUp, ArrowDown, ArrowUpDown, Download, Info, Loader2,
} from "lucide-react";
import { Bar, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis, Legend } from "recharts";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageSkeleton } from "@/components/PageSkeleton";
import { StatusPanel } from "@/components/StatusPanel";
import { formatMoney } from "@/lib/money";
import { plural } from "@/lib/plural";
import { cn } from "@/lib/utils";

type GroupBy = "day" | "month" | "year";
type Basis = "entered" | "event";

interface PeriodTotals {
  from: string; to: string;
  entries: number; riders: number; riderEmails: number; eventsWithEntries: number; clubsWithEntries: number;
  eventsHeld: number; newClubs: number; newRiderAccounts: number; newRiderProfiles: number;
  payments: { cardEntries: number; cashEntries: number; otherPaidEntries: number; unpaidEntries: number; cardAmount: number; cashAmount: number };
  rmTrackrSold: number; transponderRentals: number;
}
interface SeriesRow {
  period: string; entries: number; riders: number; eventsWithEntries: number; eventsHeld: number;
  cardEntries: number; cashEntries: number; newClubs: number; newRiderAccounts: number;
}
interface ClubRow {
  id: number; name: string; state: string; enabled: boolean; createdAt: string; takingCards: boolean;
  lastEvent: string | null; nextEvent: string | null; active: boolean; entries12m: number;
}
interface PlatformStats {
  generatedAt: string;
  query: { from: string; to: string; groupBy: GroupBy; basis: Basis; priorFrom: string; priorTo: string };
  definitions: { activeClubDays: number; activeClub: string; activeRider: string; entries: string };
  clubs: { total: number; enabled: number; disabled: number; active: number; inactive: number; neverRan: number; takingCards: number };
  riders: { profiles: number; active12m: number; activeEmails12m: number; accounts: number; appEver: number; app30d: number; pushEnabled: number };
  events: { total: number; upcoming: number; past: number; completed: number; upcomingDrafts: number; test: number };
  range: PeriodTotals; prior: PeriodTotals;
  series: SeriesRow[];
  timing: { tech: string; events: number; clubs: number }[];
  trackr: { inStock: number; sold: number; readers: number; readersAwaitingReview: number };
  topClubs: { id: number; name: string; state: string; entries: number; riders: number; events: number }[];
  states: { state: string; entries: number; riders: number; events: number; clubs: number }[];
  clubList: ClubRow[];
}

const num = new Intl.NumberFormat("en-US");
const fmt = (v: number) => num.format(v);
const isoLocal = (d: Date) => format(d, "yyyy-MM-dd");

const PRESETS: { key: string; label: string; range: () => [string, string]; groupBy: GroupBy }[] = [
  { key: "30d", label: "Last 30 days", range: () => [isoLocal(subDays(new Date(), 29)), isoLocal(new Date())], groupBy: "day" },
  { key: "12m", label: "Last 12 months", range: () => [isoLocal(startOfMonth(subMonths(new Date(), 11))), isoLocal(new Date())], groupBy: "month" },
  { key: "ytd", label: "This year", range: () => [isoLocal(startOfYear(new Date())), isoLocal(new Date())], groupBy: "month" },
  { key: "all", label: "All years", range: () => ["2020-01-01", isoLocal(new Date())], groupBy: "year" },
];

async function fetchStats(params: { from: string; to: string; groupBy: GroupBy; basis: Basis }): Promise<PlatformStats> {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`/api/admin/platform-stats?${qs}`, { credentials: "include", cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error || "The platform numbers couldn't load. Check your connection and try again.");
  return body as PlatformStats;
}

function periodLabel(period: string, groupBy: GroupBy, short = false): string {
  const d = parseISO(period);
  if (groupBy === "year") return format(d, "yyyy");
  if (groupBy === "month") return format(d, short ? "MMM yy" : "MMMM yyyy");
  return format(d, short ? "MMM d" : "EEE, MMM d, yyyy");
}

function rangeLabel(from: string, to: string): string {
  return `${format(parseISO(from), "MMM d, yyyy")} – ${format(parseISO(to), "MMM d, yyyy")}`;
}

/** "+12% vs prior period" — or "new" / "no change" when a percentage would mislead. */
function Growth({ now, before }: { now: number; before: number }) {
  if (before === 0 && now === 0) return <span className="text-xs text-muted-foreground">None either period</span>;
  if (before === 0) return <span className="text-xs font-semibold text-green-700 dark:text-green-500">Up from 0 before</span>;
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return <span className="text-xs text-muted-foreground">Same as before ({fmt(before)})</span>;
  const up = pct > 0;
  return (
    <span className={cn("inline-flex items-center gap-0.5 text-xs font-semibold", up ? "text-green-700 dark:text-green-500" : "text-destructive")}>
      {up ? <ArrowUp size={12} aria-hidden /> : <ArrowDown size={12} aria-hidden />}
      {up ? "+" : ""}{pct}% <span className="font-normal text-muted-foreground">vs {fmt(before)} before</span>
    </span>
  );
}

function Tile({ label, value, sub, icon: Icon, dark }: { label: string; value: string; sub?: React.ReactNode; icon: typeof Users; dark?: boolean }) {
  return (
    <Card className={dark ? "border-sidebar-border bg-sidebar text-sidebar-foreground" : undefined}>
      <CardContent className="p-5 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className={cn("text-xs font-bold uppercase tracking-widest mb-1", dark ? "text-sidebar-foreground/70" : "text-muted-foreground")}>{label}</p>
          <p className="text-4xl font-heading font-bold tabular-nums">{value}</p>
          {sub && <div className={cn("text-xs mt-1", dark ? "text-sidebar-foreground/70" : "text-muted-foreground")}>{sub}</div>}
        </div>
        <div className={cn("h-11 w-11 shrink-0 rounded-full flex items-center justify-center", dark ? "bg-primary text-white" : "bg-muted text-muted-foreground")}>
          <Icon size={22} aria-hidden />
        </div>
      </CardContent>
    </Card>
  );
}

function SectionTitle({ icon: Icon, children, aside }: { icon: typeof Users; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-2">
      <h2 className="text-2xl font-heading font-bold uppercase tracking-tight flex items-center gap-2">
        <Icon className="text-primary" aria-hidden /> {children}
      </h2>
      {aside}
    </div>
  );
}

function Pill({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <Button type="button" size="sm" variant={active ? "default" : "outline"} aria-pressed={active} onClick={onClick}>
      {children}
    </Button>
  );
}

type SortDir = "asc" | "desc";
function useSort<K extends string>(initial: K, dir: SortDir = "desc") {
  const [key, setKey] = useState<K>(initial);
  const [d, setD] = useState<SortDir>(dir);
  const toggle = (k: K) => { if (k === key) setD(d === "asc" ? "desc" : "asc"); else { setKey(k); setD(k === initial ? dir : "desc"); } };
  return { key, dir: d, toggle };
}
function sortRows<T>(rows: T[], key: keyof T, dir: SortDir): T[] {
  return [...rows].sort((a, b) => {
    const x = a[key] as unknown, y = b[key] as unknown;
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x ?? "").localeCompare(String(y ?? ""));
    return dir === "asc" ? c : -c;
  });
}
function SortHead<K extends string>({ k, sort, children, right }: { k: K; sort: { key: K; dir: SortDir; toggle: (k: K) => void }; children: React.ReactNode; right?: boolean }) {
  const on = sort.key === k;
  const Icon = !on ? ArrowUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <th scope="col" aria-sort={on ? (sort.dir === "asc" ? "ascending" : "descending") : "none"} className={cn("px-3 py-2 font-bold text-xs uppercase tracking-wider text-muted-foreground", right ? "text-right" : "text-left")}>
      <button type="button" onClick={() => sort.toggle(k)} className={cn("inline-flex items-center gap-1 hover:text-foreground", right && "flex-row-reverse", on && "text-foreground")}>
        {children} <Icon size={12} aria-hidden className={on ? "" : "opacity-40"} />
      </button>
    </th>
  );
}

function downloadCsv(name: string, header: string[], rows: (string | number)[][]) {
  const esc = (v: string | number) => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const blob = new Blob([[header, ...rows].map((r) => r.map(esc).join(",")).join("\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const isDesktopApp = () => typeof window !== "undefined" && !!(window as unknown as { electronAPI?: unknown }).electronAPI;

export function OwnerDashboard() {
  const [preset, setPreset] = useState<string | null>("12m");
  const [[from, to], setRange] = useState<[string, string]>(() => PRESETS[1].range());
  const [groupBy, setGroupBy] = useState<GroupBy>("month");
  const [basis, setBasis] = useState<Basis>("entered");

  const desktop = isDesktopApp();
  const validRange = !!from && !!to && from <= to;
  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ["platform-stats", from, to, groupBy, basis],
    queryFn: () => fetchStats({ from, to, groupBy, basis }),
    enabled: !desktop && validRange,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

  const periodSort = useSort<keyof SeriesRow>("period", "desc");
  const clubSort = useSort<"name" | "state" | "status" | "lastEvent" | "nextEvent" | "entries12m" | "createdAt">("entries12m");
  const stateSort = useSort<"state" | "entries" | "riders" | "events" | "clubs">("entries");
  const [clubFilter, setClubFilter] = useState<"all" | "active" | "inactive" | "disabled">("all");

  const seriesRows = useMemo(() => data ? sortRows(data.series, periodSort.key, periodSort.dir) : [], [data, periodSort.key, periodSort.dir]);
  const clubRows = useMemo(() => {
    if (!data) return [];
    const withStatus = data.clubList.map((c) => ({ ...c, status: !c.enabled ? "Switched off" : c.active ? "Active" : "Inactive" }));
    const filtered = withStatus.filter((c) => clubFilter === "all" || (clubFilter === "active" ? c.status === "Active" : clubFilter === "inactive" ? c.status === "Inactive" : c.status === "Switched off"));
    return sortRows(filtered, clubSort.key, clubSort.dir);
  }, [data, clubFilter, clubSort.key, clubSort.dir]);
  const stateRows = useMemo(() => data ? sortRows(data.states, stateSort.key, stateSort.dir) : [], [data, stateSort.key, stateSort.dir]);

  if (desktop) {
    return (
      <StatusPanel title="Platform numbers need the cloud" role="status">
        The owner dashboard counts every club on RM Roost, so it only works on rmroost.com. Open it in a web browser.
      </StatusPanel>
    );
  }
  if (isLoading) return <PageSkeleton tiles={4} rows={6} />;
  if (error && !data) {
    return (
      <StatusPanel title="Platform numbers didn't load" role="alert" actions={<Button onClick={() => refetch()}><RefreshCw size={16} /> Try again</Button>}>
        {(error as Error).message}
      </StatusPanel>
    );
  }
  if (!data) return null;

  const { range, prior, clubs, riders, events, definitions } = data;
  const paidEntries = range.payments.cardEntries + range.payments.cashEntries + range.payments.otherPaidEntries;
  const share = (k: number) => (paidEntries ? Math.round((k / paidEntries) * 100) : 0);
  const techLabel = (t: string) => t === "active_transponder" ? "Active timing (RM TrackR)" : t === "rfid" ? "RFID" : t;
  const choosePreset = (p: (typeof PRESETS)[number]) => { setPreset(p.key); setRange(p.range()); setGroupBy(p.groupBy); };
  const tooManyDays = groupBy === "day" && validRange && (Date.parse(to) - Date.parse(from)) / 86_400_000 > 730;
  const sumSeries = (k: keyof SeriesRow) => data.series.reduce((s, r) => s + (r[k] as number), 0);

  return (
    <div className="p-4 md:p-8 space-y-10">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-4xl font-heading font-extrabold uppercase tracking-tight">Platform Overview</h1>
          <p className="text-muted-foreground mt-1">RM Roost across every club · counts only, no rider details</p>
        </div>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span aria-live="polite">{isFetching ? "Updating…" : `Updated ${format(parseISO(data.generatedAt), "h:mm a")}`}</span>
          <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching}>
            {isFetching ? <Loader2 className="animate-spin" size={14} /> : <RefreshCw size={14} />} Refresh
          </Button>
        </div>
      </div>

      {/* ── Right now ─────────────────────────────────────────────── */}
      <section className="space-y-4" aria-label="Right now">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          <Tile dark label="Clubs using RM Roost" value={fmt(clubs.total)} icon={Building2}
            sub={<>{fmt(clubs.active)} active · {fmt(clubs.inactive)} inactive{clubs.disabled ? ` · ${fmt(clubs.disabled)} switched off` : ""}</>} />
          <Tile label="Active riders" value={fmt(riders.active12m)} icon={Users}
            sub={<>rider profiles, last 12 months · {fmt(riders.activeEmails12m)} different emails</>} />
          <Tile label="Rider profiles" value={fmt(riders.profiles)} icon={Users}
            sub={<>{plural(riders.accounts, "rider account")} (sign-ins)</>} />
          <Tile label="Upcoming events" value={fmt(events.upcoming)} icon={CalendarDays}
            sub={<>{fmt(events.past)} held so far{events.upcomingDrafts ? ` · ${fmt(events.upcomingDrafts)} drafts not counted` : ""}</>} />
        </div>
        <details className="group rounded-lg border bg-muted/30 px-4 py-3 text-sm">
          <summary className="cursor-pointer select-none font-semibold flex items-center gap-2"><Info size={14} aria-hidden /> How these are counted</summary>
          <ul className="mt-2 space-y-1 text-muted-foreground list-disc pl-5">
            <li><strong className="text-foreground">Active club:</strong> {definitions.activeClub} Clubs switched off on Admin → Clubs are counted apart.</li>
            <li><strong className="text-foreground">Active rider:</strong> {definitions.activeRider} One person can have a profile at more than one club, so the number of different emails is shown too.</li>
            <li><strong className="text-foreground">Entries:</strong> {definitions.entries}</li>
            <li><strong className="text-foreground">Rider accounts</strong> are sign-ins on the rider app or website; one account can manage several rider profiles (a family).</li>
          </ul>
        </details>
      </section>

      {/* ── Registrations over time ───────────────────────────────── */}
      <section className="space-y-4">
        <SectionTitle icon={CalendarDays}>Registrations</SectionTitle>
        <Card>
          <CardContent className="p-4 space-y-4">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Date range">
              {PRESETS.map((p) => <Pill key={p.key} active={preset === p.key} onClick={() => choosePreset(p)}>{p.label}</Pill>)}
            </div>
            <div className="flex flex-wrap items-end gap-4">
              <div className="space-y-1">
                <Label htmlFor="owner-from">From</Label>
                <Input id="owner-from" type="date" value={from} max={to} className="w-44"
                  onChange={(e) => { setPreset(null); setRange([e.target.value, to]); }} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="owner-to">To</Label>
                <Input id="owner-to" type="date" value={to} min={from} className="w-44"
                  onChange={(e) => { setPreset(null); setRange([from, e.target.value]); }} />
              </div>
              <div className="space-y-1">
                <span className="text-sm font-medium leading-none">Group by</span>
                <div className="flex gap-2" role="group" aria-label="Group by">
                  {(["day", "month", "year"] as GroupBy[]).map((g) => <Pill key={g} active={groupBy === g} onClick={() => setGroupBy(g)}>{g}</Pill>)}
                </div>
              </div>
              <div className="space-y-1">
                <span className="text-sm font-medium leading-none">Count each entry on</span>
                <div className="flex gap-2" role="group" aria-label="Count each entry on">
                  <Pill active={basis === "entered"} onClick={() => setBasis("entered")}>Day entered</Pill>
                  <Pill active={basis === "event"} onClick={() => setBasis("event")}>Event date</Pill>
                </div>
              </div>
            </div>
            {!validRange && <p className="text-sm text-destructive" role="alert">Pick a start date on or before the end date.</p>}
            {tooManyDays && <p className="text-sm text-destructive" role="alert">That's too many days to show one by one. Group by month or year, or pick two years or less.</p>}
            {error && data && <p className="text-sm text-destructive" role="alert">{(error as Error).message} Showing the last numbers that loaded.</p>}
            <p className="text-xs text-muted-foreground">
              {rangeLabel(data.query.from, data.query.to)}, compared with the same number of days before it ({rangeLabel(data.query.priorFrom, data.query.priorTo)}).
            </p>
          </CardContent>
        </Card>

        <div className={cn("grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4 transition-opacity", isFetching && "opacity-60")}>
          <Tile label="Entries" value={fmt(range.entries)} icon={CalendarDays} sub={<Growth now={range.entries} before={prior.entries} />} />
          <Tile label="Riders" value={fmt(range.riders)} icon={Users} sub={<><div>different profiles</div><Growth now={range.riders} before={prior.riders} /></>} />
          <Tile label="Events held" value={fmt(range.eventsHeld)} icon={Trophy} sub={<Growth now={range.eventsHeld} before={prior.eventsHeld} />} />
          <Tile label="New clubs" value={fmt(range.newClubs)} icon={Building2} sub={<Growth now={range.newClubs} before={prior.newClubs} />} />
          <Tile label="New rider accounts" value={fmt(range.newRiderAccounts)} icon={Smartphone} sub={<Growth now={range.newRiderAccounts} before={prior.newRiderAccounts} />} />
        </div>

        <Card className={cn("transition-opacity", isFetching && "opacity-60")}>
          <CardContent className="p-4">
            {range.entries === 0 && range.eventsHeld === 0 ? (
              <p className="py-12 text-center text-sm text-muted-foreground">No entries or events in these dates. Try a wider range.</p>
            ) : (
              <div className="h-72" role="img" aria-label={`Entries and riders by ${groupBy}, ${rangeLabel(data.query.from, data.query.to)}`}>
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={data.series} margin={{ top: 8, right: 8, bottom: 0, left: -12 }}>
                    <CartesianGrid vertical={false} stroke="hsl(var(--border))" />
                    <XAxis dataKey="period" tickFormatter={(p) => periodLabel(p, data.query.groupBy, true)} tick={{ fontSize: 12 }} tickLine={false} axisLine={false} minTickGap={16} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 12 }} tickLine={false} axisLine={false} />
                    <Tooltip labelFormatter={(p) => periodLabel(String(p), data.query.groupBy)} formatter={(v: number, name: string) => [fmt(v), name]}
                      contentStyle={{ borderRadius: 8, fontSize: 12 }} />
                    <Legend wrapperStyle={{ fontSize: 12 }} />
                    <Bar dataKey="entries" name="Entries" fill="#B30000" radius={[3, 3, 0, 0]} maxBarSize={48} />
                    <Line dataKey="riders" name="Riders" type="linear" stroke="#242424" strokeWidth={2} dot={data.series.length <= 24} className="dark:[&_path]:stroke-white" />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            )}
          </CardContent>
        </Card>

        <Card className={cn("transition-opacity", isFetching && "opacity-60")}>
          <CardContent className="p-0">
            <div className="flex items-center justify-between gap-2 px-4 py-3 border-b">
              <p className="text-sm text-muted-foreground">{plural(data.series.length, data.query.groupBy)} · click a heading to sort</p>
              <Button variant="outline" size="sm" onClick={() => downloadCsv(`rm-roost-registrations-${data.query.from}-to-${data.query.to}.csv`,
                ["Period", "Entries", "Riders", "Events held", "Paid by card", "Paid in cash", "New clubs", "New rider accounts"],
                data.series.map((r) => [r.period, r.entries, r.riders, r.eventsHeld, r.cardEntries, r.cashEntries, r.newClubs, r.newRiderAccounts]))}>
                <Download size={14} /> CSV
              </Button>
            </div>
            <div className="overflow-x-auto max-h-[28rem] overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-card border-b">
                  <tr>
                    <SortHead k="period" sort={periodSort}>{data.query.groupBy}</SortHead>
                    <SortHead k="entries" sort={periodSort} right>Entries</SortHead>
                    <SortHead k="riders" sort={periodSort} right>Riders</SortHead>
                    <SortHead k="eventsHeld" sort={periodSort} right>Events held</SortHead>
                    <SortHead k="cardEntries" sort={periodSort} right>Paid by card</SortHead>
                    <SortHead k="cashEntries" sort={periodSort} right>Paid in cash</SortHead>
                    <SortHead k="newClubs" sort={periodSort} right>New clubs</SortHead>
                    <SortHead k="newRiderAccounts" sort={periodSort} right>New rider accounts</SortHead>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {seriesRows.map((r) => (
                    <tr key={r.period} className={cn("hover:bg-muted/40", r.entries === 0 && r.eventsHeld === 0 && "text-muted-foreground")}>
                      <td className="px-3 py-2 font-medium whitespace-nowrap">{periodLabel(r.period, data.query.groupBy)}</td>
                      <td className="px-3 py-2 text-right tabular-nums font-semibold">{fmt(r.entries)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.riders)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.eventsHeld)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.cardEntries)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.cashEntries)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.newClubs)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.newRiderAccounts)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t-2 font-semibold">
                  <tr>
                    <td className="px-3 py-2">Total</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmt(sumSeries("entries"))}</td>
                    <td className="px-3 py-2 text-right tabular-nums" title="Different riders across the whole range (one rider in several periods counts once)">{fmt(range.riders)}*</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmt(sumSeries("eventsHeld"))}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmt(sumSeries("cardEntries"))}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmt(sumSeries("cashEntries"))}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmt(sumSeries("newClubs"))}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmt(sumSeries("newRiderAccounts"))}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <p className="px-4 py-2 text-xs text-muted-foreground border-t">* A rider who raced in several periods counts once in the total, so it's less than the column added up.</p>
          </CardContent>
        </Card>
      </section>

      {/* ── Business in these dates ───────────────────────────────── */}
      <div className={cn("grid grid-cols-1 xl:grid-cols-3 gap-8 transition-opacity", isFetching && "opacity-60")}>
        <section className="space-y-3">
          <SectionTitle icon={CreditCard}>How riders paid</SectionTitle>
          <Card>
            <CardContent className="p-5 space-y-4">
              {paidEntries === 0 ? (
                <p className="text-sm text-muted-foreground">No paid entries in these dates.</p>
              ) : (
                <>
                  <div>
                    <div className="flex justify-between text-sm font-semibold">
                      <span>Card {share(range.payments.cardEntries)}%</span>
                      <span>Cash {share(range.payments.cashEntries)}%{range.payments.otherPaidEntries ? ` · Other ${share(range.payments.otherPaidEntries)}%` : ""}</span>
                    </div>
                    <div className="mt-1 h-3 rounded-full bg-muted overflow-hidden flex" aria-hidden>
                      <div className="bg-primary" style={{ width: `${(range.payments.cardEntries / paidEntries) * 100}%` }} />
                      <div className="bg-sidebar" style={{ width: `${(range.payments.cashEntries / paidEntries) * 100}%` }} />
                    </div>
                  </div>
                  <dl className="grid grid-cols-2 gap-3 text-sm">
                    <div><dt className="text-muted-foreground">Card entries</dt><dd className="font-heading text-2xl font-bold tabular-nums">{fmt(range.payments.cardEntries)}</dd><dd className="text-xs text-muted-foreground">{formatMoney(range.payments.cardAmount)}</dd></div>
                    <div><dt className="text-muted-foreground">Cash entries</dt><dd className="font-heading text-2xl font-bold tabular-nums">{fmt(range.payments.cashEntries)}</dd><dd className="text-xs text-muted-foreground">{formatMoney(range.payments.cashAmount)}</dd></div>
                  </dl>
                </>
              )}
              <p className="text-xs text-muted-foreground">
                {fmt(range.payments.unpaidEntries)} entries unpaid{range.payments.otherPaidEntries ? `, ${fmt(range.payments.otherPaidEntries)} marked paid another way` : ""}.
                Entry fees go straight to each club; these amounts aren't RM Roost income. {plural(clubs.takingCards, "club")} can take cards now.
              </p>
            </CardContent>
          </Card>
        </section>

        <section className="space-y-3">
          <SectionTitle icon={Smartphone}>Rider app</SectionTitle>
          <Card>
            <CardContent className="p-0 divide-y">
              {[
                ["Rider accounts", riders.accounts, "sign-ins on the app or website"],
                ["Ever signed in on the app", riders.appEver, "accounts"],
                ["Used the app in the last 30 days", riders.app30d, "accounts"],
                ["Race notifications on", riders.pushEnabled, "accounts with a phone set up for push"],
              ].map(([label, value, note]) => (
                <div key={label as string} className="flex items-center justify-between gap-3 px-5 py-3">
                  <div><p className="text-sm font-semibold">{label}</p><p className="text-xs text-muted-foreground">{note}</p></div>
                  <span className="font-heading text-2xl font-bold tabular-nums">{fmt(value as number)}</span>
                </div>
              ))}
            </CardContent>
          </Card>
        </section>

        <section className="space-y-3">
          <SectionTitle icon={Radio}>Timing</SectionTitle>
          <Card>
            <CardContent className="p-0 divide-y">
              {data.timing.length === 0 ? (
                <p className="px-5 py-3 text-sm text-muted-foreground">No events held in these dates.</p>
              ) : data.timing.map((t) => (
                <div key={t.tech} className="flex items-center justify-between gap-3 px-5 py-3">
                  <div><p className="text-sm font-semibold">{techLabel(t.tech)}</p><p className="text-xs text-muted-foreground">events in these dates · {plural(t.clubs, "club")}</p></div>
                  <span className="font-heading text-2xl font-bold tabular-nums">{fmt(t.events)}</span>
                </div>
              ))}
              <div className="grid grid-cols-2 gap-px bg-border">
                {[
                  ["RM TrackRs sold", data.trackr.sold],
                  ["RM TrackRs in stock", data.trackr.inStock],
                  ["Registered readers", data.trackr.readers],
                  ["Readers awaiting review", data.trackr.readersAwaitingReview],
                ].map(([label, value]) => (
                  <div key={label as string} className="bg-card px-5 py-3">
                    <p className="font-heading text-xl font-bold tabular-nums">{fmt(value as number)}</p>
                    <p className="text-xs text-muted-foreground">{label}</p>
                  </div>
                ))}
              </div>
              <p className="px-5 py-3 text-xs text-muted-foreground">
                In these dates: {plural(range.rmTrackrSold, "RM TrackR")} bought with an entry, {plural(range.transponderRentals, "transponder rental")}. Registry totals are as of now.
              </p>
            </CardContent>
          </Card>
        </section>
      </div>

      <div className={cn("grid grid-cols-1 xl:grid-cols-2 gap-8 transition-opacity", isFetching && "opacity-60")}>
        <section className="space-y-3">
          <SectionTitle icon={Trophy}>Top clubs by entries</SectionTitle>
          <Card>
            <CardContent className="p-0">
              {data.topClubs.length === 0 ? (
                <p className="px-5 py-6 text-sm text-muted-foreground text-center">No entries in these dates.</p>
              ) : (
                <ol className="divide-y">
                  {data.topClubs.map((c, i) => (
                    <li key={c.id} className="flex items-center gap-3 px-5 py-3">
                      <span className="w-6 text-right font-heading text-lg font-bold text-muted-foreground tabular-nums">{i + 1}</span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold truncate">{c.name}</p>
                        <p className="text-xs text-muted-foreground">{c.state} · {plural(c.events, "event")} · {plural(c.riders, "rider")}</p>
                      </div>
                      <span className="font-heading text-2xl font-bold tabular-nums">{fmt(c.entries)}</span>
                    </li>
                  ))}
                </ol>
              )}
            </CardContent>
          </Card>
        </section>

        <section className="space-y-3">
          <SectionTitle icon={MapPin}>By state</SectionTitle>
          <Card>
            <CardContent className="p-0 overflow-x-auto">
              {stateRows.length === 0 ? (
                <p className="px-5 py-6 text-sm text-muted-foreground text-center">No entries in these dates.</p>
              ) : (
                <table className="w-full text-sm">
                  <thead className="border-b">
                    <tr>
                      <SortHead k="state" sort={stateSort}>Event state</SortHead>
                      <SortHead k="clubs" sort={stateSort} right>Clubs</SortHead>
                      <SortHead k="events" sort={stateSort} right>Events</SortHead>
                      <SortHead k="entries" sort={stateSort} right>Entries</SortHead>
                      <SortHead k="riders" sort={stateSort} right>Riders</SortHead>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {stateRows.map((s) => (
                      <tr key={s.state} className="hover:bg-muted/40">
                        <td className="px-3 py-2 font-medium">{s.state}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmt(s.clubs)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmt(s.events)}</td>
                        <td className="px-3 py-2 text-right tabular-nums font-semibold">{fmt(s.entries)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmt(s.riders)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </CardContent>
          </Card>
        </section>
      </div>

      {/* ── Every club ────────────────────────────────────────────── */}
      <section className="space-y-3">
        <SectionTitle icon={Building2} aside={<Link href="/admin/clubs" className="text-sm font-semibold text-primary hover:underline">Manage clubs</Link>}>
          Clubs
        </SectionTitle>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Show clubs">
          <Pill active={clubFilter === "all"} onClick={() => setClubFilter("all")}>All {fmt(clubs.total)}</Pill>
          <Pill active={clubFilter === "active"} onClick={() => setClubFilter("active")}>Active {fmt(clubs.active)}</Pill>
          <Pill active={clubFilter === "inactive"} onClick={() => setClubFilter("inactive")}>Inactive {fmt(clubs.inactive)}</Pill>
          {clubs.disabled > 0 && <Pill active={clubFilter === "disabled"} onClick={() => setClubFilter("disabled")}>Switched off {fmt(clubs.disabled)}</Pill>}
        </div>
        {clubs.neverRan > 0 && <p className="text-xs text-muted-foreground">{plural(clubs.neverRan, "inactive club has", "inactive clubs have")} never held an event.</p>}
        <Card>
          <CardContent className="p-0 overflow-x-auto max-h-[32rem] overflow-y-auto">
            {clubRows.length === 0 ? (
              <p className="px-5 py-6 text-sm text-muted-foreground text-center">No clubs here.</p>
            ) : (
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-card border-b">
                  <tr>
                    <SortHead k="name" sort={clubSort}>Club</SortHead>
                    <SortHead k="state" sort={clubSort}>State</SortHead>
                    <SortHead k="status" sort={clubSort}>Status</SortHead>
                    <SortHead k="lastEvent" sort={clubSort}>Last event</SortHead>
                    <SortHead k="nextEvent" sort={clubSort}>Next event</SortHead>
                    <SortHead k="entries12m" sort={clubSort} right>Entries, 12 mo</SortHead>
                    <SortHead k="createdAt" sort={clubSort}>Joined</SortHead>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {clubRows.map((c) => (
                    <tr key={c.id} className="hover:bg-muted/40">
                      <td className="px-3 py-2 font-medium">{c.name}{c.takingCards && <span className="ml-2 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Cards</span>}</td>
                      <td className="px-3 py-2">{c.state}</td>
                      <td className="px-3 py-2">
                        <span className={cn("inline-block rounded px-2 py-0.5 text-xs font-bold uppercase tracking-wider",
                          c.status === "Active" ? "bg-green-500/10 text-green-700 dark:text-green-500" : c.status === "Inactive" ? "bg-muted text-muted-foreground" : "bg-destructive/10 text-destructive")}>
                          {c.status}
                        </span>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{c.lastEvent ? format(parseISO(c.lastEvent), "MMM d, yyyy") : <span className="text-muted-foreground">None yet</span>}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{c.nextEvent ? format(parseISO(c.nextEvent), "MMM d, yyyy") : <span className="text-muted-foreground">—</span>}</td>
                      <td className="px-3 py-2 text-right tabular-nums font-semibold">{fmt(c.entries12m)}</td>
                      <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">{format(parseISO(c.createdAt), "MMM yyyy")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>
      </section>
    </div>
  );
}

