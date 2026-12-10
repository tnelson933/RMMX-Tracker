import { Feather } from "@expo/vector-icons";
import { PressableDim } from "@/components/PressableDim";
import { useFocusEffect, useRouter } from "expo-router";
import React, { useCallback, useState } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { setBlocked } from "@/components/ReportBlockSheet";
import { useRiderAuth } from "@/context/AuthContext";
import { useBottomSpace } from "@/hooks/useBottomSpace";
import { useColors } from "@/hooks/useColors";
import { NETWORK_ERROR_MESSAGE } from "@/lib/friendlyErrors";
import { goBack } from "@/lib/navigation";

interface BlockedRider { id: number; name: string }

/** Riders this account blocked (content safety), with Unblock. */
export default function BlockedRidersScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const bottomSpace = useBottomSpace();
  const router = useRouter();
  const { riderFetch } = useRiderAuth();
  const [riders, setRiders] = useState<BlockedRider[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await riderFetch("/api/rider/blocks");
      if (!r.ok) { setError(`Couldn't load blocked riders (error ${r.status}).`); return; }
      const list = (await r.json()).riders;
      setRiders(Array.isArray(list) ? list : []);
      setError(null);
    } catch {
      setError(NETWORK_ERROR_MESSAGE);
    }
  }, [riderFetch]);
  useFocusEffect(useCallback(() => { void load(); }, [load]));

  const unblock = async (rider: BlockedRider) => {
    setBusyId(rider.id);
    const msg = await setBlocked(riderFetch, rider.id, false);
    setBusyId(null);
    if (msg) { Alert.alert("Couldn't unblock", msg); return; }
    setRiders(list => (list ?? []).filter(r => r.id !== rider.id));
  };

  const s = styles(colors, bottomSpace);
  return (
    <View style={s.root}>
      <View style={[s.header, { paddingTop: insets.top + 8 }]}>
        <Pressable onPress={() => goBack(router)} accessibilityRole="button" accessibilityLabel="Back" style={({ pressed }) => [s.backBtn, { opacity: pressed ? 0.6 : 1 }]}>
          <Feather name="arrow-left" size={18} color={colors.foreground} />
        </Pressable>
        <Text style={s.headerTitle}>Blocked riders</Text>
      </View>
      <ScrollView contentContainerStyle={s.content}>
        <Text style={s.muted}>
          You don't see a blocked rider's photos, bio, live video or feed posts. They aren't told when you block or unblock them.
        </Text>
        {error ? (
          <View style={{ gap: 6, alignItems: "flex-start" }}>
            <Text style={[s.muted, { color: colors.destructive }]}>{error}</Text>
            <PressableDim onPress={() => void load()} hitSlop={10} style={{ paddingVertical: 4 }}>
              <Text style={{ fontSize: 14, color: colors.primaryText, fontFamily: "Roboto_600SemiBold" }}>Try again</Text>
            </PressableDim>
          </View>
        ) : null}
        {riders === null && !error ? <ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} /> : null}
        {riders?.length === 0 ? <Text style={[s.muted, { marginTop: 12 }]}>You haven't blocked anyone.</Text> : null}
        {riders?.map(r => (
          <View key={r.id} style={s.row}>
            <PressableDim style={{ flex: 1 }} onPress={() => router.push(`/racer/${r.id}` as any)} accessibilityRole="button">
              <Text style={s.name}>{r.name}</Text>
            </PressableDim>
            <Pressable onPress={() => { void unblock(r); }} disabled={busyId === r.id} accessibilityRole="button" accessibilityLabel={`Unblock ${r.name}`}
              style={({ pressed }) => [s.pill, { opacity: pressed || busyId === r.id ? 0.6 : 1 }]}>
              {busyId === r.id ? <ActivityIndicator size="small" color={colors.foreground} /> : <Text style={s.pillText}>Unblock</Text>}
            </Pressable>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = (colors: ReturnType<typeof useColors>, bottom: number) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border, gap: 12 },
  backBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: colors.muted, alignItems: "center", justifyContent: "center" },
  headerTitle: { flex: 1, fontSize: 17, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold" },
  content: { padding: 16, paddingBottom: bottom, gap: 10 },
  muted: { fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", lineHeight: 18 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, backgroundColor: colors.card, borderRadius: 14, borderWidth: 1, borderColor: colors.border, padding: 14 },
  name: { fontSize: 15, color: colors.foreground, fontFamily: "Roboto_500Medium" },
  pill: { borderWidth: 1, borderColor: colors.border, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 7, minWidth: 84, alignItems: "center" },
  pillText: { fontSize: 13, color: colors.foreground, fontFamily: "Roboto_600SemiBold" },
});
