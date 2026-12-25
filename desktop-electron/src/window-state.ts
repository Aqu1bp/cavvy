// Where the window was, kept between launches (as the Tauri shell's window-state plugin kept it): its size and place,
// and whether it was maximized or full screen. A place no display shows any more (a screen unplugged) isn't used: the
// window opens at its size, centred. No Electron here, so it's tested on its own (test/electron-window-state.test.ts).

export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface WindowState {
    /** Undefined: centred. */
    x?: number;
    y?: number;
    width: number;
    height: number;
    maximized?: boolean;
    fullscreen?: boolean;
    /** Whether the desktop shows through the page (Settings → Window: Glass, Tinted), as it last said (seeThroughAtOpen). */
    seeThrough?: boolean;
    /** The colour the page is on (groundColor): the next window's, until its page is there. */
    ground?: string;
}

export const DEFAULT_SIZE = { width: 1360, height: 880 };
export const MIN_SIZE = { width: 720, height: 480 };
/** How much of the window's top strip (where it's dragged from) a display must show for the place to be kept. */
const GRIP = { width: 120, height: 30 };

/**
 * Whether the window has to be made see-through, which it can't become later. Only where the desktop shows through it:
 * macOS blends all of a see-through window with what's behind it each time any of it changes, even under a page that
 * covers it (measured on an M5, a reply streaming: the GPU busy 317 ms a second, 152 with an opaque one; waiting, 143
 * and 41). A state from before this was kept doesn't say: see-through as it was then, until the page has said.
 */
export function seeThroughAtOpen(saved: unknown): boolean {
    if (!saved || typeof saved !== "object") return false;
    return (saved as Record<string, unknown>).seeThrough !== false;
}

/** Whether a page on this colour lets through what's behind the window: as the stylesheet has it built (#rrggbbaa), or a theme (rgba()). */
export function letsThrough(color: string): boolean {
    const c = color.trim().toLowerCase();
    const hex = /^#(?:[0-9a-f]{3}([0-9a-f])|[0-9a-f]{6}([0-9a-f]{2}))$/.exec(c);
    if (hex) return !/^f+$/.test(hex[1] ?? hex[2]!);
    const alpha = /^rgba?\([^)]*[,/]\s*([\d.]+)(%?)\s*\)$/.exec(c);
    // Without a slash, only a fourth number is the alpha.
    if (alpha && (c.includes("/") || c.split(",").length === 4)) return Number(alpha[1]) < (alpha[2] ? 100 : 1);
    return c === "transparent";
}

/** A colour the page says its ground has, as setBackgroundColor takes it; undefined for anything else. */
export function groundColor(v: unknown): string | undefined {
    const s = typeof v === "string" ? v.trim() : "";
    return /^(#[0-9a-f]{6}|rgba?\([\d.,% ]{5,40}\))$/i.test(s) ? s : undefined;
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A saved state as this window can open with on these displays' work areas; the default size, centred, for anything else. */
export function restorable(saved: unknown, displays: readonly Rect[]): WindowState {
    const s = (saved && typeof saved === "object" ? saved : {}) as Record<string, unknown>;
    // No bigger than the largest display, no smaller than the window allows.
    const maxW = Math.max(MIN_SIZE.width, ...displays.map((d) => d.width));
    const maxH = Math.max(MIN_SIZE.height, ...displays.map((d) => d.height));
    const width = num(s.width) ? Math.round(Math.min(maxW, Math.max(MIN_SIZE.width, s.width))) : DEFAULT_SIZE.width;
    const height = num(s.height) ? Math.round(Math.min(maxH, Math.max(MIN_SIZE.height, s.height))) : DEFAULT_SIZE.height;
    const state: WindowState = { width, height, ...(s.maximized === true ? { maximized: true } : {}), ...(s.fullscreen === true ? { fullscreen: true } : {}) };
    if (!num(s.x) || !num(s.y)) return state;
    const x = Math.round(s.x);
    const y = Math.round(s.y);
    const grip: Rect = { x, y, width, height: GRIP.height };
    const seen = displays.some((d) => overlap(grip, d).width >= Math.min(GRIP.width, width) && overlap(grip, d).height >= GRIP.height);
    return seen ? { ...state, x, y } : state;
}

/** Where a window with no place of its own goes when it isn't all on one display: the middle of the first, no bigger than it. Undefined: it's fine where it is. */
export function broughtBack(at: Rect, displays: readonly Rect[]): Rect | undefined {
    const main = displays[0];
    if (!main || displays.some((d) => overlap(at, d).width >= at.width && overlap(at, d).height >= at.height)) return undefined;
    const width = Math.min(at.width, main.width);
    const height = Math.min(at.height, main.height);
    return { x: main.x + Math.round((main.width - width) / 2), y: main.y + Math.round((main.height - height) / 2), width, height };
}

function overlap(a: Rect, b: Rect): { width: number; height: number } {
    return {
        width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)),
        height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)),
    };
}
