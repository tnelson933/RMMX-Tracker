import { useBottomSpace } from "@/hooks/useBottomSpace";
import { fmtStartTime } from "@/lib/clock";
import { useAndroidBack } from "@/hooks/useAndroidBack";
import { PressableScale } from "@/components/PressableScale";
import { localDateString } from "@/lib/format";
import { toStateCode } from "@/lib/usStates";
import { Feather } from "@expo/vector-icons";
import { useLocalSearchParams, useRouter } from "expo-router";
import * as Location from "expo-location";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useColors } from "@/hooks/useColors";
import { useVisibleInterval } from "@/hooks/useVisibleInterval";
import { useRiderAuth } from "@/context/AuthContext";
import { BrandBar } from "@/components/BrandBar";
import {
  EventDetailScreen,
  EventHistory,
  EventsListScreen,
  fmtDateShared as fmtDate,
  fmtLap,
  PointsScreen,
  SeriesStandingsScreen,
  ViewState,
  bestSeriesEntry,
  type RiderSeriesEntry,
} from "@/components/RaceSubScreens";
import { NoProfileLinked } from "@/components/NoProfileLinked";
import { SeasonView } from "@/components/SeasonView";
import { EmptyState } from "@/components/EmptyState";
import { PositionBadge, StatTile } from "@/components/RaceStats";
import { CardListSkeleton } from "@/components/Skeleton";
import { haptics } from "@/lib/haptics";
import { EventCard, ResultCard } from "@/components/RaceCards";
import { placeLabel } from "@/lib/format";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}


// ─── Types ────────────────────────────────────────────────────────────────────

interface FamilyGate      { gate: number; riderId: number; riderName: string }
interface LineupEntry     { gate: number; riderId: number; riderName: string; bibNumber: string | null; isFamilyMember: boolean }
interface PracticeLap     { riderId: number; lapNumber: number; lapTimeMs: number | null }
interface PracticeLeaderEntry { rank: number; riderId: number | null; riderName: string; bestLapMs: number; isMe: boolean }

interface ScheduleMoto {
  motoId: number;
  motoNumber: number;
  name: string;
  type: string;
  raceClass: string | null;
  status: string;
  lapCount: number | null;
  scheduledTime: string | null;
  startedAt: string | null;
  completedAt: string | null;
  isAnyFamilyMemberInMoto: boolean;
  familyGates: FamilyGate[];
  lineup: LineupEntry[];
  practiceLaps?: PracticeLap[];
  practiceLeaderboard?: PracticeLeaderEntry[];
}

interface ScheduleEvent {
  eventId: number;
  eventName: string;
  eventDate: string | null;
  eventEndDate?: string | null;
  eventState: string | null;
  eventLocation: string | null;
  status: string;
  raceStyle: string;
  classStartTimes: Record<string, string | null>;
  registrations: { riderId: number; riderName: string; raceClass: string | null }[];
  motos: ScheduleMoto[];
}

type FilterTab = "today" | "upcoming" | "near_me" | "season" | "history";

interface PublicEvent {
  eventId: number;
  name: string;
  state: string;
  date: string;
  endDate: string | null;
  location: string | null;
  trackName: string | null;
  status: string;
  clubName: string;
  /** Riders can register now (race day included, until 11:59 PM on the last day). */
  registrationOpenNow?: boolean;
}

/** Older servers don't send registrationOpenNow: fall back to the status. */
const takesEntries = (e: PublicEvent) => e.registrationOpenNow ?? e.status === "registration_open";

const FILTER_TABS: { key: FilterTab; label: string; icon: string }[] = [
  { key: "today",    label: "Today",    icon: "zap"      },
  { key: "upcoming", label: "Upcoming", icon: "calendar" },
  { key: "near_me",  label: "Near Me",  icon: "map-pin"  },
  { key: "season",   label: "Season",   icon: "trending-up" },
  { key: "history",  label: "History",  icon: "award"    },
];

// ─── Shared chip helpers ──────────────────────────────────────────────────────

function chipFor(status: string): { label: string; color: string } {
  const map: Record<string, { label: string; color: string }> = {
    in_progress: { label: "LIVE",     color: "#B30000" }, // drawn as a solid brand-red pill
    completed:   { label: "DONE",     color: "#22c55e" },
    scheduled:   { label: "UPCOMING", color: "#6b7280" },
  };
  return map[status] ?? { label: status.replace(/_/g, " ").toUpperCase(), color: "#6b7280" };
}

// ─── Schedule moto card ───────────────────────────────────────────────────────

function ScheduleMotoCard({
  moto,
  colors,
  isEnduro,
  raceStyle,
}: {
  moto: ScheduleMoto;
  colors: ReturnType<typeof useColors>;
  isEnduro?: boolean;
  raceStyle?: string | null;
}) {
  const mine   = moto.isAnyFamilyMemberInMoto;
  const live   = moto.status === "in_progress";
  const isPrac = moto.type === "practice";
  const chip   = chipFor(moto.status);

  const badgeBg = live ? colors.primaryTint : mine ? colors.primary + "18" : colors.muted;
  const badgeFg = live ? colors.primaryText   : mine ? colors.primary        : colors.mutedForeground;

  const eligiblePracticeLaps = isPrac
    ? (moto.practiceLaps ?? []).filter(l =>
        (raceStyle !== "motocross" || l.lapNumber > 1) && (l.lapTimeMs ?? 0) > 0
      )
    : [];
  const myBestLap = eligiblePracticeLaps.length > 0
    ? Math.min(...eligiblePracticeLaps.map(l => l.lapTimeMs!))
    : null;
  const myRank = moto.practiceLeaderboard?.find(e => e.isMe)?.rank ?? null;

  return (
    <View style={{
      marginHorizontal: 16, marginBottom: 6, borderRadius: 10,
      backgroundColor: colors.card,
      borderWidth: live ? 1.5 : (mine ? 1.5 : 1),
      borderColor: live ? colors.primary : (mine ? colors.primary : colors.border),
      padding: 12,
      flexDirection: "row", alignItems: "center", gap: 10,
    }}>
      <View style={{ width: 44, height: 44, borderRadius: 10, backgroundColor: badgeBg, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ fontSize: 11, fontWeight: "700", color: badgeFg, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.3 }}>
          {isPrac ? "PRAC" : isEnduro ? "TEST" : "RACE"}
        </Text>
        <Text style={{ fontSize: 16, fontWeight: "800", color: badgeFg, fontFamily: "Roboto_700Bold", lineHeight: 18 }}>
          #{moto.motoNumber}
        </Text>
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground, fontFamily: "Roboto_600SemiBold" }}>{moto.name}</Text>
        {moto.raceClass && (
          <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginTop: 1 }}>{moto.raceClass}</Text>
        )}
        {!isPrac && !isEnduro && moto.familyGates.length > 0 && (
          <View style={{ marginTop: 3, gap: 1 }}>
            {moto.familyGates.map(g => (
              <Text key={g.gate} style={{ fontSize: 12, fontFamily: "Roboto_600SemiBold", color: live ? colors.primaryText : colors.primaryText }}>
                Gate #{g.gate}{moto.familyGates.length > 1 ? ` · ${g.riderName}` : ""}
              </Text>
            ))}
          </View>
        )}
        {!isPrac && !isEnduro && mine && moto.familyGates.length === 0 && moto.status === "scheduled" && (
          <Text style={{ fontSize: 12, color: colors.primaryText, fontFamily: "Roboto_500Medium", marginTop: 2 }}>Gate draw pending</Text>
        )}
        {mine && isEnduro && (
          <Text style={{ fontSize: 12, fontFamily: "Roboto_600SemiBold", color: live ? colors.primaryText : colors.primaryText, marginTop: 2 }}>
            Your test
          </Text>
        )}
        {isPrac && mine && (myBestLap != null || myRank != null) && (
          <View style={{ flexDirection: "row", gap: 10, marginTop: 3 }}>
            {myBestLap != null && (
              <Text style={{ fontSize: 12, fontFamily: "Roboto_500Medium", color: colors.mutedForeground }}>
                Best: <Text style={{ fontVariant: ["tabular-nums"], color: colors.primaryText, fontFamily: "Roboto_700Bold" }}>{fmtLap(myBestLap)}</Text>
              </Text>
            )}
            {myRank != null && (
              <Text style={{ fontSize: 12, fontFamily: "Roboto_500Medium", color: colors.mutedForeground }}>
                Rank: <Text style={{ color: colors.foreground, fontFamily: "Roboto_700Bold" }}>P{myRank}</Text>/{moto.practiceLeaderboard?.length}
              </Text>
            )}
          </View>
        )}
        {moto.scheduledTime && moto.status === "scheduled" && (
          <Text style={{ fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginTop: 2 }}>{fmtStartTime(moto.scheduledTime)}</Text>
        )}
      </View>
      <View style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 20, backgroundColor: live ? colors.primary : chip.color + "22" }}>
        <Text style={{ fontSize: 10, fontWeight: "700", fontFamily: "Roboto_700Bold", color: live ? colors.primaryForeground : chip.color }}>
          {chip.label}
        </Text>
      </View>
    </View>
  );
}

// ─── Race day section ─────────────────────────────────────────────────────────

function RaceDaySection({ event, colors }: { event: ScheduleEvent; colors: ReturnType<typeof useColors> }) {
  const isEnduro   = event.raceStyle === "enduro";
  const myClasses  = [...new Set(event.registrations.map(r => r.raceClass).filter(Boolean))];
  const myRiders   = [...new Set(event.registrations.map(r => r.riderName))];
  const raceMotos  = event.motos.filter(m => m.type !== "practice");
  const scheduled  = raceMotos.filter(m => m.status === "scheduled");
  const nextMyMoto = scheduled.find(m => m.isAnyFamilyMemberInMoto) ?? null;
  const racesAway  = nextMyMoto ? scheduled.findIndex(m => m.motoId === nextMyMoto.motoId) : -1;
  const inProgress = raceMotos.find(m => m.status === "in_progress") ?? null;

  // Enduro: per-class start times for registered classes that have a configured time
  const enduroStartTimes = isEnduro
    ? event.registrations
        .filter(r => r.raceClass && (event.classStartTimes[r.raceClass] ?? null))
        .map(r => ({ riderName: r.riderName, raceClass: r.raceClass!, startTime: event.classStartTimes[r.raceClass!]! }))
    : [];

  return (
    <>
      <View style={{ marginHorizontal: 16, marginBottom: 8, borderRadius: 12, overflow: "hidden", borderWidth: 1.5, borderColor: colors.primary + "88", backgroundColor: colors.card }}>
        <View style={{ padding: 14, backgroundColor: colors.primaryTint }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", marginBottom: 8 }}>
            <View style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 20, backgroundColor: colors.primary, flexDirection: "row", alignItems: "center", gap: 4 }}>
              <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: "#fff" }} />
              <Text style={{ fontSize: 10, fontWeight: "700", color: "#fff", fontFamily: "Roboto_700Bold", letterSpacing: 0.5 }}>RACE DAY</Text>
            </View>
          </View>
          <Text style={{ fontSize: 16, fontWeight: "800", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>{event.eventName}</Text>
          <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginTop: 2 }}>
            {placeLabel(event.eventLocation, event.eventState)}
            {event.eventDate ? `  ·  ${fmtDate(event.eventDate)}` : ""}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
            {myRiders.map(name => (
              <View key={name} style={{ flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: colors.primary + "18", paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 }}>
                <Feather name="user" size={10} color={colors.primaryText} />
                <Text style={{ fontSize: 12, fontWeight: "600", color: colors.primaryText, fontFamily: "Roboto_600SemiBold" }}>{name}</Text>
              </View>
            ))}
            {myClasses.map(cls => (
              <View key={cls} style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, backgroundColor: colors.muted }}>
                <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_500Medium" }}>{cls}</Text>
              </View>
            ))}
          </View>
        </View>
        {inProgress && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, paddingVertical: 10, backgroundColor: colors.primaryTint, borderTopWidth: 1, borderTopColor: colors.primary + "66" }}>
            <Feather name="radio" size={13} color={colors.primaryText} />
            <Text style={{ fontSize: 12, fontWeight: "700", color: colors.primaryText, fontFamily: "Roboto_700Bold", flex: 1 }}>
              NOW: Race #{inProgress.motoNumber} · {inProgress.name}
            </Text>
          </View>
        )}
        {!isEnduro && nextMyMoto && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, paddingVertical: 10, backgroundColor: colors.primaryTint, borderTopWidth: 1, borderTopColor: colors.primary + "55" }}>
            <Feather name="alert-circle" size={13} color={colors.primaryText} />
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 12, fontWeight: "700", color: colors.primaryText, fontFamily: "Roboto_700Bold" }}>
                {racesAway === 0 ? `YOU'RE ON DECK — Race #${nextMyMoto.motoNumber}` : `UP NEXT — Race #${nextMyMoto.motoNumber}`}
                {nextMyMoto.familyGates.length > 0 ? `  ·  Gate #${nextMyMoto.familyGates.map(g => g.gate).join(", #")}` : ""}
              </Text>
              {racesAway > 0 && (
                <Text style={{ fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginTop: 1 }}>
                  {racesAway} {racesAway === 1 ? "race" : "races"} until you're up
                </Text>
              )}
            </View>
          </View>
        )}
        {isEnduro && enduroStartTimes.length > 0 && (
          <View style={{ paddingHorizontal: 14, paddingVertical: 10, backgroundColor: colors.primaryTint, borderTopWidth: 1, borderTopColor: colors.primary + "55" }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 6 }}>
              <Feather name="clock" size={13} color={colors.primaryText} />
              <Text style={{ fontSize: 13, fontWeight: "700", color: colors.primaryText, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.5 }}>
                Test Class Schedule
              </Text>
            </View>
            {enduroStartTimes.map(cs => (
              <View key={`${cs.riderName}-${cs.raceClass}`} style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 2 }}>
                <Text style={{ fontSize: 12, color: colors.foreground, fontFamily: "Roboto_500Medium" }}>{cs.raceClass}</Text>
                <Text style={{ fontSize: 13, fontWeight: "700", color: colors.primaryText, fontFamily: "Roboto_700Bold" }}>{fmtStartTime(cs.startTime)}</Text>
              </View>
            ))}
          </View>
        )}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 16, paddingTop: 4, paddingBottom: 8 }}>
        <Feather name="list" size={13} color={colors.mutedForeground} />
        <Text style={{ fontSize: 13, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.8 }}>Race Schedule</Text>
        {scheduled.length > 0 && (
          <Text style={{ marginLeft: "auto", fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>
            {scheduled.length} remaining
          </Text>
        )}
      </View>
      {event.motos.length === 0 ? (
        <View style={{ alignItems: "center", paddingTop: 24, paddingHorizontal: 32, gap: 6 }}>
          <Feather name="clock" size={28} color={colors.mutedForeground} />
          <Text style={{ fontSize: 14, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", textAlign: "center" }}>
            Schedule not yet posted — pull to refresh.
          </Text>
        </View>
      ) : (
        event.motos.map(moto => (
          <ScheduleMotoCard
            key={moto.motoId}
            moto={moto}
            colors={colors}
            isEnduro={isEnduro}
            raceStyle={event.raceStyle}
          />
        ))
      )}
    </>
  );
}

// ─── Upcoming card ────────────────────────────────────────────────────────────

function UpcomingCard({ event, colors, isRegistered }: { event: PublicEvent; colors: ReturnType<typeof useColors>; isRegistered?: boolean }) {
  const router = useRouter();
  return (
    <EventCard
      title={event.name}
      dateIso={event.date}
      place={placeLabel(event.location, event.state) || null}
      club={event.clubName}
      status={takesEntries(event) ? "open" : null}
      registered={isRegistered}
      onPress={() => router.push(`/event/${event.eventId}` as any)}
    />
  );
}

// ─── History card (in History tab) ───────────────────────────────────────────

function HistoryCard({ event, colors, onPress }: { event: EventHistory; colors: ReturnType<typeof useColors>; onPress: () => void }) {
  return (
    <ResultCard
      position={event.bestPosition}
      kicker={event.riderName}
      title={event.eventName}
      dateIso={event.eventDate}
      raceClass={event.raceClass}
      place={event.eventLocation ?? event.eventState}
      points={event.totalPoints}
      onPress={onPress}
      footer={
        <>
          {event.motos.map(moto => (
            <View key={moto.motoId} style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 16, paddingVertical: 9, borderTopWidth: 1, borderTopColor: colors.border }}>
              <Text style={{ flex: 1, fontSize: 13, color: colors.foreground, fontFamily: "Roboto_500Medium" }}>{moto.motoName}</Text>
              {moto.totalTime && <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginRight: 8 }}>{moto.totalTime}</Text>}
              {moto.points != null && moto.points > 0 && <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginRight: 8 }}>{moto.points}pts</Text>}
              <PositionBadge position={moto.position} dnf={moto.dnf} dns={moto.dns} size="sm" />
            </View>
          ))}
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 4, paddingHorizontal: 16, paddingVertical: 9, borderTopWidth: 1, borderTopColor: colors.border }}>
            <Feather name="clock" size={11} color={colors.primaryText} />
            <Text style={{ fontSize: 11, color: colors.foreground, fontFamily: "Roboto_600SemiBold" }}>Lap times</Text>
            <Feather name="chevron-right" size={12} color={colors.mutedForeground} />
          </View>
        </>
      }
    />
  );
}

// ─── Main screen ──────────────────────────────────────────────────────────────

export default function MyRacesScreen() {
  const colors  = useColors();
  const insets  = useSafeAreaInsets();
  const bottomSpace = useBottomSpace();
  const router  = useRouter();
  const { isAuthenticated, isLoading: authLoading, activeProfiles, riderFetch } = useRiderAuth();

  const [activeFilter, setActiveFilter]     = useState<FilterTab>("today");
  // Other screens deep-link a tab, e.g. Home's "Find a race" opens Near Me
  const { filter: filterParam } = useLocalSearchParams<{ filter?: string }>();
  useEffect(() => {
    if (filterParam === "today" || filterParam === "upcoming" || filterParam === "near_me" || filterParam === "season" || filterParam === "history") {
      setActiveFilter(filterParam);
      // Used once: clear it so the same link works again after the rider picks another tab.
      router.setParams({ filter: undefined } as never);
    }
  }, [filterParam]);
  const [schedule, setSchedule]             = useState<{ familyRiderIds: number[]; events: ScheduleEvent[] } | null>(null);
  const [publicEvents, setPublicEvents]     = useState<PublicEvent[]>([]);
  const [history, setHistory]               = useState<EventHistory[]>([]);
  // A rider to load for: the first frame is the skeleton, never "No racing today".
  const [loading, setLoading]               = useState(() => activeProfiles.length > 0);
  const [refreshing, setRefreshing]         = useState(false);
  const [error, setError]                   = useState<string | null>(null);
  const [nearMeState, setNearMeState]       = useState<string | null>(null);
  const [showAllOpen, setShowAllOpen]       = useState(false);
  const [locationLoading, setLocationLoading] = useState(false);

  // View stack for stat-box drill-down
  const [viewStack, setViewStack] = useState<ViewState[]>([]);
  const currentView = viewStack.length > 0 ? viewStack[viewStack.length - 1] : null;

  const pushView = useCallback((v: ViewState) => setViewStack(prev => [...prev, v]), []);
  const popView  = useCallback(() => setViewStack(prev => prev.slice(0, -1)), []);
  useAndroidBack(viewStack.length > 0, popView);

  const primaryProfile = activeProfiles[0] ?? null;
  const isMultiProfile = activeProfiles.length > 1;

  // Aggregated stats across all active profiles
  const combinedEventsRaced = activeProfiles.reduce((n, p) => n + p.eventsRaced, 0);
  const combinedTotalPoints = activeProfiles.reduce((n, p) => n + p.totalPoints, 0);
  const combinedBestPosition = activeProfiles.reduce<number | null>((best, p) => {
    if (p.bestPosition == null) return best;
    if (best == null) return p.bestPosition;
    return Math.min(best, p.bestPosition);
  }, null);

  // Stable key for the set of active profiles — drives data reload
  const activeProfileKey = activeProfiles.map(p => p.id).join(",");

  // The series the rider ranks highest in (points and place on the tiles).
  // A rider can race several events and series, so one grand total means little.
  const [bestSeries, setBestSeries] = useState<RiderSeriesEntry | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!isAuthenticated || !activeProfileKey) { setBestSeries(null); return; }
    const ids = activeProfileKey.split(",").map(Number);
    riderFetch("/api/rider/series")
      .then(r => (r.ok ? r.json() : []))
      .then((d: RiderSeriesEntry[]) => { if (!cancelled) setBestSeries(bestSeriesEntry(Array.isArray(d) ? d : [], ids)); })
      .catch(() => { if (!cancelled) setBestSeries(null); });
    return () => { cancelled = true; };
  }, [riderFetch, isAuthenticated, activeProfileKey, history.length]);

  // Lightweight schedule-only refresh — used for background polling during race day
  // Only the newest request may fill the screen (switching riders, polling).
  const loadSeq = useRef(0);
  const loadScheduleOnly = useCallback(async () => {
    if (!primaryProfile) return;
    const seq = loadSeq.current;
    try {
      const res = await riderFetch(`/api/rider/profiles/${primaryProfile.id}/schedule`);
      if (!res.ok) return;
      const sched = await res.json();
      if (seq === loadSeq.current) setSchedule(sched);
    } catch { /* silently ignore polling errors */ }
  }, [activeProfileKey, riderFetch]);

  const loadAll = useCallback(async () => {
    if (!primaryProfile) return;
    const seq = ++loadSeq.current;
    setError(null);
    setLoading(true);
    try {
      // Schedule uses first active profile (server returns all family riders already)
      // History fetched per active profile so multi-rider results are shown separately
      const requests: Promise<Response>[] = [
        riderFetch(`/api/rider/profiles/${primaryProfile.id}/schedule`),
        riderFetch(`/api/public/upcoming`),
        ...activeProfiles.map(p => riderFetch(`/api/rider/profiles/${p.id}/history`)),
      ];
      const [schedRes, pubRes, ...histResponses] = await Promise.all(requests);
      if (seq !== loadSeq.current) return;

      const sched = schedRes.ok ? await schedRes.json() : null;
      const pub = pubRes.ok ? await pubRes.json() : null;
      if (seq !== loadSeq.current) return;
      if (sched) setSchedule(sched);
      if (pub) setPublicEvents(pub);
      else if (!sched) setError("Check your connection, then try again.");

      const allHistory: EventHistory[] = [];
      for (let i = 0; i < histResponses.length; i++) {
        if (!histResponses[i].ok) continue;
        const h = await histResponses[i].json();
        const prof = activeProfiles[i];
        const riderName = prof ? `${prof.firstName} ${prof.lastName}` : "";
        for (const event of (h.history ?? [])) {
          allHistory.push(isMultiProfile ? { ...event, riderName } : event);
        }
      }
      if (seq !== loadSeq.current) return;
      // A failed answer keeps what's already on screen instead of showing "no races".
      if (histResponses.every(r => r.ok)) {
        // Sort newest first
        allHistory.sort((a, b) => new Date(b.eventDate).getTime() - new Date(a.eventDate).getTime());
        setHistory(allHistory);
      }
      if (!schedRes.ok || !histResponses.every(r => r.ok)) {
        setError("Couldn't load your racing data. Pull to refresh.");
      }
    } catch {
      if (seq === loadSeq.current) setError("Couldn't load your racing data. Pull to refresh.");
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [activeProfileKey, riderFetch]);

  // Another rider (or another account) was picked: drop what the last one showed.
  useEffect(() => {
    loadSeq.current++;
    setSchedule(null);
    setHistory([]);
    setError(null);
    setViewStack([]);
    if (isAuthenticated && primaryProfile) void loadAll();
  }, [isAuthenticated, activeProfileKey]);

  // Poll schedule every 15 s while there are live race-day events
  const hasLiveRaceDay = (schedule?.events ?? []).some(e => e.status === "race_day");
  useVisibleInterval(loadScheduleOnly, 15_000, hasLiveRaceDay && !!primaryProfile);

  useEffect(() => {
    if (activeFilter !== "near_me" || nearMeState) return;
    (async () => {
      setLocationLoading(true);
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== "granted") { setLocationLoading(false); return; }
        // A GPS fix can take forever indoors; fall back to every open race instead of spinning.
        const withTimeout = <T,>(p: Promise<T>, ms: number) =>
          Promise.race([p, new Promise<null>(resolve => setTimeout(() => resolve(null), ms))]);
        const loc = (await Location.getLastKnownPositionAsync({ maxAge: 30 * 60_000 }))
          ?? (await withTimeout(Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }), 10_000));
        if (!loc) return;
        const places = await withTimeout(
          Location.reverseGeocodeAsync({ latitude: loc.coords.latitude, longitude: loc.coords.longitude }), 8_000);
        const code = toStateCode(places?.[0]?.region);
        if (code) setNearMeState(code);
      } catch { /* fall back to all open races */ }
      finally { setLocationLoading(false); }
    })();
  }, [activeFilter]);

  const onRefresh = useCallback(async () => {
    haptics.selection();
    setRefreshing(true);
    await loadAll();
    setRefreshing(false);
  }, [loadAll]);

  const todayStr = localDateString();
  const raceDay  = schedule?.events.filter(e => {
    if (e.status !== "race_day") return false;
    const dateStr = e.eventDate ? String(e.eventDate).substring(0, 10) : "";
    const endStr  = e.eventEndDate ? String(e.eventEndDate).substring(0, 10) : dateStr;
    return endStr >= todayStr;
  }) ?? [];
  const registeredEventIds = new Set(schedule?.events.map(e => e.eventId) ?? []);
  const allOpenEvents = publicEvents.filter(takesEntries);
  // Races the rider is entered in that haven't happened yet, whether or not
  // registration is still open (it usually closes days before the race).
  const raceDayIds = new Set(raceDay.map(e => e.eventId));
  const publicById = new Map(publicEvents.map(e => [e.eventId, e]));
  const upcoming: PublicEvent[] = (schedule?.events ?? [])
    .filter(e => {
      if (raceDayIds.has(e.eventId) || e.status === "completed" || e.status === "draft") return false;
      const dateStr = e.eventDate ? String(e.eventDate).substring(0, 10) : "";
      const endStr  = e.eventEndDate ? String(e.eventEndDate).substring(0, 10) : dateStr;
      return !!dateStr && endStr >= todayStr;
    })
    .map(e => publicById.get(e.eventId) ?? {
      eventId: e.eventId,
      name: e.eventName,
      state: e.eventState ?? "",
      date: e.eventDate ?? "",
      endDate: e.eventEndDate ?? null,
      location: e.eventLocation,
      trackName: null,
      status: e.status,
      clubName: "",
    })
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const nearMeEvents = nearMeState && !showAllOpen ? allOpenEvents.filter(e => toStateCode(e.state) === nearMeState) : allOpenEvents;

  const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    header:    { paddingTop: insets.top + 16, paddingHorizontal: 20, paddingBottom: 16, backgroundColor: colors.card, borderBottomWidth: 1, borderBottomColor: colors.border },
    statsRow:  { flexDirection: "row", gap: 10, marginTop: 12 },
    filterBar: { flexDirection: "row", paddingHorizontal: 10, paddingVertical: 8, gap: 6, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.card },
    footer:    { height: bottomSpace },
  });

  if (authLoading) {
    return <View style={[styles.container, { flex: 1, alignItems: "center", justifyContent: "center" }]}><ActivityIndicator color={colors.primaryText} /></View>;
  }

  if (!isAuthenticated) {
    return (
      <View style={[styles.container, { flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 8 }]}>
        <Feather name="award" size={48} color={colors.mutedForeground} />
        <Text style={{ fontSize: 18, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold", textAlign: "center" }}>Your racing lives here</Text>
        <Text style={{ fontSize: 14, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", textAlign: "center", lineHeight: 20 }}>
          Sign in to see your race schedule, practice laps, and results.
        </Text>
        <PressableScale style={{ marginTop: 12, backgroundColor: colors.primary, paddingHorizontal: 28, paddingVertical: 12, borderRadius: 10 }} onPress={() => router.push("/(tabs)/profile")}>
          <Text style={{ color: "#fff", fontSize: 15, fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Sign In</Text>
        </PressableScale>
      </View>
    );
  }

  if (!primaryProfile) {
    return <NoProfileLinked />;
  }

  // ── Stat box tap handlers ──────────────────────────────────────────────────

  function handleTapEvents() {
    pushView({ type: "events" });
  }

  function handleTapPoints() {
    pushView({ type: "points" });
  }

  function handleTapBestFinish() {
    // Find the event where any active rider achieved their combined best position
    const bestPos = combinedBestPosition;
    if (bestPos == null || history.length === 0) {
      pushView({ type: "events" }); // fallback to list
      return;
    }
    const sorted = [...history].sort((a, b) => {
      const aDate = new Date(a.eventDate ?? 0).getTime();
      const bDate = new Date(b.eventDate ?? 0).getTime();
      return bDate - aDate; // most recent first
    });
    const best = sorted.find(e => e.bestPosition === bestPos);
    if (best) pushView({ type: "event_detail", event: best });
    else      pushView({ type: "events" });
  }

  // ── Sub-screen rendering ───────────────────────────────────────────────────

  if (currentView) {
    if (currentView.type === "events") {
      return (
        <View style={styles.container}>
          <EventsListScreen
            events={history}
            onSelectEvent={ev => pushView({ type: "event_detail", event: ev })}
            onBack={popView}
            colors={colors}
            insets={insets}
          />
        </View>
      );
    }

    if (currentView.type === "event_detail") {
      return (
        <View style={styles.container}>
          <EventDetailScreen
            event={currentView.event}
            onBack={popView}
            colors={colors}
            insets={insets}
          />
        </View>
      );
    }

    if (currentView.type === "points") {
      return (
        <View style={styles.container}>
          <PointsScreen
            events={history}
            totalPoints={combinedTotalPoints}
            onBack={popView}
            pushView={pushView}
            riderFetch={riderFetch}
            riderIds={activeProfiles.map(p => p.id)}
            colors={colors}
            insets={insets}
          />
        </View>
      );
    }

    if (currentView.type === "series_standings") {
      return (
        <View style={styles.container}>
          <SeriesStandingsScreen
            seriesId={currentView.seriesId}
            seriesName={currentView.seriesName}
            riderClass={currentView.riderClass}
            riderPosition={currentView.riderPosition}
            riderPoints={currentView.riderPoints}
            riderIds={currentView.riderIds}
            entry={currentView.entry}
            onBack={popView}
            colors={colors}
            insets={insets}
            riderFetch={riderFetch}
          />
        </View>
      );
    }
  }

  // ── Main screen ─────────────────────────────────────────────────────────────

  function renderContent() {
    // First load only: a reload with races already on screen keeps them (no skeleton flash).
    if (loading && !refreshing && schedule === null) {
      return <CardListSkeleton kind="event" count={4} style={{ paddingTop: 16 }} />;
    }
    if (error) {
      return <EmptyState icon="alert-circle" title="Couldn't load your races" message={error} primary={{ label: "Try again", icon: "refresh-cw", onPress: onRefresh }} />;
    }
    switch (activeFilter) {
      case "today":
        return raceDay.length > 0 ? (
          <><View style={{ height: 12 }} />{raceDay.map(e => <RaceDaySection key={e.eventId} event={e} colors={colors} />)}</>
        ) : (
          <EmptyState
            icon="zap"
            title="No racing today"
            message="Nothing on the gate today. See what's coming up, or find your next race."
            primary={{ label: "Find a race", onPress: () => setActiveFilter("near_me") }}
            secondary={{ label: "See upcoming", onPress: () => setActiveFilter("upcoming") }}
          />
        );

      case "upcoming":
        return upcoming.length > 0 ? (
          <>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginHorizontal: 16, marginTop: 20, marginBottom: 8 }}>
              <Feather name="calendar" size={13} color={colors.primaryText} />
              <Text style={{ fontSize: 13, fontWeight: "700", color: colors.primaryText, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 1 }}>Upcoming Events</Text>
            </View>
            {upcoming.map(e => <UpcomingCard key={e.eventId} event={e} colors={colors} isRegistered={registeredEventIds.has(e.eventId)} />)}
          </>
        ) : (
          <EmptyState
            icon="calendar"
            title="Calendar's wide open"
            message="You're not entered in any upcoming races. Find one near you and get registered."
            primary={{ label: "Find a race near me", icon: "map-pin", onPress: () => setActiveFilter("near_me") }}
          />
        );

      case "near_me":
        if (locationLoading) {
          return <View style={{ marginTop: 60, alignItems: "center", gap: 12 }}>
            <ActivityIndicator color={colors.primaryText} />
            <Text style={{ fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>Finding your location…</Text>
          </View>;
        }
        return nearMeEvents.length > 0 ? (
          <>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginHorizontal: 16, marginTop: 20, marginBottom: 8 }}>
              <Feather name="map-pin" size={13} color={colors.primaryText} />
              <Text style={{ fontSize: 13, fontWeight: "700", color: colors.primaryText, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 1 }}>
                {!showAllOpen && nearMeState ? `Open in ${nearMeState}` : "All open races"}
              </Text>
            </View>
            {nearMeEvents.map(e => <UpcomingCard key={e.eventId} event={e} colors={colors} isRegistered={registeredEventIds.has(e.eventId)} />)}
          </>
        ) : (
          <EmptyState
            icon="map-pin"
            title={nearMeState ? `No open races in ${nearMeState}` : "No open races right now"}
            message="Nothing's open for registration around you right now. Browse every race, or check back soon."
            primary={allOpenEvents.length > 0
              ? { label: "Show all open races", icon: "flag", onPress: () => setShowAllOpen(true) }
              : { label: "Browse results", icon: "flag", onPress: () => router.push("/(tabs)/results" as any) }}
            secondary={{ label: "Refresh", onPress: onRefresh }}
          />
        );

      case "season":
        return history.length > 0 ? (
          <SeasonView
            history={history}
            profiles={activeProfiles}
            riderFetch={riderFetch}
            onOpenEvent={ev => pushView({ type: "event_detail", event: ev })}
            onOpenSeries={(s, riderId) => pushView({
              type: "series_standings",
              seriesId: s.seriesId,
              seriesName: s.seriesName,
              riderClass: s.raceClass,
              riderPosition: s.position,
              riderPoints: s.totalPoints,
              riderIds: [riderId],
              entry: s,
            })}
          />
        ) : (
          <EmptyState
            icon="trending-up"
            title="Your season starts at the gate"
            message="Race once and your finishes, points and pace trends show up here."
            primary={{ label: "Find a race", onPress: () => setActiveFilter("near_me") }}
          />
        );

      case "history":
        return history.length > 0 ? (
          <>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginHorizontal: 16, marginTop: 20, marginBottom: 8 }}>
              <Feather name="award" size={13} color={colors.primaryText} />
              <Text style={{ fontSize: 13, fontWeight: "700", color: colors.primaryText, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 1 }}>Race History</Text>
            </View>
            {history.map(e => (
              <HistoryCard
                key={`${e.eventId}-${e.raceClass}-${e.riderName ?? ""}`}
                event={e}
                colors={colors}
                onPress={() => pushView({ type: "event_detail", event: e })}
              />
            ))}
          </>
        ) : (
          <EmptyState
            icon="award"
            title="Your story starts here"
            message="Results from every race you run land here: finishes, laps and points."
            primary={{ label: "Find a race", onPress: () => setActiveFilter("near_me") }}
          />
        );
    }
  }

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <BrandBar />
        <Text style={{ fontSize: 26, fontWeight: "800", color: colors.foreground, fontFamily: "Barlow_800ExtraBold", letterSpacing: 1, textTransform: "uppercase" }}>
          My Racing
        </Text>

        {/* Tappable stat tiles */}
        <View style={styles.statsRow}>
          <StatTile value={combinedEventsRaced} label="Events" onPress={handleTapEvents} />
          {bestSeries ? (
            <>
              <StatTile value={bestSeries.totalPoints} label={bestSeries.lowerIsBetter ? "Series Score" : "Series Pts"} onPress={handleTapPoints} highlight />
              <StatTile value={`P${bestSeries.position}`} label="In Series" onPress={handleTapPoints} />
            </>
          ) : (
            <>
              <StatTile value={combinedTotalPoints} label="Points" onPress={handleTapPoints} highlight />
              <StatTile value={combinedBestPosition != null ? `P${combinedBestPosition}` : "—"} label="Best Finish" onPress={handleTapBestFinish} />
            </>
          )}
        </View>
      </View>

      {/* Filter tab bar */}
      <View style={styles.filterBar}>
        {FILTER_TABS.map(tab => {
          const active = activeFilter === tab.key;
          return (
            <PressableScale
              key={tab.key}
              style={{ flex: 1, flexDirection: "column", alignItems: "center", justifyContent: "center", paddingVertical: 7, borderRadius: 8, borderWidth: 1, backgroundColor: active ? colors.primary : colors.muted, borderColor: active ? colors.primary : colors.border }}
              onPress={() => { if (tab.key !== activeFilter) haptics.light(); setActiveFilter(tab.key); }}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
            >
              <Feather name={tab.icon as any} size={11} color={active ? "#fff" : colors.mutedForeground} />
              <Text style={{ fontSize: 10, fontWeight: "700", fontFamily: "Roboto_700Bold", color: active ? "#fff" : colors.mutedForeground, lineHeight: 14, marginTop: 2, textAlign: "center" }}>
                {tab.label}
              </Text>
            </PressableScale>
          );
        })}
      </View>

      {/* Content */}
      <ScrollView
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
      >
        <View style={{ paddingTop: 4 }}>
          {renderContent()}
        </View>
        <View style={styles.footer} />
      </ScrollView>
    </View>
  );
}
