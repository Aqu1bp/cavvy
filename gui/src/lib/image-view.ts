// How the image viewer (components/ImageViewer.tsx) sizes an image: fitted
// into most of the window and never past its own size, so a small image stays
// crisp at 1× and a tall screenshot fits by its height. Also where 1:1 scrolls
// to, the move it opens with, when the arrow keys step, and an image's size
// read from its header, so the box is right from the first frame, before the
// image is decoded.

import { imageSize as headerSize } from "../../../src/util/image-header";

export type Size = { width: number; height: number };
export type Rect = Size & { left: number; top: number };

/** The share of the window an image may fill. */
const SHARE = { width: 0.92, height: 0.88 };

/** The box an image is fitted into, for a window this size. */
export function viewBox(win: Size): Size {
    return { width: Math.floor(win.width * SHARE.width), height: Math.floor(win.height * SHARE.height) };
}

const sized = (s: Size) => s.width > 0 && s.height > 0;

/** How much the image is scaled to fit the box: 1 at most, so it's never upscaled; 0 when either has no size. */
export function fitScale(natural: Size, box: Size): number {
    if (!sized(natural) || !sized(box)) return 0;
    return Math.min(1, box.width / natural.width, box.height / natural.height);
}

/** The image's size fitted into the box, in whole pixels (at least 1 each way); 0×0 when it can't be. */
export function fitSize(natural: Size, box: Size): Size {
    const scale = fitScale(natural, box);
    if (!scale) return { width: 0, height: 0 };
    return { width: Math.max(1, Math.round(natural.width * scale)), height: Math.max(1, Math.round(natural.height * scale)) };
}

/** Scaled down to fit: a click shows it at 1:1. */
export function canZoom(natural: Size, box: Size): boolean {
    const scale = fitScale(natural, box);
    return scale > 0 && scale < 1;
}

/**
 * Where the view scrolls to when the fitted image is shown at 1:1, so the
 * point that was clicked stays under the cursor. `at`: the click in the fitted
 * image; `cursor`: the click in the view. A side no larger than the view
 * isn't scrolled (it's centred).
 */
export function zoomScroll(at: { x: number; y: number }, cursor: { x: number; y: number }, fitted: Size, natural: Size, view: Size): { left: number; top: number } {
    const axis = (a: number, c: number, f: number, n: number, v: number) => {
        if (n <= v || f <= 0) return 0;
        return Math.round(Math.min(n - v, Math.max(0, (a / f) * n - c)));
    };
    return { left: axis(at.x, cursor.x, fitted.width, natural.width, view.width), top: axis(at.y, cursor.y, fitted.height, natural.height, view.height) };
}

/**
 * The transform that puts the image, laid out at `to`, over the thumbnail it
 * was opened from at `from` (the first frame of its opening move): centred on
 * it, and scaled to cover it, as the tile's `object-fit: cover` shows it.
 */
export function flipFrom(from: Rect, to: Rect): { x: number; y: number; scale: number } {
    if (!sized(to) || !sized(from)) return { x: 0, y: 0, scale: 1 };
    return {
        x: from.left + from.width / 2 - (to.left + to.width / 2),
        y: from.top + from.height / 2 - (to.top + to.height / 2),
        scale: Math.max(from.width / to.width, from.height / to.height),
    };
}

/** Which way ← or → steps (0 for neither): only when the viewer is the dialog on top (not under the palette) and nothing's being typed in. */
export function stepKey(key: string, typing: boolean, onTop: boolean): -1 | 0 | 1 {
    if (typing || !onTop) return 0;
    return key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : 0;
}

/** A decoded image can change this initial size, for instance after EXIF rotation. */
export function imageSize(b: Uint8Array): Size | undefined {
    const size = headerSize(b);
    return size && size.width > 0 && size.height > 0 ? size : undefined;
}
