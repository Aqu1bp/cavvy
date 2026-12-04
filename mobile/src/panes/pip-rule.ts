// When the floating view of the agent's browser or simulator shows over a conversation (Pip.tsx), as the desktop's
// floating browser decides (gui/src/lib/browser-float.ts floatShown).

import type { Turn } from "@shared/protocol";

export type PaneKind = "browser" | "simulator";

/** It stays this long after the agent's turn ends, so its last picture can be seen (the desktop's LINGER_MS). */
export const LINGER_MS = 4000;

/**
 * The pane the agent used last in the turn, from its calls: Cavvy's browser and simulator tools, as Cavvy's own models
 * name them (browser_navigate) and as a CLI does through Cavvy's MCP server (mcp__cavvy__browser_navigate).
 */
export function agentPane(turn: Turn | undefined): PaneKind | undefined {
    if (!turn) return undefined;
    for (let i = turn.blocks.length - 1; i >= 0; i--) {
        const b = turn.blocks[i]!;
        if (b.t !== "tool") continue;
        if (/(^|__)browser_/.test(b.name)) return "browser";
        if (/(^|__)simulator_/.test(b.name)) return "simulator";
    }
    return undefined;
}

/**
 * Whether it shows: the agent used one this turn, the turn runs or has just ended, it wasn't put away this turn, its
 * pane isn't open, and the machine can be watched.
 */
export function pipShown(o: { used?: PaneKind; busy: boolean; lingering: boolean; hiddenThisTurn: boolean; paneOpen: boolean; live: boolean }): boolean {
    return Boolean(o.used) && (o.busy || o.lingering) && !o.hiddenThisTurn && !o.paneOpen && o.live;
}

/** Its gap to the screen's sides. */
export const MARGIN = 12;

/** Where it can be: the screen's width, its top corners' top, and how low its bottom ones go (above the message box). */
export type Room = { width: number; up: number; floor: number };

/** Its top left in corner `i` (0 top right, 1 top left, 2 bottom right, 3 bottom left), at its size. */
export function cornerAt(i: number, size: { width: number; height: number }, room: Room): { x: number; y: number } {
    "worklet";
    return {
        x: i % 2 === 0 ? room.width - size.width - MARGIN : MARGIN,
        y: i < 2 ? room.up : Math.max(room.up, room.floor - size.height),
    };
}

/** Its width, made bigger or smaller: no smaller than `least`, no wider than the screen, no taller than the room. */
export function fitWidth(width: number, least: number, shape: number, room: Room): number {
    "worklet";
    const most = Math.max(least, Math.min(room.width - 2 * MARGIN, (room.floor - room.up) / shape));
    return Math.min(most, Math.max(least, width));
}

/** The four places it can sit, nearest the given point first; it goes to the first. */
export function nearestCorner(corners: { x: number; y: number }[], at: { x: number; y: number }): number {
    "worklet";
    let best = 0;
    let least = Infinity;
    for (let i = 0; i < corners.length; i++) {
        const d = (corners[i]!.x - at.x) ** 2 + (corners[i]!.y - at.y) ** 2;
        if (d < least) {
            least = d;
            best = i;
        }
    }
    return best;
}
