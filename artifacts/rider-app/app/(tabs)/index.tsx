import { useBottomSpace } from "@/hooks/useBottomSpace";
import { PressableDim } from "@/components/PressableDim";
import { useAndroidBack } from "@/hooks/useAndroidBack";
import { QuickCheckinCard } from "@/components/QuickCheckinCard";
import { LiveNowBanner } from "@/components/LiveNowBanner";
import { GoLiveButton } from "@/components/GoLiveButton";
import { StatusBarBackdrop } from "@/components/StatusBarBackdrop";
import { TopoTexture } from "@/components/StockBackdrop";
import { useTheme } from "@/context/ThemeContext";
import { Feather } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  RefreshControl,
  ScrollView,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { BrandBar } from "@/components/BrandBar";
import {
  EventDetailScreen,
  EventHistory,
  EventsListScreen,
  PointsScreen,
  SeriesStandingsScreen,
  ViewState,
} from "@/components/RaceSubScreens";
import { FormStrip, FormTrendCard, NextRaceHero, RockyRow } from "@/components/HomeCards";
import { pickNextRace } from "@/lib/home";
import { FollowingFeed } from "@/components/FollowingFeed";
import { SuggestedRiders } from "@/components/SuggestedRiders";
import { useColors } from "@/hooks/useColors";
import { useVisibleInterval } from "@/hooks/useVisibleInterval";
import { useRiderAuth } from "@/context/AuthContext";
import { NoProfileLinked } from "@/components/NoProfileLinked";
import { EmptyState } from "@/components/EmptyState";
import { PositionBadge } from "@/components/RaceStats";
import { displayDate, localDateString, placeLabel } from "@/lib/format";
import { EventCard, ResultCard } from "@/components/RaceCards";
import { HomeSkeleton } from "@/components/Skeleton";
import { RaceDayCard } from "@/components/RaceDayCard";
import { ResultMoment } from "@/components/ResultMoment";
import type { RaceDayMoto } from "@/lib/raceDay";
import { haptics } from "@/lib/haptics";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function greeting(firstName: string): string {
  const h = new Date().getHours();
  const time = h < 12 ? "morning" : h < 17 ? "afternoon" : "evening";
  return `Good ${time}, ${firstName}`;
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "";
  return displayDate(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function fmtToday(): string {
  return new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
}

// ─── Types ────────────────────────────────────────────────────────────────────

interface UpcomingEvent {
  eventId: number;
  eventName: string;
  eventDate: string | null;
  eventEndDate?: string | null;
  eventState: string | null;
  eventLocation: string | null;
  eventImageUrl?: string | null;
  status: string;
  registrations: { raceClass: string | null }[];
  isRegistered?: boolean;
  /** The event's races, with which of them the account's riders are in (race-day mode). */
  motos?: RaceDayMoto[];
}

// ─── Upcoming event card ──────────────────────────────────────────────────────

function UpcomingEventCard({ event, colors, onPress }: { event: UpcomingEvent; colors: ReturnType<typeof useColors>; onPress: () => void }) {
  const isLive = event.status === "race_day";
  const classes = [...new Set((event.registrations ?? []).map(r => r.raceClass).filter((c): c is string => !!c))].slice(0, 2);
  return (
    <EventCard
      title={event.eventName}
      dateIso={event.eventDate}
      place={placeLabel(event.eventLocation, event.eventState) || null}
      classes={classes}
      status={isLive ? "live" : event.status === "registration_open" ? "open" : null}
      registered={event.isRegistered}
      onPress={onPress}
    />
  );
}

// ─── Recent result card ───────────────────────────────────────────────────────

function RecentResultCard({ result, colors, onPress }: { result: EventHistory; colors: ReturnType<typeof useColors>; onPress: () => void }) {
  return (
    <ResultCard
      position={result.bestPosition}
      kicker={result.riderName}
      title={result.eventName}
      dateIso={result.eventDate}
      raceClass={result.raceClass}
      points={result.totalPoints}
      motos={result.motos}
      official={(result.motos as Array<{ official?: boolean }>).some(m => m.official != null)
        ? (result.motos as Array<{ official?: boolean }>).every(m => m.official) : undefined}
      onPress={onPress}
    />
  );
}

// ─── Section header ───────────────────────────────────────────────────────────

function SectionHeader({ icon, title, colors }: { icon: string; title: string; colors: ReturnType<typeof useColors> }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginHorizontal: 16, marginBottom: 10, marginTop: 4 }}>
      <Feather name={icon as any} size={12} color={colors.primaryText} />
      <Text accessibilityRole="header" style={{ fontSize: 13, fontWeight: "700", color: colors.primaryText, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 1 }}>{title}</Text>
    </View>
  );
}

// ─── Main screen ──────────────────────────────────────────────────────────────

export default function HomeScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const bottomSpace = useBottomSpace();
  const router = useRouter();
  const { activeProfiles, profiles, riderFetch, refreshProfiles } = useRiderAuth();

  const primaryProfile = activeProfiles[0] ?? null;
  const dark = useTheme().resolvedScheme === "dark";

  const [upcoming, setUpcoming] = useState<UpcomingEvent[]>([]);
  const [recentResults, setRecentResults] = useState<EventHistory[]>([]);
  const [allHistory, setAllHistory] = useState<EventHistory[]>([]);
  // A rider to load for: the first frame is the skeleton, never the empty state.
  const [loading, setLoading] = useState(() => activeProfiles.length > 0);
  const [refreshing, setRefreshing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  // Only the newest request may fill the screen (switching riders, polling).
  const loadSeq = useRef(0);

  // View stack for stat-box drill-down
  const [viewStack, setViewStack] = useState<ViewState[]>([]);
  const currentView = viewStack.length > 0 ? viewStack[viewStack.length - 1] : null;
  const pushView = useCallback((v: ViewState) => setViewStack(prev => [...prev, v]), []);
  const popView  = useCallback(() => setViewStack(prev => prev.slice(0, -1)), []);
  useAndroidBack(viewStack.length > 0, popView);

  // Aggregated stats
  const combinedEventsRaced = activeProfiles.reduce((n, p) => n + p.eventsRaced, 0);
  const combinedTotalPoints = activeProfiles.reduce((n, p) => n + p.totalPoints, 0);
  const combinedBestPosition = activeProfiles.reduce<number | null>((best, p) => {
    if (p.bestPosition == null) return best;
    if (best == null) return p.bestPosition;
    return Math.min(best, p.bestPosition);
  }, null);

  const activeProfileKey = activeProfiles.map(p => p.id).join(",");

  const loadData = useCallback(async (opts: { quiet?: boolean } = {}) => {
    if (!primaryProfile) return;
    const seq = ++loadSeq.current;
    // The race-day poll refreshes quietly, so cards don't blink every 15 seconds.
    if (!opts.quiet) setLoading(true);
    try {
      const [schedRes, ...histResponses] = await Promise.all([
        riderFetch(`/api/rider/profiles/${primaryProfile.id}/schedule`),
        ...activeProfiles.map(p => riderFetch(`/api/rider/profiles/${p.id}/history`)),
      ]);
      if (seq !== loadSeq.current) return;
      const allOk = schedRes.ok && histResponses.every(r => r.ok);
      if (schedRes.ok) {
        const sched = await schedRes.json();
        if (seq !== loadSeq.current) return;
        const evts: UpcomingEvent[] = (sched.events ?? [])
          .filter((e: any) => e.status === "registration_open" || e.status === "registration_closed" || e.status === "race_day")
          .map((e: any) => ({
            eventId: e.eventId,
            eventName: e.eventName,
            eventDate: e.eventDate ?? null,
            eventEndDate: e.eventEndDate ?? null,
            eventState: e.eventState ?? null,
            eventLocation: e.eventLocation ?? null,
            eventImageUrl: e.eventImageUrl ?? null,
            status: e.status,
            registrations: (e.registrations ?? []).map((r: any) => ({ raceClass: r.raceClass })),
            isRegistered: true,
            motos: e.motos ?? [],
          }));
        setUpcoming(evts);
      }
      const isMulti = activeProfiles.length > 1;
      const allResults: EventHistory[] = [];
      for (let i = 0; i < histResponses.length; i++) {
        if (!histResponses[i].ok) continue;
        const h = await histResponses[i].json();
        const prof = activeProfiles[i];
        const riderName = isMulti && prof ? `${prof.firstName} ${prof.lastName}` : undefined;
        for (const ev of (h.history ?? [])) {
          allResults.push(riderName ? { ...ev, riderName } : ev);
        }
      }
      if (seq !== loadSeq.current) return;
      // A failed answer keeps the results already on screen instead of emptying them.
      if (histResponses.every(r => r.ok)) {
        allResults.sort((a, b) => new Date(b.eventDate).getTime() - new Date(a.eventDate).getTime());
        setAllHistory(allResults);
        setRecentResults(allResults.slice(0, 3));
      }
      setLoadFailed(!allOk);
    } catch {
      if (seq === loadSeq.current) setLoadFailed(true);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [activeProfileKey, riderFetch]);

  // Another rider (or another account) was picked: drop what the last one showed.
  useEffect(() => {
    loadSeq.current++;
    setUpcoming([]);
    setAllHistory([]);
    setRecentResults([]);
    setLoadFailed(false);
    setViewStack([]);
    if (primaryProfile) void loadData();
  }, [activeProfileKey]);

  // Poll every 15 s when there's a live race-day event
  const hasLiveEvent = upcoming.some(e => e.status === "race_day");
  const quietReload = useCallback(() => loadData({ quiet: true }), [loadData]);
  useVisibleInterval(quietReload, 15_000, hasLiveEvent && !!primaryProfile);

  const [feedRefreshKey, setFeedRefreshKey] = useState(0);
  const onRefresh = useCallback(async () => {
    haptics.selection();
    setRefreshing(true);
    setFeedRefreshKey(k => k + 1);
    // Re-fetch profiles too: one may have linked since sign-in (first race registration).
    await Promise.all([loadData(), refreshProfiles().catch(() => {})]);
    setRefreshing(false);
  }, [loadData, refreshProfiles]);

  // ── Sub-screen rendering ─────────────────────────────────────────────────────

  if (currentView) {
    if (currentView.type === "events") {
      return (
        <View style={{ flex: 1, backgroundColor: colors.background }}>
          <EventsListScreen
            events={allHistory}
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
        <View style={{ flex: 1, backgroundColor: colors.background }}>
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
        <View style={{ flex: 1, backgroundColor: colors.background }}>
          <PointsScreen
            events={allHistory}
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
        <View style={{ flex: 1, backgroundColor: colors.background }}>
          <SeriesStandingsScreen
            seriesId={currentView.seriesId}
            seriesName={currentView.seriesName}
            riderClass={currentView.riderClass}
            riderPosition={currentView.riderPosition}
            riderPoints={currentView.riderPoints}
            riderIds={currentView.riderIds}
            onBack={popView}
            colors={colors}
            insets={insets}
            riderFetch={riderFetch}
          />
        </View>
      );
    }
  }

  const hasProfile = profiles.length > 0;
  const hasStats = combinedEventsRaced > 0 || combinedTotalPoints > 0 || combinedBestPosition != null;
  const todayYmd = localDateString();
  const next = pickNextRace(upcoming, todayYmd);
  const laterRaces = upcoming.filter(e => e.eventId !== next?.eventId);
  const findRace = () => router.push("/(tabs)/my-races?filter=near_me" as any);
  // Race-day mode: an event racing today with races the account's riders are in.
  const racingEventIds = new Set(upcoming
    .filter(e => e.status === "race_day" && (e.motos ?? []).some(m => m.isAnyFamilyMemberInMoto && m.type !== "practice" && m.status !== "completed"))
    .map(e => e.eventId));
  const raceDay = upcoming.find(e => e.status === "race_day" && (e.motos ?? []).some(m => m.isAnyFamilyMemberInMoto && m.type !== "practice")) ?? null;

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <ScrollView
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
      >
        {/* ── Hero header ── */}
        <View style={{
          paddingTop: insets.top + 16,
          paddingHorizontal: 20,
          paddingBottom: 24,
          backgroundColor: colors.card,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          marginBottom: 20,
          overflow: "hidden",
        }}>
          <TopoTexture opacity={dark ? 0.45 : 0.07} />
          <BrandBar />

          {/* Greeting */}
          <View style={{ marginTop: 14 }}>
            <Text style={{ fontSize: 24, fontWeight: "800", color: colors.foreground, fontFamily: "Barlow_800ExtraBold", letterSpacing: 0.8, textTransform: "uppercase" }} numberOfLines={1} adjustsFontSizeToFit>
              {primaryProfile ? greeting(primaryProfile.firstName) : "Welcome back"}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, marginTop: 2 }}>
              <Text style={{ fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>
                {fmtToday()}{primaryProfile && hasStats ? " · Let's ride" : ""}
              </Text>
            </View>
          </View>

        </View>

        {/* ── Race-day Quick Check-In ── */}
        <QuickCheckinCard />

        {/* ── Race-day mode: your race now, or your next race and gate ── */}
        {raceDay && (
          <RaceDayCard eventId={raceDay.eventId} eventName={raceDay.eventName} motos={raceDay.motos ?? []} multiRider={activeProfiles.length > 1} />
        )}

        {/* ── Stream a race from this phone ── */}
        <GoLiveButton />

        {/* ── An event streaming right now ── */}
        <LiveNowBanner />

        {/* ── No profile warning ── */}
        {!hasProfile && <NoProfileLinked variant="card" />}

        {/* ── Couldn't reach the server ── */}
        {hasProfile && loadFailed && !loading && (
          <View accessibilityRole="alert" style={{ marginHorizontal: 16, marginBottom: 12, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.card, flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Feather name="wifi-off" size={16} color={colors.mutedForeground} />
            <Text style={{ flex: 1, fontSize: 13, color: colors.foreground, fontFamily: "Roboto_400Regular", lineHeight: 18 }}>
              Couldn't load your races. Check your signal.
            </Text>
            <PressableDim onPress={() => void loadData()} hitSlop={10} accessibilityLabel="Try loading your races again">
              <Text style={{ fontSize: 13, color: colors.primaryText, fontFamily: "Roboto_600SemiBold" }}>Try again</Text>
            </PressableDim>
          </View>
        )}

        {/* ── Next race: photo hero with a countdown ── */}
        {hasProfile && (
          loading && upcoming.length === 0 && recentResults.length === 0 ? (
            <HomeSkeleton />
          ) : (
            raceDay && raceDay.eventId === next?.eventId ? null : <View style={{ marginTop: 4 }}>
              <NextRaceHero
                race={next ? {
                  ...next,
                  classes: [...new Set((next.registrations ?? []).map(r => r.raceClass).filter((c): c is string => !!c))],
                } : null}
                todayYmd={todayYmd}
                onOpen={() => next && router.push(`/event/${next.eventId}` as any)}
                onFind={findRace}
              />
            </View>
          )
        )}

        {/* ── Recent form and one trend ── */}
        {hasProfile && allHistory.length > 0 && (
          <View style={{ gap: 12, marginTop: 14 }}>
            <FormStrip history={allHistory} onOpen={ev => pushView({ type: "event_detail", event: ev })} />
            <FormTrendCard history={allHistory} />
          </View>
        )}

        {/* ── Other booked races ── */}
        {hasProfile && laterRaces.length > 0 && (
          <View style={{ marginTop: 20 }}>
            <SectionHeader icon="calendar" title="Also coming up" colors={colors} />
            {laterRaces.map(e => <UpcomingEventCard key={e.eventId} event={e} colors={colors} onPress={() => router.push(`/event/${e.eventId}` as any)} />)}
          </View>
        )}

        {/* ── Last race ── */}
        {hasProfile && recentResults.length > 0 && (
          <View style={{ marginTop: 20 }}>
            <SectionHeader icon="award" title="Last race" colors={colors} />
            <RecentResultCard
              result={recentResults[0]}
              colors={colors}
              onPress={() => pushView({ type: "event_detail", event: recentResults[0] })}
            />
          </View>
        )}
        {hasProfile && !loading && !loadFailed && allHistory.length === 0 && (
          <EmptyState
            variant="compact"
            icon="award"
            title="No results yet"
            message="Finishes, points and laps land here after your first race."
            primary={{ label: "Find a race", onPress: findRace }}
          />
        )}

        {/* ── Rocky: one row (he also floats on every screen) ── */}
        <View style={{ marginTop: 16, marginBottom: 16 }}>
          <RockyRow />
        </View>

        {/* ── Riders you follow ── */}
        {hasProfile && <FollowingFeed refreshKey={feedRefreshKey} />}
        {hasProfile && <SuggestedRiders refreshKey={feedRefreshKey} onFollowed={() => setFeedRefreshKey(k => k + 1)} />}

        {/* ── A win, podium or best finish: celebrate once ── */}
        {hasProfile && (
          <ResultMoment
            history={allHistory}
            racingEventIds={racingEventIds}
            nameFor={r => r.riderName ?? (primaryProfile ? `${primaryProfile.firstName} ${primaryProfile.lastName}` : "")}
            coverFor={r => (activeProfiles.find(p => `${p.firstName} ${p.lastName}` === r.riderName) ?? primaryProfile)?.coverUrl}
          />
        )}

        {/* Footer */}
        <View style={{ height: bottomSpace }} />
      </ScrollView>
      <StatusBarBackdrop color={colors.card} />
    </View>
  );
}
