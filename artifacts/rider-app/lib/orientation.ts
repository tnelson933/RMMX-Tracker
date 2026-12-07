// The app is portrait. Live video screens (going live, and watching a rider)
// may turn with the phone, so riders can film in landscape and viewers can
// watch full screen. app.json allows every orientation; this keeps the rest of
// the app in portrait.
import { useFocusEffect } from "expo-router";
import { useCallback } from "react";

type ScreenOrientationModule = typeof import("expo-screen-orientation");

// Required lazily: a build without the native module (older store builds) keeps working.
function module(): ScreenOrientationModule | null {
  try {
    return require("expo-screen-orientation") as ScreenOrientationModule;
  } catch {
    return null;
  }
}

export function lockPortrait(): void {
  const so = module();
  so?.lockAsync(so.OrientationLock.PORTRAIT_UP).catch(() => {});
}

/** While this screen is focused it turns with the phone; leaving it returns to portrait. */
export function useFreeRotation(): void {
  useFocusEffect(useCallback(() => {
    const so = module();
    so?.unlockAsync().catch(() => {});
    return () => lockPortrait();
  }, []));
}
