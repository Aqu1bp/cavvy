// The phone's turn card answers (mobile/src/git/turn-answers.ts): one request per turn, a good answer kept (bounded),
// one cut short or failed asked again, and the key moving only for a card that lists left work.

import { describe, expect, test } from "bun:test";
import type { TurnAnswer } from "../gui/src/lib/turn-card";
import { answerKey, lastEnded, TurnAnswers } from "../mobile/src/git/turn-answers";

const answer = (turnId: number, o: Partial<TurnAnswer> = {}): TurnAnswer => ({ repo: true, scope: "turn", turnId, snapshotAvailable: true, files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0, ...o });

describe("the phone's turn card answers", () => {
    test("asked once per turn: two cards at once share the request, a good answer is kept", async () => {
        const a = new TurnAnswers();
        let asked = 0;
        const ask = async (id: number) => (asked++, answer(id));
        await Promise.all([a.get("k", 3, ask), a.get("k", 3, ask)]);
        await a.get("k", 3, ask);
        expect(asked).toBe(1);
        expect(a.keptFor("k")?.turnId).toBe(3);
    });

    test("cut short or failed: not kept, asked again next time; a failure comes back as an error", async () => {
        const a = new TurnAnswers();
        let asked = 0;
        await a.get("i", 1, async (id) => (asked++, answer(id, { incomplete: true })));
        const failed = await a.get("i", 1, async () => {
            asked++;
            throw new Error("unknown changes scope");
        });
        expect(failed.error).toBe("unknown changes scope");
        expect(a.keptFor("i")).toBeUndefined();
        expect(asked).toBe(2);
    });

    test("kept within bounds, the oldest asked going first", async () => {
        const a = new TurnAnswers(2);
        for (const k of ["a", "b", "c"]) await a.get(k, 1, async (id) => answer(id));
        expect([a.keptFor("a"), a.keptFor("b"), a.keptFor("c")].map(Boolean)).toEqual([false, true, true]);
    });

    test("the key moves with later turns and the folder only for a card listing left work", () => {
        expect(answerKey("m|s", 4, undefined)).toBe(answerKey("m|s", 4, undefined));
        expect(answerKey("m|s", 4, { ended: "t5", outside: 0 })).not.toBe(answerKey("m|s", 4, { ended: "t6", outside: 0 }));
        expect(answerKey("m|s", 4, { ended: "t5", outside: 0 })).not.toBe(answerKey("m|s", 4, { ended: "t5", outside: 1 }));
        expect(lastEnded([{ id: "a", status: "done" }, { id: "b", status: "running" }] as never)).toBe("a");
    });
});
