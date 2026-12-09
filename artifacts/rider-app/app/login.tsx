import { API_BASE_URL } from "@/lib/apiBase";
import { PressableScale } from "@/components/PressableScale";
import { PressableDim } from "@/components/PressableDim";
import { Feather } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import * as LocalAuthentication from "expo-local-authentication";
import { useRouter } from "expo-router";
import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Animated,
  BackHandler,
  Easing,
  Image,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useRiderAuth } from "@/context/AuthContext";
import { useColors } from "@/hooks/useColors";
import { postJson } from "@/lib/friendlyErrors";
import { suggestEmailFix } from "@/lib/emailTypos";
import { webUrl } from "@/lib/apiBase";
import { openInApp } from "@/lib/inAppBrowser";

/** Show an alert and resolve with the value of the button the user tapped. */
function choose<T>(title: string, message: string, buttons: { text: string; value: T; style?: "cancel" | "destructive" }[]): Promise<T> {
  return new Promise(resolve => {
    Alert.alert(title, message, buttons.map(b => ({ text: b.text, style: b.style, onPress: () => resolve(b.value) })), { cancelable: false });
  });
}

const BASE_URL = API_BASE_URL;

export default function LoginScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { login, register, logout, loginWithBiometric, biometricEnabled, account, needsVerification, verifyEmail, resendVerification } = useRiderAuth();

  const [mode, setMode] = useState<"login" | "register" | "forgot">("login");
  // Android's back button leaves "Forgot password" for Sign In, like a page would.
  useEffect(() => {
    if (mode !== "forgot") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setMode("login"); setForgotSent(false); setError(null);
      return true;
    });
    return () => sub.remove();
  }, [mode]);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [forgotSent, setForgotSent] = useState(false);
  const [biometricAvailable, setBiometricAvailable] = useState(false);
  const [biometricType, setBiometricType] = useState<"face" | "fingerprint">("face");
  // The email-code step (a new account, or signing in before confirming the email).
  const [code, setCode] = useState("");
  const [codeNotice, setCodeNotice] = useState<string | null>(null);
  const [resending, setResending] = useState(false);

  useEffect(() => {
    if (Platform.OS === "web") return;
    async function checkBiometrics() {
      const hasHw = await LocalAuthentication.hasHardwareAsync();
      const enrolled = await LocalAuthentication.isEnrolledAsync();
      if (hasHw && enrolled) {
        setBiometricAvailable(true);
        const types = await LocalAuthentication.supportedAuthenticationTypesAsync();
        const hasFace = types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION);
        setBiometricType(hasFace ? "face" : "fingerprint");
      }
    }
    void checkBiometrics();
  }, []);

  const showBiometric = biometricAvailable && biometricEnabled && mode === "login";

  async function handleBiometric() {
    setLoading(true);
    setError(null);
    try {
      const verified = await loginWithBiometric();
      if (!verified) return; // the code step shows next
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      router.replace("/(tabs)" as any);
    } catch (e: any) {
      setError(e.message ?? "Biometric sign-in failed");
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setLoading(false);
    }
  }

  async function handleSubmit() {
    if (loading) return; // the keyboard's Done key can fire while a request is running
    if (mode === "forgot") {
      if (!email.trim()) return;
      setLoading(true);
      setError(null);
      try {
        await postJson(`${BASE_URL}/api/rider/auth/forgot-password`, { email: email.trim().toLowerCase() }, "Couldn't send the reset email");
        setForgotSent(true);
      } catch (e: any) {
        setError(e.message);
      } finally {
        setLoading(false);
      }
      return;
    }

    if (!email.trim() || !password) return;
    setError(null);

    // A mistyped email signs in to nothing, or worse, creates a second empty
    // account that isn't linked to the rider's race history.
    let target = email.trim().toLowerCase();
    const fix = suggestEmailFix(target);
    if (fix) {
      const useFix = await choose("Check your email", `Did you mean ${fix}?`, [
        { text: `Keep ${target}`, value: false, style: "cancel" },
        { text: `Use ${fix}`, value: true },
      ]);
      if (useFix) { target = fix; setEmail(fix); }
    }

    if (mode === "register") {
      const confirmed = await choose(
        "Create account?",
        `Create an RM Roost account for\n${target}\n\nUse the same email you register for races with. That's how your rider profiles and results link to this account.`,
        [
          { text: "Edit email", value: false, style: "cancel" },
          { text: "Create account", value: true },
        ],
      );
      if (!confirmed) return;
    }

    setLoading(true);
    try {
      if (mode === "login") {
        const verified = await login(target, password);
        // Not confirmed yet: the code step shows next (a code was just emailed).
        if (!verified) { setPassword(""); setCode(""); setCodeNotice(null); return; }
      } else {
        const { linkedProfiles: linked, emailVerified } = await register(target, password);
        if (!emailVerified) { setPassword(""); setCode(""); setCodeNotice(null); return; }
        if (linked === 0) {
          setLoading(false);
          const signOut = await choose(
            "No rider profiles found",
            `No race registrations use ${target} yet.\n\nIf you've raced before, you probably registered with a different email. Sign out and sign in (or create your account) with that email instead.\n\nNew to racing? Continue, then register for an event with this email.`,
            [
              { text: "Use a different email", value: true, style: "cancel" },
              { text: "Continue", value: false },
            ],
          );
          if (signOut) {
            await logout();
            setMode("login");
            setPassword("");
            return;
          }
        }
      }
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      router.replace("/(tabs)" as any);
    } catch (e: any) {
      setError(e.message ?? "Sign-in failed. Please try again.");
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setLoading(false);
    }
  }


  // Dark, race-themed palette for the sign-in screens (the brand art is built for black)
  const ink = "#161616";
  const panel = "#242424";
  const field = "#1C1C1C";
  const line = "#3A3A3A";
  const text = "#FFFFFF";
  const muted = "#A8A8A8";
  const red = colors.primary;
  const { width: screenWidth } = useWindowDimensions();
  const bannerWidth = Math.min(screenWidth - 44, 440);

  const s = StyleSheet.create({
    root: { flex: 1, backgroundColor: ink },
    container: {
      flexGrow: 1,
      paddingTop: insets.top + 24,
      paddingBottom: insets.bottom + 28,
      paddingHorizontal: 22,
    },
    hero: { alignItems: "center", marginBottom: 22 },
    headline: {
      marginTop: 14, fontSize: 26, color: text, fontFamily: "Roboto_700Bold",
      letterSpacing: 1.5, textTransform: "uppercase", textAlign: "center",
    },
    subhead: {
      marginTop: 6, fontSize: 14, color: muted, fontFamily: "Roboto_400Regular",
      textAlign: "center", lineHeight: 20, maxWidth: 320,
    },
    chips: { flexDirection: "row", justifyContent: "center", flexWrap: "wrap", gap: 6, marginTop: 14 },
    chip: {
      flexDirection: "row", alignItems: "center", gap: 6,
      backgroundColor: panel, borderColor: line, borderWidth: 1,
      paddingVertical: 5, paddingLeft: 5, paddingRight: 9, borderRadius: 999,
    },
    chipDot: { width: 18, height: 18, borderRadius: 9, backgroundColor: red, alignItems: "center", justifyContent: "center" },
    chipText: { fontSize: 11, color: text, fontFamily: "Roboto_600SemiBold" },
    card: {
      backgroundColor: panel, borderRadius: 22, padding: 18,
      borderWidth: 1, borderColor: line,
      shadowColor: "#000", shadowOpacity: 0.5, shadowRadius: 24, shadowOffset: { width: 0, height: 12 }, elevation: 8,
    },
    cardTitle: { fontSize: 20, color: text, fontFamily: "Roboto_700Bold", textAlign: "center" },
    cardSub: { fontSize: 13, color: muted, fontFamily: "Roboto_400Regular", textAlign: "center", marginTop: 4, marginBottom: 16 },
    tabRow: { flexDirection: "row", backgroundColor: ink, borderRadius: 999, padding: 4, marginBottom: 16 },
    tab: { flex: 1, paddingVertical: 10, borderRadius: 999, alignItems: "center" },
    tabActive: { backgroundColor: red },
    tabText: { fontSize: 14, color: muted, fontFamily: "Roboto_600SemiBold" },
    tabTextActive: { color: "#fff" },
    inputWrapper: {
      flexDirection: "row", alignItems: "center",
      backgroundColor: field, borderRadius: 14,
      paddingHorizontal: 14, borderWidth: 1, borderColor: line, marginBottom: 12,
    },
    input: { flex: 1, paddingVertical: 15, fontSize: 15, color: text, fontFamily: "Roboto_400Regular" },
    btn: {
      flexDirection: "row", gap: 8, backgroundColor: red, paddingVertical: 16,
      borderRadius: 999, alignItems: "center", justifyContent: "center", marginTop: 6,
    },
    btnDisabled: { opacity: 0.45 },
    btnText: { color: "#fff", fontSize: 17, fontFamily: "Barlow_700Bold", letterSpacing: 1, textTransform: "uppercase" },
    biometricBtn: {
      flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10,
      borderWidth: 1.5, borderColor: line, backgroundColor: field,
      paddingVertical: 15, borderRadius: 999, marginBottom: 14,
    },
    biometricText: { fontSize: 15, color: text, fontFamily: "Roboto_600SemiBold" },
    orRow: { flexDirection: "row", alignItems: "center", gap: 10, marginBottom: 14 },
    orLine: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: line },
    orText: { fontSize: 12, color: muted, fontFamily: "Roboto_400Regular" },
    error: {
      backgroundColor: "rgba(239,68,68,0.14)", borderColor: "rgba(239,68,68,0.4)", borderWidth: 1,
      borderRadius: 12, padding: 12, fontSize: 13, color: "#FCA5A5", fontFamily: "Roboto_400Regular", marginBottom: 12,
    },
    success: {
      backgroundColor: "rgba(16,185,129,0.14)", borderColor: "rgba(16,185,129,0.4)", borderWidth: 1,
      borderRadius: 12, padding: 12, fontSize: 13, color: "#A7F3D0", fontFamily: "Roboto_400Regular", marginBottom: 12,
    },
    forgotLink: { alignSelf: "flex-end", marginTop: -2, marginBottom: 8 },
    forgotText: { fontSize: 13, color: text, fontFamily: "Roboto_500Medium", textDecorationLine: "underline" },
    backLink: { marginTop: 16, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, alignSelf: "center", paddingVertical: 6, paddingHorizontal: 10 },
    backText: { fontSize: 14, color: text, fontFamily: "Roboto_500Medium" },
    footerText: { fontSize: 12, color: muted, fontFamily: "Roboto_400Regular", textAlign: "center", lineHeight: 18, marginTop: 18 },
    poweredBy: { fontSize: 11, color: "#71717A", fontFamily: "Roboto_500Medium", textAlign: "center", marginTop: 14, letterSpacing: 1, textTransform: "uppercase" },
  });

  // Hero slides in on first paint
  const heroAnim = useRef(new Animated.Value(0)).current;
  const passwordRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  useEffect(() => {
    Animated.timing(heroAnim, { toValue: 1, duration: 650, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
  }, [heroAnim]);
  const heroStyle = {
    opacity: heroAnim,
    transform: [{ translateX: heroAnim.interpolate({ inputRange: [0, 1], outputRange: [-40, 0] }) }],
  };

  // Shared backdrop: speed stripes and a checkered-flag band echoing the logo
  const backdrop = (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <View style={{ position: "absolute", top: insets.top - 10, left: -80, right: -80, height: 160, transform: [{ rotate: "-14deg" }] }}>
        <View style={{ height: 3, backgroundColor: red, opacity: 0.55, marginTop: 30, marginRight: 140 }} />
        <View style={{ height: 8, backgroundColor: red, opacity: 0.35, marginTop: 18, marginLeft: 90 }} />
        <View style={{ height: 2, backgroundColor: "#fff", opacity: 0.12, marginTop: 26, marginRight: 60 }} />
      </View>
      <View style={{ position: "absolute", bottom: insets.bottom, left: 0, right: 0, opacity: 0.07 }}>
        {[0, 1].map(row => (
          <View key={row} style={{ flexDirection: "row" }}>
            {Array.from({ length: 24 }).map((_, i) => (
              <View key={i} style={{ width: 18, height: 18, backgroundColor: (i + row) % 2 === 0 ? "#fff" : "transparent" }} />
            ))}
          </View>
        ))}
      </View>
    </View>
  );

  const hero = (compact: boolean) => (
    <Animated.View style={[s.hero, heroStyle]}>
      <Image
        source={require("../assets/images/brand-banner-hero.png")}
        accessibilityRole="image"
        accessibilityLabel="RM Roost"
        style={{ width: compact ? bannerWidth * 0.8 : bannerWidth, height: (compact ? bannerWidth * 0.8 : bannerWidth) * 501 / 1600 }}
        resizeMode="contain"
      />
      {!compact && (
        <>
          <Text style={s.headline}>Race day starts here</Text>
          <Text style={s.subhead}>Live timing, results and race-day alerts for every event you enter.</Text>
          <View style={s.chips}>
            {([["clock", "Live timing"], ["bar-chart-2", "Results & stats"], ["bell", "Race alerts"]] as const).map(([icon, label]) => (
              <View key={label} style={s.chip}>
                <View style={s.chipDot}><Feather name={icon} size={11} color="#fff" /></View>
                <Text style={s.chipText}>{label}</Text>
              </View>
            ))}
          </View>
        </>
      )}
    </Animated.View>
  );

  const shell = (children: React.ReactNode, compact = false) => (
    <KeyboardAvoidingView style={s.root} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <StatusBar barStyle="light-content" />
      {backdrop}
      <ScrollView contentContainerStyle={s.container} keyboardShouldPersistTaps="handled">
        {hero(compact)}
        <View style={s.card}>{children}</View>
        <Text style={s.poweredBy}>Rocky Mountain ATV/MC</Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );

  async function handleVerify() {
    if (code.length !== 6) return;
    setLoading(true);
    setError(null);
    setCodeNotice(null);
    try {
      const linked = await verifyEmail(code);
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      if (linked === 0) {
        Alert.alert(
          "No rider profiles found",
          `Your email is confirmed, but no race registrations use ${account?.email ?? "it"} yet.\n\nIf you've raced before, you probably registered with a different email: sign out (Profile tab) and use that one.\n\nNew to racing? Register for an event with this email.`,
        );
      }
      router.replace("/(tabs)" as any);
    } catch (e: any) {
      setError(e.message ?? "Couldn't check that code. Please try again.");
      setCode("");
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setLoading(false);
    }
  }

  async function handleResend() {
    setResending(true);
    setError(null);
    setCodeNotice(null);
    try {
      await resendVerification();
      setCode("");
      setCodeNotice("New code sent. It expires in 15 minutes; earlier codes no longer work.");
    } catch (e: any) {
      setError(e.message ?? "Couldn't send a new code. Please try again.");
    } finally {
      setResending(false);
    }
  }

  // ── Confirm email view (6-digit code) ─────────────────────────────────────
  if (needsVerification && account) {
    return shell(
      <>
        <Text style={s.cardTitle}>Check your email</Text>
        <Text style={s.cardSub}>
          We sent a 6-digit code to {account.email}. Enter it to confirm this is your email. Your riders, results and race alerts appear once it's confirmed.
        </Text>

        {error && <Text style={s.error}>{error}</Text>}
        {codeNotice && !error && <Text style={s.success}>{codeNotice}</Text>}

        <View style={s.inputWrapper}>
          <Feather name="key" size={16} color={muted} style={{ marginRight: 10 }} />
          <TextInput
            style={[s.input, { fontSize: 22, letterSpacing: 8, fontFamily: "Roboto_700Bold" }]}
            placeholder="000000"
            placeholderTextColor="#5A5A5A"
            value={code}
            onChangeText={v => { setCode(v.replace(/[^0-9]/g, "").slice(0, 6)); setError(null); }}
            keyboardType="number-pad"
            textContentType="oneTimeCode"
            autoComplete={Platform.OS === "android" ? "sms-otp" : "one-time-code"}
            maxLength={6}
            returnKeyType="done"
            onSubmitEditing={handleVerify}
            accessibilityLabel="6-digit code"
            autoFocus
          />
        </View>

        <PressableScale
          style={[s.btn, (loading || code.length !== 6) && s.btnDisabled]}
          onPress={handleVerify}
          disabled={loading || code.length !== 6}
        >
          {loading
            ? <ActivityIndicator color="#fff" />
            : (
              <>
                <Text style={s.btnText}>Verify</Text>
                <Feather name="arrow-right" size={18} color="#fff" />
              </>
            )
          }
        </PressableScale>

        <Text style={s.footerText}>Didn't get it? Check your spam folder, or ask for a new code.</Text>
        <PressableDim style={s.backLink} onPress={handleResend} disabled={resending} accessibilityRole="button">
          {resending ? <ActivityIndicator color={text} /> : <Text style={[s.backText, { textDecorationLine: "underline" }]}>Resend code</Text>}
        </PressableDim>
        <PressableDim
          style={s.backLink}
          onPress={async () => { await logout(); setMode("login"); setCode(""); setError(null); setCodeNotice(null); }}
          accessibilityRole="button"
        >
          <Text style={s.backText}>Wrong email? Sign out</Text>
        </PressableDim>
      </>,
      true,
    );
  }

  // ── Forgot password view ──────────────────────────────────────────────────
  if (mode === "forgot") {
    return shell(
      <>
        <Text style={s.cardTitle}>Forgot your password?</Text>
        <Text style={s.cardSub}>We'll email you a link to set a new one.</Text>

        {error && <Text style={s.error}>{error}</Text>}

        {forgotSent ? (
          <>
            <Text style={s.success}>
              If an account exists for {email}, you'll receive a reset link shortly. Check your inbox and follow the link to set a new password.
            </Text>
            <PressableDim style={s.backLink} onPress={() => { setMode("login"); setForgotSent(false); setEmail(""); }}>
              <Feather name="arrow-left" size={15} color={text} />
              <Text style={s.backText}>Back to Sign In</Text>
            </PressableDim>
          </>
        ) : (
          <>
            <View style={s.inputWrapper}>
              <Feather name="mail" size={16} color={muted} style={{ marginRight: 10 }} />
              <TextInput autoComplete="email" textContentType="username"
                style={s.input}
                placeholder="Email address"
                placeholderTextColor={muted}
                value={email}
                onChangeText={setEmail}
                autoCapitalize="none"
                keyboardType="email-address"
                autoCorrect={false}
                returnKeyType="send"
                onSubmitEditing={handleSubmit}
                autoFocus
              />
            </View>

            <PressableScale
              style={[s.btn, (loading || !email.trim()) && s.btnDisabled]}
              onPress={handleSubmit}
              disabled={loading || !email.trim()}
            >
              {loading
                ? <ActivityIndicator color="#fff" />
                : <Text style={s.btnText}>Send Reset Link</Text>
              }
            </PressableScale>

            <PressableDim style={s.backLink} onPress={() => { setMode("login"); setError(null); }}>
              <Feather name="arrow-left" size={15} color={text} />
              <Text style={s.backText}>Back to Sign In</Text>
            </PressableDim>
          </>
        )}
      </>,
      true,
    );
  }

  // ── Login / Register view ─────────────────────────────────────────────────
  return shell(
    <>
      {/* Biometric quick-sign-in (login mode only, if enabled) */}
      {showBiometric && (
        <>
          <PressableScale
            style={[s.biometricBtn, loading && s.btnDisabled]}
            onPress={handleBiometric}
            disabled={loading}
          >
            <Feather name={biometricType === "face" ? "aperture" : "check-circle"} size={20} color={text} />
            <Text style={s.biometricText}>
              {biometricType === "face" ? "Sign in with Face ID" : "Sign in with Fingerprint"}
            </Text>
          </PressableScale>
          <View style={s.orRow}>
            <View style={s.orLine} />
            <Text style={s.orText}>or use password</Text>
            <View style={s.orLine} />
          </View>
        </>
      )}

      {/* Login / Register tab toggle */}
      <View style={s.tabRow}>
        <PressableScale style={[s.tab, mode === "login" && s.tabActive]} onPress={() => { setMode("login"); setError(null); }}>
          <Text style={[s.tabText, mode === "login" && s.tabTextActive]}>Sign In</Text>
        </PressableScale>
        <PressableScale style={[s.tab, mode === "register" && s.tabActive]} onPress={() => { setMode("register"); setError(null); }}>
          <Text style={[s.tabText, mode === "register" && s.tabTextActive]}>Create Account</Text>
        </PressableScale>
      </View>

      {error && <Text style={s.error}>{error}</Text>}

      {/* Email */}
      <View style={s.inputWrapper}>
        <Feather name="mail" size={16} color={muted} style={{ marginRight: 10 }} />
        <TextInput autoComplete="email" textContentType="username"
          style={s.input}
          placeholder="Email address"
          placeholderTextColor={muted}
          value={email}
          onChangeText={v => { setEmail(v); setError(null); }}
          autoCapitalize="none"
          keyboardType="email-address"
          autoCorrect={false}
          returnKeyType="next"
          onSubmitEditing={() => passwordRef.current?.focus()}
          blurOnSubmit={false}
        />
      </View>

      {/* Password */}
      <View style={s.inputWrapper}>
        <Feather name="lock" size={16} color={muted} style={{ marginRight: 10 }} />
        <TextInput ref={passwordRef} autoComplete={mode === "register" ? "new-password" : "current-password"} textContentType={mode === "register" ? "newPassword" : "password"}
          style={s.input}
          placeholder="Password"
          placeholderTextColor={muted}
          value={password}
          onChangeText={v => { setPassword(v); setError(null); }}
          secureTextEntry={!showPassword}
          returnKeyType="done"
          onSubmitEditing={handleSubmit}
        />
        <PressableDim onPress={() => setShowPassword(v => !v)} hitSlop={8} accessibilityRole="button" accessibilityLabel={showPassword ? "Hide password" : "Show password"}>
          <Feather name={showPassword ? "eye-off" : "eye"} size={16} color={muted} />
        </PressableDim>
      </View>

      {/* Forgot password — login mode only */}
      {mode === "login" && (
        <PressableDim style={s.forgotLink} onPress={() => { setMode("forgot"); setError(null); setForgotSent(false); }}>
          <Text style={s.forgotText}>Forgot password?</Text>
        </PressableDim>
      )}

      {mode === "register" && (
        <Text style={[s.footerText, { marginTop: 0, marginBottom: 12 }]}>
          By creating an account you agree to the{" "}
          <Text style={{ textDecorationLine: "underline" }} onPress={() => { void openInApp(webUrl("/terms")); }} accessibilityRole="link">Terms and community rules</Text>
          {" "}and the{" "}
          <Text style={{ textDecorationLine: "underline" }} onPress={() => { void openInApp(webUrl("/privacy")); }} accessibilityRole="link">Privacy policy</Text>.
          {" "}RM Roost has no tolerance for objectionable content or abusive riders.
        </Text>
      )}

      <PressableScale
        style={[s.btn, (loading || !email.trim() || !password) && s.btnDisabled]}
        onPress={handleSubmit}
        disabled={loading || !email.trim() || !password}
      >
        {loading
          ? <ActivityIndicator color="#fff" />
          : (
            <>
              <Text style={s.btnText}>{mode === "login" ? "Let's Ride" : "Create Account"}</Text>
              <Feather name="arrow-right" size={18} color="#fff" />
            </>
          )
        }
      </PressableScale>

      <Text style={s.footerText}>
        {mode === "login"
          ? "Use the email you register for races with to see your schedule, laps and results."
          : "Use the email you register for races with. Every rider registered under it, your whole family included, links to this account."}
      </Text>
    </>,
  );
}
