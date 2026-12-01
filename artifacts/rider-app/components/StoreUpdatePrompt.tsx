import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Platform, Text } from "react-native";

import { BrandButton, BrandSheet, SheetActions } from "@/components/BrandSheet";
import { fonts } from "@/constants/fonts";
import { useColors } from "@/hooks/useColors";
import { API_BASE_URL } from "@/lib/apiBase";
import {
  STORE_CHECK_INTERVAL_MS,
  decideStoreUpdate,
  marketUrl,
  parseVersionInfo,
  type StoreUpdateDecision,
} from "@/lib/storeUpdate";

const DISMISSED_KEY = "rmroost.storeUpdateDismissedVersion";

/**
 * The installed store version. Store builds up to 1.0.26 use the app version as
 * their update (runtime) version; later builds use the native-code fingerprint,
 * a 40-character hash, and the version comes from the app config instead. An
 * update published with a newer version number only reaches phones with the same
 * native code, so those phones already have that version's app.
 */
function installedVersion(): string | null {
  const rv = Updates.runtimeVersion;
  if (rv && !/^[0-9a-f]{40}$/.test(rv)) return rv;
  return Constants.expoConfig?.version ?? null;
}

async function openStore(storeUrl: string): Promise<void> {
  const market = Platform.OS === "android" ? marketUrl(storeUrl) : null;
  if (market) {
    try {
      await Linking.openURL(market);
      return;
    } catch {
      // No Play Store app: the web page below.
    }
  }
  await Linking.openURL(storeUrl).catch(() => {});
}

/**
 * "Update available" sheet when the App Store / Google Play has a newer
 * version: checked at launch and when the app returns after a few hours away.
 * "Not now" hides that version; a newer one asks again. Below the minimum
 * version set on the website the sheet can't be closed.
 */
export function StoreUpdatePrompt() {
  const colors = useColors();
  const [decision, setDecision] = useState<StoreUpdateDecision>({ kind: "none" });
  const lastCheck = useRef(0);

  const check = useCallback(async () => {
    if (Platform.OS === "web" || __DEV__) return;
    lastCheck.current = Date.now();
    try {
      const res = await fetch(`${API_BASE_URL}/api/config/rider-app-version`);
      if (!res.ok) return;
      const info = parseVersionInfo(await res.json());
      const dismissed = await AsyncStorage.getItem(DISMISSED_KEY).catch(() => null);
      setDecision(decideStoreUpdate(info, Platform.OS, installedVersion(), dismissed));
    } catch {
      // Offline: try again next time.
    }
  }, []);

  useEffect(() => {
    void check();
    const sub = AppState.addEventListener("change", state => {
      if (state === "active" && Date.now() - lastCheck.current >= STORE_CHECK_INTERVAL_MS) void check();
    });
    return () => sub.remove();
  }, [check]);

  if (decision.kind === "none") return null;
  const required = decision.kind === "required";

  const notNow = () => {
    if (required) return;
    void AsyncStorage.setItem(DISMISSED_KEY, decision.version).catch(() => {});
    setDecision({ kind: "none" });
  };

  return (
    <BrandSheet
      visible
      onClose={notNow}
      dismissable={!required}
      title={required ? "Update needed" : "Update available"}
      subtitle={`RM Roost ${decision.version}`}
    >
      <Text style={{ fontSize: 15, lineHeight: 21, color: colors.foreground, fontFamily: fonts.regular }}>
        {required
          ? "This version of the app no longer works with RM Roost. Update to keep registering, checking in and following races."
          : `A new version is ready in the ${Platform.OS === "ios" ? "App Store" : "Google Play Store"}. It only takes a minute and you stay signed in.`}
      </Text>
      <SheetActions>
        {!required && <BrandButton variant="secondary" label="Not now" onPress={notNow} />}
        <BrandButton label="Update" icon="download" onPress={() => void openStore(decision.storeUrl)} />
      </SheetActions>
    </BrandSheet>
  );
}
