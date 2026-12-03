// A provider's mark, the desktop's own (gui/src/lib/provider-marks.ts), or a plain bot where there's none: never a letter.

import { useId } from "react";
import { SvgXml } from "react-native-svg";
import { MARKS, markId } from "../../../gui/src/lib/provider-marks";
import { usePalette } from "./theme";
import { Bot } from "./icons";

export function ProviderIcon({ id, name, size = 16, color }: { id: string; name?: string; size?: number; color?: string }) {
    const p = usePalette();
    const uid = useId().replace(/[^A-Za-z0-9]/g, "");
    const m = MARKS[markId(id)];
    if (!m) return <Bot size={size} color={color ?? p.fg3} strokeWidth={1.8} accessibilityLabel={name} />;
    const xml = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${m.viewBox}"${m.mono ? ` fill="${color ?? p.fg}"` : ""}${m.evenodd ? ` fill-rule="evenodd"` : ""}>${m.body.replaceAll("$ID", `pi${uid}-`)}</svg>`;
    return <SvgXml xml={xml} width={size} height={size} />;
}
