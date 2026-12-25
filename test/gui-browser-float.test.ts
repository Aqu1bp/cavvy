// The floating browser's size (gui/src/lib/browser-float.ts): how far it can grow, and how a drag or a key resizes it.

import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import type { Turn } from "../src/server/protocol";
import { latestScreen, workTurns } from "../gui/src/lib/agent-screen";
import { clampFloat, deviceLong, deviceWidth, floatBox, floatFront, floatHeight, floatHost, floatMax, floatPlace, floatShown, gripCorner, keyWidth, resizeBox, FLOAT_MIN, FLOAT_PLACE, PAGE_MOST, PAGE_RATIO } from "../gui/src/lib/browser-float";

const state = { there: true, closed: false, elsewhere: false, kept: false, busy: false, lingering: false, hovered: false, usedThisTurn: true };

test("untouched, it shows while the turn runs and a moment after, and stays while the pointer is on it", () => {
    expect(floatShown({ ...state, busy: true })).toBe(true);
    expect(floatShown({ ...state, lingering: true })).toBe(true);
    expect(floatShown({ ...state, hovered: true })).toBe(true);
    expect(floatShown(state)).toBe(false);
    // Not for a page from an earlier turn.
    expect(floatShown({ ...state, busy: true, usedThisTurn: false })).toBe(false);
});

test("once used, it stays past the turn (and the next, browser or not), until it's closed or the page shows elsewhere", () => {
    expect(floatShown({ ...state, kept: true })).toBe(true);
    expect(floatShown({ ...state, kept: true, busy: true, usedThisTurn: false })).toBe(true);
    expect(floatShown({ ...state, kept: true, closed: true })).toBe(false);
    expect(floatShown({ ...state, kept: true, elsewhere: true })).toBe(false);
    expect(floatShown({ ...state, kept: true, there: false })).toBe(false);
});

test("one shows at a time: the one the agent used last, unless the pointer is on the other", () => {
    expect(floatFront({ browser: true, simulator: true, latest: "simulator" })).toBe("simulator");
    expect(floatFront({ browser: true, simulator: true, latest: "browser" })).toBe("browser");
    expect(floatFront({ browser: true, simulator: true, latest: "simulator", hovered: "browser" })).toBe("browser");
    expect(floatFront({ browser: false, simulator: true, latest: "browser" })).toBe("simulator");
    expect(floatFront({ browser: false, simulator: false, latest: "browser" })).toBeUndefined();
});

test("a device keeps its size turned on its side: its long side is what's kept", () => {
    const upright = 2622 / 1206;
    expect(deviceWidth(380, upright)).toBeCloseTo(380 / upright);
    expect(deviceWidth(380, 1 / upright)).toBe(380);
    expect(deviceLong(deviceWidth(380, upright), upright)).toBeCloseTo(380);
    // Upright, it grows as its bottom edge goes down, by its own shape.
    const r = { w: 1000, h: 900, chromeW: 10, chromeH: 10 };
    expect(resizeBox(floatBox(FLOAT_PLACE, 175, r, upright), FLOAT_PLACE, "s", 0, 100, r, { ratio: upright, most: 402, min: 100 }).width).toBe(Math.round(175 + 100 / upright));
});

const room = { w: 900, h: 700, chromeW: 10, chromeH: 39 };

test("it grows only as far as its room: the stage's width, clear of the composer, and the agent's page at its own size", () => {
    // Its height is the chrome's and the page's (which keeps its shape).
    expect(floatMax({ ...room, h: 400 })).toBeCloseTo(10 + (400 - 39) / PAGE_RATIO);
    expect(floatMax({ ...room, h: 2000 })).toBe(900);
    expect(floatMax({ w: 3000, h: 3000, chromeW: 10, chromeH: 39 })).toBe(1290);
});

test("a width is kept within its bounds, and never under the least even where the room is smaller", () => {
    expect(clampFloat(500.4, 900)).toBe(500);
    expect(clampFloat(1200, 900)).toBe(900);
    expect(clampFloat(100, 900)).toBe(FLOAT_MIN);
    expect(clampFloat(500, 200)).toBe(FLOAT_MIN);
});

test("the screen the agent used last stays the one shown when a call on it fails, not when it's refused", () => {
    const turn = (...calls: [name: string, status: string][]) => ({ startedAt: 1, blocks: calls.map(([name, status]) => ({ t: "tool", name, status, startedAt: 2 })) }) as unknown as Turn;
    expect(latestScreen([turn(["SimulatorAct", "running"])])).toBe("simulator");
    expect(latestScreen([turn(["SimulatorAct", "error"])])).toBe("simulator");
    expect(latestScreen([turn(["BrowserNavigate", "ok"], ["SimulatorAct", "error"])])).toBe("simulator");
    expect(latestScreen([turn(["SimulatorAct", "ok"], ["BrowserAct", "error"])])).toBe("browser");
    expect(latestScreen([turn(["SimulatorAct", "denied"])])).toBeUndefined();
    expect(latestScreen([turn(["BrowserNavigate", "ok"], ["SimulatorAct", "awaiting"])])).toBe("browser");
});

test("a message steered in carries the work on; a new turn starts with no screen", () => {
    const call = (name: string, status = "ok", action?: string) => ({ t: "tool", name, status, startedAt: 20, input: { action } });
    const turns = (...all: [steered: boolean, startedAt: number, ...blocks: ReturnType<typeof call>[]][]) => all.map(([steered, startedAt, ...blocks]) => ({ startedAt, prompt: { text: "", steered }, blocks })) as unknown as Turn[];
    expect(latestScreen(turns([false, 10, call("BrowserAct")], [true, 30]))).toBe("browser");
    expect(latestScreen(turns([false, 10, call("BrowserAct")], [false, 30]))).toBeUndefined();
    expect(workTurns(turns([false, 1], [false, 10], [true, 30], [true, 40])).map((t) => t.startedAt)).toEqual([10, 30, 40]);
    // A device being started isn't the session's yet.
    for (const status of ["running", "error"]) expect(latestScreen(turns([false, 10, call("SimulatorControl", status, "boot")]))).toBeUndefined();
    expect(latestScreen(turns([false, 10, call("SimulatorControl", "ok", "boot")]))).toBe("simulator");
    // Nor is it for a call made along with it, which waits.
    for (const status of ["awaiting", "running"]) expect(latestScreen(turns([false, 10, call("BrowserAct"), call("SimulatorControl", status, "boot"), call("SimulatorSnapshot", "running")]))).toBe("browser");
    expect(latestScreen(turns([false, 10, call("SimulatorControl", "running", "boot")], [true, 30, call("SimulatorSnapshot", "running")]))).toBeUndefined();
    expect(latestScreen(turns([false, 10, call("SimulatorControl", "ok", "boot"), call("SimulatorSnapshot", "running")]))).toBe("simulator");
    // A sub-agent's use, told by the time alone.
    expect(latestScreen(turns([false, 10]), undefined, 15)).toBe("browser");
    expect(latestScreen(turns([false, 10]), 15)).toBe("simulator");
    expect(latestScreen(turns([false, 10]), 5, 5)).toBeUndefined();
    expect(latestScreen(turns([false, 10, call("SimulatorAct")]), 21, 25)).toBe("browser");
    expect(latestScreen(turns([false, 10, call("SimulatorAct")]), 21, 15)).toBe("simulator");
});

/** A page's card in a room 1000×700, in from each side by the margins the room leaves out. */
const stage = { w: 1000, h: 700, chromeW: 10, chromeH: 40 };
const page = { ratio: PAGE_RATIO, most: PAGE_MOST, min: FLOAT_MIN };

test("moved, it stays where it was let go, inside its room, and in its corner when the window or its size changes", () => {
    const box = floatBox(FLOAT_PLACE, 400, stage, PAGE_RATIO);
    expect(box).toEqual({ left: 600, top: 0, width: 400, height: floatHeight(400, stage, PAGE_RATIO) });
    const moved = floatPlace({ ...box, left: 150, top: 200 }, stage, FLOAT_PLACE);
    expect(floatBox(moved, 400, stage, PAGE_RATIO).left).toBeCloseTo(150);
    expect(floatBox(moved, 400, stage, PAGE_RATIO).top).toBeCloseTo(200);
    // Let go past the bottom left: in that corner, and still there in a smaller window.
    const corner = floatPlace({ ...box, left: -80, top: 900 }, stage, FLOAT_PLACE);
    expect(corner).toEqual({ x: 0, y: 1 });
    const small = { ...stage, w: 500, h: 400 };
    expect(floatBox(corner, 300, small, PAGE_RATIO)).toMatchObject({ left: 0, top: 400 - floatHeight(300, small, PAGE_RATIO) });
    // As wide as its room, it has no side to be on: it keeps the one it had.
    expect(floatPlace({ ...box, left: 0, width: 1000 }, stage, { x: 1, y: 0 }).x).toBe(1);
});

test("resizing: an edge follows the pointer and the side across it stays, inside its room", () => {
    const from = floatBox(FLOAT_PLACE, 400, stage, PAGE_RATIO);
    const by = (edge: Parameters<typeof resizeBox>[2], dx: number, dy: number, start = from, place = FLOAT_PLACE) => resizeBox(start, place, edge, dx, dy, stage, page);
    expect(by("w", -100, 0)).toMatchObject({ width: 500, left: 500, top: 0 });
    expect(by("w", 0, 300).width).toBe(400);
    expect(by("s", -50, 100).width).toBe(400 + 100 / PAGE_RATIO);
    // The corner follows whichever way the pointer went further out; back toward the top right, it shrinks.
    expect(by("sw", -100, 10).width).toBe(500);
    expect(by("sw", -10, 100).width).toBe(400 + 100 / PAGE_RATIO);
    expect(by("sw", 60, -20).width).toBe(400 - 20 / PAGE_RATIO);
    // Against the right of its room, its right edge has nowhere to go.
    expect(by("e", 200, 0)).toMatchObject({ width: 400, left: 600 });
    // In the middle, each corner holds the one across from it.
    const middle = floatBox({ x: 0.5, y: 0.5 }, 400, stage, PAGE_RATIO);
    const nw = by("nw", -80, 0, middle, { x: 0.5, y: 0.5 });
    expect([nw.width, nw.left + nw.width, nw.top + nw.height]).toEqual([480, middle.left + 400, middle.top + middle.height]);
    expect(by("se", 80, 0, middle, { x: 0.5, y: 0.5 })).toMatchObject({ width: 480, left: middle.left, top: middle.top });
    // No further than its room from there.
    const wide = by("se", 2000, 0, middle, { x: 0.5, y: 0.5 });
    expect(wide.top + wide.height).toBeLessThanOrEqual(stage.h + 1);
    expect(wide.left + wide.width).toBeLessThanOrEqual(stage.w + 1);
});

test("its handle is on the corner toward the room's middle, and the arrow keys there grow it outward", () => {
    expect([gripCorner({ x: 1, y: 0 }), gripCorner({ x: 0, y: 0 }), gripCorner({ x: 1, y: 1 }), gripCorner({ x: 0, y: 1 })]).toEqual(["sw", "se", "nw", "ne"]);
    expect(["ArrowLeft", "ArrowDown", "ArrowRight", "ArrowUp"].map((k) => keyWidth(400, k))).toEqual([440, 440, 360, 360]);
    expect(["ArrowRight", "ArrowUp", "ArrowLeft", "ArrowDown"].map((k) => keyWidth(400, k, 20, "ne"))).toEqual([420, 420, 380, 380]);
    expect(keyWidth(400, "Enter")).toBeUndefined();
});

test("the bar names the page's host after its title, unless the title is the host", () => {
    expect(floatHost("http://127.0.0.1:4173/status", "Acme status")).toBe("127.0.0.1:4173");
    expect(floatHost("https://example.com/", "example.com")).toBeUndefined();
    expect(floatHost("about:blank", "New tab")).toBeUndefined();
});

test("the page fills the card under its title, its foot rounded as the card's, so the card's edge is the only one at its corners", () => {
    const css = readFileSync(new URL("../gui/src/styles/browser.css", import.meta.url), "utf8");
    expect(css).toContain(".br-host-tab.shown.fit {\n    pointer-events: none;\n    border-radius: 0 0 var(--br-float-r) var(--br-float-r);");
    expect(css).toMatch(/\.br-float-card \{[^}]*border-radius: var\(--br-float-r\);[^}]*overflow: hidden;/);
});
