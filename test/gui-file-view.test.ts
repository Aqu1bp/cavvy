// The file tools' small rules: a line typed after a path and a path as an @-mention (gui/src/lib/file-view.ts), and
// the Files tab's unsaved edits (gui/src/state/file-panel.ts): counted for the quit question, carried over a reload.

import { describe, expect, test } from "bun:test";

const { withLine, mentionOf } = await import("../gui/src/lib/file-view");
const { CARRIED, carry, filePanel, restore, unsaved, unsavedCount } = await import("../gui/src/state/file-panel");

describe("withLine", () => {
    test("a line (and a column) after the path", () => {
        expect(withLine("src/a.ts:12")).toEqual({ query: "src/a.ts", line: 12 });
        expect(withLine("a.ts:12:4")).toEqual({ query: "a.ts", line: 12 });
    });

    test("no line: the query as it is", () => {
        expect(withLine("src/a.ts")).toEqual({ query: "src/a.ts" });
        expect(withLine(":12")).toEqual({ query: ":12" });
        expect(withLine("a.ts:x")).toEqual({ query: "a.ts:x" });
    });
});

describe("mentionOf", () => {
    test("quoted when it has a space, as the @ menu writes it", () => {
        expect(mentionOf("src/a.ts")).toBe("@src/a.ts");
        expect(mentionOf("dir with space/a b.ts")).toBe('@"dir with space/a b.ts"');
    });
});

/** A storage that holds at most `limit` characters, as sessionStorage holds only so much. */
function storage(limit = Infinity) {
    const held = new Map<string, string>();
    return {
        held,
        getItem: (k: string) => held.get(k) ?? null,
        removeItem: (k: string) => void held.delete(k),
        setItem: (k: string, v: string) => {
            if (v.length > limit) throw new Error("QuotaExceededError");
            held.set(k, v);
        },
    };
}

describe("unsaved edits in the Files tab", () => {
    test("only files whose text differs from what was opened count", () => {
        const p = filePanel("count");
        p.update("same.ts", { version: "v1", original: "a", text: "a" });
        expect(unsavedCount()).toBe(0);
        p.update("changed.ts", { version: "v2", original: "a", text: "b" });
        filePanel("count-2").update("other.ts", { version: "v3", original: "", text: "x" });
        expect(unsavedCount()).toBe(2);
        p.update("changed.ts");
        filePanel("count-2").update("other.ts");
        expect(unsavedCount()).toBe(0);
        p.update("same.ts");
    });

    test("a reload carries the selection and the unsaved edits, which stay unsaved", () => {
        const from = filePanel("carry");
        from.select({ path: "src/a.ts", line: 4 });
        from.update("src/a.ts", { version: "v1", original: "one", text: "two" });
        from.update("src/b.ts", { version: "v2", original: "same", text: "same" });
        const store = storage();
        carry(store);
        from.update("src/a.ts");
        from.update("src/b.ts");
        from.select(undefined as never);
        restore(store);
        // Taken once: a later reload carries what there is then.
        expect(store.held.has(CARRIED)).toBe(false);
        const to = filePanel("carry");
        expect(to.target()).toEqual({ path: "src/a.ts", line: 4 });
        expect([...to.drafts().keys()]).toEqual(["src/a.ts"]);
        const d = to.drafts().get("src/a.ts")!;
        expect(d).toEqual({ version: "v1", text: "two" });
        expect(unsaved(d)).toBe(true);
        expect(unsavedCount()).toBe(1);
        to.update("src/a.ts");
    });

    test("past the storage's limit the largest edit is left out, not all of them", () => {
        const p = filePanel("limit");
        p.update("small.ts", { version: "v1", original: "", text: "small" });
        p.update("large.ts", { version: "v2", original: "", text: "x".repeat(5000) });
        const store = storage(1000);
        carry(store);
        p.update("small.ts");
        p.update("large.ts");
        restore(store);
        expect([...filePanel("limit").drafts().keys()]).toEqual(["small.ts"]);
        filePanel("limit").update("small.ts");
    });

    test("nothing to carry leaves nothing behind, and nothing readable restores nothing", () => {
        const store = storage();
        store.held.set(CARRIED, "stale");
        carry(store);
        // Other tests' projects keep their selection: only this key matters.
        const kept = store.held.get(CARRIED);
        expect(kept === undefined || !kept.includes("stale")).toBe(true);
        store.held.set(CARRIED, "{not json");
        expect(() => restore(store)).not.toThrow();
        expect(store.held.has(CARRIED)).toBe(false);
    });
});
