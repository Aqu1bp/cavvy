import { Text as RNText, type TextProps, type TextStyle } from "react-native";
import { font, type as types, usePalette, type Palette } from "./theme";

type Tone = "fg" | "fg2" | "fg3" | "fg4" | "accent" | "danger" | "warn" | "ok" | "working" | "plan" | "auto" | "inkFg";

export interface TProps extends TextProps {
    v?: keyof typeof types;
    tone?: Tone;
    mono?: boolean;
    weight?: TextStyle["fontWeight"];
}

/** Text in one of the app's sizes and colours. */
export function T({ v = "body", tone = "fg", mono, weight, style, ...rest }: TProps) {
    const p = usePalette();
    return <RNText {...rest} style={[types[v], { color: p[tone as keyof Palette] as string }, mono && { fontFamily: font.mono, fontSize: (types[v].fontSize ?? 16) - 2 }, weight !== undefined && { fontWeight: weight }, style]} />;
}
