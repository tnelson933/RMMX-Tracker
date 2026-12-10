/**
 * Report and block another rider (Apple guideline 1.2, user-generated content).
 * Report sends the rider's profile, photos or live video to RM Roost for review
 * (the server emails the admins; they act within 24 hours). Block hides the
 * rider's photos, bio, live video and feed posts from this account.
 * Server: artifacts/api-server/src/routes/content-safety.ts.
 */
import { Feather } from "@expo/vector-icons";
import { PressableScale } from "@/components/PressableScale";
import React, { useEffect, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import { BrandButton, BrandSheet, SheetActions } from "@/components/BrandSheet";
import { fonts } from "@/constants/fonts";
import { useRiderAuth } from "@/context/AuthContext";
import { useColors } from "@/hooks/useColors";
import { NETWORK_ERROR_MESSAGE } from "@/lib/friendlyErrors";
import { haptics } from "@/lib/haptics";

export type ReportKind = "profile" | "photo" | "live";

export const REPORT_REASONS = [
  "Inappropriate photo or video",
  "Hateful or offensive",
  "Harassment or bullying",
  "Spam or fake profile",
  "Something else",
] as const;

const KIND_LABEL: Record<ReportKind, string> = { profile: "Their profile", photo: "Their photos", live: "Their live video" };

type Step = { name: "menu" } | { name: "reason"; kind: ReportKind } | { name: "sent" };

async function errorText(r: Response, fallback: string): Promise<string> {
  try { return (await r.json()).error ?? fallback; } catch { return fallback; }
}

/** Sends a report; returns null on success or a message to show. */
export async function sendReport(
  riderFetch: (path: string, init?: RequestInit) => Promise<Response>,
  riderId: number, kind: ReportKind, reason: string, details: string,
): Promise<string | null> {
  try {
    const r = await riderFetch(`/api/rider/reports/${riderId}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind, reason, details: details.trim() || undefined }),
    });
    return r.ok ? null : await errorText(r, `Couldn't send the report (error ${r.status}). Try again.`);
  } catch {
    return NETWORK_ERROR_MESSAGE;
  }
}

/** Blocks or unblocks; returns null on success or a message to show. */
export async function setBlocked(
  riderFetch: (path: string, init?: RequestInit) => Promise<Response>, riderId: number, block: boolean,
): Promise<string | null> {
  try {
    const r = await riderFetch(`/api/rider/blocks/${riderId}`, { method: block ? "POST" : "DELETE" });
    return r.ok ? null : await errorText(r, `Couldn't ${block ? "block" : "unblock"} this rider (error ${r.status}). Try again.`);
  } catch {
    return NETWORK_ERROR_MESSAGE;
  }
}

/**
 * The sheet behind a profile's "more" button. `kinds` lists what can be reported
 * (the live video only while they're live). With `startKind` the sheet opens
 * straight on the reason step (the live video screen's Report button).
 */
export function ReportBlockSheet({ visible, onClose, riderId, riderName, kinds, blocked, onBlockedChange, startKind }: {
  visible: boolean;
  onClose: () => void;
  riderId: number;
  riderName: string;
  kinds: ReportKind[];
  /** Omit to hide Block (the live screen). */
  blocked?: boolean;
  onBlockedChange?: (blocked: boolean) => void;
  startKind?: ReportKind;
}) {
  const colors = useColors();
  const { riderFetch } = useRiderAuth();
  const [step, setStep] = useState<Step>({ name: "menu" });
  const [reason, setReason] = useState<string | null>(null);
  const [details, setDetails] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    setStep(startKind ? { name: "reason", kind: startKind } : { name: "menu" });
    setReason(null); setDetails(""); setError(null); setBusy(false);
  }, [visible, startKind]);

  const submit = async (kind: ReportKind) => {
    if (!reason) { setError("Choose a reason for the report."); return; }
    if (reason === "Something else" && !details.trim()) { setError("Tell us briefly what's wrong, so we can check it."); return; }
    setBusy(true); setError(null);
    const msg = await sendReport(riderFetch, riderId, kind, reason, details);
    setBusy(false);
    if (msg) { setError(msg); haptics.error(); return; }
    haptics.success();
    setStep({ name: "sent" });
  };

  const toggleBlock = () => {
    const block = !blocked;
    const run = async () => {
      setBusy(true);
      const msg = await setBlocked(riderFetch, riderId, block);
      setBusy(false);
      if (msg) { Alert.alert(block ? "Couldn't block" : "Couldn't unblock", msg); return; }
      onBlockedChange?.(block);
      onClose();
    };
    if (!block) { void run(); return; }
    Alert.alert(
      `Block ${riderName}?`,
      "You won't see their photos, bio, live video or feed posts, and you'll stop following them. They aren't told. You can unblock them from your profile settings.",
      [{ text: "Cancel", style: "cancel" }, { text: "Block", style: "destructive", onPress: () => { void run(); } }],
    );
  };

  const row = (icon: React.ComponentProps<typeof Feather>["name"], label: string, onPress: () => void, danger = false) => (
    <Pressable key={label} onPress={onPress} disabled={busy} accessibilityRole="button"
      style={({ pressed }) => [s.row, { borderColor: colors.border, opacity: pressed ? 0.6 : 1 }]}>
      <Feather name={icon} size={18} color={danger ? colors.destructive : colors.foreground} />
      <Text style={[s.rowText, { color: danger ? colors.destructive : colors.foreground }]}>{label}</Text>
      <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
    </Pressable>
  );

  if (step.name === "sent") {
    return (
      <BrandSheet visible={visible} onClose={onClose} title="Thanks for telling us" subtitle={riderName}>
        <Text style={[s.body, { color: colors.foreground }]}>
          RM Roost reviews every report within 24 hours. If it breaks the community rules we remove the content, and riders who keep breaking them are removed.
        </Text>
        {blocked === false && onBlockedChange ? (
          <Text style={[s.body, { color: colors.mutedForeground }]}>You can also block {riderName} so you don't see their content.</Text>
        ) : null}
        <SheetActions>
          {blocked === false && onBlockedChange ? <BrandButton label="Block" variant="danger" onPress={toggleBlock} loading={busy} /> : null}
          <BrandButton label="Done" variant={blocked === false && onBlockedChange ? "secondary" : "primary"} onPress={onClose} />
        </SheetActions>
      </BrandSheet>
    );
  }

  if (step.name === "reason") {
    return (
      <BrandSheet visible={visible} onClose={onClose} title="Why are you reporting this?" subtitle={`${KIND_LABEL[step.kind]} · ${riderName}`} dismissable={!busy}>
        <View style={s.chips}>
          {REPORT_REASONS.map(r => {
            const on = reason === r;
            return (
              <PressableScale key={r} onPress={() => { setReason(r); setError(null); }} accessibilityRole="radio" accessibilityState={{ selected: on }}
                style={[s.chip, { borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.primary : "transparent" }]}>
                <Text style={[s.chipText, { color: on ? "#FFFFFF" : colors.foreground }]}>{r}</Text>
              </PressableScale>
            );
          })}
        </View>
        <TextInput
          value={details} onChangeText={setDetails} maxLength={500} multiline
          placeholder={reason === "Something else" ? "What's wrong? (required)" : "Anything else we should know? (optional)"}
          placeholderTextColor={colors.mutedForeground}
          style={[s.input, { color: colors.foreground, borderColor: colors.border }]}
          accessibilityLabel="Report details"
        />
        {error ? <Text style={[s.error, { color: colors.destructive }]}>{error}</Text> : null}
        <SheetActions>
          <BrandButton label="Send report" onPress={() => { void submit(step.kind); }} loading={busy} />
          <BrandButton label={startKind ? "Cancel" : "Back"} variant="secondary" disabled={busy}
            onPress={() => (startKind ? onClose() : setStep({ name: "menu" }))} />
        </SheetActions>
      </BrandSheet>
    );
  }

  return (
    <BrandSheet visible={visible} onClose={onClose} title={riderName} dismissable={!busy}>
      <Text style={[s.section, { color: colors.mutedForeground }]}>REPORT</Text>
      {kinds.map(k => row(k === "live" ? "video" : k === "photo" ? "image" : "user", `Report ${KIND_LABEL[k].toLowerCase()}`, () => setStep({ name: "reason", kind: k })))}
      {onBlockedChange ? (
        <>
          <Text style={[s.section, { color: colors.mutedForeground }]}>BLOCK</Text>
          {row(blocked ? "unlock" : "slash", blocked ? `Unblock ${riderName}` : `Block ${riderName}`, toggleBlock, !blocked)}
        </>
      ) : null}
    </BrandSheet>
  );
}

const s = StyleSheet.create({
  section: { fontFamily: fonts.semibold, fontSize: 12, letterSpacing: 0.6, marginTop: 8, marginBottom: 4 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth },
  rowText: { flex: 1, fontFamily: fonts.medium, fontSize: 16 },
  body: { fontFamily: fonts.regular, fontSize: 15, lineHeight: 21, marginBottom: 10 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 12 },
  chip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  chipText: { fontFamily: fonts.medium, fontSize: 14 },
  input: { borderWidth: 1, borderRadius: 12, padding: 12, minHeight: 80, textAlignVertical: "top", fontFamily: fonts.regular, fontSize: 15 },
  error: { fontFamily: fonts.medium, fontSize: 14, marginTop: 8 },
});
