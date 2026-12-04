// The page's tone fading out under the round buttons at the top, so what scrolls
// under them doesn't fight them. Drawn once; it never moves.

import { memo } from "react";
import { View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { usePalette } from "./theme";

/** `solid`: how far down it hides what's under it entirely (behind the buttons and a title); it fades out below that. */
export const TopFade = memo(function TopFade({ height, solid = height * 0.6 }: { height: number; solid?: number }) {
    const p = usePalette();
    const at = Math.min(0.95, solid / height);
    return (
        <View pointerEvents="none" style={{ position: "absolute", top: 0, left: 0, right: 0, height }}>
            <Svg width="100%" height="100%" preserveAspectRatio="none">
                <Defs>
                    <LinearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
                        <Stop offset="0" stopColor={p.base} stopOpacity={1} />
                        <Stop offset={at} stopColor={p.base} stopOpacity={1} />
                        <Stop offset="1" stopColor={p.base} stopOpacity={0} />
                    </LinearGradient>
                </Defs>
                <Rect x="0" y="0" width="100%" height="100%" fill="url(#fade)" />
            </Svg>
        </View>
    );
});

/** The same at the bottom, under what floats there (Search, New session): what scrolls under them fades out. */
export const BottomFade = memo(function BottomFade({ height }: { height: number }) {
    const p = usePalette();
    return (
        <View pointerEvents="none" style={{ position: "absolute", bottom: 0, left: 0, right: 0, height }}>
            <Svg width="100%" height="100%" preserveAspectRatio="none">
                <Defs>
                    <LinearGradient id="fadeUp" x1="0" y1="0" x2="0" y2="1">
                        <Stop offset="0" stopColor={p.base} stopOpacity={0} />
                        <Stop offset="0.55" stopColor={p.base} stopOpacity={0.85} />
                        <Stop offset="1" stopColor={p.base} stopOpacity={1} />
                    </LinearGradient>
                </Defs>
                <Rect x="0" y="0" width="100%" height="100%" fill="url(#fadeUp)" />
            </Svg>
        </View>
    );
});
