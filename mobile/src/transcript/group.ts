// A turn's blocks as rows, the way the desktop lays them out (its
// components/blocks/Activity.tsx groupBlocks): a run of tool calls (and the
// thinking between them) is one group; edits, commands and plans stand alone.

import type { Block, ThinkingBlock, ToolBlock } from "@shared/protocol";
import { cardOf, type Card } from "../../../gui/src/lib/cards";

export type Item = { kind: "block"; block: Block } | { kind: "activity"; id: string; tools: ToolBlock[]; steps: (ToolBlock | ThinkingBlock)[]; card?: Card };

export function groupBlocks(blocks: Block[]): Item[] {
    const out: Item[] = [];
    let group: Extract<Item, { kind: "activity" }> | undefined;
    const nextKind: (Block["t"] | undefined)[] = new Array(blocks.length);
    let next: Block["t"] | undefined;
    for (let i = blocks.length - 1; i >= 0; i--) {
        nextKind[i] = next;
        if (blocks[i]!.t !== "thinking") next = blocks[i]!.t;
    }
    blocks.forEach((b, i) => {
        if (b.t === "tool") {
            const card = cardOf(b);
            if (card) {
                out.push({ kind: "activity", id: `g-${b.id}`, tools: [b], steps: [b], card });
                group = undefined;
                return;
            }
            if (!group) out.push((group = { kind: "activity", id: `g-${b.id}`, tools: [], steps: [] }));
            group.tools.push(b);
            group.steps.push(b);
            return;
        }
        if (b.t === "thinking" && group && nextKind[i] === "tool") {
            group.steps.push(b);
            return;
        }
        group = undefined;
        out.push({ kind: "block", block: b });
    });
    return out;
}
