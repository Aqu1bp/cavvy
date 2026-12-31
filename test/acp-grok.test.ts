// Grok Build as an ACP agent (src/backends/acp, its part of agents.ts): the recorded Grok sessions
// (test/fixtures/protocol/grok-1.0.70-*.jsonl) replayed through a connection, then the backend on the live pool and
// the real Agent loop against a fake `grok` (test/fixtures/fake-acp.ts, FAKE_ACP_FLAVOR=grok). The real Grok is never
// run here.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join, relative } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { Replay } from "./helpers/acp-replay";
import { fakeLog } from "./helpers/fake-env";

const { cleanup } = isolate();
const registry = await import("../src/providers/registry");
const { forgetClient, clientFor } = await import("../src/providers/models");
const { AcpConnection } = await import("../src/backends/acp/connection");
const { AcpBackend, acpStatus, acpModels } = await import("../src/backends/acp/backend");
const { acpAgent } = await import("../src/backends/acp/agents");
const { agentCli } = await import("../src/backends/defs");
const { backendModel } = await import("../src/backends/types");
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { PermissionChecker } = await import("../src/permissions/checker");
const { BUILTIN_TOOLS } = await import("../src/tools/index");
const trust = await import("../src/config/trust");
const { loginCommand } = await import("../src/backends/account-login");
type AgentEvent = import("../src/agent/agent").AgentEvent;
type PermissionRequest = import("../src/agent/agent").PermissionRequest;
type PermissionResponse = import("../src/agent/agent").PermissionResponse;
type CliEvent = import("../src/backends/live/types").CliEvent;
type SessionHost = import("../src/backends/types").SessionHost;
type BackendPermission = import("../src/backends/types").BackendPermission;
type PermissionAnswer = import("../src/backends/types").PermissionAnswer;
type PermissionMode = import("../src/permissions/modes").PermissionMode;
type Usage = import("../src/providers/types").Usage;

const GROK = agentCli("grok")!;
const bin = tempDir("fake-grok-");
const LOG = join(bin, "log.jsonl");
const fake = join(bin, "grok");
writeFileSync(fake, `#!/bin/sh\nFAKE_ACP_FLAVOR=grok exec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-acp.ts")}" "$@"\n`);
chmodSync(fake, 0o755);

afterAll(() => {
    cleanup();
    rmSync(bin, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
});

const logLines = (): any[] => fakeLog(LOG);
const received = () => logLines().flatMap((l) => (l.received ? [l.received] : []));
const answers = () => logLines().flatMap((l) => (l.permissionAnswer ? [l.permissionAnswer] : []));
const userAnswers = (): any[] => logLines().flatMap((l) => ("userAnswer" in l ? [l.userAnswer] : []));
const starts = () => logLines().filter((l) => l.argv);
/** The mode each process was started in (--permission-mode). */
const modes = () => starts().map((l) => l.argv[l.argv.indexOf("--permission-mode") + 1]);
const opens = () => received().filter((m) => m.method === "session/new" || m.method === "session/resume").map((m) => [m.method, m.params.sessionId ?? null]);
const picks = () => answers().map((x) => x.outcome?.optionId);

function host(o: { mode?: () => PermissionMode; answer?: (r: BackendPermission) => PermissionAnswer | Promise<PermissionAnswer> } = {}) {
    const asked: BackendPermission[] = [];
    const usage: { u: Usage; o: { contextTokens?: number; contextWindow?: number } }[] = [];
    const h: SessionHost = {
        mode: o.mode ?? (() => "default"),
        permission: async (r) => {
            asked.push(r);
            return o.answer ? o.answer(r) : { allow: true };
        },
        askQuestions: async () => undefined,
        approvePlan: async () => ({ approved: false }),
        setMode: () => {},
        usage: (u, x) => usage.push({ u, o: x }),
        sessionId: () => {},
    };
    return { h, asked, usage };
}

const texts = (es: AgentEvent[]) => es.flatMap((e) => (e.type === "text" ? [e.text] : [])).join("");
const notices = (es: AgentEvent[]) => es.flatMap((e) => (e.type === "notice" ? [`${e.level}: ${e.message}`] : []));
const tools = (es: AgentEvent[]) => es.flatMap((e) => (e.type === "tool_start" ? [`start ${e.call.name} ${e.title}`] : e.type === "tool_end" ? [`end ${e.call.name}${e.result.isError ? " error" : ""}: ${e.result.content}`] : []));

/** A connection to a recorded Grok session, opened in a mode at low effort (what the probes set). */
async function replay(name: string, o: { mode?: PermissionMode; answer?: (r: BackendPermission) => PermissionAnswer | Promise<PermissionAnswer>; version?: string } = {}) {
    const rec = new Replay(`grok-${o.version ?? "1.0.70"}-${name}`);
    const events: CliEvent[] = [];
    const { h, asked, usage } = host({ mode: () => o.mode ?? "default", answer: o.answer });
    const conn = new AcpConnection(rec as any, (e) => events.push(e), h, GROK, acpAgent("grok"), "/tmp/acp-grok");
    await conn.initialize();
    await conn.open({ settings: { model: backendModel("grok", "grok-4.7"), mode: o.mode ?? "default", effort: "low" } });
    const ended = () => events.filter((e): e is Extract<CliEvent, { t: "turn_ended" }> => e.t === "turn_ended");
    const turn = async (text: string, images: any[] = []) => {
        const before = ended().length;
        const { ref } = await conn.prompt({ text, images });
        for (let i = 0; i < 500 && ended().length === before; i++) await Bun.sleep(5);
        const end = ended()[before];
        expect(end?.ref).toBe(ref);
        return end!;
    };
    const agentEvents = () => events.flatMap((e) => (e.t === "turn_event" ? [e.event] : []));
    return { rec, conn, events, agentEvents, asked, usage, turn };
}

describe("Grok Build 1.0.70, recorded", () => {
    test("a text prompt: its _x.ai notifications and the updates after its answer are dropped; tokens from its answer's _meta", async () => {
        const r = await replay("prompt-text");
        const end = await r.turn("Reply with the single word: pong");
        expect(end.reason).toBe("done");
        expect(texts(r.agentEvents()).toLowerCase()).toContain("pong");
        expect(notices(r.agentEvents())).toEqual([]);
        // Its answer's _meta.usage: input counts cache reads, so they're taken out.
        expect(r.usage).toHaveLength(1);
        expect(r.usage[0]!.u).toEqual({ inputTokens: 16391 - 1664, outputTokens: 28, cacheReadTokens: 1664, reasoningTokens: 27, resolvedModel: "grok:grok-4.7" });
        expect(r.usage[0]!.o).toEqual({ contextTokens: 16428, contextWindow: 256000 });
        // Nothing reached the turn after it ended (its title and summary come after its answer).
        await Bun.sleep(30);
        const at = r.events.findIndex((e) => e.t === "turn_ended");
        expect(r.events.slice(at + 1)).toEqual([]);
        // Effort as a bare string; its session mode set to default (no `modes` said what it was); no _meta.
        expect(r.rec.sent.find((m) => m.method === "session/set_config_option")?.params).toMatchObject({ configId: "reasoning_effort", value: "low" });
        expect(r.rec.sent.find((m) => m.method === "session/new")?.params._meta).toBeUndefined();
        expect(r.rec.extra.map((m) => [m.method, m.params?.modeId])).toEqual([["session/set_mode", "default"]]);
    });

    test("asks: a tool_call without a kind, then its kind; Write and Bash as its own asks, with its lasting choice, answered by kind; a no stops the turn", async () => {
        const answers: PermissionAnswer[] = [{ allow: true }, { allow: true }, { allow: false, message: "no", stop: true }];
        const r = await replay("permissions-default", { answer: async () => answers.shift()! });
        expect((await r.turn("Create a file named a.txt")).reason).toBe("done");
        expect(r.asked[0]).toMatchObject({ toolName: "Write", input: { file_path: "/tmp/acp-grok/a.txt" }, native: true, always: "Allow all edits during this session", callId: expect.stringMatching(/^call-/), preview: { diff: { path: "a.txt", before: "", after: "a" } } });
        expect((await r.turn("echo hi > out.txt")).reason).toBe("done");
        expect(r.asked[1]).toMatchObject({ toolName: "Bash", input: { command: "echo hi > out.txt" }, native: true, always: "Don't ask again for bash commands" });
        expect((await r.turn("Create a file named b.txt")).reason).toBe("aborted");
        const answered = r.rec.sent.filter((m) => m.method === undefined && m.result?.outcome).map((m) => m.result.outcome.optionId);
        expect(answered).toEqual(["allow-once", "allow-once", "reject-once"]);
        const ends = tools(r.agentEvents()).filter((t) => t.startsWith("end"));
        expect(ends[0]).toMatch(/^end Write: Edited \/tmp\/acp-grok\/a\.txt/);
        expect(notices(r.agentEvents())).toEqual([]);
    });

    test("Esc: session/cancel, aborted at once; the command it never ends is closed; the next turn runs", async () => {
        const r = await replay("cancel");
        const { ref } = await r.conn.prompt({ text: "sleep 20", images: [] });
        while (!r.agentEvents().some((e) => e.type === "tool_start")) await Bun.sleep(5);
        await r.conn.interrupt(ref);
        while (!r.events.some((e) => e.t === "turn_ended")) await Bun.sleep(5);
        expect(r.events.find((e) => e.t === "turn_ended")).toMatchObject({ reason: "aborted" });
        expect(tools(r.agentEvents())).toEqual(["start Bash Bash(sleep 20)", "end Bash error: Cancelled: the turn ended before it finished."]);
        // `sleep` ran unasked, as Grok runs read-only commands.
        expect(notices(r.agentEvents())).toEqual([]);
        expect((await r.turn("Reply with the single word: after")).reason).toBe("done");
    });

    test("its connection lost in the middle of a reply: said so, and the reply it gives again from the start takes the cut one's place", async () => {
        const r = await replay("retry", { version: "1.0.112" });
        expect((await r.turn("First run the command `echo kiwi`.")).reason).toBe("done");
        const es = r.agentEvents();
        const retries = es.flatMap((e) => (e.type === "retry" ? [e] : []));
        expect(retries.map((e) => [e.attempt, e.keep])).toEqual([[1, true], [2, true]]);
        expect(retries[0]!.reason).toContain("reqwest error stream");
        // The command and what was said before it are of a response that ended: the cut one starts after them.
        const cut = es.findIndex((e) => e.type === "starts_over");
        const started = es.findLastIndex((e, i) => i < cut && e.type === "request_start");
        expect(es.findIndex((e) => e.type === "tool_end")).toBeLessThan(started);
        expect(texts(es.slice(started, cut))).toStartWith("The command printed kiwi.\nn1");
        expect(texts(es.slice(cut))).toStartWith("The command printed kiwi.\n\nn1");
        // What's kept of the turn has it once.
        const said = es.flatMap((e) => (e.type === "assistant" ? e.message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])) : []));
        expect(said).toHaveLength(2);
        expect(said[1]).toBe(texts(es.slice(cut)));
    });

    test("plan mode: session/set_mode plan", async () => {
        const r = await replay("plan-mode", { mode: "plan" });
        expect(r.rec.sent.find((m) => m.method === "session/set_mode")?.params).toMatchObject({ modeId: "plan" });
        expect((await r.turn("Create a file named plan-test.txt")).reason).toBe("done");
        expect(r.rec.extra).toEqual([]);
    });

    test("what it does unasked is its mode's to decide: no notice, no stop, whatever Cavvy's mode", async () => {
        for (const mode of ["auto", "default"] as const) {
            const r = await replay("auto-new", { mode });
            expect((await r.turn("Create a file named note.txt")).reason).toBe("done");
            expect(r.asked).toEqual([]);
            expect(notices(r.agentEvents())).toEqual([]);
        }
    });

    test("an image it drops says so", async () => {
        const r = await replay("image");
        await r.turn("What is the color?", [{ type: "image", mediaType: "image/png", data: "AAAA" }]);
        expect(notices(r.agentEvents())).toEqual([expect.stringMatching(/^warn: Image 1 was dropped before send: too small/)]);
    });
});

describe("Grok's part of agents.ts", () => {
    const g = acpAgent("grok");
    test("its process starts in the session's mode; Plan is a mode of the session, in a process that asks", () => {
        expect(GROK).toMatchObject({ acpArgs: ["agent", "--no-leader", "stdio"], stopGraceMs: 5000, cli: { command: "grok", signIn: "grok login", signOut: "grok logout" } });
        expect(GROK.caps.autoReviewer).toBe(true);
        for (const [mode, own] of [["default", "default"], ["acceptEdits", "acceptEdits"], ["auto", "auto"], ["bypassPermissions", "bypassPermissions"], ["plan", "default"]]) {
            expect(g.spawn({ cwd: "/w", trusted: false, mode } as any)).toEqual({ first: ["--permission-mode", own!], args: [], env: {} });
        }
        expect(g.planMode).toBeDefined();
    });

    test("its own tools as Cavvy's that do the same; an MCP server's by its name", () => {
        expect(g.ownTool!("list_dir", { target_directory: "/w/src" })).toMatchObject({ name: "LS" });
        expect(g.ownTool!("spawn_subagent", { description: "Write a note", subagent_type: "general-purpose" })).toMatchObject({ name: "Task" });
        expect(g.ownTool!("use_tool", { tool_name: "github__create_issue", tool_input: { title: "x" } })).toMatchObject({ name: "mcp__github__create_issue", input: { title: "x" } });
        expect(g.ownTool!("use_tool", { tool_name: "not an mcp tool" })).toBeUndefined();
    });
});

// Its record of a session (updates.jsonl), which says what interjections it took: read only where it should be.
describe("Grok's record of a session", () => {
    const rec = acpAgent("grok").interject!.record!;
    const line = (method: string, update: Record<string, unknown>) => JSON.stringify({ method, params: { sessionId: "s1", update } }) + "\n";
    const took = (text: string) => line("session/update", { sessionUpdate: "user_message_chunk", content: { type: "text", text: `<user_query>\n${text}\n</user_query>`, _meta: { displayText: text } }, _meta: { interjection: true } });
    const ended = (id: string) => line("_x.ai/session/update", { sessionUpdate: "turn_completed", prompt_id: id, stop_reason: "cancelled" });
    let home: string;
    const write = (body: string, dir = join(home, "sessions", "%2Fw", "s1")) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "updates.jsonl"), body);
    };
    beforeEach(() => {
        home = realpathSync(tempDir("grok-record-"));
        process.env.GROK_HOME = home;
    });
    afterEach(() => {
        delete process.env.GROK_HOME;
        rmSync(home, { recursive: true, force: true });
    });

    test("what it took in a prompt, by its id; with none, in the last it says ended and after", () => {
        write(took("old") + ended("p1") + took("hello") + ended("p2") + took("next"));
        expect(rec.taken("s1", 0, "p2")).toEqual({ texts: ["hello"], ended: true });
        expect(rec.taken("s1", 0, "p3")).toEqual({ texts: ["next"], ended: false });
        expect(rec.taken("s1", 0)).toEqual({ texts: ["hello", "next"], ended: false });
    });

    test("one that leads out of its sessions folder through a link isn't read", () => {
        const out = realpathSync(tempDir("grok-record-out-"));
        try {
            write(took("hello") + ended("p1"), join(out, "s1"));
            mkdirSync(join(home, "sessions"));
            symlinkSync(out, join(home, "sessions", "%2Fw"));
            expect(() => rec.size("s1")).toThrow("leads out");
            expect(() => rec.taken("s1", 0, "p1")).toThrow("leads out");
            rmSync(join(home, "sessions", "%2Fw"));
            mkdirSync(join(home, "sessions", "%2Fx", "s1"), { recursive: true });
            symlinkSync(join(out, "s1", "updates.jsonl"), join(home, "sessions", "%2Fx", "s1", "updates.jsonl"));
            expect(() => rec.taken("s1", 0, "p1")).toThrow("leads out");
        } finally {
            rmSync(out, { recursive: true, force: true });
        }
    });

    test("a FIFO there isn't waited on", () => {
        const dir = join(home, "sessions", "%2Fw", "s1");
        mkdirSync(dir, { recursive: true });
        expect(Bun.spawnSync(["mkfifo", join(dir, "updates.jsonl")]).exitCode).toBe(0);
        // In a process of its own: one blocked opening it would block this one's tests too.
        const agents = join(import.meta.dir, "../src/backends/acp/agents.ts");
        const script = `const { acpAgent } = await import(${JSON.stringify(agents)}); try { acpAgent("grok").interject.record.taken("s1", 0, "p1"); console.log("read"); } catch (e) { console.log("threw: " + e.message); }`;
        const r = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, GROK_HOME: home }, timeout: 5000 });
        expect(r.stdout.toString().trim()).toBe("threw: its record isn't a file");
    });

    test("a relative GROK_HOME isn't read: Grok resolves it against its own folder", () => {
        write(took("hello") + ended("p1"));
        process.env.GROK_HOME = relative(process.cwd(), home);
        expect(() => rec.size("s1")).toThrow("GROK_HOME is relative");
        expect(() => rec.taken("s1", 0, "p1")).toThrow("GROK_HOME is relative");
    });
});

describe("the backend, on the live pool, against a fake grok", () => {
    let cwd: string;
    let backend: InstanceType<typeof AcpBackend>;
    beforeEach(() => {
        cwd = realpathSync(tempDir("acp-grok-proj-"));
        rmSync(LOG, { force: true });
        process.env.FAKE_LOG = LOG;
        for (const k of ["FAKE_GROK_SIGNED_OUT", "FAKE_GROK_EXIT_MS", "FAKE_GROK_RESUMED_MODE"]) delete process.env[k];
        registry.saveAgentConfig("grok", { path: fake });
        forgetClient("grok");
        backend = new AcpBackend(registry.getProvider("grok")!);
    });
    afterEach(async () => {
        await backend.shutdown();
    });

    /** `now`: the session's mode as it is now (the user may switch it mid-turn); `mode` by default. */
    function turn(prompt: string, o: { mode?: PermissionMode; now?: () => PermissionMode; resumeId?: string; model?: string; effort?: "low" | "high"; key?: string; answer?: (r: BackendPermission) => PermissionAnswer | Promise<PermissionAnswer>; signal?: AbortSignal; plan?: SessionHost["approvePlan"]; ask?: SessionHost["askQuestions"]; setMode?: (m: PermissionMode) => void } = {}) {
        const events: AgentEvent[] = [];
        const ids: string[] = [];
        const { h, asked, usage } = host({ mode: o.now ?? (() => o.mode ?? "default"), answer: o.answer });
        if (o.plan) h.approvePlan = o.plan;
        if (o.ask) h.askQuestions = o.ask;
        if (o.setMode) h.setMode = o.setMode;
        h.sessionId = (id) => ids.push(id);
        const run = backend.runTurn({
            prompt,
            images: [],
            cwd,
            model: backendModel("grok", o.model ?? "grok-4.7"),
            mode: o.mode ?? "default",
            effort: o.effort,
            additionalDirectories: [],
            trusted: false,
            rules: { deny: [], ask: [], root: cwd },
            signal: o.signal ?? new AbortController().signal,
            sessionKey: o.key ?? "s1",
            resumeId: o.resumeId,
            session: h,
            sink: { emit: (e) => events.push(e), drainQueued: () => [] },
        });
        return { run, events, asked, usage, ids };
    }

    test("a turn: its spawn, its tokens and context, and nothing of a turn's after its answer in the next", async () => {
        const a = turn("hi");
        expect(await a.run).toMatchObject({ reason: "done", text: "Hello there" });
        expect(starts()).toHaveLength(1);
        expect(starts()[0]).toMatchObject({ argv: ["--permission-mode", "default", "agent", "--no-leader", "stdio"], cwd });
        expect(a.usage[0]).toEqual({ u: { inputTokens: 400, outputTokens: 14, cacheReadTokens: 2000, reasoningTokens: 6, resolvedModel: "grok:grok-4.7" }, o: { contextTokens: 1300, contextWindow: 256000 } });
        expect(notices(a.events)).toEqual([]);
        const b = turn("again", { resumeId: a.ids[0] });
        expect((await b.run).text).toBe("Hello there");
        expect(b.events.some((e) => e.type === "text" && e.text === "late words")).toBe(false);
        expect(starts()).toHaveLength(1);
    });

    test("model and effort as bare strings; a model it doesn't have says why", async () => {
        const a = turn("hi", { model: "grok-4.6", effort: "low" });
        expect((await a.run).reason).toBe("done");
        expect(received().filter((m) => m.method === "session/set_config_option").map((m) => [m.params.configId, m.params.value])).toEqual([["model", "grok-4.6"], ["reasoning_effort", "low"]]);
        expect(a.usage[0]!.u.resolvedModel).toBe("grok:grok-4.6");
        const b = await turn("hi", { model: "grok-9", key: "s2" }).run;
        expect(b.reason).toBe("error");
        expect(b.error).toMatch(/Invalid params \(unknown model id\)/);
    });

    test("plan mode by session/set_mode, back to default; one process", async () => {
        const a = turn("[[write:p.txt]]", { mode: "plan" });
        expect((await a.run).reason).toBe("done");
        expect(a.asked).toEqual([]);
        expect(existsSync(join(cwd, "p.txt"))).toBe(false);
        const b = turn("[[write:q.txt]]", { resumeId: a.ids[0] });
        expect((await b.run).reason).toBe("done");
        expect(b.asked).toHaveLength(1);
        expect(received().filter((m) => m.method === "session/set_mode").map((m) => m.params.modeId)).toEqual(["plan", "default"]);
        expect(modes()).toEqual(["default"]);
    });

    test("each mode is its own: what it asks about reaches the user, the rest runs; another mode resumes the session in a process started in it", async () => {
        const all = "[[write:MODE.txt]]";
        const go = async (mode: PermissionMode, resumeId?: string) => {
            const w = turn(all.replace("MODE", mode), { mode, resumeId });
            expect((await w.run).reason).toBe("done");
            const id = w.ids[0] ?? resumeId!;
            const r = turn("[[run:make build]]", { mode, resumeId: id });
            expect((await r.run).reason).toBe("done");
            expect(readFileSync(join(cwd, `${mode}.txt`), "utf-8")).toBe("x");
            expect(notices([...w.events, ...r.events])).toEqual([]);
            return { id, asked: [...w.asked, ...r.asked].map((x) => x.toolName) };
        };
        const manual = await go("default");
        expect(manual.asked).toEqual(["Write", "Bash"]);
        expect((await go("acceptEdits", manual.id)).asked).toEqual(["Bash"]);
        expect((await go("auto", manual.id)).asked).toEqual([]);
        expect((await go("bypassPermissions", manual.id)).asked).toEqual([]);
        // Back in Manual it asks again.
        expect((await go("default", manual.id)).asked).toEqual(["Write", "Bash"]);
        expect(modes()).toEqual(["default", "acceptEdits", "auto", "bypassPermissions", "default"]);
        expect(opens()).toEqual([["session/new", null], ...Array(4).fill(["session/resume", manual.id])]);
        // The processes it left exited by themselves (stdin closed), not by a signal.
        expect(logLines().filter((l) => l.signal)).toEqual([]);
    });

    test("out of auto mid-turn: the turn stops, and goes on in a process that resumed the session in the mode picked", async () => {
        let mode: PermissionMode = "auto";
        const a = turn("[[slow]]", { mode: "auto", now: () => mode });
        while (!a.events.some((e) => e.type === "tool_start")) await Bun.sleep(5);
        mode = "default";
        backend.setMode();
        expect(await a.run).toMatchObject({ reason: "done", text: "Working\n\nHello there" });
        const sid = a.ids[0]!;
        expect(received().filter((m) => m.method === "session/cancel")).toHaveLength(1);
        expect(modes()).toEqual(["auto", "default"]);
        expect(opens()).toEqual([["session/new", null], ["session/resume", sid]]);
        const prompts = received().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text);
        expect(prompts).toEqual(["[[slow]]", expect.stringContaining('The user switched the permission mode to "default" while you were working')]);
        const b = turn("[[write:after.txt]]", { resumeId: sid });
        expect((await b.run).reason).toBe("done");
        expect(b.asked).toMatchObject([{ toolName: "Write" }]);
        expect(starts()).toHaveLength(2);
    });

    test("a stricter mode while it asks: the question goes, and it asks again under that mode", async () => {
        let mode: PermissionMode = "acceptEdits";
        let signal: AbortSignal | undefined;
        const a = turn("[[run:make build]]", { mode, now: () => mode, answer: (r) => (signal ? { allow: true } : ((signal = r.signal), new Promise(() => {}))) });
        while (!signal) await Bun.sleep(5);
        mode = "default";
        backend.setMode();
        expect((await a.run).reason).toBe("done");
        expect(signal.aborted).toBe(true);
        expect(modes()).toEqual(["acceptEdits", "default"]);
    });

    test("out of auto while the turn is starting: its prompt goes to a process started in the mode picked", async () => {
        let mode: PermissionMode = "auto";
        const a = turn("[[write:x.txt]]", { mode: "auto", now: () => mode });
        mode = "default";
        backend.setMode(mode);
        expect((await a.run).reason).toBe("done");
        expect(a.asked).toMatchObject([{ toolName: "Write" }]);
        const prompts = received().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text);
        expect(prompts).toEqual(["[[write:x.txt]]"]);
    });

    test("into auto mid-turn: nothing stops; the next turn starts in it", async () => {
        let mode: PermissionMode = "default";
        const ac = new AbortController();
        const a = turn("[[slow]]", { now: () => mode, signal: ac.signal });
        while (!a.events.some((e) => e.type === "tool_start")) await Bun.sleep(5);
        mode = "auto";
        backend.setMode(mode);
        await Bun.sleep(100);
        expect(received().some((m) => m.method === "session/cancel")).toBe(false);
        ac.abort();
        expect((await a.run).reason).toBe("aborted");
        expect(starts()).toHaveLength(1);
        const b = turn("[[write:auto.txt]]", { mode: "auto", resumeId: a.ids[0] });
        expect((await b.run).reason).toBe("done");
        expect(b.asked).toEqual([]);
        expect(starts()).toHaveLength(2);
        expect(modes()).toEqual(["default", "auto"]);
    });

    test("plan lasts across a resume, so a resumed session is set to what Cavvy's mode wants", async () => {
        process.env.FAKE_GROK_RESUMED_MODE = "plan";
        const a = turn("[[write:x.txt]]", { resumeId: "earlier" });
        expect((await a.run).reason).toBe("done");
        expect(a.asked).toHaveLength(1);
        expect(received().filter((m) => m.method === "session/set_mode").map((m) => m.params.modeId)).toEqual(["default"]);
    });

    test("its asks: a yes runs the call, a lasting one is Grok's own (it asks no more), a no without a word stops the turn", async () => {
        const a = turn("[[run:make build]]");
        expect((await a.run).reason).toBe("done");
        expect(a.asked).toEqual([expect.objectContaining({ toolName: "Bash", input: { command: "make build" }, native: true, always: "Don't ask again for bash commands", callId: "call-run" })]);
        expect(tools(a.events)).toEqual(["start Bash Bash(make build)", "end Bash: ran make build"]);
        const b = turn("[[run:make build]]", { key: "s2", answer: () => ({ allow: true, always: true }) });
        expect((await b.run).reason).toBe("done");
        const again = turn("[[run:make test]]", { key: "s2", resumeId: b.ids[0] });
        expect((await again.run).reason).toBe("done");
        expect(again.asked).toEqual([]);
        const c = turn("[[write:n.txt]]", { key: "s3", answer: () => ({ allow: false, message: "no", stop: true }) });
        expect((await c.run).reason).toBe("aborted");
        expect(existsSync(join(cwd, "n.txt"))).toBe(false);
        expect(notices(c.events)).toEqual([]);
        expect(picks()).toEqual(["allow-once", "always-allow", "reject-once"]);
    });

    test("a no with words: Grok ends its prompt at it, so the words go as the turn's next one, and the turn goes on", async () => {
        const a = turn("[[write:n.txt]]", { answer: () => ({ allow: false, message: "Use notes/ instead.", stop: false, fromUser: true }) });
        expect(await a.run).toMatchObject({ reason: "done", text: expect.stringContaining("Hello there") });
        expect(existsSync(join(cwd, "n.txt"))).toBe(false);
        const prompts = received().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text);
        expect(prompts).toEqual(["[[write:n.txt]]", expect.stringContaining("Use notes/ instead.")]);
        expect(notices(a.events)).toEqual([]);
    });

    test("in Bypass nothing reaches the user", async () => {
        const a = turn("[[run:make]]", { mode: "bypassPermissions" });
        expect((await a.run).reason).toBe("done");
        expect(a.asked).toEqual([]);
        expect(modes()).toEqual(["bypassPermissions"]);
    });

    test("a call's row shows as it starts, though Grok never says one is in progress", async () => {
        const ac = new AbortController();
        const a = turn("[[slow]]", { mode: "auto", signal: ac.signal });
        for (let i = 0; i < 400 && !tools(a.events).length; i++) await Bun.sleep(5);
        expect(tools(a.events)).toEqual(["start Bash Bash(sleep 20)"]);
        ac.abort();
        await a.run;
    });

    test("Esc: aborted; the command it never ends is closed", async () => {
        const ac = new AbortController();
        const a = turn("[[slow]]", { signal: ac.signal });
        while (!a.events.some((e) => e.type === "tool_start")) await Bun.sleep(5);
        ac.abort();
        expect((await a.run).reason).toBe("aborted");
        expect(a.events.find((e) => e.type === "tool_end")).toMatchObject({ result: { isError: true, content: expect.stringContaining("Cancelled") } });
        expect((await turn("next", { resumeId: a.ids[0] }).run).text).toBe("Hello there");
    });

    test("Esc it doesn't answer: the turn ends as stopped, and says it went unanswered (nothing goes on to it then)", async () => {
        process.env.FAKE_ACP_IGNORE_CANCEL = "1";
        try {
            await backend.shutdown();
            backend = new AcpBackend(registry.getProvider("grok")!, { interruptMs: 200 });
            const ac = new AbortController();
            const a = turn("[[slow]]", { signal: ac.signal });
            while (!a.events.some((e) => e.type === "tool_start")) await Bun.sleep(5);
            ac.abort();
            expect(await a.run).toMatchObject({ reason: "aborted", unanswered: true });
        } finally {
            delete process.env.FAKE_ACP_IGNORE_CANCEL;
        }
    });

    test("Esc, then out of auto before the deadline, unanswered: the turn ends aborted at Esc's deadline, and the auto process is stopped", async () => {
        process.env.FAKE_ACP_IGNORE_CANCEL = "1";
        try {
            await backend.shutdown();
            backend = new AcpBackend(registry.getProvider("grok")!, { interruptMs: 1000 });
            let mode: PermissionMode = "auto";
            const ac = new AbortController();
            const a = turn("[[slow]]", { mode: "auto", now: () => mode, signal: ac.signal });
            while (!a.events.some((e) => e.type === "tool_start")) await Bun.sleep(5);
            const live = backend.pool.get("s1", "grok")!;
            const pid = live.pid!;
            const t0 = Date.now();
            ac.abort();
            await Bun.sleep(500);
            mode = "default";
            backend.setMode(mode);
            const r = await a.run;
            // At Esc's deadline, not one from the mode change.
            expect(Date.now() - t0).toBeGreaterThanOrEqual(950);
            expect(Date.now() - t0).toBeLessThan(1400);
            expect(r).toMatchObject({ reason: "aborted" });
            // Esc's: nothing goes on under the new mode.
            expect(received().filter((m) => m.method === "session/prompt")).toHaveLength(1);
            expect(starts()).toHaveLength(1);
            for (let i = 0; i < 300 && live.state !== "dead"; i++) await Bun.sleep(10);
            expect(live.state).toBe("dead");
            expect(() => process.kill(pid, 0)).toThrow();
        } finally {
            delete process.env.FAKE_ACP_IGNORE_CANCEL;
        }
    });

    test("a slow stop: it's given time to exit on its own once its stdin closes", async () => {
        process.env.FAKE_GROK_EXIT_MS = "3000";
        expect((await turn("hi").run).reason).toBe("done");
        const t0 = Date.now();
        await backend.shutdown();
        expect(Date.now() - t0).toBeGreaterThanOrEqual(2900);
        expect(logLines().filter((l) => l.exit)).toEqual([{ exit: "stdin" }]);
        expect(logLines().filter((l) => l.signal)).toEqual([]);
    }, 15_000);

    test("an image it drops says so; a lost session is resumeFailed", async () => {
        const a = turn("[[image]]");
        expect((await a.run).reason).toBe("done");
        expect(notices(a.events)).toEqual([expect.stringMatching(/^warn: Image 1 was dropped/)]);
        const b = await turn("hi", { resumeId: "gone_1", key: "s2" }).run;
        expect(b).toMatchObject({ reason: "error", resumeFailed: true });
        expect(b.error).toMatch(/^Couldn't resume the Grok Build session: Internal error \(Path not found\.\)/);
    });

    test("status from `grok models`, without reading its sign-in; signed out, a turn says to sign in", async () => {
        expect(await acpStatus("grok")).toMatchObject({ installed: true, signedIn: true, path: fake, description: "Grok Build, signed in with grok.com", signIn: "grok login", signOut: "grok logout" });
        expect((await acpModels("grok")).map((m) => m.id)).toEqual(["grok-4.7", "grok-4.6"]);
        expect(received()).toEqual([]);
        process.env.FAKE_GROK_SIGNED_OUT = "1";
        expect(await acpStatus("grok")).toMatchObject({ installed: true, signedIn: false, description: "Grok Build, not signed in" });
        const r = await turn("hi").run;
        expect(r.reason).toBe("error");
        expect(r.error).toMatch(/Grok Build isn't signed in: Authentication required \(no auth method id provided\)\. Sign in with `grok login`, then try again\./);
        delete process.env.FAKE_GROK_SIGNED_OUT;
        const c = await turn("[[auth]]", { key: "s2" }).run;
        expect(c.error).toMatch(/Sign in with `grok login`/);
        expect((await clientFor("grok")).constructor.name).toBe("AcpBackend");
        expect(loginCommand("grok").argv).toEqual([fake, "login"]);
    });

    test("a plan it presents is Cavvy's plan card: words change it, a yes goes on in the mode picked", async () => {
        const plans: string[] = [];
        const picked: PermissionMode[] = [];
        let mode: PermissionMode = "plan";
        const a = turn("[[plan]]", { mode: "plan", now: () => mode, setMode: (m) => picked.push((mode = m)), plan: async (p) => (plans.push(p), plans.length === 1 ? { approved: false, feedback: " Call it y.txt " } : { approved: true, mode: "default" }) });
        expect(await a.run).toMatchObject({ reason: "done", text: "Building" });
        expect(plans).toEqual(["# Add z.txt\n\n1. Create it.", "# Add z.txt\n\n1. Create it.\n2. Call it y.txt"]);
        expect(userAnswers()).toEqual([{ outcome: "rejected", feedback: "Call it y.txt" }, { outcome: "approved" }]);
        expect(picked).toEqual(["default"]);
        // The plan card in the chat reads the plan from the call, and where it stands from its end.
        expect(a.events.flatMap((e) => (e.type === "tool_start" ? [[e.call.name, e.call.input]] : []))).toEqual(plans.map((plan) => ["ExitPlanMode", { plan }]));
        expect(tools(a.events).filter((t) => t.startsWith("end"))).toEqual(["end ExitPlanMode error: The user wants changes to the plan:\nCall it y.txt", "end ExitPlanMode: The user approved the plan (permission mode: Manual)."]);
        // It left its plan mode itself.
        const b = turn("hi", { resumeId: a.ids[0] });
        expect((await b.run).reason).toBe("done");
        expect(received().filter((m) => m.method === "session/set_mode").map((m) => m.params.modeId)).toEqual(["plan"]);
    });

    test("a plan approved, then Plan again: it's put back in its plan mode, in the same process", async () => {
        let mode: PermissionMode = "plan";
        const a = turn("[[plan]]", { mode: "plan", now: () => mode, setMode: (m) => (mode = m), plan: async () => ({ approved: true, mode: "default" }) });
        expect((await a.run).reason).toBe("done");
        mode = "plan";
        const b = turn("[[plan]]", { mode: "plan", now: () => mode, setMode: (m) => (mode = m), plan: async () => ({ approved: true, mode: "default" }), resumeId: a.ids[0] });
        expect((await b.run).reason).toBe("done");
        expect(received().filter((m) => m.method === "session/set_mode").map((m) => m.params.modeId)).toEqual(["plan", "plan"]);
        expect(starts()).toHaveLength(1);
    });

    test("a plan approved into another mode than its process's: it goes on in a process started in that one, told it's approved", async () => {
        for (const [into, asked] of [["auto", []], ["acceptEdits", ["Bash"]]] as const) {
            rmSync(LOG, { force: true });
            let mode: PermissionMode = "plan";
            const a = turn("[[plan]]", { key: into, mode: "plan", now: () => mode, setMode: (m) => (mode = m), plan: async () => ({ approved: true, mode: into }) });
            expect((await a.run).reason).toBe("done");
            expect(modes()).toEqual(["default", into]);
            expect(opens()).toEqual([["session/new", null], ["session/resume", a.ids[0]]]);
            const prompts = received().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text);
            expect(prompts).toEqual(["[[plan]]", "I approve the plan. Implement it now."]);
            expect(tools(a.events).filter((t) => t.startsWith("end"))).toEqual([expect.stringMatching(/^end ExitPlanMode: The user approved the plan/)]);
            const b = turn("[[run:make build]]", { key: into, mode: into, resumeId: a.ids[0] });
            expect((await b.run).reason).toBe("done");
            expect(b.asked.map((r) => r.toolName)).toEqual([...asked]);
            expect(starts()).toHaveLength(2);
        }
    });

    test("Plan again while an approved plan is carried out stops it", async () => {
        let mode: PermissionMode = "plan";
        const a = turn("[[plan:make build]]", { mode: "plan", now: () => mode, setMode: (m) => (mode = m), plan: async () => ({ approved: true, mode: "default" }), answer: () => new Promise(() => {}) });
        while (!a.asked.length) await Bun.sleep(5);
        mode = "plan";
        backend.setMode();
        expect((await a.run).reason).toBe("done");
        expect(received().filter((m) => m.method === "session/set_mode").map((m) => m.params.modeId)).toEqual(["plan", "plan"]);
        expect(tools(a.events).some((t) => t.includes("ran make build"))).toBe(false);
    });

    test("a no to its plan without a word stops the turn; Esc while the card is up too", async () => {
        const a = turn("[[plan]]", { mode: "plan", plan: async () => ({ approved: false }) });
        const end = await a.run;
        expect(end.text).not.toContain("What should change?");
        expect(end.reason).not.toBe("error");
        expect(userAnswers()[0]).toEqual({ outcome: "rejected" });
        expect(tools(a.events).at(-1)).toBe("end ExitPlanMode error: The user rejected the plan.");
        const ac = new AbortController();
        let up = false;
        const b = turn("[[plan]]", { mode: "plan", key: "s2", signal: ac.signal, plan: () => ((up = true), new Promise(() => {})) });
        for (let i = 0; i < 500 && !up; i++) await Bun.sleep(5);
        expect(up).toBe(true);
        ac.abort();
        expect((await b.run).reason).toBe("aborted");
    });

    test("its questions are Cavvy's question card; dismissed, it goes on without an answer", async () => {
        const asked: unknown[] = [];
        const a = turn("[[ask]]", { ask: async (qs, shown) => (asked.push(qs), shown?.([{ question: "Tea or coffee?", answer: "Hot chocolate" }]), [["Hot chocolate"], ["Nuts", "Figs"]]) });
        expect(await a.run).toMatchObject({ reason: "done", text: '{"Tea or coffee?":["Hot chocolate"],"Which snacks?":["Nuts","Figs"]}' });
        expect(asked).toEqual([[
            { question: "Tea or coffee?", options: [{ label: "Tea", description: "A cup of tea." }, { label: "Coffee" }], multiSelect: false, attach: true },
            { question: "Which snacks?", options: [{ label: "Nuts" }, { label: "Figs" }], multiSelect: true, attach: true },
        ]]);
        expect(tools(a.events)[0]).toBe("start AskUserQuestion Tea or coffee?");
        expect(a.events.flatMap((e) => (e.type === "tool_end" ? [e.result.display?.answers] : []))).toContainEqual([{ question: "Tea or coffee?", answer: "Hot chocolate" }]);
        const b = turn("[[ask]]", { key: "s2", ask: async () => undefined });
        expect(await b.run).toMatchObject({ reason: "done", text: "No answer" });
        expect(userAnswers().at(-1)).toEqual({ outcome: "cancelled" });
    });

    test("a stricter mode while a question waits: the question goes, and the turn goes on under that mode", async () => {
        let mode: PermissionMode = "default";
        let withdrawn: AbortSignal | undefined;
        const a = turn("[[ask]]", { now: () => mode, ask: (_, __, s) => ((withdrawn = s), new Promise(() => {})) });
        while (!withdrawn) await Bun.sleep(5);
        mode = "plan";
        backend.setMode();
        expect((await a.run).reason).toBe("done");
        expect(withdrawn.aborted).toBe(true);
    });

    test("a subagent's ask (its own session): labelled, with no row of its own; a no stops that subagent, not the turn", async () => {
        const a = turn("[[subagent:note.txt]]");
        expect((await a.run).reason).toBe("done");
        expect(a.asked.map((r) => [r.toolName, r.agentLabel ?? null, r.callId ?? null])).toEqual([["Task", null, "call-spawn"], ["Write", "Write a note", null]]);
        expect(readFileSync(join(cwd, "note.txt"), "utf-8")).toBe("x");
        expect(tools(a.events)).toEqual(["start Task Task(Write a note)", "end Task: The subagent wrote it."]);
        const b = turn("[[subagent:no.txt]]", { key: "s2", answer: (r) => (r.agentLabel ? { allow: false, message: "no", stop: true } : { allow: true }) });
        expect((await b.run).reason).toBe("done");
        expect(existsSync(join(cwd, "no.txt"))).toBe(false);
        expect(tools(b.events).at(-1)).toBe("end Task: The subagent couldn't write it.");
    });

    test("Esc while it asks: the question goes, and the call doesn't run", async () => {
        let signal: AbortSignal | undefined;
        const ac = new AbortController();
        const a = turn("[[write:esc.txt]]", { signal: ac.signal, answer: (r) => ((signal = r.signal), new Promise(() => {})) });
        while (!a.asked.length) await Bun.sleep(5);
        ac.abort();
        expect((await a.run).reason).toBe("aborted");
        expect(signal?.aborted).toBe(true);
        expect(existsSync(join(cwd, "esc.txt"))).toBe(false);
    });
});

describe("Grok through the Agent loop", () => {
    let cwd: string;
    beforeEach(() => {
        cwd = realpathSync(tempDir("acp-grok-agent-"));
        rmSync(LOG, { force: true });
        process.env.FAKE_LOG = LOG;
        registry.saveAgentConfig("grok", { path: fake });
        forgetClient("grok");
    });
    afterEach(async () => {
        await ((await clientFor("grok")) as any).shutdown?.();
    });

    async function makeAgent(o: { mode?: PermissionMode; settings?: any; ask?: (r: PermissionRequest) => PermissionResponse; plan?: NonNullable<import("../src/tools/types").ToolUI["approvePlan"]>; question?: import("../src/agent/question").AskQuestion } = {}) {
        const settings = o.settings ?? {};
        const events: AgentEvent[] = [];
        const asked: PermissionRequest[] = [];
        let mode: PermissionMode = o.mode ?? "default";
        trust.trustForSession(cwd);
        const client = await clientFor("grok");
        const agent = new Agent({
            session: Session.create(cwd, { persist: false }),
            model: { provider: "grok", id: "grok-4.7" },
            client,
            settings: () => settings,
            checker: new PermissionChecker(() => settings, cwd),
            tools: BUILTIN_TOOLS,
            mode: { get: () => mode, set: (m) => (mode = m) },
            toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map() },
            host: {
                drainQueued: () => [],
                emit: (e) => events.push(e),
                ui: { ...(o.plan ? { approvePlan: o.plan } : {}), ...(o.question ? { askQuestion: o.question } : {}) },
                askPermission: o.ask
                    ? async (req) => {
                          asked.push(req);
                          return o.ask!(req);
                      }
                    : undefined,
            },
        });
        return { agent, events, asked, setMode: (m: PermissionMode) => (mode = m), run: (text: string) => agent.run([{ type: "text", text }], { signal: new AbortController().signal }) };
    }

    test("a plan approved into Auto: Grok goes on in its own Auto, and nothing asks", async () => {
        const a = await makeAgent({ mode: "plan", plan: async () => ({ approved: true, mode: "auto" }), ask: () => ({ allow: true }) });
        expect(await a.run("[[plan]]")).toBe("done");
        expect(modes()).toEqual(["default", "auto"]);
        expect(await a.run("[[run:make build]]")).toBe("done");
        expect(a.asked).toEqual([]);
        expect(starts()).toHaveLength(2);
    });

    test("Grok decides, by its mode and its own rules: Cavvy's rules and hooks aren't asked", async () => {
        const settings = { permissions: { deny: ["Write(secret.txt)"], allow: ["Bash(make*)"] }, hooks: { PreToolUse: [{ command: "exit 2" }] } };
        const a = await makeAgent({ settings, ask: () => ({ allow: true }) });
        expect(await a.run("[[write:secret.txt]]")).toBe("done");
        expect(await a.run("[[run:make]]")).toBe("done");
        expect(a.asked.map((r) => [r.tool.name, r.always])).toEqual([["Write", "Allow all edits during this session"], ["Bash", "Don't ask again for bash commands"]]);
        expect(existsSync(join(cwd, "secret.txt"))).toBe(true);
        a.setMode("auto");
        expect(await a.run("[[write:b.txt]]")).toBe("done");
        expect(a.asked).toHaveLength(2);
    });

    test("the user's lasting yes is Grok's to keep; their no ends the turn, and one with words goes on with them", async () => {
        const said: PermissionResponse[] = [{ allow: true, always: true }, { allow: false }, { allow: false, feedback: "Use notes/ instead." }];
        const a = await makeAgent({ ask: () => said.shift()! });
        expect(await a.run("[[run:make]]")).toBe("done");
        expect(await a.run("[[run:make test]]")).toBe("done");
        expect(a.asked).toHaveLength(1);
        expect(await a.run("[[write:note.txt]]")).toBe("denied");
        expect(await a.run("[[write:note.txt]]")).toBe("done");
        expect(existsSync(join(cwd, "note.txt"))).toBe(false);
        expect(received().filter((m) => m.method === "session/prompt").at(-1).params.prompt[0].text).toContain("Use notes/ instead.");
        expect(picks()).toEqual(["always-allow", "reject-once", "reject-once"]);
    });

    test("a question withdrawn by a stricter mode isn't kept as one the user didn't answer; one they answered before it is", async () => {
        let withdrawn: AbortSignal | undefined;
        const a = await makeAgent({ question: async (q, _options, _multi, _form, w) => (q === "Tea or coffee?" ? ["Tea"] : ((withdrawn = w), new Promise((r) => w!.addEventListener("abort", () => r(undefined))))) });
        const done = a.run("[[ask]]");
        while (!withdrawn) await Bun.sleep(5);
        a.setMode("plan");
        ((await clientFor("grok")) as InstanceType<typeof AcpBackend>).setMode();
        expect(await done).toBe("done");
        const kept = JSON.stringify(a.agent.session.messages);
        expect(kept).toContain("Tea or coffee?");
        expect(kept).not.toContain("Which snacks?");
    });

    test("out of auto mid-turn, then a Stop hook's continuation: it goes on in the process started in the mode picked", async () => {
        const counter = join(cwd, "stop-hook-ran");
        const a = await makeAgent({ mode: "auto", settings: { hooks: { Stop: [{ command: `[ -e '${counter}' ] && exit 0; touch '${counter}'; echo 'keep going' >&2; exit 2` }] } } });
        const done = a.run("[[slow]]");
        while (!a.events.some((e) => e.type === "tool_start")) await Bun.sleep(5);
        a.setMode("default");
        ((await clientFor("grok")) as InstanceType<typeof AcpBackend>).setMode();
        expect(await done).toBe("done");
        expect(existsSync(counter)).toBe(true);
        const prompts = received().filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text);
        expect(prompts).toEqual(["[[slow]]", expect.stringContaining('switched the permission mode to "default"'), expect.stringContaining("keep going")]);
        // The continuation ran in the process the switch left: Grok isn't in Auto while Cavvy shows Manual.
        expect(modes()).toEqual(["auto", "default"]);
    });

    test("Cavvy's EnterWorktree (Grok has none): Grok's ask is answered yes, the user is asked once as it runs; its next turn is a new session in the worktree", async () => {
        const g = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd });
        g("init", "-q", "-b", "main");
        writeFileSync(join(cwd, "readme.txt"), "hi\n");
        g("add", "-A");
        g("commit", "-q", "-m", "init");
        // Its sessions kept by folder: not found from the worktree.
        process.env.GROK_HOME = realpathSync(tempDir("grok-wt-home-"));
        try {
            const a = await makeAgent({ ask: () => ({ allow: true }) });
            expect(await a.run('[[mcp:enter_worktree {"name":"grok-wt"}]]')).toBe("done");
            const wt = join(cwd, ".claude", "worktrees", "grok-wt");
            expect(answers().map((x) => x.outcome?.optionId)).toEqual(["allow-once"]);
            expect(a.asked.map((r) => r.tool.name)).toEqual(["EnterWorktree"]);
            expect(a.events.filter((e) => e.type === "cwd")).toEqual([{ type: "cwd", cwd: wt }]);
            expect(a.events.find((e) => e.type === "tool_start")).toMatchObject({ call: { name: "EnterWorktree", input: { name: "grok-wt" } } });
            expect(logLines().find((l) => l.mcpResult)?.mcpResult).toMatchObject({ isError: false, text: expect.stringContaining(`This session works there now`) });
            // Its next turn: in the worktree, where its session isn't found, so a new one, said as a move (not a failure).
            expect(await a.run("hello")).toBe("done");
            const [first, ...later] = logLines().filter((l) => l.argv).map((l) => realpathSync(l.cwd));
            expect([first, [...new Set(later)]]).toEqual([cwd, [wt]]);
            expect(logLines().filter((l) => l.received?.method === "session/new").map((l) => l.received.params.cwd)).toEqual([cwd, wt]);
            // Its message is what shows: no text in its place (an info notice shows `text` instead of it), not Grok's "Path not found."
            expect(a.events.filter((e) => e.type === "notice").map((e) => e.type === "notice" && [e.level, e.message, e.data?.text])).toEqual([["info", "Grok Build continues in a new session in grok-wt, with this conversation as context.", undefined]]);
        } finally {
            delete process.env.GROK_HOME;
        }
    });

    describe("Cavvy's browser tools, which Grok has none of", () => {
        const { fakeChromeProgram } = require("./helpers/fake-chrome") as typeof import("./helpers/fake-chrome");
        const { forgetChromeLookup } = require("../src/browser/chrome") as typeof import("../src/browser/chrome");
        const savedBrowser = process.env.CAVVY_BROWSER;
        const made: InstanceType<typeof Agent>[] = [];
        beforeEach(() => {
            process.env.CAVVY_BROWSER = fakeChromeProgram();
            forgetChromeLookup();
        });
        afterEach(async () => {
            for (const a of made.splice(0)) await a.state.browser?.dispose();
            process.env.CAVVY_BROWSER = savedBrowser;
            forgetChromeLookup();
        });

        test("reading one goes unasked, though Grok asks; acting is Grok's to ask about, and a no is the user's", async () => {
            const a = await makeAgent({ ask: () => ({ allow: false }) });
            made.push(a.agent);
            expect(await a.run('[[mcp:browser_navigate {"url":"http://localhost:4000/"}]]')).toBe("done");
            expect(answers().map((x) => x.outcome?.optionId)).toEqual(["allow-once"]);
            expect(a.asked).toEqual([]);
            expect(logLines().find((l) => l.mcpResult)?.mcpResult).toMatchObject({ isError: false, text: expect.stringContaining('button "Click me"') });
            expect(a.events.find((e) => e.type === "tool_start")).toMatchObject({ call: { name: "BrowserNavigate", input: { url: "http://localhost:4000/" } } });
            rmSync(LOG, { force: true });
            await a.run('[[mcp:browser_act {"action":"click","ref":"e5"}]]');
            expect(a.asked.map((r) => [r.tool.name, r.input.action])).toEqual([["BrowserAct", "click"]]);
            expect(picks()).toEqual(["reject-once"]);
            expect(logLines().some((l) => l.mcpResult)).toBe(false);
        });
    });
});

describe("a reply that breaks off, in the app", () => {
    test("a message Grok refuses while the reply is waited for: the reply shows once, and so when the session is reopened", async () => {
        rmSync(LOG, { force: true });
        process.env.FAKE_LOG = LOG;
        process.env.FAKE_GROK_INTERJECT_REFUSED = "1";
        registry.saveAgentConfig("grok", { path: fake });
        forgetClient("grok");
        const cwd = realpathSync(tempDir("grok-broke-proj-"));
        const { Engine } = await import("../src/server/engine");
        const engine = new Engine({ startCwd: cwd, listModels: async () => [] });
        const client = { subs: new Set<string>(), send() {} };
        engine.clients.add(client);
        const first = (view: any) => view.turns[0].blocks.flatMap((b: any) => (b.t === "text" ? [b.text] : []));
        const until = async (f: () => boolean) => {
            for (let i = 0; i < 400 && !f(); i++) await Bun.sleep(20);
            expect(f()).toBe(true);
        };
        try {
            const { state } = await engine.handle(client, "session.create", { cwd });
            const rt = engine.runtimes.get(state.id)!;
            await engine.handle(client, "session.setModel", { id: state.id, ref: "grok:grok-4.7", persist: false });
            await engine.handle(client, "session.send", { id: state.id, text: "[[broke]]" });
            await until(() => /^Retrying/.test(rt.snapshot().state.activity?.label ?? ""));
            expect(first(rt.snapshot())).toEqual(["Before"]);
            await engine.handle(client, "session.send", { id: state.id, text: "banana", mode: "steer" });
            await until(() => received().some((m) => m.method === "_x.ai/interject"));
            await until(() => !rt.busy);
            expect(first(rt.snapshot())).toEqual(["Before after"]);
            await engine.stop();
            const again = new Engine({ startCwd: cwd, listModels: async () => [] });
            again.clients.add(client);
            try {
                expect(first(await again.handle(client, "session.open", { id: state.id }))).toEqual(["Before after"]);
            } finally {
                await again.stop();
            }
        } finally {
            await engine.stop();
            delete process.env.FAKE_GROK_INTERJECT_REFUSED;
        }
    });
});
