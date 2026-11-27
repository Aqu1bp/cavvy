// What floats over a screen at the top and the bottom: a round button (back,
// search, the session's menu), and a capsule that holds a few related ones side
// by side (the list's archive and filter). The system's glass where the phone
// has it (iOS 26 and later), so they sit over what scrolls under them as the
// system's own buttons do; elsewhere solid, a step off the page, with a hairline
// and a soft shadow.

import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { lift } from "./Glass";
import { Tap, type TapProps } from "./Tap";
import { hairline, usePalette } from "./theme";

export const ROUND = 46;

/** The system's glass is there (asked once: it doesn't change while the app runs). */
export const GLASS = isLiquidGlassAvailable();

/** Glass, or the solid stand-in, filling what it's put in (first child of a floating control). */
export function Pane({ radius }: { radius: number }) {
    const p = usePalette();
    return GLASS ? (
        <GlassView pointerEvents="none" glassEffectStyle="regular" style={[StyleSheet.absoluteFill, { borderRadius: radius }]} />
    ) : (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius, backgroundColor: p.ctl, borderWidth: hairline, borderColor: p.ctlStroke }]} />
    );
}

export function Round({ ink, badge, children, style, size = ROUND, ...rest }: TapProps & { ink?: boolean; badge?: string; size?: number; children: React.ReactNode }) {
    const p = usePalette();
    return (
        <Tap
            accessibilityRole="button"
            {...rest}
            style={[{ width: size, height: size, borderRadius: size / 2, alignItems: "center", justifyContent: "center" }, ink ? { backgroundColor: p.ink } : null, ink || !GLASS ? lift(p, 2) : null, style]}
        >
            {ink ? null : <Pane radius={size / 2} />}
            {children}
            {badge ? <Dot color={badge} /> : null}
        </Tap>
    );
}

function Dot({ color }: { color: string }) {
    const p = usePalette();
    return <View style={{ position: "absolute", top: 7, right: 7, width: 10, height: 10, borderRadius: 5, backgroundColor: color, borderWidth: 2, borderColor: GLASS ? p.base : p.ctl }} />;
}

/** A few round buttons that belong together, in one pill. */
export function Capsule({ children, style }: { children: React.ReactNode; style?: StyleProp<ViewStyle> }) {
    const p = usePalette();
    return (
        <View style={[{ height: ROUND, borderRadius: ROUND / 2, flexDirection: "row", alignItems: "center", paddingHorizontal: 4 }, GLASS ? null : lift(p, 2), style]}>
            <Pane radius={ROUND / 2} />
            {children}
        </View>
    );
}

/** One of a capsule's buttons. */
export function CapsuleButton({ badge, children, ...rest }: TapProps & { badge?: string; children: React.ReactNode }) {
    return (
        <Tap accessibilityRole="button" {...rest} style={{ width: ROUND, height: ROUND - 2, alignItems: "center", justifyContent: "center" }}>
            {children}
            {badge ? <Dot color={badge} /> : null}
        </Tap>
    );
}
