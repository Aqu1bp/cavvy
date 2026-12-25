// A rewind belongs to one version of the conversation and is used once.
import { expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";

isolate();
const { Session } = await import("../src/agent/session");
const { SessionRewind } = await import("../src/server/session-rewind");

function fixture() {
    const cwd = tempDir();
    const session = Session.create(cwd, { persist: false });
    const prompt = () => session.push({ role: "user", content: [{ type: "text", text: "one" }] });
    prompt();
    const updates: string[] = [];
    let id = 0;
    const rewind = new SessionRewind({
        session, cwd, trusted: () => false, busy: () => false, mode: () => "default", agent: () => undefined,
        turns: () => [{ id: "first", status: "done", blocks: [], prompt: { index: 0, text: "one" } }],
        runStart: () => undefined, newId: () => String(++id), toolState: { projectRoot: cwd, cwd, todos: [], fileState: new Map(), shells: new Map() },
        refresh() {}, clearCache() {}, checkCommitting() {}, filesChanged: () => 0, contextRewound: () => 0,
        rebuild: () => updates.push("rebuild"), setState: () => updates.push("state"), recordState: () => updates.push("save"),
        flush: () => updates.push("flush"), suggestionsKept: () => updates.push("suggestions"), sessionChanged: () => updates.push("row"),
    });
    return { session, prompt, rewind, updates };
}

test("a stale plan leaves the conversation and its row alone, a new one resets them in order", async () => {
    const { session, prompt, rewind, updates } = fixture();
    const old = await rewind.plan(0);
    prompt();
    await expect(rewind.rewind(0, old.planId, false, true)).rejects.toThrow("conversation changed");
    expect(session.messageCount).toBe(2);
    expect(updates).toEqual([]);
    const fresh = await rewind.plan(0);
    expect(rewind.shown).toBe(true);
    expect(await rewind.rewind(0, fresh.planId, false, true)).toMatchObject({ text: "one", restored: [], failed: [] });
    expect(updates).toEqual(["rebuild", "state", "save", "flush", "suggestions", "row"]);
    expect(session.messageCount).toBe(0);
    expect(rewind.shown).toBe(false);
    expect(rewind.busy).toBe(false);
});

test("a matching prompt in a different turn can't replace the fork the user saw", () => {
    const { rewind } = fixture();
    expect(() => rewind.canFork(0, "one", "other")).toThrow("nothing was forked");
    expect(rewind.forkPoint(0, "one", "first")).toBe(1);
});
