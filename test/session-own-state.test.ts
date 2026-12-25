// What's one session's (or one turn's) alone: the window its CLI says a model has, and where the running turn started.
import { afterAll, expect, spyOn, test } from "bun:test";
import { appendFileSync, closeSync, mkdirSync, openSync, writeFileSync, writeSync } from "fs";
import { dirname } from "path";
import { answers } from "../gui/src/lib/server-answer";
import { wireReplacer } from "../src/server/timeline";
import type { ModelInfo, ProviderClient } from "../src/providers/types";
import { isolate, tempDir } from "./helpers/isolate";

const { cleanup } = isolate();
afterAll(cleanup);
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { PermissionChecker } = await import("../src/permissions/checker");
const { listAllSessions } = await import("../src/agent/session-list");
const { heads, MAX_LINE_BYTES, sessionHead } = await import("../src/agent/session-heads");
const { forkSession } = await import("../src/agent/fork");
const { readSegments, uiLogFile } = await import("../src/server/history");
const { Engine } = await import("../src/server/engine");
const { searchSessions } = await import("../src/server/search");
const { toolStateOf } = await import("../src/agent/history-digest");
const { RunningTurn } = await import("../src/server/running-turn");
const { baseCli } = await import("../src/backends/defs");

function agentOn(model: ModelInfo) {
    const cwd = tempDir("own-state-");
    const settings = {};
    return new Agent({
        session: Session.create(cwd, { persist: false }),
        model,
        client: {} as ProviderClient,
        settings: () => settings,
        checker: new PermissionChecker(() => settings, cwd),
        tools: [],
        mode: { get: () => "default", set() {} },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map() },
        host: { drainQueued: () => [], emit() {}, ui: {} },
    });
}

test("the window a CLI says a model has is that session's: no other's, and a new listing keeps it", () => {
    const listed: ModelInfo = { provider: "claude-code", id: "opus", contextWindow: 200_000 };
    const [one, two] = [agentOn(listed), agentOn(listed)];
    one.backend.stream.usage({ inputTokens: 1, outputTokens: 1 }, { contextWindow: 1_000_000 });
    expect(one.model.contextWindow).toBe(1_000_000);
    expect([two.model.contextWindow, listed.contextWindow]).toEqual([200_000, 200_000]);
    expect(one.modelDetails({ ...listed, name: "Opus" })).toEqual({ ...listed, name: "Opus", contextWindow: 1_000_000 });
    // Picked again, it's the same model; on another account it may not be.
    expect(one.setModel(listed, {} as ProviderClient).contextWindow).toBe(1_000_000);
    one.accountChanged("claude-code");
    expect(one.model).toEqual(listed);
    // Its CLI says it afresh, mid-turn too where none is listed.
    const unlisted = agentOn({ provider: "claude-code", id: "opus" });
    unlisted.backend.stream.usage({ inputTokens: 1, outputTokens: 1 }, { contextWindow: 1_000_000 });
    unlisted.accountChanged("codex");
    expect(unlisted.model.contextWindow).toBe(1_000_000);
    unlisted.accountChanged("claude-code");
    expect(unlisted.model.contextWindow).toBeUndefined();
    // With another key it's asked the same model, as listed and as said.
    one.backend.stream.usage({ inputTokens: 1, outputTokens: 1 }, { contextWindow: 1_000_000 });
    one.clientChanged({} as ProviderClient);
    expect(one.model.contextWindow).toBe(1_000_000);
    one.accountChanged("claude-code");
    expect(one.model.contextWindow).toBe(200_000);
    one.backend.stream.usage({ inputTokens: 1, outputTokens: 1 }, { contextWindow: 1_000_000 });
    // Another model's is its own.
    one.setModel({ provider: "claude-code", id: "haiku" }, {} as ProviderClient);
    expect(one.modelDetails({ provider: "claude-code", id: "haiku", contextWindow: 100 }).contextWindow).toBe(100);
});

test("a session's saved lines that aren't what they should be change nothing", () => {
    const cwd = tempDir("own-state-");
    const s = Session.create(cwd);
    s.setTitle("Kept");
    s.setModel("claude-code:opus");
    s.push({ role: "user", content: [{ type: "text", text: "hi" }], meta: { kind: "prompt" } });
    s.recordUsage("claude-code:opus", { inputTokens: 5, outputTokens: 1 }, 0.5);
    const bad = [{ t: "title", title: {} }, { t: "model", model: 7 }, { t: "rewind" }, { t: "rewind", count: "0" }, { t: "usage", model: "claude-code:opus", usage: null, cost: 1 }, { t: "usage", model: "claude-code:opus", usage: { inputTokens: "x" }, cost: "y" }, { t: "meta", id: 4 }];
    appendFileSync(s.path, bad.map((l) => `${JSON.stringify(l)}\n`).join(""));
    const read = Session.load(s.path);
    expect([read.meta.id, read.title, read.model, read.messages.length, read.cost]).toEqual([s.meta.id, "Kept", "claude-code:opus", 1, 0.5]);
    expect(read.usageByModel.get("claude-code:opus")!.usage.inputTokens).toBe(5);
});

test("a line that isn't what it says is skipped by everything that reads the file: opened, listed, searched, forked and shown the same", async () => {
    const cwd = tempDir("own-state-");
    const s = Session.create(cwd);
    const say = (text: string) => s.push({ role: "user", content: [{ type: "text", text }], meta: { kind: "prompt" } });
    say("first words");
    s.setModel("claude-code:opus");
    const reply = { role: "assistant", content: [{ type: "text", text: "a reply" }], provider: "claude-code", model: "opus" };
    const bad = [
        { t: "msg", m: { role: "assistant", provider: "claude-code", model: "opus" } }, { t: "msg", m: null }, { t: "msg", m: { role: "system", content: [] } }, { t: "msg", m: { role: "assistant", content: "x" } },
        { t: "rewind", count: "0" }, { t: "rewind", count: -1 }, { t: "withdraw", index: "0" }, { t: "withdraw", index: null }, { t: "title", title: { a: 1 } }, { t: "model", model: 7 }, { t: "imagesRefused", model: "m", indexes: null }, { t: "import", source: 1 }, { t: "meta", id: 4 }, null, 7,
        // Its parts that can't be read are left out of it, and it still counts.
        { t: "msg", m: { ...reply, content: [null, { type: "text" }, { type: "tool_call", id: 5 }, ...reply.content] } }, { t: "msg", m: { role: "user", content: [{ type: "text", text: "second words" }, { type: "tool_result" }], meta: { kind: "prompt", display: {}, imagesRefused: "m" } } },
        { t: "msg", m: { ...reply, content: [{ type: "file", kind: { toString: null }, name: "x" }, { type: "tool_call", id: "c", name: "TodoWrite", input: null }, { type: "text", text: "third words" }], raw: { anthropic: [null] } } },
        { t: "msg", m: { role: "user", content: [{ type: "text", text: "fourth words" }, { type: "tool_result", toolCallId: "c", content: "ok", images: [null] }], meta: { kind: "summary", compactedState: {}, peers: [null], from: {}, asked: { what: 1 }, resends: [4], imagesRefused: [{}], steered: true } } },
        // A kind of part a newer version writes stays.
        { t: "msg", m: { ...reply, content: [{ type: "new", x: 1 }, { type: "file", kind: "saved", name: "a.zip", size: 1, path: "/a.zip" }] } },
    ];
    appendFileSync(s.path, bad.map((l) => `${JSON.stringify(l)}\n`).join(""));
    const read = Session.load(s.path);
    expect(read.messages.map((m) => m.content.map((p) => p.type))).toEqual([["text"], ["text"], ["text"], ["text"], ["text"], ["new", "file"]] as never);
    expect([read.title, read.model, read.messages[2]!.role === "user" && read.messages[2]!.meta]).toEqual([undefined, "claude-code:opus", { kind: "prompt" }]);
    expect(read.messages[4]!.meta).toEqual({ kind: "summary", steered: true } as never);
    expect(toolStateOf(read.messages)).toEqual({ todos: [] });
    expect(listAllSessions().find((x) => x.id === s.meta.id)).toMatchObject({ messages: 6, title: "first words", model: "claude-code:opus" });
    expect(readSegments(s.path).map((x) => x.messages)).toEqual([read.messages]);
    expect(forkSession(read, { cut: 6 }).messages.map((m) => m.content)).toEqual(read.messages.map((m) => m.content));
    for (const [i, words] of ["first words", "a reply", "second words", "third words"].entries()) expect((await searchSessions(words)).hits.filter((h) => h.id === s.meta.id).map((h) => h.index)).toEqual([i]);
});

test("after a compaction, what's odd in the to-do list costs neither the rest of the list nor the approved plan", () => {
    const s = Session.create(tempDir("own-state-"));
    const text = [{ type: "text", text: "summary" }];
    const said = (compactedState: unknown) => {
        s.push({ role: "user", content: text, meta: { kind: "summary", compactedState } } as never);
        return toolStateOf(Session.load(s.path, { persist: false }).messages);
    };
    s.push({ role: "user", content: [{ type: "text", text: "go" }], meta: { kind: "prompt" } });
    const one = { content: "One", status: "in_progress", activeForm: "Doing one" };
    const two = { content: "Two", status: "pending" };
    // A model can send null for what's optional: it's kept as it came.
    expect(said({ todos: [one, { ...two, activeForm: null }], approvedPlan: "The plan" })).toEqual({ todos: [one, { ...two, activeForm: null }], approvedPlan: "The plan" } as never);
    expect(said({ todos: [one, { ...two, activeForm: 5 }, { content: "Three", status: "cancelled" }, null], approvedPlan: "The plan" })).toEqual({ todos: [one, two], approvedPlan: "The plan" } as never);
    expect(said({ todos: [one], approvedPlan: 7 })).toEqual({ todos: [one] } as never);
    expect(said({ todos: {}, approvedPlan: "The plan" })).toEqual({ todos: [], approvedPlan: "The plan" });
    // One of the calls that wrote the list, read again (a window refuses a list with anything else in it).
    s.push({ role: "assistant", content: [{ type: "tool_call", id: "t", name: "TodoWrite", input: { todos: [{}, one, null, { ...two, activeForm: null }, { content: 4, status: "pending" }] } }], provider: "gemini", model: "m", stopReason: "tool_use" });
    s.push({ role: "user", content: [{ type: "tool_result", toolCallId: "t", toolName: "TodoWrite", content: "ok" }], meta: { kind: "tool_results" } });
    expect(toolStateOf(Session.load(s.path, { persist: false }).messages).todos).toEqual([one, two] as never);
    s.release();
});

test("a session whose files are damaged opens in a window, without what can't be read", async () => {
    const cwd = tempDir("own-state-");
    const s = Session.create(cwd);
    s.push({ role: "user", content: [{ type: "text", text: "go" }], meta: { kind: "prompt" } });
    s.push({ role: "assistant", content: [{ type: "text", text: "all of it" }], provider: "claude-code", model: "opus" });
    appendFileSync(s.path, `${JSON.stringify({ t: "msg", m: { role: "user", content: [{ type: "text", text: "next" }], meta: { kind: "reminder", peers: [null, { from: null, text: "x" }] } } })}\n`);
    s.release();
    const log = uiLogFile(s.path, s.meta.id);
    mkdirSync(dirname(log), { recursive: true });
    const at = { seg: 0, index: 0 };
    const step = (block: unknown) => ({ t: "step", ...at, block });
    const records = [
        { t: "turn", ...at, at: 1 }, step({ t: "text", id: "good", text: "kept" }), step({ t: "text", id: "no-text" }), step({ t: "tool", id: "no-title", name: "Read" }), step({ id: "no-kind" }), step({ t: "tool", id: "bad-sub", name: "Task", title: "Task", status: "done", sub: { tools: [null] } }), { t: "state", contextTokens: "many" }, { t: "step", block: { t: "text", id: "nowhere", text: "x" } },
        { t: "agent", id: 5 }, { t: "agent", agent: { id: "a" } }, { t: "blocks", ...at, blocks: [null] }, { t: "tool" }, { t: "state", effort: null }, null, 7, { t: "turn", ...at, at: 1, end: 2, status: "done" },
    ];
    writeFileSync(log, `${records.map((r) => JSON.stringify(r)).join("\n")}\n{"t":"st`);
    const engine = new Engine({ startCwd: cwd, listModels: async () => [] });
    try {
        const client = { subs: new Set<string>(), send() {} };
        const opened = JSON.parse(JSON.stringify(await engine.handle(client, "session.open", { id: s.meta.id }), wireReplacer));
        expect(answers("session.open", opened)).toBe(true);
        expect(opened.turns.flatMap((t: { blocks: { t: string; text?: string }[] }) => t.blocks.map((b) => [b.t, b.text]))).toEqual([["text", "kept"]]);
    } finally {
        await engine.stop();
    }
});

test("how a session's last message left it is what that message holds, however it's written", async () => {
    const ending = (line: string) => {
        const s = Session.create(tempDir("own-state-"));
        s.push({ role: "user", content: [{ type: "text", text: "go" }], meta: { kind: "prompt" } });
        appendFileSync(s.path, line + "\n");
        return { file: s.path, id: s.meta.id };
    };
    const call = (c: object) => JSON.stringify({ t: "msg", m: { role: "assistant", content: [{ type: "text", text: "umbrella" }, c], provider: "p", model: "m" } });
    const last = (line: string) => sessionHead(ending(line).file).last;
    expect(last(call({ type: "tool_call", id: "c", name: "Read", input: {} }))).toBe("open");
    // One that can't be read isn't there when the session is opened.
    expect(last(call({ type: "tool_call", name: "Read", input: {} }))).toBe("done");
    expect(last(call({ type: "tool_call", id: "c", name: "Read" }))).toBe("done");
    // A note written as the turn ends leaves it as that reply did.
    const note = JSON.stringify({ t: "msg", m: { role: "user", content: [{ type: "text", text: "stopped" }], meta: { kind: "reminder", ended: true } } });
    expect(last(`${call({ type: "tool_call", name: "Read", input: {} })}\n${note}`)).toBe("done");
    expect(last(`${call({ type: "tool_call", id: "c", name: "Read", input: {} })}\n${note}`)).toBe("open");
    // Its fields in another order: the same message, listed and found.
    const other = ending(JSON.stringify({ m: { content: [{ text: "parasol", type: "text" }], role: "assistant", provider: "p", model: "m" }, t: "msg" }));
    expect(sessionHead(other.file)).toMatchObject({ count: 2, last: "done" });
    expect((await searchSessions("parasol")).hits.map((h) => [h.id, h.index])).toEqual([[other.id, 1]]);
});

test("a head counts the lines opening reads: one ended as Windows ends them, and a last one whose newline never came", () => {
    const line = (text: string, meta?: object) => JSON.stringify({ t: "msg", m: { role: meta ? "user" : "assistant", content: [{ type: "text", text }], ...(meta ? { meta } : { provider: "p", model: "m" }) } });
    const s = Session.create(tempDir("own-state-"));
    s.push({ role: "user", content: [{ type: "text", text: "go" }], meta: { kind: "prompt" } });
    appendFileSync(s.path, `${line("one")}\r\n`);
    expect(sessionHead(s.path)).toMatchObject({ count: 2, last: "done" });
    appendFileSync(s.path, line("two").slice(0, -4));
    expect(sessionHead(s.path).count).toBe(2);
    appendFileSync(s.path, line("two").slice(-4));
    expect(sessionHead(s.path)).toMatchObject({ count: 3, last: "done" });
    // Counted once, whatever comes after.
    appendFileSync(s.path, `\n${line("next", { kind: "prompt" })}\n`);
    expect(sessionHead(s.path)).toMatchObject({ count: 4, last: "open" });
    s.release();
    expect(Session.load(s.path).messageCount).toBe(4);
});

test("a last line without its newline that's too long to read isn't read, whatever of it was looked at", () => {
    const s = Session.create(tempDir("own-state-"));
    s.push({ role: "user", content: [{ type: "text", text: "go" }], meta: { kind: "prompt" } });
    // As it would be if it were all there: only how long it is keeps it from being taken in whole.
    const [start, end] = JSON.stringify({ t: "msg", m: { role: "assistant", content: [{ type: "text", text: "|" }], provider: "p", model: "m" } }).split("|") as [string, string];
    const fd = openSync(s.path, "a");
    writeSync(fd, start);
    const piece = Buffer.alloc(1024 * 1024, 120);
    for (let i = 0; i < 64; i++) writeSync(fd, piece);
    writeSync(fd, end);
    closeSync(fd);
    const alloc = spyOn(Buffer, "alloc");
    try {
        expect(sessionHead(s.path).count).toBe(1);
        expect(Math.max(...alloc.mock.calls.map(([n]) => n))).toBeLessThan(MAX_LINE_BYTES);
    } finally {
        alloc.mockRestore();
    }
});

test("a reply whose provider, model or usage can't be read keeps its words, and the session goes on", () => {
    const s = Session.create(tempDir("own-state-"));
    s.push({ role: "user", content: [{ type: "text", text: "go" }], meta: { kind: "prompt" } });
    const m = { role: "assistant", content: [{ type: "text", text: "words" }] };
    const whole = { ...m, provider: "claude-code", model: "opus", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 2 } };
    for (const x of [{ ...m, provider: 7, model: "opus" }, m, { ...whole, usage: null }, { ...whole, usage: { inputTokens: "1" }, stopReason: {} }, whole, { ...whole, usage: { ...whole.usage, cost: "1" } }, { ...whole, usage: { ...whole.usage, fastMode: "false" } }, { ...whole, usage: { ...whole.usage, billing: "free" } }]) appendFileSync(s.path, `${JSON.stringify({ t: "msg", m: x })}\n`);
    s.release();
    const read = Session.load(s.path);
    const { usage: _, ...unused } = whole;
    const { stopReason: __, ...bare } = unused;
    expect(read.messages.slice(1)).toEqual([{ ...m, provider: "", model: "opus" }, { ...m, provider: "", model: "" }, unused, bare, whole, unused, unused, unused] as never);
    // What every reply is asked as a conversation is sent on: whose it was.
    expect(read.messages.slice(1).map((x) => x.role === "assistant" && baseCli(x.provider))).toEqual(["", "", "claude-code", "claude-code", "claude-code", "claude-code", "claude-code", "claude-code"]);
});

test("what an earlier version counted in a file is counted anew once the file grows", () => {
    const s = Session.create(tempDir("own-state-"));
    s.push({ role: "user", content: [{ type: "text", text: "go" }], meta: { kind: "prompt" } });
    expect(sessionHead(s.path).count).toBe(1);
    const kept = heads.get(s.path)!;
    heads.set(s.path, { ...kept, rules: undefined, head: { ...kept.head, count: 9 } });
    expect(sessionHead(s.path).count).toBe(9);
    s.push({ role: "assistant", content: [{ type: "text", text: "done" }], provider: "p", model: "m" });
    expect(sessionHead(s.path).count).toBe(2);
});

test("steers taken back leave the turn as it was: where it starts, and its checkpoint", () => {
    const turn = new RunningTurn();
    turn.begin("one", { seg: 0, index: 4 }, 7);
    expect(turn.checkpoint(8)).toBe(8);
    turn.goesOnAs("two", 8, 6);
    turn.goesOnAs("three", 9);
    expect(turn.checkpoint(9)).toBeUndefined();
    turn.goesBackTo("two");
    expect([turn.id, turn.from, turn.checkpoint(9)]).toEqual(["two", 6, 9]);
    turn.goesBackTo("one");
    expect([turn.id, turn.from, turn.checkpoint(8)]).toEqual(["one", 4, 8]);
    // Both at once, after a compaction.
    turn.goesOnAs("two", 8, 6);
    turn.goesOnAs("three", 9);
    turn.compacted();
    turn.goesBackTo("one");
    expect([turn.id, turn.from, turn.checkpoint(9)]).toEqual(["one", 0, 9]);
});
