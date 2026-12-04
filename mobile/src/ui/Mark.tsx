import Svg, { Circle, Path } from "react-native-svg";
import { usePalette } from "./theme";

/** The Cavvy mark: a lowercase c with a dot on its top end (design/logo). `size` is its height; `color` draws it in one colour. */
export function Mark({ size = 28, color, dot }: { size?: number; color?: string; dot?: string }) {
    const p = usePalette();
    return (
        <Svg width={size * (32.8 / 35.2)} height={size} viewBox="16 14.4 32.8 35.2">
            <Path d="M43.2 21.27a14.4 14.4 0 1 0 0 21.46" fill="none" stroke={color ?? p.markInk} strokeWidth={6.4} strokeLinecap="round" />
            <Circle cx={43.2} cy={21.27} r={5.6} fill={dot ?? color ?? p.markDot} />
        </Svg>
    );
}
