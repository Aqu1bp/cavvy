// The wheel over the Simulator pane's screen, which the device sees as a finger's drag. Pure, as lib/simulator.ts is; apart
// from it, as only the pane needs it.

import type { Size } from "./simulator";

/**
 * A two-finger swipe on the pane, which the device sees as a finger: how large its turns have been (CSS pixels), and
 * whether the finger has lifted with the turns still coming (`coasting`).
 */
export interface WheelSwipe {
    peak: number;
    last: number;
    falls: number;
    coasting: boolean;
}

/** Turns getting smaller with none getting larger, and how far below the swipe's largest, that say the fingers have left the trackpad. */
const WHEEL_FALLS = 5;
const WHEEL_SLOWED_TO = 0.6;

export function wheelStart(size: number): WheelSwipe {
    return { peak: size, last: size, falls: 0, coasting: false };
}

/**
 * The swipe after a turn. Browsers don't say when the fingers leave the trackpad, and macOS keeps turning for seconds
 * after: the finger lifts at the screen's edge, where it can go no further, or as the turns die down. It's still moving
 * then, so the device sees a flick: a page turns, a list carries on. The turns left over move nothing.
 */
export function wheelTurn(s: WheelSwipe, size: number, atEdge: boolean): WheelSwipe {
    if (s.coasting) return { ...s, last: size };
    const falls = size > s.last ? 0 : size < s.last ? s.falls + 1 : s.falls;
    const peak = Math.max(s.peak, size);
    return { peak, last: size, falls, coasting: atEdge || (falls >= WHEEL_FALLS && size < peak * WHEEL_SLOWED_TO) };
}

/**
 * A mouse wheel's notch is one large turn on its own, and a finger that far at once is a fling (the device sends a list
 * dozens of rows away). The finger goes there slowing down as it gets near, in screens a second for each screen left:
 * a finger still moving as it lifts is a flick too, and the list goes further than the wheel.
 */
const WHEEL_PACE = 10;
const WHEEL_PACE_LEAST = 0.08;
const WHEEL_PACE_MOST = 3;
/** Less than this left to go once the finger has lifted at the edge is left out: a drag that short is a tap. */
const WHEEL_ROOM = 0.035;
/** Points a finger moves before the device takes it for a drag, and some: one lifted before is a tap on what's under it. */
const WHEEL_DRAG = 14;
/** Turns this far apart add up to a drag: a mouse's slow notches are a few pixels each. */
export const WHEEL_ADDS_MS = 600;
/** A turn this long after the last is on its own; closer, the turns are a series, a trackpad's, which come as they are. */
export const WHEEL_SERIES_MS = 20;
/** A turn moving the finger this far (a share of the screen) goes at the pace when it's on its own. */
export const WHEEL_JUMP = 0.03;

interface Point {
    x: number;
    y: number;
}

/** A point on the screen's edge for one past it. */
export const onScreen = (p: Point): Point => ({ x: Math.min(Math.max(p.x, 0), 1), y: Math.min(Math.max(p.y, 0), 1) });

/**
 * Where a finger going to `to` at the pace is after `ms`, at most there. `to` can be past the screen's edge: there the
 * finger lifts (`lifted`) and goes down again at `grip`, with the rest of the way to go, as a hand does on a long list.
 */
export function wheelPaced(from: Point, to: Point, ms: number, grip: Point): { at: Point; to: Point; lifted?: Point } {
    const left = Math.hypot(to.x - from.x, to.y - from.y);
    const step = (Math.min(Math.max(left * WHEEL_PACE, WHEEL_PACE_LEAST), WHEEL_PACE_MOST) * ms) / 1000;
    const at = left <= step ? to : { x: from.x + ((to.x - from.x) * step) / left, y: from.y + ((to.y - from.y) * step) / left };
    const edge = onScreen(at);
    if (edge.x === at.x && edge.y === at.y) return { at, to };
    const rest = { x: grip.x + to.x - edge.x, y: grip.y + to.y - edge.y };
    const end = onScreen(rest);
    if (Math.hypot(end.x - grip.x, end.y - grip.y) < WHEEL_ROOM) return { at: edge, to: edge };
    return { at: grip, to: rest, lifted: edge };
}

/**
 * How far a finger put down at `from` goes for the turns so far (`by`), the screen's edge at most, and whether that's a
 * drag on a screen of `size` points.
 */
export function wheelDrags(from: Point, by: Point, size: Size): { by: Point; drags: boolean } {
    const to = onScreen({ x: from.x - by.x, y: from.y - by.y });
    const gone = { x: from.x - to.x, y: from.y - to.y };
    return { by: gone, drags: Math.hypot(gone.x * size.width, gone.y * size.height) >= WHEEL_DRAG };
}

/** A turn much larger than the one before while coasting: the fingers are back, and this is a new swipe. */
export function wheelSwipesAgain(s: WheelSwipe, size: number): boolean {
    return s.coasting && size > s.last * 1.5 && size > s.last + 4;
}
