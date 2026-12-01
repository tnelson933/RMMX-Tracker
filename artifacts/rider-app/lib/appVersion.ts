import Constants from "expo-constants";
import * as Updates from "expo-updates";

/**
 * "RM Roost 1.0.26 · updated Dec 1, 2026": the store version, and the date of the
 * over-the-air update the app is running ("store build" when it runs the code
 * that came with the store install). Shown at the bottom of Profile so a phone's
 * OTA can be checked apart from its store version.
 */
export function appVersionLabel(): string {
  const version = Constants.expoConfig?.version ?? "";
  if (Updates.isEmbeddedLaunch || !Updates.createdAt) return `RM Roost ${version} · store build`.trim();
  const date = Updates.createdAt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  return `RM Roost ${version} · updated ${date}`;
}
