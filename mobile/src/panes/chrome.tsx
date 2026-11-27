// What the full-screen panes (terminal, browser, simulator) share: the round buttons and the title at the top, as a
// session's screen has them; a short line in place of what can't show (with what to do about it); a bar of keys at
// the bottom; and whether the app is in front (what streams stops when it isn't).

import { useEffect, useState } from "react";
import { ActivityIndicator, AppState, View, type StyleProp, type ViewStyle } from "react-native";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { lift } from "../ui/Glass";
import { Button } from "../ui/Button";
import { Round, ROUND } from "../ui/Round";
import { T } from "../ui/Text";
import { Tap, type TapProps } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { ChevronLeft } from "../ui/icons";

/** How tall the top is, safe area included. */
export const usePaneTop = () => useSafeAreaInsets().top + 6 + ROUND + 8;

/** Back, the title (and a line under it) in a capsule, and what's at the right. `onTitle`: the capsule is a button. */
export function PaneTop({
    title,
    sub,
    warn,
    right,
    onTitle,
    titleLabel,
    children,
}: {
    title: string;
    sub?: string;
    warn?: boolean;
    right?: React.ReactNode;
    onTitle?: () => void;
    titleLabel?: string;
    children?: React.ReactNode;
}) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const capsule = [
        {
            maxWidth: "100%" as const,
            height: ROUND,
            borderRadius: ROUND / 2,
            paddingHorizontal: 20,
            justifyContent: "center" as const,
            alignItems: "center" as const,
            backgroundColor: p.ctl,
            borderWidth: hairline,
            borderColor: p.ctlStroke,
        },
        lift(p, 2),
    ];
    const words = (
        <>
            <T v="small" weight="600" numberOfLines={1}>
                {title}
            </T>
            {sub ? (
                <T v="tiny" tone={warn ? "warn" : "fg3"} numberOfLines={1} style={{ fontSize: 12.5 }}>
                    {sub}
                </T>
            ) : null}
        </>
    );
    return (
        <View style={{ paddingTop: insets.top + 6, paddingBottom: 8, paddingHorizontal: 16, flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Round accessibilityLabel="Back" onPress={() => router.back()}>
                <ChevronLeft size={24} color={p.fg} strokeWidth={2.1} style={{ marginLeft: -2 }} />
            </Round>
            <View style={{ flex: 1, alignItems: "center" }}>
                {children ??
                    (onTitle ? (
                        <Tap accessibilityRole="button" accessibilityLabel={titleLabel ?? [title, sub].filter(Boolean).join(", ")} onPress={onTitle} style={capsule}>
                            {words}
                        </Tap>
                    ) : (
                        <View accessible accessibilityRole="header" accessibilityLabel={[title, sub].filter(Boolean).join(", ")} style={capsule}>
                            {words}
                        </View>
                    ))}
            </View>
            {right ?? <View style={{ width: ROUND }} />}
        </View>
    );
}

/** In place of what can't show: a line (and a second, quieter), a spinner while it's on its way, and what to do. */
export function Note({
    title,
    detail,
    busy,
    action,
    style,
}: {
    title: string;
    detail?: string;
    busy?: boolean;
    action?: { label: string; onPress: () => void; busy?: boolean };
    style?: StyleProp<ViewStyle>;
}) {
    const p = usePalette();
    return (
        <View style={[{ alignItems: "center", justifyContent: "center", gap: 12, paddingHorizontal: 32 }, style]}>
            {busy ? <ActivityIndicator color={p.fg3} /> : null}
            {title ? (
                <T v="sub" tone="fg2" style={{ textAlign: "center" }}>
                    {title}
                </T>
            ) : null}
            {detail ? (
                <T v="meta" tone="fg3" selectable style={{ textAlign: "center" }}>
                    {detail}
                </T>
            ) : null}
            {action ? <Button label={action.label} busy={action.busy} onPress={action.onPress} style={{ marginTop: 4 }} /> : null}
        </View>
    );
}

/** A key in a pane's bar: a small rounded button. */
export function Key({ children, on, wide, style, ...rest }: TapProps & { children: React.ReactNode; on?: boolean; wide?: boolean }) {
    const p = usePalette();
    return (
        <Tap
            accessibilityRole="button"
            hitSlop={4}
            {...rest}
            style={[
                {
                    height: 38,
                    minWidth: wide ? 52 : 38,
                    paddingHorizontal: 8,
                    borderRadius: 11,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: on ? p.ink : p.ctl,
                    borderWidth: hairline,
                    borderColor: p.ctlStroke,
                },
                rest.disabled && { opacity: 0.4 },
                style,
            ]}
        >
            {children}
        </Tap>
    );
}

/** The app isn't in the background: what streams is watched only while it isn't. */
export function useAppActive(): boolean {
    const [active, setActive] = useState(AppState.currentState !== "background");
    useEffect(() => {
        const sub = AppState.addEventListener("change", (s) => setActive(s !== "background"));
        return () => sub.remove();
    }, []);
    return active;
}
