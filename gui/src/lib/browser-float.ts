// The size and place of the agent's screens floating over the conversation (FloatingBrowser.tsx, FloatingSimulator.tsx).
// Its width sets its size: the page keeps the agent's shape (1280×800), under the title bar and inside a thin frame; the
// device keeps its screen's, inside its bezel. `ratio` is the picture's height for its width.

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

/**
 * Where it is in its room, as a share of what the room leaves beside it: 0 is the left (the top), 1 the right (the
 * bottom). So it stays in its corner, or as far along, when the window or the view changes size.
 */
export interface FloatPlace {
    x: number;
    y: number;
}
/** At first: the top right, clear of what the reply is writing. */
export const FLOAT_PLACE: FloatPlace = { x: 1, y: 0 };

interface Box {
    left: number;
    top: number;
    width: number;
    height: number;
}

export const floatHeight = (width: number, r: FloatRoom, ratio: number): number => r.chromeH + (width - r.chromeW) * ratio;

/** Where it's drawn, from its room's top left. */
export function floatBox(place: FloatPlace, width: number, r: FloatRoom, ratio: number): Box {
    const height = floatHeight(width, r, ratio);
    return { left: place.x * Math.max(0, r.w - width), top: place.y * Math.max(0, r.h - height), width, height };
}

/** The place of a box moved there, held inside its room. With no room to move in on one side, it keeps its place on it. */
export function floatPlace(box: Box, r: FloatRoom, was: FloatPlace): FloatPlace {
    const share = (at: number, free: number, old: number) => (free < 1 ? old : Math.max(0, Math.min(1, at / free)));
    return { x: share(box.left, r.w - box.width, was.x), y: share(box.top, r.h - box.height, was.y) };
}

/** The edges and corners it's resized by, as on a compass. */
export type FloatEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
export const FLOAT_EDGES: FloatEdge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

/** The corner its handle is on: the one toward the room's middle, which has room to be pulled out. */
export const gripCorner = (place: FloatPlace): FloatEdge => `${place.y > 0.5 ? "n" : "s"}${place.x > 0.5 ? "w" : "e"}`;

/**
 * Its box while an edge is dragged, from `from`, by the pointer's travel since. A corner follows whichever way the
 * pointer went further out, as an edge would: the picture's shape is kept either way. The side across stays where it
 * was, and it grows no further than its room from there. An edge grows it the other way too: from the side it's nearest.
 */
export function resizeBox(from: Box, place: FloatPlace, edge: FloatEdge, dx: number, dy: number, r: FloatRoom, o: { ratio: number; most: number; min: number }): Box {
    const byX = edge.includes("e") ? dx : edge.includes("w") ? -dx : -Infinity;
    const byY = edge.includes("s") ? dy / o.ratio : edge.includes("n") ? -dy / o.ratio : -Infinity;
    const holdRight = edge.includes("w") || (!edge.includes("e") && place.x > 0.5);
    const holdBottom = edge.includes("n") || (!edge.includes("s") && place.y > 0.5);
    const right = from.left + from.width;
    const bottom = from.top + from.height;
    const room = { ...r, w: holdRight ? right : r.w - from.left, h: holdBottom ? bottom : r.h - from.top };
    const width = clampFloat(from.width + Math.max(byX, byY), floatMax(room, o.ratio, o.most), o.min);
    const height = floatHeight(width, r, o.ratio);
    return { width, height, left: holdRight ? right - width : from.left, top: holdBottom ? bottom - height : from.top };
}

/** The arrow keys on its resize handle, at `corner`: outward grows it, inward shrinks it. */
export function keyWidth(width: number, key: string, step = 40, corner: FloatEdge = "sw"): number | undefined {
    const way = { ArrowLeft: "w", ArrowRight: "e", ArrowUp: "n", ArrowDown: "s" }[key];
    return way ? width + (corner.includes(way) ? step : -step) : undefined;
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
