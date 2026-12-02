// A provider's mark, the desktop's own (gui/src/lib/provider-marks.ts), or its initial where there's none.

import { useId } from "react";
import { View } from "react-native";
import { SvgXml } from "react-native-svg";
import { MARKS, markId } from "../../../gui/src/lib/provider-marks";
import { T } from "./Text";
import { usePalette } from "./theme";

export function ProviderIcon({ id, name, size = 16 }: { id: string; name?: string; size?: number }) {
    const p = usePalette();
    const uid = useId().replace(/[^A-Za-z0-9]/g, "");
    const m = MARKS[markId(id)];
    if (!m) {
        return (
            <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: p.sheet2, alignItems: "center", justifyContent: "center" }}>
                <T style={{ fontSize: Math.round(size * 0.62), fontWeight: "600", color: p.fg2 }}>{(name ?? id).replace(/[^A-Za-z0-9]/g, "").slice(0, 1).toUpperCase()}</T>
            </View>
        );
    }
    const xml = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${m.viewBox}"${m.mono ? ` fill="${p.fg}"` : ""}${m.evenodd ? ` fill-rule="evenodd"` : ""}>${m.body.replaceAll("$ID", `pi${uid}-`)}</svg>`;
    return <SvgXml xml={xml} width={size} height={size} />;
}
