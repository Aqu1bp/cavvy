import { afterAll, expect, test } from "bun:test";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import type { AssistantMessage, ProviderClient } from "../src/providers/types";
import type { BackendTurn } from "../src/backends/types";

const iso = isolate();
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { PermissionChecker } = await import("../src/permissions/checker");
const { gitArgv, gitEnv } = await import("../src/util/git");
const { TurnSnapshots } = await import("../src/agent/turn-snapshots");
const { endRun } = await import("../src/run-setup");
const dirs: string[] = [];
afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    iso.cleanup();
});

const answer = (): AssistantMessage => ({ role: "assistant", provider: "test", model: "test", content: [{ type: "text", text: "done" }], stopReason: "end_turn" });
function setup(client: ProviderClient, opts: { trusted?: boolean; subagent?: boolean; queue?: string[][]; tools?: any[]; settings?: any; wake?: () => void } = {}) {
    const cwd = realpathSync(tempDir("cavvy-turn-agent-"));
    dirs.push(cwd);
    const session = Session.create(cwd, { system: "test" });
    const settings = { autoCompact: false, delegation: false, ...opts.settings };
    const agent = new Agent({
        session,
        client,
        model: { provider: "test", id: "test" },
        settings: () => settings,
        checker: new PermissionChecker(() => settings, cwd),
        tools: opts.tools ?? [],
        mode: { get: () => "bypassPermissions", set() {} },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map() },
        trusted: () => opts.trusted ?? true,
        isSubagent: opts.subagent,
        host: { emit() {}, ui: {}, drainQueued: () => opts.queue?.shift() ?? [], wake: opts.wake },
    });
    const run = () => agent.run([{ type: "text", text: "first" }], { signal: new AbortController().signal });
    return { agent, session, run };
}

function recordSnapshots(agent: InstanceType<typeof Agent>, events: string[]) {
    agent.turnSnapshots!.begin = async (_cp, prompt) => {
        await Promise.resolve();
        events.push(`start:${prompt}`);
    };
    agent.turnSnapshots!.end = async () => {
        await Promise.resolve();
        events.push("end");
    };
}

test("API prompt and queued prompt wait for start snapshots; run waits for its end snapshot", async () => {
    const events: string[] = [];
    const { agent, session, run } = setup({ stream: async () => (events.push("model"), answer()), listModels: async () => [] }, { queue: [["steered"], []] });
    recordSnapshots(agent, events);
    await run();
    expect(events).toEqual(["start:first", "model", "start:steered", "model", "end"]);
    expect(session.messages.filter((m) => m.role === "user").every((m) => m.meta?.checkpoint !== undefined)).toBe(true);
    session.release();
});

test("backend queued prompts wait for start snapshots before backend work resumes", async () => {
    const events: string[] = [];
    const backend = {
        agentBackend: true as const,
        setMode() {},
        listModels: async () => [],
        stream: async () => answer(),
        compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
        runTurn: async (turn: BackendTurn) => {
            events.push("backend:first");
            const queued = await turn.sink.drainQueued();
            events.push(`backend:${queued.map((m) => m.text).join()}`);
            return { reason: "done" as const, text: "done", actions: [] };
        },
    };
    const { agent, session, run } = setup(backend, { queue: [["steered"]] });
    recordSnapshots(agent, events);
    await run();
    expect(events).toEqual(["start:first", "backend:first", "start:steered", "backend:steered", "end"]);
    session.release();
});

const HOOK = [{ hooks: [{ type: "command", command: "true" }] }];
for (const [how, over, settings, expected] of [
    ["starts while the snapshot is taken", { holdsPrompt: () => true }, {}, ["backend", "start:first", "prompt", "end"]],
    ["waits for the snapshot where it can't hold the prompt", {}, {}, ["start:first", "backend", "prompt", "end"]],
    ["waits for the snapshot where the CLI has hooks as it starts", { holdsPrompt: () => false }, {}, ["start:first", "backend", "prompt", "end"]],
    ["waits for the snapshot where hooks run on the prompt", { holdsPrompt: () => true }, { hooks: { UserPromptSubmit: HOOK } }, ["start:first", "backend", "prompt", "end"]],
    ["waits for the snapshot where a plugin's hooks run as it starts", { holdsPrompt: () => true }, { hooks: { SessionStart: HOOK } }, ["start:first", "backend", "prompt", "end"]],
    ["waits for the snapshot with live sessions off", { holdsPrompt: () => true }, { agentCli: { liveSessions: false } }, ["start:first", "backend", "prompt", "end"]],
] as const) test(`a backend ${how}`, async () => {
    const events: string[] = [];
    const backend = {
        agentBackend: true as const,
        ...over,
        setMode() {},
        listModels: async () => [],
        stream: async () => answer(),
        compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
        runTurn: async (turn: BackendTurn) => {
            events.push("backend");
            await turn.held;
            events.push("prompt");
            return { reason: "done" as const, text: "done", actions: [] };
        },
    };
    const { agent, session, run } = setup(backend, { settings, wake() {} });
    recordSnapshots(agent, events);
    const begin = agent.turnSnapshots!.begin.bind(agent.turnSnapshots);
    agent.turnSnapshots!.begin = async (id, prompt) => (await Bun.sleep(20), begin(id, prompt));
    await run();
    expect(events).toEqual([...expected]);
    session.release();
});

test("a CLI that can't start ends the turn only once the snapshot is in, so a StopFailure hook isn't in it", async () => {
    const events: string[] = [];
    const backend = {
        agentBackend: true as const,
        holdsPrompt: () => true,
        setMode() {},
        listModels: async () => [],
        stream: async () => answer(),
        compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
        runTurn: async () => (events.push("backend"), { reason: "error" as const, text: "", actions: [], error: "not installed", refused: true }),
    };
    const { agent, session, run } = setup(backend, { wake() {} });
    recordSnapshots(agent, events);
    const begin = agent.turnSnapshots!.begin.bind(agent.turnSnapshots);
    agent.turnSnapshots!.begin = async (id, prompt) => (await Bun.sleep(30), begin(id, prompt));
    expect(await run()).toBe("error");
    events.push("ended");
    expect(events.slice(0, 2)).toEqual(["backend", "start:first"]);
    expect(events.indexOf("start:first")).toBeLessThan(events.indexOf("ended"));
    session.release();
});

test("a stop while the prompt is held doesn't wait for the snapshot; an untrusted folder's CLI settings aren't read", async () => {
    let asked = 0;
    const stop = new AbortController();
    const backend = {
        agentBackend: true as const,
        holdsPrompt: () => (asked++, true),
        setMode() {},
        listModels: async () => [],
        stream: async () => answer(),
        compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
        runTurn: async () => (stop.abort(), { reason: "aborted" as const, text: "", actions: [], refused: true }),
    };
    const { agent, session } = setup(backend, { wake() {} });
    agent.turnSnapshots!.begin = () => new Promise(() => {});
    agent.turnSnapshots!.end = async () => {};
    expect(await agent.run([{ type: "text", text: "first" }], { signal: stop.signal })).toBe("aborted");
    expect(asked).toBe(1);
    session.release();
    const untrusted = setup(backend, { trusted: false, wake() {} });
    await untrusted.run();
    expect(asked).toBe(1);
    untrusted.session.release();
});

test("tool-result steering gets a snapshot id while edit copies stay with the original rewind target", async () => {
    const events: string[] = [];
    let requests = 0;
    let beforeSteering = async () => {};
    let afterSteering = async () => {};
    const client = {
        stream: async (): Promise<AssistantMessage> => {
            if (++requests === 1) return { ...answer(), content: [{ type: "tool_call", id: "read-1", name: "Probe", input: {} }], stopReason: "tool_use" };
            await afterSteering();
            return answer();
        },
        listModels: async () => [],
    };
    const probe = { name: "Probe", description: "test", parameters: { type: "object", properties: {} }, category: "read", readOnly: true, title: () => "probe", run: async () => (await beforeSteering(), { content: "ok" }) };
    const { agent, session, run } = setup(client, { queue: [["during tools"]], tools: [probe] });
    const history = agent.state.fileHistory!;
    const same = join(agent.state.cwd, "same.txt");
    const late = join(agent.state.cwd, "late.txt");
    writeFileSync(same, "original");
    beforeSteering = () => history.write(same, Buffer.from("before steering"));
    afterSteering = async () => {
        await history.write(same, Buffer.from("after steering"));
        await history.write(late, Buffer.from("created after steering"));
    };
    recordSnapshots(agent, events);
    await run();
    expect(events).toEqual(["start:first", "start:during tools", "end"]);
    const results = session.messages.find((m) => m.role === "user" && m.meta?.kind === "tool_results");
    const first = session.messages[0]!;
    const originalId = first.role === "user" ? first.meta!.checkpoint! : 0;
    const steeringId = results?.role === "user" ? results.meta!.checkpoint! : 0;
    expect(steeringId).toBeGreaterThan(originalId);
    expect(history.filesIn(originalId).sort()).toEqual([same, late].sort());
    expect(history.filesIn(steeringId)).toEqual([]);
    const original = history.originals().find((file) => file.path === same)!;
    expect(history.savedCopy(original.hash!)?.toString()).toBe("original");
    session.release();
});

for (const cutoff of [false, true]) test(`${cutoff ? "cutoff" : "Esc"} during a steering snapshot preserves the interrupt without duplicate tool results`, async () => {
    let requests = 0, entered!: () => void, release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const capture = new Promise<void>((resolve) => { release = resolve; });
    const client = { stream: async () => {
        requests++;
        return { ...answer(), content: [{ type: "tool_call" as const, id: "probe", name: "Probe", input: {} }], stopReason: "tool_use" as const };
    }, listModels: async () => [] };
    const probe = { name: "Probe", description: "test", parameters: { type: "object", properties: {} }, category: "read", readOnly: true, title: () => "probe", run: async () => ({ content: "ok" }) };
    const { agent, session } = setup(client, { queue: [["during tools"]], tools: [probe] });
    agent.turnSnapshots!.begin = async (_id, prompt) => {
        if (prompt === "during tools") { entered(); await capture; }
    };
    const ac = new AbortController();
    const done = agent.run([{ type: "text", text: "first" }], { signal: ac.signal });
    try {
        await waiting;
        ac.abort();
        if (cutoff) await agent.noteStopped();
        const stored = readFileSync(session.path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
        expect(stored.some((line) => line.t === "msg" && line.m.content.some((p: { type: string; text?: string }) => p.type === "text" && p.text === "The user sent this message while you were working:\nduring tools"))).toBe(true);
        // Deliberately keep the Session writable: correctness cannot depend on release/microtask order.
        release();
        expect(await done).toBe("aborted");
        expect(requests).toBe(1);
        const results = session.messages.filter((m) => m.role === "user" && m.meta?.kind === "tool_results");
        expect(results).toHaveLength(1);
        expect(results[0]!.content.filter((p) => p.type === "tool_result")).toHaveLength(1);
        expect(results[0]!.content).toContainEqual({ type: "text", text: "The user sent this message while you were working:\nduring tools" });
        expect(session.messages.at(-1)).toMatchObject({ role: "user", meta: { kind: "interrupt" } });
        session.release();
        const reopened = Session.load(session.path);
        try {
            const saved = reopened.messages.filter((m) => m.role === "user" && m.meta?.kind === "tool_results");
            expect(saved).toHaveLength(1);
            expect(saved[0]!.content).toContainEqual({ type: "text", text: "The user sent this message while you were working:\nduring tools" });
            expect(saved[0]!.role === "user" && saved[0]!.meta?.checkpoint).toBeDefined();
            expect(reopened.messages.at(-1)).toMatchObject({ role: "user", meta: { kind: "interrupt" } });
        } finally { reopened.release(); }
    } finally { release(); await done; session.release(); }
});

for (const backend of [false, true]) test(`cutoff during ${backend ? "backend" : "API"} queued-prompt capture saves the drained text before the session closes`, async () => {
    let requests = 0, entered!: () => void, release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const capture = new Promise<void>((resolve) => { release = resolve; });
    const client = {
        stream: async () => { requests++; return answer(); },
        listModels: async () => [],
        ...(backend ? {
            agentBackend: true as const,
            setMode() {},
            compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
            runTurn: async (turn: BackendTurn) => {
                requests++;
                expect(await turn.sink.drainQueued()).toEqual([]);
                return { reason: "aborted" as const, text: "", actions: [] };
            },
        } : {}),
    };
    const { agent, session } = setup(client, { queue: [["steered before stop"]] });
    agent.turnSnapshots!.begin = async (_id, prompt) => {
        if (prompt === "steered before stop") { entered(); await capture; }
    };
    const ac = new AbortController();
    const done = agent.run([{ type: "text", text: "first" }], { signal: ac.signal });
    try {
        await waiting;
        ac.abort();
        await agent.noteStopped();
        session.release();
        // Read the journal while the capture is still waiting: no late append can rescue the text.
        const reopened = Session.load(session.path);
        try {
            const prompt = reopened.messages.find((m) => m.role === "user" && m.meta?.display === "steered before stop");
            expect(prompt?.content).toEqual([{ type: "text", text: "steered before stop" }]);
            expect(prompt?.role === "user" && prompt.meta?.checkpoint).toBeDefined();
            expect(reopened.messages.at(-1)).toMatchObject({ role: "user", meta: { kind: "interrupt" } });
        } finally { reopened.release(); }
        release();
        expect(await done).toBe("aborted");
        expect(requests).toBe(1);
    } finally { release(); await done; session.release(); }
});

test("cutoff while the initial snapshot waits cannot append a late prompt", async () => {
    let requests = 0, entered!: () => void, release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const capture = new Promise<void>((resolve) => { release = resolve; });
    const { agent, session, run } = setup({ stream: async () => { requests++; return answer(); }, listModels: async () => [] });
    agent.turnSnapshots!.begin = async () => { entered(); await capture; };
    const done = run();
    try {
        await waiting;
        await agent.noteStopped();
        release();
        expect(await done).toBe("aborted");
        expect(requests).toBe(0);
        expect(session.messages).toEqual([]);
    } finally { release(); await done; session.release(); }
});

test("untrusted agents do not begin snapshots and subagents do not own them", async () => {
    const client = { stream: async () => answer(), listModels: async () => [] };
    const events: string[] = [];
    const untrusted = setup(client, { trusted: false });
    recordSnapshots(untrusted.agent, events);
    await untrusted.run();
    expect(events).toEqual(["end"]);
    const child = setup(client, { subagent: true });
    expect(child.agent.turnSnapshots).toBeUndefined();
    await child.run();
    untrusted.session.release();
    child.session.release();
});

test("blocked prompt hooks still finish the snapshot without adding a transcript prompt", async () => {
    const events: string[] = [];
    const { agent, session, run } = setup({ stream: async () => (events.push("model"), answer()), listModels: async () => [] }, { settings: { hooks: { UserPromptSubmit: [{ command: "exit 2" }] } } });
    recordSnapshots(agent, events);
    expect(await run()).toBe("blocked");
    expect(events).toEqual(["start:first", "end"]);
    expect(session.messages).toHaveLength(0);
    session.release();
});


test("a real agent turn captures shell edits and a stubbed backend's writes together", async () => {
    const backend = {
        agentBackend: true as const,
        setMode() {},
        listModels: async () => [],
        stream: async () => answer(),
        compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
        runTurn: async (turn: BackendTurn) => {
            const shell = Bun.spawnSync(["sh", "-c", "printf 'shell after\\n' > shell.txt"], { cwd: turn.cwd });
            expect(shell.exitCode).toBe(0);
            writeFileSync(join(turn.cwd, "backend.txt"), "backend after\n");
            return { reason: "done" as const, text: "done", actions: [] };
        },
    };
    const { agent, session, run } = setup(backend);
    const cwd = agent.state.cwd;
    const env = gitEnv();
    for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
    const init = Bun.spawnSync(gitArgv(["init", "-q"]), { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    expect(init.exitCode).toBe(0);
    writeFileSync(join(cwd, "shell.txt"), "shell before\n");
    writeFileSync(join(cwd, "backend.txt"), "backend before\n");
    await run();
    const changes = await agent.turnSnapshots!.changes({ scope: "last-turn" });
    expect(changes.files.map((f) => f.path).sort()).toEqual(["backend.txt", "shell.txt"]);
    expect(changes.files.every((f) => f.added === 1 && f.removed === 1)).toBe(true);
    session.release();
});

test("a run that ends right after its turn keeps that turn's closing snapshot", async () => {
    const backend = {
        agentBackend: true as const,
        setMode() {},
        listModels: async () => [],
        stream: async () => answer(),
        compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
        runTurn: async (turn: BackendTurn) => {
            writeFileSync(join(turn.cwd, "a.txt"), "after\n");
            return { reason: "done" as const, text: "done", actions: [] };
        },
    };
    const { agent, session, run } = setup(backend);
    const cwd = agent.state.cwd;
    const env = gitEnv();
    for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
    expect(Bun.spawnSync(gitArgv(["init", "-q"]), { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).exitCode).toBe(0);
    writeFileSync(join(cwd, "a.txt"), "before\n");
    await run();
    // As `cavvy -p` does, before it exits.
    const runSetup = { settings: {}, model: { provider: "test", id: "test" }, session, cwd, toolState: agent.state, mcp: { closeAll: async () => {} } };
    await endRun(runSetup as any, agent, undefined, () => {});
    const reopened = new TurnSnapshots(agent.turnSnapshots!.dir, cwd).list();
    expect(reopened.map((t) => [!!t.end, t.changed])).toEqual([[true, ["a.txt"]]]);
    session.release();
});

test("a backend's sub-agent still running as its turn ends: what it writes before the next turn is on that turn's card; a write with none running is no turn's", async () => {
    const { SessionBackground } = await import("../src/agent/background");
    for (const kind of ["agent", "shell"] as const) {
        let n = 0;
        const backend = {
            agentBackend: true as const,
            setMode() {},
            listModels: async () => [],
            stream: async () => answer(),
            compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
            runTurn: async (turn: BackendTurn) => {
                // The first turn starts it and ends with it running; the second is after it ended.
                if (++n === 1) turn.session.emitSession?.({ type: "background_task", task: { id: "t1", provider: "test", kind, label: "Late work", startedAt: Date.now(), status: "running", stoppable: true } });
                return { reason: "done" as const, text: "done", actions: [] };
            },
        };
        const { agent, session, run } = setup(backend);
        agent.state.background = new SessionBackground();
        const cwd = agent.state.cwd;
        const env = gitEnv();
        for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
        expect(Bun.spawnSync(gitArgv(["init", "-q"]), { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).exitCode).toBe(0);
        writeFileSync(join(cwd, "a.txt"), "before\n");
        await run();
        await agent.turnSnapshots!.settled();
        // After the turn: its background work writes, and ends.
        await Bun.sleep(5);
        writeFileSync(join(cwd, "a.txt"), "before\nlate\n");
        agent.state.background.report({ id: "t1", provider: "test", kind, label: "Late work", startedAt: 0, status: "done", stoppable: true });
        await run();
        await agent.turnSnapshots!.settled();
        const [first, second] = agent.turnSnapshots!.list();
        expect([kind, first!.changed, second!.changed]).toEqual([kind, [], kind === "agent" ? ["a.txt"] : []]);
        const shown = await agent.turnSnapshots!.changes({ scope: "session" });
        expect([kind, shown.files.map((f) => [f.path, f.added, f.removed])]).toEqual([kind, kind === "agent" ? [["a.txt", 1, 0]] : []]);
        session.release();
    }
});
