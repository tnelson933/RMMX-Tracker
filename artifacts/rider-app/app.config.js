// app.json holds the app's settings. This file only lets scripts/publish-update.mjs
// send an over-the-air update to phones that run an older store build whose
// update version was the app version (1.0.26 and earlier), by setting
// RM_RUNTIME_OVERRIDE for that one publish. Store builds never set it: their
// update version is the native-code fingerprint (runtimeVersion policy in app.json).
module.exports = ({ config }) =>
  process.env.RM_RUNTIME_OVERRIDE ? { ...config, runtimeVersion: process.env.RM_RUNTIME_OVERRIDE } : config;
