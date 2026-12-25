// Which screen the agent used last in its work, its browser or the simulator: the one its live view shows, over the
// desktop's conversation (FloatingScreens.tsx) and in the phone's (mobile/core/src/views/live.ts).

import type { Turn } from "@shared/protocol";
import { toolKind } from "./tool-words";

/** The turn its work began in: a message steered in ends a turn, and the next carries on with the same work. */
export function workStart(turns: readonly Pick<Turn, "prompt">[]): number {
    let i = turns.length - 1;
    while (i > 0 && turns[i]!.prompt?.steered) i--;
    return i;
}

/**
 * By the calls of the last turn's work, so it holds for a session opened mid-turn and a page used without going anywhere.
 * A call that failed counts too: the screen is still the one it's on, and the view would go and come back with the next.
 * Not a device being started, until it has: the session's is another one till then.
 * `simulatorAt`, `browserAt`: when each was last used, which also tells of what a sub-agent did.
 */
export function latestScreen(turns: readonly Pick<Turn, "blocks" | "startedAt" | "prompt">[], simulatorAt?: number, browserAt?: number): "browser" | "simulator" | undefined {
    const first = workStart(turns);
    if (first < 0) return undefined;
    const since = turns[first]!.startedAt ?? Infinity;
    const used = simulatorAt !== undefined && simulatorAt >= since;
    for (let t = turns.length - 1; t >= first; t--) {
        const { blocks } = turns[t]!;
        for (let i = blocks.length - 1; i >= 0; i--) {
            const b = blocks[i]!;
            if (b.t !== "tool" || (b.status !== "running" && b.status !== "ok" && b.status !== "error")) continue;
            const name = toolKind(b.name);
            const action = b.input?.action;
            if (name.startsWith("Simulator") && action !== "list" && (action !== "boot" || b.status === "ok")) return "simulator";
            if (name.startsWith("Browser") && action !== "list_tabs") return used && simulatorAt > (b.startedAt ?? Infinity) ? "simulator" : "browser";
        }
    }
    if (used) return "simulator";
    return browserAt !== undefined && browserAt >= since ? "browser" : undefined;
}
