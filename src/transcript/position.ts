import type { Turn } from "../server/protocol";

type Position = NonNullable<Turn["pos"]>;

/** `a` is before `b` in the session, including across compaction. */
export const placeBefore = (a: Position, b: Position) => a.seg < b.seg || (a.seg === b.seg && a.index < b.index);

/**
 * The turn holding a message is the last one starting at or before it. A reply can continue
 * in a later segment after compaction. A request for an earlier page considers only turns
 * before the start of the current window.
 */
export function turnIndexAt(turns: readonly Pick<Turn, "pos">[], pos: Position, end = turns.length): number {
    for (let i = end - 1; i >= 0; i--) {
        const start = turns[i]!.pos;
        if (start && !placeBefore(pos, start)) return i;
    }
    return -1;
}

export function turnAt(turns: readonly Turn[], pos: Position): Turn | undefined {
    return turns[turnIndexAt(turns, pos)];
}
