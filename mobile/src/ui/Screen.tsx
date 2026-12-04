import { View, type ViewProps } from "react-native";
import { usePalette } from "./theme";

/** A screen: the page's one flat tone under whatever it shows. */
export function Screen({ style, children, ...rest }: ViewProps) {
    const p = usePalette();
    return (
        <View {...rest} style={[{ flex: 1, backgroundColor: p.base }, style]}>
            {children}
        </View>
    );
}
