// The surfaces. What floats over the page for a while (the message box, a card
// waiting on you, a toast, round buttons) is solid with a soft shadow; what
// belongs together on the page is a card; code sits in a well; what the agent
// asks or said sits in a grey inset inside a card.

import { Platform, View, type StyleProp, type ViewProps, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";
import { hairline, radius as r, usePalette, type Palette } from "./theme";

export interface GlassProps extends ViewProps {
    style?: StyleProp<ViewStyle>;
    radius?: number;
    /** A hairline round it (floating things), or none (a bar that runs to the screen's edges). */
    edge?: boolean;
    strong?: boolean;
}

/** The soft shadow under what floats. */
export const lift = (p: Palette, y = 4): ViewStyle =>
    Platform.select<ViewStyle>({
        ios: { shadowColor: p.shadow, shadowOpacity: p.shadowOpacity, shadowRadius: 14, shadowOffset: { width: 0, height: y } },
        default: { elevation: 3 },
    }) ?? {};

/** What floats over the page. `layout`: how it eases to a new size (the message box opening as you write). */
export function Glass({ style, radius = 0, edge = true, strong: _strong, layout, children, ...rest }: GlassProps & { layout?: React.ComponentProps<typeof Animated.View>["layout"] }) {
    const p = usePalette();
    return (
        <Animated.View {...rest} layout={layout} style={[{ borderRadius: radius, backgroundColor: p.ctl }, edge && { borderWidth: hairline, borderColor: p.ctlStroke }, lift(p), style]}>
            {children}
        </Animated.View>
    );
}

/** What belongs together, on the page: white, with a hairline. */
export function Card({ style, radius = r.card, children, ...rest }: GlassProps) {
    const p = usePalette();
    return (
        <View {...rest} style={[{ borderRadius: radius, backgroundColor: p.card, borderWidth: hairline, borderColor: p.cardStroke }, style]}>
            {children}
        </View>
    );
}

/** Code and diffs, inset in a card. */
export function Well({ style, children, ...rest }: GlassProps) {
    const p = usePalette();
    return (
        <View {...rest} style={[{ borderRadius: r.well, backgroundColor: p.well, borderWidth: hairline, borderColor: p.wellStroke }, style]}>
            {children}
        </View>
    );
}

