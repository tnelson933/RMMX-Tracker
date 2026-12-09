import { Stack, useRouter } from "expo-router";
import { View } from "react-native";

import { EmptyState } from "@/components/EmptyState";
import { useColors } from "@/hooks/useColors";

export default function NotFoundScreen() {
  const colors = useColors();
  const router = useRouter();

  return (
    <>
      <Stack.Screen options={{ title: "Page not found" }} />
      <View style={{ flex: 1, justifyContent: "center", backgroundColor: colors.background }}>
        <EmptyState
          icon="map"
          title="Page not found"
          message="This link doesn't lead anywhere in the app. It may be old, or the race may have been removed."
          primary={{ label: "Go to Home", icon: "home", onPress: () => router.replace("/") }}
        />
      </View>
    </>
  );
}
