// The file tools' small rules: a line typed after a path and a path as an @-mention (gui/src/lib/file-view.ts), and
// the Files tab's unsaved edits (gui/src/state/file-panel.ts): counted for the quit question, carried over a reload.

import { describe, expect, test } from "bun:test";

const { withLine, mentionOf } = await import("../gui/src/lib/file-view");
const { afterFailure, CARRIED, carry, filePanel, inProject, keyOf, openPanelFile, pathInProject, restore, sameList, unsaved, unsavedCount } = await import("../gui/src/state/file-panel");
const { agentFocus, inspectorPane, review, setAgentFocus, setInspectorPane, setReview } = await import("../gui/src/state/ui");
const { RpcError } = await import("../gui/src/lib/rpc");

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

describe("a project's key", () => {
    test("is the same from whichever machine the window is on", () => {
        const cwd = "/home/me/app";
        // A server's project: seen from this computer's window, then from a window on that server.
        expect(keyOf("box", undefined, cwd)).toBe(keyOf(undefined, "box", cwd));
        // This computer's: from its own window, then from a window on a server ("" names this computer there).
        expect(keyOf(undefined, undefined, cwd)).toBe(keyOf("", "box", cwd));
        // Another server's, from a window on a server.
        expect(keyOf("other", "box", cwd)).toBe(keyOf(undefined, "other", cwd));
        // The same folder on two machines is two projects.
        expect(keyOf("box", undefined, cwd)).not.toBe(keyOf(undefined, undefined, cwd));
        expect(keyOf(undefined, undefined, "/a")).not.toBe(keyOf(undefined, undefined, "/b"));
    });
});

describe("opening a file", () => {
    test("goes to the Files tab, out of the diff reader and out of a sub-agent's view", () => {
        setReview({ path: "src/a.ts" } as never);
        setAgentFocus("agent-1");
        setInspectorPane("tasks");
        openPanelFile("open", { path: "src/b.ts", line: 7 });
        expect(filePanel("open").target()).toEqual({ path: "src/b.ts", line: 7 });
        expect(inspectorPane()).toBe("files");
        expect(review()).toBeUndefined();
        // The side panel isn't shown beside a sub-agent's view: the file would open where nobody sees it.
        expect(agentFocus()).toBeUndefined();
    });
});

describe("a project's files before a session", () => {
    const notOpen = () => new RpcError("Reopen this project to access its files.", "not_open");

    test("a connection that came back is told the project again, and asked once more", async () => {
        const calls: unknown[] = [];
        let inspected = false;
        const link = { call: async (method: string, params: unknown) => void (calls.push([method, params]), (inspected = true)) } as never;
        const ask = async () => {
            if (!inspected) throw notOpen();
            return "text";
        };
        expect(await inProject(link, "/p", undefined, ask)).toBe("text");
        expect(calls).toEqual([["projects.inspect", { path: "/p", home: true }]]);
        // Already inspected: nothing more is asked.
        expect(await inProject(link, "/p", undefined, ask)).toBe("text");
        expect(calls).toHaveLength(1);
    });

    test("other failures, a second refusal and a session's are passed on", async () => {
        const calls: string[] = [];
        const link = { call: async (method: string) => void calls.push(method) } as never;
        await expect(inProject(link, "/p", undefined, async () => { throw new RpcError("gone", "not_found"); })).rejects.toThrow("gone");
        expect(calls).toEqual([]);
        await expect(inProject(link, "/p", undefined, async () => { throw notOpen(); })).rejects.toThrow("Reopen");
        expect(calls).toEqual(["projects.inspect"]);
        await expect(inProject(link, "/p", "session-1", async () => { throw notOpen(); })).rejects.toThrow("Reopen");
        expect(calls).toHaveLength(1);
    });
});

describe("a file or a folder read again", () => {
    const failed = (error: string) => ({ error });

    test("with the connection down, what was read last stays; any other failure is shown", () => {
        const held = { text: "as it was" };
        const down = new RpcError("Not connected", "disconnected");
        expect(afterFailure<object>(held, down, failed)).toBe(held);
        // Back, but the session isn't open over the new connection yet.
        expect(afterFailure<object>(held, new RpcError("That session isn't open", "not_open"), failed)).toBe(held);
        // Nothing was read before: there's only the failure to show.
        expect(afterFailure<object>(undefined, down, failed)).toEqual({ error: "Not connected" });
        // The machine answered: the file is gone, and that's what's shown.
        expect(afterFailure<object>(held, new RpcError("a.txt doesn't exist", "not_found"), failed)).toEqual({ error: "a.txt doesn't exist" });
        expect(afterFailure<object>(held, new Error("boom"), failed)).toEqual({ error: "boom" });
        expect(afterFailure<object>(held, "odd", failed)).toEqual({ error: "odd" });
    });

    test("a list with the same names in the same order is the same list", () => {
        expect(sameList(["a/", "b.txt"], ["a/", "b.txt"])).toBe(true);
        expect(sameList([], [])).toBe(true);
        expect(sameList(["a/", "b.txt"], ["a/", "b.txt", "c.txt"])).toBe(false);
        expect(sameList(["a/", "b.txt"], ["b.txt", "a/"])).toBe(false);
        expect(sameList(["a/"], ["b/"])).toBe(false);
        expect(sameList(undefined, [])).toBe(false);
    });

    test("a path as a tool names it is found in the project, or isn't in it", () => {
        const at = (path: string) => pathInProject("/srv/app", path);
        expect(["/srv/app/src/a.ts", "src/a.ts", "./src/a.ts", "lib/../src/a.ts"].map(at)).toEqual(Array(4).fill("src/a.ts"));
        expect(["/srv/app/~/a.md", "~a.md"].map(at)).toEqual(["~/a.md", "~a.md"]);
        expect(["/srv/app-two/a.ts", "../shared/a.ts", "/srv/app/../b.ts", "~/a.ts", "~", "/srv/app", "."].map(at)).toEqual(Array(7).fill(undefined));
        expect(["/etc/hosts", "etc/hosts", "/"].map((path) => pathInProject("/", path))).toEqual(["etc/hosts", "etc/hosts", undefined]);
    });
});
