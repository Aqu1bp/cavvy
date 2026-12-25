// Where the desktop app's window opens (desktop-electron/src/window-state.ts): where it was, if a display still
// shows it; otherwise at its size, centred.
import { expect, test } from "bun:test";
import { broughtBack, DEFAULT_SIZE, groundColor, letsThrough, MIN_SIZE, restorable, seeThroughAtOpen } from "../desktop-electron/src/window-state";

const laptop = { x: 0, y: 25, width: 1512, height: 920 };
const external = { x: 1512, y: 0, width: 2560, height: 1415 };

test("nothing saved, or not a state: the default size, centred", () => {
    expect(restorable(undefined, [laptop])).toEqual({ ...DEFAULT_SIZE });
    expect(restorable("junk", [laptop])).toEqual({ ...DEFAULT_SIZE });
    expect(restorable({ width: "wide", x: null }, [laptop])).toEqual({ ...DEFAULT_SIZE });
});

test("where it was, on a display that's there", () => {
    expect(restorable({ x: 1700, y: 100, width: 1400, height: 900, maximized: true }, [laptop, external])).toEqual({ x: 1700, y: 100, width: 1400, height: 900, maximized: true });
});

test("on a display that's gone, or with its top strip off every display: centred, at its size", () => {
    expect(restorable({ x: 1700, y: 100, width: 1400, height: 900 }, [laptop])).toEqual({ width: 1400, height: 900 });
    // Only its bottom edge shows: the strip it's dragged by doesn't.
    expect(restorable({ x: 100, y: -880, width: 1200, height: 900 }, [laptop])).toEqual({ width: 1200, height: 900 });
});

test("a size it can't open at is brought within the window's minimum and the largest display", () => {
    expect(restorable({ width: 100, height: 100 }, [laptop])).toEqual({ ...MIN_SIZE });
    expect(restorable({ width: 9000, height: 9000 }, [laptop, external])).toEqual({ width: 2560, height: 1415 });
});

test("a window with no place of its own that comes up off the screen, in part or whole, goes to the middle of the first display", () => {
    const at = { x: 76, y: 51, ...DEFAULT_SIZE };
    const mac = { x: 0, y: 33, width: 1512, height: 949 };
    expect(broughtBack(at, [mac])).toBeUndefined();
    expect(broughtBack({ ...at, y: 950 }, [mac])).toEqual({ x: 76, y: 68, ...DEFAULT_SIZE });
    expect(broughtBack({ ...at, x: 1047 }, [mac])).toEqual({ x: 76, y: 68, ...DEFAULT_SIZE });
    // All on the other display is fine; a display it's too big for has it at that size.
    expect(broughtBack({ ...at, x: 1600 }, [mac, { x: 1512, y: 0, width: 2560, height: 1415 }])).toBeUndefined();
    expect(broughtBack(at, [{ x: 0, y: 25, width: 1280, height: 775 }])).toEqual({ x: 0, y: 25, width: 1280, height: 775 });
});

test("see-through only where the desktop shows: not a first window, nor one whose page said it's covered", () => {
    expect(seeThroughAtOpen(undefined)).toBe(false);
    expect(seeThroughAtOpen("junk")).toBe(false);
    expect(seeThroughAtOpen({ width: 1400, height: 900, seeThrough: false })).toBe(false);
    expect(seeThroughAtOpen({ width: 1400, height: 900, seeThrough: true })).toBe(true);
    // Saved by a version that didn't say: as it was then, so Glass doesn't go missing with the update.
    expect(seeThroughAtOpen({ width: 1400, height: 900 })).toBe(true);
});

test("the window's own colour is one the page can have: a hex or rgb colour", () => {
    expect(groundColor(" #121110 ")).toBe("#121110");
    expect(groundColor("rgba(18, 17, 16, 1)")).toBe("rgba(18, 17, 16, 1)");
    for (const v of ["", "transparent", "url(x)", "#12", 7, undefined]) expect(groundColor(v)).toBeUndefined();
});

test("the desktop shows through a colour that isn't opaque", () => {
    for (const c of ["rgba(18, 17, 16, 0.8)", "rgba(239, 238, 235, 94%)", "rgba(0,0,0,0)", "rgb(18 17 16 / 0.8)", "#121110cc", "#111c", "transparent"]) expect(letsThrough(c)).toBe(true);
    for (const c of ["#121110", "rgb(18, 17, 16)", "rgba(18, 17, 16, 1)", "rgba(18, 17, 16, 100%)", "rgb(18 17 16 / 1)", "#121110ff", "#111", ""]) expect(letsThrough(c)).toBe(false);
});
