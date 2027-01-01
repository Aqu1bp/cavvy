// What the Star Trails theme and the picture of its land (design/star-trails/land.ts) agree on: where things are on the
// stage, and the hour. The hour is the setup screen's moonlit one (gui/src/components/SetupSky.tsx).

type Rgb = [number, number, number];

export const W = 1600;
/** What the sky turns about: over the conversation's middle, where nothing is drawn. */
export const POLE = { x: 1000, y: 330 };
/** Where the lake starts. */
export const SHORE = 846;
/** The mountains: their middle, how wide and tall they're drawn, from where down there's a picture at all, and how fine it is. */
export const LAND = { x: 1345, wide: 1900, tall: 500, top: 440, mirror: 1.5, scale: 1.5, quality: 74 };

export const HOUR: Record<"top" | "mid" | "low" | "sun" | "sky", Rgb> = {
    top: [0.022, 0.032, 0.058],
    mid: [0.05, 0.08, 0.128],
    low: [0.17, 0.225, 0.28],
    sun: [0.43, 0.52, 0.64],
    sky: [0.07, 0.1, 0.15],
};

const smooth = (a: number, b: number, x: number) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
};
const mix3 = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** The sky's own colour at a height of the stage: dark above, paler where it meets the land. */
export function skyAt(y: number): Rgb {
    const v = Math.min(1, Math.max(0, y / SHORE));
    return mix3(mix3(HOUR.top, HOUR.mid, smooth(0, 0.72, v)), HOUR.low, smooth(0.3, 0.9, v) ** 2.3);
}
