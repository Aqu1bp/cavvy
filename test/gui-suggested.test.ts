// The Suggested page's rules (gui/src/state/suggested.ts): several tasks as one session, and how they're grouped; and
// what it asks the server for (suggestions.list, session.suggestionCard).
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { all, component, node, renderer, text } from "./helpers/gui-render";

const iso = isolate();
afterAll(() => iso.cleanup());
const { ageOf, apart, plainTitle, sectioned, together, togetherCalls } = await import("../gui/src/state/suggested");
const { suggestionsOnServers } = await import("../src/server/far-search");
const { validNote } = await import("../src/agent/suggestion-notes");
const { Engine } = await import("../src/server/engine");
const { Session } = await import("../src/agent/session");
const { findSessionAnywhere } = await import("../src/agent/session");
const { SUGGEST_LIMITS } = await import("../src/agent/suggestions");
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

/** A session's file with these waiting in it, and not open anywhere. */
function closedSession(cwd: string, ...ids: string[]) {
    const s = Session.create(cwd);
    s.push({ role: "user", content: [{ type: "text", text: "hi" }], meta: { kind: "prompt" } } as never);
    for (const id of ids) s.setSuggestion({ id, title: `Fix ${id}`, prompt: "Do it.", why: "Saw it.", at: Date.now(), state: "pending", ...s.suggestionAt() });
    s.release();
    return s.meta.id;
}

test("a session whose folder is gone, or open in a terminal: its card is read, and its answers are still taken", async () => {
    const cwd = realpathSync(tempDir("suggested-gone-"));
    const id = closedSession(cwd, "g1", "g2");
    const before = new Engine({ log: () => undefined } as never);
    before.suggestionsKept(before.openSession(id));
    await before.stop?.();
    const engine = new Engine({ log: () => undefined } as never);
    const sent: { type: string }[] = [];
    const client = { subs: new Set<string>(), send: (m: { type: string }) => sent.push(m) } as never;
    engine.clients.add(client);
    try {
        // Held, as a terminal's is: read all the same.
        const holder = Session.load(findSessionAnywhere(id)!);
        expect(engine.suggestionCard(id, "g1").suggestion.title).toBe("Fix g1");
        holder.release();

        rmSync(cwd, { recursive: true });
        sent.length = 0;
        expect(await engine.handle(client, "session.suggestion", { id, suggestionId: "g1", action: "dismissed" })).toMatchObject({ id: "g1", state: "dismissed" });
        expect(Session.peek(holder.path).suggestions.get("g1")!.state).toBe("dismissed");
        expect(engine.waitingSuggestions().filter((r) => r.session === id).map((r) => r.id)).toEqual(["g2"]);
        expect(sent.map((e) => e.type)).toEqual(expect.arrayContaining(["suggestions.changed", "sessions.upsert"]));
        const claim = (await engine.handle(client, "session.suggestion", { id, suggestionId: "g2", action: "claim" })) as { claimedAt: number };
        expect(claim).toMatchObject({ state: "starting" });
        // Let go of between the two: a terminal could open it.
        expect(engine.runtimes.has(id)).toBe(false);
        await expect(engine.handle(client, "session.suggestion", { id, suggestionId: "g1", action: "claim" })).rejects.toThrow();
    } finally {
        await engine.stop?.();
    }
});

test("a session open to be read, its folder gone: a task dismissed there leaves the list, and comes back undone", async () => {
    const cwd = realpathSync(tempDir("suggested-read-"));
    const id = closedSession(cwd, "r1", "r2");
    const before = new Engine({ log: () => undefined } as never);
    before.suggestionsKept(before.openSession(id));
    await before.stop?.();
    const engine = new Engine({ log: () => undefined } as never);
    const client = { subs: new Set<string>(), send() {} } as never;
    engine.clients.add(client);
    const waiting = () => engine.waitingSuggestions().filter((r) => r.session === id).map((r) => [r.id, r.project]);
    try {
        rmSync(cwd, { recursive: true });
        await engine.handle(client, "session.open", { id });
        expect(engine.runtimes.get(id)!.ws.absent).toBe(true);
        expect(waiting()).toEqual([["r1", cwd], ["r2", cwd]]);
        await engine.handle(client, "session.suggestion", { id, suggestionId: "r1", action: "dismissed" });
        expect(waiting()).toEqual([["r2", cwd]]);
        await engine.handle(client, "session.suggestion", { id, suggestionId: "r1", action: "pending" });
        expect(waiting()).toEqual([["r1", cwd], ["r2", cwd]]);
        // Rewound past in a terminal: gone, not waiting again.
        const rt = engine.runtimes.get(id)!;
        rt.session.setSuggestion({ ...rt.session.suggestions.get("r1")!, state: "withdrawn" });
        engine.suggestionsKept(rt);
        expect(waiting()).toEqual([["r2", cwd]]);
    } finally {
        await engine.stop?.();
    }
});

test("a server's row can't stand in for a session here, nor for another server's", async () => {
    const id = closedSession(realpathSync(tempDir("suggested-mine-")), "m1");
    const engine = new Engine({ log: () => undefined } as never);
    const box = (...ids: string[]) => ({ ask: async () => ({ rows: ids.map((s) => row(s, "x")), silent: [], sorting: ids.map((session) => ({ session, project: "/p" })) }) });
    (engine as any).serverLinks = { connectedServers: () => new Map([["one", box(id, "far-1")], ["two", box("far-1", "far-2")]]) };
    try {
        const got = (await engine.handle({ subs: new Set(), send() {} } as never, "suggestions.list", { servers: true })) as { rows: SuggestionRow[]; sorting: { session: string; machine?: string }[] };
        expect(got.rows.filter((r) => r.machine).map((r) => [r.machine, r.session])).toEqual([["one", "far-1"], ["two", "far-2"]]);
        expect(got.sorting.map((r) => [r.machine, r.session])).toEqual([["one", "far-1"], ["two", "far-2"]]);
    } finally {
        (engine as any).serverLinks = undefined;
        await engine.stop?.();
    }
});

test("over the most kept: what was dismissed goes before what waits", async () => {
    const at = Date.now();
    const kept = (id: string, state: "pending" | "dismissed", n: number) => ({ project: "/p/z", session: "old", id, title: id, state, at: at - n });
    const file = join(process.env.CAVVY_HOME!, "gui.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf-8")), suggested: [...Array.from({ length: 200 }, (_, i) => kept(`d${i}`, "dismissed", i)), ...Array.from({ length: 100 }, (_, i) => kept(`w${i}`, "pending", 1000 + i))] }));
    const id = closedSession(realpathSync(tempDir("suggested-many-")), "n1", "n2");
    const engine = new Engine({ log: () => undefined } as never);
    try {
        engine.suggestionsKept(engine.openSession(id));
        const now = JSON.parse(readFileSync(file, "utf-8")).suggested as { state: string }[];
        expect(now.length).toBe(SUGGEST_LIMITS.known);
        expect(now.filter((k) => k.state === "pending").length).toBe(102);
    } finally {
        await engine.stop?.();
    }
});

test("a sent message's tags: every quoted one, and a file only where it was attached under that very name", () => {
    const source = readFileSync(join(import.meta.dir, "../gui/src/lib/tags.tsx"), "utf-8");
    const sentText = component(source.replace(/^import .*$/gm, "").replace(/^export /gm, ""), "sentText", { tagKey: (s: string) => s });
    const drawn = (said: string, ...notices: string[]) => {
        const root = node("root");
        const dispose = renderer.render(() => sentText(said, notices), root);
        expect(text(root).replaceAll('"', "")).toBe(said.replaceAll('"', ""));
        const tags = all(root).filter((n) => n.tag === "span").map(text);
        dispose();
        return tags;
    };
    expect(drawn('Is @"Flaky" real, and @"No such one"?')).toEqual(["@Flaky", "@No such one"]);
    expect(drawn("see @a.ts, @b.ts and me@x.com", "Attached src/a.ts, b.ts")).toEqual(["@b.ts"]);
    expect(drawn("ask @timeout", "Attached “Session, timeout, ignored”")).toEqual([]);
});

test("a session two machines have a copy of: its tasks are listed once, from the machine it's on", async () => {
    const { app, setApp } = await import("../gui/src/state/app");
    const { fromItsMachine } = await import("../gui/src/state/suggested");
    const had = app.sessions;
    try {
        setApp("sessions", [{ id: "s1", machine: "two" }, { id: "s3" }] as never);
        const rows = [row("s1", "a", { machine: "one" }), row("s1", "a", { machine: "two" }), row("s2", "b", { machine: "two" }), row("s3", "c")];
        expect(rows.filter(fromItsMachine).map((r) => `${r.machine}:${r.id}`)).toEqual(["two:a", "two:b", "undefined:c"]);
    } finally {
        setApp("sessions", had);
    }
});
