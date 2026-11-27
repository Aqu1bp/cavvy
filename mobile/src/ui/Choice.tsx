// A sheet's row to choose, with a tick on the one in use. (Its top: Sheet.tsx.)

import { View } from "react-native";
import { T } from "./Text";
import { Tap } from "./Tap";
import { usePalette } from "./theme";
import { Check } from "./icons";

/** `count`: how many there are of it, at the right (a filter). */
export function Choice({ label, detail, count, on, tone, onPress, icon }: { label: string; detail?: string; count?: number; on?: boolean; tone?: string; onPress: () => void; icon?: React.ReactNode }) {
    const p = usePalette();
    return (
        <Tap feedback="fill" accessibilityRole="button" accessibilityLabel={[label, detail, count].filter((x) => x !== undefined).join(", ")} accessibilityState={{ selected: on }} onPress={onPress} style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 20, minHeight: 52, paddingVertical: 8 }}>
            {icon}
            <View style={{ flex: 1 }}>
                <T v="row" style={tone ? { color: tone } : undefined}>
                    {label}
                </T>
                {detail ? (
                    <T v="meta" tone="fg3">
                        {detail}
                    </T>
                ) : null}
            </View>
            {count !== undefined ? (
                <T v="sub" tone="fg3">
                    {count}
                </T>
            ) : null}
            {on ? <Check size={18} color={p.fg} strokeWidth={2.4} /> : null}
        </Tap>
    );
}
