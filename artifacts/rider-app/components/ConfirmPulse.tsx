/**
 * "Pulse to confirm": a quick scale bump when something just switched on
 * (Follow → Following), so the change is seen as well as felt (haptics).
 * Off when the OS asks for reduced motion.
 */
import React, { useEffect, useRef } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withSequence, withSpring, withTiming } from "react-native-reanimated";

export function ConfirmPulse({ on, children, style }: { on: boolean; children: React.ReactNode; style?: StyleProp<ViewStyle> }) {
  const reduced = useReducedMotion();
  const scale = useSharedValue(1);
  const prev = useRef(on);
  useEffect(() => {
    const was = prev.current;
    prev.current = on;
    if (reduced || was || !on) return;
    scale.set(withSequence(
      withTiming(1.08, { duration: 120, easing: Easing.out(Easing.quad) }),
      withSpring(1, { duration: 260, dampingRatio: 0.6 }),
    ));
  }, [on, reduced]);
  const animated = useAnimatedStyle(() => ({ transform: [{ scale: scale.get() }] }));
  return <Animated.View style={[style, animated]}>{children}</Animated.View>;
}
