// Buttons, as pills. Each kind looks like what it does: ink is the one thing to
// do here, plain (white, outlined) is the other way, danger takes something away.

import { ActivityIndicator, View, type StyleProp, type ViewStyle } from "react-native";
import { Inline, plain } from "./Inline";
import { T } from "./Text";
import { Tap, type TapProps } from "./Tap";
import { hairline, usePalette } from "./theme";

export interface ButtonProps extends TapProps {
    label: string;
    kind?: "ink" | "plain" | "danger" | "quiet";
    icon?: React.ReactNode;
    busy?: boolean;
    size?: "md" | "lg";
    style?: StyleProp<ViewStyle>;
}

export function Button({ label, kind = "plain", icon, busy, size = "md", style, disabled, ...rest }: ButtonProps) {
    const p = usePalette();
    const h = size === "lg" ? 50 : 44;
    const bg = kind === "ink" ? p.ink : kind === "danger" ? p.dangerBg : kind === "quiet" ? "transparent" : p.card;
    const fg = kind === "ink" ? "inkFg" : kind === "danger" ? "danger" : "fg";
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={plain(label)}
            disabled={disabled || busy}
            {...rest}
            style={[
                { height: h, paddingHorizontal: 18, borderRadius: h / 2, backgroundColor: bg, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 8 },
                kind === "plain" && { borderWidth: hairline, borderColor: p.lineStrong },
                (disabled || busy) && { opacity: 0.45 },
                style,
            ]}
        >
            {busy ? <ActivityIndicator size="small" color={kind === "ink" ? p.inkFg : p.fg2} /> : icon ? <View>{icon}</View> : null}
            <T v="row" tone={fg} weight="500" numberOfLines={1} style={{ flexShrink: 1, fontSize: 16 }}>
                <Inline text={label} />
            </T>
        </Tap>
    );
}
