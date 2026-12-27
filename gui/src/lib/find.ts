// Find in the conversation (⌘F): matches are counted in the turns themselves,
// so pages not drawn yet and rows folded away count too; the one being shown
// is then looked up in the page, once the rows around it are open.

import type { Turn } from "@shared/protocol";
import { placeBefore } from "./transcript-scroll";
import { findMatches, MAX_MATCHES, type FindMatch } from "./find-text";

export { MAX_MATCHES, findMatches, findParts, plain, type FindMatch } from "./find-text";

/**
 * Every match, in the turns' order: those the server found (`there`: in turns the window hasn't, and in those it has
 * folded, which it can't count itself), then each of the window's turns, counted here or (folded) there, with those
 * of the turns its gap stands for after `gapAfter`. Those of a turn that has come in whole since it was asked are
 * counted here. At most MAX_MATCHES.
 */
export function allMatches(turns: readonly Turn[], query: string, there: readonly FindMatch[], gapAfter?: string): FindMatch[] {
    const here = findMatches(turns.filter((t) => !t.folded), query);
    return mergeMatches(turns, here, there, gapAfter);
}

/** A new answer needn't re-read the text already counted on the client. */
export function mergeMatches(turns: readonly Turn[], here: FindMatch[], there: readonly FindMatch[], gapAfter?: string): FindMatch[] {
    if (!there.length) return here;
    const loaded = new Map(turns.map((t) => [t.id, t]));
    const edge = gapAfter ? loaded.get(gapAfter)?.pos : undefined;
    const byTurn = new Map<string, FindMatch[]>();
    const before: FindMatch[] = [], gap: FindMatch[] = [];
    function add(m: FindMatch) {
        const list = byTurn.get(m.turnId);
        if (list) list.push(m);
        else byTurn.set(m.turnId, [m]);
    }
    let reachedPage = false;
    for (const m of there) {
        // A turn brought in whole since the request is counted locally.
        const turn = loaded.get(m.turnId);
        if (turn) {
            reachedPage = true;
            if (turn.folded) add(m);
        } else if (gapAfter && (edge && m.pos ? placeBefore(edge, m.pos) : m.gap || reachedPage)) {
            // A jump may have moved the gap. Prefer file order over the
            // old flag, falling back to match order on older servers.
            gap.push(m.gap ? m : { ...m, gap: true });
        } else if (m.gap) {
            const { gap: _, ...match } = m;
            before.push(match);
        } else before.push(m);
    }
    for (const m of here) add(m);
    for (const t of turns) {
        const list = byTurn.get(t.id);
        if (list) before.push(...list);
        if (t.id === gapAfter) before.push(...gap);
        if (before.length >= MAX_MATCHES) break;
    }
    return before.slice(0, MAX_MATCHES);
}

/**
 * The turn a message belongs to: the last one starting at or before it, in
 * file order. A reply that carried on past a compaction (a turn of the
 * segment before) is in that turn until the next prompt.
 */
export function turnAt(turns: readonly Turn[], seg: number, index: number): Turn | undefined {
    let best: Turn | undefined;
    for (const t of turns) if (t.pos && (t.pos.seg < seg || (t.pos.seg === seg && t.pos.index <= index))) best = t;
    return best;
}
