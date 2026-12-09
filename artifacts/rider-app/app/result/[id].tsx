import { TeamLaps, type TeamBreakdown } from "@/components/TeamLaps";
import { PressableDim } from "@/components/PressableDim";
import { Skeleton, SkeletonGroup } from "@/components/Skeleton";
import { PressableScale } from "@/components/PressableScale";
import { useBottomSpace } from "@/hooks/useBottomSpace";
import { Feather } from "@expo/vector-icons";
import { useLocalSearchParams, useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useRiderAuth } from "@/context/AuthContext";
import { useColors } from "@/hooks/useColors";
import { ShareResultButton } from "@/components/ShareCard";
import { PositionBadge } from "@/components/RaceStats";
import { displayDate } from "@/lib/format";
import { goBack } from "@/lib/navigation";
import { NETWORK_ERROR_MESSAGE } from "@/lib/friendlyErrors";
import { MotoChips, MotoReport, RaceReportHero } from "@/components/RaceReport";
import type { MotoResult as HistoryMoto } from "@/components/RaceSubScreens";

function parseLapMs(s: string): number {
  if (!s) return Infinity;
  const c = s.indexOf(":");
  if (c >= 0) {
    const mins = parseInt(s.slice(0, c), 10);
    const secs = parseFloat(s.slice(c + 1).replace("s", ""));
    return (mins * 60 + secs) * 1000;
  }
  return parseFloat(s.replace("s", "")) * 1000;
}

function lapDeltaStr(ms: number, bestMs: number): string {
  if (ms <= bestMs) return "";
  const diff = (ms - bestMs) / 1000;
  return `+${diff.toFixed(3)}s`;
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "";
  return displayDate(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

interface MotoResult extends HistoryMoto {
  /** Finalized by the organizer; otherwise unofficial results. */
  official?: boolean;
}

interface EventResult {
  eventId: number;
  eventName: string;
  eventDate: string;
  eventState: string;
  eventLocation: string | null;
  eventImageUrl?: string | null;
  raceClass: string;
  raceStyle?: string | null;
  motos: MotoResult[];
  bestPosition: number | null;
  totalPoints: number;
  riderName?: string;
  /** The rider's background photo, for the share card. */
  coverUrl?: string | null;
}

export default function ResultDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const bottomSpace = useBottomSpace();
  const { activeProfiles, riderFetch, profilesStatus, refreshProfiles } = useRiderAuth();

  const [results, setResults] = useState<EventResult[]>([]);
  const [eventName, setEventName] = useState<string>("");
  const [eventDate, setEventDate] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** Selected moto for each result (one per rider profile). */
  const [motoIdx, setMotoIdx] = useState<Record<number, number>>({});

  const isMulti = activeProfiles.length > 1;
  const profileKey = activeProfiles.map(p => p.id).join(",");

  const load = useCallback(async () => {
    if (id && activeProfiles.length === 0 && profilesStatus === "loading") {
      // Opened from a link or notification before the rider list arrived: keep the spinner.
      setLoading(true);
      return;
    }
    if (!id || activeProfiles.length === 0) {
      // Nothing to fetch: stop the spinner and show the empty/error state instead.
      setResults([]);
      setError(!id ? "This result link is missing an event."
        : profilesStatus === "failed" ? NETWORK_ERROR_MESSAGE
        : "Add a rider profile to see your results.");
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const responses = await Promise.all(
        activeProfiles.map(p => riderFetch(`/api/rider/profiles/${p.id}/history?eventId=${id}`))
      );
      // The server couldn't answer for any rider: that isn't "not posted yet".
      if (responses.every(r => !r.ok)) {
        const body = await responses[0].json().catch(() => null);
        throw new Error(body?.error ?? `Couldn't load these results (error ${responses[0].status}).`);
      }
      const all: EventResult[] = [];
      for (let i = 0; i < responses.length; i++) {
        if (!responses[i].ok) continue;
        const data = await responses[i].json();
        const hist: EventResult[] = data.history ?? [];
        const prof = activeProfiles[i];
        for (const ev of hist) {
          all.push({ ...ev, ...(isMulti ? { riderName: `${prof.firstName} ${prof.lastName}` } : {}), coverUrl: prof.coverUrl ?? null });
        }
      }
      if (all.length > 0) {
        setEventName(all[0].eventName);
        setEventDate(all[0].eventDate);
      }
      setResults(all);
    } catch (e: any) {
      setError(e instanceof TypeError ? NETWORK_ERROR_MESSAGE : (e.message ?? "Couldn't load results"));
    } finally {
      setLoading(false);
    }
  }, [id, profileKey, riderFetch, profilesStatus]);

  useEffect(() => { void load(); }, [load]);

  const primary = colors.primary;

  if (loading) {
    return (
      // Same header as the loaded screen (Back works at once); the body is shaped like the report.
      <View style={{ flex: 1, backgroundColor: colors.background }}>
        <View style={{ paddingTop: insets.top + 8, paddingHorizontal: 16, paddingBottom: 14, borderBottomWidth: 1, borderBottomColor: colors.border }}>
          <PressableDim onPress={() => goBack(router)} hitSlop={12} accessibilityLabel="Back"
            style={{ flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start", marginBottom: 10 }}>
            <Feather name="arrow-left" size={18} color={colors.primaryText} />
            <Text style={{ fontSize: 15, color: colors.primaryText, fontFamily: "Roboto_600SemiBold" }}>Back</Text>
          </PressableDim>
          <Text style={{ fontSize: 22, color: colors.foreground, fontFamily: "Barlow_800ExtraBold", textTransform: "uppercase", letterSpacing: 0.5 }}>
            Race Report
          </Text>
        </View>
        <SkeletonGroup style={{ padding: 16, gap: 12 }}>
          <Skeleton height={230} radius={16} />
          <Skeleton width={150} height={40} radius={999} />
          <View style={{ flexDirection: "row", gap: 8 }}>
            {[0, 1, 2].map(i => <Skeleton key={i} width={84} height={32} radius={999} />)}
          </View>
          <Skeleton height={180} radius={16} />
        </SkeletonGroup>
      </View>
    );
  }

  if (error || results.length === 0) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.background, alignItems: "center", justifyContent: "center", padding: 32, gap: 10 }}>
        <Feather name="alert-circle" size={36} color={colors.mutedForeground} />
        <Text style={{ fontSize: 18, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold", textAlign: "center" }}>
          {error ? "Couldn't load results" : "No results found"}
        </Text>
        <Text style={{ fontSize: 14, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", textAlign: "center" }}>
          {error ?? "Results for this event haven't been posted yet."}
        </Text>
        {error ? (
          <PressableScale
            onPress={() => { if (profilesStatus === "failed") void refreshProfiles(); void load(); }}
            accessibilityRole="button"
            style={{ marginTop: 8, paddingHorizontal: 20, paddingVertical: 10, borderRadius: 10, backgroundColor: colors.primary }}
          >
            <Text style={{ color: "#fff", fontFamily: "Roboto_600SemiBold", fontSize: 14 }}>Try again</Text>
          </PressableScale>
        ) : null}
        <PressableScale
          onPress={() => goBack(router)}
          accessibilityRole="button"
          style={error
            ? { paddingHorizontal: 20, paddingVertical: 10 }
            : { marginTop: 8, paddingHorizontal: 20, paddingVertical: 10, borderRadius: 10, backgroundColor: colors.primary }}
        >
          <Text style={{ color: error ? colors.primaryText : "#fff", fontFamily: "Roboto_600SemiBold", fontSize: 14 }}>Go back</Text>
        </PressableScale>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      {/* Header */}
      <View style={{
        paddingTop: insets.top + 8,
        paddingHorizontal: 16, paddingBottom: 14,
        backgroundColor: colors.background,
        borderBottomWidth: 1, borderBottomColor: colors.border,
      }}>
        <Pressable
          onPress={() => goBack(router)}
          hitSlop={12}
          style={({ pressed }) => ({
            flexDirection: "row", alignItems: "center", gap: 6,
            alignSelf: "flex-start", marginBottom: 10, opacity: pressed ? 0.6 : 1,
          })}
        >
          <Feather name="arrow-left" size={18} color={colors.primaryText} />
          <Text style={{ fontSize: 15, color: colors.primaryText, fontFamily: "Roboto_600SemiBold" }}>Back</Text>
        </Pressable>
        {/* The event name and date are on the Race Report hero below. */}
        <Text style={{ fontSize: 22, color: colors.foreground, fontFamily: "Barlow_800ExtraBold", textTransform: "uppercase", letterSpacing: 0.5 }}>
          Race Report
        </Text>
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, gap: 20, paddingBottom: bottomSpace }}>
        {results.map((ev, ri) => (
          <View key={`${ev.eventId}-${ri}`} style={{ gap: 12 }}>
            {/* Result hero */}
            <RaceReportHero
              imageUrl={ev.eventImageUrl}
              eventName={ev.eventName}
              dateIso={ev.eventDate}
              place={ev.eventLocation ?? ev.eventState}
              raceClass={ev.raceClass}
              riderName={ev.riderName}
              position={ev.bestPosition}
              fieldSize={ev.motos.find(m => !m.dnf && !m.dns && m.position === ev.bestPosition)?.fieldSize}
              motoCount={ev.motos.length}
              points={ev.totalPoints}
            />

            <ShareResultButton
              name={ev.riderName ?? (activeProfiles[0] ? `${activeProfiles[0].firstName} ${activeProfiles[0].lastName}` : "")}
              eventName={ev.eventName}
              raceClass={ev.raceClass}
              bestPosition={ev.bestPosition ?? null}
              motos={ev.motos.map(m => ({ motoName: m.motoName, position: m.dnf || m.dns ? null : m.position, dnf: m.dnf, dns: m.dns }))}
              color={colors.primaryText}
              coverUrl={ev.coverUrl}
            />

            <MotoChips motos={ev.motos} selected={Math.min(motoIdx[ri] ?? 0, ev.motos.length - 1)} onSelect={i => setMotoIdx(m => ({ ...m, [ri]: i }))} />

            {/* Motos: charts first, the lap table behind "All laps and splits" */}
            {ev.motos.filter((_, mi) => mi === Math.min(motoIdx[ri] ?? 0, ev.motos.length - 1)).map(moto => {
              const hasTimes = moto.lapTimes.length > 0;
              const lapMsArr = hasTimes ? moto.lapTimes.map(parseLapMs) : [];
              const trueLaps = (ev.raceStyle === "motocross" ? moto.lapTimes.slice(1) : moto.lapTimes)
                .map(parseLapMs)
                .filter(ms => Number.isFinite(ms) && ms > 0);
              const bestMs = trueLaps.length > 0 ? Math.min(...trueLaps) : Infinity;
              const fastestIdx = bestMs < Infinity
                ? lapMsArr.findIndex((ms, i) => (ev.raceStyle !== "motocross" || i > 0) && ms === bestMs)
                : -1;

              return (
                <MotoReport key={moto.motoId} moto={moto} raceStyle={ev.raceStyle}>
                <View style={{ overflow: "hidden" }}>
                  {/* Moto header */}
                  <View style={{
                    flexDirection: "row", alignItems: "center", gap: 10, padding: 12,
                    borderBottomWidth: 1, borderBottomColor: colors.border,
                    backgroundColor: colors.muted + "50",
                  }}>
                    <View style={{ width: 46, height: 46, borderRadius: 12, backgroundColor: colors.foreground, alignItems: "center", justifyContent: "center" }}>
                      <Text style={{ fontVariant: ["tabular-nums"], fontSize: 10, fontWeight: "700", color: colors.background, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.8 }}>
                        {moto.motoType === "practice" ? "PRAC" : "RACE"}
                      </Text>
                      <Text style={{ fontVariant: ["tabular-nums"], fontSize: 17, fontWeight: "800", color: colors.background, fontFamily: "Barlow_800ExtraBold_Italic", lineHeight: 19 }}>
                        #{moto.motoNumber}
                      </Text>
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontVariant: ["tabular-nums"], fontSize: 14, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>
                        {moto.motoName}
                      </Text>
                      <View style={{ flexDirection: "row", gap: 10, marginTop: 2 }}>
                        {moto.totalTime ? (
                          <Text style={{ fontVariant: ["tabular-nums"], fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>{moto.totalTime}</Text>
                        ) : null}
                        {moto.points != null && moto.points > 0 ? (
                          <Text style={{ fontVariant: ["tabular-nums"], fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_500Medium" }}>{moto.points} pts</Text>
                        ) : null}
                        {moto.official != null && moto.motoType !== "practice" ? (
                          <Text style={{ fontVariant: ["tabular-nums"], fontSize: 12, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.6, color: moto.official ? "#15803d" : "#b45309" }}>
                            {moto.official ? "Official results" : "Unofficial results"}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    <PositionBadge position={moto.position} dnf={moto.dnf} dns={moto.dns} />
                  </View>

                  {moto.team ? <TeamLaps team={moto.team} /> : null}
                  {/* Lap table */}
                  {hasTimes ? (
                    <View>
                      <View style={{
                        flexDirection: "row", paddingHorizontal: 14, paddingVertical: 7,
                        backgroundColor: colors.muted + "40",
                        borderBottomWidth: 1, borderBottomColor: colors.border,
                      }}>
                        <Text style={{ fontVariant: ["tabular-nums"], width: 36, fontSize: 12, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.5 }}>Lap</Text>
                        <Text style={{ fontVariant: ["tabular-nums"], flex: 1, fontSize: 12, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.5 }}>Time</Text>
                        <Text style={{ fontVariant: ["tabular-nums"], width: 68, fontSize: 12, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.5, textAlign: "right" }}>Gap</Text>
                      </View>
                      {moto.lapTimes.map((t, i) => {
                        const isFastest = i === fastestIdx;
                        const delta = isFastest ? "" : lapDeltaStr(lapMsArr[i], bestMs);
                        return (
                          <View
                            key={i}
                            style={{
                              flexDirection: "row", alignItems: "center",
                              paddingHorizontal: 14, paddingVertical: 10,
                              borderBottomWidth: i < moto.lapTimes.length - 1 ? 1 : 0,
                              borderBottomColor: colors.border,
                              backgroundColor: isFastest ? primary + "0e" : "transparent",
                            }}
                          >
                            <Text style={{ fontVariant: ["tabular-nums"], width: 36, fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_500Medium" }}>{i + 1}</Text>
                            <Text style={{
                              flex: 1, fontSize: 15,
                              fontWeight: isFastest ? "800" : "400",
                              color: isFastest ? colors.primaryText : colors.foreground,
                              fontFamily: isFastest ? "Roboto_700Bold" : "Roboto_400Regular",
                            }}>
                              {t}
                            </Text>
                            <View style={{ width: 68, alignItems: "flex-end", flexDirection: "row", justifyContent: "flex-end", gap: 3 }}>
                              {isFastest ? (
                                <>
                                  <Feather name="zap" size={11} color={colors.primaryText} />
                                  <Text style={{ fontVariant: ["tabular-nums"], fontSize: 10, fontWeight: "700", color: colors.primaryText, fontFamily: "Roboto_700Bold" }}>BEST</Text>
                                </>
                              ) : delta ? (
                                <Text style={{ fontVariant: ["tabular-nums"], fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>{delta}</Text>
                              ) : null}
                            </View>
                          </View>
                        );
                      })}
                    </View>
                  ) : (
                    <View style={{ padding: 14 }}>
                      <Text style={{ fontVariant: ["tabular-nums"], fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", fontStyle: "italic" }}>
                        No lap times recorded
                      </Text>
                    </View>
                  )}
                </View>
                </MotoReport>
              );
            })}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}
