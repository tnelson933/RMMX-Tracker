import { Feather } from "@expo/vector-icons";
import { PressableDim } from "@/components/PressableDim";
import { useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import { Text, View } from "react-native";

import { useColors } from "@/hooks/useColors";
import { useRiderAuth } from "@/context/AuthContext";
import { EmptyState } from "@/components/EmptyState";
import { ResultCard } from "@/components/RaceCards";
import { CardListSkeleton } from "@/components/Skeleton";

interface FeedItem {
  riderId: number; riderName: string; riderAvatarUrl?: string | null; eventId: number; eventName: string; eventDate: string;
  raceClass: string; bestPosition: number | null; isMine: boolean; official?: boolean;
  motos: Array<{ motoName: string; position: number | null; dnf: boolean; dns: boolean }>;
}

/** Home-screen "Following" section: results of riders you follow (unofficial until finalized). */
export function FollowingFeed({ refreshKey }: { refreshKey: number }) {
  const colors = useColors();
  const router = useRouter();
  const { riderFetch } = useRiderAuth();
  const [items, setItems] = useState<FeedItem[] | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await riderFetch("/api/rider/feed");
      if (r.ok) setItems(((await r.json()).items as FeedItem[]).filter(i => !i.isMine).slice(0, 8));
    } catch { /* offline: keep what we had */ }
  }, [riderFetch]);
  useEffect(() => { load(); }, [load, refreshKey]);

  return (
    <View style={{ marginBottom: 24 }}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 16, marginBottom: 10, gap: 8 }}>
        <Feather name="users" size={14} color={colors.mutedForeground} />
        <Text style={{ flex: 1, fontSize: 14, letterSpacing: 1.2, textTransform: "uppercase", color: colors.mutedForeground, fontFamily: "Barlow_700Bold" }}>Following</Text>
        <PressableDim onPress={() => router.push("/follow" as any)} hitSlop={8}>
          <Text style={{ fontSize: 13, color: colors.primaryText, fontFamily: "Roboto_600SemiBold" }}>Find riders</Text>
        </PressableDim>
      </View>
      {items === null ? (
        <CardListSkeleton count={2} />
      ) : items.length === 0 ? (
        <EmptyState
          variant="compact"
          icon="users"
          title="Ride with your crew"
          message="Follow friends and rivals to see their results here."
          primary={{ label: "Follow", icon: "user-plus", onPress: () => router.push("/follow" as any) }}
        />
      ) : (
        items.map(i => (
          <ResultCard
            key={`${i.riderId}-${i.eventId}-${i.raceClass}`}
            position={i.bestPosition}
            kicker={i.riderName}
            kickerAvatarUrl={i.riderAvatarUrl}
            title={i.eventName}
            dateIso={i.eventDate}
            raceClass={i.raceClass}
            motos={i.motos}
            official={i.official}
            onPress={() => router.push(`/racer/${i.riderId}` as any)}
          />
        ))
      )}
    </View>
  );
}
