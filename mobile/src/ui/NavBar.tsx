// The bar at the top of a pushed screen: Back at the left, the screen's name
// and a line about it in the middle, as iOS's own bars have them, and at the
// right what the screen offers (a session's menu). Solid, on the page's tone; a hairline under
// it where what scrolls passes beneath. With iOS's glass, the buttons are glass
// and the bar is clear: what scrolls passes under it, fading out at the top.

import type { ReactNode } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ROUND, Round } from "./Round";
import { T } from "./Text";
import { Tap } from "./Tap";
import { hairline, usePalette } from "./theme";
import { GlassFill, LIQUID } from "./Glass";
import { TopFade } from "./TopFade";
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
                <T v="title" numberOfLines={1} accessibilityRole={onTitle ? undefined : "header"} style={[{ textAlign: "center" }, big ? { fontSize: 19, lineHeight: 24, letterSpacing: -0.28 } : undefined]}>
                    {title}
                </T>
            ) : (
                title
            )}
            {sub ? (
                typeof sub === "string" ? (
                    <T v="meta" tone="fg3" numberOfLines={1} style={{ textAlign: "center" }}>
                        {sub}
                    </T>
                ) : (
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, overflow: "hidden" }}>{sub}</View>
                )
            ) : null}
        </>
    );
    const box = { flex: 1, minWidth: 0, height: NAV, justifyContent: "center" as const, alignItems: "center" as const, gap: 1, paddingHorizontal: 6, borderRadius: 12 };
    return (
        <View style={LIQUID ? { paddingTop: insets.top } : { paddingTop: insets.top, backgroundColor: p.base, borderBottomWidth: hairline, borderBottomColor: line ? p.line : "transparent" }}>
            {LIQUID ? <TopFade height={insets.top + NAV + (line ? 22 : 0)} solid={insets.top + NAV - 2} /> : null}
            <View style={{ height: NAV, flexDirection: "row", alignItems: "center", paddingLeft: LIQUID ? 12 : 4, paddingRight: LIQUID ? 12 : 6, gap: LIQUID ? 8 : 0 }}>
                <Round glass accessibilityLabel={close ? "Close" : "Back"} onPress={onBack ?? (() => router.back())}>
                    {close ? <X size={24} color={p.fg} strokeWidth={2} /> : <ChevronLeft size={26} color={p.fg} strokeWidth={2} />}
                </Round>
                {onTitle ? (
                    <Tap feedback="fill" accessibilityRole="button" accessibilityLabel={titleLabel} onPress={onTitle} style={box}>
                        {titles}
                    </Tap>
                ) : (
                    <View style={box}>{titles}</View>
                )}
                <View style={{ minWidth: ROUND, alignItems: "flex-end" }}>
                    {/* What the screen offers, in one glass capsule, as iOS's bars group their buttons. */}
                    {right ? (
                        <View style={{ flexDirection: "row", alignItems: "center", borderRadius: ROUND / 2 }}>
                            {LIQUID ? <GlassFill radius={ROUND / 2} interactive /> : null}
                            {right}
                        </View>
                    ) : null}
                </View>
            </View>
        </View>
    );
}
