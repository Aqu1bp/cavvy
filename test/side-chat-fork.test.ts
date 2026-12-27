// A side chat on Claude Code or Codex (src/agent/side-chat.ts): its CLI session is a copy of its session's, made with the first
// question, so it knows what that one knows and reads its prompt cache. The session's own CLI session and process are
// never touched, and where there's no copy to make, the conversation goes written out. Through the real Engine and the
// fake CLIs (test/fixtures/fake-claude.ts, fake-codex.ts).

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { fakeLog } from "./helpers/fake-env";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { createDemoProject } = await import("../scripts/demo-project");
const { saveAgentConfig, removeAgentConfig } = await import("../src/providers/registry");
const { Engine } = await import("../src/server/engine");
const { startMockLlm } = await import("../scripts/mock-llm");
const { clientFor } = await import("../src/providers/models");
const { forkReminder, sinceReminder } = await import("../src/agent/side-chat");
import type { SessionSnapshot } from "../src/server/protocol";

const mock = startMockLlm({ delayMs: 0 });
mkdirSync(iso.home, { recursive: true });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({}));

const engines: { stop(): Promise<void> }[] = [];
const clearFake = () => {
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
};
afterEach(async () => {
    for (const e of engines.splice(0)) await e.stop();
    clearFake();
    removeAgentConfig("claude-code");
    removeAgentConfig("codex");
});
afterAll(() => {
    mock.stop();
    iso.cleanup();
});

async function until(check: () => unknown, ms = 15_000) {
    for (const end = Date.now() + ms; !check(); await Bun.sleep(20)) if (Date.now() > end) throw new Error("timed out");
}

const log = () => fakeLog(process.env.FAKE_LOG);
/** The processes that ran turns of a session, in order (not one that lists models or writes a title). */
const spawns = () => log().filter((l) => Array.isArray(l.argv) && l.argv.includes("--permission-prompt-tool=stdio"));
const prompts = () => log().filter((l) => l.received?.type === "user").map((l) => (l.received.message.content as { text?: string }[]).map((c) => c.text ?? "").join("\n"));
const promptWith = (text: string) => prompts().find((p) => p.includes(text));
const flag = (argv: string[], name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);

/** A session on the fake Claude Code, its first prompt sent (and answered, unless `running`). */
async function claudeSession(env: Record<string, string> = {}, o: { running?: boolean } = {}) {
    clearFake();
    const bin = tempDir("side-fork-cli-");
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-claude.ts")}" "$@"\n`);
    chmodSync(join(bin, "claude"), 0o755);
    saveAgentConfig("claude-code", { path: join(bin, "claude") });
    Object.assign(process.env, { FAKE_SCENARIO: "answer", FAKE_LOG: join(tempDir("side-fork-log-"), "log.jsonl"), ...env });
    const engine = new Engine({});
    engines.push(engine);
    const c = { subs: new Set<string>(), send: () => {} } as never;
    engine.clients.add(c);
    const cwd = createDemoProject(tempDir("side-fork-proj-"), { git: false });
    const { state: { id } } = (await engine.handle(c, "session.create", { cwd })) as SessionSnapshot;
    const rt = engine.runtimes.get(id)!;
    await engine.handle(c, "models.list", { refresh: true });
    await engine.handle(c, "session.setModel", { id, ref: "claude-code:default", persist: false });
    await engine.handle(c, "session.send", { id, text: "start the work" });
    if (!o.running) await until(() => rt.idle && rt.session.messageCount >= 2);
    return { engine, c, id, rt, cwd };
}

/** The side chat opened with a question, answered. */
async function ask(s: Awaited<ReturnType<typeof claudeSession>>, text: string) {
    const { id } = (await s.engine.handle(s.c, "session.sideChat", { id: s.id, text })) as { id: string };
    const side = s.engine.runtimes.get(id)!;
    await until(() => side.idle && side.snapshot().turns.at(-1)?.prompt?.text === text);
    return side;
}

const notices = (rt: { snapshot(): SessionSnapshot }) => rt.snapshot().turns.flatMap((t) => t.blocks.flatMap((b) => (b.t === "notice" ? [b] : [])));

describe("a side chat on Claude Code", () => {
    test("runs on a copy of the session's CLI session, started as that was, and goes on in its own", async () => {
        const s = await claudeSession();
        const before = { ...s.rt.session.backends.get("claude-code")! };
        const side = await ask(s, "where is it now?");
        const [parent, copy, ...more] = spawns();
        expect(more.length).toBe(0);
        expect(flag(copy!.argv, "--resume")).toBe(before.id);
        expect(copy!.argv).toContain("--fork-session");
        // All else as the session's own: the prompt cache is read only with the same system prompt and tools.
        const rest = (argv: string[]) => argv.filter((a, i) => a !== "--fork-session" && a !== "--resume" && argv[i - 1] !== "--resume");
        expect(rest(copy!.argv)).toEqual(rest(parent!.argv));
        expect(flag(copy!.argv, "--append-system-prompt")).toContain("suggest_task");
        expect(copy!.cwd).toBe(parent!.cwd);
        // The question goes with what the copy has to be told, and not the conversation: the copy has it.
        const q = promptWith("where is it now?")!;
        // Of a session at rest Claude Code says nothing false: an interruption it has is a real one.
        expect(q).not.toContain("The session never ended or stopped.");
        expect(q).toContain("its last turn is over, and nothing is running.");
        expect(q).not.toContain("<conversation-so-far>");
        // The session's own CLI session is as it was, not marked shared, and its process goes on with it.
        expect(s.rt.session.backends.get("claude-code")).toEqual(before);
        const own = side.session.backends.get("claude-code")!;
        expect(own.id).not.toBe(before.id);
        expect(own.fork).toBeUndefined();
        await s.engine.handle(s.c, "session.send", { id: s.id, text: "carry on" });
        await until(() => promptWith("carry on") && s.rt.idle);
        await ask(s, "and since?");
        expect(spawns().length).toBe(2);
        // Told again how the session is by then, and that it has gone on; not what a copy is told once.
        const since = promptWith("and since?")!;
        expect(since).not.toContain("This is a side chat");
        expect(since).toContain("as Cavvy sees it now: its last turn is over, and nothing is running.\nIt has gone on since the conversation you have");
        expect(s.rt.session.backends.get("claude-code")!.id).toBe(before.id);
        expect(side.session.backends.get("claude-code")!.id).toBe(own.id);
    });

    test("is told what the session is doing while it works, and doesn't disturb it", async () => {
        const s = await claudeSession({ FAKE_SCENARIO: "steer-live", FAKE_TOOL_MS: "2500" }, { running: true });
        const call = () => s.rt.snapshot().turns.at(-1)?.blocks.find((b) => b.t === "tool" && b.status === "running");
        await until(call);
        const title = (call() as { title: string }).title;
        process.env.FAKE_SCENARIO = "answer";
        await ask(s, "where is it now?");
        expect(s.rt.busy).toBe(true);
        const q = promptWith("where is it now?")!;
        expect(q).toContain(`it's working on a turn.\nRunning there now:\n- ${title}`);
        expect(q).toContain("The session never ended or stopped.");
        // The CLI has the turn under way: none of it goes again.
        expect(q).not.toContain("<conversation-so-far>");
        await until(() => s.rt.idle);
        expect(s.rt.snapshot().turns.at(-1)!.status).toBe("done");
        expect(spawns().length).toBe(2);
    });

    test("isn't sent again what the session said and was told in the turn under way: its CLI has it", async () => {
        const s = await claudeSession({ FAKE_SECOND_SCENARIO: "steer-live", FAKE_TOOL_MS: "2000" });
        // Its next turn, on the same process, which said its session id in the first.
        const steered = (r: typeof s.rt) => JSON.stringify(r.session.messages).includes("use the other file");
        await s.engine.handle(s.c, "session.send", { id: s.id, text: "the second task" });
        await until(() => s.rt.snapshot().turns.at(-1)?.blocks.some((b) => b.t === "tool" && b.status === "running"));
        const title = s.rt.doingNow.calls[0]!;
        await s.engine.handle(s.c, "session.send", { id: s.id, text: "use the other file", mode: "steer" });
        // In the session's history already, past its CLI session's place, which moves at the turn's end.
        await until(() => steered(s.rt));
        expect(s.rt.busy).toBe(true);
        // The call it steered past still runs, though the message is a turn of its own on screen.
        expect(s.rt.doingNow.calls).toEqual([title]);
        const q0 = ask(s, "where is it now?");
        await until(() => promptWith("where is it now?"));
        const q = promptWith("where is it now?")!;
        expect(q).not.toContain("the second task");
        expect(q).not.toContain("use the other file");
        await q0;
        await until(() => s.rt.idle);
    });

    test("hears how the session is with a message steered into its own turn", async () => {
        const s = await claudeSession({ FAKE_SCENARIO: "steer-live", FAKE_TOOL_MS: "300" });
        process.env.FAKE_TOOL_MS = "1500";
        const { id } = (await s.engine.handle(s.c, "session.sideChat", { id: s.id, text: "look into it" })) as { id: string };
        const side = s.engine.runtimes.get(id)!;
        await until(() => side.doingNow.calls.length);
        await s.engine.handle(s.c, "session.send", { id, text: "and is it done?", mode: "steer" });
        await until(() => side.idle && promptWith("and is it done?"));
        expect(promptWith("and is it done?")).toContain("as Cavvy sees it now: its last turn is over");
    });

    test("takes no commands, from /btw too: a /goal is asked as it is, with what the copy has to be told", async () => {
        const s = await claudeSession();
        await s.engine.handle(s.c, "session.send", { id: s.id, text: "/btw /goal be brief" });
        const side = s.engine.runtimes.get(s.rt.snapshot().state.sideChat!.id)!;
        await until(() => side.idle && side.session.messageCount >= 2);
        expect(side.snapshot().turns[0]!.prompt!.text).toBe("/goal be brief");
        const q = promptWith("/goal be brief")!;
        expect(q).not.toMatch(/^\s*\//);
        expect(q).toContain("This is a side chat");
        expect(side.snapshot().state.goal).toBeUndefined();
    });

    test("a hook sees the question alone, and one it blocks changes nothing for the next", async () => {
        writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "grep -q 'blockme\\|as Cavvy sees it' && exit 2 || exit 0" }] }] } }));
        try {
            const s = await claudeSession();
            await ask(s, "first");
            await s.engine.handle(s.c, "session.send", { id: s.id, text: "carry on" });
            await until(() => promptWith("carry on") && s.rt.idle);
            await ask(s, "blockme");
            await ask(s, "third");
            expect(promptWith("blockme")).toBeUndefined();
            expect(promptWith("third")!.match(/as Cavvy sees it now/g)?.length).toBe(1);
            expect(promptWith("third")).toContain("It has gone on since the conversation you have");
        } finally {
            writeFileSync(join(iso.home, "settings.json"), JSON.stringify({}));
        }
    });

    test("is told what the session waits for the user to allow", async () => {
        const s = await claudeSession({ FAKE_SCENARIO: "bash" }, { running: true });
        await until(() => s.rt.asks.length);
        process.env.FAKE_SCENARIO = "answer";
        await ask(s, "why is it not moving?");
        expect(promptWith("why is it not moving?")).toMatch(/stopped until the user answers it there\.\nWaiting for the user there, not run or done yet:\n- permission: .*npm test.*\nWhat.s said here/);
        expect(s.rt.asks.length).toBe(1);
        s.rt.interrupt();
        await until(() => s.rt.idle);
    });

    test("doesn't show what Claude Code says the session left behind: that still runs there", async () => {
        const s = await claudeSession();
        process.env.FAKE_STALE_TASK = "2";
        const side = await ask(s, "where is it now?");
        expect(spawns()[1]!.argv).toContain("--fork-session");
        expect(notices(side).map((n) => n.text)).not.toContainEqual(expect.stringContaining("didn't finish"));
        expect(side.snapshot().turns.length).toBe(1);
    });

    test("is sent what another model answered since the CLI's last turn", async () => {
        const s = await claudeSession();
        await s.engine.handle(s.c, "session.setModel", { id: s.id, ref: "mock:mock-opus", persist: false });
        await s.engine.handle(s.c, "session.send", { id: s.id, text: "hello from the other model" });
        await until(() => s.rt.idle && s.rt.session.messageCount >= 4);
        await s.engine.handle(s.c, "session.setModel", { id: s.id, ref: "claude-code:default", persist: false });
        await ask(s, "where is it now?");
        expect(spawns().at(-1)!.argv).toContain("--fork-session");
        const q = promptWith("where is it now?")!;
        expect(q).toContain("While another model or account answered in this session");
        expect(q).toContain("hello from the other model");
        // The CLI's own turn isn't sent again; nor is any of this with the next question.
        expect(q).not.toContain("start the work");
        await ask(s, "and then?");
        expect(promptWith("and then?")).not.toContain("hello from the other model");
    });

    for (const [why, error] of [["is gone", undefined], ["can't be copied for another reason", "something else went wrong"]] as const) {
        test(`gets the conversation written out where the CLI session ${why}, and says nothing of it`, async () => {
            const s = await claudeSession();
            const id = s.rt.session.backends.get("claude-code")!.id;
            if (error) process.env.FAKE_CLAUDE_RESUME_ERROR = error;
            else process.env.FAKE_GONE_ID = id;
            const side = await ask(s, "where is it now?");
            const [, tried, fresh, ...more] = spawns();
            expect(more.length).toBe(0);
            expect(tried!.argv).toContain("--fork-session");
            expect(fresh!.argv).not.toContain("--resume");
            const q = promptWith("where is it now?")!;
            expect(q).toContain("<conversation-so-far>");
            expect(q).toContain("start the work");
            expect(side.snapshot().turns.at(-1)!.status).toBe("done");
            expect(notices(side).filter((n) => /resume|not found|new one|new session/i.test(JSON.stringify(n)))).toEqual([]);
            // The session itself still has its own.
            expect(s.rt.session.backends.get("claude-code")!.id).toBe(id);
        });
    }

    test("moved to another model before its first question, is sent the conversation as that model takes it", async () => {
        const s = await claudeSession();
        const { id } = (await s.engine.handle(s.c, "session.sideChat", { id: s.id })) as { id: string };
        await s.engine.handle(s.c, "session.setModel", { id, ref: "mock:mock-opus", persist: false });
        const side = await ask(s, "what was my first message?");
        expect(spawns().length).toBe(1);
        expect(JSON.stringify(mock.bodies.at(-1)!.messages)).toContain("start the work");
        expect(JSON.stringify(mock.bodies.at(-1)!.messages)).toContain("the user is asking about the conversation above");
        expect(JSON.stringify(mock.bodies.at(-1)!.messages)).not.toContain("as Cavvy sees it now");
        // Answered there already: a move to Claude Code then doesn't copy the session as it has become since.
        await ask(s, "still on it?");
        expect(JSON.stringify(mock.bodies.at(-1)!.messages)).not.toContain("as Cavvy sees it now");
        await s.engine.handle(s.c, "session.setModel", { id, ref: "claude-code:default", persist: false });
        await ask(s, "and now?");
        expect(spawns().at(-1)!.argv).not.toContain("--fork-session");
        expect(promptWith("and now?")).toContain("start the work");
        expect(side.session.backends.get("claude-code")).toBeDefined();
    });

    test("keeps the session's CLI session out of its own files, so discarding it doesn't take that off the terminal's list", async () => {
        const s = await claudeSession();
        const id = s.rt.session.backends.get("claude-code")!.id;
        const side = await ask(s, "where is it now?");
        expect(existsSync(side.session.path)).toBe(true);
        expect(readFileSync(side.session.path, "utf8")).not.toContain(id);
    });

    test("can't suggest tasks, though its CLI has the tool", async () => {
        const s = await claudeSession();
        const side = await ask(s, "where is it now?");
        expect(side.toolState.suggest!.suggest({ title: "t", prompt: "p", why: "w" }, "c1")).toEqual({ error: expect.stringContaining("Mention the problem in your answer") });
        // Moved to another model, that one isn't offered it: there's no copy's cache to keep.
        await s.engine.handle(s.c, "session.setModel", { id: side.id, ref: "mock:mock-opus", persist: false });
        expect(side.tools().map((t) => t.name)).not.toContain("SuggestTask");
        expect(side.snapshot().state.suggestions ?? []).toEqual([]);
    });
});

/** A session on the fake Codex, its first prompt sent (and answered, unless `running`). Its threads are kept as Codex keeps them. */
async function codexSession(env: Record<string, string> = {}, o: { running?: boolean; settings?: object } = {}) {
    clearFake();
    const bin = tempDir("side-fork-codex-");
    writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-codex.ts")}" "$@"\n`);
    chmodSync(join(bin, "codex"), 0o755);
    saveAgentConfig("codex", { path: join(bin, "codex") });
    Object.assign(process.env, { FAKE_SCENARIO: "web", FAKE_TRANSCRIPTS: "1", FAKE_LOG: join(tempDir("side-fork-log-"), "log.jsonl"), ...env });
    writeFileSync(join(iso.home, "settings.json"), JSON.stringify(o.settings ?? {}));
    const engine = new Engine({});
    engines.push(engine);
    const c = { subs: new Set<string>(), send: () => {} } as never;
    engine.clients.add(c);
    const cwd = createDemoProject(tempDir("side-fork-proj-"), { git: false });
    const { state: { id } } = (await engine.handle(c, "session.create", { cwd })) as SessionSnapshot;
    const rt = engine.runtimes.get(id)!;
    await engine.handle(c, "models.list", { refresh: true });
    await engine.handle(c, "session.setModel", { id, ref: "codex:default", persist: false });
    await engine.handle(c, "session.send", { id, text: "start the work" });
    if (!o.running) await until(() => rt.idle && rt.session.messageCount >= 2);
    return { engine, c, id, rt, cwd };
}

/** What Codex was asked, by method: the threads opened (started, resumed, copied) and the turns, with their text. */
const asked = (method: string) => log().filter((l) => l.received?.method === method).map((l) => l.received.params);
const turnWith = (text: string) => asked("turn/start").map((p) => ({ thread: p.threadId as string, text: (p.input as { text?: string }[]).map((i) => i.text ?? "").join("\n") })).find((t) => t.text.includes(text));
const said = (rt: { snapshot(): SessionSnapshot }) => notices(rt).filter((n) => /resume|not found|new one|new session|fork|copy/i.test(JSON.stringify(n)));
const codexThread = (rt: { session: { backends: Map<string, { id: string }> } }) => rt.session.backends.get("codex")!.id;

describe("a side chat on Codex", () => {
    test("runs on a copy of the session's thread that isn't among the user's, made while the session works, and goes on in it", async () => {
        const s = await codexSession({ FAKE_SCENARIO: "hang", FAKE_HANG_MS: "2500" }, { running: true });
        const call = () => s.rt.snapshot().turns.at(-1)?.blocks.find((b) => b.t === "tool" && b.status === "running");
        await until(call);
        const title = (call() as { title: string }).title;
        process.env.FAKE_SCENARIO = "web";
        const side = await ask(s, "where is it now?");
        expect(s.rt.busy).toBe(true);
        const [fork, ...more] = asked("thread/fork");
        expect(more.length).toBe(0);
        expect(fork).toMatchObject({ threadId: codexThread(s.rt), ephemeral: true });
        // All else as the session's own thread was opened, for the prompt cache.
        const own = asked("thread/start").find((p) => p.developerInstructions?.includes("suggest_task"))!;
        expect(fork.developerInstructions).toBe(own.developerInstructions);
        expect(fork.model).toBe(own.model);
        const q = turnWith("where is it now?")!;
        expect(q.thread).toBe(codexThread(side));
        expect(q.thread).not.toBe(codexThread(s.rt));
        expect(q.text).toContain(`it's working on a turn.\nRunning there now:\n- ${title}`);
        expect(q.text).toContain("Codex only wrote that its last turn was interrupted because it opened a copy");
        expect(q.text).not.toContain("<conversation-so-far>");
        await until(() => s.rt.idle);
        expect(s.rt.snapshot().turns.at(-1)!.status).toBe("done");
        await ask(s, "and since?");
        expect(asked("thread/fork").length).toBe(1);
        const since = turnWith("and since?")!;
        expect(since.thread).toBe(q.thread);
        expect(since.text).toContain("as Cavvy sees it now: its last turn is over, and nothing is running.\nIt has gone on since the conversation you have");
        expect(said(side)).toEqual([]);
    });

    test("whose copy went with its process makes a new one, of the session as it is by then, and says nothing of it", async () => {
        const s = await codexSession();
        const side = await ask(s, "where is it now?");
        const first = codexThread(side);
        await s.engine.handle(s.c, "session.send", { id: s.id, text: "the second task" });
        await until(() => turnWith("the second task") && s.rt.idle);
        const client = (await clientFor("codex")) as unknown as { release(key: string): Promise<void> };
        await client.release(side.id);
        await ask(s, "and since?");
        const forks = asked("thread/fork");
        expect(forks.map((f) => [f.threadId, f.ephemeral])).toEqual([[codexThread(s.rt), true], [codexThread(s.rt), true]]);
        // Never looked for: Codex doesn't have it any more.
        expect(asked("thread/resume").some((p) => p.threadId === first)).toBe(false);
        const q = turnWith("and since?")!;
        expect(q.thread).toBe(codexThread(side));
        // What was said here goes with it, without what it was told of the session then; not the session's own.
        expect(q.text).toContain("What was said in this side chat before");
        expect(q.text).toContain("where is it now?");
        expect(q.text).not.toContain("the second task");
        expect(q.text.match(/This is a side chat:/g)?.length).toBe(1);
        expect(q.text).not.toContain("It has gone on since");
        expect(said(side)).toEqual([]);
        // And the new one is kept, sent none of that again.
        await ask(s, "and then?");
        expect(asked("thread/fork").length).toBe(2);
        expect(turnWith("and then?")!.text).not.toContain("where is it now?");
    });

    test("whose copy goes just as it's asked gets the conversation written out, and says nothing of it", async () => {
        const s = await codexSession();
        const side = await ask(s, "where is it now?");
        const client = (await clientFor("codex")) as unknown as { release(key: string): Promise<void>; running(key: string): boolean };
        await client.release(side.id);
        const running = client.running;
        client.running = () => true;
        try {
            await ask(s, "and since?");
        } finally {
            client.running = running;
        }
        const q = turnWith("and since?")!;
        expect(q.text).toContain("start the work");
        expect(q.text).toContain("where is it now?");
        expect(side.snapshot().turns.at(-1)!.status).toBe("done");
        expect(said(side)).toEqual([]);
    });

    for (const [why, env, settings] of [
        ["Codex can't copy threads", { FAKE_NO_FORK: "1" }, {}],
        ["live sessions are off", {}, { agentCli: { liveSessions: false } }],
    ] as const) {
        test(`gets the conversation written out where ${why}, and says nothing of it`, async () => {
            const s = await codexSession(env, { settings });
            const own = codexThread(s.rt);
            const side = await ask(s, "where is it now?");
            const q = turnWith("where is it now?")!;
            expect(q.text).toContain("<conversation-so-far>");
            expect(q.text).toContain("start the work");
            expect(side.snapshot().turns.at(-1)!.status).toBe("done");
            expect(said(side)).toEqual([]);
            expect(codexThread(s.rt)).toBe(own);
            await ask(s, "and then?");
            expect(turnWith("and then?")!.thread).toBe(codexThread(side));
        });
    }
});

describe("what a copy is told of its session", () => {
    const told = (now: Parameters<typeof forkReminder>[0]) => forkReminder(now, "claude-code");
    test("on Codex, that its last turn wasn't interrupted, only while it's under way", () => {
        const at = (state: "working" | "waiting" | "idle", background: string[] = []) => forkReminder({ state, calls: [], asks: [], background }, "codex");
        for (const state of ["working", "waiting"] as const) expect(at(state)).toContain("Codex only wrote that its last turn was interrupted");
        for (const t of [at("idle"), at("idle", ["shell: x"])]) expect(t).not.toMatch(/interrupted|Claude Code/);
    });

    test("its open calls and background work, a line each, long lists cut", () => {
        const text = told({ state: "working", calls: ["Bash(a\nb)"], asks: [], background: Array.from({ length: 23 }, (_, i) => `shell: job ${i}`) });
        expect(text).toContain("it's working on a turn.\nRunning there now:\n- Bash(a b)\nRunning there in the background:\n- shell: job 0\n");
        expect(text).toContain("- shell: job 19\n- and 3 more\n");
        expect(text).not.toContain("job 20");
    });
    test("that it waits for the user, or is over", () => {
        expect(told({ state: "waiting", calls: [], asks: ["permission: Bash(x)"], background: [] })).toContain("stopped until the user answers it there.\nWaiting for the user there, not run or done yet:\n- permission: Bash(x)\n");
        expect(told({ state: "idle", calls: [], asks: [], background: [] })).toContain("its last turn is over, and nothing is running.");
        expect(told({ state: "idle", calls: [], asks: [], background: ["shell: dev"] })).toContain("what it left running in the background goes on.\nRunning there in the background:\n- shell: dev");
        // Its last turn may really have been stopped: only what it says of the background isn't so.
        expect(told({ state: "idle", calls: [], asks: [], background: ["shell: dev"] })).not.toContain("The session never ended or stopped.");
        expect(sinceReminder({ state: "idle", calls: [], asks: [], background: [] }, false)).toEndWith("its last turn is over, and nothing is running.");
    });
});
