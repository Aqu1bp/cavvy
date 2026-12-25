// The size of the agent's screens floating over the conversation (FloatingBrowser.tsx, FloatingSimulator.tsx). Each is
// pinned at its top right, and its width sets the rest: the page keeps the agent's shape (1280×800), under the title bar
// and inside a thin frame; the device keeps its screen's, inside its bezel. `ratio` is the picture's height for its width.

/** The page's height for its width. */
export const PAGE_RATIO = 800 / 1280;
export const FLOAT_DEFAULT = 400;
export const FLOAT_MIN = 260;
/** The agent's page width: wider, the page would be drawn larger than it is. */
export const PAGE_MOST = 1280;

/**
 * The room it has: the stage's width less its margins, and the height from its top to the composer's dock less a
 * margin. `chromeW` and `chromeH`: what isn't the page (the frame, and the title bar).
 */
export interface FloatRoom {
    w: number;
    h: number;
    chromeW: number;
    chromeH: number;
}

/** The widest it can be: inside its room (so clear of the composer), and its picture no wider than what it shows (`most`). */
export function floatMax(r: FloatRoom, ratio = PAGE_RATIO, most = PAGE_MOST): number {
    return Math.min(r.w, r.chromeW + (r.h - r.chromeH) / ratio, r.chromeW + most);
}

/** A width it takes: at most `max`, and at least `min` even where the room is smaller. */
export function clampFloat(width: number, max: number, min = FLOAT_MIN): number {
    return Math.round(Math.max(min, Math.min(width, max)));
}

/** The device's long side, as it's first shown and at least: its size is kept as that, the same turned on its side. */
export const DEVICE_DEFAULT = 380;
export const DEVICE_MIN = 220;
/** How wide a screen of this ratio is for its long side, and the other way around. */
export const deviceWidth = (long: number, ratio: number): number => long / Math.max(ratio, 1);
export const deviceLong = (width: number, ratio: number): number => width * Math.max(ratio, 1);

/** The edges it's resized by: the free ones (the left, the bottom, and the corner between). */
export type FloatEdge = "left" | "bottom" | "corner";

/**
 * Its width while an edge is dragged, from `from` wide, by the pointer's travel since. The corner follows whichever way
 * the pointer went further out, as an edge would: the page's shape is kept either way.
 */
export function dragWidth(from: number, edge: FloatEdge, dx: number, dy: number, ratio = PAGE_RATIO): number {
    const byX = from - dx;
    const byY = from + dy / ratio;
    return edge === "left" ? byX : edge === "bottom" ? byY : Math.max(byX, byY);
}

/** The arrow keys on its resize handle: left and down grow it, right and up shrink it. */
export function keyWidth(width: number, key: string, step = 40): number | undefined {
    if (key === "ArrowLeft" || key === "ArrowDown") return width + step;
    if (key === "ArrowRight" || key === "ArrowUp") return width - step;
    return undefined;
}

/**
 * Whether it shows. Not when there's nothing to show (`there`: the agent's own tab, a device that runs), it was closed,
 * or it shows elsewhere (the side panel, Settings over the conversation). Then, once the person has used it (`kept`),
 * until they close it; otherwise while the agent's turn runs, a moment after (`lingering`) and while the pointer is on
 * it, if the agent used it in this turn.
 */
export function floatShown(o: { there: boolean; closed: boolean; elsewhere: boolean; kept: boolean; busy: boolean; lingering: boolean; hovered: boolean; usedThisTurn: boolean }): boolean {
    if (!o.there || o.closed || o.elsewhere) return false;
    return o.kept || ((o.busy || o.lingering || o.hovered) && o.usedThisTurn);
}

/** Its host, shown after the page's title (not when the title is the host). */
export function floatHost(url: string, title: string): string | undefined {
    try {
        const host = new URL(url).host;
        return host && host !== title ? host : undefined;
    } catch {
        return undefined;
    }
}

/** The one that shows when both would: the one under the pointer stays, otherwise the one the agent used last. */
export function floatFront(o: { browser: boolean; simulator: boolean; hovered?: "browser" | "simulator"; latest?: "browser" | "simulator" }): "browser" | "simulator" | undefined {
    if (o.browser && o.simulator) return o.hovered ?? o.latest ?? "browser";
    return o.browser ? "browser" : o.simulator ? "simulator" : undefined;
}
