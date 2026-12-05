// A list on its way and the changes heard meanwhile (gui/src/lib/list-changes.ts): those the list doesn't have are
// given back with it, in the order they came.

import { expect, test } from "bun:test";
import { listChanges } from "../gui/src/lib/list-changes";

type Change = { id: string; seq?: number };

test("the changes heard while a list is on its way that came after it are given back with it", async () => {
    const changes = listChanges<Change>();
    changes.heard({ id: "before any list" });
    let answer!: (v: { seq?: number }) => void;
    const asked = changes.during(() => new Promise<{ seq?: number }>((r) => (answer = r)), (l) => l.seq);
    changes.heard({ id: "in it", seq: 4 });
    changes.heard({ id: "after it", seq: 6 });
    changes.heard({ id: "later still", seq: 7 });
    answer({ seq: 5 });
    const [, after] = await asked;
    expect(after.map((c) => c.id)).toEqual(["after it", "later still"]);
    // Once it's in, nothing more is kept for it.
    changes.heard({ id: "once it's in", seq: 8 });
    expect(after.length).toBe(2);
});

test("from a Cavvy that doesn't number them, every change heard meanwhile is given back", async () => {
    const changes = listChanges<Change>();
    let answer!: (v: { seq?: number }) => void;
    const asked = changes.during(() => new Promise<{ seq?: number }>((r) => (answer = r)), (l) => l.seq);
    changes.heard({ id: "a" });
    changes.heard({ id: "b" });
    answer({});
    expect((await asked)[1].map((c) => c.id)).toEqual(["a", "b"]);
});

test("two lists on their way at once each get the changes heard while they were", async () => {
    const changes = listChanges<Change>();
    const answers: Array<(v: { seq?: number }) => void> = [];
    const first = changes.during(() => new Promise<{ seq?: number }>((r) => answers.push(r)), (l) => l.seq);
    changes.heard({ id: "a", seq: 1 });
    const second = changes.during(() => new Promise<{ seq?: number }>((r) => answers.push(r)), (l) => l.seq);
    changes.heard({ id: "b", seq: 2 });
    answers[0]!({ seq: 0 });
    answers[1]!({ seq: 0 });
    expect((await first)[1].map((c) => c.id)).toEqual(["a", "b"]);
    expect((await second)[1].map((c) => c.id)).toEqual(["b"]);
});

test("a list that fails keeps nothing back", async () => {
    const changes = listChanges<Change>();
    await expect(changes.during(() => Promise.reject(new Error("no")), () => 0)).rejects.toThrow("no");
    changes.heard({ id: "a", seq: 1 });
    let answer!: (v: { seq?: number }) => void;
    const next = changes.during(() => new Promise<{ seq?: number }>((r) => (answer = r)), (l) => l.seq);
    answer({ seq: 0 });
    expect((await next)[1]).toEqual([]);
});
