// A thing to press. It answers the finger at once (a pressed look and, for what
// matters, a tap of haptics), and does its work after the frame that shows it.

import { Pressable, type PressableProps, type StyleProp, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";
import { usePalette } from "./theme";
import { markHandled, markLift, markTap } from "./perf";

export interface TapProps extends Omit<PressableProps, "style"> {
    style?: StyleProp<ViewStyle>;
    pressedStyle?: StyleProp<ViewStyle>;
    /** A light haptic tap: for what changes something (send, allow), not for moving around. */
    haptic?: boolean;
    /** How it looks pressed: a fill behind it (rows), or a dim (icons, buttons with their own fill). */
    feedback?: "fill" | "dim";
}

export function Tap({ style, pressedStyle, haptic, feedback = "dim", onPressIn, onPress, hitSlop, ...rest }: TapProps) {
    const p = usePalette();
    return (
        <Pressable
            {...rest}
            hitSlop={hitSlop ?? 6}
            unstable_pressDelay={0}
            onPressIn={(e) => {
                markTap(rest.accessibilityLabel ?? rest.testID);
                if (haptic) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
                onPressIn?.(e);
            }}
            onPress={
                onPress
                    ? (e) => {
                          markLift();
                          onPress(e);
                          markHandled();
                      }
                    : undefined
            }
            style={({ pressed }) => [style, pressed && (feedback === "fill" ? { backgroundColor: p.press } : { opacity: 0.55 }), pressed && pressedStyle]}
        />
    );
}
