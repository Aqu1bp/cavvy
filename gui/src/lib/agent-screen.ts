// Which screen the agent used last in its work, its browser or the simulator: the one its live view shows, over the
// desktop's conversation (FloatingScreens.tsx) and in the phone's (mobile/core/src/views/live.ts).

import type { Block, Turn } from "@shared/protocol";
import { toolKind } from "../../../src/transcript/tool-words";

/**
 * The turns of the work under way, or the last there was: a message steered in ends a turn, and the next carries on with it.
 * Its first one can come later (earlier messages load in parts): the work is known by any of its turns.
 */
export function workTurns<T extends Pick<Turn, "prompt">>(turns: readonly T[]): T[] {
    let i = turns.length - 1;
    while (i > 0 && turns[i]!.prompt?.steered) i--;
    return turns.slice(Math.max(i, 0));
}

/** A call starting a device, asked about or under way. */
const starting = (b: Block) => b.t === "tool" && b.input?.action === "boot" && (b.status === "awaiting" || b.status === "running") && toolKind(b.name).startsWith("Simulator");

/**
 * By the work's own calls, so it holds for a session opened mid-turn and for a call that only reads the screen.
 * One that failed counts too: the screen is still the one it's on, and the view would go and come back with the next.
 * Not a device being started, until it has, nor what waits for it: the session's is another one till then.
 * `simulatorAt`, `browserAt`: when the agent last did something on each, which also tells of what a sub-agent did.
 */
export function latestScreen(turns: readonly Pick<Turn, "blocks" | "startedAt" | "prompt">[], simulatorAt = 0, browserAt = 0): "browser" | "simulator" | undefined {
    const work = workTurns(turns);
    // Whichever was used after `at`, the later of the two.
    const since = (at = Infinity) => (Math.max(simulatorAt, browserAt) < at ? undefined : simulatorAt > browserAt ? "simulator" : "browser");
    for (let t = work.length - 1; t >= 0; t--) {
        const { blocks } = work[t]!;
        for (let i = blocks.length - 1; i >= 0; i--) {
            const b = blocks[i]!;
            if (b.t !== "tool" || (b.status !== "running" && b.status !== "ok" && b.status !== "error")) continue;
            const name = toolKind(b.name);
            const action = b.input?.action;
            if (name.startsWith("Simulator") && action !== "list" && (b.status === "running" ? !work.some((w) => w.blocks.some(starting)) : action !== "boot" || b.status === "ok")) return since(b.startedAt) ?? "simulator";
            if (name.startsWith("Browser") && action !== "list_tabs") return since(b.startedAt) ?? "browser";
        }
    }
    return since(work[0]?.startedAt);
}
