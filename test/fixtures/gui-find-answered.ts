// Find in a conversation whose finished turns come folded (gui/src/components/FindBar.tsx): their matches are the
// server's (session.find). Until the server has answered for the query typed, the last query's answer isn't taken for
// this one's, and a jump from ⌘K into a folded turn waits for it rather than landing somewhere else.
import assert from "node:assert/strict";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
const { createEffect, createMemo, createRoot, createSignal, on, onCleanup, onMount, untrack } = solid;
import { componentCode, node } from "../gui-component-harness";
import type { SessionFindMatch, Turn } from "../../src/server/protocol";
import { createConversationFind } from "../../gui/src/state/conversation-find";

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((r) => setTimeout(r, 0)); };
const turns = [
    { id: "f", status: "done", folded: true, startedAt: 1, prompt: { text: "first" }, blocks: [] },
    { id: "t", status: "done", startedAt: 2, prompt: { text: "second" }, blocks: [{ t: "text", id: "x", text: "foo here, and there" }] },
];
const [ready, setReady] = createSignal(true);
const [findQuery, setFindQuery] = createSignal("");
const [anchor, setAnchor] = createSignal<{ turnId: string; role: "user" | "assistant" } | undefined>();
const reveals: (string | undefined)[] = [];
const asked: { q: string; answer: (ms: { turnId: string; part: string; n: number }[]) => void }[] = [];
let cleared = 0;
const FindBar = componentCode("FindBar", {
    createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack, node, Show: "Show",
    ChevronUp: "i", ChevronDown: "i", X: "i",
    createConversationFind,
    BAR_ROOM: 104, findFocus: () => 0, findQuery, setFindOpen() {}, setFindQuery, setFindReveal: (r?: { turnId: string }) => reveals.push(r?.turnId),
    requestAnimationFrame: (f: () => void) => setTimeout(f, 0),
});
createRoot(() => FindBar({
    ready, turns: () => turns, earlier: () => 0, gap: () => undefined,
    elsewhere: (q: string) => new Promise((answer) => asked.push({ q, answer })),
    bring: (_m: SessionFindMatch, show: () => void) => show(), scroller: () => undefined, col: () => undefined, dock: () => 0, show() {},
    anchor, clearAnchor: () => (cleared++, setAnchor(undefined)),
}));

try {
    await settle();
    // "foo": the server finds it in the folded turn's work too.
    setFindQuery("foo");
    await settle();
    asked.at(-1)!.answer([{ turnId: "f", part: "work:0", n: 0 }]);
    await settle();
    // Refined to "foobar", not answered yet (nothing the window has holds it): the folded turn's "foo" isn't one of
    // its matches, so nothing goes there.
    reveals.length = 0;
    setFindQuery("foobar");
    await settle();
    assert.ok(!reveals.includes("f"), `went to the last query's match: ${JSON.stringify(reveals)}`);

    // A jump from ⌘K into the folded turn, before the server has answered for its query: kept for that answer.
    setAnchor({ turnId: "f", role: "assistant" });
    setFindQuery("there");
    await settle();
    assert.equal(cleared, 0, "the jump waits for the server's answer");
    setReady(false);
    await settle();
    assert.equal(cleared, 0, "a dropped link cannot move the jump to a different turn");
    setReady(true);
    await settle();
    asked.at(-1)!.answer([{ turnId: "f", part: "work:0", n: 0 }]);
    await settle();
    assert.equal(cleared, 1);
    assert.equal(reveals.at(-1), "f", "the jump lands in its turn");

    // The same session can resume with no changes to turns or folds.
    setFindQuery("waiting");
    await settle();
    const old = asked.at(-1)!;
    const previous = asked.length;
    setReady(false);
    setFindQuery("offline");
    await settle();
    assert.equal(asked.length, previous, "wait until subscribed");
    setReady(true);
    await settle();
    assert.equal(asked.length, previous + 1);
    assert.equal(asked.at(-1)!.q, "offline");
    reveals.length = 0;
    old.answer([{ turnId: "f", part: "work:0", n: 0 }]);
    await settle();
    assert(!reveals.includes("f"), "a pre-disconnect reply cannot select a match");
    asked.at(-1)!.answer([{ turnId: "f", part: "work:0", n: 0 }]);
    await settle();
    assert.equal(reveals.at(-1), "f");
    setReady(false);
    setReady(true);
    await settle();
    assert.equal(asked.length, previous + 1, "the completed count survives resume");

    const turn = (id: string, folded = false): Turn => ({ id, blocks: [], status: "done", prompt: { text: "green" }, ...(folded ? { folded: true } : {}) });
    const match = (turnId: string) => ({ turnId, part: "prompt", n: 0 });
    {
        const [query, type] = createSignal("gr");
        let reads = 0;
        const history = Array.from({ length: 50 }, (_, i) => ({
            ...turn(String(i)), get folded(): undefined { reads++; return undefined; },
        }));
        const f = createRoot(() => createConversationFind({
            turns: () => history, earlier: () => 0, query, gap: () => undefined,
            anchor: () => undefined, clearAnchor() {}, elsewhere: async () => [], reveal() {},
        }));
        assert.equal(f.matches().length, 50);
        assert.equal(reads, 50, "one membership check per turn for both counts");
        for (const q of ["gre", "green", "greenery"]) type(q);
        assert.equal(f.matches().length, 0);
        assert.equal(reads, 50, "typing does not rescan fold status");
    }
    for (const gap of [false, true]) for (const step of [false, true]) {
        const answer = Promise.withResolvers<SessionFindMatch[]>();
        const first = turn("a"), second = turn("b"), last = turn("c", true);
        // When c is in a gap, d (the next turn held by the client) has no matches.
        const tail = gap ? { ...turn("d"), prompt: { text: "other" } } : last;
        const visits: string[] = [];
        const f = createRoot(() => createConversationFind({
            turns: () => [first, second, tail], earlier: () => 0, query: () => "green",
            gap: () => gap ? { after: "b", before: "d" } : undefined,
            anchor: () => undefined, clearAnchor() {},
            elsewhere: () => answer.promise, reveal: (m) => { if (m) visits.push(m.turnId); },
        }));
        assert.equal(f.label(), "2+", "show the count without scrolling past a possible newer match");
        assert.deepEqual(visits, []);
        if (step) f.step(-1);
        answer.resolve([{ ...match("c"), ...(gap ? { gap: true } : {}) }]);
        await settle();
        assert.deepEqual(visits, [step ? "a" : "c"]);
        assert.equal(f.label(), step ? "1 of 3" : "3 of 3");
    }
    {
        const [loaded, setLoaded] = createSignal([turn("one", true), turn("two", true), turn("three")]);
        const again = Promise.withResolvers<SessionFindMatch[]>();
        const f = createRoot(() => createConversationFind({
            turns: loaded, earlier: () => 0, query: () => "green", gap: () => undefined,
            anchor: () => undefined, clearAnchor() {}, fromView: (ms) => ms.length - 1,
            elsewhere: async (_q, _before, ids) => ids.length === 2 ? ids.map(match) : again.promise,
            reveal() {},
        }));
        await settle();
        f.step(-1);
        setLoaded([turn("one", true), turn("two"), turn("three")]);
        assert.equal(f.label(), "2 of 3+");
        setLoaded((ts) => [...ts, turn("four")]);
        assert.equal(f.label(), "2 of 4+", "keep counting local matches during a refresh");
        f.step(-1);
        assert.equal(f.matches()[f.cur()]?.turnId, "one");
        again.reject(Error("offline"));
        await settle();
        assert.equal(f.label(), "1 of 4+", "a failed refresh keeps the known matches");
        setLoaded((ts) => ts.slice(0, -1));
        assert.equal(f.label(), "1 of 3+", "a failed refresh must not freeze the local count");
    }

    // A second account change can amend an old notice after another turn was added.
    {
        const { createStore } = await import("../../gui/node_modules/solid-js/store/dist/store.js");
        const [history, setHistory] = createStore<Turn[]>([
            { id: "switch", startedAt: 1, status: "done", blocks: [{ t: "notice", id: "sw", level: "info", text: "Switch", account: { provider: "test", name: "violet", cli: "Test", how: "native" } }] },
            { id: "next", startedAt: 2, status: "done", blocks: [] },
        ]);
        const count = createRoot((dispose: () => void) => ({
            dispose,
            ...createConversationFind({
                turns: () => history, query: () => "violet", earlier: () => 0, gap: () => undefined,
                anchor: () => undefined, clearAnchor() {}, elsewhere: async () => [], reveal() {},
            }),
        }));
        assert.equal(count.matches().length, 1);
        setHistory(0, "blocks", 0, { account: { provider: "test", name: "olive", cli: "Test", how: "native" } });
        await new Promise((r) => setTimeout(r, 350));
        assert.equal(count.matches().length, 0, "a merged notice no longer matches");
        count.dispose();
    }
} catch (e) {
    console.error(e);
    process.exit(1);
}
process.exit(0);
