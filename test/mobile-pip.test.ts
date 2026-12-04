import { describe, expect, test } from "bun:test";
import type { Turn } from "../src/server/protocol";
import { agentPane, cornerAt, fitWidth, MARGIN, nearestCorner, pipShown } from "../mobile/src/panes/pip-rule";

const turn = (...names: string[]) => ({ id: "t", blocks: names.map((name, i) => ({ t: "tool", id: `b${i}`, name, input: {}, status: "ok" })) }) as unknown as Turn;
const on = { used: "browser" as const, busy: true, lingering: false, hiddenThisTurn: false, paneOpen: false, live: true };

describe("the floating view of the agent's browser or simulator", () => {
    test("follows the pane the agent used last in the turn, under any CLI's prefix", () => {
        expect(agentPane(turn("Read", "mcp__cavvy__browser_navigate"))).toBe("browser");
        expect(agentPane(turn("browser_snapshot", "simulator_act"))).toBe("simulator");
        expect(agentPane(turn("Read", "Bash"))).toBeUndefined();
        expect(agentPane(undefined)).toBeUndefined();
    });
    test("shows while the turn runs and a moment after; not when put away, its pane is open, or it can't be watched", () => {
        expect(pipShown(on)).toBe(true);
        expect(pipShown({ ...on, busy: false, lingering: true })).toBe(true);
        expect(pipShown({ ...on, busy: false })).toBe(false);
        expect(pipShown({ ...on, hiddenThisTurn: true })).toBe(false);
        expect(pipShown({ ...on, paneOpen: true })).toBe(false);
        expect(pipShown({ ...on, live: false })).toBe(false);
        expect(pipShown({ ...on, used: undefined })).toBe(false);
    });
    test("goes to the nearest corner", () => {
        const corners = [{ x: 300, y: 100 }, { x: 10, y: 100 }, { x: 300, y: 600 }, { x: 10, y: 600 }];
        expect(nearestCorner(corners, { x: 40, y: 550 })).toBe(3);
        expect(nearestCorner(corners, { x: 280, y: 90 })).toBe(0);
    });
    const room = { width: 402, up: 120, floor: 720 };
    test("pinched, it keeps to its corner: a top one keeps its top, a bottom one stays above the message box", () => {
        const small = { width: 184, height: 115 };
        const big = { width: 300, height: 188 };
        expect(cornerAt(0, small, room)).toEqual({ x: 402 - 184 - MARGIN, y: 120 });
        expect(cornerAt(0, big, room)).toEqual({ x: 402 - 300 - MARGIN, y: 120 });
        expect(cornerAt(3, small, room)).toEqual({ x: MARGIN, y: 720 - 115 });
        expect(cornerAt(3, big, room)).toEqual({ x: MARGIN, y: 720 - 188 });
        // No room below its top: a bottom corner is the top one.
        expect(cornerAt(2, { width: 184, height: 700 }, room).y).toBe(120);
    });
    test("pinched, it grows no wider than the screen nor taller than the room, and shrinks no smaller than its least", () => {
        expect(fitWidth(1000, 140, 800 / 1280, room)).toBe(402 - 2 * MARGIN);
        expect(fitWidth(1000, 84, 2.17, room)).toBeCloseTo(600 / 2.17);
        expect(fitWidth(20, 140, 800 / 1280, room)).toBe(140);
        expect(fitWidth(200, 140, 800 / 1280, room)).toBe(200);
        // A room too small for its least: its least.
        expect(fitWidth(200, 140, 2.17, { width: 402, up: 120, floor: 150 })).toBe(140);
    });
});
