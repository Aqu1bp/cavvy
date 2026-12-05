// Icon buttons. In a bar (back, a session's menu) one is flat: a 44-point
// square of touch with soft corners that fills quietly while pressed. `ink`
// fills it round with ink, for the one thing to do. `float` sits it over what
// scrolls under it (Latest, an image's Close): a round card with a hairline and
// a soft shadow.

import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { GlassFill, LIQUID, lift } from "./Glass";
import { Tap, type TapProps } from "./Tap";
import { hairline, usePalette } from "./theme";

export const ROUND = 44;

/** Whether what floats is iOS's glass. */
export const GLASS = LIQUID;

/** The solid surface of what floats, filling what it's put in (first child of a floating control). */
export function Pane({ radius, interactive }: { radius: number; interactive?: boolean }) {
    const p = usePalette();
    if (LIQUID) return <GlassFill radius={radius} interactive={interactive} />;
    return <View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius, backgroundColor: p.ctl, borderWidth: hairline, borderColor: p.cardStroke }]} />;
}

export function Round({ ink, float, glass, badge, children, style, size = ROUND, ...rest }: TapProps & { ink?: boolean; float?: boolean; badge?: string; size?: number; children: React.ReactNode; /** In a bar over what scrolls: a glass button, as iOS's own bars have (flat where there's no glass). */ glass?: boolean }) {
    const p = usePalette();
    if (glass && LIQUID) {
        return (
            <Tap accessibilityRole="button" {...rest} style={[{ width: size, height: size, borderRadius: size / 2, alignItems: "center", justifyContent: "center" }, style]}>
                <GlassFill radius={size / 2} interactive />
                {children}
                {badge ? <Dot color={badge} /> : null}
            </Tap>
        );
    }
    if (ink || float) {
        return (
            <Tap
                accessibilityRole="button"
                {...rest}
                style={[{ width: size, height: size, borderRadius: size / 2, alignItems: "center", justifyContent: "center" }, ink ? { backgroundColor: p.ink } : LIQUID ? null : lift(p, 6), style]}
            >
                {ink ? null : <Pane radius={size / 2} interactive />}
                {children}
                {badge ? <Dot color={badge} /> : null}
            </Tap>
        );
    }
    return (
        <Tap accessibilityRole="button" feedback="fill" {...rest} style={[{ width: size, height: size, borderRadius: 14, alignItems: "center", justifyContent: "center" }, style]}>
            {children}
            {badge ? <Dot color={badge} /> : null}
        </Tap>
    );
}

function Dot({ color }: { color: string }) {
    const p = usePalette();
    return <View style={{ position: "absolute", top: 8, right: 8, width: 9, height: 9, borderRadius: 4.5, backgroundColor: color, borderWidth: 1.5, borderColor: p.base }} />;
}

/** A few icon buttons that belong together, in one row. */
export function Capsule({ children, style, glass }: { children: React.ReactNode; style?: StyleProp<ViewStyle>; /** One glass capsule round them, as iOS groups a bar's buttons. */ glass?: boolean }) {
    return (
        <View style={[{ height: ROUND, flexDirection: "row", alignItems: "center" }, glass && LIQUID ? { borderRadius: ROUND / 2, paddingHorizontal: 2 } : null, style]}>
            {glass && LIQUID ? <GlassFill radius={ROUND / 2} /> : null}
            {children}
        </View>
    );
}

/** One of a capsule's buttons. */
export function CapsuleButton({ badge, children, ...rest }: TapProps & { badge?: string; children: React.ReactNode }) {
    return (
        <Tap accessibilityRole="button" feedback="fill" {...rest} style={{ width: ROUND, height: ROUND, borderRadius: 14, alignItems: "center", justifyContent: "center" }}>
            {children}
            {badge ? <Dot color={badge} /> : null}
        </Tap>
    );
}
