// A word for a moment, on ink: "Couldn't send". Under eight words, with at most
// one thing to do about it (Undo), which keeps it up while it runs. It sits just
// above what floats at the bottom of the screen in front (the composer, the
// search bar), under the thumb that just acted, and rides up with the keyboard.

import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import { Loading } from "./Loading";
import { useFocusEffect } from "expo-router";
import Animated, { FadeInDown, FadeOutDown } from "react-native-reanimated";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { say, toast, type Toast as Said } from "../state/app";
import { Store, useStore } from "../state/store";
import { lift } from "./Glass";
import { T } from "./Text";
import { Tap } from "./Tap";
import { palettes, usePalette } from "./theme";
import { AlertCircle } from "./icons";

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
    // On ink, the other look's danger is the one that reads.
    const onInkDanger = palettes[p.scheme === "dark" ? "light" : "dark"].danger;
    const act = async () => {
        const was = shown;
        const a = was.action;
        if (!a || running) return;
        setRunning(true);
        try {
            const ok = await a.run();
            if (ok === false) setRunning(false);
            // What it said meanwhile ("Put back 2 files") stays.
            else setShown((now) => (now === was ? undefined : now));
        } catch (e) {
            setRunning(false);
            say((e as Error).message || `Couldn't ${a.label.toLowerCase()}`, "error");
        }
    };
    return (
        <KeyboardStickyView pointerEvents="box-none" offset={{ opened: insets.bottom - 6 }} style={{ position: "absolute", left: 16, right: 16, bottom: Math.max(above, insets.bottom) + 12, alignItems: "center" }}>
            <Animated.View key={shown.at} entering={FadeInDown.duration(180)} exiting={FadeOutDown.duration(160)} style={{ maxWidth: "100%" }}>
                <View style={[{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 46, paddingLeft: 16, paddingRight: shown.action ? 6 : 16, paddingVertical: 6, borderRadius: 15, backgroundColor: p.ink }, lift(p)]}>
                    {shown.tone === "error" ? <AlertCircle size={17} color={onInkDanger} strokeWidth={2.2} /> : null}
                    <T weight="500" numberOfLines={3} style={{ flexShrink: 1, fontSize: 15, lineHeight: 20, color: p.inkFg }}>
                        {shown.text}
                    </T>
                    {shown.action ? (
                        <Tap accessibilityRole="button" accessibilityLabel={shown.action.label} haptic onPress={() => void act()} style={{ minWidth: 56, height: 36, paddingHorizontal: 12, borderRadius: 10, alignItems: "center", justifyContent: "center" }}>
                            {running ? (
                                <Loading size="small" color={p.onInkAccent} />
                            ) : (
                                <T weight="600" style={{ fontSize: 15, lineHeight: 20, color: p.onInkAccent }}>
                                    {shown.action.label}
                                </T>
                            )}
                        </Tap>
                    ) : null}
                </View>
            </Animated.View>
        </KeyboardStickyView>
    );
}
