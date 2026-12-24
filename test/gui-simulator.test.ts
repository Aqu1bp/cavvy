// The Simulator pane's arithmetic (gui/src/lib/simulator.ts): where the screen is drawn, where a pointer lands on it,
// and what the pane says in place of the screen; and when the agent's use of it is news (gui/src/state/simulator.ts).
import { expect, test } from "bun:test";
import { cornerRadius, deviceDetail, paneNote, placeScreen, SCREEN_MARGIN, screenFraction, takenNote } from "../gui/src/lib/simulator";
import { wheelDrags, wheelPaced, wheelStart, wheelSwipesAgain, wheelTurn } from "../gui/src/lib/simulator-wheel";
import { adoptSimulatorState, setSimulatorShown, simulatorUnseen } from "../gui/src/state/simulator";
import type { SimulatorDevice, SimulatorState } from "../src/server/protocol";

const IPHONE: SimulatorDevice = { udid: "U", name: "iPhone 17", runtime: "iOS 27.0", state: "booted", kind: "iphone" };

test("the screen fits the pane with a margin, centered, and never past the device's size in points", () => {
    const r = placeScreen({ width: 400, height: 800 }, { width: 1206, height: 2622 }, 3);
    expect(r.height).toBeLessThanOrEqual(800 - 2 * SCREEN_MARGIN);
    expect(r.width / r.height).toBeCloseTo(1206 / 2622, 2);
    expect(r.x).toBe(Math.round((400 - r.width) / 2));
    // A large pane: 402×874 points, not blown up.
    expect(placeScreen({ width: 2000, height: 2000 }, { width: 1206, height: 2622 }, 3)).toMatchObject({ width: 402, height: 874 });
    expect(placeScreen({ width: 100, height: 100 }, { width: 0, height: 0 }, 3).width).toBe(0);
});

test("a pointer lands as a fraction of the screen; off it, nothing, unless clamped to the edge", () => {
    const at = { x: 10, y: 20, width: 200, height: 400 };
    expect(screenFraction({ x: 110, y: 220 }, at)).toEqual({ x: 0.5, y: 0.5 });
    expect(screenFraction({ x: 5, y: 220 }, at)).toBeUndefined();
    expect(screenFraction({ x: 500, y: 0 }, at, true)).toEqual({ x: 1, y: 0 });
});

test("the pane says what the device is doing when its screen isn't showing", () => {
    expect(paneNote({ status: "ready", devices: [IPHONE], device: IPHONE })).toBeUndefined();
    expect(paneNote({ status: "off", devices: [], device: { ...IPHONE, state: "shutdown" } })).toEqual({ title: "iPhone 17 is off", start: true });
    expect(paneNote({ status: "off", devices: [] })).toEqual({ title: "No simulators", detail: "Add one in Xcode." });
    expect(paneNote({ status: "booting", devices: [], device: IPHONE })).toMatchObject({ title: "Starting iPhone 17…", busy: true });
    expect(paneNote({ status: "error", devices: [], device: IPHONE, error: "SimulatorKit has changed" })).toMatchObject({ title: "Can't show iPhone 17", detail: "SimulatorKit has changed", retry: true });
    expect(paneNote(undefined)).toMatchObject({ busy: true });
});

test("the device menu says which run; iPads are drawn less round than iPhones", () => {
    expect(deviceDetail(IPHONE)).toBe("iOS 27.0 · Running");
    expect(deviceDetail({ ...IPHONE, state: "shutdown" })).toBe("iOS 27.0");
    expect(cornerRadius("ipad", 400)).toBeLessThan(cornerRadius("iphone", 400));
});

test("the agent's use is told (a dot on the tab) when it's new, also in a session the window hadn't loaded", () => {
    const ready = (agentAt?: number): SimulatorState => ({ status: "ready", device: IPHONE, devices: [IPHONE], ...(agentAt ? { agentAt } : {}) });
    // Not loaded before: used just now is news, used long ago isn't.
    adoptSimulatorState("fresh", ready(Date.now()));
    expect(simulatorUnseen("fresh")).toBe(true);
    adoptSimulatorState("stale", ready(Date.now() - 60_000));
    expect(simulatorUnseen("stale")).toBe(false);
    // Loaded: any use since is news, until the pane shows.
    adoptSimulatorState("known", ready(1));
    adoptSimulatorState("known", ready(2));
    expect(simulatorUnseen("known")).toBe(true);
    setSimulatorShown("known", true);
    expect(simulatorUnseen("known")).toBe(false);
    setSimulatorShown("known", false);
});

test("what another app took of the device's input is named: all of it is its input", () => {
    expect(takenNote(undefined)).toBeUndefined();
    expect(takenNote([])).toBeUndefined();
    expect(takenNote(["keyboard"])).toBe("Another app took this device's keyboard");
    expect(takenNote(["touch", "buttons"])).toBe("Another app took this device's touch screen and buttons");
    expect(takenNote(["touch", "keyboard", "buttons"])).toBe("Another app took this device's input");
    // Taken over, and what it took couldn't be read: it may have it.
    expect(takenNote(undefined, true)).toBe("Another app may have this device's input");
    expect(takenNote(["keyboard"], true)).toBe("Another app took this device's keyboard");
});

test("a wheel's notch moves the finger at a pace, slower as it gets near, and stops where it was going", () => {
    const grip = { x: 0.5, y: 0.5 };
    const to = { x: 0.5, y: 0.4 };
    const steps = [grip];
    while (steps.at(-1)!.y !== to.y && steps.length < 100) steps.push(wheelPaced(steps.at(-1)!, to, 16, grip).at);
    const moved = steps.slice(1).map((p, i) => steps[i]!.y - p.y);
    expect(moved[0]).toBeCloseTo(0.016, 5);
    expect(moved.every((m, i) => m > 0 && (!i || m <= moved[i - 1]! + 1e-9))).toBe(true);
    expect(moved.at(-2)!).toBeLessThan(0.002);
    // In half a second, and never faster than a hand.
    expect(steps.length).toBeLessThan(32);
    expect(wheelPaced(grip, { x: 0.5, y: -4 }, 100, grip).at.y).toBeCloseTo(0.2, 5);
});

test("turns too small for a drag, or with no room for one, put no finger down", () => {
    const phone = { width: 402, height: 874 };
    const at = { x: 0.5, y: 0.5 };
    expect(wheelDrags(at, { x: 0, y: 4 / 874 }, phone).drags).toBe(false);
    expect(wheelDrags(at, { x: 0, y: 15 / 874 }, phone).drags).toBe(true);
    expect(wheelDrags(at, { x: -15 / 402, y: 0 }, phone).drags).toBe(true);
    // Over the bar at the bottom, turning up: and what had no room isn't owed when the wheel turns back.
    expect(wheelDrags({ x: 0.5, y: 0.995 }, { x: 0, y: -0.2 }, phone).by.y).toBeCloseTo(-0.005, 5);
    expect(wheelDrags({ x: 0.5, y: 0.995 }, { x: 0, y: -0.2 }, phone).drags).toBe(false);
});

test("many notches take the finger over the screen again and again, all the way", () => {
    const grip = { x: 0.5, y: 0.7 };
    let at = grip;
    let to = { x: 0.5, y: 0.7 - 2.5 };
    let gone = 0;
    let lifts = 0;
    for (let i = 0; i < 1000 && at.y !== to.y; i++) {
        const next = wheelPaced(at, to, 16, grip);
        gone += at.y - (next.lifted ?? next.at).y;
        if (next.lifted) lifts++;
        ({ at, to } = next);
        expect(at.y).toBeGreaterThanOrEqual(0);
    }
    expect(gone).toBeCloseTo(2.5, 5);
    expect(lifts).toBe(3);
    // The last bit of the way isn't worth another finger: a drag that short is a tap.
    for (const rest of [-0.02, -3e-17]) expect(wheelPaced({ x: 0.5, y: 0.01 }, { x: 0.5, y: rest }, 100, grip)).toEqual({ at: { x: 0.5, y: 0 }, to: { x: 0.5, y: 0 } });
    // With no room to go from where the pointer is, it stops at the edge.
    expect(wheelPaced({ x: 0.5, y: 0.01 }, { x: 0.5, y: -1 }, 100, { x: 0.5, y: 0.01 })).toEqual({ at: { x: 0.5, y: 0 }, to: { x: 0.5, y: 0 } });
});

const wheelRun = (sizes: number[], atEdge = -1) => {
    let s = wheelStart(sizes[0]!);
    let lifted = -1;
    sizes.slice(1).forEach((size, i) => {
        s = wheelTurn(s, size, i + 1 === atEdge);
        if (s.coasting && lifted < 0) lifted = i + 1;
    });
    return { s, lifted };
};

test("a finger reaching the screen's edge lifts", () => {
    expect(wheelRun([10, 12, 14, 16], 2).lifted).toBe(2);
});

test("turns dying down lift the finger, while it's still moving", () => {
    const { lifted } = wheelRun([20, 40, 37, 34, 31, 28, 25, 22, 20, 18, 16]);
    expect(lifted).toBe(7);
});

test("fingers moving on, at any steady pace, keep the finger down", () => {
    expect(wheelRun([30, 30, 30, 30, 30, 30, 30, 30, 30]).lifted).toBe(-1);
    // Slowed well below the swipe's fastest, and then steady.
    expect(wheelRun([40, 10, 10, 10, 10, 10, 10, 10, 10, 10]).lifted).toBe(-1);
    // Uneven, as fingers are: never five turns in a row.
    expect(wheelRun([40, 20, 18, 16, 19, 17, 15, 18, 16, 14, 17]).lifted).toBe(-1);
});

test("once lifted it stays lifted, whatever the turns, until a new swipe", () => {
    const { s } = wheelRun([20, 40, 37, 34, 31, 28, 25, 22, 20]);
    expect(s.coasting).toBe(true);
    expect(wheelTurn(s, 1, false).coasting).toBe(true);
});

test("a turn much larger than the last, while coasting, is a new swipe", () => {
    const coast = { ...wheelStart(40), coasting: true, last: 6 };
    expect(wheelSwipesAgain(coast, 5)).toBe(false);
    expect(wheelSwipesAgain(coast, 8)).toBe(false);
    expect(wheelSwipesAgain(coast, 12)).toBe(true);
    expect(wheelSwipesAgain({ ...coast, coasting: false }, 12)).toBe(false);
    // The last turns of a coast are small: going from 1 to 2 isn't fingers coming back.
    expect(wheelSwipesAgain({ ...coast, last: 1 }, 2)).toBe(false);
});
