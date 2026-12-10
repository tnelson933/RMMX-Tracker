import React, { forwardRef } from "react";
import { type GestureResponderEvent, Pressable, type PressableProps, type StyleProp, type View, type ViewStyle } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
/** Dims at once under the finger, fades back a touch slower, the way native rows and links do. */
const PRESS_IN = { duration: 70, easing: EASE_OUT };
const RELEASE = { duration: 180, easing: EASE_OUT };

export type PressableDimProps = Omit<PressableProps, "style"> & {
  /** Static style only: the press state is shown by the dim, not by a style function. */
  style?: StyleProp<ViewStyle>;
  /** Opacity at full press. */
  dimTo?: number;
};

/**
 * The app's tappable row, link or small icon: things that shouldn't scale.
 * Buttons, pills and cards use PressableScale. Runs on the UI thread, and
 * opacity is fine with the OS "reduce motion" setting.
 */
export const PressableDim = forwardRef<React.ComponentRef<typeof View>, PressableDimProps>(function PressableDim(
  { style, dimTo = 0.55, onPressIn, onPressOut, pressRetentionOffset, ...rest },
  ref,
) {
  const pressed = useSharedValue(0);
  const animatedStyle = useAnimatedStyle(() => ({ opacity: 1 - pressed.get() * (1 - dimTo) }));

  return (
    <AnimatedPressable
      ref={ref as React.ComponentProps<typeof AnimatedPressable>["ref"]}
      {...rest}
      // Screen readers announce it as a button unless the caller says otherwise.
      accessibilityRole={rest.accessibilityRole ?? "button"}
      pressRetentionOffset={pressRetentionOffset ?? 16}
      onPressIn={(e: GestureResponderEvent) => {
        pressed.set(withTiming(1, PRESS_IN));
        onPressIn?.(e);
      }}
      onPressOut={(e: GestureResponderEvent) => {
        pressed.set(withTiming(0, RELEASE));
        onPressOut?.(e);
      }}
      style={[style, animatedStyle]}
    />
  );
});
