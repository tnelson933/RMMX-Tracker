import { Feather } from "@expo/vector-icons";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { Skeleton, SkeletonGroup } from "@/components/Skeleton";
import { PressableScale } from "@/components/PressableScale";
import { PressableDim } from "@/components/PressableDim";
import { useLocalSearchParams, useRouter } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, BackHandler, KeyboardTypeOptions, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, { FadeInDown, ReduceMotion, ZoomIn } from "react-native-reanimated";
import { haptics } from "@/lib/haptics";
import { KeyboardAwareScrollViewCompat } from "@/components/KeyboardAwareScrollViewCompat";
import { PdfViewer } from "@/components/PdfViewer";
import { useRiderAuth } from "@/context/AuthContext";
import { useColors } from "@/hooks/useColors";
import { API_BASE_URL } from "@/lib/apiBase";
import { NETWORK_ERROR_MESSAGE } from "@/lib/friendlyErrors";
import { goBack } from "@/lib/navigation";
import { nativePaymentSheetAvailable, payWithSheet } from "@/lib/payments";
import {
  EMAIL_RE, EMPTY_GEAR, RM_TRACKR_OPTION_ID, addOnOptions, dollars, entryFeeToday, hasGearStep, normalizeTransponder,
  prefillFromProfile, quote, registrationIsOpen, showsTransponder, soloGearProblem, teamGearProblem, teamProblem, teamSize, trackrOption,
  type RegisterInfo, type RiderPrefill, type TeamGear, type TeamMember, type TrackrChoice,
} from "@/lib/registration";

// Registration without leaving the app. The account's rider profiles (and
// each one's latest entries) fill the form: pick who's racing (automatic with
// one profile), and a returning rider lands on Review with everything filled
// in, their usual classes ticked, to check and pay. Waivers are still signed
// for every event. Whatever they add or change is saved back to the profile by
// the server. Card payments use Stripe's payment sheet inside the app; card
// details never touch RM Roost.

type Colors = ReturnType<typeof useColors>;
type StepId = "rider" | "team" | "classes" | "gear" | "bike" | "waiver" | "review";
const STEP_LABELS: Record<StepId, string> = { rider: "Rider", team: "Team", classes: "Classes", gear: "Transponder & add-ons", bike: "Bike", waiver: "Waiver", review: "Review & pay" };

interface Form {
  email: string; firstName: string; lastName: string; phone: string; dateOfBirth: string;
  bibNumber: string; amaNumber: string; clubIdNumber: string;
  streetAddress: string; city: string; homeState: string; zip: string;
  emergencyContact: string; emergencyPhone: string; statsEmailOptIn: boolean;
  classes: string[];
  trackrChoice: TrackrChoice; transponder: string; rfidSticker: boolean; options: string[];
  bikeBrand: string; bikeModel: string; bikeYear: string; sponsors: string;
  teamName: string; members: TeamMember[]; gear: TeamGear[];
}

const EMPTY_FORM: Form = {
  email: "", firstName: "", lastName: "", phone: "", dateOfBirth: "", bibNumber: "", amaNumber: "", clubIdNumber: "",
  streetAddress: "", city: "", homeState: "", zip: "", emergencyContact: "", emergencyPhone: "", statsEmailOptIn: false,
  classes: [], trackrChoice: "", transponder: "", rfidSticker: false, options: [],
  bikeBrand: "", bikeModel: "", bikeYear: "", sponsors: "", teamName: "", members: [], gear: [],
};

const BIKE_BRANDS = ["KTM", "Honda", "Gas Gas", "Husqvarna", "Yamaha", "Kawasaki", "Suzuki", "Beta"];

function stepsFor(info: RegisterInfo): StepId[] {
  const list: StepId[] = ["rider"];
  if (info.groupRace) list.push("team");
  list.push("classes");
  if (hasGearStep(info)) list.push("gear");
  list.push("bike");
  if (info.requireWaiver || info.requireLiabilityWaiver) list.push("waiver");
  list.push("review");
  return list;
}

/** A blank form for this event: the account email, empty team slots. */
function blankForm(info: RegisterInfo, accountEmail: string): Form {
  const size = info.groupRace ? teamSize(info.ridersPerGroup) : 0;
  return {
    ...EMPTY_FORM, email: accountEmail,
    members: Array.from({ length: Math.max(0, size - 1) }, () => ({ firstName: "", lastName: "", email: "" })),
    gear: Array.from({ length: size }, () => ({ ...EMPTY_GEAR })),
  };
}

/** The form filled from a rider's profile and latest entries; their usual classes ticked when offered. */
function formFromPrefill(info: RegisterInfo, base: Form, p: RiderPrefill): Form {
  // Shown as printed on the device; sent lower-case (normalizeTransponder).
  const tx = (normalizeTransponder(p.transponderNumber) ?? "").toUpperCase();
  const offered = new Set(info.raceClasses ?? []);
  const next: Form = {
    ...base,
    email: p.email || base.email,
    firstName: p.firstName, lastName: p.lastName, phone: p.phone, dateOfBirth: p.dateOfBirth,
    bibNumber: p.bibNumber, amaNumber: p.amaNumber, clubIdNumber: p.clubIdNumber, statsEmailOptIn: p.statsEmailOptIn,
    streetAddress: p.streetAddress, city: p.city, homeState: p.homeState, zip: p.zip,
    emergencyContact: p.emergencyContact, emergencyPhone: p.emergencyPhone,
    bikeBrand: p.bikeBrand, bikeModel: p.bikeModel, bikeYear: p.bikeYear, sponsors: p.sponsors,
    transponder: tx, trackrChoice: tx ? "own" : "",
    classes: p.usualClasses.filter(c => offered.has(c) && !p.registeredClasses.includes(c)),
  };
  if (next.gear.length > 0) next.gear = [{ ...EMPTY_GEAR, trackrChoice: tx ? "own" : "", trackrNumber: tx, rfidNumber: p.rfidNumber }, ...next.gear.slice(1)];
  return next;
}

interface PendingPayment {
  registrationId: number;
  sessionId: string;
  amountCents: number;
  sheet: { clientSecret: string; publishableKey: string; stripeAccount: string | null } | null;
}

interface Done { registrationId: number; riderName: string; raceClasses: string[]; eventName: string; amountPaid: number | null; payAtGate: boolean }

/** Age in years from MM/DD/YYYY or YYYY-MM-DD, or null. */
function ageOf(dob: string): number | null {
  const s = dob.trim();
  let y: number, m: number, d: number;
  let r = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (r) { y = +r[1]; m = +r[2]; d = +r[3]; } else {
    r = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
    if (!r) return null;
    m = +r[1]; d = +r[2]; y = +r[3];
  }
  const now = new Date();
  let age = now.getFullYear() - y;
  if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) age--;
  return age >= 0 && age < 120 ? age : null;
}

async function errorOf(res: Response, fallback: string): Promise<string> {
  try { const j = await res.json(); return j?.error || fallback; } catch { return fallback; }
}

// ── Small building blocks (outside the screen so inputs keep focus) ─────────

function Field({ colors, label, value, onChange, placeholder, keyboardType, autoCapitalize, required, error, half, maxLength, editable = true, hint }: {
  colors: Colors; label: string; value: string; onChange: (v: string) => void; placeholder?: string; keyboardType?: KeyboardTypeOptions;
  autoCapitalize?: "none" | "sentences" | "words" | "characters"; required?: boolean; error?: string | null; half?: boolean; maxLength?: number; editable?: boolean; hint?: string;
}) {
  return (
    <View style={{ flex: half ? 1 : undefined, marginBottom: 12 }}>
      <Text style={{ fontSize: 11, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Roboto_700Bold", textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 5 }}>
        {label}{required ? " *" : ""}
      </Text>
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={colors.mutedForeground}
        keyboardType={keyboardType}
        autoCapitalize={autoCapitalize ?? "words"}
        autoCorrect={false}
        maxLength={maxLength}
        editable={editable}
        style={{
          fontSize: 16, color: colors.foreground, fontFamily: "Roboto_400Regular",
          borderWidth: 1, borderColor: error ? colors.destructive : colors.border, borderRadius: 10,
          paddingHorizontal: 12, paddingVertical: 11, backgroundColor: editable ? colors.background : colors.muted,
        }}
      />
      {error ? <Text style={{ marginTop: 4, fontSize: 12, color: colors.destructive, fontFamily: "Roboto_400Regular" }}>{error}</Text>
        : hint ? <Text style={{ marginTop: 4, fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" }}>{hint}</Text> : null}
    </View>
  );
}

function Card({ colors, title, children, action }: { colors: Colors; title?: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <View style={{ backgroundColor: colors.card, borderRadius: 16, borderWidth: 1, borderColor: colors.border, padding: 16, marginBottom: 14 }}>
      {title ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View style={{ width: 4, height: 16, backgroundColor: colors.primary, transform: [{ skewX: "-18deg" }] }} />
            <Text style={{ fontSize: 15, color: colors.foreground, fontFamily: "Barlow_800ExtraBold", textTransform: "uppercase", letterSpacing: 0.5 }}>{title}</Text>
          </View>
          {action}
        </View>
      ) : null}
      {children}
    </View>
  );
}

function Check({ colors, checked, onPress, label, sub, disabled }: { colors: Colors; checked: boolean; onPress: () => void; label: string; sub?: string; disabled?: boolean }) {
  return (
    <Pressable disabled={disabled} onPress={onPress} accessibilityRole="checkbox" accessibilityState={{ checked, disabled }} style={({ pressed }) => ({
      flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, paddingHorizontal: 12, borderRadius: 12, marginBottom: 8,
      borderWidth: 1.5, borderColor: checked ? colors.primary : colors.border, backgroundColor: checked ? colors.primaryTint : pressed ? colors.muted : colors.background,
      opacity: disabled ? 0.5 : 1,
    })}>
      <Feather name={checked ? "check-square" : "square"} size={20} color={checked ? colors.primaryText : colors.mutedForeground} />
      <View style={{ flex: 1 }}>
        <Text style={{ fontSize: 15, color: colors.foreground, fontFamily: "Roboto_600SemiBold" }}>{label}</Text>
        {sub ? <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginTop: 2 }}>{sub}</Text> : null}
      </View>
    </Pressable>
  );
}

function Radio({ colors, selected, onPress, label, sub }: { colors: Colors; selected: boolean; onPress: () => void; label: string; sub?: string }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="radio" accessibilityState={{ checked: selected }} style={({ pressed }) => ({
      flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, paddingHorizontal: 12, borderRadius: 12, marginBottom: 8,
      borderWidth: 1.5, borderColor: selected ? colors.primary : colors.border, backgroundColor: selected ? colors.primaryTint : pressed ? colors.muted : colors.background,
    })}>
      <Feather name={selected ? "check-circle" : "circle"} size={20} color={selected ? colors.primaryText : colors.mutedForeground} />
      <View style={{ flex: 1 }}>
        <Text style={{ fontSize: 15, color: colors.foreground, fontFamily: "Roboto_600SemiBold" }}>{label}</Text>
        {sub ? <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", marginTop: 2 }}>{sub}</Text> : null}
      </View>
    </Pressable>
  );
}

function Row({ colors, label, value }: { colors: Colors; label: string; value?: string | null }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12, paddingVertical: 7, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border }}>
      <Text style={{ fontSize: 12, color: colors.mutedForeground, fontFamily: "Roboto_700Bold", textTransform: "uppercase", letterSpacing: 0.5, maxWidth: "45%" }}>{label}</Text>
      <Text style={{ flex: 1, textAlign: "right", fontSize: 14, color: value ? colors.foreground : colors.mutedForeground, fontFamily: "Roboto_500Medium" }}>{value || "—"}</Text>
    </View>
  );
}

// ── Screen ──────────────────────────────────────────────────────────────────

export default function RegisterScreen() {
  const { eventId: eventIdParam, riderId: riderIdParam, newRider: newRiderParam } = useLocalSearchParams<{ eventId: string; riderId?: string; newRider?: string }>();
  const eventId = Number(eventIdParam);
  const riderId = riderIdParam ? Number(riderIdParam) : null;
  const newRider = newRiderParam === "1" || !riderId;
  const router = useRouter();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { account, riderFetch, refreshProfiles, isAuthenticated } = useRiderAuth();

  const [info, setInfo] = useState<RegisterInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [f, setF] = useState<Form>(EMPTY_FORM);
  const [prefilled, setPrefilled] = useState(false);
  // Who's racing: the account's rider profiles (null while loading or on an older server).
  const [choices, setChoices] = useState<RiderPrefill[] | null>(null);
  const [activeRiderId, setActiveRiderId] = useState<number | null>(riderId && !newRiderParam ? riderId : null);
  const [isNewRider, setIsNewRider] = useState(newRider);
  const [picking, setPicking] = useState(false);
  // Landed past finished steps (returning rider): show where the details came from.
  const [jumped, setJumped] = useState(false);
  const [isMinor, setIsMinor] = useState(false);
  const [editInfo, setEditInfo] = useState(false);
  const [registeredClasses, setRegisteredClasses] = useState<string[]>([]);
  const [stepIdx, setStepIdx] = useState(0);
  const [stepError, setStepError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [bibState, setBibState] = useState<"idle" | "checking" | "available" | "taken">("idle");

  // Waivers
  const [ackAccepted, setAckAccepted] = useState(false);
  const [ackAt, setAckAt] = useState<string | null>(null);
  const [signerName, setSignerName] = useState("");
  const [asGuardian, setAsGuardian] = useState(false);
  const [esignConsent, setEsignConsent] = useState(false);
  const [signatureId, setSignatureId] = useState<number | null>(null);
  const [pdf, setPdf] = useState<{ url: string; title: string } | null>(null);

  // Discount code
  const [compInput, setCompInput] = useState("");
  const [comp, setComp] = useState<{ code: string; amount: number; discountType: "fixed" | "percentage" } | null>(null);
  const [compBusy, setCompBusy] = useState(false);
  const [compError, setCompError] = useState<string | null>(null);

  // Submit and payment
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingPayment | null>(null);
  // The profile the server put this entry on (a new rider's profile, once made).
  const [entryRiderId, setEntryRiderId] = useState<number | null>(null);
  const [done, setDone] = useState<Done | null>(null);

  const set = useCallback(<K extends keyof Form>(key: K, value: Form[K]) => {
    setF(prev => ({ ...prev, [key]: value }));
    setFieldErrors(prev => (prev[key as string] ? { ...prev, [key as string]: "" } : prev));
    setStepError(null);
  }, []);

  // ── Start the form for one rider (or a new one), past any steps already complete ──
  const startWith = (ev: RegisterInfo, p: RiderPrefill | null) => {
    const next = p ? formFromPrefill(ev, blankForm(ev, account?.email ?? ""), p) : blankForm(ev, account?.email ?? "");
    setActiveRiderId(p?.riderId ?? null);
    setIsNewRider(!p);
    setPicking(false);
    setPrefilled(!!p);
    setIsMinor(!!p?.isMinor);
    setAsGuardian(!!p?.isMinor);
    setRegisteredClasses(p?.registeredClasses ?? []);
    setFieldErrors({});
    setStepError(null);
    setSubmitError(null);
    // A different rider: nothing from another rider's unfinished checkout carries over.
    setPending(null);
    setEntryRiderId(null);
    setSignatureId(null);
    setF(next);
    // A minor's waiver is signed by a parent or guardian, so don't offer the child's name as the signature.
    setSignerName(p?.isMinor || (ageOf(next.dateOfBirth) ?? 99) < 18 ? "" : `${next.firstName} ${next.lastName}`.trim());
    setEditInfo(!next.firstName || !next.lastName);
    const startAt = p?.hasRaced ? firstOpenStep(ev, next, p) : 0;
    setStepIdx(startAt);
    setJumped(startAt > 0);
  };

  /**
   * Where a returning rider starts: the first step that still needs them. Team
   * and waiver steps always need them (teammates change; waivers are signed for
   * every event), and so does anything with a choice to buy.
   */
  const firstOpenStep = (ev: RegisterInfo, form: Form, p: RiderPrefill): number => {
    const list = stepsFor(ev);
    for (let i = 0; i < list.length; i++) {
      const id = list[i];
      if (id === "review" || id === "team" || id === "waiver") return i;
      if (validate(id, form, ev).error) return i;
      if (id === "gear") {
        const hasOwn = ev.groupRace ? form.gear[0]?.trackrChoice === "own" : form.trackrChoice === "own";
        const settled = (!showsTransponder(ev) || hasOwn)
          && addOnOptions(ev).length === 0
          && (!(Number(ev.rfidStickerFee ?? 0) > 0) || !!p.rfidNumber.trim());
        if (!settled) return i;
      }
      if (id === "bike" && !form.bikeBrand.trim()) return i;
    }
    return 0;
  };

  // ── Load the event and the account's riders ──
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/public/events/${eventId}/register-info`);
        if (!res.ok) throw new Error(res.status === 404 ? "This event couldn't be found." : await errorOf(res, `Couldn't load this event (error ${res.status}).`));
        const ev = (await res.json()) as RegisterInfo;
        if (cancelled) return;
        // Every rider profile on this account, each with its form filled in.
        const pr = await riderFetch(`/api/rider/registration-prefill?eventId=${eventId}`);
        let list: RiderPrefill[] | null = null;
        if (pr.ok) list = ((await pr.json().catch(() => null))?.riders as RiderPrefill[] | undefined) ?? [];
        // Never fall back to a blank "new rider" form on a failed load: that made a second profile.
        else if (pr.status !== 404) throw new Error(await errorOf(pr, "Couldn't load your rider profiles. Check your connection and try again."));
        if (cancelled) return;
        setInfo(ev);
        setChoices(list);
        if (newRiderParam === "1") {
          startWith(ev, null);
        } else if (list) {
          const wanted = riderId ? list.find(r => r.riderId === riderId) : undefined;
          if (wanted) startWith(ev, wanted);
          else if (list.length === 1) startWith(ev, list[0]);
          else if (list.length === 0) startWith(ev, null);
          else { setF(blankForm(ev, account?.email ?? "")); setPicking(true); }
        } else if (riderId) {
          // A server without the prefill route: the saved profile alone.
          const [p, rc] = await Promise.all([
            riderFetch(`/api/rider/profiles/${riderId}`),
            fetch(`${API_BASE_URL}/api/public/events/${eventId}/rider-classes?riderId=${riderId}`),
          ]);
          if (!p.ok) throw new Error(await errorOf(p, "Couldn't load this rider's details. Try again."));
          const classes = rc.ok ? ((await rc.json().catch(() => null))?.registeredClasses ?? []) : [];
          if (cancelled) return;
          setInfo(ev);
          startWith(ev, prefillFromProfile(await p.json(), classes));
        } else {
          startWith(ev, null);
        }
        setLoadError(null);
      } catch (e: any) {
        if (!cancelled) setLoadError(e instanceof TypeError ? NETWORK_ERROR_MESSAGE : (e?.message ?? "Couldn't load this event."));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId, riderId, newRiderParam, account?.email, riderFetch, reloadKey]);

  // ── Live check that the plate number is free (events with unique numbers) ──
  useEffect(() => {
    const bib = f.bibNumber.trim();
    if (!info?.noDuplicateBibs || !bib) { setBibState("idle"); return; }
    setBibState("checking");
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      const exclude = activeRiderId ? `&excludeRiderId=${activeRiderId}` : "";
      fetch(`${API_BASE_URL}/api/public/events/${eventId}/check-bib?bib=${encodeURIComponent(bib)}${exclude}`, { signal: ctrl.signal })
        .then(r => (r.ok ? r.json() : Promise.reject(new Error("check failed"))))
        .then(j => setBibState(j?.taken ? "taken" : "available"))
        .catch(() => { if (!ctrl.signal.aborted) setBibState("idle"); });
    }, 400);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [f.bibNumber, info?.noDuplicateBibs, eventId, activeRiderId]);

  const steps = useMemo<StepId[]>(() => (info ? stepsFor(info) : ["rider"]), [info]);
  const step = steps[Math.min(stepIdx, steps.length - 1)];

  const q = useMemo(() => info ? quote(info, {
    classes: f.classes, trackrChoice: f.trackrChoice, rfidSticker: f.rfidSticker, options: f.options, team: f.gear,
    comp: comp ? { amount: comp.amount, discountType: comp.discountType } : null,
  }) : null, [info, f.classes, f.trackrChoice, f.rfidSticker, f.options, f.gear, comp]);

  const minorNow = isMinor || (ageOf(f.dateOfBirth) ?? 99) < 18;
  useEffect(() => {
    if (!minorNow) return;
    setAsGuardian(true);
    // The pre-filled signature was the rider's own name: a guardian types theirs.
    setSignerName(prev => (prev.trim() === `${f.firstName} ${f.lastName}`.trim() ? "" : prev));
  }, [minorNow]);

  // ── Validation per step ──
  const validate = (id: StepId, form: Form = f, ev: RegisterInfo | null = info): { error: string | null; fields: Record<string, string> } => {
    const fields: Record<string, string> = {};
    if (!ev) return { error: null, fields };
    if (id === "rider") {
      if (!form.firstName.trim()) fields.firstName = "Enter a first name.";
      if (!form.lastName.trim()) fields.lastName = "Enter a last name.";
      if (!EMAIL_RE.test(form.email.trim())) fields.email = "Enter a valid email.";
      if (ev.requireAma && !form.amaNumber.trim()) fields.amaNumber = "This event needs an AMA number.";
      if (ev.requireClubId && !form.clubIdNumber.trim()) fields.clubIdNumber = "This event needs a club ID number.";
      if (bibState === "taken") fields.bibNumber = "That number is taken at this event. Pick another.";
      if (Object.keys(fields).length) return { error: "Fill in the highlighted fields.", fields };
    }
    if (id === "team") return { error: teamProblem(form.teamName, form.members, ev.ridersPerGroup), fields };
    if (id === "classes" && form.classes.length === 0) return { error: "Pick at least one class.", fields };
    if (id === "gear") {
      const problem = ev.groupRace ? teamGearProblem(ev, form.gear) : (showsTransponder(ev) ? soloGearProblem(ev, form.trackrChoice, form.transponder) : null);
      if (problem) return { error: problem, fields };
    }
    if (id === "waiver") {
      if (ev.requireWaiver && !ackAccepted) return { error: "Read and accept the rider acknowledgement to continue.", fields };
      if (ev.requireLiabilityWaiver && !signatureId) {
        if (!signerName.trim()) return { error: "Type your full legal name to sign the waiver.", fields };
        if (!esignConsent) return { error: "Agree to sign the waiver electronically to continue.", fields };
      }
    }
    return { error: null, fields };
  };

  // The rider backed out of the payment form and is changing something: the next
  // tap registers again for the new total (the server voids the unpaid entry and
  // cancels its payment). The waiver signature went with that entry, so it's
  // signed again with the name and consent already given.
  const dropPending = () => {
    if (!pending) return;
    setPending(null);
    setSignatureId(null);
  };

  const goTo = (i: number) => {
    setStepIdx(i);
    setStepError(null);
    setSubmitError(null);
    dropPending();
  };

  const next = () => {
    const v = validate(step);
    if (v.error) {
      setStepError(v.error);
      setFieldErrors(v.fields);
      if (step === "rider" && Object.keys(v.fields).length) setEditInfo(true);
      return;
    }
    goTo(stepIdx + 1);
  };

  const back = () => {
    if (stepIdx === 0) goBack(router);
    else goTo(stepIdx - 1);
  };

  // ── Discount code ──
  const applyComp = async () => {
    const code = compInput.trim().toUpperCase();
    if (!code) return;
    dropPending();
    setCompBusy(true);
    setCompError(null);
    try {
      const res = await fetch(`${API_BASE_URL}/api/public/events/${eventId}/validate-comp-code`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, email: f.email.trim(), firstName: f.firstName.trim(), lastName: f.lastName.trim() }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.valid) { setComp(null); setCompError(j.error || "That code isn't valid for this event."); return; }
      setComp({ code, amount: Number(j.amount) || 0, discountType: j.discountType === "percentage" ? "percentage" : "fixed" });
    } catch {
      setCompError("No connection. Try again.");
    } finally {
      setCompBusy(false);
    }
  };

  // ── Payment ──
  const verifyPayment = async (p: PendingPayment): Promise<Done | null> => {
    const res = await fetch(`${API_BASE_URL}/api/public/registrations/${p.registrationId}/verify-payment`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: p.sessionId }),
    });
    if (res.status === 402) return null;
    if (!res.ok) throw new Error(await errorOf(res, "We couldn't confirm the payment. Check My Races in a minute, or contact the organizer."));
    const j = await res.json();
    return { registrationId: j.registrationId, riderName: j.riderName, raceClasses: j.raceClasses ?? [], eventName: j.eventName, amountPaid: j.amountPaid ?? null, payAtGate: false };
  };

  const finish = (d: Done) => {
    setPending(null);
    setDone(d);
    haptics.success();
    void refreshProfiles().catch(() => {});
  };

  const pay = async (p: PendingPayment) => {
    setSubmitError(null);
    setSubmitting(true);
    try {
      if (p.sheet && nativePaymentSheetAvailable()) {
        const r = await payWithSheet({
          ...p.sheet,
          merchantName: info?.clubName || "RM Roost",
          email: f.email.trim(),
          name: `${f.firstName} ${f.lastName}`.trim(),
          primaryColor: colors.primary,
        });
        if (r.status === "canceled") { setSubmitError("Payment not finished. Your spot isn't held until you pay."); return; }
        if (r.status === "failed") { setSubmitError(r.message); return; }
        // The card went through; Stripe can take a moment to report it. A lost
        // connection here doesn't undo the payment (the server also confirms it
        // on its own), so never fall back to showing "Pay" again.
        for (let i = 0; i < 6; i++) {
          const d = await verifyPayment(p).catch(() => null);
          if (d) { finish(d); return; }
          await new Promise(res => setTimeout(res, 1500));
        }
        finish({ registrationId: p.registrationId, riderName: `${f.firstName} ${f.lastName}`, raceClasses: f.classes, eventName: info?.name ?? "", amountPaid: p.amountCents / 100, payAtGate: false });
        return;
      }
      // Payment only ever happens in the app's own payment sheet; never send riders out to a web page.
      setSubmitError("Card payments aren't available in the app right now. Your entry isn't held until it's paid. Contact the event organizer.");
    } catch (e: any) {
      setSubmitError(e instanceof TypeError ? NETWORK_ERROR_MESSAGE : (e?.message ?? "Couldn't finish the payment. Check My Races before trying again, so you're not charged twice."));
    } finally {
      setSubmitting(false);
    }
  };

  // ── Submit ──
  const submit = async () => {
    if (!info || !q) return;
    for (const [i, id] of steps.entries()) {
      if (id === "review") break;
      const v = validate(id);
      if (v.error) { goTo(i); setStepError(v.error); setFieldErrors(v.fields); return; }
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      let sigId = signatureId;
      if (info.requireLiabilityWaiver && !sigId) {
        const res = await fetch(`${API_BASE_URL}/api/public/events/${eventId}/liability-waiver/sign`, {
          method: "POST", headers: { "Content-Type": "application/json", ...(account?.mobileToken ? { Authorization: `Bearer ${account.mobileToken}` } : {}) },
          body: JSON.stringify({
            signerName: signerName.trim(), signerEmail: f.email.trim(), consentToEsign: true,
            signerType: asGuardian || minorNow ? "guardian" : "self", minorRiderName: asGuardian || minorNow ? `${f.firstName} ${f.lastName}`.trim() : null,
          }),
        });
        if (!res.ok) throw new Error(await errorOf(res, "Couldn't sign the waiver. Try again."));
        sigId = (await res.json().catch(() => null))?.signatureId ?? null;
        if (!sigId) throw new Error("Couldn't sign the waiver. Try again.");
        setSignatureId(sigId);
      }
      const group = !!info.groupRace;
      const size = teamSize(info.ridersPerGroup);
      const soloTx = !group && f.trackrChoice === "own" ? (normalizeTransponder(f.transponder) ?? "") : "";
      const optionIds = [...f.options, ...(!group && f.trackrChoice === "buy" ? [RM_TRACKR_OPTION_ID] : [])];
      const body = {
        firstName: f.firstName.trim(), lastName: f.lastName.trim(), email: f.email.trim(), phone: f.phone.trim(), dateOfBirth: f.dateOfBirth.trim(),
        emergencyContact: f.emergencyContact.trim(), emergencyPhone: f.emergencyPhone.trim(),
        streetAddress: f.streetAddress.trim(), city: f.city.trim(), homeState: f.homeState.trim().toUpperCase(), zip: f.zip.trim(),
        bibNumber: f.bibNumber.trim(), amaNumber: f.amaNumber.trim(), clubIdNumber: f.clubIdNumber.trim(),
        bikeBrand: f.bikeBrand.trim(), bikeModel: f.bikeModel.trim(), bikeYear: f.bikeYear.trim(), sponsors: f.sponsors.trim(),
        statsEmailOptIn: f.statsEmailOptIn,
        rentTransponder: !group && f.trackrChoice === "rent",
        purchaseRfidSticker: !group && f.rfidSticker,
        myLapsTransponderNumber: soloTx,
        raceClasses: f.classes,
        selectedPurchaseOptions: (info.purchaseOptions ?? []).filter(o => optionIds.includes(o.id) && !(group && o.id === RM_TRACKR_OPTION_ID)),
        compCode: comp?.code ?? null,
        waiverAcknowledgedAt: info.requireWaiver && ackAccepted ? ackAt : null,
        waiverSnapshot: info.requireWaiver && ackAccepted ? (info.waiverText ?? null) : null,
        liabilityWaiverSignatureId: sigId,
        // Trying again after an unfinished payment: the same profile, never a second new rider.
        ...(entryRiderId ? { riderId: entryRiderId } : activeRiderId ? { riderId: activeRiderId } : {}),
        ...(isNewRider && !entryRiderId ? { newRider: true } : {}),
        ...(group ? {
          teamName: f.teamName.trim(),
          teamMembers: f.members.slice(0, size - 1).map(m => ({ firstName: m.firstName.trim(), lastName: m.lastName.trim(), email: m.email.trim() })),
          teamGear: Array.from({ length: size }, (_, i) => {
            const g = f.gear[i] ?? EMPTY_GEAR;
            return { trackrChoice: g.trackrChoice || null, trackrNumber: g.trackrChoice === "own" ? g.trackrNumber.trim() : "", rfidNumber: g.rfidNumber.trim(), buyRfid: g.buyRfid && !g.rfidNumber.trim() };
          }),
        } : {}),
        // Pay in the app's Stripe payment sheet.
        paymentSheet: true,
      };
      const res = await riderFetch(`/api/public/events/${eventId}/register`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Registration didn't go through. Try again.");
      if (typeof j.riderId === "number") setEntryRiderId(j.riderId);
      if (j.requiresPayment) {
        const p: PendingPayment = {
          registrationId: j.registrationId, sessionId: j.sessionId, amountCents: Math.round((Number(j.totalCharged ?? j.entryFee) || 0) * 100),
          sheet: j.paymentSheet?.clientSecret ? j.paymentSheet : null,
        };
        setPending(p);
        setSubmitting(false);
        await pay(p);
        return;
      }
      finish({ registrationId: j.registrationId, riderName: j.riderName, raceClasses: j.raceClasses ?? f.classes, eventName: j.eventName, amountPaid: null, payAtGate: q.totalCents > 0 && !info.paymentEnabled });
    } catch (e: any) {
      setSubmitError(e instanceof TypeError ? NETWORK_ERROR_MESSAGE : (e?.message ?? "Registration didn't go through. Try again."));
    } finally {
      setSubmitting(false);
    }
  };

  const confirmLeave = () => {
    if (pending && !done) {
      Alert.alert("Leave without paying?", "Your entry isn't held until it's paid. You can register again later.", [
        { text: "Stay", style: "cancel" },
        { text: "Leave", style: "destructive", onPress: () => goBack(router) },
      ]);
      return;
    }
    back();
  };

  const leaveRef = useRef(confirmLeave);
  leaveRef.current = confirmLeave;
  const formOpen = !loading && !!info && !done && isAuthenticated;
  useEffect(() => {
    if (!formOpen) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      // The waiver PDF closes itself (its Modal handles back).
      leaveRef.current();
      return true;
    });
    return () => sub.remove();
  }, [formOpen]);

  // ── Styles ──
  const s = StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.background },
    header: { paddingTop: insets.top + 8, paddingHorizontal: 16, paddingBottom: 12, backgroundColor: colors.card, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
    backBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: colors.muted, alignItems: "center", justifyContent: "center" },
    title: { fontSize: 18, color: colors.foreground, fontFamily: "Barlow_800ExtraBold", textTransform: "uppercase", letterSpacing: 0.3 },
    sub: { fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_400Regular" },
    body: { padding: 16, paddingBottom: 40 },
    footer: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: insets.bottom + 12, backgroundColor: colors.card, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, gap: 8 },
    primaryBtn: { backgroundColor: colors.primary, borderRadius: 999, paddingVertical: 15, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 8 },
    btnText: { color: "#fff", fontSize: 16, fontFamily: "Barlow_700Bold", textTransform: "uppercase", letterSpacing: 1 },
    note: { fontSize: 13, color: colors.mutedForeground, fontFamily: "Roboto_400Regular", lineHeight: 19 },
    err: { fontSize: 13, color: colors.destructive, fontFamily: "Roboto_500Medium", lineHeight: 19 },
    chip: { paddingHorizontal: 14, paddingVertical: 9, borderRadius: 999, borderWidth: 1.5, marginRight: 8, marginBottom: 8 },
    link: { color: colors.primaryText, fontFamily: "Roboto_600SemiBold", fontSize: 14 },
  });

  // ── Loading / errors / closed / done ──
  if (loading) {
    // The header is real (Close works while loading); the rest is shaped like the rider picker.
    return (
      <View style={s.root}>
        <View style={s.header}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <PressableScale style={s.backBtn} onPress={() => goBack(router)} hitSlop={8} accessibilityLabel="Close">
              <Feather name="x" size={18} color={colors.foreground} />
            </PressableScale>
            <SkeletonGroup style={{ flex: 1, gap: 6 }}>
              <Skeleton width="70%" height={18} />
              <Skeleton width="35%" height={12} />
            </SkeletonGroup>
          </View>
        </View>
        <SkeletonGroup style={{ padding: 16, gap: 10 }}>
          <Skeleton width="90%" height={12} />
          <Skeleton width="60%" height={12} style={{ marginBottom: 6 }} />
          {[0, 1, 2].map(i => <Skeleton key={i} height={58} radius={12} />)}
        </SkeletonGroup>
      </View>
    );
  }
  const centered = (icon: keyof typeof Feather.glyphMap, title: string, message: string, extra?: React.ReactNode) => (
    <View style={[s.root, { alignItems: "center", justifyContent: "center", padding: 32, gap: 10 }]}>
      <Feather name={icon} size={40} color={colors.mutedForeground} />
      <Text style={{ fontSize: 20, color: colors.foreground, fontFamily: "Barlow_800ExtraBold", textTransform: "uppercase", textAlign: "center" }}>{title}</Text>
      <Text style={[s.note, { textAlign: "center" }]}>{message}</Text>
      {extra}
      <PressableDim onPress={() => goBack(router)} style={{ marginTop: 10 }}><Text style={s.link}>Go back</Text></PressableDim>
    </View>
  );
  if (!isAuthenticated) return centered("user", "Sign in to register", "Sign in or create a free rider account first.", <PressableDim onPress={() => router.push("/login" as any)}><Text style={s.link}>Sign in</Text></PressableDim>);
  if (!info) return centered("alert-circle", "Couldn't load registration", loadError ?? "Try again in a minute.",
    <PressableDim onPress={() => { setLoading(true); setLoadError(null); setReloadKey(k => k + 1); }}><Text style={s.link}>Try again</Text></PressableDim>);
  if (!registrationIsOpen(info) && !done) return centered("clock", "Registration isn't open", "Entries for this race aren't being taken right now.");

  if (done) {
    return (
      <View style={[s.root, { paddingTop: insets.top + 40, paddingHorizontal: 20 }]}>
        <View style={{ alignItems: "center", gap: 10, marginBottom: 24 }}>
          {/* Success moment: the check springs in, the title follows (static with reduced motion). */}
          <Animated.View entering={ZoomIn.springify().damping(12).reduceMotion(ReduceMotion.System)}
            style={{ width: 72, height: 72, borderRadius: 36, backgroundColor: colors.successTint, alignItems: "center", justifyContent: "center" }}>
            <Feather name="check" size={40} color={colors.success} />
          </Animated.View>
          <Animated.Text entering={FadeInDown.delay(120).duration(260).reduceMotion(ReduceMotion.System)}
            style={{ fontSize: 26, color: colors.foreground, fontFamily: "Barlow_800ExtraBold_Italic", textTransform: "uppercase" }}>You're in!</Animated.Text>
          <Text style={[s.note, { textAlign: "center" }]}>{done.riderName} is registered for {done.eventName}.</Text>
        </View>
        <Card colors={colors}>
          <Row colors={colors} label="Confirmation" value={`REG-${String(done.registrationId).padStart(5, "0")}`} />
          <Row colors={colors} label={done.raceClasses.length > 1 ? "Classes" : "Class"} value={done.raceClasses.join(", ")} />
          {done.amountPaid != null ? <Row colors={colors} label="Paid" value={dollars(Math.round(done.amountPaid * 100))} /> : null}
          {done.payAtGate ? <Row colors={colors} label="Fees" value="Pay at the gate" /> : null}
        </Card>
        <Text style={[s.note, { textAlign: "center", marginBottom: 20 }]}>A confirmation email is on its way. Your race shows up in My Races.</Text>
        <PressableScale style={s.primaryBtn} onPress={() => (router.canGoBack() ? router.back() : router.replace(`/event/${eventId}` as any))}>
          <Text style={s.btnText}>Back to event</Text>
        </PressableScale>
        <PressableDim style={{ alignItems: "center", marginTop: 16 }} onPress={() => router.replace("/(tabs)/my-races" as any)}>
          <Text style={s.link}>Go to My Races</Text>
        </PressableDim>
      </View>
    );
  }

  // ── Who's racing (an account with more than one rider profile) ──
  const canSwitchRider = (choices?.length ?? 0) > 0;
  if (picking) {
    return (
      <View style={s.root}>
        <View style={s.header}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <PressableScale style={s.backBtn} onPress={() => (f.firstName ? setPicking(false) : goBack(router))} hitSlop={8} accessibilityLabel="Back">
              <Feather name="x" size={18} color={colors.foreground} />
            </PressableScale>
            <View style={{ flex: 1 }}>
              <Text style={s.title} numberOfLines={1}>{info.name}</Text>
              <Text style={s.sub} numberOfLines={1}>Who's racing?</Text>
            </View>
          </View>
        </View>
        <KeyboardAwareScrollViewCompat keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={s.body}>
          <Text style={[s.note, { marginBottom: 12 }]}>Pick a rider. Their details, numbers and usual classes are filled in for you.</Text>
          {(choices ?? []).map(c => {
            const all = (info.raceClasses ?? []).length > 0 && (info.raceClasses ?? []).every(cls => c.registeredClasses.includes(cls));
            const sub = all ? "Already registered for every class"
              : c.registeredClasses.length ? `Registered: ${c.registeredClasses.join(", ")}`
              : c.usualClasses.length ? `Usually races ${c.usualClasses.join(", ")}` : c.bibNumber ? `#${c.bibNumber}` : undefined;
            return (
              <Radio key={c.riderId} colors={colors} selected={activeRiderId === c.riderId && !isNewRider}
                onPress={() => startWith(info, c)}
                label={`${c.firstName} ${c.lastName}`.trim() || "Unnamed rider"} sub={sub} />
            );
          })}
          <Pressable onPress={() => startWith(info, null)} style={({ pressed }) => ({ marginTop: 4, padding: 12, borderRadius: 12, borderWidth: 1, borderStyle: "dashed", borderColor: pressed ? colors.primary : colors.border, flexDirection: "row", alignItems: "center", gap: 8 })}>
            <Feather name="user-plus" size={16} color={colors.primaryText} />
            <Text style={{ fontSize: 15, color: colors.primaryText, fontFamily: "Roboto_600SemiBold" }}>Someone else (new rider)</Text>
          </Pressable>
        </KeyboardAwareScrollViewCompat>
      </View>
    );
  }
  const switchRider = canSwitchRider ? <PressableDim onPress={() => { dropPending(); setPicking(true); }} hitSlop={10}><Text style={s.link}>Change rider</Text></PressableDim> : null;

  const fee = entryFeeToday(info);
  const tOpt = trackrOption(info);
  const options = addOnOptions(info);
  const size = info.groupRace ? teamSize(info.ridersPerGroup) : 0;
  const field = (key: keyof Form, label: string, extra: Partial<React.ComponentProps<typeof Field>> = {}) => (
    <Field colors={colors} label={label} value={String(f[key] ?? "")} onChange={v => set(key, v as never)} error={fieldErrors[key as string] || null} {...extra} />
  );

  // ── Step bodies ──
  const riderStep = () => {
    const summary = (
      <>
        <Row colors={colors} label="Name" value={`${f.firstName} ${f.lastName}`.trim()} />
        <Row colors={colors} label="Email" value={f.email} />
        <Row colors={colors} label="Phone" value={f.phone} />
        <Row colors={colors} label="Birth date" value={f.dateOfBirth} />
        <Row colors={colors} label="Number" value={f.bibNumber ? `#${f.bibNumber}` : ""} />
        {info.requireAma || f.amaNumber ? <Row colors={colors} label="AMA #" value={f.amaNumber} /> : null}
        <Row colors={colors} label="Address" value={[f.streetAddress, f.city, [f.homeState, f.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")} />
        <Row colors={colors} label="Emergency" value={[f.emergencyContact, f.emergencyPhone].filter(Boolean).join(" · ")} />
      </>
    );
    const needClubId = !!info.requireClubId;
    return (
      <>
        {prefilled && !editInfo ? (
          <Card colors={colors} title={f.firstName ? `${f.firstName}'s info` : "Your info"} action={
            <View style={{ flexDirection: "row", gap: 16 }}>
              {switchRider}
              <PressableDim onPress={() => setEditInfo(true)} hitSlop={10}><Text style={s.link}>Edit</Text></PressableDim>
            </View>
          }>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 }}>
              <Feather name="zap" size={14} color={colors.success} />
              <Text style={[s.note, { flex: 1 }]}>Filled in from your profile. Tap Edit to change anything.</Text>
            </View>
            {summary}
            {(() => {
              const missing = [!f.phone && "phone", !f.emergencyContact && "emergency contact", !f.dateOfBirth && "birth date"].filter(Boolean) as string[];
              return missing.length ? (
                <PressableDim onPress={() => setEditInfo(true)} style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 10 }}>
                  <Feather name="plus-circle" size={14} color={colors.primaryText} />
                  <Text style={[s.link, { fontSize: 13, flex: 1 }]}>Add your {missing.join(", ").replace(/, ([^,]*)$/, " and $1")} (saved for next time)</Text>
                </PressableDim>
              ) : null;
            })()}
            {needClubId ? <View style={{ marginTop: 12 }}>{field("clubIdNumber", "Club ID #", { required: true, autoCapitalize: "characters" })}</View> : null}
            {bibState === "taken" ? <Text style={[s.err, { marginTop: 8 }]}>Number {f.bibNumber} is taken at this event. Tap Edit to pick another.</Text> : null}
          </Card>
        ) : (
          <>
            {prefilled ? null : (
              <Text style={[s.note, { marginBottom: 12 }]}>Anything you enter is saved to this rider's profile, so next time it's filled in for you.</Text>
            )}
            <Card colors={colors} title={isNewRider ? "New rider" : "Rider"} action={switchRider}>
              <View style={{ flexDirection: "row", gap: 10 }}>
                {field("firstName", "First name", { required: true, half: true })}
                {field("lastName", "Last name", { required: true, half: true })}
              </View>
              {field("email", "Email", { required: true, keyboardType: "email-address", autoCapitalize: "none", editable: isNewRider, hint: isNewRider ? "Use your account email so this rider shows up in your app." : undefined })}
              {field("phone", "Phone", { keyboardType: "phone-pad" })}
              {field("dateOfBirth", "Birth date", { placeholder: "MM/DD/YYYY", keyboardType: "numbers-and-punctuation" })}
              <View style={{ flexDirection: "row", gap: 10 }}>
                {field("bibNumber", "Preferred number", {
                  half: true, keyboardType: "number-pad", maxLength: 4,
                  hint: bibState === "available" ? "Available" : bibState === "checking" ? "Checking…" : undefined,
                  error: bibState === "taken" ? "Taken at this event" : fieldErrors.bibNumber || null,
                })}
                {info.requireAma ? field("amaNumber", "AMA #", { required: true, half: true, autoCapitalize: "characters" }) : field("amaNumber", "AMA # (optional)", { half: true, autoCapitalize: "characters" })}
              </View>
              {needClubId ? field("clubIdNumber", "Club ID #", { required: true, autoCapitalize: "characters" }) : null}
            </Card>
            <Card colors={colors} title="Contact">
              {field("streetAddress", "Street address")}
              <View style={{ flexDirection: "row", gap: 10 }}>
                {field("city", "City", { half: true })}
                <View style={{ width: 70 }}>{field("homeState", "State", { autoCapitalize: "characters", maxLength: 2 })}</View>
                <View style={{ width: 90 }}>{field("zip", "ZIP", { keyboardType: "number-pad", maxLength: 10 })}</View>
              </View>
              {field("emergencyContact", "Emergency contact")}
              {field("emergencyPhone", "Emergency phone", { keyboardType: "phone-pad" })}
            </Card>
          </>
        )}
        <Check colors={colors} checked={f.statsEmailOptIn} onPress={() => set("statsEmailOptIn", !f.statsEmailOptIn)} label="Email me my race stats" sub="Lap times and results after the race." />
      </>
    );
  };

  const teamStep = () => (
    <>
      <Card colors={colors} title="Team">
        <Field colors={colors} label="Team name" required value={f.teamName} onChange={v => set("teamName", v)} />
        <Text style={s.note}>You're rider 1 (team captain). Add your {size - 1 === 1 ? "teammate" : `${size - 1} teammates`} below. We'll fill in anyone already in the system by email.</Text>
      </Card>
      {f.members.map((m, i) => (
        <Card colors={colors} key={i} title={`Rider ${i + 2}`}>
          <View style={{ flexDirection: "row", gap: 10 }}>
            <Field colors={colors} half label="First name" required value={m.firstName} onChange={v => set("members", f.members.map((x, j) => (j === i ? { ...x, firstName: v } : x)))} />
            <Field colors={colors} half label="Last name" required value={m.lastName} onChange={v => set("members", f.members.map((x, j) => (j === i ? { ...x, lastName: v } : x)))} />
          </View>
          <Field colors={colors} label="Email" required keyboardType="email-address" autoCapitalize="none" value={m.email} onChange={v => set("members", f.members.map((x, j) => (j === i ? { ...x, email: v } : x)))} />
        </Card>
      ))}
    </>
  );

  const classesStep = () => {
    const all = info.raceClasses ?? [];
    return (
      <Card colors={colors} title="Pick your classes">
        {fee > 0 ? <Text style={[s.note, { marginBottom: 10 }]}>{dollars(Math.round(fee * 100))} per class{info.earlyBirdActive ? " (early-bird price)" : ""}.</Text> : null}
        {all.length === 0 ? <Text style={s.note}>This event hasn't listed its classes yet.</Text> : null}
        {all.map(cls => {
          const already = registeredClasses.includes(cls);
          const on = f.classes.includes(cls);
          return (
            <Check key={cls} colors={colors} disabled={already} checked={on || already}
              onPress={() => set("classes", on ? f.classes.filter(c => c !== cls) : [...f.classes, cls])}
              label={cls} sub={already ? "Already registered" : (info.classDetails?.[cls] ?? undefined)} />
          );
        })}
      </Card>
    );
  };

  const gearChoices = (choice: TrackrChoice, onChoice: (c: TrackrChoice) => void, number: string, onNumber: (v: string) => void, who: string) => (
    <>
      <Radio colors={colors} selected={choice === "own"} onPress={() => onChoice("own")} label={`${who} own RM TrackR`} />
      {choice === "own" ? (
        <Field colors={colors} label="RM TrackR number" value={number} onChange={onNumber} autoCapitalize="characters" maxLength={9} placeholder="As printed on it" />
      ) : null}
      {info.transponderRentalEnabled ? (
        <Radio colors={colors} selected={choice === "rent"} onPress={() => onChoice("rent")} label="Rent one for this race"
          sub={info.transponderRentalFee ? `${dollars(Math.round(Number(info.transponderRentalFee) * 100))}, pick it up at check-in` : "Pick it up at check-in"} />
      ) : null}
      {tOpt ? (
        <Radio colors={colors} selected={choice === "buy"} onPress={() => onChoice("buy")} label={`Buy an ${tOpt.name}`} sub={`${dollars(Math.round(Number(tOpt.amount) * 100))}, yours to keep`} />
      ) : null}
      {!info.requireTransponder ? <Radio colors={colors} selected={choice === ""} onPress={() => onChoice("")} label="No transponder" /> : null}
    </>
  );

  // The rider's own RM TrackRs (they may own one per bike), from the prefill.
  // (Plain value, not a hook: this runs after the screen's early returns.)
  const ownTransponders = [...new Set((choices?.find(c => c.riderId === activeRiderId)?.transponderOptions ?? [])
    .map(n => (normalizeTransponder(n) ?? "").toUpperCase()).filter(Boolean))];

  const gearStep = () => {
    const rfidFee = Number(info.rfidStickerFee ?? 0);
    return (
      <>
        {showsTransponder(info) && !info.groupRace ? (
          <Card colors={colors} title="Transponder">
            {info.requireTransponder ? <Text style={[s.note, { marginBottom: 10 }]}>This event needs a transponder.</Text> : null}
            {gearChoices(f.trackrChoice, c => set("trackrChoice", c), f.transponder, v => set("transponder", v), "My")}
            {f.trackrChoice === "own" && ownTransponders.length > 1 ? (
              <View style={{ gap: 6, marginTop: 4 }} accessibilityLabel="Your RM TrackRs">
                <Text style={s.note}>Your RM TrackRs: tap the one on this bike.</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {ownTransponders.map(n => {
                    const on = f.transponder.trim().toUpperCase() === n;
                    return (
                      <PressableScale key={n} onPress={() => set("transponder", n)} accessibilityRole="button" accessibilityState={{ selected: on }}
                        style={{ borderRadius: 999, borderWidth: 2, borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.primary : "transparent", paddingHorizontal: 14, paddingVertical: 6 }}>
                        <Text style={{ color: on ? "#FFFFFF" : colors.foreground, fontVariant: ["tabular-nums"], fontSize: 14 }}>{n}</Text>
                      </PressableScale>
                    );
                  })}
                </View>
              </View>
            ) : null}
          </Card>
        ) : null}
        {info.groupRace ? f.gear.map((g, i) => {
          const upd = (patch: Partial<TeamGear>) => set("gear", f.gear.map((x, j) => (j === i ? { ...x, ...patch } : x)));
          const name = i === 0 ? "You" : (`${f.members[i - 1]?.firstName ?? ""}`.trim() || `Rider ${i + 1}`);
          return (
            <Card colors={colors} key={i} title={i === 0 ? "Your gear" : `${name}'s gear`}>
              {showsTransponder(info) ? gearChoices(g.trackrChoice, c => upd({ trackrChoice: c }), g.trackrNumber, v => upd({ trackrNumber: v }), i === 0 ? "My" : "Their") : null}
              {rfidFee > 0 ? (
                <>
                  <Field colors={colors} label="RFID sticker number (if they have one)" value={g.rfidNumber} onChange={v => upd({ rfidNumber: v })} autoCapitalize="characters" />
                  {!g.rfidNumber.trim() ? <Check colors={colors} checked={g.buyRfid} onPress={() => upd({ buyRfid: !g.buyRfid })} label="Buy an RFID sticker" sub={dollars(Math.round(rfidFee * 100))} /> : null}
                </>
              ) : null}
            </Card>
          );
        }) : null}
        {!info.groupRace && rfidFee > 0 ? (
          <Card colors={colors} title="RFID sticker">
            <Check colors={colors} checked={f.rfidSticker} onPress={() => set("rfidSticker", !f.rfidSticker)} label="Buy an RFID sticker" sub={`${dollars(Math.round(rfidFee * 100))}, pick it up at check-in`} />
          </Card>
        ) : null}
        {options.length > 0 ? (
          <Card colors={colors} title="Add-ons">
            {options.map(o => {
              const on = f.options.includes(o.id);
              return <Check key={o.id} colors={colors} checked={on} onPress={() => set("options", on ? f.options.filter(x => x !== o.id) : [...f.options, o.id])} label={o.name} sub={Number(o.amount) > 0 ? dollars(Math.round(Number(o.amount) * 100)) : "Free"} />;
            })}
          </Card>
        ) : null}
      </>
    );
  };

  const bikeStep = () => (
    <Card colors={colors} title="Bike">
      <Text style={{ fontSize: 11, fontWeight: "700", color: colors.mutedForeground, fontFamily: "Roboto_700Bold", textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 8 }}>Brand</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", marginBottom: 6 }}>
        {BIKE_BRANDS.map(b => {
          const on = f.bikeBrand.toLowerCase() === b.toLowerCase();
          return (
            <PressableScale key={b} onPress={() => set("bikeBrand", on ? "" : b)} style={[s.chip, { borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.primaryTint : colors.background }]}>
              <Text style={{ fontSize: 14, color: on ? colors.primaryText : colors.foreground, fontFamily: "Roboto_600SemiBold" }}>{b}</Text>
            </PressableScale>
          );
        })}
      </View>
      {!BIKE_BRANDS.some(b => b.toLowerCase() === f.bikeBrand.toLowerCase()) ? field("bikeBrand", "Other brand") : null}
      <View style={{ flexDirection: "row", gap: 10 }}>
        {field("bikeModel", "Model", { half: true, autoCapitalize: "characters" })}
        <View style={{ width: 90 }}>{field("bikeYear", "Year", { keyboardType: "number-pad", maxLength: 4 })}</View>
      </View>
      {field("sponsors", "Sponsors (optional)", { autoCapitalize: "sentences" })}
      {(info.contingencyBrands ?? []).length > 0 ? (
        <Text style={s.note}>Contingency at this event: {(info.contingencyBrands ?? []).join(", ")}.</Text>
      ) : null}
    </Card>
  );

  const waiverStep = () => (
    <>
      {info.requireWaiver ? (
        <Card colors={colors} title="Rider acknowledgement">
          {info.waiverText ? <Text style={[s.note, { color: colors.foreground, marginBottom: 10 }]}>{info.waiverText}</Text> : null}
          {info.waiverPdfUrl ? (
            <PressableDim onPress={() => setPdf({ url: info.waiverPdfUrl!, title: "Rider acknowledgement" })} style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 12 }}>
              <Feather name="file-text" size={16} color={colors.primaryText} />
              <Text style={[s.link, { textDecorationLine: "underline" }]}>Read the full form</Text>
            </PressableDim>
          ) : null}
          <Check colors={colors} checked={ackAccepted} onPress={() => { setAckAccepted(!ackAccepted); setAckAt(ackAccepted ? null : new Date().toISOString()); setStepError(null); }} label="I have read and accept this form" />
        </Card>
      ) : null}
      {info.requireLiabilityWaiver ? (
        <Card colors={colors} title="Liability waiver">
          {signatureId ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Feather name="check-circle" size={18} color={colors.success} />
              <Text style={[s.note, { color: colors.foreground }]}>Signed by {signerName}.</Text>
            </View>
          ) : (
            <>
              {info.liabilityWaiverText ? <Text style={[s.note, { color: colors.foreground, marginBottom: 10 }]}>{info.liabilityWaiverText}</Text> : null}
              {info.liabilityWaiverPdfUrl ? (
                <PressableDim onPress={() => setPdf({ url: info.liabilityWaiverPdfUrl!, title: "Liability waiver" })} style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 12 }}>
                  <Feather name="file-text" size={16} color={colors.primaryText} />
                  <Text style={[s.link, { textDecorationLine: "underline" }]}>Read the full waiver</Text>
                </PressableDim>
              ) : null}
              <Check colors={colors} checked={asGuardian || minorNow} disabled={minorNow} onPress={() => { setAsGuardian(!asGuardian); setStepError(null); }}
                label={`I'm signing as parent or guardian of ${`${f.firstName} ${f.lastName}`.trim() || "this rider"}`}
                sub={minorNow ? "This rider is under 18, so a parent or guardian signs." : undefined} />
              <Field colors={colors} label={asGuardian || minorNow ? "Parent or guardian's full legal name" : "Your full legal name"} required value={signerName} onChange={v => { setSignerName(v); setStepError(null); }} />
              <Check colors={colors} checked={esignConsent} onPress={() => { setEsignConsent(!esignConsent); setStepError(null); }}
                label="I agree to sign electronically" sub="Typing my name is my signature, and I've read the waiver. A copy is emailed to me." />
            </>
          )}
        </Card>
      ) : null}
    </>
  );

  const reviewStep = () => (
    <>
      {jumped ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 12, padding: 12, borderRadius: 12, backgroundColor: colors.successTint }}>
          <Feather name="zap" size={16} color={colors.success} />
          <Text style={[s.note, { flex: 1, color: colors.foreground }]}>Filled in from {f.firstName ? `${f.firstName}'s` : "your"} profile and last race. Check it over, then {q?.payOnline ? "pay" : "register"}.</Text>
        </View>
      ) : null}
      <Card colors={colors} title="Rider" action={
        <View style={{ flexDirection: "row", gap: 16 }}>
          {switchRider}
          <PressableDim onPress={() => { setEditInfo(true); goTo(steps.indexOf("rider")); }} hitSlop={10}><Text style={s.link}>Edit</Text></PressableDim>
        </View>
      }>
        <Row colors={colors} label="Name" value={`${f.firstName} ${f.lastName}`} />
        <Row colors={colors} label="Number" value={f.bibNumber ? `#${f.bibNumber}` : ""} />
        <Row colors={colors} label="Email" value={f.email} />
        <Row colors={colors} label="Phone" value={f.phone} />
        <Row colors={colors} label="Birth date" value={f.dateOfBirth} />
        {info.requireAma || f.amaNumber ? <Row colors={colors} label="AMA #" value={f.amaNumber} /> : null}
        {info.requireClubId || f.clubIdNumber ? <Row colors={colors} label="Club ID #" value={f.clubIdNumber} /> : null}
        <Row colors={colors} label="Address" value={[f.streetAddress, f.city, [f.homeState, f.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")} />
        <Row colors={colors} label="Emergency" value={[f.emergencyContact, f.emergencyPhone].filter(Boolean).join(" · ")} />
      </Card>
      {info.groupRace ? (
        <Card colors={colors} title="Team" action={<PressableDim onPress={() => goTo(steps.indexOf("team"))} hitSlop={10}><Text style={s.link}>Edit</Text></PressableDim>}>
          <Row colors={colors} label="Team" value={f.teamName} />
          {f.members.map((m, i) => <Row key={i} colors={colors} label={`Rider ${i + 2}`} value={`${m.firstName} ${m.lastName}`} />)}
        </Card>
      ) : null}
      <Card colors={colors} title={f.classes.length > 1 ? "Classes" : "Class"} action={<PressableDim onPress={() => goTo(steps.indexOf("classes"))} hitSlop={10}><Text style={s.link}>Edit</Text></PressableDim>}>
        <Text style={{ fontSize: 15, color: colors.foreground, fontFamily: "Roboto_600SemiBold" }}>{f.classes.join(", ")}</Text>
      </Card>
      {!info.groupRace && showsTransponder(info) ? (
        <Card colors={colors} title="Transponder" action={<PressableDim onPress={() => goTo(steps.indexOf("gear"))} hitSlop={10}><Text style={s.link}>Edit</Text></PressableDim>}>
          <Text style={{ fontSize: 15, color: colors.foreground, fontFamily: "Roboto_500Medium" }}>
            {f.trackrChoice === "own" ? `My RM TrackR ${f.transponder.toUpperCase()}` : f.trackrChoice === "rent" ? "Renting one" : f.trackrChoice === "buy" ? `Buying an ${tOpt?.name ?? "RM TrackR"}` : "None"}
          </Text>
        </Card>
      ) : null}
      <Card colors={colors} title="Bike" action={<PressableDim onPress={() => goTo(steps.indexOf("bike"))} hitSlop={10}><Text style={s.link}>Edit</Text></PressableDim>}>
        <Row colors={colors} label="Bike" value={[f.bikeYear, f.bikeBrand, f.bikeModel].filter(Boolean).join(" ")} />
        {f.sponsors ? <Row colors={colors} label="Sponsors" value={f.sponsors} /> : null}
      </Card>
      {q && q.entryCents > 0 && info.paymentEnabled ? (
        <Card colors={colors} title="Discount code">
          {comp ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ fontSize: 15, color: colors.success, fontFamily: "Roboto_700Bold" }}>{comp.code} applied</Text>
              <PressableDim onPress={() => { setComp(null); setCompInput(""); dropPending(); }} hitSlop={10}><Text style={s.link}>Remove</Text></PressableDim>
            </View>
          ) : (
            <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
              <View style={{ flex: 1 }}>
                <Field colors={colors} label="Code" value={compInput} onChange={v => { setCompInput(v); setCompError(null); }} autoCapitalize="characters" error={compError} />
              </View>
              <PressableDim onPress={applyComp} disabled={compBusy || !compInput.trim()} style={{ marginTop: 22, paddingHorizontal: 16, paddingVertical: 12, borderRadius: 10, backgroundColor: colors.muted, opacity: compInput.trim() ? 1 : 0.5 }}>
                {compBusy ? <ActivityIndicator size="small" color={colors.foreground} /> : <Text style={{ color: colors.foreground, fontFamily: "Roboto_700Bold" }}>Apply</Text>}
              </PressableDim>
            </View>
          )}
        </Card>
      ) : null}
      <Card colors={colors} title="Total">
        {q?.lines.map((l, i) => (
          <View key={i} style={{ flexDirection: "row", justifyContent: "space-between", paddingVertical: 5 }}>
            <Text style={{ fontSize: 14, color: colors.foreground, fontFamily: "Roboto_400Regular" }}>{l.label}</Text>
            <Text style={{ fontSize: 14, color: l.cents < 0 ? colors.success : colors.foreground, fontFamily: "Roboto_500Medium" }}>{dollars(l.cents)}</Text>
          </View>
        ))}
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", paddingTop: 10, marginTop: 6, borderTopWidth: 1, borderTopColor: colors.border }}>
          {/* Paying at the gate: say so here, rather than "Due today $0.00" above a note. */}
          <Text style={{ fontSize: 15, color: colors.foreground, fontFamily: "Barlow_800ExtraBold", textTransform: "uppercase" }}>{q?.payOnline ? "Due now" : (q && q.totalCents > 0 && !info.paymentEnabled) ? "Due at the gate" : "Due today"}</Text>
          <Text style={{ fontSize: 26, color: colors.foreground, fontFamily: "Barlow_800ExtraBold_Italic" }}>{dollars(q?.payOnline || (q && q.totalCents > 0 && !info.paymentEnabled) ? q!.totalCents : 0)}</Text>
        </View>
        {q?.payOnline ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 10 }}>
            <Feather name="lock" size={13} color={colors.mutedForeground} />
            <Text style={[s.note, { flex: 1, fontSize: 12 }]}>Paid securely through Stripe to {info.clubName || "the club"}.</Text>
          </View>
        ) : null}
      </Card>
    </>
  );

  const bodies: Record<StepId, () => React.ReactNode> = { rider: riderStep, team: teamStep, classes: classesStep, gear: gearStep, bike: bikeStep, waiver: waiverStep, review: reviewStep };
  const isReview = step === "review";
  const primaryLabel = pending && isReview ? `Pay ${dollars(pending.amountCents)}` : isReview ? (q?.payOnline ? `Pay ${dollars(q.totalCents)}` : "Register") : "Next";

  return (
    <View style={s.root}>
      <View style={s.header}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <PressableScale style={s.backBtn} onPress={confirmLeave} hitSlop={8} accessibilityLabel="Back">
            <Feather name={stepIdx === 0 ? "x" : "arrow-left"} size={18} color={colors.foreground} />
          </PressableScale>
          <View style={{ flex: 1 }}>
            <Text style={s.title} numberOfLines={1}>{info.name}</Text>
            <Text style={s.sub} numberOfLines={1}>Step {stepIdx + 1} of {steps.length} · {STEP_LABELS[step]}</Text>
          </View>
        </View>
        <View style={{ flexDirection: "row", gap: 4, marginTop: 12 }}>
          {steps.map((id, i) => (
            <Pressable key={id} disabled={i >= stepIdx || submitting} onPress={() => goTo(i)} hitSlop={{ top: 14, bottom: 14 }} style={{ flex: 1, height: 5, borderRadius: 3, backgroundColor: i < stepIdx ? colors.foreground : i === stepIdx ? colors.primary : colors.muted }} accessibilityLabel={STEP_LABELS[id]} />
          ))}
        </View>
      </View>

      <KeyboardAwareScrollViewCompat keyboardShouldPersistTaps="handled" key={step} style={{ flex: 1 }} contentContainerStyle={s.body} bottomOffset={110}>
        {bodies[step]()}
      </KeyboardAwareScrollViewCompat>

      <PdfViewer url={pdf?.url ?? null} title={pdf?.title ?? ""} onClose={() => setPdf(null)} />

      {/* Rides up with the keyboard, so Next / Pay is never hidden while typing. */}
      <KeyboardStickyView offset={{ opened: insets.bottom }}>
      <View style={s.footer}>
        {stepError ? <Text style={s.err} accessibilityLiveRegion="polite">{stepError}</Text> : null}
        {submitError ? <Text style={s.err}>{submitError}</Text> : null}
        <Pressable
          style={({ pressed }) => [s.primaryBtn, { opacity: submitting ? 0.7 : pressed ? 0.85 : 1 }]}
          disabled={submitting}
          onPress={() => (pending && isReview ? pay(pending) : isReview ? submit() : next())}
        >
          {submitting ? <ActivityIndicator color="#fff" /> : (
            <>
              {isReview && (pending || q?.payOnline) ? <Feather name="credit-card" size={18} color="#fff" /> : null}
              <Text style={s.btnText}>{primaryLabel}</Text>
              {!isReview ? <Feather name="arrow-right" size={18} color="#fff" /> : null}
            </>
          )}
        </Pressable>
      </View>
      </KeyboardStickyView>
    </View>
  );
}
