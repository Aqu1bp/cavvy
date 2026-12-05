// What the full-screen panes (terminal, browser, simulator) share: the bar at the top, as a session's screen has
// it; a short line in place of what can't show (with what to do about it); a bar of keys at
// the bottom; and whether the app is in front (what streams stops when it isn't).

import { useEffect, useState } from "react";
import { AppState, View, type StyleProp, type ViewStyle } from "react-native";
import { Loading } from "../ui/Loading";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button } from "../ui/Button";
import { NAV, NavBar } from "../ui/NavBar";
import { Round } from "../ui/Round";
import { T } from "../ui/Text";
import { Tap, type TapProps } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { ChevronLeft } from "../ui/icons";

/** How tall the top is, safe area included. */
export const usePaneTop = () => useSafeAreaInsets().top + NAV + hairline;

/** The bar at the top: Back, the title (and a line under it), and what's at the right. `onTitle`: the title is a button. `children`: something of the pane's own in the title's place (the browser's address). */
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
    if (!children)
        return (
            <NavBar
                line
                title={title}
                sub={
                    sub ? (
                        <T v="meta" tone={warn ? "warn" : "fg3"} numberOfLines={1} style={{ flexShrink: 1 }}>
                            {sub}
                        </T>
                    ) : undefined
                }
                onTitle={onTitle}
                titleLabel={titleLabel ?? [title, sub].filter(Boolean).join(", ")}
                right={right}
            />
        );
    return (
        <View style={{ paddingTop: insets.top, backgroundColor: p.base, borderBottomWidth: hairline, borderBottomColor: p.line }}>
            <View style={{ height: NAV, flexDirection: "row", alignItems: "center", gap: 2, paddingLeft: 4, paddingRight: 6 }}>
                <Round accessibilityLabel="Back" onPress={() => router.back()}>
                    <ChevronLeft size={26} color={p.fg} strokeWidth={2} />
                </Round>
                <View style={{ flex: 1, minWidth: 0 }}>{children}</View>
                {right}
            </View>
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
        <View style={[{ alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: 44 }, style]}>
            {busy ? <Loading color={p.fg3} /> : null}
            {title ? (
                <T weight="600" style={{ fontSize: 17, lineHeight: 22, textAlign: "center" }}>
                    {title}
                </T>
            ) : null}
            {detail ? (
                <T v="small" tone="fg3" selectable style={{ textAlign: "center" }}>
                    {detail}
                </T>
            ) : null}
            {action ? <Button label={action.label} busy={action.busy} onPress={action.onPress} style={{ marginTop: 14 }} /> : null}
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
                    backgroundColor: on ? p.accentSoft : p.fill1,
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
