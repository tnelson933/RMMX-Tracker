/**
 * An interactive phone on /rider-app that looks and behaves like the RM Roost
 * rider app: five bottom tabs, tappable cards and back navigation, in the app's
 * dark race theme. It is a demo: fictional data from ./demoData, no sign-in,
 * no network calls. Taps on actions that would change something (register,
 * follow, start a stream) show a "demo" note instead.
 *
 * Cards and charts reuse the web ports of the app's components
 * (components/rider/home), so the look follows the app when those change.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  Activity, ArrowLeft, Award, Bell, Calendar, ChevronRight, Clock, Flag, Home, MapPin, Radio, Search,
  Settings, Share, Shield, Trophy, User, Video, Wrench, Zap, type LucideIcon,
} from "lucide-react";

import { ChartCard, DARK, LineChart } from "@/components/rider/home/charts";
import { DateBlock, MetaChip, PositionBadge, STOCK_PHOTO, podiumColor } from "@/components/rider/home/HomeCards";
import { displayDate, longDate, shortDate } from "@/components/rider/home/format";
import {
  DEMO_EVENTS, DEMO_PACE, DEMO_PRACTICE, DEMO_RACERS, DEMO_RESULTS, DEMO_RIDER, DEMO_SCHEDULE, LIVE_FRAMES,
  eventById, fmtLap, racerById, resultById, type DemoEvent, type DemoResult,
} from "./demoData";

// ─── Navigation ──────────────────────────────────────────────────────────────

type Tab = "home" | "races" | "results" | "train" | "profile";
type Route =
  | { name: "event"; id: string }
  | { name: "live" }
  | { name: "report"; id: string }
  | { name: "racer"; id: string }
  | { name: "golive" }
  | { name: "rocky" };

interface Nav {
  push: (r: Route) => void;
  back: () => void;
  tab: (t: Tab) => void;
  demo: (msg: string) => void;
}

const TABS: { key: Tab; label: string; icon: LucideIcon }[] = [
  { key: "home", label: "Home", icon: Home },
  { key: "races", label: "My Races", icon: Award },
  { key: "results", label: "Results", icon: Flag },
  { key: "train", label: "Train", icon: Activity },
  { key: "profile", label: "Profile", icon: User },
];

/** Inner screen size in CSS pixels; the frame adds a 10px bezel. */
const SCREEN_W = 300;
const SCREEN_H = 620;
const BEZEL = 10;
const FRAME_W = SCREEN_W + BEZEL * 2;
const FRAME_H = SCREEN_H + BEZEL * 2;

// ─── Shared bits ─────────────────────────────────────────────────────────────

const card = "rounded-2xl border border-[#3A3A3A] bg-[#242424]";
const tapCard = `${card} w-full text-left transition-colors hover:bg-[#2A2A2A] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white`;
const kicker = "font-heading font-bold uppercase tracking-[1.2px] text-[12px] text-[#A8A8A8]";
const italicTitle = "font-heading font-extrabold italic uppercase leading-tight text-white";

function Section({ icon: Icon, title, right }: { icon: LucideIcon; title: string; right?: ReactNode }) {
  return (
    <div className="mt-1 flex items-center gap-1.5">
      <Icon size={12} className="text-white" aria-hidden />
      <h3 className="flex-1 font-heading font-bold uppercase tracking-[1px] text-[13px] text-white">{title}</h3>
      {right}
    </div>
  );
}

function Avatar({ initials, size = 30 }: { initials: string; size?: number }) {
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-full bg-[#3A3A3A] font-heading font-bold text-white"
      style={{ width: size, height: size, fontSize: size * 0.38 }}
      aria-hidden
    >
      {initials}
    </span>
  );
}

function Plate({ n }: { n: string }) {
  return (
    <span className="inline-flex min-w-[42px] items-center justify-center rounded-md border-b-[3px] border-[#B30000] bg-white px-1.5 py-0.5 font-heading font-extrabold italic text-[18px] leading-none text-[#161616]">
      {n}
    </span>
  );
}

function Pill({ children, onClick, light }: { children: ReactNode; onClick: () => void; light?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-full px-4 py-2 font-heading font-bold uppercase tracking-[1px] text-[13px] transition-colors ${light ? "bg-white text-[#161616] hover:bg-[#E6E6E6]" : "bg-[#B30000] text-white hover:bg-[#990000]"}`}
    >
      {children}
    </button>
  );
}

function Takeaway({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-[13px] leading-snug font-medium text-white">
      <span aria-hidden className="mt-[3px] inline-block h-3.5 w-1 shrink-0 -skew-x-[18deg] bg-[#B30000]" />
      {children}
    </p>
  );
}

function StatBox({ value, label }: { value: string; label: string }) {
  return (
    <div className={`${card} flex flex-1 flex-col items-center py-2.5`}>
      <span className="font-heading font-extrabold italic text-[22px] leading-none text-white">{value}</span>
      <span className="mt-1 font-heading font-bold uppercase tracking-[1px] text-[9.5px] text-[#A8A8A8]">{label}</span>
    </div>
  );
}

function Segments<T extends string>({ items, value, onChange }: { items: { key: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="flex gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none]" role="tablist">
      {items.map(it => {
        const on = it.key === value;
        return (
          <button
            key={it.key}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onChange(it.key)}
            className={`shrink-0 rounded-full px-3 py-1.5 font-heading font-bold uppercase tracking-[0.8px] text-[11.5px] transition-colors ${on ? "bg-white text-[#161616]" : "border border-[#3A3A3A] bg-[#242424] text-white hover:bg-[#2E2E2E]"}`}
          >
            {it.label}
          </button>
        );
      })}
    </div>
  );
}

/** Large screen title, as on the app's tab screens. */
function TabTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex items-end justify-between border-b border-[#2E2E2E] px-4 pb-3 pt-1">
      <h2 className="font-heading font-extrabold uppercase text-[24px] leading-none text-white">{children}</h2>
      {right}
    </div>
  );
}

function BackBar({ nav, title }: { nav: Nav; title?: string }) {
  return (
    <div className="flex flex-col gap-1 border-b border-[#2E2E2E] px-4 pb-2.5 pt-1">
      <button type="button" onClick={nav.back} className="flex w-fit items-center gap-1.5 rounded text-[14px] font-semibold text-white hover:text-white/80">
        <ArrowLeft size={16} aria-hidden /> Back
      </button>
      {title && <h2 className="font-heading font-extrabold uppercase text-[21px] leading-none text-white">{title}</h2>}
    </div>
  );
}

// ─── Cards (buttons, not links: the demo navigates inside the phone) ────────

function EventRow({ ev, nav, showMiles }: { ev: DemoEvent; nav: Nav; showMiles?: boolean }) {
  const live = ev.status === "live";
  return (
    <button
      type="button"
      onClick={() => nav.push(live ? { name: "live" } : { name: "event", id: ev.id })}
      className={`${tapCard} flex items-center gap-2.5 p-2.5 ${live ? "!border-[1.5px] !border-[#ef4444]" : ev.registered ? "!border-[1.5px] !border-[#B30000]" : ""}`}
    >
      <DateBlock iso={ev.date} />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex flex-wrap gap-1">
          {live && <span className="inline-flex items-center gap-1 rounded-full bg-[#ef4444] px-1.5 py-0.5 text-[9px] font-bold tracking-[0.8px] text-white"><span className="h-[5px] w-[5px] rounded-full bg-white" />LIVE NOW</span>}
          {ev.status === "open" && <span className="rounded-full bg-[rgba(34,197,94,0.15)] px-1.5 py-0.5 text-[9px] font-bold tracking-[0.8px] text-[#22c55e]">REGISTRATION OPEN</span>}
          {ev.registered && <span className="rounded-full bg-[#B30000] px-1.5 py-0.5 text-[9px] font-bold tracking-[0.8px] text-white">✓ REGISTERED</span>}
        </span>
        <span className={`${italicTitle} line-clamp-2 text-[14.5px]`}>{ev.name}</span>
        <span className="flex flex-wrap gap-1">
          <MetaChip icon={MapPin} label={showMiles && ev.miles ? `${ev.miles} mi · ${ev.place}` : ev.place} />
        </span>
      </span>
      <ChevronRight size={16} className="shrink-0 text-[#A8A8A8]" aria-hidden />
    </button>
  );
}

function ResultRow({ r, nav, kickerText }: { r: DemoResult; nav: Nav; kickerText?: string }) {
  const edge = podiumColor(r.position) ?? DARK.red;
  return (
    <button type="button" onClick={() => nav.push({ name: "report", id: r.id })} className={`${tapCard} relative overflow-hidden`}>
      <span aria-hidden className="absolute inset-y-0 left-0 w-1" style={{ background: edge }} />
      <span className="flex items-center gap-2.5 p-3 pl-3.5">
        <span className="flex min-w-11 justify-center"><PositionBadge position={r.position} /></span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          {kickerText && <span className="font-heading font-bold uppercase tracking-[1px] text-[11px] text-white">{kickerText}</span>}
          <span className={`${italicTitle} truncate text-[14.5px]`}>{r.event}</span>
          <span className="flex flex-wrap gap-1">
            <MetaChip icon={Calendar} label={shortDate(r.date)} />
            <MetaChip icon={Flag} label={r.raceClass} accent />
          </span>
          <span className="flex items-center gap-1">
            {r.motos.map((m, i) => (
              <span key={m.name} className="inline-flex items-center gap-[3px]">
                <span className="text-[10px] font-bold text-[#A8A8A8]">M{i + 1}</span>
                <PositionBadge position={m.position} size="sm" />
              </span>
            ))}
          </span>
        </span>
        <span className="flex min-w-9 flex-col items-center">
          <span className="font-heading font-extrabold italic text-[20px] leading-none text-white">{r.points}</span>
          <span className="mt-0.5 text-[9px] font-bold tracking-[1px] text-[#A8A8A8]">PTS</span>
        </span>
      </span>
    </button>
  );
}

function daysUntil(iso: string): number {
  const ms = displayDate(iso).getTime() - displayDate(new Date().toISOString().slice(0, 10)).getTime();
  return Math.round(ms / 86_400_000);
}

function countdown(iso: string): string {
  const d = daysUntil(iso);
  if (d <= 0) return "Racing today";
  if (d === 1) return "Tomorrow";
  if (d < 14) return `In ${d} days`;
  return `In ${Math.round(d / 7)} weeks`;
}

// ─── Tab screens ─────────────────────────────────────────────────────────────

function HomeScreen({ nav }: { nav: Nav }) {
  const next = DEMO_EVENTS[0];
  const live = DEMO_EVENTS[1];
  const h = new Date().getHours();
  const greet = h < 12 ? "morning" : h < 17 ? "afternoon" : "evening";
  const recent = [...DEMO_RESULTS].reverse();
  return (
    <>
      <div className="flex items-center justify-between px-4 pb-1 pt-1">
        <img src={`${import.meta.env.BASE_URL}brand/rm-roost-banner-640.png`} alt="RM Roost" className="h-8 w-auto" />
        <span className="flex items-center gap-2.5">
          <Bell size={17} className="text-white/70" aria-hidden />
          <span className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[#d97706] font-heading font-bold text-[11px] text-white" aria-hidden>{DEMO_RIDER.initials}</span>
        </span>
      </div>
      <div className="border-b border-[#2E2E2E] px-4 pb-3 pt-2">
        <div className="font-heading font-extrabold uppercase text-[22px] leading-tight text-white">Good {greet}, {DEMO_RIDER.firstName}!</div>
        <div className="text-[12.5px] text-[#A8A8A8]">{new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })} · Let's ride</div>
      </div>
      <div className="flex flex-col gap-3 p-3.5">
        <button
          type="button"
          onClick={() => nav.push({ name: "event", id: next.id })}
          aria-label={`Next race: ${next.name}, ${countdown(next.date)}. Open details.`}
          className="group relative block min-h-[196px] w-full overflow-hidden rounded-[18px] bg-[#161616] text-left"
        >
          <img src={STOCK_PHOTO} alt="" aria-hidden className="absolute inset-0 h-full w-full object-cover object-[50%_25%]" />
          <span aria-hidden className="absolute inset-0 bg-gradient-to-b from-black/[0.15] via-black/45 to-black/[0.92]" />
          <span className="relative flex min-h-[196px] flex-col justify-end gap-0.5 p-3.5 text-white">
            <span className="font-heading font-bold uppercase tracking-[1.2px] text-[11px] text-[#E6E6E6]">Next gate drop · {countdown(next.date)}</span>
            <span className="line-clamp-2 font-heading font-extrabold italic uppercase text-[24px] leading-[1.05]">{next.name}</span>
            <span className="text-[12px] font-medium text-[#E6E6E6]">{displayDate(next.date).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })} · {next.place}</span>
            <span className="mt-1.5 flex items-center justify-between gap-2">
              <span className="rounded-full border border-white/50 px-2 py-0.5 font-heading font-bold uppercase tracking-[0.8px] text-[11px]">{DEMO_RIDER.raceClass}</span>
              <span className="rounded-full bg-[#B30000] px-3.5 py-1.5 font-heading font-bold uppercase tracking-[1px] text-[12.5px] group-hover:bg-[#990000]">Details</span>
            </span>
          </span>
        </button>

        <button type="button" onClick={() => nav.push({ name: "live" })} className={`${tapCard} flex items-center gap-2.5 p-3 !border-[#ef4444]/70`}>
          <span className="relative flex h-2.5 w-2.5 shrink-0">
            <span className="absolute inline-flex h-full w-full rounded-full bg-[#ef4444] opacity-75 motion-safe:animate-ping" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[#ef4444]" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="font-heading font-bold uppercase tracking-[1px] text-[11px] text-[#A8A8A8]">Live now</span>
            <span className="truncate text-[13.5px] font-semibold text-white">{live.name}</span>
          </span>
          <span className="text-[12px] font-semibold text-white">Watch</span>
          <ChevronRight size={15} className="text-[#A8A8A8]" aria-hidden />
        </button>

        <section className={`${card} flex flex-col gap-2 p-3`}>
          <div className="flex items-center justify-between">
            <h3 className={kicker}>Recent form</h3>
            <span className="text-[11px] text-[#A8A8A8]">Latest on the right</span>
          </div>
          <div className="flex">
            {recent.map(r => (
              <button key={r.id} type="button" onClick={() => nav.push({ name: "report", id: r.id })} className="flex flex-1 flex-col items-center gap-1 rounded-lg py-1 hover:bg-[#2E2E2E]">
                <PositionBadge position={r.position} size="sm" />
                <span className="text-[10.5px] text-[#A8A8A8]">{shortDate(r.date)}</span>
              </button>
            ))}
          </div>
        </section>

        <ChartCard
          title="Pace vs the winner"
          right={<span className="font-heading font-extrabold italic text-[22px] leading-none text-white">{DEMO_PACE[DEMO_PACE.length - 1].toFixed(1)}%</span>}
          takeaway="Closer to the winner in each of your last 4 races."
        >
          <LineChart
            xLabels={recent.map(r => shortDate(r.date))} padLeft={12} height={84}
            series={[{ data: DEMO_PACE, color: DARK.you, area: DARK.area, dots: true }]}
            yMin={0} yMax={5.5}
            marks={[{ index: DEMO_PACE.length - 1, value: DEMO_PACE[DEMO_PACE.length - 1], color: DARK.best }]}
            ariaLabel={`Percent off the winner's pace: ${DEMO_PACE.map(v => `${v}%`).join(", ")}.`}
          />
        </ChartCard>

        <Section icon={Flag} title="Last race" />
        <ResultRow r={DEMO_RESULTS[0]} nav={nav} />

        <Section icon={User} title="Following" />
        {DEMO_RACERS.map(r => (
          <button key={r.id} type="button" onClick={() => nav.push({ name: "racer", id: r.id })} className={`${tapCard} flex items-center gap-2.5 p-2.5`}>
            <Avatar initials={r.initials} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[13.5px] font-semibold text-white">{r.name} <span className="text-[#A8A8A8]">#{r.plate}</span></span>
              <span className="truncate text-[11.5px] text-[#A8A8A8]">{r.latest.event}</span>
            </span>
            <PositionBadge position={r.latest.position} size="sm" />
          </button>
        ))}

        <button type="button" onClick={() => nav.push({ name: "golive" })} className={`${tapCard} flex items-center gap-2.5 p-3`}>
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#B30000] text-white"><Video size={17} aria-hidden /></span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className={`${italicTitle} text-[15px]`}>Go Live</span>
            <span className="text-[11.5px] leading-snug text-[#A8A8A8]">Stream {DEMO_RIDER.firstName}'s race. Followers get a notification.</span>
          </span>
          <ChevronRight size={16} className="text-[#A8A8A8]" aria-hidden />
        </button>
      </div>
    </>
  );
}

type RacesFilter = "today" | "upcoming" | "near" | "season" | "history";

function MyRacesScreen({ nav }: { nav: Nav }) {
  const [f, setF] = useState<RacesFilter>("upcoming");
  const upcoming = DEMO_EVENTS.filter(e => e.status !== "live");
  return (
    <>
      <TabTitle>My Races</TabTitle>
      <div className="flex flex-col gap-3 p-3.5">
        <Segments<RacesFilter>
          value={f}
          onChange={setF}
          items={[{ key: "today", label: "Today" }, { key: "upcoming", label: "Upcoming" }, { key: "near", label: "Near Me" }, { key: "season", label: "Season" }, { key: "history", label: "History" }]}
        />
        {f === "today" && (
          <>
            <Section icon={Zap} title="Racing today" />
            <EventRow ev={DEMO_EVENTS[1]} nav={nav} />
            <p className="px-1 text-[12px] text-[#A8A8A8]">You're not entered today. Tap to follow live timing.</p>
          </>
        )}
        {f === "upcoming" && (
          <>
            <Section icon={Calendar} title="Upcoming events" right={<span className="text-[11px] text-[#A8A8A8]">{upcoming.length} events</span>} />
            {upcoming.map(e => <EventRow key={e.id} ev={e} nav={nav} />)}
          </>
        )}
        {f === "near" && (
          <>
            <Section icon={MapPin} title="Within 250 miles" />
            {[...DEMO_EVENTS].sort((a, b) => (a.miles ?? 0) - (b.miles ?? 0)).map(e => <EventRow key={e.id} ev={e} nav={nav} showMiles />)}
          </>
        )}
        {f === "season" && (
          <>
            <div className="grid grid-cols-2 gap-2">
              <StatBox value={String(DEMO_RESULTS.length)} label="Events" />
              <StatBox value={String(DEMO_RESULTS.reduce((s, r) => s + r.points, 0))} label="Points" />
              <StatBox value="P2" label="Best finish" />
              <StatBox value="3rd" label="In series" />
            </div>
            <ChartCard title="Average moto finish" takeaway="Up 5 places since the spring opener.">
              <LineChart
                xLabels={[...DEMO_RESULTS].reverse().map(r => shortDate(r.date))} padLeft={12} height={96}
                series={[{ data: [...DEMO_RESULTS].reverse().map(r => (r.motos[0].position + r.motos[1].position) / 2), color: DARK.you, dots: true }]}
                yMin={0.5} yMax={8.5} invert band={[0.5, 3.5]}
                ariaLabel="Average moto finish over the season: P7.5, P5.5, P4.5, P2.5."
              />
            </ChartCard>
          </>
        )}
        {f === "history" && (
          <>
            <Section icon={Trophy} title="Race history" />
            {DEMO_RESULTS.map(r => <ResultRow key={r.id} r={r} nav={nav} />)}
          </>
        )}
      </div>
    </>
  );
}

function ResultsScreen({ nav }: { nav: Nav }) {
  const [tab, setTab] = useState<"races" | "series">("races");
  const [side, setSide] = useState<"live" | "past">("live");
  return (
    <>
      <TabTitle>Results</TabTitle>
      <div className="flex flex-col gap-3 p-3.5">
        <Segments<"races" | "series"> value={tab} onChange={setTab} items={[{ key: "races", label: "Races" }, { key: "series", label: "Series" }]} />
        <div className="flex items-center gap-2 rounded-xl border border-[#3A3A3A] bg-[#242424] px-3 py-2 text-[12.5px] text-[#7A7A7A]">
          <Search size={14} aria-hidden />
          {tab === "races" ? "Search by state, city, race or track…" : "Search by series name, club, state…"}
        </div>
        {tab === "races" ? (
          <>
            <div className="grid grid-cols-2 gap-1.5">
              {(["live", "past"] as const).map(k => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={side === k}
                  onClick={() => setSide(k)}
                  className={`flex items-center justify-center gap-1.5 rounded-xl py-2 font-heading font-bold uppercase tracking-[1px] text-[12px] ${side === k ? "bg-white text-[#161616]" : "border border-[#3A3A3A] bg-[#242424] text-white"}`}
                >
                  {k === "live" && <span className="h-[7px] w-[7px] rounded-full bg-[#B30000]" />}
                  {k === "live" ? "Live · 1" : "Past"}
                </button>
              ))}
            </div>
            {side === "live" ? (
              <EventRow ev={DEMO_EVENTS[1]} nav={nav} />
            ) : (
              DEMO_RESULTS.map(r => <ResultRow key={r.id} r={r} nav={nav} kickerText={r.place} />)
            )}
          </>
        ) : (
          <>
            <Section icon={Trophy} title="High Desert Series · 250 B" />
            <div className={`${card} overflow-hidden`}>
              {[
                { pos: 1, name: "Mason Kade", plate: "44", pts: 186, racer: "kade" },
                { pos: 2, name: "Cody Strand", plate: "12", pts: 161 },
                { pos: 3, name: DEMO_RIDER.name, plate: DEMO_RIDER.plate, pts: 140, you: true },
                { pos: 4, name: "Eli Navarro", plate: "77", pts: 133 },
                { pos: 5, name: "Wade Pruitt", plate: "5", pts: 118 },
              ].map(row => (
                <button
                  key={row.plate}
                  type="button"
                  onClick={() => row.racer ? nav.push({ name: "racer", id: row.racer }) : nav.demo("Every rider in the standings has a profile like this in the app.")}
                  className={`flex w-full items-center gap-2.5 border-b border-[#2E2E2E] px-3 py-2.5 text-left last:border-0 hover:bg-[#2A2A2A] ${row.you ? "bg-[rgba(179,0,0,0.22)]" : ""}`}
                >
                  <span className={`w-6 font-heading font-extrabold italic text-[18px] ${row.pos === 1 ? "text-[#F5B700]" : "text-white"}`}>{row.pos}</span>
                  <span className="flex-1 truncate text-[13.5px] font-semibold text-white">{row.name} <span className="font-normal text-[#A8A8A8]">#{row.plate}</span></span>
                  <span className="font-heading font-bold text-[14px] text-white">{row.pts}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </>
  );
}

function TrainScreen({ nav }: { nav: Nav }) {
  const sessions = [...DEMO_PRACTICE].reverse();
  return (
    <>
      <TabTitle>Train</TabTitle>
      <div className="flex flex-col gap-3 p-3.5">
        <div className="flex gap-2">
          <StatBox value={String(DEMO_PRACTICE.length)} label="Sessions" />
          <StatBox value={String(DEMO_PRACTICE.reduce((s, p) => s + p.laps, 0))} label="Total laps" />
          <StatBox value={DEMO_PRACTICE[0].best} label="Best ever" />
        </div>
        <ChartCard title="Best practice lap" right={<span className="text-[11px] text-[#A8A8A8]">Cedar Flats</span>} takeaway="Personal best on your last session: 3.9 s faster in a month.">
          <LineChart
            xLabels={sessions.map(s => shortDate(s.date))} padLeft={40} height={100}
            series={[{ data: sessions.map(s => s.bestSec), color: DARK.you, dots: true }]}
            yMin={125} yMax={131} invert yTicks={[126, 128, 130]} yFormat={fmtLap}
            marks={[{ index: sessions.length - 1, value: sessions[sessions.length - 1].bestSec, color: DARK.best }]}
            ariaLabel={`Best practice lap per session: ${sessions.map(s => s.best).join(", ")}.`}
          />
        </ChartCard>
        <Section icon={Clock} title="Practice sessions" />
        {DEMO_PRACTICE.map((p, i) => (
          <button key={p.date} type="button" onClick={() => nav.demo("In the app, a session opens every lap from your RM TrackR.")} className={`${tapCard} flex items-center gap-2.5 p-3`}>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[13.5px] font-semibold text-white">{p.track}</span>
              <span className="text-[11.5px] text-[#A8A8A8]">{longDate(p.date)} · {p.laps} laps</span>
            </span>
            <span className="flex flex-col items-end">
              <span className="font-heading font-extrabold italic text-[16px] text-white">{p.best}</span>
              {i === 0 && <span className="text-[9.5px] font-bold tracking-[0.8px] text-[#F5B700]">PERSONAL BEST</span>}
            </span>
          </button>
        ))}
        <button type="button" onClick={() => nav.push({ name: "rocky" })} className={`${tapCard} flex items-center gap-2.5 p-3`}>
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#B30000] text-white"><Wrench size={15} aria-hidden /></span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className={`${italicTitle} text-[15px]`}>Training plan</span>
            <span className="text-[11.5px] text-[#A8A8A8]">Rocky builds one from your lap times</span>
          </span>
          <ChevronRight size={16} className="text-[#A8A8A8]" aria-hidden />
        </button>
      </div>
    </>
  );
}

function ProfileScreen({ nav }: { nav: Nav }) {
  const rows: { icon: LucideIcon; label: string }[] = [
    { icon: Shield, label: "Race organizations" },
    { icon: Bell, label: "Notifications" },
    { icon: Settings, label: "Appearance" },
  ];
  return (
    <>
      <TabTitle>Profile</TabTitle>
      <div className="flex flex-col gap-3 p-3.5">
        <button type="button" onClick={() => nav.tab("races")} className={`${tapCard} flex items-center gap-3 p-3`}>
          <Avatar initials={DEMO_RIDER.initials} size={46} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className={`${italicTitle} text-[18px]`}>{DEMO_RIDER.name}</span>
            <span className="text-[12px] text-[#A8A8A8]">{DEMO_RIDER.raceClass} · {DEMO_RIDER.state} · {DEMO_RIDER.followers} followers</span>
          </span>
          <Plate n={DEMO_RIDER.plate} />
        </button>
        <Section icon={Award} title="My garage" />
        <div className={`${card} flex items-center gap-2.5 p-3`}>
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#2E2E2E] text-white"><Wrench size={15} aria-hidden /></span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-[13.5px] font-semibold text-white">{DEMO_RIDER.bike}</span>
            <span className="text-[11.5px] text-[#A8A8A8]">Oil change due in 2.5 hours</span>
          </span>
        </div>
        <Section icon={Radio} title="Transponders" />
        <div className={`${card} flex items-center gap-2.5 p-3`}>
          <span className="flex-1 text-[13px] text-white">RM TrackR <span className="text-[#A8A8A8]">· ends 4821</span></span>
          <span className="rounded-full bg-[rgba(34,197,94,0.15)] px-2 py-0.5 text-[9.5px] font-bold tracking-[0.8px] text-[#22c55e]">ACTIVE</span>
        </div>
        <Section icon={Settings} title="Settings" />
        <div className={`${card} overflow-hidden`}>
          {rows.map(r => (
            <button key={r.label} type="button" onClick={() => nav.demo("Settings live in the app. This demo has no account.")} className="flex w-full items-center gap-2.5 border-b border-[#2E2E2E] px-3 py-2.5 text-left last:border-0 hover:bg-[#2A2A2A]">
              <r.icon size={15} className="text-[#A8A8A8]" aria-hidden />
              <span className="flex-1 text-[13.5px] text-white">{r.label}</span>
              <ChevronRight size={15} className="text-[#A8A8A8]" aria-hidden />
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

// ─── Pushed screens ──────────────────────────────────────────────────────────

function EventScreen({ nav, id }: { nav: Nav; id: string }) {
  const ev = eventById(id);
  return (
    <>
      <BackBar nav={nav} />
      <div className="flex flex-col gap-3 p-3.5">
        <div className="relative overflow-hidden rounded-[18px]">
          <img src={STOCK_PHOTO} alt="" aria-hidden className="absolute inset-0 h-full w-full object-cover object-[50%_30%]" />
          <span aria-hidden className="absolute inset-0 bg-gradient-to-b from-black/20 to-black/90" />
          <div className="relative flex min-h-[150px] flex-col justify-end gap-1 p-3.5 text-white">
            {ev.status === "open" && <span className="w-fit rounded-full bg-[#22c55e] px-2 py-0.5 text-[9.5px] font-bold tracking-[0.8px] text-[#06260f]">REGISTRATION OPEN</span>}
            <span className="font-heading font-extrabold italic uppercase text-[22px] leading-[1.05]">{ev.name}</span>
            <span className="text-[12px] text-[#E6E6E6]">{longDate(ev.date)} · {ev.place}</span>
            <span className="text-[11.5px] text-[#BDBDBD]">Hosted by {ev.club}</span>
          </div>
        </div>
        {ev.registered ? (
          <div className="flex items-center gap-2 rounded-xl border border-[#B30000] bg-[rgba(179,0,0,0.22)] px-3 py-2.5 text-[13px] font-semibold text-white">
            <Trophy size={15} aria-hidden /> You're registered in {DEMO_RIDER.raceClass}
          </div>
        ) : (
          <Pill onClick={() => nav.demo("In the app, registering takes a couple of taps.")}>Register</Pill>
        )}
        <div className="flex flex-wrap gap-1">
          {ev.classes.map(c => <MetaChip key={c} icon={Flag} label={c} accent />)}
          <MetaChip icon={MapPin} label={ev.place} />
        </div>
        <Section icon={Clock} title="Race schedule" />
        <div className={`${card} overflow-hidden`}>
          {DEMO_SCHEDULE.map(s => (
            <div key={s.time + s.label} className={`flex items-center gap-3 border-b border-[#2E2E2E] px-3 py-2 last:border-0 ${s.mine ? "bg-[rgba(179,0,0,0.22)]" : ""}`}>
              <span className="w-[58px] shrink-0 text-[11.5px] font-semibold tabular-nums text-[#A8A8A8]">{s.time}</span>
              <span className="flex-1 text-[13px] text-white">{s.label}</span>
              {s.mine && <span className="text-[9.5px] font-bold tracking-[0.8px] text-white">YOU</span>}
            </div>
          ))}
        </div>
        <Takeaway>Check in from the pits on race day, and get a push when your moto is up next.</Takeaway>
      </div>
    </>
  );
}

function LiveScreen({ nav }: { nav: Nav }) {
  const reduce = useReducedMotion();
  const [i, setI] = useState(reduce ? LIVE_FRAMES.length - 1 : 0);
  useEffect(() => {
    if (reduce) return;
    const t = window.setInterval(() => setI(n => (n + 1) % LIVE_FRAMES.length), 2600);
    return () => window.clearInterval(t);
  }, [reduce]);
  const frame = LIVE_FRAMES[i];
  const ev = DEMO_EVENTS[1];
  return (
    <>
      <BackBar nav={nav} title="Live timing" />
      <div className="flex flex-col gap-3 p-3.5">
        <div className={`${card} flex items-center gap-2.5 p-3`}>
          <span className="inline-flex items-center gap-1 rounded-full bg-[#ef4444] px-2 py-0.5 text-[9.5px] font-bold tracking-[0.8px] text-white"><span className="h-[5px] w-[5px] rounded-full bg-white" />LIVE</span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[13px] font-semibold text-white">{ev.name}</span>
            <span className="text-[11.5px] text-[#A8A8A8]">250 B Moto 2</span>
          </span>
          <span className="font-heading font-extrabold italic text-[17px] text-white" aria-live="polite">Lap {frame.lap}/6</span>
        </div>
        <div className={`${card} overflow-hidden`}>
          <div className="flex border-b border-[#2E2E2E] px-3 py-1.5 font-heading font-bold uppercase tracking-[0.8px] text-[10px] text-[#A8A8A8]">
            <span className="w-8 text-center">Pos</span><span className="w-10 text-center">No.</span><span className="flex-1">Rider</span><span>Gap</span>
          </div>
          {frame.rows.map((r, pos) => (
            <motion.button
              layout={!reduce}
              transition={{ type: "spring", stiffness: 380, damping: 32 }}
              key={r.plate}
              type="button"
              onClick={() => r.racerId ? nav.push({ name: "racer", id: r.racerId }) : nav.demo(r.you ? "That's you. Your laps from this moto land in My Races." : "Tap any rider in the app to see their laps.")}
              className={`flex w-full items-center border-b border-[#2E2E2E] px-3 py-2 text-left last:border-0 hover:bg-[#2A2A2A] ${r.you ? "bg-[rgba(179,0,0,0.22)]" : ""}`}
            >
              <span className={`w-8 text-center font-heading font-extrabold italic text-[19px] ${pos === 0 ? "text-[#F5B700]" : "text-white"}`}>{pos + 1}</span>
              <span className="w-10 text-center text-[12px] font-bold text-[#A8A8A8]">#{r.plate}</span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className={`truncate text-[13px] text-white ${r.you ? "font-bold" : "font-medium"}`}>{r.name}</span>
                {r.best && <span className="text-[10.5px] font-bold text-[#F5B700]">★ Best {r.best}</span>}
              </span>
              <span className={`text-[12.5px] font-semibold tabular-nums ${r.gap === "Leader" ? "text-[#F5B700]" : "text-white"}`}>{r.gap}</span>
            </motion.button>
          ))}
        </div>
        <button type="button" onClick={() => nav.demo("When a rider goes live, the stream plays right here.")} className={`${tapCard} flex items-center gap-2.5 p-3`}>
          <Video size={16} className="text-white" aria-hidden />
          <span className="flex-1 text-[13px] font-semibold text-white">Watch the stream</span>
          <ChevronRight size={15} className="text-[#A8A8A8]" aria-hidden />
        </button>
      </div>
    </>
  );
}

function ReportScreen({ nav, id }: { nav: Nav; id: string }) {
  const r = resultById(id);
  const [m, setM] = useState(0);
  const moto = r.motos[m];
  const best = Math.min(...moto.laps);
  const bestIdx = moto.laps.indexOf(best);
  return (
    <>
      <BackBar nav={nav} title="Race report" />
      <div className="flex flex-col gap-3 p-3.5">
        <div className="relative overflow-hidden rounded-[18px] bg-gradient-to-br from-[#5a4632] to-[#1f1a14] p-3.5">
          <span aria-hidden className="absolute -right-6 top-5 h-3 w-40 -rotate-[18deg] bg-[#B30000]/80" />
          <span aria-hidden className="absolute -right-6 top-10 h-1.5 w-32 -rotate-[18deg] bg-[#B30000]/50" />
          <div className="relative flex items-end gap-2 pt-10">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="font-heading font-bold uppercase tracking-[1.2px] text-[11px] text-[#E6E6E6]">{longDate(r.date)} · {r.raceClass}</span>
              <span className="font-heading font-extrabold italic uppercase text-[20px] leading-[1.05] text-white">{r.event}</span>
              <span className="text-[11.5px] text-[#E6E6E6]">of {r.riders} riders · 2 motos · {r.place}</span>
            </div>
            <PositionBadge position={r.position} size="lg" />
          </div>
        </div>
        <div className="flex justify-end">
          <button type="button" onClick={() => nav.demo("The app makes a share card for Instagram or a text.")} className="flex items-center gap-1.5 text-[12.5px] font-semibold text-white">
            <Share size={14} aria-hidden /> Share result
          </button>
        </div>
        <Segments value={String(m)} onChange={v => setM(Number(v))} items={r.motos.map((mo, i) => ({ key: String(i), label: `Moto ${i + 1} · P${mo.position}` }))} />
        <ChartCard title="Lap times" right={<span className="text-[11px] text-[#A8A8A8]"><span className="text-[#F5B700]">●</span> Best {fmtLap(best)}</span>} takeaway={bestIdx === moto.laps.length - 1 ? "Fastest on the last lap. Strong finish." : `Best lap on lap ${bestIdx + 1}.`}>
          <LineChart
            xLabels={moto.laps.map((_, i) => `L${i + 1}`)} padLeft={40} height={110}
            series={[{ data: moto.laps, color: DARK.you, dots: true }]}
            yMin={Math.floor(best) - 1} yMax={Math.ceil(Math.max(...moto.laps)) + 1}
            yTicks={[Math.floor(best), Math.ceil(Math.max(...moto.laps))]} yFormat={fmtLap}
            marks={[{ index: bestIdx, value: best, color: DARK.best }]}
            ariaLabel={`Lap times in ${moto.name}: ${moto.laps.map(fmtLap).join(", ")}.`}
          />
        </ChartCard>
        <div className="flex gap-2">
          <StatBox value={`P${moto.position}`} label="Finish" />
          <StatBox value={fmtLap(best)} label="Best lap" />
          <StatBox value={moto.time} label="Total" />
        </div>
      </div>
    </>
  );
}

function RacerScreen({ nav, id }: { nav: Nav; id: string }) {
  const r = racerById(id);
  const [following, setFollowing] = useState(true);
  return (
    <>
      <div className="relative">
        <img src={STOCK_PHOTO} alt="" aria-hidden className="h-[190px] w-full object-cover object-[50%_20%]" />
        <span aria-hidden className="absolute inset-0 bg-gradient-to-b from-black/10 to-black/85" />
        <button type="button" onClick={nav.back} aria-label="Back" className="absolute left-3 top-2 flex h-8 w-8 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/70">
          <ArrowLeft size={16} aria-hidden />
        </button>
        <div className="absolute inset-x-3.5 bottom-3 flex items-end gap-2.5">
          <span className="rounded-full ring-2 ring-white"><Avatar initials={r.initials} size={52} /></span>
          <span className="flex min-w-0 flex-col">
            <span className="font-heading font-extrabold italic uppercase text-[24px] leading-none text-white">{r.name}</span>
            <span className="mt-1 text-[11.5px] font-medium text-[#E6E6E6]">{r.raceClass} · {r.state}</span>
          </span>
        </div>
      </div>
      <div className="flex flex-col gap-3 p-3.5">
        <div className="flex items-center gap-2.5">
          <Plate n={r.plate} />
          <span className="flex-1 text-[12.5px] text-[#A8A8A8]">{r.followers + (following ? 1 : 0)} followers</span>
          <Pill light={following} onClick={() => setFollowing(f => !f)}>{following ? "Following" : "Follow"}</Pill>
        </div>
        <div className="flex gap-2">
          <StatBox value={String(r.motos)} label="Motos" />
          <StatBox value={String(r.wins)} label={r.wins === 1 ? "Win" : "Wins"} />
          <StatBox value={String(r.podiums)} label="Podiums" />
        </div>
        <Takeaway>{r.wins} moto wins and {r.podiums} podiums in {r.motos} motos.</Takeaway>
        <Section icon={Award} title="Highlights" />
        <div className="grid grid-cols-2 gap-2">
          <div className={`${card} flex flex-col gap-1 p-2.5`}>
            <PositionBadge position={1} size="sm" />
            <span className="font-heading font-bold uppercase tracking-[1px] text-[9.5px] text-[#A8A8A8]">Best finish</span>
          </div>
          <div className={`${card} flex flex-col gap-1 p-2.5`}>
            <span className="font-heading font-extrabold italic text-[18px] leading-none text-white">{r.bestLap}</span>
            <span className="font-heading font-bold uppercase tracking-[1px] text-[9.5px] text-[#A8A8A8]">Fastest lap</span>
          </div>
        </div>
        <Section icon={Flag} title="Recent results" />
        <div className={`${card} flex items-center gap-2.5 p-3`}>
          <PositionBadge position={r.latest.position} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className={`${italicTitle} truncate text-[14px]`}>{r.latest.event}</span>
            <span className="text-[11.5px] text-[#A8A8A8]">{longDate(r.latest.date)} · {r.raceClass}</span>
          </span>
        </div>
      </div>
    </>
  );
}

function GoLiveScreen({ nav }: { nav: Nav }) {
  return (
    <>
      <BackBar nav={nav} title="Go Live" />
      <div className="flex flex-col gap-3 p-3.5">
        <div className="relative aspect-[3/4] overflow-hidden rounded-[18px] bg-black">
          <img src={STOCK_PHOTO} alt="" aria-hidden className="absolute inset-0 h-full w-full object-cover opacity-80" />
          <span aria-hidden className="absolute inset-0 bg-gradient-to-b from-black/40 via-transparent to-black/70" />
          <span className="absolute left-3 top-3 rounded-full bg-black/60 px-2 py-1 text-[10px] font-bold tracking-[0.8px] text-white">CAMERA PREVIEW</span>
          <div className="absolute inset-x-3 bottom-3 flex flex-col gap-0.5 text-white">
            <span className="font-heading font-bold uppercase tracking-[1px] text-[11px] text-[#E6E6E6]">Streaming {DEMO_RIDER.name} #{DEMO_RIDER.plate}</span>
            <span className="text-[12px] text-[#E6E6E6]">{DEMO_RIDER.followers} followers get a notification</span>
          </div>
        </div>
        <Pill onClick={() => nav.demo("In the app this starts the stream from your phone's camera.")}>Start streaming</Pill>
        <Takeaway>Portrait or landscape, and you can turn the phone mid-stream.</Takeaway>
      </div>
    </>
  );
}

function RockyScreen({ nav }: { nav: Nav }) {
  return (
    <>
      <BackBar nav={nav} title="Ask Rocky" />
      <div className="flex flex-col gap-2.5 p-3.5">
        <div className="ml-auto max-w-[85%] rounded-2xl rounded-br-md bg-[#B30000] px-3 py-2 text-[13px] text-white">
          I fade in the last two laps of a moto. What should I work on?
        </div>
        <div className="flex items-end gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#B30000] text-white"><Wrench size={13} aria-hidden /></span>
          <div className="max-w-[85%] rounded-2xl rounded-bl-md bg-[#2E2E2E] px-3 py-2 text-[13px] leading-snug text-white">
            Your lap times drop about 2 seconds after lap 4. Try two 15-minute motos at race pace each practice day, and loosen your grip down the straights to save your forearms.
          </div>
        </div>
        <p className="mt-2 text-center text-[11px] text-[#7A7A7A]">Rocky is the app's AI mechanic and riding coach.</p>
      </div>
    </>
  );
}

// ─── Phone ───────────────────────────────────────────────────────────────────

function StatusBar() {
  return (
    <div className="relative flex h-9 shrink-0 items-center justify-between px-6 text-[12px] font-semibold text-white" aria-hidden>
      <span>9:41</span>
      <span className="absolute left-1/2 top-2 h-[22px] w-[84px] -translate-x-1/2 rounded-full bg-black" />
      <span className="flex items-center gap-1">
        <span className="flex items-end gap-[2px]">{[4, 6, 8, 10].map(h => <span key={h} className="w-[3px] rounded-sm bg-white" style={{ height: h }} />)}</span>
        <span className="ml-1 inline-block h-[10px] w-5 rounded-[3px] border border-white/80 p-[1px]"><span className="block h-full w-3/4 rounded-[1px] bg-white" /></span>
      </span>
    </div>
  );
}

/** Scales the fixed-size phone down to fit narrow screens. */
function useFitScale(ref: React.RefObject<HTMLDivElement | null>) {
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setScale(Math.min(1, el.clientWidth / FRAME_W));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return scale;
}

export function DemoPhone() {
  const reduce = useReducedMotion();
  const [tab, setTab] = useState<Tab>("home");
  const [stack, setStack] = useState<Route[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const outerRef = useRef<HTMLDivElement>(null);
  const scale = useFitScale(outerRef);
  const toastTimer = useRef<number | undefined>(undefined);

  const nav: Nav = {
    push: useCallback((r: Route) => setStack(s => [...s, r]), []),
    back: useCallback(() => setStack(s => s.slice(0, -1)), []),
    tab: useCallback((t: Tab) => { setTab(t); setStack([]); }, []),
    demo: useCallback((msg: string) => {
      setToast(msg);
      window.clearTimeout(toastTimer.current);
      toastTimer.current = window.setTimeout(() => setToast(null), 2800);
    }, []),
  };
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  const top = stack[stack.length - 1];
  const screenKey = top ? `${stack.length}-${top.name}-${"id" in top ? top.id : ""}` : `tab-${tab}`;
  useEffect(() => { scrollRef.current?.scrollTo({ top: 0 }); }, [screenKey]);

  let screen: ReactNode;
  if (top) {
    switch (top.name) {
      case "event": screen = <EventScreen nav={nav} id={top.id} />; break;
      case "live": screen = <LiveScreen nav={nav} />; break;
      case "report": screen = <ReportScreen nav={nav} id={top.id} />; break;
      case "racer": screen = <RacerScreen nav={nav} id={top.id} />; break;
      case "golive": screen = <GoLiveScreen nav={nav} />; break;
      case "rocky": screen = <RockyScreen nav={nav} />; break;
    }
  } else {
    screen = {
      home: <HomeScreen nav={nav} />,
      races: <MyRacesScreen nav={nav} />,
      results: <ResultsScreen nav={nav} />,
      train: <TrainScreen nav={nav} />,
      profile: <ProfileScreen nav={nav} />,
    }[tab];
  }

  const slide = reduce ? {} : { initial: { opacity: 0.4, x: top ? 18 : 0 }, animate: { opacity: 1, x: 0 }, transition: { duration: 0.16 } };

  return (
    <div className="flex w-full min-w-0 max-w-[320px] flex-col items-center gap-3">
      {/* The frame is absolute so its fixed width doesn't widen the page column; the box sizes it. */}
      <div ref={outerRef} className="relative w-full" style={{ height: FRAME_H * scale }}>
        <div
          role="region"
          aria-label="Try the RM Roost rider app: an interactive demo with made-up riders and races"
          className="absolute left-0 top-0 origin-top-left rounded-[46px] bg-[#0a0a0a] shadow-[0_30px_60px_-20px_rgba(0,0,0,0.6)] ring-1 ring-white/15"
          style={{ width: FRAME_W, height: FRAME_H, padding: BEZEL, transform: scale < 1 ? `scale(${scale})` : undefined }}
        >
          <div className="relative flex h-full flex-col overflow-hidden rounded-[36px] bg-[#161616] font-sans text-white" style={{ width: SCREEN_W }}>
            <StatusBar />
            <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {/* Swap at once and slide the new screen in: waiting on an exit animation made taps feel laggy. */}
              <motion.div key={screenKey} {...slide}>{screen}</motion.div>
            </div>

            <AnimatePresence>
              {toast && (
                <motion.div
                  role="status"
                  initial={reduce ? false : { opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  className="absolute inset-x-3 bottom-[74px] z-10 rounded-xl border border-[#3A3A3A] bg-[#0f0f0f]/95 px-3 py-2.5 text-center text-[12px] leading-snug text-white shadow-lg"
                >
                  <span className="font-bold">Demo</span> · {toast}
                </motion.div>
              )}
            </AnimatePresence>

            <nav aria-label="App tabs" className="grid shrink-0 grid-cols-5 border-t border-[#2E2E2E] bg-[#121212] px-1 pb-4 pt-1.5">
              {TABS.map(t => {
                const on = tab === t.key && !top;
                const active = tab === t.key;
                return (
                  <button
                    key={t.key}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => nav.tab(t.key)}
                    className={`flex flex-col items-center gap-0.5 rounded-md py-0.5 font-heading font-bold uppercase tracking-[0.4px] text-[9.5px] leading-tight transition-colors ${active ? "text-white" : "text-white/45 hover:text-white/75"}`}
                  >
                    <span className={`h-[3px] w-5 rounded-full ${active ? "bg-[#B30000]" : "bg-transparent"}`} />
                    <t.icon size={19} strokeWidth={on || active ? 2.2 : 1.8} aria-hidden />
                    {t.label}
                  </button>
                );
              })}
            </nav>
          </div>
        </div>
      </div>
      <p className="text-center text-[12.5px] text-white/60">Tap around. Demo riders and races, not real results.</p>
    </div>
  );
}
