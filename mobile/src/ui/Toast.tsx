// A word for a moment: "Couldn't send". Under eight words, with at most one
// thing to do about it (Undo), which keeps it up while it runs. It sits just
// above what floats at the bottom of the screen in front (the composer, the
// search bar), under the thumb that just acted, and rides up with the keyboard.

import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator } from "react-native";
import { useFocusEffect } from "expo-router";
import Animated, { FadeInDown, FadeOutDown } from "react-native-reanimated";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { say, toast, type Toast as Said } from "../state/app";
import { Store, useStore } from "../state/store";
import { Glass } from "./Glass";
import { T } from "./Text";
import { Tap } from "./Tap";
import { usePalette } from "./theme";

/** How far up from the screen's bottom edge the screen in front has things floating (safe area included). */
const floor = new Store(0);

/** For a screen with controls floating at its bottom: their height, from the bottom edge, while it's in front. */
export function useToastFloor(height: number) {
    useFocusEffect(
        useCallback(() => {
            floor.set(height);
        }, [height]),
    );
}

export function Toast() {
    const t = useStore(toast);
    const above = useStore(floor);
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const [shown, setShown] = useState<Said | undefined>(t);
    const [running, setRunning] = useState(false);
    useEffect(() => {
        setShown(t);
        setRunning(false);
        if (!t) return;
        const timer = setTimeout(() => setShown((now) => (now === t ? undefined : now)), t.ms);
        return () => clearTimeout(timer);
    }, [t]);
    if (!shown) return null;
    const act = async () => {
        const a = shown.action;
        if (!a || running) return;
        setRunning(true);
        try {
            const ok = await a.run();
            if (ok === false) setRunning(false);
            else setShown(undefined);
        } catch (e) {
            setRunning(false);
            say((e as Error).message || `Couldn't ${a.label.toLowerCase()}`, "error");
        }
    };
    return (
        <KeyboardStickyView pointerEvents="box-none" offset={{ opened: insets.bottom - 6 }} style={{ position: "absolute", left: 0, right: 0, bottom: Math.max(above, insets.bottom) + 8, alignItems: "center" }}>
            <Animated.View key={shown.at} entering={FadeInDown.duration(180)} exiting={FadeOutDown.duration(160)}>
                <Glass radius={22} strong style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44, paddingLeft: 18, paddingRight: shown.action ? 6 : 16, paddingVertical: shown.action ? 4 : 10, maxWidth: 340 }}>
                    <T v="small" tone={shown.tone === "error" ? "danger" : "fg"} weight="500" numberOfLines={2} style={{ flexShrink: 1 }}>
                        {shown.text}
                    </T>
                    {shown.action ? (
                        <Tap accessibilityRole="button" accessibilityLabel={shown.action.label} haptic onPress={() => void act()} style={{ minWidth: 64, height: 36, paddingHorizontal: 12, borderRadius: 10, alignItems: "center", justifyContent: "center" }}>
                            {running ? (
                                <ActivityIndicator size="small" color={p.accent} />
                            ) : (
                                <T v="small" weight="600" style={{ color: p.accent }}>
                                    {shown.action.label}
                                </T>
                            )}
                        </Tap>
                    ) : null}
                </Glass>
            </Animated.View>
        </KeyboardStickyView>
    );
}
