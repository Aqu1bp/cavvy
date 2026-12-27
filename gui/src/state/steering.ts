import { createMemo } from "solid-js";
import type { Turn } from "@shared/protocol";
import { heldTurns } from "../lib/live-line";
import { isLive } from "../../../src/transcript/tool-words";

/** One per displayed conversation. Neither the chain nor the tool status
 * depends on the text arriving in the running turn. */
export function createSteering(turns: () => readonly Turn[]) {
    const held = createMemo(() => heldTurns(turns()));
    // The row already says what the call is doing. A carried turn with no
    // live call still needs the actual activity on the last line.
    const rowsLive = createMemo(() => {
        const ids = held();
        return ids.size > 0 && turns().some((t) => ids.has(t.id) && t.blocks.some((b) => b.t === "tool" && isLive(b)));
    });
    return { held, rowsLive };
}
