// Effort as a slider, as on the desktop (gui/src/components/ModelPicker.tsx): a knob that stops at a dot per level the
// model takes, the track behind it filled. Drag along it or tap a dot; it applies as it moves.

import { useEffect, useState } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import * as Haptics from "expo-haptics";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { Easing, runOnJS, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import type { EffortLevel } from "@shared/protocol";
import type { Effort } from "../../../gui/src/lib/effort";
import { usePalette } from "../ui/theme";

const H = 40;
const PAD = 4;
const KNOB = H - 2 * PAD;

export function EffortSlider({ levels, value, onChange }: { levels: Effort[]; value?: EffortLevel; onChange: (id: EffortLevel) => void }) {
    const p = usePalette();
    const [width, setWidth] = useState(0);
    const at = levels.findIndex((l) => l.id === value);
    const n = levels.length;
    const travel = Math.max(0, width - 2 * PAD - KNOB);
    const x = useSharedValue(0);
    const last = useSharedValue(at);

    useEffect(() => {
        last.value = at;
        x.value = withTiming(n > 1 ? (Math.max(at, 0) / (n - 1)) * travel : 0, { duration: 150, easing: Easing.out(Easing.cubic) });
    }, [at, travel, n]);

    const choose = (i: number) => {
        const l = levels[i];
        if (!l || l.id === value) return;
        void Haptics.selectionAsync().catch(() => undefined);
        onChange(l.id);
    };
    const pan = Gesture.Pan()
        .minDistance(0)
        .onBegin((e) => {
            const i = n > 1 ? Math.round(Math.min(Math.max((e.x - PAD - KNOB / 2) / Math.max(travel, 1), 0), 1) * (n - 1)) : 0;
            if (i !== last.value) {
                last.value = i;
                runOnJS(choose)(i);
            }
        })
        .onUpdate((e) => {
            const i = n > 1 ? Math.round(Math.min(Math.max((e.x - PAD - KNOB / 2) / Math.max(travel, 1), 0), 1) * (n - 1)) : 0;
            if (i !== last.value) {
                last.value = i;
                runOnJS(choose)(i);
            }
        });

    const knob = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
    const fill = useAnimatedStyle(() => ({ width: x.value + KNOB + 2 * PAD }));
    return (
        <GestureDetector gesture={pan}>
            <View
                onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
                accessible
                accessibilityRole="adjustable"
                accessibilityLabel="Effort"
                accessibilityValue={{ text: levels[at]?.label ?? "Default" }}
                accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
                onAccessibilityAction={(e) => choose(Math.min(Math.max((at < 0 ? -1 : at) + (e.nativeEvent.actionName === "increment" ? 1 : -1), 0), n - 1))}
                style={{ height: H, borderRadius: H / 2, backgroundColor: p.sheet2, borderWidth: 0.5, borderColor: p.ctlStroke, overflow: "hidden" }}
            >
                <Animated.View style={[{ position: "absolute", left: 0, top: 0, bottom: 0, borderRadius: H / 2, backgroundColor: p.fg, opacity: at < 0 ? 0 : 0.22 }, fill]} />
                <View pointerEvents="none" style={{ position: "absolute", top: 0, bottom: 0, left: PAD + KNOB / 2 - 2, right: PAD + KNOB / 2 - 2, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                    {levels.map((l, i) => (
                        <View key={l.id} style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: p.fg, opacity: i <= at ? 0.6 : 0.3 }} />
                    ))}
                </View>
                <Animated.View pointerEvents="none" style={[{ position: "absolute", top: PAD, left: PAD, width: KNOB, height: KNOB, borderRadius: KNOB / 2, backgroundColor: "#fff", shadowColor: "#000", shadowOpacity: 0.35, shadowRadius: 3, shadowOffset: { width: 0, height: 1 } }, knob]} />
            </View>
        </GestureDetector>
    );
}
