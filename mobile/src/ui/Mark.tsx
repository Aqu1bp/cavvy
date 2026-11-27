import Svg, { Circle, Path } from "react-native-svg";
import { usePalette } from "./theme";

/** The Cavvy mark: a lowercase c with a dot on its top end (design/logo). */
export function Mark({ size = 28, color, dot }: { size?: number; color?: string; dot?: string }) {
    const p = usePalette();
    return (
        <Svg width={size} height={size * (35.2 / 32.8)} viewBox="16 14.4 32.8 35.2">
            <Path d="M43.2 21.27a14.4 14.4 0 1 0 0 21.46" fill="none" stroke={color ?? p.fg} strokeWidth={6.4} strokeLinecap="round" />
            <Circle cx={43.2} cy={21.27} r={5.6} fill={dot ?? p.accent} />
        </Svg>
    );
}
