// Buttons. Each kind looks like what it does: ink is the one thing to do here,
// plain (a quiet fill) is the other way, danger takes something away, quiet is
// a word on its own.

import { View, type StyleProp, type ViewStyle } from "react-native";
import { Loading } from "./Loading";
import { Inline, plain } from "./Inline";
import { T } from "./Text";
import { Tap, type TapProps } from "./Tap";
import { usePalette } from "./theme";

export interface ButtonProps extends TapProps {
    label: string;
    kind?: "ink" | "plain" | "danger" | "quiet";
    icon?: React.ReactNode;
    busy?: boolean;
    size?: "sm" | "md" | "lg";
    style?: StyleProp<ViewStyle>;
    /** Lines its label may take before it's cut, 0 for all (an approval's full words): the button grows to fit. */
    lines?: number;
}

const SIZES = {
    sm: { height: 38, radius: 11, pad: 13, font: 14.5, gap: 6 },
    md: { height: 48, radius: 14, pad: 18, font: 16, gap: 8 },
    lg: { height: 50, radius: 16, pad: 20, font: 16.5, gap: 8 },
} as const;

export function Button({ label, kind = "plain", icon, busy, size = "md", style, disabled, lines = 1, ...rest }: ButtonProps) {
    const p = usePalette();
    const s = SIZES[size];
    const off = disabled && !busy;
    const bg = kind === "ink" ? (off ? p.fill2 : p.ink) : kind === "quiet" ? "transparent" : p.sheet2;
    const fg = off ? p.fg3 : kind === "ink" ? p.inkFg : kind === "danger" ? p.danger : kind === "quiet" ? p.accentText : p.fg;
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={plain(label)}
            disabled={disabled || busy}
            {...rest}
            style={[{ ...(lines !== 1 ? { minHeight: s.height, paddingVertical: 8 } : { height: s.height }), paddingHorizontal: s.pad, borderRadius: s.radius, backgroundColor: bg, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: s.gap }, style]}
        >
            {busy ? <Loading size="small" color={fg} /> : icon ? <View style={off ? { opacity: 0.5 } : undefined}>{icon}</View> : null}
            <T weight="600" numberOfLines={lines} style={{ flexShrink: 1, textAlign: "center", fontSize: s.font, lineHeight: Math.round(s.font * 1.3), letterSpacing: -0.08, color: fg }}>
                <Inline text={label} />
            </T>
        </Tap>
    );
}
