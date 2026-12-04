// Something under way: a small arc turning, drawn and turned on the UI thread.

import { useEffect } from "react";
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";

export function Spinner({ size = 14, color }: { size?: number; color: string }) {
    const turn = useSharedValue(0);
    useEffect(() => {
        turn.value = withRepeat(withTiming(1, { duration: 900, easing: Easing.linear }), -1, false);
        return () => cancelAnimation(turn);
    }, [turn]);
    const style = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value * 360}deg` }] }));
    const r = size / 2 - 1.5;
    const c = 2 * Math.PI * r;
    return (
        <Animated.View style={[{ width: size, height: size }, style]}>
            <Svg width={size} height={size}>
                <Circle cx={size / 2} cy={size / 2} r={r} stroke={color} strokeOpacity={0.25} strokeWidth={2} fill="none" />
                <Circle cx={size / 2} cy={size / 2} r={r} stroke={color} strokeWidth={2} fill="none" strokeDasharray={`${c * 0.28} ${c}`} strokeLinecap="round" />
            </Svg>
        </Animated.View>
    );
}
