// Find's count with turns the window has folded (Turn.folded): those the server counts, the rest the window, all in
// the turns' order (gui/src/lib/find.ts allMatches).
import { expect, test } from "bun:test";
import { turnIndexAt } from "../src/transcript/position";
import { allMatches } from "../gui/src/lib/find";
import type { Turn } from "../src/server/protocol";

const turn = (id: string, text: string, folded = false): Turn => ({ id, status: "done", startedAt: 1, prompt: { text }, blocks: [], ...(folded ? { folded: true as const } : {}) });

test("matches come in the turns' order, folded ones' from the server, the window's own counted here", () => {
    // t0 and t1 the window hasn't; t2 it has whole, t3 folded, t4 whole.
    const turns = [turn("t2", "apple"), turn("t3", "(folded)", true), turn("t4", "apple apple")];
    const there = [
        { turnId: "t0", part: "prompt", n: 0 },
        { turnId: "t1", part: "prompt", n: 0 },
        // In the folded turn, where the window can't count it.
        { turnId: "t3", part: "c", n: 0 },
        { turnId: "t3", part: "c", n: 1 },
    ];
    expect(allMatches(turns, "apple", there)).toEqual([
        { turnId: "t0", part: "prompt", n: 0 },
        { turnId: "t1", part: "prompt", n: 0 },
        { turnId: "t2", part: "prompt", n: 0 },
        { turnId: "t3", part: "c", n: 0 },
        { turnId: "t3", part: "c", n: 1 },
        { turnId: "t4", part: "prompt", n: 0 },
        { turnId: "t4", part: "prompt", n: 1 },
    ]);
    // The folded turn come in whole since: counted here, the server's count of it dropped.
    const whole = [turns[0]!, turn("t3", "no fruit"), turns[2]!];
    expect(allMatches(whole, "apple", there).map((m) => m.turnId)).toEqual(["t0", "t1", "t2", "t4", "t4"]);
    // Nothing from the server: the window's own.
    expect(allMatches(turns, "apple", []).map((m) => m.turnId)).toEqual(["t2", "t4", "t4"]);
});

test("a gap's matches (turns between a page fetched far up and the later ones) come after the page", () => {
    // The window has t5, t6 (a page far up), a gap for t7-t8, then t9.
    const turns = [turn("t5", "apple"), turn("t6", "pear"), turn("t9", "apple")];
    const there = [
        { turnId: "t1", part: "prompt", n: 0 },
        { turnId: "t7", part: "prompt", n: 0, gap: true as const },
        { turnId: "t8", part: "prompt", n: 0, gap: true as const },
    ];
    expect(allMatches(turns, "apple", there, "t6").map((m) => m.turnId)).toEqual(["t1", "t5", "t7", "t8", "t9"]);
    // The gap's turns come in since (filled): counted here, not twice.
    const filled = [turns[0]!, turns[1]!, turn("t7", "apple"), turn("t8", "apple"), turns[2]!];
    expect(allMatches(filled, "apple", there, undefined).map((m) => m.turnId)).toEqual(["t1", "t5", "t7", "t8", "t9"]);
});

test("a previous answer still orders the gap on the right side of a newly loaded page", () => {
    // The old answer was for all turns before t9. Bringing in t5 creates a gap for t7 and t8.
    const turns = [turn("t5", "apple"), turn("t6", "pear"), turn("t9", "apple")];
    const there = ["t1", "t5", "t7", "t8"].map((turnId) => ({ turnId, part: "prompt", n: 0 }));
    expect(allMatches(turns, "apple", there, "t6").map((m) => m.turnId)).toEqual(["t1", "t5", "t7", "t8", "t9"]);
});

test("a long single part stays in order and earlier results count toward the shared ceiling", () => {
    const turns = [turn("one", "a".repeat(5001)), turn("two", "a")];
    const before = { turnId: "earlier", part: "prompt", n: 0 };
    const list = allMatches(turns, "a", [before]);
    expect(list).toHaveLength(5000);
    expect(list[0]).toEqual(before);
    expect(list.at(-1)).toEqual({ turnId: "one", part: "prompt", n: 4998 });
});

test("a jump within a gap puts earlier matches before the new page", () => {
    const pos = (index: number) => ({ seg: 1, index });
    const turns = [7, 9].map((n) => ({ ...turn("t" + n, "apple"), pos: pos(n) }));
    const there = [5, 6, 7, 8].map((n) => ({ turnId: "t" + n, part: "prompt", n: 0, gap: true as const, pos: pos(n) }));
    const all = allMatches(turns, "apple", there, "t7");
    expect(all.map((m) => m.turnId)).toEqual(["t5", "t6", "t7", "t8", "t9"]);
    expect(all.filter((m) => "gap" in m && m.gap).map((m) => m.turnId)).toEqual(["t8"]);
});

test("message positions belong to the last eligible turn, even across a compaction", () => {
    const pos = (seg: number, index: number) => ({ seg, index });
    const turns = [{}, { pos: pos(1, 9) }, {}, { pos: pos(2, 4) }, { pos: pos(2, 4) }];
    expect(turnIndexAt(turns, pos(1, 8))).toBe(-1);
    expect(turnIndexAt(turns, pos(2, 0))).toBe(1);
    expect(turnIndexAt(turns, pos(2, 4))).toBe(4);
    expect(turnIndexAt(turns, pos(2, 4), 4)).toBe(3);
    expect(turnIndexAt(turns, pos(2, 4), 0)).toBe(-1);
});
