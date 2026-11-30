// Android release builds run "lint vital" over every library. On SDK 58,
// @stripe/stripe-react-native 0.81 adds lint rules whose classpath pulls its
// compile-only push-provisioning dependency, which needs
// com.google.android.gms:play-services-tapandpay (not published to any public
// Maven repository), so `:stripe_stripe-react-native:lintVitalAnalyzeRelease`
// fails and the release build stops. We don't use push provisioning; skip the
// release-time lint pass (it only reports, the app code is unchanged).
// Remove once Stripe stops resolving that classpath for lint.
const { withAppBuildGradle } = require("expo/config-plugins");

const MARKER = "// rm-roost: no release lint vital";

module.exports = function withoutReleaseLintVital(config) {
  return withAppBuildGradle(config, (cfg) => {
    let src = cfg.modResults.contents;
    if (!src.includes(MARKER)) {
      src = src.replace(/\nandroid\s*\{\n/, (m) => `${m}    ${MARKER}\n    lint {\n        checkReleaseBuilds false\n    }\n`);
      if (!src.includes(MARKER)) throw new Error("withoutReleaseLintVital: android { } block not found in app/build.gradle");
      cfg.modResults.contents = src;
    }
    return cfg;
  });
};
