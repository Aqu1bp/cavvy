// Waiting on something (a page loading, a call under way): the desktop's three
// dots (transcript/Spinner.tsx), where iOS would turn a spinner. Takes what an
// ActivityIndicator does.

import type { StyleProp, ViewStyle } from "react-native";
import { Spinner } from "../transcript/Spinner";
import { usePalette } from "./theme";

export function Loading({ color, size, style }: { color?: string; size?: "small" | "large" | number; style?: StyleProp<ViewStyle> }) {
    const p = usePalette();
    return <Spinner color={color ?? p.fg3} size={typeof size === "number" ? size : size === "large" ? 24 : 16} style={style} />;
}
