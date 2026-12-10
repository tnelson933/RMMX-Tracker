import { QuickCheckinFix } from "@/components/QuickCheckinFix";
import { PressableScale } from "@/components/PressableScale";
import { PressableDim } from "@/components/PressableDim";
import { Feather } from "@expo/vector-icons";
import * as Location from "expo-location";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { ActivityIndicator, AppState, Linking, Text, View } from "react-native";
import { haptics } from "@/lib/haptics";
import { useRiderAuth } from "@/context/AuthContext";
import { useColors } from "@/hooks/useColors";
import { useVisibleInterval } from "@/hooks/useVisibleInterval";
import {
  QUICK_CHECKIN_RADIUS_MILES,
  arrivalAlertStatus,
  distanceMiles,
  enableArrivalAlerts,
  notifyArrival,
  requestAlwaysLocation,
  ALWAYS_LOCATION_SUPPORTED,
  syncArrivalGeofences,
  syncArrivalWatch,
  type ArrivalAlertStatus,
  type GeofenceEvent,
} from "@/lib/quickCheckinGeofence";

// Race-day Quick Check-In on Home. Lists today's Quick Check-In registrations;
// within 1 mile of the track each eligible one gets a Check In button. Also
// keeps the phone's arrival geofences in sync and offers to turn them on.

type Row = {
  eventId: number;
  eventName: string;
  eventDate: string;
  timeZone?: string;
  trackName: string | null;
  trackLat: number | null;
  trackLng: number | null;
  riderId?: number;
  riderName: string;
  registrationId: number;
  raceClass: string | null;
  eligible: boolean;
  checkedIn: boolean;
  ineligibleReason: string | null;
  // Timing numbers the rider confirms before checking in (servers before this
  // release leave them out, and then the app checks in without asking).
  rmTrackrNumber?: string | null;
  rfidNumber?: string | null;
  usesRmTrackr?: boolean;
  usesRfid?: boolean;
  numbersFlagged?: boolean;
};

/** The numbers to show a rider: the kinds the event times with, RM TrackR first. */
function numbersToConfirm(r: Row): { label: string; value: string | null }[] | null {
  if (r.rmTrackrNumber === undefined && r.rfidNumber === undefined) return null;
  const out: { label: string; value: string | null }[] = [];
  if (r.usesRmTrackr !== false || r.rmTrackrNumber) out.push({ label: "RM TrackR transponder", value: r.rmTrackrNumber ?? null });
  if (r.usesRfid !== false || r.rfidNumber) out.push({ label: "RFID sticker", value: r.rfidNumber ?? null });
  return out;
}

const REASONS: Record<string, string> = {
  missing_rfid: "No RFID sticker on file.",
  missing_transponder: "No transponder number on file.",
  missing_waiver: "Waiver not signed yet.",
  payment_required: "Payment not complete.",
  pickup_required: "You have a transponder or RFID sticker to pick up at the gate.",
  numbers_flagged: "You said your numbers are wrong. See the check-in booth.",
};

const REFRESH_MS = 60_000;
const ALWAYS_DISMISSED_KEY = "quickCheckin.alwaysPromptDismissed";

// A fresh fix first: a cached one can be from miles back down the road. Fall
// back to a recent cached position if GPS doesn't answer in time.
async function currentPosition(): Promise<Location.LocationObject | null> {
  const fresh = await Promise.race([
    Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }).catch(() => null),
    new Promise<null>(resolve => setTimeout(() => resolve(null), 10_000)),
  ]);
  return fresh ?? Location.getLastKnownPositionAsync({ maxAge: 5 * 60_000 }).catch(() => null);
}

export function QuickCheckinCard() {
  const colors = useColors();
  const { riderFetch, isAuthenticated } = useRiderAuth();
  const [rows, setRows] = useState<Row[]>([]);
  const [upcoming, setUpcoming] = useState<GeofenceEvent[]>([]);
  const [alertStatus, setAlertStatus] = useState<ArrivalAlertStatus>("unsupported");
  const [locationAllowed, setLocationAllowed] = useState<boolean | null>(null);
  const [position, setPosition] = useState<{ lat: number; lng: number } | null>(null);
  const [locationFailed, setLocationFailed] = useState(false);
  const [busy, setBusy] = useState<number | "all" | null>(null);
  const [message, setMessage] = useState<{ eventId: number; ok: boolean; text: string } | null>(null);
  // Check In tapped: the rider confirms their RM TrackR / RFID numbers first.
  const [confirming, setConfirming] = useState<{ eventId: number; targets: Row[]; key: number | "all" } | null>(null);
  const announced = useRef(new Set<number>());
  const [alwaysDismissed, setAlwaysDismissed] = useState(true);
  useEffect(() => {
    AsyncStorage.getItem(ALWAYS_DISMISSED_KEY).then(v => setAlwaysDismissed(v === "1")).catch(() => setAlwaysDismissed(false));
  }, []);

  const refresh = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const [todayRes, fenceRes] = await Promise.all([
        riderFetch("/api/rider/quick-checkin-events"),
        riderFetch("/api/rider/quick-checkin-geofences"),
      ]);
      // A failed answer (server trouble, weak signal) keeps the card as it was.
      if (!todayRes.ok || !fenceRes.ok) return;
      const todayBody = await todayRes.json();
      const fenceBody = await fenceRes.json();
      const today: Row[] = Array.isArray(todayBody) ? todayBody : [];
      const fences: { events: GeofenceEvent[] } = { events: Array.isArray(fenceBody?.events) ? fenceBody.events : [] };
      setRows(today);
      setUpcoming(fences.events);
      await syncArrivalGeofences(fences.events).catch(() => {});
      setAlertStatus(await arrivalAlertStatus());

      // Keep watching for arrival (works with "while using" while the app is
      // open or in the background) at tracks with a check-in still to do.
      const watch = new Map<number, GeofenceEvent>();
      for (const r of today) {
        if (r.trackLat == null || r.trackLng == null || !r.eligible || r.checkedIn) continue;
        watch.set(r.eventId, { eventId: r.eventId, eventName: r.eventName, eventDate: r.eventDate, timeZone: r.timeZone, trackName: r.trackName, trackLat: r.trackLat, trackLng: r.trackLng });
      }
      await syncArrivalWatch([...watch.values()]).catch(e => { if (__DEV__) console.warn("[arrival watch]", e?.message ?? e); });

      if (today.length > 0) {
        const perm = await Location.getForegroundPermissionsAsync();
        setLocationAllowed(perm.granted);
        if (perm.granted) {
          const loc = await currentPosition();
          if (loc) setPosition({ lat: loc.coords.latitude, lng: loc.coords.longitude });
          setLocationFailed(!loc);
        }
      }
    } catch { /* keep the last good state */ }
  }, [isAuthenticated, riderFetch]);

  // Back in the foreground: refresh. While polling, the interval below already
  // refreshes on coming back, so this only covers the not-polling case.
  const polling = rows.length > 0;
  const pollingRef = useRef(polling);
  useEffect(() => { pollingRef.current = polling; }, [polling]);
  useEffect(() => {
    void refresh();
    const sub = AppState.addEventListener("change", state => { if (state === "active" && !pollingRef.current) void refresh(); });
    return () => sub.remove();
  }, [refresh]);

  // Poll while there's something to check in for today and the home screen is on screen.
  useVisibleInterval(refresh, REFRESH_MS, polling);

  const events = useMemo(() => {
    const byEvent = new Map<number, { info: Row; rows: Row[] }>();
    for (const r of rows) {
      const entry = byEvent.get(r.eventId) ?? { info: r, rows: [] };
      entry.rows.push(r);
      byEvent.set(r.eventId, entry);
    }
    return [...byEvent.values()].map(({ info, rows: eventRows }) => {
      const miles = position && info.trackLat != null && info.trackLng != null
        ? distanceMiles(position.lat, position.lng, info.trackLat, info.trackLng)
        : null;
      // No track location on file: the server doesn't check distance, so neither do we.
      const atTrack = info.trackLat == null || (miles != null && miles <= QUICK_CHECKIN_RADIUS_MILES);
      return { info, rows: eventRows, miles, atTrack };
    });
  }, [rows, position]);

  // Arriving while the app is open: phone notification too, once per event.
  useEffect(() => {
    for (const e of events) {
      if (e.atTrack && e.info.trackLat != null && !announced.current.has(e.info.eventId)
        && e.rows.some(r => r.eligible && !r.checkedIn)) {
        announced.current.add(e.info.eventId);
        void notifyArrival({ eventId: e.info.eventId, eventName: e.info.eventName, trackName: e.info.trackName }).catch(() => {});
      }
    }
  }, [events]);

  // Ask before checking in when the server sent the numbers; otherwise check in as before.
  function startCheckIn(targets: Row[], key: number | "all") {
    setMessage(null);
    if (targets.some(r => numbersToConfirm(r) != null)) {
      setConfirming({ eventId: targets[0].eventId, targets, key });
      return;
    }
    void checkIn(targets, key);
  }

  // "No, they're wrong": recorded for the booth; the rider is not checked in.
  async function reportWrongNumbers(targets: Row[], key: number | "all") {
    setBusy(key);
    setMessage(null);
    try {
      const loc = position ?? (await currentPosition().then(l => l && { lat: l.coords.latitude, lng: l.coords.longitude }));
      let text = "You're not checked in yet. Please see the check-in booth so they can fix your numbers.";
      const seen = new Set<string>();
      for (const r of targets) {
        const who = String(r.riderId ?? r.riderName);
        if (seen.has(who)) continue;
        seen.add(who);
        const res = await riderFetch(`/api/events/${r.eventId}/quick-checkin`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ registrationId: r.registrationId, latitude: loc?.lat, longitude: loc?.lng, numbersConfirmed: false }),
        });
        const body = await res.json().catch(() => ({}));
        if (typeof body?.error === "string") text = body.error;
      }
      setMessage({ eventId: targets[0].eventId, ok: false, text });
      await refresh();
    } catch {
      setMessage({ eventId: targets[0].eventId, ok: false, text: "No connection. Please see the check-in booth so they can fix your numbers." });
    } finally {
      setBusy(null);
      setConfirming(null);
    }
  }

  async function checkIn(targets: Row[], key: number | "all", numbersConfirmed?: boolean) {
    setBusy(key);
    setMessage(null);
    try {
      const loc = position ?? (await currentPosition().then(l => l && { lat: l.coords.latitude, lng: l.coords.longitude }));
      let failed: string | null = null;
      for (const r of targets) {
        const res = await riderFetch(`/api/events/${r.eventId}/quick-checkin`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ registrationId: r.registrationId, latitude: loc?.lat, longitude: loc?.lng, ...(numbersConfirmed ? { numbersConfirmed: true } : {}) }),
        });
        if (!res.ok) {
          failed = (await res.json().catch(() => ({}))).error ?? "Check-in failed. Please try again.";
          break;
        }
      }
      if (failed) haptics.error(); else haptics.success();
      setMessage(failed ? { eventId: targets[0].eventId, ok: false, text: failed } : { eventId: targets[0].eventId, ok: true, text: targets.length > 1 ? "Everyone's checked in. See you on the gate!" : "You're checked in. See you on the gate!" });
      await refresh();
    } catch {
      // The request never reached the server (weak signal at the track).
      setMessage({ eventId: targets[0].eventId, ok: false, text: "No connection. Check your signal and tap Check In again, or check in at the gate." });
    } finally {
      setBusy(null);
      setConfirming(null);
    }
  }

  async function turnOnAlerts() {
    const status = await enableArrivalAlerts();
    setAlertStatus(status);
    const perm = await Location.getForegroundPermissionsAsync();
    setLocationAllowed(perm.granted);
    // Turned down before: the phone won't ask again, so the switch is in Settings.
    if (!perm.granted && !perm.canAskAgain) await Linking.openSettings().catch(() => {});
    void refresh();
  }

  async function allowAlways() {
    let status = await requestAlwaysLocation();
    // Android 11+ and iOS often only offer "all the time" in Settings.
    if (status === "while-using") await Linking.openSettings();
    status = await arrivalAlertStatus();
    setAlertStatus(status);
    if (status === "always") await syncArrivalGeofences(upcoming).catch(() => {});
  }

  async function dismissAlways() {
    setAlwaysDismissed(true);
    await AsyncStorage.setItem(ALWAYS_DISMISSED_KEY, "1").catch(() => {});
  }

  const showAlertsPrompt = upcoming.length > 0 && (alertStatus === "off" || (alertStatus === "while-using" && !alwaysDismissed && ALWAYS_LOCATION_SUPPORTED));
  if (events.length === 0 && !showAlertsPrompt) return null;

  const card = { marginHorizontal: 16, marginBottom: 16, borderRadius: 14, padding: 16, borderWidth: 1, gap: 10 } as const;
  const button = (primary: boolean) => ({
    paddingHorizontal: 16, paddingVertical: 10, borderRadius: 10, alignItems: "center" as const,
    backgroundColor: primary ? colors.primary : colors.secondary ?? colors.card,
  });

  return (
    <View>
      {events.map(({ info, rows: eventRows, miles, atTrack }) => {
        const pending = eventRows.filter(r => r.eligible && !r.checkedIn);
        const allDone = eventRows.every(r => r.checkedIn);
        return (
          <View key={info.eventId} style={[card, { backgroundColor: allDone ? colors.successTint : colors.card, borderColor: allDone ? colors.success : atTrack ? colors.primary : colors.border }]}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Feather name={allDone ? "check-circle" : "map-pin"} size={18} color={allDone ? colors.success : colors.primaryText} />
              <Text style={{ flex: 1, fontSize: 16, fontWeight: "800", color: colors.foreground, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 0.5 }}>
                {allDone ? "You're checked in" : atTrack ? "You're at the track" : "Quick Check-In today"}
              </Text>
            </View>
            <Text style={{ fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>
              {info.eventName}{info.trackName ? ` · ${info.trackName}` : ""}
            </Text>

            {!allDone && !atTrack && (
              locationAllowed === false ? (
                <PressableScale onPress={turnOnAlerts} style={button(true)}>
                  <Text style={{ color: "#fff", fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Allow location to check in</Text>
                </PressableScale>
              ) : (
                <View style={{ gap: 8 }}>
                  <Text style={{ fontSize: 13, color: colors.foreground, fontFamily: "Roboto_400Regular" }}>
                    {miles != null
                      ? `You're ${miles.toFixed(1)} miles away. Check In opens within ${QUICK_CHECKIN_RADIUS_MILES} mile of the track.`
                      : locationFailed
                        ? "We couldn't get your location. Make sure Location is on, then try again."
                        : "Finding your location…"}
                  </Text>
                  {miles == null && locationFailed && (
                    <PressableScale onPress={() => void refresh()} style={button(false)}>
                      <Text style={{ color: "#fff", fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Try again</Text>
                    </PressableScale>
                  )}
                </View>
              )
            )}

            {eventRows.map(r => (
              <View key={r.registrationId} style={{ paddingVertical: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>{r.riderName}</Text>
                  <Text style={{ fontSize: 12, color: r.eligible || r.checkedIn ? colors.mutedForeground : colors.warning, fontFamily: "Roboto_400Regular" }}>
                    {r.raceClass ?? ""}{!r.checkedIn && !r.eligible && r.ineligibleReason ? ` · ${REASONS[r.ineligibleReason] ?? "See the organizer at the gate."}` : ""}
                  </Text>
                </View>
                {r.checkedIn ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Feather name="check" size={16} color={colors.success} />
                    <Text style={{ color: colors.success, fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Checked in</Text>
                  </View>
                ) : r.eligible && atTrack ? (
                  <PressableScale disabled={busy !== null || confirming !== null} onPress={() => startCheckIn([r], r.registrationId)} style={button(true)}>
                    {busy === r.registrationId
                      ? <ActivityIndicator color="#fff" size="small" />
                      : <Text style={{ color: "#fff", fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Check In</Text>}
                  </PressableScale>
                ) : null}
              </View>
              {!r.checkedIn && !r.eligible && r.ineligibleReason && (
                <QuickCheckinFix registrationId={r.registrationId} reason={r.ineligibleReason} onFixed={() => void refresh()} />
              )}
              </View>
            ))}

            {confirming?.eventId === info.eventId && (
              <View testID="quick-checkin-confirm-numbers" style={{ gap: 8, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.background }}>
                <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>
                  Are these your timing numbers?
                </Text>
                {[...new Map(confirming.targets.map(r => [String(r.riderId ?? r.riderName), r])).values()].map(r => (
                  <View key={String(r.riderId ?? r.riderName)} style={{ gap: 2 }}>
                    {confirming.targets.length > 1 && (
                      <Text style={{ fontSize: 13, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>{r.riderName}</Text>
                    )}
                    {(numbersToConfirm(r) ?? []).map(n => (
                      <Text key={n.label} style={{ fontSize: 13, color: colors.foreground, fontFamily: "Roboto_400Regular" }}>
                        {n.label}: <Text style={{ fontFamily: "Roboto_700Bold", fontVariant: ["tabular-nums"] }}>{n.value ?? "None on file"}</Text>
                      </Text>
                    ))}
                  </View>
                ))}
                <View style={{ flexDirection: "row", gap: 10 }}>
                  <PressableScale disabled={busy !== null} onPress={() => checkIn(confirming.targets, confirming.key, true)} style={[button(true), { flex: 1 }]}
                    accessibilityRole="button" accessibilityLabel="Yes, these are correct. Check in.">
                    {busy === confirming.key
                      ? <ActivityIndicator color="#fff" size="small" />
                      : <Text style={{ color: "#fff", fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Yes, check in</Text>}
                  </PressableScale>
                  <PressableScale disabled={busy !== null} onPress={() => reportWrongNumbers(confirming.targets, confirming.key)}
                    style={[button(false), { flex: 1, backgroundColor: "transparent", borderWidth: 1, borderColor: colors.border }]}
                    accessibilityRole="button" accessibilityLabel="No, a number is wrong">
                    <Text style={{ color: colors.foreground, fontWeight: "700", fontFamily: "Roboto_700Bold" }}>No, they're wrong</Text>
                  </PressableScale>
                </View>
                <PressableDim disabled={busy !== null} onPress={() => setConfirming(null)} accessibilityRole="button" hitSlop={12} style={{ paddingVertical: 6 }}>
                  <Text style={{ textAlign: "center", fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>Cancel</Text>
                </PressableDim>
              </View>
            )}

            {atTrack && pending.length > 1 && !confirming && (
              <PressableScale disabled={busy !== null} onPress={() => startCheckIn(pending, "all")} style={[button(true), { backgroundColor: colors.success }]}>
                {busy === "all"
                  ? <ActivityIndicator color="#fff" size="small" />
                  : <Text style={{ color: "#fff", fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Check In for All ({pending.length})</Text>}
              </PressableScale>
            )}

            {message?.eventId === info.eventId && (
              <Text style={{ fontSize: 13, color: message.ok ? colors.success : colors.destructive, fontFamily: "Roboto_600SemiBold" }}>{message.text}</Text>
            )}
          </View>
        );
      })}

      {showAlertsPrompt && (
        <View style={[card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Feather name="bell" size={18} color={colors.primaryText} />
            <Text style={{ flex: 1, fontSize: 14, fontWeight: "700", color: colors.foreground, fontFamily: "Roboto_700Bold" }}>
              {alertStatus === "off" ? "Get a check-in alert when you arrive" : "Arrival alerts are on"}
            </Text>
          </View>
          {alertStatus === "off" ? (
            <>
              <Text style={{ fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>
                {upcoming[0].eventName} has Quick Check-In. Allow notifications and location while using RM Roost and we'll alert you within {QUICK_CHECKIN_RADIUS_MILES} mile of {upcoming[0].trackName ?? "the track"} on race day, even with your phone locked, while the app is open in the background.
              </Text>
              <PressableScale onPress={turnOnAlerts} style={button(true)}>
                <Text style={{ color: "#fff", fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Turn on arrival alerts</Text>
              </PressableScale>
            </>
          ) : (
            <>
              <Text style={{ fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>
                Keep RM Roost open on race day (the background is fine, phone locked) and we'll alert you when you arrive. To get the alert even after closing the app, allow location all the time.
              </Text>
              <View style={{ flexDirection: "row", gap: 10 }}>
                <PressableScale onPress={allowAlways} style={[button(true), { flex: 1 }]}>
                  <Text style={{ color: "#fff", fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Allow all the time</Text>
                </PressableScale>
                <PressableScale onPress={dismissAlways} style={[button(false), { flex: 1, backgroundColor: "transparent", borderWidth: 1, borderColor: colors.border }]}>
                  <Text style={{ color: colors.foreground, fontWeight: "700", fontFamily: "Roboto_700Bold" }}>Not now</Text>
                </PressableScale>
              </View>
            </>
          )}
        </View>
      )}
    </View>
  );
}
