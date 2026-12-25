// What an agent says of suggested tasks (src/agent/suggestion-notes.ts, src/tools/suggestion-note-tools.ts): the user
// tags one in a message (@"title"), its agent gets it in full and may update its note, and only its; a sort session
// may note them all; the list in windows follows. Nothing is started or dismissed by any of it.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import type { ServerEvent, SuggestionList, SuggestionMatch } from "../src/server/protocol";

const iso = isolate();
const { Engine } = await import("../src/server/engine");
const { startMockLlm } = await import("../scripts/mock-llm");
const { createDemoProject } = await import("../scripts/demo-project");
const { ReadSuggestionsTool, NoteSuggestionsTool, NOTE_TOOL_NAMES } = await import("../src/tools/suggestion-note-tools");
const { changedNote, noteRef } = await import("../src/agent/suggestion-notes");
const { quotedTags, tagKey, tagText } = await import("../src/agent/suggestion-tags");
const { servedUrl } = await import("../src/backends/claude-args");
const { Session } = await import("../src/agent/session");

const mock = startMockLlm({ delayMs: 0 });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku", notifyAfterSeconds: 0 }));
const sent: ServerEvent[] = [];
const client = { subs: new Set<string>(), send: (m: ServerEvent) => sent.push(m) } as never;
const engine = new Engine({ listModels: async () => [] });
engine.clients.add(client);
const project = realpathSync(createDemoProject(tempDir("notes-app-"), { git: false }));
afterAll(() => {
    engine.stop();
    mock.stop();
    rmSync(project, { recursive: true, force: true });
    iso.cleanup();
});
const call = <T = any>(method: import("../src/server/protocol").Method, params: Record<string, unknown>) => engine.handle(client, method, params) as Promise<T>;
type Rt = Awaited<ReturnType<typeof engine.createSession>>;
async function until(pred: () => boolean, ms = 15_000) {
    const end = Date.now() + ms;
    while (!pred()) {
        if (Date.now() > end) throw new Error("timed out");
        await Bun.sleep(20);
    }
}
async function session() {
    const rt = await engine.createSession(project, { mode: "acceptEdits" });
    await rt.ready;
    return rt;
}
async function say(rt: Rt, text: string) {
    const n = rt.snapshot().turns.length;
    await rt.send(text);
    await until(() => rt.snapshot().turns.length > n && rt.idle);
}
const run = (rt: Rt, tool: { run(i: any, c: never): any }, input: unknown) => tool.run(input, { state: rt.toolState, signal: new AbortController().signal } as never) as Promise<{ content: string; isError?: boolean }>;
const toolNames = (rt: Rt) => rt.tools().map((t) => t.name).filter((n) => NOTE_TOOL_NAMES.includes(n));
const listed = async () => (await call<SuggestionList>("suggestions.list", {})).rows;
const lastUser = (rt: Rt) => rt.session.messages.filter((m) => m.role === "user" && (m.meta?.kind ?? "prompt") === "prompt").at(-1)!.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n---\n");

// Two suggested in one session, by the mock's two scenarios.
const from = await session();
await say(from, "suggestdemo twice");
await say(from, "suggestbug while you read the auth module");
const TIMEOUT = "Session timeout ignores its setting";

test("a tag: written with single quotes inside, found however it's quoted and cased", () => {
    expect(tagText('Opening "a b" loses it')).toBe(`@"Opening 'a b' loses it"`);
    expect(tagKey('Opening "A b"  loses it')).toBe(tagKey("opening 'a b' loses it"));
    expect(quotedTags('see @"One thing" and @"Two" and @"One thing", not me@"x" or @"open')).toEqual(["One thing", "Two"]);
});

test("the @ list: every word in the title, whatever the order; none that isn't waiting", async () => {
    const find = (query: string, cwd = project) => call<SuggestionMatch[]>("suggestions.find", { cwd, query });
    expect((await find("")).length).toBe(3);
    expect(await find("setting TIMEOUT")).toEqual([{ title: TIMEOUT }]);
    expect(await find("nothing like it")).toEqual([]);
    expect(await find("", iso.home)).toEqual([]);
});

test("a tagged task comes with the message in full, and only it can be noted from there", async () => {
    const rt = await session();
    expect(toolNames(rt)).toEqual([]);
    await say(rt, "hello");
    expect(toolNames(rt)).toEqual([]);
    await say(rt, `Is @"${TIMEOUT.toLowerCase()}" real?`);
    const text = lastUser(rt);
    const row = (await listed()).find((r) => r.title === TIMEOUT)!;
    const ref = noteRef(`${row.session}#${row.id}`);
    expect(text).toContain(`## ${ref} · ${TIMEOUT}`);
    expect(text).toContain("the session timeout is hard-coded to 30 minutes");
    expect(text).toContain("don't start fixing it unless they say so");
    expect(JSON.stringify(rt.snapshot().turns)).toContain(`Attached “${TIMEOUT}”`);
    expect(toolNames(rt)).toEqual(["ReadSuggestions", "NoteSuggestions"]);

    // The first note needs the lot; after it, only what changed.
    expect(await run(rt, NoteSuggestionsTool, { notes: [{ ref, sure: "Seen." }] })).toMatchObject({ isError: true, content: expect.stringContaining("needed the first time") });
    sent.length = 0;
    expect((await run(rt, NoteSuggestionsTool, { notes: [{ ref, level: "next", kind: "broken", title: "Changing the timeout does nothing", text: "You're signed out after 30 minutes whatever you set." }] })).content).toBe("Saved the note.");
    expect(sent.some((e) => e.type === "suggestions.changed")).toBe(true);
    await run(rt, NoteSuggestionsTool, { notes: [{ ref, sure: "Read in the code; not seen happening." }] });
    expect((await listed()).find((r) => r.title === TIMEOUT)!.note).toMatchObject({ level: "next", title: "Changing the timeout does nothing", sure: "Read in the code; not seen happening." });
    expect(statSync(join(iso.home, "suggested-notes.json")).mode & 0o777).toBe(0o600);

    // Another one of the project's isn't this session's to change, nor to read.
    const other = (await listed()).find((r) => r.title !== TIMEOUT)!;
    const theirs = noteRef(`${other.session}#${other.id}`);
    expect(await run(rt, NoteSuggestionsTool, { notes: [{ ref: theirs, level: "done", kind: "tests", title: "x", text: "y", done: "z" }] })).toMatchObject({ isError: true });
    expect(await run(rt, ReadSuggestionsTool, { refs: [theirs] })).toMatchObject({ isError: true });
    expect((await listed()).find((r) => r.id === other.id)!.note).toBeUndefined();

    // Tagged by its plain title from here on; the session keeps its say when it's opened again.
    expect(await call<SuggestionMatch[]>("suggestions.find", { cwd: project, query: "changing" })).toEqual([{ title: "Changing the timeout does nothing" }]);
    const again = await session();
    await say(again, 'And @"Changing the timeout does nothing"?');
    expect(lastUser(again)).toContain(`## ${ref}`);
    expect([...Session.load(rt.session.path, { persist: false } as never).tagged]).toEqual([`${row.session}#${row.id}`]);
    // Nothing was dismissed or started.
    expect((await listed()).length).toBe(3);
}, 30_000);

test("a tag in a message that steers a turn: its details go with it, and its turn says so", async () => {
    const rt = await session();
    void rt.send("suggestbug while you read the auth module");
    await until(() => rt.busy);
    const row = (await listed()).find((r) => r.title === TIMEOUT)!;
    await rt.send(`and @"${TIMEOUT}"?`, undefined, false, "steer");
    await until(() => rt.idle);
    const steered = rt.session.messages.flatMap((m) => (m.role === "user" ? m.content : [])).flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
    expect(steered.split(`## ${noteRef(`${row.session}#${row.id}`)} · `).length).toBe(2);
    // An API model reads its tools with each request: it has them already.
    expect(steered).toContain("save that with NoteSuggestions");
    const turn = rt.snapshot().turns.find((t) => t.prompt?.text.startsWith("and @"))!;
    expect(turn.prompt!.steered).toBe(true);
    expect(JSON.stringify(turn.blocks)).toContain("Attached “");
    expect(toolNames(rt)).toEqual(["ReadSuggestions", "NoteSuggestions"]);
}, 30_000);

test("Claude Code is told of a tool offered in the middle of a session: Cavvy's server has another address then", () => {
    const at = (url: string, ...tools: string[]) => servedUrl({ url, tools } as never);
    expect(at("http://127.0.0.1:1/mcp?cli=claude-code", "a")).toStartWith("http://127.0.0.1:1/mcp?cli=claude-code&tools=");
    expect(at("http://127.0.0.1:1/mcp", "a")).toBe(at("http://127.0.0.1:1/mcp", "a"));
    expect(at("http://127.0.0.1:1/mcp", "a", "b")).not.toBe(at("http://127.0.0.1:1/mcp", "a"));
});

test("a quoted path stays a path, and a name nothing has brings nothing", async () => {
    mkdirSync(join(project, "my notes"));
    writeFileSync(join(project, "my notes", "a b.md"), "words in it");
    const rt = await session();
    await say(rt, 'Read @"my notes/a b.md" and @"No such thing"');
    expect(lastUser(rt)).toContain("words in it");
    expect(toolNames(rt)).toEqual([]);
}, 20_000);

test("a sort session: one a project, with a say in every waiting task and their order; the list says it's at it", async () => {
    sent.length = 0;
    await expect(call("suggestions.sort", { project, model: "nowhere:no-such" })).rejects.toThrow();
    const [a, b] = await Promise.all([1, 2].map(() => call<{ sessionId: string }>("suggestions.sort", { project, model: "mock:mock-opus" })));
    expect(a!.sessionId).toBe(b!.sessionId);
    const rt = engine.runtimes.get(a!.sessionId)!;
    await until(() => rt.idle);
    // Told as it began and as it stopped.
    expect(sent.filter((e) => e.type === "suggestions.changed").length).toBe(2);
    expect((await call<SuggestionList>("suggestions.list", {})).sorting).toEqual([]);
    // Its turn over with a sub-agent still at work, whose report starts the next: it goes on, and there's no second one.
    const helper = { id: "bg-1", provider: "fake-cli", kind: "agent" as const, label: "Check two", toolUseId: "toolu_1", startedAt: Date.now(), stoppable: true };
    rt.toolState.background!.report({ ...helper, status: "running" });
    await until(() => sent.filter((e) => e.type === "suggestions.changed").length === 3);
    expect((await call<SuggestionList>("suggestions.list", {})).sorting!.map((s) => s.session)).toEqual([rt.id]);
    expect(await call<{ sessionId: string }>("suggestions.sort", { project, model: "mock:mock-opus" })).toEqual({ sessionId: rt.id });
    rt.toolState.background!.report({ ...helper, status: "done", endedAt: Date.now() });
    await until(() => sent.filter((e) => e.type === "suggestions.changed").length === 4);
    expect((await call<SuggestionList>("suggestions.list", {})).sorting).toEqual([]);
    expect(rt.title).toBe("Sort suggested tasks");
    expect(toolNames(rt)).toEqual(["ReadSuggestions", "NoteSuggestions"]);

    const all = await run(rt, ReadSuggestionsTool, {});
    expect(all.content).toContain("3 suggested tasks");
    expect(all.content).toContain("Change no files");
    const rows = await listed();
    const refs = rows.map((r) => noteRef(`${r.session}#${r.id}`));
    for (const ref of refs) expect(all.content).toContain(ref);
    await run(rt, NoteSuggestionsTool, { notes: rows.map((r, i) => ({ ref: refs[i], level: "now", kind: "broken", title: `Plain ${i}`, text: "What happens." })) });
    await run(rt, NoteSuggestionsTool, { order: [...refs].reverse() });
    const ranks = (await listed()).map((r) => [noteRef(`${r.session}#${r.id}`), r.note!.rank] as const).sort((x, y) => x[1] - y[1]);
    expect(ranks.map((x) => x[0])).toEqual([...refs].reverse());
    // A tag names one by its title: a second one can't take it, unless it's the same thing over again.
    expect(await run(rt, NoteSuggestionsTool, { notes: [{ ref: refs[1], title: "plain 0" }] })).toMatchObject({ content: expect.stringContaining("another task has that title") });
    expect(await run(rt, NoteSuggestionsTool, { notes: [{ ref: refs[1], title: rows[0]!.title }] })).toMatchObject({ content: expect.stringContaining("another task has that title") });
    expect((await listed())[1]!.note!.title).toBe("Plain 1");
    // Kept in the first line, so it's still one when it's opened again.
    expect(JSON.parse(readFileSync(rt.session.path, "utf-8").split("\n")[0]!).sorts).toBe(true);
}, 30_000);

test("a note: done needs its why, and what isn't said again stays", () => {
    const had = { level: "next", kind: "visual", title: "T", text: "X", when: "Always", rank: 4 } as const;
    expect(changedNote(had, { ref: "r", level: "done" }, 9)).toBe("done says why nothing is left to do");
    expect(changedNote(had, { ref: "r", level: "done", done: "Fixed already" }, 9)).toEqual({ ...had, level: "done", done: "Fixed already" });
    expect(changedNote(undefined, { ref: "r", level: "bad" as never, kind: "visual", title: "T", text: "X" }, 9)).toBeString();
});
