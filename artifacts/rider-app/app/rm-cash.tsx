import { Feather } from "@expo/vector-icons";
import { PressableScale } from "@/components/PressableScale";
import { PressableDim } from "@/components/PressableDim";
import { useRouter } from "expo-router";
import React, { useEffect, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useRiderAuth } from "@/context/AuthContext";
import { useColors } from "@/hooks/useColors";
import { goBack } from "@/lib/navigation";
import { openInApp } from "@/lib/inAppBrowser";

export default function RmCashScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { isAuthenticated, riderFetch } = useRiderAuth();
  // null until the balance is known: a failed request must not read as "$0.00".
  const [balance, setBalance] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!isAuthenticated) { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    riderFetch("/api/rider/rm-cash-balance")
      .then(r => (r.ok ? r.json() : null))
      .then((d: { balance: number } | null) => {
        if (!cancelled) setBalance(d != null && typeof d.balance === "number" ? d.balance : null);
      })
      .catch(() => { if (!cancelled) setBalance(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [isAuthenticated, riderFetch, attempt]);

  const s = StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    topBar: {
      paddingTop: insets.top + 10,
      paddingHorizontal: 16,
      paddingBottom: 8,
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: colors.background,
    },
    backBtn: { flexDirection: "row", alignItems: "center", gap: 4 },
    backText: { fontSize: 15, color: colors.primaryText, fontFamily: "Roboto_600SemiBold" },
    content: { flex: 1, paddingHorizontal: 16, paddingTop: 8 },
    iconCircle: {
      width: 64, height: 64, borderRadius: 32,
      backgroundColor: colors.successTint,
      alignItems: "center", justifyContent: "center",
      alignSelf: "center", marginTop: 12, marginBottom: 12,
    },
    title: {
      fontSize: 22, fontWeight: "800", color: colors.foreground,
      fontFamily: "Roboto_700Bold", letterSpacing: -0.3,
      textAlign: "center",
    },
    subtitle: {
      fontSize: 13, color: colors.mutedForeground,
      fontFamily: "Roboto_400Regular", textAlign: "center", marginTop: 4, marginBottom: 20,
    },
    balanceCard: {
      borderRadius: 16,
      backgroundColor: colors.card,
      borderWidth: 1,
      borderColor: colors.success,
      paddingVertical: 28,
      paddingHorizontal: 16,
      alignItems: "center",
      marginBottom: 24,
    },
    balanceLabel: {
      fontSize: 11, fontWeight: "700", color: colors.mutedForeground,
      fontFamily: "Roboto_700Bold", letterSpacing: 1, textTransform: "uppercase", marginBottom: 6,
    },
    balanceAmount: {
      fontSize: 52, fontWeight: "800", color: colors.success,
      fontFamily: "Roboto_700Bold", letterSpacing: -1,
    },
    sectionRow: {
      flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 10,
    },
    sectionTitle: {
      fontSize: 11, fontWeight: "700", color: colors.mutedForeground,
      fontFamily: "Roboto_700Bold", textTransform: "uppercase", letterSpacing: 0.8,
    },
    emptyCard: {
      borderRadius: 14, backgroundColor: colors.card,
      borderWidth: 1, borderColor: colors.border,
      paddingVertical: 40, paddingHorizontal: 24,
      alignItems: "center", gap: 10,
    },
    emptyText: {
      fontSize: 14, color: colors.mutedForeground,
      fontFamily: "Roboto_400Regular", textAlign: "center",
    },
    useBtn: {
      marginBottom: insets.bottom + 20,
      marginTop: 16,
      marginHorizontal: 16,
      backgroundColor: colors.primary,
      borderRadius: 14,
      paddingVertical: 16,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 8,
    },
    useBtnText: {
      color: "#fff", fontSize: 16, fontWeight: "800",
      fontFamily: "Roboto_700Bold", letterSpacing: 0.4,
    },
  });

  return (
    <View style={s.container}>
      <View style={s.topBar}>
        <PressableScale style={s.backBtn} onPress={() => goBack(router)}>
          <Feather name="chevron-left" size={20} color={colors.primaryText} />
          <Text style={s.backText}>Back</Text>
        </PressableScale>
      </View>

      <ScrollView style={s.content} contentContainerStyle={{ paddingBottom: 16 }}>
        <View style={s.iconCircle}>
          <Feather name="zap" size={30} color={colors.success} />
        </View>
        <Text style={s.title}>RM Cash</Text>
        <Text style={s.subtitle}>Your Rocky Mountain ATV/MC balance</Text>

        <View style={s.balanceCard}>
          <Text style={s.balanceLabel}>Available Balance</Text>
          <Text style={s.balanceAmount}>
            {loading || balance == null ? "—" : `$${balance.toFixed(2)}`}
          </Text>
          {!loading && balance == null && isAuthenticated ? (
            <PressableDim onPress={() => setAttempt(a => a + 1)} accessibilityRole="button" hitSlop={8} style={{ marginTop: 8 }}>
              <Text style={{ fontSize: 13, color: colors.primaryText, fontFamily: "Roboto_600SemiBold", textAlign: "center" }}>
                Couldn't load your balance. Tap to try again.
              </Text>
            </PressableDim>
          ) : null}
        </View>

        <View style={s.sectionRow}>
          <Feather name="clock" size={13} color={colors.mutedForeground} />
          <Text style={s.sectionTitle}>History</Text>
        </View>

        <View style={s.emptyCard}>
          <Feather name="inbox" size={32} color={colors.mutedForeground} style={{ opacity: 0.4 }} />
          <Text style={s.emptyText}>
            Each credit you earn or spend will be listed here.
          </Text>
        </View>
      </ScrollView>

      <Pressable
        style={({ pressed }) => [s.useBtn, pressed && { opacity: 0.85 }]}
        onPress={() => void openInApp("https://www.rockymountainatvmc.com")}
      >
        <Text style={s.useBtnText}>Use your cash</Text>
        <Feather name="shopping-bag" size={16} color="#fff" />
      </Pressable>
    </View>
  );
}
