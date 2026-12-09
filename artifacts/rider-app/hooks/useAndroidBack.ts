import { useCallback, useRef } from "react";
import { BackHandler, type NativeEventSubscription } from "react-native";
import { useFocusEffect } from "expo-router";

/**
 * Android's back button steps out of an in-screen view (a drill-down kept in
 * state, not a route) instead of leaving the tab or closing the app.
 *
 * Nested views pass a deeper `depth`; Back goes to the deepest open one, so
 * it doesn't matter which effect registered last. Only the focused screen's
 * views are registered, so a hidden tab never reacts.
 */
type Entry = { depth: number; onBack: () => void };
const open = new Set<Entry>();
let sub: NativeEventSubscription | null = null;

function onHardwareBack() {
  let top: Entry | null = null;
  for (const e of open) if (!top || e.depth >= top.depth) top = e;
  if (!top) return false;
  top.onBack();
  return true;
}

export function useAndroidBack(active: boolean, onBack: () => void, depth = 1) {
  const latest = useRef(onBack);
  latest.current = onBack;
  useFocusEffect(
    useCallback(() => {
      if (!active) return;
      const entry: Entry = { depth, onBack: () => latest.current() };
      open.add(entry);
      sub ??= BackHandler.addEventListener("hardwareBackPress", onHardwareBack);
      return () => {
        open.delete(entry);
        if (open.size === 0) { sub?.remove(); sub = null; }
      };
    }, [active, depth]),
  );
}
