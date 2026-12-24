// The Suggested page's rules (gui/src/state/suggested.ts): several tasks as one session, and how they're grouped; and
// what it asks the server for (suggestions.list, session.suggestionCard).
import { afterAll, describe, expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
afterAll(() => iso.cleanup());
const { ageOf, apart, plainTitle, sectioned, together, togetherCalls } = await import("../gui/src/state/suggested");
const { suggestionsOnServers } = await import("../src/server/far-search");
const { validNote } = await import("../src/agent/suggestion-notes");
const { Engine } = await import("../src/server/engine");
const { Session } = await import("../src/agent/session");
import type { SuggestionCard, SuggestionRow } from "../src/server/protocol";

const row = (session: string, id: string, extra: Partial<SuggestionRow> = {}): SuggestionRow => ({ session, id, title: `Task ${id}`, at: 1, project: "/p/a", ...extra });
const card = (title: string, prompt: string): SuggestionCard => ({ from: { title: "S", cwd: "/p/a", git: true }, suggestion: { id: title, title, prompt, why: "Saw it.", at: 1, state: "pending" } });

describe("several as one session", () => {
    test("one title within its limit, cut between words, and every prompt under its own", () => {
        const c = together([card("Sub-agent's view shows Claude Code's internal wrapper text as its reply", "Do A."), card("B", "Do B.")]);
        expect(c.suggestion.title.length).toBeLessThanOrEqual(80);
        expect(c.suggestion.title).toBe("Sub-agent's view shows Claude Code's internal wrapper text as its… and 1 more");
        expect(c.suggestion.prompt).toContain("## 1. Sub-agent's view");
        expect(c.suggestion.prompt).toContain("## 2. B\n\nDo B.");
    });
    test("only from one project on one machine", () => {
        expect(apart([row("s1", "a"), row("s2", "b")])).toBeUndefined();
        expect(apart([row("s1", "a"), row("s2", "b", { project: "/p/b" })])).toBeDefined();
        expect(apart([row("s1", "a"), row("s2", "b", { machine: "box" })])).toBeDefined();
    });
    test("each is claimed and told how it went with its own claim", async () => {
        const said: Record<string, unknown>[] = [];
        const calls = togetherCalls([row("s1", "a"), row("s2", "b")], async (p) => (said.push(p), { claimedAt: p.id === "s1" ? 11 : 22 }));
        await calls.suggestion({ id: "s1", suggestionId: "a", action: "claim" });
        await calls.suggestion({ id: "s1", suggestionId: "a", action: "started", claimedAt: 11 });
        expect(said.map((p) => [p.id, p.suggestionId, p.action, p.claimedAt])).toEqual([["s1", "a", "claim", undefined], ["s2", "b", "claim", undefined], ["s1", "a", "started", 11], ["s2", "b", "started", 22]]);
    });
    test("one that can't be claimed: the others are given back and nothing starts", async () => {
        const said: string[] = [];
        const calls = togetherCalls([row("s1", "a"), row("s2", "b")], async (p) => {
            said.push(`${p.suggestionId}:${p.action}`);
            if (p.suggestionId === "b") throw new Error("It's already started.");
            return { claimedAt: 1 };
        });
        await expect(calls.suggestion({ action: "claim" })).rejects.toThrow("already started");
        expect(said).toEqual(["a:claim", "b:claim", "a:failed"]);
    });
});

test("grouped by the day it was suggested", () => {
    const now = new Date(2026, 5, 10, 9).getTime();
    const h = 3600_000;
    expect([now - h, now - 10 * h, now - 72 * h, now - 400 * h].map((at) => ageOf(at, now))).toEqual(["Today", "Yesterday", "Past week", "Older"]);
});

describe("sorted by an agent", () => {
    const note = (level: string, rank: number, extra = {}) => validNote({ level, kind: "broken", title: `Plain ${rank}`, text: "What happens.", rank, ...extra })!;
    test("most important first, one suggested since on top, tests and what's done apart", () => {
        const rows = [row("s", "a", { note: note("later", 5) }), row("s", "b", { note: note("now", 2) }), row("s", "c"), row("s", "d", { note: note("now", 1) }), row("s", "e", { note: note("later", 4, { kind: "tests" }) }), row("s", "f", { note: note("done", 9, { done: "Fixed in #1" }) })];
        expect(sectioned(rows).map((g) => [g.name, g.items.map((r) => r.id)])).toEqual([["New", ["c"]], ["Fix first", ["d", "b"]], ["Later", ["a"]], ["Only affects tests", ["e"]], ["Nothing left to do", ["f"]]]);
        expect(rows.map(plainTitle)).toEqual(["Plain 5", "Plain 2", "Task c", "Plain 1", "Plain 4", "Plain 9"]);
    });
    test("never sorted: by day", () => expect(sectioned([row("s", "a", { at: Date.now() })])).toMatchObject([{ name: "Today" }]));
    test("a note is held to its shape", () => {
        expect(validNote({ level: "urgent", kind: "broken", title: "x" })).toBeUndefined();
        expect(validNote({ level: "now", kind: "broken", title: " " })).toBeUndefined();
        expect(validNote({ level: "now", kind: "broken", title: `a\n${"b".repeat(200)}`, text: 3, done: "no" })).toEqual({ level: "now", kind: "broken", title: `a ${"b".repeat(78)}`, text: "", rank: 0 });
    });
});

test("a server's list is held to its shape; one that doesn't answer is named", async () => {
    const ok = { ask: async () => ({ rows: [row("s1", "a"), { session: "../x", id: "b" }, null], silent: [] }) };
    const bad = { ask: async () => Promise.reject(new Error("unknown method")) };
    const r = await suggestionsOnServers(new Map([["box", ok], ["old", bad]]));
    expect(r.rows).toEqual([row("s1", "a", { machine: "box" })]);
    expect(r.silent).toEqual(["old"]);
});

test("the server lists what waits, and reads a card without opening its session", async () => {
    const cwd = realpathSync(tempDir("suggested-"));
    const s = Session.create(cwd);
    s.push({ role: "user", content: [{ type: "text", text: "hi" }], meta: { kind: "prompt" } } as never);
    s.setSuggestion({ id: "t1", title: "Fix it", prompt: "Do it.", why: "Saw it.", at: Date.now(), state: "pending", ...s.suggestionAt() });
    s.release();
    const engine = new Engine({ log: () => undefined } as never);
    const id = s.meta.id;
    const got = engine.suggestionCard(id, "t1");
    expect(got.suggestion).toMatchObject({ id: "t1", title: "Fix it", prompt: "Do it.", state: "pending" });
    expect(got.from).toMatchObject({ cwd, git: false });
    expect(engine.runtimes.has(id)).toBe(false);
    expect(() => engine.suggestionCard(id, "nope")).toThrow("gone");
    expect(engine.waitingSuggestions()).toEqual([]);
    engine.openSession(id);
    engine.suggestionsKept(engine.runtimes.get(id)!);
    expect(engine.waitingSuggestions()).toMatchObject([{ session: id, id: "t1", title: "Fix it" }]);
    expect(engine.waitingSuggestions()[0]!.note).toBeUndefined();
    writeFileSync(join(process.env.CAVVY_HOME!, "suggested-notes.json"), JSON.stringify({ [`${id}#t1`]: { level: "now", kind: "lost", title: "It's lost", text: "Why.", rank: 1 } }));
    expect(engine.waitingSuggestions()[0]!.note).toEqual({ level: "now", kind: "lost", title: "It's lost", text: "Why.", rank: 1 });
    await engine.stop?.();
});
