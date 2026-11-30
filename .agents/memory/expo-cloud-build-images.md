---
name: Expo cloud build image pins
description: Why Rider App production cloud builds explicitly pin Node and Xcode versions.
---

Keep the Rider App's production Expo cloud builds pinned to Node 22.23.3 and the `sdk-58` image on both platforms (iOS: macOS Tahoe 26.6 / Xcode 27.1, Android: Ubuntu 26.04 / JDK 17) while it is on Expo SDK 58 and React Native 0.88. Before SDK 58 (1.0.25 and earlier) it was Node 20.19.4, `sdk-54` and Xcode 26.0.

**Why:** Expo's selected Android builder used Node 18.18 and Java 11, causing Metro to crash because `Array.prototype.toReversed()` was unavailable and Gradle to fail because the Android Gradle plugin requires Java 17. Older iOS images either fail React Native 0.81 (Xcode 15.4) or produce binaries App Store Connect rejects: from April 2027 Apple requires the iOS 27 SDK (Xcode 27+), and Xcode 27 apps must use the UIKit scene life cycle, which SDK 58's prebuild generates (SDK 54 apps built with Xcode 27 close at launch on iOS 27). SDK 58 tooling needs Node 22.13+ or 24.3+.

**How to apply:** Preserve both production build pins when changing Expo build settings. Re-evaluate them only when upgrading Expo SDK or React Native, using Expo's current infrastructure compatibility table.