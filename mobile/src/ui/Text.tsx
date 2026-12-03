import { StyleSheet, Text as RNText, type TextProps, type TextStyle } from "react-native";
import { isMono, monoFace, type as types, uiFace, usePalette, type Palette } from "./theme";

type Tone = "fg" | "fg2" | "fg3" | "fg4" | "accent" | "accentText" | "danger" | "warn" | "ok" | "working" | "plan" | "auto" | "inkFg";

export interface TProps extends TextProps {
    v?: keyof typeof types;
    tone?: Tone;
    mono?: boolean;
    weight?: TextStyle["fontWeight"];
}

/**
 * Text in one of the app's sizes and colours. Each Geist weight is its own file on iOS, so whatever sets a weight
 * (the size's own, the `weight` prop, a style) ends up choosing the family here.
 */
export function T({ v = "body", tone = "fg", mono, weight, style, ...rest }: TProps) {
    const p = usePalette();
    const base: TextStyle = types[v];
    const flat: TextStyle = style ? (StyleSheet.flatten(style) ?? {}) : {};
    const w = flat.fontWeight ?? weight ?? base.fontWeight;
    const family = flat.fontFamily ?? (mono ? "GeistMono-Regular" : undefined);
    const face = isMono(family) ? monoFace(w, flat.fontStyle === "italic") : uiFace(w, flat.fontStyle === "italic");
    return (
        <RNText
            {...rest}
            style={[base, { color: p[tone as keyof Palette] as string }, mono && { fontSize: (base.fontSize ?? 16) - 1.5 }, weight !== undefined && { fontWeight: weight }, style, { fontFamily: face }]}
        />
    );
}
