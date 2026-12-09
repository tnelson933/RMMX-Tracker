import { useBottomSpace } from "@/hooks/useBottomSpace";
import { PressableScale } from "@/components/PressableScale";
import { PressableDim } from "@/components/PressableDim";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { SessionLapChart, TrackProgressChart } from "@/components/PracticeCharts";
import { fmtLapShort } from "@/lib/raceReport";
import { Feather } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  Pressable,
  Animated,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useColors } from "@/hooks/useColors";
import { useScreenVisible } from "@/hooks/useVisibleInterval";
import { useRiderAuth } from "@/context/AuthContext";
import { DirtBikeIcon } from "@/components/DirtBikeIcon";
import { BrandBar } from "@/components/BrandBar";
import { NoProfileLinked } from "@/components/NoProfileLinked";
import { EmptyState } from "@/components/EmptyState";
import { StatTile } from "@/components/RaceStats";
import { displayDate } from "@/lib/format";
import { NETWORK_ERROR_MESSAGE } from "@/lib/friendlyErrors";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fmtLap(ms: number | null | undefined): string {
  if (ms == null || ms <= 0) return "—";
  const totalSec = ms / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}:${secs.toFixed(3).padStart(6, "0")}` : `${secs.toFixed(3)}s`;
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "";
  return displayDate(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function lapDelta(ms: number, bestMs: number): string {
  if (ms <= bestMs) return "";
  return `+${((ms - bestMs) / 1000).toFixed(3)}s`;
}

function isLapEligible(lapNumber: number, raceStyle?: string | null): boolean {
  return raceStyle !== "motocross" || lapNumber > 1;
}

function dateKey(iso: string | null | undefined): string {
  if (!iso) return "unknown";
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function dateLabel(iso: string | null | undefined): string {
  if (!iso) return "Unknown Date";
  return displayDate(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/** A plan the screen can draw: the AI's reply isn't checked by the server. */
function usablePlan(p: unknown): p is WorkoutPlan {
  return !!p && typeof p === "object" && Array.isArray((p as WorkoutPlan).phases)
    && (p as WorkoutPlan).phases.every(ph => !!ph && typeof ph === "object");
}

function equipmentIcon(equipment: string | null | undefined): keyof typeof Feather.glyphMap {
  const eq = (equipment ?? "").toLowerCase();
  if (eq.includes("treadmill") || eq.includes("cardio")) return "trending-up";
  if (eq.includes("pull-up") || eq.includes("chin")) return "chevron-up";
  if (eq.includes("plyo") || eq.includes("box") || eq.includes("jump")) return "zap";
  if (eq.includes("battle rope") || eq.includes("rope")) return "wind";
  if (eq.includes("foam") || eq.includes("roller")) return "circle";
  if (eq.includes("band") || eq.includes("resistance")) return "link";
  if (eq.includes("cable")) return "activity";
  if (eq.includes("kettlebell")) return "anchor";
  if (eq.includes("bike") || eq.includes("cycle")) return "trending-up";
  return "minus";
}

// ─── Types ────────────────────────────────────────────────────────────────────

interface LapEntry     { lapNumber: number; lapTimeMs: number | null; crossingTime: string }
interface LeaderboardEntry { rank: number; riderId: number | null; riderName: string; bibNumber: string | null; bestLapMs: number | null; lapCount: number; isMe: boolean }
interface SessionItem  {
  key: string;
  label: string;
  status: string;
  riderId: number;
  practiceSessionId?: number;
  myLaps: LapEntry[];
  bestLapMs: number | null;
  leaderboard?: LeaderboardEntry[];
  startedAt?: string | null;
  raceStyle?: string | null;
}
interface DateGroup    { key: string; label: string; sessions: SessionItem[] }
interface TrackItem    { key: string; label: string; sublabel: string | null; sessions: SessionItem[]; dates: DateGroup[] }

interface WorkoutExercise {
  name: string;
  equipment: string;
  duration: string | null;
  sets: number | null;
  reps: string | null;
  restSeconds: number;
  intensity: string;
  muscleGroups: string[];
  mxBenefit: string;
  formTips: string[];
  exerciseNote?: string;
  equipmentSetup?: string;
  progressionTip?: string;
  imageUrl?: string;
}
interface DrillBlock {
  name: string;
  durationMinutes: number;
  reps: number;
  trackSection: string;
  mxFocus: string;
  cues: string[];
}
interface WorkoutPhase {
  name: string;
  duration: number;
  phaseColor: string;
  exercises?: WorkoutExercise[];
  drillBlocks?: DrillBlock[];
}
interface WorkoutPlan {
  planTitle: string;
  totalMinutes: number;
  focus: string[];
  mxRelevance: string | string[];
  phases: WorkoutPhase[];
  proTip: string;
  nutritionTip: string;
  recoveryTip: string;
}

type WorkoutType = "gym" | "bike";
type TabMode = "track" | "coach";
type CoachState = "input" | "loading" | "plan" | "error";

const DURATION_OPTIONS = [30, 45, 60, 90, 120];

const LOADING_MESSAGES = [
  "Analyzing your training needs…",
  "Consulting MX performance data…",
  "Building your personalized workout…",
  "Fine-tuning sets and reps…",
  "Adding pro tips from the pits…",
  "Almost ready…",
];

// ─── Picker chips ─────────────────────────────────────────────────────────────

function ChipBar({ items, selected, onSelect, colors }: {
  items: { key: string; label: string; sub?: string | null }[];
  selected: string | null;
  onSelect: (key: string) => void;
  colors: ReturnType<typeof useColors>;
}) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}
      contentContainerStyle={{ paddingHorizontal: 16, gap: 8, paddingVertical: 2 }}>
      {items.map(item => {
        const active = item.key === selected;
        return (
          <PressableScale key={item.key} onPress={() => onSelect(item.key)} style={{
            paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20,
            backgroundColor: active ? colors.primary : colors.muted,
            borderWidth: active ? 0 : StyleSheet.hairlineWidth, borderColor: colors.border,
          }}>
            <Text style={{ fontSize: 13, fontWeight: "700", color: active ? "#fff" : colors.foreground, fontFamily: "Roboto_700Bold" }}>{item.label}</Text>
            {item.sub ? <Text style={{ fontSize: 10, color: active ? "#fff" : colors.mutedForeground, fontFamily: "Roboto_400Regular", marginTop: 1 }}>{item.sub}</Text> : null}
          </PressableScale>
        );
      })}
    </ScrollView>
  );
}

// ─── Lap table ────────────────────────────────────────────────────────────────

function LapTable({
  laps,
  colors,
  raceStyle,
}: {
  laps: LapEntry[];
  colors: ReturnType<typeof useColors>;
  raceStyle?: string | null;
}) {
  const validLaps = laps.filter(l => (l.lapTimeMs ?? 0) > 0);
  if (validLaps.length === 0) return (
    <View style={{ padding: 24, alignItems: "center", gap: 6 }}>
      <Feather name="clock" size={28} color={colors.mutedForeground} />
      <Text style={{ fontVariant: ["tabular-nums"], fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", textAlign: "center" }}>No lap times recorded yet.</Text>
    </View>
  );
  const eligibleLaps = validLaps.filter(l => isLapEligible(l.lapNumber, raceStyle));
  const bestMs = eligibleLaps.length > 0
    ? Math.min(...eligibleLaps.map(l => l.lapTimeMs!))
    : null;
  return (
    <View style={{ borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, overflow: "hidden", backgroundColor: colors.card }}>
      <View style={{ flexDirection: "row", paddingHorizontal: 14, paddingVertical: 8, backgroundColor: colors.muted + "80", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border }}>
        <Text style={{ fontVariant: ["tabular-nums"], width: 36, fontSize: 12, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.5 }}>Lap</Text>
        <Text style={{ fontVariant: ["tabular-nums"], flex: 1, fontSize: 12, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.5 }}>Time</Text>
        <Text style={{ fontVariant: ["tabular-nums"], width: 70, fontSize: 12, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.5, textAlign: "right" }}>Gap</Text>
      </View>
      {validLaps.map((lap, i) => {
        const isBest = isLapEligible(lap.lapNumber, raceStyle) && bestMs != null && lap.lapTimeMs === bestMs;
        const delta  = isLapEligible(lap.lapNumber, raceStyle) && bestMs != null && !isBest
          ? lapDelta(lap.lapTimeMs!, bestMs)
          : "";
        return (
          <View key={i} style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: i < validLaps.length - 1 ? StyleSheet.hairlineWidth : 0, borderBottomColor: colors.border, backgroundColor: isBest ? colors.primary + "10" : "transparent" }}>
            <Text style={{ fontVariant: ["tabular-nums"], width: 36, fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_500Medium" }}>{lap.lapNumber}</Text>
            <Text style={{ fontVariant: ["tabular-nums"], flex: 1, fontSize: 15, fontWeight: isBest ? "800" : "400", color: isBest ? colors.primaryText : colors.foreground, fontFamily: isBest ? "Roboto_700Bold" : "Roboto_400Regular" }}>{fmtLap(lap.lapTimeMs)}</Text>
            <View style={{ width: 70, alignItems: "flex-end", flexDirection: "row", justifyContent: "flex-end", gap: 4 }}>
              {isBest ? (<><Feather name="zap" size={11} color={colors.primaryText} /><Text style={{ fontVariant: ["tabular-nums"], fontSize: 11, fontWeight: "700", color: colors.primaryText, fontFamily: "Roboto_700Bold" }}>BEST</Text></>) : delta ? (<Text style={{ fontVariant: ["tabular-nums"], fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>{delta}</Text>) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

// ─── Leaderboard ──────────────────────────────────────────────────────────────

function Leaderboard({ entries, colors }: { entries: LeaderboardEntry[]; colors: ReturnType<typeof useColors> }) {
  if (entries.length === 0) return null;
  return (
    <View style={{ borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, overflow: "hidden", backgroundColor: colors.card }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 14, paddingVertical: 10, backgroundColor: colors.muted + "80", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border }}>
        <Feather name="list" size={12} color={colors.mutedForeground} />
        <Text style={{ fontVariant: ["tabular-nums"], fontSize: 12, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.8, flex: 1 }}>Gate Pick Order</Text>
        <Text style={{ fontVariant: ["tabular-nums"], fontSize: 10, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>Best Lap</Text>
      </View>
      {entries.map((e, i) => (
        <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: i < entries.length - 1 ? StyleSheet.hairlineWidth : 0, borderBottomColor: colors.border, backgroundColor: e.isMe ? colors.primary + "0d" : "transparent" }}>
          <View style={{ width: 28, height: 28, borderRadius: 14, backgroundColor: e.rank === 1 ? colors.primary : e.isMe ? colors.primary + "30" : colors.muted, alignItems: "center", justifyContent: "center" }}>
            <Text style={{ fontVariant: ["tabular-nums"], fontSize: 12, fontWeight: "700", color: e.rank === 1 ? "#fff" : e.isMe ? colors.primaryText : colors.mutedForeground, fontFamily: "Roboto_700Bold" }}>{e.rank}</Text>
          </View>
          <View style={{ flex: 1 }}>
            <Text style={{ fontVariant: ["tabular-nums"], fontSize: 14, fontWeight: e.isMe ? "700" : "400", color: colors.foreground, fontFamily: e.isMe ? "Roboto_700Bold" : "Roboto_400Regular" }}>{e.riderName}{e.isMe ? " (you)" : ""}</Text>
            {e.bibNumber && <Text style={{ fontVariant: ["tabular-nums"], fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>#{e.bibNumber}</Text>}
          </View>
          <View style={{ alignItems: "flex-end", gap: 1 }}>
            <Text style={{ fontVariant: ["tabular-nums"], fontSize: 14, fontWeight: "600", color: e.isMe ? colors.primaryText : colors.foreground, fontFamily: e.isMe ? "Roboto_700Bold" : "Roboto_500Medium" }}>{fmtLap(e.bestLapMs)}</Text>
            <Text style={{ fontVariant: ["tabular-nums"], fontSize: 10, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>{e.lapCount} lap{e.lapCount !== 1 ? "s" : ""}</Text>
          </View>
        </View>
      ))}
    </View>
  );
}

// ─── Coach: Exercise Card ─────────────────────────────────────────────────────

function ExerciseCard({ ex, phaseColor, index: _index, colors }: {
  ex: WorkoutExercise;
  phaseColor: string;
  index: number;
  colors: ReturnType<typeof useColors>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [imgError, setImgError] = useState(false);

  const metricsStr = [
    ex.sets ? `${ex.sets} sets` : null,
    ex.reps ? ex.reps : null,
    ex.duration ?? null,
  ].filter(Boolean).join(" × ");

  const restStr = ex.restSeconds > 0 ? `${ex.restSeconds}s rest` : null;

  const noteText = ex.exerciseNote
    ?? (ex.equipmentSetup && ex.progressionTip
      ? `${ex.equipmentSetup} Next: ${ex.progressionTip}`
      : ex.equipmentSetup ?? ex.progressionTip ?? null);

  return (
    <View style={{ borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.card, overflow: "hidden", borderLeftWidth: 3, borderLeftColor: phaseColor }}>
      {/* Illustration banner — shown when imageUrl is present and loaded */}
      {ex.imageUrl && !imgError ? (
        <Image
          source={{ uri: ex.imageUrl }}
          style={{ width: "100%", aspectRatio: 16 / 9, borderTopLeftRadius: 9, borderTopRightRadius: 9 }}
          resizeMode="cover"
          onError={() => setImgError(true)}
        />
      ) : null}
      {/* Header row — always visible */}
      <PressableDim
        onPress={() => setExpanded(v => !v)}
        style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 14, paddingBottom: 10 }}
      >
        <View style={{ width: 40, height: 40, borderRadius: 10, backgroundColor: phaseColor + "20", alignItems: "center", justifyContent: "center" }}>
          <Feather name={equipmentIcon(ex.equipment)} size={18} color={phaseColor} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 15, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>{ex.name}</Text>
          <Text style={{ fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginTop: 1 }}>{ex.equipment}</Text>
        </View>
        <Feather name={expanded ? "chevron-up" : "chevron-down"} size={16} color={colors.mutedForeground} />
      </PressableDim>

      {/* Metrics + MX hint row — always visible */}
      <View style={{ flexDirection: "row", paddingHorizontal: 14, paddingBottom: 12, gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {metricsStr ? (
          <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 20, backgroundColor: phaseColor + "20" }}>
            <Text style={{ fontSize: 12, fontWeight: "700", color: phaseColor, fontFamily: "Roboto_700Bold" }}>{metricsStr}</Text>
          </View>
        ) : null}
        {restStr ? (
          <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 20, backgroundColor: colors.muted }}>
            <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_500Medium" }}>{restStr}</Text>
          </View>
        ) : null}
        {ex.intensity ? (
          <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 20, backgroundColor: colors.muted }}>
            <Text style={{ fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>{ex.intensity}</Text>
          </View>
        ) : null}
        {ex.mxBenefit ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 20, backgroundColor: colors.primary + "12" }}>
            <DirtBikeIcon size={11} color={colors.primaryText} />
            <Text style={{ fontSize: 11, color: colors.primaryText, fontFamily: "Roboto_500Medium" }} numberOfLines={1}>{ex.mxBenefit}</Text>
          </View>
        ) : null}
      </View>

      {expanded && (
        <>
          {/* Form cues — dot bullets */}
          {ex.formTips?.length > 0 && (
            <View style={{ marginHorizontal: 14, marginBottom: 10 }}>
              <Text style={{ fontSize: 12, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 5 }}>Form Cues</Text>
              {ex.formTips.map((tip, i) => (
                <View key={i} style={{ flexDirection: "row", gap: 8, marginBottom: 3, alignItems: "flex-start" }}>
                  <Text style={{ fontSize: 13, color: phaseColor, fontFamily: "Roboto_700Bold", lineHeight: 18 }}>·</Text>
                  <Text style={{ flex: 1, fontSize: 13, color: colors.foreground, fontFamily: "Roboto_400Regular", lineHeight: 18 }}>{tip}</Text>
                </View>
              ))}
            </View>
          )}

          {/* Muscle groups */}
          {ex.muscleGroups?.length > 0 && (
            <View style={{ marginHorizontal: 14, marginBottom: 10, flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {ex.muscleGroups.map((m, i) => (
                <View key={i} style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, backgroundColor: colors.muted, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
                  <Text style={{ fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_500Medium" }}>{m}</Text>
                </View>
              ))}
            </View>
          )}

          {/* Note line — setup + progression condensed */}
          {noteText ? (
            <View style={{ marginHorizontal: 14, marginBottom: 13, flexDirection: "row", gap: 7, alignItems: "flex-start" }}>
              <Feather name="info" size={12} color={colors.mutedForeground} style={{ marginTop: 2 }} />
              <Text style={{ flex: 1, fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", lineHeight: 16 }}>
                <Text style={{ fontFamily: "Roboto_700Bold", color: colors.foreground }}>Note: </Text>{noteText}
              </Text>
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}

// ─── Coach: Drill Card ───────────────────────────────────────────────────────

function DrillCard({ drill, phaseColor, colors }: {
  drill: DrillBlock;
  phaseColor: string;
  colors: ReturnType<typeof useColors>;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <View style={{ borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.card, overflow: "hidden", borderLeftWidth: 3, borderLeftColor: phaseColor }}>
      <PressableDim onPress={() => setExpanded(v => !v)} style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 14, paddingBottom: 10 }}>
        <View style={{ width: 40, height: 40, borderRadius: 10, backgroundColor: phaseColor + "20", alignItems: "center", justifyContent: "center" }}>
          <Feather name="flag" size={18} color={phaseColor} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 15, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>{drill.name}</Text>
          <Text style={{ fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginTop: 1 }}>{drill.trackSection}</Text>
        </View>
        <Feather name={expanded ? "chevron-up" : "chevron-down"} size={16} color={colors.mutedForeground} />
      </PressableDim>

      <View style={{ flexDirection: "row", paddingHorizontal: 14, paddingBottom: 12, gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 20, backgroundColor: phaseColor + "20" }}>
          <Text style={{ fontSize: 12, fontWeight: "700", color: phaseColor, fontFamily: "Roboto_700Bold" }}>{drill.durationMinutes} min</Text>
        </View>
        {drill.reps > 0 ? (
          <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 20, backgroundColor: colors.muted }}>
            <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_500Medium" }}>{drill.reps} reps/set</Text>
          </View>
        ) : null}
        {drill.mxFocus ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 20, backgroundColor: colors.primary + "12" }}>
            <DirtBikeIcon size={11} color={colors.primaryText} />
            <Text style={{ fontSize: 11, color: colors.primaryText, fontFamily: "Roboto_500Medium" }} numberOfLines={1}>{drill.mxFocus}</Text>
          </View>
        ) : null}
      </View>

      {expanded && drill.cues?.length > 0 && (
        <View style={{ marginHorizontal: 14, marginBottom: 13 }}>
          <Text style={{ fontSize: 12, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 5 }}>Technique Cues</Text>
          {drill.cues.map((cue, i) => (
            <View key={i} style={{ flexDirection: "row", gap: 8, marginBottom: 3, alignItems: "flex-start" }}>
              <Text style={{ fontSize: 13, color: phaseColor, fontFamily: "Roboto_700Bold", lineHeight: 18 }}>·</Text>
              <Text style={{ flex: 1, fontSize: 13, color: colors.foreground, fontFamily: "Roboto_400Regular", lineHeight: 18 }}>{cue}</Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

// ─── Coach: Tip Card ─────────────────────────────────────────────────────────

function splitTipSentences(text: string): string[] {
  const parts = text.split(/[.!?]\s+/).reduce<string[]>((acc, seg, i, arr) => {
    if (i < arr.length - 1) acc.push(seg + ".");
    else if (seg.trim()) acc.push(seg.trim());
    return acc;
  }, []).filter(Boolean);
  return parts.length > 1 ? parts : [text];
}

function TipCard({ icon, label, labelColor, text, colors }: {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  labelColor: string;
  text: string;
  colors: ReturnType<typeof useColors>;
}) {
  const bullets = splitTipSentences(text);
  return (
    <View style={{ borderRadius: 12, backgroundColor: colors.card, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, padding: 14 }}>
      <View style={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }}>
        <Feather name={icon} size={18} color={labelColor} style={{ marginTop: 1 }} />
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 13, fontWeight: "700", color: labelColor, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 5 }}>{label}</Text>
          {bullets.length > 1 ? (
            <View style={{ gap: 3 }}>
              {bullets.map((b, i) => (
                <View key={i} style={{ flexDirection: "row", gap: 7, alignItems: "flex-start" }}>
                  <Text style={{ fontSize: 13, color: labelColor, fontFamily: "Roboto_700Bold", lineHeight: 18 }}>·</Text>
                  <Text style={{ flex: 1, fontSize: 13, color: colors.foreground, fontFamily: "Roboto_400Regular", lineHeight: 18 }}>{b}</Text>
                </View>
              ))}
            </View>
          ) : (
            <Text style={{ fontSize: 13, color: colors.foreground, fontFamily: "Roboto_400Regular", lineHeight: 18 }}>{text}</Text>
          )}
        </View>
      </View>
    </View>
  );
}

const WORKOUT_TYPE_META: Record<WorkoutType, { label: string; icon: keyof typeof Feather.glyphMap }> = {
  gym:  { label: "Gym Workout",  icon: "activity" },
  bike: { label: "On the Bike",  icon: "wind" },
};

// ─── Coach: Plan Screen ───────────────────────────────────────────────────────

function PlanScreen({ plan, workoutType, onReset, colors, insets }: {
  plan: WorkoutPlan;
  workoutType: WorkoutType;
  onReset: () => void;
  colors: ReturnType<typeof useColors>;
  insets: ReturnType<typeof useSafeAreaInsets>;
}) {
  const bottomSpace = useBottomSpace();
  const typeMeta = WORKOUT_TYPE_META[workoutType];
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, gap: 16, paddingBottom: bottomSpace }}>
      {/* Plan header */}
      <View style={{ borderRadius: 14, overflow: "hidden", borderWidth: 1.5, borderColor: colors.primary + "44" }}>
        <View style={{ padding: 16, backgroundColor: colors.primary + "12" }}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", marginBottom: 8 }}>
            <Text style={{ flex: 1, fontSize: 20, fontWeight: "800", color: colors.foreground, fontFamily: "Roboto_700Bold", letterSpacing: -0.5, lineHeight: 24 }}>
              {plan.planTitle}
            </Text>
            <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 20, backgroundColor: colors.primary, marginLeft: 10 }}>
              <Text style={{ fontSize: 12, fontWeight: "700", color: "#fff", fontFamily: "Roboto_700Bold" }}>{plan.totalMinutes} min</Text>
            </View>
          </View>
          {/* Workout type badge */}
          <View style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 20, backgroundColor: colors.primary + "22", marginBottom: 10 }}>
            <Feather name={typeMeta.icon} size={12} color={colors.primaryText} />
            <Text style={{ fontSize: 11, fontWeight: "700", color: colors.primaryText, fontFamily: "Roboto_700Bold" }}>{typeMeta.label}</Text>
          </View>
          {/* Focus tags */}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginBottom: 12 }}>
            {(plan.focus ?? []).map((f, i) => (
              <View key={i} style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, backgroundColor: colors.primary + "25" }}>
                <Text style={{ fontSize: 11, fontWeight: "700", color: colors.primaryText, fontFamily: "Roboto_700Bold" }}>{f}</Text>
              </View>
            ))}
          </View>
          {/* MX relevance — bullet list */}
          {Array.isArray(plan.mxRelevance) ? (
            <View style={{ gap: 3 }}>
              {(plan.mxRelevance as string[]).map((bullet, i) => (
                <View key={i} style={{ flexDirection: "row", gap: 7, alignItems: "flex-start" }}>
                  <Text style={{ fontSize: 13, color: colors.primaryText, fontFamily: "Roboto_700Bold", lineHeight: 19 }}>·</Text>
                  <Text style={{ flex: 1, fontSize: 13, color: colors.foreground, fontFamily: "Roboto_400Regular", lineHeight: 19 }}>{bullet}</Text>
                </View>
              ))}
            </View>
          ) : (
            <Text style={{ fontSize: 13, color: colors.foreground, fontFamily: "Roboto_400Regular", lineHeight: 19 }}>{plan.mxRelevance as string}</Text>
          )}
        </View>
        {/* Phase overview strip */}
        <View style={{ flexDirection: "row", borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border + "80" }}>
          {(plan.phases ?? []).map((phase, i) => (
            <View key={i} style={{ flex: 1, padding: 8, alignItems: "center", borderRightWidth: i < plan.phases.length - 1 ? StyleSheet.hairlineWidth : 0, borderRightColor: colors.border + "60" }}>
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: phase.phaseColor, marginBottom: 3 }} />
              <Text style={{ fontSize: 11, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", textAlign: "center" }}>{phase.name}</Text>
              <Text style={{ fontSize: 10, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>{phase.duration}m</Text>
            </View>
          ))}
        </View>
      </View>

      {/* Phases + exercises or drill blocks */}
      {(plan.phases ?? []).map((phase, pi) => (
        <View key={pi} style={{ gap: 10 }}>
          {/* Phase header */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: phase.phaseColor }} />
            <Text style={{ fontSize: 14, fontWeight: "800", color: phase.phaseColor, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 1, flex: 1 }}>
              {phase.name}
            </Text>
            <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 10, backgroundColor: phase.phaseColor + "20" }}>
              <Text style={{ fontSize: 11, fontWeight: "700", color: phase.phaseColor, fontFamily: "Roboto_700Bold" }}>{phase.duration} min</Text>
            </View>
          </View>
          {/* Exercise cards or drill blocks */}
          {Array.isArray(phase.drillBlocks) && phase.drillBlocks.length > 0
            ? phase.drillBlocks.map((drill, di) => (
                <DrillCard key={di} drill={drill} phaseColor={phase.phaseColor} colors={colors} />
              ))
            : (phase.exercises ?? []).map((ex, ei) => (
                <ExerciseCard key={ei} ex={ex} phaseColor={phase.phaseColor} index={ei} colors={colors} />
              ))
          }
        </View>
      ))}

      {/* Footer tips */}
      {plan.proTip && (
        <TipCard icon="award" label="Pro Tip" labelColor={colors.primary} text={plan.proTip} colors={colors} />
      )}
      {plan.nutritionTip && (
        <TipCard icon="battery-charging" label="Nutrition" labelColor="#22c55e" text={plan.nutritionTip} colors={colors} />
      )}
      {plan.recoveryTip && (
        <TipCard icon="moon" label="Recovery" labelColor="#8b5cf6" text={plan.recoveryTip} colors={colors} />
      )}

      {/* New plan button */}
      <Pressable onPress={() => Alert.alert("Start a new plan?", "This plan will be replaced.", [
        { text: "Keep this plan", style: "cancel" },
        { text: "New plan", style: "destructive", onPress: onReset },
      ])} style={({ pressed }) => ({ marginTop: 4, borderRadius: 12, borderWidth: 1.5, borderColor: colors.primary, paddingVertical: 14, alignItems: "center", opacity: pressed ? 0.7 : 1 })}>
        <Text style={{ fontSize: 15, fontWeight: "700", color: colors.primaryText, fontFamily: "Roboto_700Bold" }}>New plan</Text>
      </Pressable>
    </ScrollView>
  );
}

// ─── Coach: Loading Screen ────────────────────────────────────────────────────

function LoadingScreen({ colors, insets }: { colors: ReturnType<typeof useColors>; insets: ReturnType<typeof useSafeAreaInsets> }) {
  const [msgIdx, setMsgIdx] = useState(0);
  const fadeAnim = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    const interval = setInterval(() => {
      Animated.sequence([
        Animated.timing(fadeAnim, { toValue: 0, duration: 300, useNativeDriver: true }),
        Animated.timing(fadeAnim, { toValue: 1, duration: 300, useNativeDriver: true }),
      ]).start();
      setMsgIdx(i => (i + 1) % LOADING_MESSAGES.length);
    }, 2200);
    return () => clearInterval(interval);
  }, []);

  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 40, gap: 24 }}>
      {/* Animated logo / spinner */}
      <View style={{ width: 80, height: 80, borderRadius: 40, backgroundColor: colors.primary + "20", alignItems: "center", justifyContent: "center" }}>
        <ActivityIndicator size="large" color={colors.primaryText} />
      </View>
      <View style={{ alignItems: "center", gap: 8 }}>
        <Text style={{ fontSize: 18, fontWeight: "800", color: colors.foreground, fontFamily: "Roboto_700Bold", textAlign: "center" }}>
          Building Your Plan
        </Text>
        <Animated.Text style={{ fontSize: 14, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", textAlign: "center", opacity: fadeAnim }}>
          {LOADING_MESSAGES[msgIdx]}
        </Animated.Text>
      </View>
      <Text style={{ fontSize: 11, color: colors.mutedForeground + "80", fontFamily: "Roboto_400Regular", textAlign: "center" }}>
        Claude is consulting professional MX training protocols…
      </Text>
    </View>
  );
}

// ─── Coach: Input Screen ──────────────────────────────────────────────────────

const WORKOUT_TYPES: { key: WorkoutType; icon: keyof typeof Feather.glyphMap; label: string }[] = [
  { key: "gym",  icon: "activity", label: "Gym Workout" },
  { key: "bike", icon: "wind", label: "On the Bike" },
];

const DURATION_LABEL: Record<WorkoutType, string> = {
  gym:  "Total Time",
  bike: "Practice Time",
};

const LAST_WORKOUT_TYPE_KEY = "last_workout_type_v1";

const SUGGESTIONS_BY_TYPE: Record<WorkoutType | "default", string[]> = {
  default: [
    "Reduce arm pump on long motos",
    "Improve explosive holeshot speed",
    "Better core stability in whoops",
    "Increase overall moto endurance",
    "Strengthen grip and wrist control",
  ],
  gym: [
    "Reduce arm pump with targeted forearm training",
    "Build explosive holeshot power with plyometrics",
    "Core stability for whoops and rhythm sections",
    "Grip strength and wrist endurance",
    "Increase moto cardio endurance",
  ],
  bike: [
    "Improve gate start reaction time",
    "Rut riding confidence and line choice",
    "Corner entry and exit speed",
    "Scrub technique over jumps",
    "Whoops section momentum and flow",
  ],
};

function InputScreen({ onGenerate, colors, insets }: {
  onGenerate: (goal: string, duration: number, workoutType: WorkoutType) => void;
  colors: ReturnType<typeof useColors>;
  insets: ReturnType<typeof useSafeAreaInsets>;
}) {
  const bottomSpace = useBottomSpace();
  const [goal, setGoal]               = useState("");
  const [duration, setDuration]       = useState<number | null>(null);
  const [workoutType, setWorkoutType] = useState<WorkoutType | null>(null);

  useEffect(() => {
    AsyncStorage.getItem(LAST_WORKOUT_TYPE_KEY).then(val => {
      if (val === "gym" || val === "bike") {
        setWorkoutType(val);
      } else if (val === "mix") {
        setWorkoutType("gym");
      }
    }).catch(() => {});
  }, []);

  const handleSetWorkoutType = useCallback((wt: WorkoutType) => {
    setWorkoutType(wt);
    AsyncStorage.setItem(LAST_WORKOUT_TYPE_KEY, wt).catch(() => {});
  }, []);

  const canGenerate = goal.trim().length > 10 && duration !== null && workoutType !== null;

  const suggestions = workoutType ? SUGGESTIONS_BY_TYPE[workoutType] : SUGGESTIONS_BY_TYPE.default;

  const durationLabel = workoutType ? DURATION_LABEL[workoutType] : "How long do you have?";

  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20, gap: 24, paddingBottom: bottomSpace }}>
        {/* Hero */}
        <View style={{ alignItems: "center", gap: 8, paddingTop: 8 }}>
          <View style={{ width: 64, height: 64, borderRadius: 32, backgroundColor: colors.primary + "20", alignItems: "center", justifyContent: "center" }}>
            <DirtBikeIcon size={44} color={colors.primaryText} />
          </View>
          <Text style={{ fontSize: 22, fontWeight: "800", color: colors.foreground, fontFamily: "Roboto_700Bold", textAlign: "center", letterSpacing: -0.5 }}>
            MX Training Coach
          </Text>
          <Text style={{ fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", textAlign: "center", lineHeight: 19 }}>
            AI-powered workouts built exclusively for{"\n"}Supercross and Motocross racers
          </Text>
        </View>

        {/* Goal input */}
        <View style={{ gap: 10 }}>
          <Text style={{ fontSize: 13, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>
            What do you want to improve?
          </Text>
          <TextInput
            value={goal}
            onChangeText={setGoal}
            placeholder="e.g. I get bad arm pump in the last 10 minutes of a moto and my grip strength falls apart in rutted corners…"
            placeholderTextColor={colors.mutedForeground + "80"}
            multiline
            numberOfLines={4}
            style={{
              borderRadius: 12, borderWidth: 1.5,
              borderColor: goal.trim().length > 0 ? colors.primary + "80" : colors.border,
              backgroundColor: colors.card, padding: 14,
              fontSize: 14, color: colors.foreground, fontFamily: "Roboto_400Regular",
              lineHeight: 20, minHeight: 110, textAlignVertical: "top",
            }}
          />
          {/* Quick suggestions */}
          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_500Medium" }}>
              {workoutType ? `Quick picks for ${WORKOUT_TYPE_META[workoutType].label.toLowerCase()}:` : "Quick picks:"}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {suggestions.map((s, i) => (
                <Pressable key={i} onPress={() => setGoal(s)} style={({ pressed }) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 20, backgroundColor: colors.muted, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, opacity: pressed ? 0.7 : 1 })}>
                  <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_500Medium" }}>{s}</Text>
                </Pressable>
              ))}
            </View>
          </View>
        </View>

        {/* Workout type selector */}
        <View style={{ gap: 10 }}>
          <Text style={{ fontSize: 13, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>
            What kind of session?
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {WORKOUT_TYPES.map(wt => {
              const active = workoutType === wt.key;
              return (
                <Pressable
                  key={wt.key}
                  onPress={() => handleSetWorkoutType(wt.key)}
                  style={({ pressed }) => ({
                    flex: 1, paddingVertical: 12, paddingHorizontal: 6, borderRadius: 12,
                    backgroundColor: active ? colors.primary : colors.muted,
                    borderWidth: active ? 0 : StyleSheet.hairlineWidth, borderColor: colors.border,
                    alignItems: "center", gap: 4, opacity: pressed ? 0.75 : 1,
                  })}
                >
                  <Feather name={wt.icon} size={18} color={active ? "#fff" : colors.foreground} />
                  <Text style={{ fontSize: 11, fontWeight: "700", color: active ? "#fff" : colors.foreground, fontFamily: "Roboto_700Bold", textAlign: "center", lineHeight: 14 }}>{wt.label}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* Duration picker */}
        <View style={{ gap: 10 }}>
          <Text style={{ fontSize: 13, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>
            {durationLabel}
          </Text>
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            {DURATION_OPTIONS.map(d => {
              const active = duration === d;
              return (
                <Pressable key={d} onPress={() => setDuration(d)} style={({ pressed }) => ({
                  flex: 1, minWidth: "18%", paddingVertical: 12, borderRadius: 10,
                  backgroundColor: active ? colors.primary : colors.muted,
                  borderWidth: active ? 0 : StyleSheet.hairlineWidth, borderColor: colors.border,
                  alignItems: "center", opacity: pressed ? 0.7 : 1,
                })}>
                  <Text style={{ fontSize: 14, fontWeight: "800", color: active ? "#fff" : colors.foreground, fontFamily: "Roboto_700Bold" }}>{d}</Text>
                  <Text style={{ fontSize: 9, color: active ? "#fff" : colors.mutedForeground, fontFamily: "Roboto_500Medium", textTransform: "uppercase", letterSpacing: 0.3 }}>min</Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* Generate button */}
        <Pressable
          disabled={!canGenerate}
          onPress={() => onGenerate(goal.trim(), duration!, workoutType!)}
          style={({ pressed }) => ({
            borderRadius: 14, paddingVertical: 16, alignItems: "center",
            backgroundColor: canGenerate ? colors.primary : colors.muted,
            opacity: pressed ? 0.8 : 1,
          })}
        >
          <Text style={{ fontSize: 16, fontWeight: "800", color: canGenerate ? "#fff" : colors.mutedForeground, fontFamily: "Roboto_700Bold" }}>
            Generate My Plan
          </Text>
          {!canGenerate && (
            <Text style={{ fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginTop: 2 }}>
              {goal.trim().length === 0
                ? "Describe what you want to improve"
                : goal.trim().length <= 10
                ? "Add a bit more detail"
                : !workoutType
                ? "Select a session type above"
                : "Pick a duration above"}
            </Text>
          )}
        </Pressable>

        {/* Powered by notice */}
        <Text style={{ fontSize: 11, color: colors.mutedForeground + "70", fontFamily: "Roboto_400Regular", textAlign: "center" }}>
          Powered by Claude AI · Trained on professional MX/SX conditioning programs
        </Text>

        {/* Disclaimer */}
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 7, backgroundColor: colors.muted, borderRadius: 10, padding: 12, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
          <Feather name="info" size={12} color={colors.mutedForeground} style={{ marginTop: 1, flexShrink: 0 }} />
          <Text style={{ flex: 1, fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", lineHeight: 16 }}>
            <Text style={{ fontFamily: "Roboto_700Bold" }}>For informational purposes only.</Text>
            {" "}AI-generated training plans are suggestions and may not be suitable for your fitness level or health condition. Consult a certified personal trainer before starting any new gym program, and always ride within your ability level under the guidance of a qualified coach.
          </Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

// ─── Main screen ──────────────────────────────────────────────────────────────

export default function TrainScreen() {
  const colors  = useColors();
  const insets  = useSafeAreaInsets();
  const bottomSpace = useBottomSpace();
  const router  = useRouter();
  const { isAuthenticated, isLoading: authLoading, activeProfiles, riderFetch, account } = useRiderAuth();

  // ── Tab mode ────────────────────────────────────────────────────────────────
  const [tabMode, setTabMode] = useState<TabMode>("track");

  // ── Track data ───────────────────────────────────────────────────────────────
  const [tracks, setTracks]             = useState<TrackItem[]>([]);
  const [trackLoading, setTrackLoading] = useState(() => activeProfiles.length > 0);
  const [refreshing, setRefreshing]     = useState(false);
  const [trackError, setTrackError]     = useState<string | null>(null);
  const [selectedTrack, setSelectedTrack]     = useState<string | null>(null);
  const [selectedDate, setSelectedDate]       = useState<string | null>(null);
  const [selectedSession, setSelectedSession] = useState<string | null>(null);

  // ── Live PB flash (open-practice sessions only) ───────────────────────────
  const [liveLaps, setLiveLaps]         = useState<LapEntry[] | null>(null);
  const [pbFlash, setPbFlash]           = useState(false);
  const prevBestMsRef  = useRef<number | null>(null);
  const isFirstPollRef = useRef(true);
  const pbTimerRef     = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pbAnim         = useRef(new Animated.Value(0)).current;

  // ── Coach data ───────────────────────────────────────────────────────────────
  const [coachState, setCoachState]     = useState<CoachState>("input");
  const [plan, setPlan]                 = useState<WorkoutPlan | null>(null);
  const [savedWorkoutType, setSavedWorkoutType] = useState<WorkoutType>("gym");
  const [coachError, setCoachError]     = useState<string | null>(null);
  const [planStorageReady, setPlanStorageReady] = useState(false);

  const planStorageKey = account ? `workout_plan_v2_${account.id}` : null;

  // Load persisted plan whenever the account changes.
  // Always reset in-memory state first so a prior rider's plan never bleeds
  // into a new session (logout, account switch).
  useEffect(() => {
    if (authLoading) return;

    setPlan(null);
    setCoachState("input");
    setSavedWorkoutType("gym");
    setPlanStorageReady(false);

    if (!planStorageKey) {
      setPlanStorageReady(true);
      return;
    }

    async function loadSavedPlan() {
      try {
        const raw = await AsyncStorage.getItem(planStorageKey!);
        if (raw) {
          const saved = JSON.parse(raw);
          // A saved plan the screen can't draw would crash this tab on every visit: drop it.
          if (!usablePlan(saved && typeof saved === "object" && "plan" in saved ? saved.plan : saved)) {
            await AsyncStorage.removeItem(planStorageKey!).catch(() => {});
            return;
          }
          // Support new format { plan, workoutType } and old format (raw WorkoutPlan)
          if (saved && typeof saved === "object" && "plan" in saved) {
            setPlan(saved.plan as WorkoutPlan);
            const rawType = saved.workoutType as string;
            setSavedWorkoutType((rawType === "gym" || rawType === "bike") ? rawType : "gym");
          } else {
            // Legacy: treat as gym plan
            setPlan(saved as WorkoutPlan);
            setSavedWorkoutType("gym");
          }
          setCoachState("plan");
        } else {
          setPlan(null);
          setCoachState("input");
        }
      } catch {
        setPlan(null);
        setCoachState("input");
      } finally {
        setPlanStorageReady(true);
      }
    }
    void loadSavedPlan();
  }, [authLoading, planStorageKey]);

  const primaryProfile = activeProfiles[0] ?? null;
  const activeProfileKey = activeProfiles.map(profile => profile.id).join(",");

  // ── Load track data ──────────────────────────────────────────────────────────
  const loadData = useCallback(async () => {
    if (activeProfiles.length === 0) return;
    setTrackError(null);
    setTrackLoading(true);
    try {
      const responses = await Promise.all(activeProfiles.flatMap(profile => [
        riderFetch(`/api/rider/profiles/${profile.id}/practice`),
        riderFetch(`/api/rider/profiles/${profile.id}/event-practice`),
      ]));
      // Nothing came back at all (server trouble, signed out): that isn't "no laps yet".
      if (responses.every(r => !r.ok)) throw new Error("practice load failed");
      const built: TrackItem[] = [];
      const isMultiProfile = activeProfiles.length > 1;

      for (let profileIndex = 0; profileIndex < activeProfiles.length; profileIndex++) {
        const profile = activeProfiles[profileIndex];
        const riderName = `${profile.firstName} ${profile.lastName}`.trim();
        const practiceRes = responses[profileIndex * 2];
        const eventPracticeRes = responses[profileIndex * 2 + 1];

        if (eventPracticeRes.ok) {
          const { events } = await eventPracticeRes.json();
          for (const ev of (events ?? [])) {
            const sessions: SessionItem[] = (ev.sessions ?? []).map((s: any) => ({
              key: `event-moto-${s.motoId}-rider-${profile.id}`,
              label: s.sessionName,
              status: s.status,
              riderId: profile.id,
              myLaps: (s.myLaps ?? []).sort((a: LapEntry, b: LapEntry) => a.lapNumber - b.lapNumber),
              bestLapMs: s.myLaps?.length ? (() => { const v = (s.myLaps as LapEntry[]).filter(l => isLapEligible(l.lapNumber, ev.raceStyle) && (l.lapTimeMs ?? 0) > 0); return v.length ? Math.min(...v.map(l => l.lapTimeMs!)) : null; })() : null,
              leaderboard: s.leaderboard ?? [],
              startedAt: ev.eventDate ?? null,
              raceStyle: ev.raceStyle ?? null,
            }));
            if (sessions.length === 0) continue;
            // Events: single date group keyed by event date
            const evDateKey = ev.eventDate ? dateKey(ev.eventDate) : "event";
            const evDateLabel = ev.eventDate ? dateLabel(ev.eventDate) : "Event Date";
            built.push({
              key: `event-${ev.eventId}-rider-${profile.id}`,
              label: ev.eventName,
              sublabel: [isMultiProfile ? riderName : null, fmtDate(ev.eventDate), ev.eventState].filter(Boolean).join(" · "),
              sessions,
              dates: [{ key: evDateKey, label: evDateLabel, sessions }],
            });
          }
        }

        if (practiceRes.ok) {
          const { sessions: standaloneSessions } = await practiceRes.json();
          if ((standaloneSessions ?? []).length > 0) {
            // Group standalone sessions by venue name so each track gets its own chip
            const venueMap = new Map<string, any[]>();
            for (const s of standaloneSessions as any[]) {
              const venue: string = s.venueName?.trim() || "Unknown Track";
              if (!venueMap.has(venue)) venueMap.set(venue, []);
              venueMap.get(venue)!.push(s);
            }
            for (const [venue, venueSessions] of venueMap) {
              const allSessions: SessionItem[] = venueSessions
                .map((s: any) => ({
                  key: `practice-${s.sessionId}-rider-${profile.id}`,
                  label: s.sessionName,
                  status: s.endedAt ? "completed" : "in_progress",
                  riderId: profile.id,
                  practiceSessionId: Number(s.sessionId),
                  myLaps: (s.laps ?? []).sort((a: LapEntry, b: LapEntry) => a.lapNumber - b.lapNumber),
                  bestLapMs: s.laps?.length ? (() => { const v = (s.laps as LapEntry[]).filter(l => (l.lapTimeMs ?? 0) > 0); return v.length ? Math.min(...v.map(l => l.lapTimeMs!)) : null; })() : null,
                  leaderboard: undefined,
                  startedAt: s.startedAt ?? null,
                }))
                .sort((a, b) => {
                  const aTime = a.startedAt ? Date.parse(a.startedAt) : 0;
                  const bTime = b.startedAt ? Date.parse(b.startedAt) : 0;
                  return bTime - aTime;
                });
              // Group by date (descending — newest date first)
              const dateMap = new Map<string, SessionItem[]>();
              for (const s of allSessions) {
                const dk = dateKey(s.startedAt);
                if (!dateMap.has(dk)) dateMap.set(dk, []);
                dateMap.get(dk)!.push(s);
              }
              const dates: DateGroup[] = Array.from(dateMap.entries())
                .sort(([a], [b]) => b.localeCompare(a)) // newest date first
                .map(([dk, dateSessions]) => ({
                  key: dk,
                  label: dateLabel(dateSessions[0].startedAt),
                  sessions: dateSessions,
                }));
              const sessionCount = `${venueSessions.length} session${venueSessions.length !== 1 ? "s" : ""}`;
              built.push({
                key: `venue-${venue}-rider-${profile.id}`,
                label: venue,
                sublabel: [isMultiProfile ? riderName : null, sessionCount].filter(Boolean).join(" · "),
                sessions: allSessions,
                dates,
              });
            }
          }
        }
      }

      // Put the track with the latest activity first, including when another
      // selected rider owns the newest session.
      built.sort((a, b) => {
        const latest = (track: TrackItem) => track.sessions.reduce((max, session) => {
          const time = session.startedAt ? Date.parse(session.startedAt) : 0;
          return Number.isFinite(time) ? Math.max(max, time) : max;
        }, 0);
        return latest(b) - latest(a) || a.label.localeCompare(b.label);
      });

      setTracks(built);
      if (built.length > 0) {
        const nextTrack = built.find(track => track.key === selectedTrack) ?? built[0];
        const nextDate = nextTrack.dates.find(date => date.key === selectedDate) ?? nextTrack.dates[0] ?? null;
        const nextSession = nextDate?.sessions.find(session => session.key === selectedSession)
          ?? nextDate?.sessions[0]
          ?? null;
        setSelectedTrack(nextTrack.key);
        setSelectedDate(nextDate?.key ?? null);
        setSelectedSession(nextSession?.key ?? null);
      } else {
        setSelectedTrack(null);
        setSelectedDate(null);
        setSelectedSession(null);
      }
    } catch {
      setTrackError("Couldn't load practice data. Pull to refresh.");
    } finally {
      setTrackLoading(false);
    }
  }, [activeProfileKey, riderFetch, selectedTrack, selectedDate, selectedSession]);

  useEffect(() => {
    if (isAuthenticated && primaryProfile) void loadData();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, activeProfileKey]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await loadData();
    setRefreshing(false);
  }, [loadData]);

  // ── Coach generation ──────────────────────────────────────────────────────────
  const lastRequest = useRef<{ goal: string; duration: number; workoutType: WorkoutType } | null>(null);
  const handleGenerate = useCallback(async (goal: string, duration: number, workoutType: WorkoutType) => {
    lastRequest.current = { goal, duration, workoutType };
    setCoachState("loading");
    setCoachError(null);
    try {
      const res = await riderFetch("/api/rider/training-plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal, durationMinutes: duration, workoutType }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as any).error ?? "Couldn't create a plan");
      }
      const data: WorkoutPlan = await res.json();
      if (!usablePlan(data)) throw new Error("The plan didn't come through properly. Try again.");
      setPlan(data);
      setSavedWorkoutType(workoutType);
      setCoachState("plan");
      if (planStorageKey) {
        AsyncStorage.setItem(planStorageKey, JSON.stringify({ plan: data, workoutType })).catch(() => {});
      }
    } catch (e: any) {
      setCoachError(e instanceof TypeError ? NETWORK_ERROR_MESSAGE : (e?.message ?? "Couldn't create your plan. Try again in a moment."));
      setCoachState("error");
    }
  }, [riderFetch, planStorageKey]);

  const handleResetPlan = useCallback(() => {
    setPlan(null);
    setSavedWorkoutType("gym");
    setCoachState("input");
    if (planStorageKey) {
      AsyncStorage.removeItem(planStorageKey).catch(() => {});
    }
  }, [planStorageKey]);

  // ── Derived track data ────────────────────────────────────────────────────────
  const currentTrack   = useMemo(() => tracks.find(t => t.key === selectedTrack) ?? null, [tracks, selectedTrack]);
  const currentDate    = useMemo(() => currentTrack?.dates.find(d => d.key === selectedDate) ?? currentTrack?.dates[0] ?? null, [currentTrack, selectedDate]);
  const currentSession = useMemo(() => currentDate?.sessions.find(s => s.key === selectedSession) ?? null, [currentDate, selectedSession]);

  const handleTrackSelect = useCallback((key: string) => {
    setSelectedTrack(key);
    const track = tracks.find(t => t.key === key);
    const firstDate = track?.dates[0] ?? null;
    setSelectedDate(firstDate?.key ?? null);
    if (firstDate?.sessions.length) setSelectedSession(firstDate.sessions[0].key);
    else setSelectedSession(null);
  }, [tracks]);

  const handleDateSelect = useCallback((key: string) => {
    setSelectedDate(key);
    const date = currentTrack?.dates.find(d => d.key === key);
    if (date?.sessions.length) setSelectedSession(date.sessions[0].key);
  }, [currentTrack]);

  // Live laps are only fetched while this tab is the one on screen.
  // Also paused while the app is in the background; polls again at once on return.
  const focused = useScreenVisible();

  // ── Poll for live lap updates when an open-practice session is in progress ──
  useEffect(() => {
    let cancelled = false;
    setLiveLaps(null);
    setPbFlash(false);
    pbAnim.setValue(0);
    if (pbTimerRef.current) clearTimeout(pbTimerRef.current);

    // A session nobody ended stays "in progress" forever: only one started in the
    // last 12 hours is treated as live (it used to be polled every 3 s for good).
    const startedMs = currentSession?.startedAt ? Date.parse(currentSession.startedAt) : NaN;
    const recent = !Number.isFinite(startedMs) || Date.now() - startedMs < 12 * 3_600_000;
    const isLive = currentSession?.status === "in_progress" && recent;
    const sessionId = currentSession?.practiceSessionId;
    const riderId = currentSession?.riderId;
    if (!isLive || !focused || sessionId == null || riderId == null) return;

    // Baseline: best lap across all other sessions on the same track
    const otherSessions = (currentTrack?.sessions ?? []).filter(s => s.key !== currentSession.key);
    const otherBests    = otherSessions
      .map(s => s.bestLapMs)
      .filter((ms): ms is number => ms != null && ms > 0);
    prevBestMsRef.current  = otherBests.length ? Math.min(...otherBests) : null;
    isFirstPollRef.current = true;

    async function poll() {
      try {
        const res = await riderFetch(`/api/rider/profiles/${riderId}/practice`);
        if (cancelled || !res.ok) return;
        const { sessions } = await res.json() as { sessions: any[] };
        if (cancelled) return;
        const found = sessions.find((s: any) => Number(s.sessionId) === sessionId);
        if (!found) return;

        const laps: LapEntry[] = ((found.laps ?? []) as LapEntry[])
          .filter(l => (l.lapTimeMs ?? 0) > 0)
          .sort((a, b) => a.lapNumber - b.lapNumber);
        setLiveLaps(laps);

        const eligibleLaps = laps.filter(l => isLapEligible(l.lapNumber, currentSession?.raceStyle));
        const newBest = eligibleLaps.length
          ? Math.min(...eligibleLaps.map(l => l.lapTimeMs!))
          : null;

        if (isFirstPollRef.current) {
          isFirstPollRef.current = false;
          if (newBest != null) {
            prevBestMsRef.current = prevBestMsRef.current == null
              ? newBest
              : Math.min(prevBestMsRef.current, newBest);
          }
          return;
        }

        if (newBest != null) {
          const baseline = prevBestMsRef.current;
          if (baseline == null || newBest < baseline) {
            prevBestMsRef.current = newBest;
            if (pbTimerRef.current) clearTimeout(pbTimerRef.current);
            setPbFlash(true);
            Animated.sequence([
              Animated.timing(pbAnim, { toValue: 1, duration: 180, useNativeDriver: true }),
              Animated.timing(pbAnim, { toValue: 0.6, duration: 120, useNativeDriver: true }),
              Animated.timing(pbAnim, { toValue: 1, duration: 120, useNativeDriver: true }),
            ]).start();
            pbTimerRef.current = setTimeout(() => {
              setPbFlash(false);
              pbAnim.setValue(0);
            }, 3500);
          }
        }
      } catch { /* ignore network errors */ }
    }

    void poll();
    const interval = setInterval(() => void poll(), 3000);
    return () => {
      cancelled = true;
      clearInterval(interval);
      if (pbTimerRef.current) clearTimeout(pbTimerRef.current);
    };
  }, [
    focused,
    currentSession?.key,
    currentSession?.status,
    currentSession?.riderId,
    currentSession?.practiceSessionId,
    currentTrack?.sessions,
    riderFetch,
    pbAnim,
  ]);

  // Stats always span the whole track (all dates) so "Best Ever" is truly all-time at that track
  const displaySessions = currentTrack?.sessions ?? [];
  const totalLaps       = displaySessions.reduce((n, s) => n + s.myLaps.filter(l => (l.lapTimeMs ?? 0) > 0).length, 0);
  const allBests        = displaySessions.map(s => s.bestLapMs).filter((ms): ms is number => ms != null && ms > 0);
  const overallBest     = allBests.length ? Math.min(...allBests) : null;

  const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    header:    { paddingTop: insets.top + 16, paddingHorizontal: 20, paddingBottom: 12, backgroundColor: colors.card, borderBottomWidth: 1, borderBottomColor: colors.border },
    statsRow:  { flexDirection: "row", gap: 10, marginTop: 14 },
    statBox:   { flex: 1, backgroundColor: colors.muted, borderRadius: 10, padding: 12, alignItems: "center" },
    statValue: { fontSize: 18, fontWeight: "700", color: colors.primaryText, fontFamily: "Roboto_700Bold" },
    statLabel: { fontSize: 10, color: colors.mutedForeground, fontFamily: "Roboto_500Medium", marginTop: 2, textTransform: "uppercase", letterSpacing: 0.5 },
    segControl: { flexDirection: "row", margin: 16, borderRadius: 999, backgroundColor: colors.muted, padding: 4, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
    segBtn:    { flex: 1, paddingVertical: 9, borderRadius: 999, alignItems: "center" },
    pickerRow: { paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
    pickerLabel: { fontSize: 12, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.8, paddingHorizontal: 16, marginBottom: 6 },
    footer:    { height: bottomSpace },
  });

  if (authLoading) {
    return <View style={[styles.container, { flex: 1, alignItems: "center", justifyContent: "center" }]}><ActivityIndicator color={colors.primaryText} /></View>;
  }

  if (!isAuthenticated) {
    return (
      <View style={[styles.container, { flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 8 }]}>
        <Feather name="activity" size={48} color={colors.mutedForeground} />
        <Text style={{ fontSize: 18, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold", textAlign: "center" }}>Your training lives here</Text>
        <Text style={{ fontSize: 14, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", textAlign: "center", lineHeight: 20 }}>Sign in to see your practice sessions and lap times.</Text>
        <PressableScale style={{ marginTop: 12, backgroundColor: colors.primary, paddingHorizontal: 28, paddingVertical: 12, borderRadius: 10 }} onPress={() => router.push("/(tabs)/profile")}>
          <Text style={{ color: "#fff", fontSize: 15, fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Sign In</Text>
        </PressableScale>
      </View>
    );
  }

  if (!primaryProfile) {
    return <NoProfileLinked />;
  }

  return (
    <View style={styles.container}>
      {/* ── Shared header ── */}
      <View style={styles.header}>
        <BrandBar />
        <Text style={{ fontSize: 26, fontWeight: "800", color: colors.foreground, fontFamily: "Barlow_800ExtraBold", letterSpacing: 1, textTransform: "uppercase" }}>Train</Text>

        {/* Segmented control: Laps (practice lap sessions) | Workouts (AI training plan) */}
        <View style={[styles.segControl, { marginTop: 14, marginHorizontal: 0 }]}>
          {(["track", "coach"] as TabMode[]).map(mode => {
            const active = tabMode === mode;
            return (
              <PressableScale key={mode} onPress={() => setTabMode(mode)} accessibilityRole="tab" accessibilityState={{ selected: active }} style={[styles.segBtn, { backgroundColor: active ? colors.primary : "transparent" }]}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <Feather name={mode === "track" ? "activity" : "cpu"} size={13} color={active ? "#fff" : colors.mutedForeground} />
                  <Text style={{ fontSize: 13, fontWeight: "700", color: active ? "#fff" : colors.mutedForeground, fontFamily: "Roboto_700Bold" }}>
                    {mode === "track" ? "Laps" : "Workouts"}
                  </Text>
                </View>
              </PressableScale>
            );
          })}
        </View>

        {/* Track-mode stats (only shown in track mode) */}
        {tabMode === "track" && (
          <View style={styles.statsRow}>
            <StatTile value={displaySessions.length} label="Sessions" />
            <StatTile value={totalLaps} label="Total Laps" />
            <StatTile value={fmtLapShort(overallBest)} label="Best Ever" highlight />
          </View>
        )}
      </View>

      {/* ── Track mode ── */}
      {tabMode === "track" && (
        <>
          <ScrollView keyboardShouldPersistTaps="handled"
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
            contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 0, gap: 16, paddingBottom: bottomSpace }}
          >
            {/* Track, date and session pickers scroll with the content, leaving room for the charts. */}
            <View style={{ marginHorizontal: -16 }}>
            {tracks.length > 0 && (
              <View style={styles.pickerRow}>
                <Text style={styles.pickerLabel}>Track</Text>
                <ChipBar items={tracks.map(t => ({ key: t.key, label: t.label, sub: t.sublabel }))} selected={selectedTrack} onSelect={handleTrackSelect} colors={colors} />
              </View>
            )}
            {currentTrack && currentTrack.dates.length > 1 && (
              <View style={styles.pickerRow}>
                <Text style={styles.pickerLabel}>Date</Text>
                <ChipBar items={currentTrack.dates.map(d => ({ key: d.key, label: d.label }))} selected={selectedDate} onSelect={handleDateSelect} colors={colors} />
              </View>
            )}
            {currentDate && currentDate.sessions.length > 1 && (
              <View style={[styles.pickerRow, { borderBottomWidth: StyleSheet.hairlineWidth }]}>
                <Text style={styles.pickerLabel}>Session</Text>
                <ChipBar items={currentDate.sessions.map(s => ({ key: s.key, label: s.label }))} selected={selectedSession} onSelect={setSelectedSession} colors={colors} />
              </View>
            )}
            </View>
            {trackLoading && !refreshing ? (
              <View style={{ marginTop: 60, alignItems: "center" }}><ActivityIndicator color={colors.primaryText} /></View>
            ) : trackError ? (
              <View style={{ padding: 32, alignItems: "center", gap: 8 }}>
                <Feather name="alert-circle" size={32} color={colors.mutedForeground} />
                <Text style={{ fontSize: 14, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", textAlign: "center" }}>{trackError}</Text>
                <PressableDim onPress={() => void loadData()} hitSlop={10} style={{ paddingVertical: 6, paddingHorizontal: 12 }}>
                  <Text style={{ fontSize: 14, color: colors.primaryText, fontFamily: "Roboto_600SemiBold" }}>Try again</Text>
                </PressableDim>
              </View>
            ) : tracks.length === 0 ? (
              <EmptyState
                icon="activity"
                title="Get on the clock"
                message="Lap times from practice at events and timed practice days show up here, with your best laps highlighted."
                primary={{ label: "Get a training plan", icon: "cpu", onPress: () => setTabMode("coach") }}
                secondary={{ label: "Find a race", onPress: () => router.push("/(tabs)/my-races?filter=near_me" as any) }}
              />
            ) : !currentSession ? (
              <View style={{ paddingTop: 48, alignItems: "center", gap: 8 }}>
                <Text style={{ fontSize: 14, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>Select a session above</Text>
              </View>
            ) : (
              <>
                {/* Session summary — use live laps when polling is active */}
                {(() => {
                  const displayLaps = liveLaps ?? currentSession.myLaps.filter(l => (l.lapTimeMs ?? 0) > 0);
                  const eligibleDisplayLaps = displayLaps.filter(l =>
                    isLapEligible(l.lapNumber, currentSession.raceStyle)
                  );
                  const displayBest = eligibleDisplayLaps.length
                    ? Math.min(...eligibleDisplayLaps.map(l => l.lapTimeMs!))
                    : null;
                  const lapCount    = displayLaps.length;
                  return (
                    <Animated.View style={{
                      borderRadius: 12,
                      borderWidth: pbFlash ? 2 : StyleSheet.hairlineWidth,
                      borderColor: pbFlash ? "#eab308" : colors.primary + "44",
                      backgroundColor: colors.card,
                      padding: 16,
                      opacity: pbFlash
                        ? pbAnim.interpolate({ inputRange: [0, 0.6, 1], outputRange: [1, 0.85, 1] })
                        : 1,
                    }}>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                        <View style={{ flex: 1 }}>
                          <Text style={{ fontSize: 16, fontWeight: "800", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>{currentSession.label}</Text>
                          {currentTrack && (
                            <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginTop: 2 }}>
                              {currentTrack.label}{currentDate && currentTrack.dates.length > 1 ? `  ·  ${currentDate.label}` : currentTrack.sublabel ? `  ·  ${currentTrack.sublabel}` : ""}
                            </Text>
                          )}
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
                            {currentSession.status === "in_progress" && (
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 20, backgroundColor: colors.primaryTint }}>
                                <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: colors.primary }} />
                                <Text style={{ fontSize: 10, fontWeight: "700", color: colors.primaryText, fontFamily: "Roboto_700Bold" }}>LIVE</Text>
                              </View>
                            )}
                            {pbFlash && (
                              <Animated.View style={{
                                flexDirection: "row", alignItems: "center", gap: 4,
                                paddingHorizontal: 10, paddingVertical: 4, borderRadius: 20,
                                backgroundColor: "#eab308",
                                transform: [{ scale: pbAnim.interpolate({ inputRange: [0, 0.6, 1], outputRange: [1, 1.08, 1] }) }],
                              }}>
                                <Feather name="zap" size={11} color="#713f12" />
                                <Text style={{ fontSize: 11, fontWeight: "800", color: "#713f12", fontFamily: "Roboto_700Bold" }}>Personal best!</Text>
                              </Animated.View>
                            )}
                          </View>
                        </View>
                        <View style={{ alignItems: "flex-end", gap: 2 }}>
                          <Text style={{ fontVariant: ["tabular-nums"], fontSize: 24, fontWeight: "800", color: pbFlash ? "#ca8a04" : colors.primaryText, fontFamily: "Roboto_700Bold" }}>{fmtLap(displayBest)}</Text>
                          <Text style={{ fontSize: 10, color: colors.mutedForeground, fontFamily: "Roboto_500Medium", textTransform: "uppercase", letterSpacing: 0.5 }}>Best Lap</Text>
                          <Text style={{ fontSize: 11, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>{lapCount} {lapCount === 1 ? "lap" : "laps"}</Text>
                        </View>
                      </View>
                    </Animated.View>
                  );
                })()}
                {/* Charts: this session's laps, then best and average per session at this track. */}
                <SessionLapChart laps={liveLaps ?? currentSession.myLaps} raceStyle={currentSession.raceStyle} />
                {currentTrack && <TrackProgressChart sessions={currentTrack.sessions} trackLabel={currentTrack.label} />}
                <View>
                  <Text style={{ fontSize: 13, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.8, marginBottom: 8 }}>Lap Times</Text>
                  <LapTable
                    laps={liveLaps ?? currentSession.myLaps}
                    colors={colors}
                    raceStyle={currentSession.raceStyle}
                  />
                </View>
                {currentSession.leaderboard && currentSession.leaderboard.length > 0 && (
                  <View>
                    <Text style={{ fontSize: 13, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.8, marginBottom: 8 }}>Class Leaderboard</Text>
                    <Leaderboard entries={currentSession.leaderboard} colors={colors} />
                  </View>
                )}
              </>
            )}
          </ScrollView>
        </>
      )}

      {/* ── Coach mode ── */}
      {tabMode === "coach" && (
        <>
          {coachState === "input" && planStorageReady && (
            <InputScreen onGenerate={handleGenerate} colors={colors} insets={insets} />
          )}
          {coachState === "loading" && (
            <LoadingScreen colors={colors} insets={insets} />
          )}
          {coachState === "plan" && plan && (
            <PlanScreen plan={plan} workoutType={savedWorkoutType} onReset={handleResetPlan} colors={colors} insets={insets} />
          )}
          {coachState === "error" && (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 40, gap: 16 }}>
              <Feather name="alert-circle" size={40} color={colors.destructive} />
              <Text style={{ fontSize: 17, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold", textAlign: "center" }}>Couldn't create your plan</Text>
              <Text style={{ fontSize: 14, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", textAlign: "center", lineHeight: 20 }}>{coachError}</Text>
              <PressableScale onPress={() => { const r = lastRequest.current; if (r) void handleGenerate(r.goal, r.duration, r.workoutType); else setCoachState("input"); }} style={{ backgroundColor: colors.primary, paddingHorizontal: 28, paddingVertical: 12, borderRadius: 10 }}>
                <Text style={{ color: "#fff", fontSize: 15, fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Try again</Text>
              </PressableScale>
              <PressableDim onPress={() => setCoachState("input")} hitSlop={10}>
                <Text style={{ color: colors.primaryText, fontSize: 14, fontFamily: "Roboto_600SemiBold" }}>Change my goal</Text>
              </PressableDim>
            </View>
          )}
        </>
      )}
    </View>
  );
}
