// Which screen the agent used last in a turn, its browser or the simulator: the one its live view shows, over the
// desktop's conversation (FloatingScreens.tsx) and in the phone's (mobile/core/src/views/live.ts).

import type { Turn } from "@shared/protocol";
import { toolKind } from "./tool-words";

/**
 * By the turn's own calls, so it holds for a session opened mid-turn and a page used without going anywhere.
 * `simulatorAt`: when the simulator was last used, which also tells of what a sub-agent did on it.
 */
export function latestScreen(turn: Pick<Turn, "blocks" | "startedAt"> | undefined, simulatorAt: number | undefined): "browser" | "simulator" | undefined {
    if (!turn) return undefined;
    const used = simulatorAt !== undefined && turn.startedAt !== undefined && simulatorAt >= turn.startedAt;
    for (let i = turn.blocks.length - 1; i >= 0; i--) {
        const b = turn.blocks[i]!;
        if (b.t !== "tool" || (b.status !== "running" && b.status !== "ok")) continue;
        const name = toolKind(b.name);
        if (name.startsWith("Simulator") && b.input?.action !== "list") return "simulator";
        if (name.startsWith("Browser") && b.input?.action !== "list_tabs") return used && simulatorAt > (b.startedAt ?? Infinity) ? "simulator" : "browser";
    }
    return used ? "simulator" : undefined;
}
