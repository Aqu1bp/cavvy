// The bar at the top of a pushed screen: Back, then the screen's name and a
// line about it at the left, where the eye starts, and at the right what the
// screen offers (a session's menu). Solid, on the page's tone; a hairline under
// it where what scrolls passes beneath.

import type { ReactNode } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Round } from "./Round";
import { T } from "./Text";
import { Tap } from "./Tap";
import { hairline, usePalette } from "./theme";
import { ChevronLeft, X } from "./icons";

export const NAV = 52;

export function NavBar({
    title,
    sub,
    right,
    onTitle,
    titleLabel,
    onBack,
    close,
    line,
    big,
}: {
    title: ReactNode;
    /** A line under the title: where it is, how it stands. */
    sub?: ReactNode;
    right?: ReactNode;
    /** The title is a button (a session's opens its menu). */
    onTitle?: () => void;
    titleLabel?: string;
    onBack?: () => void;
    /** A screen that rose over the rest closes with an X, not Back. */
    close?: boolean;
    /** A hairline under the bar. */
    line?: boolean;
    /** A page of its own (Settings, New session): its name a step larger. */
    big?: boolean;
}) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const titles = (
        <>
            {typeof title === "string" ? (
                <T v="title" numberOfLines={1} accessibilityRole={onTitle ? undefined : "header"} style={big ? { fontSize: 19, lineHeight: 24, letterSpacing: -0.28 } : undefined}>
                    {title}
                </T>
            ) : (
                title
            )}
            {sub ? (
                typeof sub === "string" ? (
                    <T v="meta" tone="fg3" numberOfLines={1}>
                        {sub}
                    </T>
                ) : (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, overflow: "hidden" }}>{sub}</View>
                )
            ) : null}
        </>
    );
    const box = { flex: 1, minWidth: 0, height: NAV, justifyContent: "center" as const, gap: 1, paddingLeft: 2, paddingRight: 6, borderRadius: 12 };
    return (
        <View style={{ paddingTop: insets.top, backgroundColor: p.base, borderBottomWidth: hairline, borderBottomColor: line ? p.line : "transparent" }}>
            <View style={{ height: NAV, flexDirection: "row", alignItems: "center", paddingLeft: 4, paddingRight: 6 }}>
                <Round accessibilityLabel={close ? "Close" : "Back"} onPress={onBack ?? (() => router.back())}>
                    {close ? <X size={24} color={p.fg} strokeWidth={2} /> : <ChevronLeft size={26} color={p.fg} strokeWidth={2} />}
                </Round>
                {onTitle ? (
                    <Tap feedback="fill" accessibilityRole="button" accessibilityLabel={titleLabel} onPress={onTitle} style={box}>
                        {titles}
                    </Tap>
                ) : (
                    <View style={box}>{titles}</View>
                )}
                <View style={{ flexDirection: "row", alignItems: "center", minWidth: 8 }}>{right}</View>
            </View>
        </View>
    );
}
