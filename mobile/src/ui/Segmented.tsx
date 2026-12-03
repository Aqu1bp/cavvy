// A few choices side by side, one of them in use: a quiet track with a lighter
// thumb that slides under the one chosen (how it looks, an effort level, which
// of two answers).

import { useEffect, useState, type ReactNode } from "react";
import { View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { T } from "./Text";
import { Tap } from "./Tap";
import { usePalette } from "./theme";

const H = 44;
const PAD = 3;

export function Segmented<V extends string>({
    value,
    options,
    onChange,
    label,
    disabled,
    style,
}: {
    value: V | undefined;
    options: { value: V; label: string; a11y?: string; icon?: (color: string) => ReactNode }[];
    onChange: (v: V) => void;
    /** What it sets, for a screen reader. */
    label: string;
    disabled?: boolean;
    style?: StyleProp<ViewStyle>;
}) {
    const p = usePalette();
    const [width, setWidth] = useState(0);
    const n = options.length;
    const at = options.findIndex((o) => o.value === value);
    const seg = n ? Math.max(0, (width - 2 * PAD) / n) : 0;
    const x = useSharedValue(Math.max(at, 0) * seg);
    useEffect(() => {
        x.value = withTiming(Math.max(at, 0) * seg, { duration: 220, easing: Easing.out(Easing.cubic) });
    }, [at, seg, x]);
    const thumb = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
    return (
        <View
            accessibilityRole="radiogroup"
            accessibilityLabel={label}
            onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
            style={[{ height: H, padding: PAD, borderRadius: 13, backgroundColor: p.sheet2, flexDirection: "row", opacity: disabled ? 0.5 : 1 }, style]}
        >
            {at >= 0 && seg > 0 ? (
                <Animated.View
                    pointerEvents="none"
                    style={[{ position: "absolute", top: PAD, left: PAD, width: seg, height: H - 2 * PAD, borderRadius: 10, backgroundColor: p.segThumb, shadowColor: "#1d1c1a", shadowOpacity: 0.12, shadowRadius: 2, shadowOffset: { width: 0, height: 1 } }, thumb]}
                />
            ) : null}
            {options.map((o) => {
                const on = o.value === value;
                const color = on ? p.fg : p.fg2;
                return (
                    <Tap
                        key={o.value}
                        accessibilityRole="radio"
                        accessibilityLabel={o.a11y ?? o.label}
                        accessibilityState={{ checked: on, disabled }}
                        disabled={disabled}
                        hitSlop={0}
                        onPress={() => {
                            if (on) return;
                            void Haptics.selectionAsync().catch(() => undefined);
                            onChange(o.value);
                        }}
                        style={{ flex: 1, height: H - 2 * PAD, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: 4 }}
                    >
                        {o.icon?.(color)}
                        <T weight="500" numberOfLines={1} style={{ fontSize: 14.5, lineHeight: 19, color }}>
                            {o.label}
                        </T>
                    </Tap>
                );
            })}
        </View>
    );
}
