// The surfaces. What docks over the page (the message box, a card waiting on
// you) is a card with a stronger edge and no shadow; what pops over it for a
// moment (a menu, a banner) is the same, lifted by a soft shadow; what belongs
// together on the page is a card with a hairline; code sits in a well.

import { Platform, StyleSheet, View, type StyleProp, type ViewProps, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";
import { GlassView, isGlassEffectAPIAvailable } from "expo-glass-effect";
import { hairline, radius as r, usePalette, type Palette } from "./theme";

export interface GlassProps extends ViewProps {
    style?: StyleProp<ViewStyle>;
    radius?: number;
    /** A hairline round it (floating things), or none (a bar that runs to the screen's edges). */
    edge?: boolean;
    strong?: boolean;
    /** Pops over the page for a moment (a menu): a soft shadow under it. */
    lifted?: boolean;
    /** Content, not a control (a card waiting on you, with a diff in it): solid even where there's glass, as iOS has it. */
    solid?: boolean;
}

/** The soft shadow under what pops over the page. */
export const lift = (p: Palette, y = 8): ViewStyle =>
    Platform.select<ViewStyle>({
        ios: { shadowColor: p.shadow, shadowOpacity: p.shadowOpacity, shadowRadius: 14, shadowOffset: { width: 0, height: y } },
        default: { elevation: 3 },
    }) ?? {};

/** iOS's Liquid Glass (iOS 26 and later): what floats over the page is made of it, as the system's own controls are. */
export const LIQUID = Platform.OS === "ios" && isGlassEffectAPIAvailable();

/** The glass itself, filling what it's put in (first child), shaped by `radius`. `interactive`: it answers a touch. */
export function GlassFill({ radius, interactive }: { radius: number; interactive?: boolean }) {
    const p = usePalette();
    return <GlassView pointerEvents="none" isInteractive={interactive} colorScheme={p.scheme} style={[StyleSheet.absoluteFill, { borderRadius: radius }]} />;
}

/** What floats over the page. `layout`: how it eases to a new size (the message box opening as you write). */
export function Glass({ style, radius = 0, edge = true, strong: _strong, lifted, solid, layout, children, ...rest }: GlassProps & { layout?: React.ComponentProps<typeof Animated.View>["layout"] }) {
    const p = usePalette();
    if (LIQUID && !solid)
        return (
            <Animated.View {...rest} layout={layout} style={[{ borderRadius: radius }, style]}>
                <GlassFill radius={radius} />
                {children}
            </Animated.View>
        );
    return (
        <Animated.View {...rest} layout={layout} style={[{ borderRadius: radius, backgroundColor: p.ctl }, edge && { borderWidth: hairline, borderColor: lifted ? p.cardStroke : p.ctlStroke }, lifted ? lift(p) : null, style]}>
            {children}
        </Animated.View>
    );
}

/** What belongs together, on the page: a card with a hairline. */
export function Card({ style, radius = r.card, children, ...rest }: GlassProps) {
    const p = usePalette();
    return (
        <View {...rest} style={[{ borderRadius: radius, backgroundColor: p.card, borderWidth: hairline, borderColor: p.cardStroke }, style]}>
            {children}
        </View>
    );
}

/** Code and diffs. */
export function Well({ style, children, ...rest }: GlassProps) {
    const p = usePalette();
    return (
        <View {...rest} style={[{ borderRadius: r.well, backgroundColor: p.well, borderWidth: hairline, borderColor: p.wellStroke }, style]}>
            {children}
        </View>
    );
}

