// A reply's text comes out as the window lets it out (gui/src/lib/reveal.ts): a word at a time at an even pace, rather
// than in the pieces it arrives in.

import { getOwner, runWithOwner } from "solid-js";
import { createReveal, MAX_LAG_MS } from "../../../gui/src/lib/reveal";

export interface Paced {
    text: string;
    /** Some of it is still to come out. */
    behind: boolean;
}

/**
 * For one view: how far each of its texts has come out. `text`: what a block says so far; `writing`: whether it's the one
 * being written. What was there as the view opened shows at once, as does a text first seen when nothing is being written.
 * Over the phone's link a reply comes in a few larger pieces, so the first is spread out as the rest will be.
 */
export function pace(text: (id: string) => string, writing: (id: string) => boolean): (id: string, live: boolean) => Paced | undefined {
    const owner = getOwner();
    const out = new Map<string, ReturnType<typeof createReveal> | undefined>();
    let first = true;
    queueMicrotask(() => (first = false));
    return (id, live) => {
        if (!out.has(id)) {
            const again = first;
            out.set(id, live ? runWithOwner(owner, () => createReveal(() => text(id), () => writing(id), again, MAX_LAG_MS)) : undefined);
        }
        const r = out.get(id);
        return r && { text: r[0](), behind: r[1]() };
    };
}
