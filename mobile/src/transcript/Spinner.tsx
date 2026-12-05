// Something under way, as the desktop shows it (gui/src/components/ui/bits.tsx
// Spinner): three dots lit one at a time, in turn, a step every 400ms, at the
// size of the icon it stands in for. Stepped on the UI thread.

import { useEffect } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming, type SharedValue } from "react-native-reanimated";

const STEP = 400;

function Dot({ at, i, d, color }: { at: SharedValue<number>; i: number; d: number; color: string }) {
    const style = useAnimatedStyle(() => ({ opacity: Math.floor(at.value) % 3 === i ? 1 : 0.3 }));
    return <Animated.View style={[{ width: d, height: d, borderRadius: d / 2, backgroundColor: color }, style]} />;
}

export function Spinner({ size = 14, color, style }: { size?: number; color: string; style?: StyleProp<ViewStyle> }) {
    const at = useSharedValue(0);
    useEffect(() => {
        at.value = withRepeat(withTiming(3, { duration: STEP * 3, easing: Easing.linear }), -1, false);
        return () => cancelAnimation(at);
    }, [at]);
    const d = Math.max(2.5, size / 4);
    return (
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[{ width: size, height: size, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: size / 8 }, style]}>
            <Dot at={at} i={0} d={d} color={color} />
            <Dot at={at} i={1} d={d} color={color} />
            <Dot at={at} i={2} d={d} color={color} />
        </View>
    );
}
