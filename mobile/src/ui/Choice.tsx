// A sheet's row to choose. The one in use is filled with the accent's soft
// tone, with a tick at its right. (The sheet's top: Sheet.tsx.)

import { View } from "react-native";
import { T } from "./Text";
import { Tap } from "./Tap";
import { radius, usePalette } from "./theme";
import { Check } from "./icons";

/** An icon in a soft square: what a row is about (a mode, a machine). */
export function Tile({ children, size = 38, on, style }: { children: React.ReactNode; size?: number; on?: boolean; style?: object }) {
    const p = usePalette();
    return <View style={[{ width: size, height: size, borderRadius: radius.tile, backgroundColor: on ? p.sheet : p.sheet2, alignItems: "center", justifyContent: "center" }, style]}>{children}</View>;
}

/** A square to tick: one of several that can be on together. */
export function Tick({ on, tone }: { on: boolean; tone?: "warn" }) {
    const p = usePalette();
    const c = tone === "warn" ? p.warn : p.accent;
    return (
        <View style={{ width: 22, height: 22, borderRadius: 7, borderWidth: 1.5, borderColor: on ? c : tone === "warn" ? p.warn : p.lineStrong, backgroundColor: on ? c : undefined, alignItems: "center", justifyContent: "center" }}>
            {on ? <Check size={14} color={p.scheme === "dark" ? p.base : "#ffffff"} strokeWidth={3} /> : null}
        </View>
    );
}

/** `count`: how many there are of it, at the right (a filter). */
export function Choice({ label, detail, count, on, tone, onPress, icon, right, disabled }: { label: string; detail?: string; count?: number; on?: boolean; tone?: string; onPress: () => void; icon?: React.ReactNode; right?: React.ReactNode; disabled?: boolean }) {
    const p = usePalette();
    return (
        <Tap
            feedback={on ? "dim" : "fill"}
            accessibilityRole="button"
            accessibilityLabel={[label, detail, count].filter((x) => x !== undefined).join(", ")}
            accessibilityState={{ selected: on, disabled }}
            disabled={disabled}
            onPress={onPress}
            style={{ flexDirection: "row", alignItems: "center", gap: 12, marginHorizontal: 8, marginBottom: 2, paddingHorizontal: 12, minHeight: 56, paddingVertical: 8, borderRadius: radius.row, backgroundColor: on ? p.accentSoft : undefined }}
        >
            {icon}
            <View style={{ flex: 1, gap: 1 }}>
                <T v="row" weight="500" style={{ fontSize: 16.5, color: disabled ? p.fg3 : (tone ?? p.fg) }}>
                    {label}
                </T>
                {detail ? (
                    <T v="sub" tone={on ? "fg2" : "fg3"}>
                        {detail}
                    </T>
                ) : null}
            </View>
            {count !== undefined ? (
                <T v="small" tone="fg3" style={{ fontVariant: ["tabular-nums"] }}>
                    {count}
                </T>
            ) : null}
            {right}
            {on ? <Check size={18} color={p.accentText} strokeWidth={2.5} /> : null}
        </Tap>
    );
}
