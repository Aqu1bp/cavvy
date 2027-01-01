// Claude Code on the live CLI layer (#219 PR 4), through the real Agent loop with
// the fake `claude` (test/fixtures/fake-claude.ts), which, like Claude Code 2.1.304,
// stays up between turns. One process per session; a turn ends at the result that
// answers its prompt; background work outlives it and reports in a wake turn;
// Esc stops only the answer. Nothing here runs the real CLI.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { fakeLog } from "./helpers/fake-env";

const { cleanup } = isolate();
const registry = await import("../src/providers/registry");
const { clientFor, forgetClient } = await import("../src/providers/models");
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { PermissionChecker } = await import("../src/permissions/checker");
const { BUILTIN_TOOLS } = await import("../src/tools/index");
const { SessionBackground } = await import("../src/agent/background");
const { WakeQueue } = await import("../src/agent/wakes");
const { liveTiming, CARRIER_COMMAND, outputTail, claudePathSlug } = await import("../src/backends/claude-live");
const { stopTiming } = await import("../src/backends/cli");
const trust = await import("../src/config/trust");

type AgentEvent = import("../src/agent/agent").AgentEvent;
type PermissionRequest = import("../src/agent/agent").PermissionRequest;
type PermissionResponse = import("../src/agent/agent").PermissionResponse;
type BackendWake = import("../src/backends/types").BackendWake;
type ClaudeCodeBackend = import("../src/backends/claude-code").ClaudeCodeBackend;
type ModelInfo = import("../src/providers/types").ModelInfo;

const bin = tempDir("fake-claude-live-");
const LOG = join(bin, "log.jsonl");
const claudeBin = join(bin, "claude");
writeFileSync(claudeBin, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-claude.ts")}" "$@"\n`);
chmodSync(claudeBin, 0o755);

const timing = { ...liveTiming };
const interruptMs = stopTiming.interruptMs;

afterAll(() => {
    cleanup();
    rmSync(bin, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
});

let cwd: string;
beforeEach(() => {
    const real = tempDir("claude-live-proj-");
    cwd = `${real}-link`;
    symlinkSync(real, cwd);
    rmSync(LOG, { force: true });
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
    process.env.FAKE_LOG = LOG;
    // Claude Code's temporary folder (background commands' output files go under it): one of the test's own.
    process.env.CLAUDE_CODE_TMPDIR = tempDir("claude-code-tmp-");
    registry.saveAgentConfig("claude-code", { path: claudeBin });
    forgetClient("claude-code");
});

afterEach(async () => {
    Object.assign(liveTiming, timing);
    stopTiming.interruptMs = interruptMs;
    const c = (await clientFor("claude-code")) as ClaudeCodeBackend;
    await c.shutdown();
});

function logLines(): any[] {
    return fakeLog(LOG);
}
const starts = () => logLines().filter((l) => l.argv && l.argv[0] !== "auth");
const received = () => logLines().flatMap((l) => (l.received ? [l.received] : []));
const controls = (subtype: string) => received().filter((m) => m.type === "control_request" && m.request?.subtype === subtype).map((m) => m.request);
const userTexts = () => received().flatMap((m) => (m.type === "user" ? m.message.content.filter((c: any) => c.type === "text").map((c: any) => c.text as string) : []));
const notices = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "notice" ? [`${e.level}: ${e.message}`] : []));
const texts = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "assistant" ? e.message.content.map((c) => (c.type === "text" ? c.text : "")) : []));

async function until(cond: () => boolean, ms = 8000, what = "condition") {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await Bun.sleep(20);
    }
}

interface Opts {
    settings?: any;
    ask?: (req: PermissionRequest) => PermissionResponse | Promise<PermissionResponse>;
    /** The answer to a plan it presents (none: nobody to ask). */
    plan?: NonNullable<import("../src/tools/types").ToolUI["approvePlan"]>;
    /** No wake handler: the run takes the CLI's report turns itself (as -p does). */
    oneShot?: boolean;
    session?: InstanceType<typeof Session>;
    queued?: string[][];
    /** The host's drainQueued, in place of taking `queued` one batch at a time. */
    drain?: () => string[] | Promise<string[]>;
    /** The watches' events, which join a running turn (synthetic). */
    watch?: InstanceType<typeof WakeQueue>;
}

async function makeAgent(o: Opts = {}) {
    const settings = o.settings ?? {};
    const events: AgentEvent[] = [];
    const wakes: BackendWake[] = [];
    let mode: import("../src/permissions/modes").PermissionMode = "default";
    trust.trustForSession(cwd);
    const client = await clientFor("claude-code");
    const session = o.session ?? Session.create(cwd, { persist: false });
    const background = new SessionBackground();
    const queued = [...(o.queued ?? [])];
    const agent = new Agent({
        session,
        model: { provider: "claude-code", id: "default" },
        client,
        settings: () => settings,
        checker: new PermissionChecker(() => settings, cwd),
        tools: BUILTIN_TOOLS,
        mode: { get: () => mode, set: (m) => (mode = m) },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map(), background, ...(o.watch ? { wakes: o.watch, watchers: new Map() } : {}) },
        host: {
            emit: (e) => events.push(e),
            drainQueued: o.drain ?? (() => queued.shift() ?? []),
            ui: o.plan ? { approvePlan: o.plan } : {},
            askPermission: o.ask ? async (req) => o.ask!(req) : o.oneShot ? undefined : async () => ({ allow: true }),
            ...(o.oneShot ? {} : { wake: (w: BackendWake) => void wakes.push(w) }),
        },
    });
    const run = (text: string, signal = new AbortController().signal) => agent.run([{ type: "text", text }], { signal });
    /** The mode as the user switches it: the agent hears of it (setMode: only as it's read next). */
    const switchMode = (m: typeof mode) => {
        const from = mode;
        mode = m;
        agent.noteModeChange(from, m);
    };
    /** Adopt a wake as the runtime does: a wake turn that takes the CLI's own turn. */
    const adopt = (w: BackendWake, signal = new AbortController().signal) => agent.run([{ type: "text", text: w.label ?? "reported back" }], { signal, kind: w.prompt ? "prompt" : "wake", adopt: w });
    return { agent, events, wakes, session, run, adopt, background, client: client as ClaudeCodeBackend, setMode: (m: typeof mode) => (mode = m), switchMode, queued };
}

describe("final review, blocker 3: a task's label is redacted whole, then cut", () => {
    test("a secret across the 300th character of a sub-agent's description leaves no piece of itself in the label", async () => {
        const { registerSecret, unregisterSecret } = await import("../src/util/redact");
        const secret = "zz9-PLURAL-Z-ALPHA-6tb2kq8wqe";
        registerSecret(secret, "test key");
        try {
            process.env.FAKE_SCENARIO = "agent-background";
            process.env.FAKE_AGENT_DESC = `${"x".repeat(290)} ${secret}`;
            const { run, agent } = await makeAgent();
            expect(await run("map auth in the background")).toBe("done");
            const task = agent.backgroundTasks().find((t) => t.id === "agent-1");
            expect(task?.label.startsWith("xxxx")).toBe(true);
            expect(task?.label).not.toContain("zz9-PLURA");
        } finally {
            unregisterSecret(secret);
        }
    });
});

describe("a prompt with Cavvy's catch-up (after a model switch) goes as the user's", () => {
    test("not synthetic; the catch-up is a block of its own before the user's words, the last block", async () => {
        const session = Session.create(cwd, { persist: false });
        session.push({ role: "user", content: [{ type: "text", text: "earlier, with another model" }], meta: { kind: "prompt" } });
        session.push({ role: "assistant", content: [{ type: "text", text: "a reply quoting @secrets.txt" }] });
        const { run } = await makeAgent({ session });
        expect(await run("go on")).toBe("done");
        const first = received().find((m) => m.type === "user");
        // Synthetic, Claude Code 2.1.304 records it as not the user's, and the model may refuse what they asked.
        expect(first.isSynthetic).toBeUndefined();
        const blocks = first.message.content.filter((b: any) => b.type === "text").map((b: any) => b.text);
        expect(blocks).toHaveLength(2);
        expect(blocks[0]).toContain("conversation-so-far");
        expect(blocks[0]).toContain("@secrets.txt");
        expect(blocks[1]).toBe("go on");
        expect(starts()).toHaveLength(1);
    });
});

describe("one Claude Code process per session", () => {
    for (const liveSessions of [true, false]) test(`a silent initialize ends the turn, preserves the saved session and sends no user message (live ${liveSessions})`, async () => {
        const { run, client, session, events } = await makeAgent({ settings: { agentCli: { liveSessions } } });
        expect(await run("already answered")).toBe("done");
        const before = { ...session.backends.get("claude-code")! };
        await client.shutdown();
        liveTiming.initializeMs = 350;
        process.env.FAKE_HANG_INITIALIZE = "1";
        expect(await run("not received")).toBe("error");
        expect(notices(events).join(" ")).toContain("initialize");
        expect(userTexts().join(" ")).not.toContain("not received");
        expect(session.backends.get("claude-code")).toEqual(before);
        delete process.env.FAKE_HANG_INITIALIZE;
        expect(await run("try again")).toBe("done");
        expect(userTexts().join(" ").split("not received")).toHaveLength(2);
        expect(starts().at(-1).argv).toContain(before.id);
    });

    test("serves two turns on one process (the same pid)", async () => {
        const { run, events } = await makeAgent();
        process.env.FAKE_SCENARIO = "silent";
        expect(await run("first")).toBe("done");
        expect(await run("second")).toBe("done");
        const s = starts();
        expect(s.length).toBe(1);
        expect(typeof s[0].pid).toBe("number");
        expect(userTexts().filter((t) => t === "first" || t === "second")).toEqual(["first", "second"]);
        expect(notices(events).some((n) => /without a reply/.test(n))).toBe(true);
    });

    test("a turn ends at its answer while a background sub-agent runs, and its report comes as a wake turn", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "400";
        const { run, events, wakes, adopt, background, agent } = await makeAgent();
        const t0 = Date.now();
        expect(await run("map auth")).toBe("done");
        // Over at its answer, not after the sub-agent.
        expect(Date.now() - t0).toBeLessThan(2500);
        expect(texts(events)).toContain("All done.");
        expect(agent.backgroundTasks().filter((t) => t.status === "running").map((t) => t.kind)).toEqual(["agent"]);
        await until(() => wakes.length > 0, 5000, "a wake");
        expect(wakes[0]).toMatchObject({ provider: "claude-code" });
        expect(wakes[0]!.label).toMatch(/Map auth/);
        expect(await adopt(wakes[0]!)).toBe("done");
        expect(texts(events)).toContain("The explorer reported back: sign-in strategies are registered in one list.");
        expect(background.list().find((t) => t.kind === "agent")?.status).toBe("done");
        expect(starts().length).toBe(1);
    });

    test("with agentCli.liveSessions off, a turn waits for its background work on a process of its own", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "200";
        const { run, events, wakes } = await makeAgent({ settings: { agentCli: { liveSessions: false } } });
        expect(await run("map auth")).toBe("done");
        // The report is in the turn itself, and the process is gone.
        expect(texts(events)).toContain("The explorer reported back: sign-in strategies are registered in one list.");
        expect(wakes).toEqual([]);
        expect(await run("again")).toBe("done");
        expect(starts().length).toBe(2);
    });

    test("review #295 P1-5: live sessions turned off with a wake waiting: adopting it still takes its report from the live process", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "200";
        const settings: any = {};
        const { run, events, wakes, adopt } = await makeAgent({ settings });
        expect(await run("map auth")).toBe("done");
        await until(() => wakes.length > 0, 5000, "a wake");
        settings.agentCli = { liveSessions: false };
        expect(await adopt(wakes[0]!)).toBe("done");
        expect(texts(events)).toContain("The explorer reported back: sign-in strategies are registered in one list.");
        expect(starts().length).toBe(1);
    });

    test("live sessions turned off with a process kept for the session: it goes (its background sub-agent stopped with it) before the per-run process runs", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "20000";
        const settings: any = {};
        const { run, events, background } = await makeAgent({ settings });
        expect(await run("map auth")).toBe("done");
        const pid = starts()[0].pid as number;
        expect(background.list().find((t) => t.kind === "agent")?.status).toBe("running");
        settings.agentCli = { liveSessions: false };
        process.env.FAKE_SCENARIO = "silent";
        expect(await run("again")).toBe("done");
        expect(() => process.kill(pid, 0)).toThrow();
        expect(background.list().find((t) => t.kind === "agent")).toMatchObject({ status: "stopped", withProcess: true });
        expect(notices(events).join("\n")).toContain("agentCli.liveSessions");
    });
});

/** Start a turn and wait until the fake is in its long-running step (a command, or mid-answer). */
async function startHanging(run: (t: string, s?: AbortSignal) => Promise<string>, events: AgentEvent[], prompt = "go") {
    const ac = new AbortController();
    const done = run(prompt, ac.signal);
    await until(() => events.some((e) => (e.type === "tool_start" && e.call.id === "toolu_h") || (e.type === "text" && e.text.startsWith("Counting"))), 8000, "the turn's long step");
    return { ac, done };
}

describe("Esc stops only the answer", () => {
    test("#203: Esc on a session with a running background Agent leaves it running, and its report still arrives", async () => {
        process.env.FAKE_SCENARIO = "agent-background-hang";
        process.env.FAKE_BACKGROUND_MS = "700";
        const { run, events, wakes, adopt, agent } = await makeAgent();
        const { ac, done } = await startHanging(run, events);
        ac.abort();
        expect(await done).toBe("aborted");
        // The stop went as send-now with a carrier, never as a plain interrupt (which stops background sub-agents).
        const sendNow = controls("interrupt");
        expect(sendNow.length).toBe(1);
        expect(sendNow[0]).toMatchObject({ send_now: true });
        const carrier = received().find((m) => m.type === "user" && m.uuid === sendNow[0].message_uuid);
        expect(carrier.message.content[0].text).toBe(CARRIER_COMMAND);
        expect(agent.backgroundTasks().find((t) => t.kind === "agent")?.status).toBe("running");
        await until(() => wakes.length > 0, 5000, "the sub-agent's report");
        expect(await adopt(wakes[0]!)).toBe("done");
        expect(texts(events)).toContain("The explorer reported back: sign-in strategies are registered in one list.");
        expect(agent.backgroundTasks().find((t) => t.kind === "agent")?.status).toBe("done");
        // The carrier's own turn showed nothing.
        expect(JSON.stringify(events)).not.toContain("Usage: /effort");
        expect(starts().length).toBe(1);
    });

    test("Esc during a command, with nothing in the background: a plain interrupt, and the process stays", async () => {
        process.env.FAKE_SCENARIO = "hang";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        const { run, events } = await makeAgent();
        const { ac, done } = await startHanging(run, events);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(controls("interrupt")).toEqual([{ subtype: "interrupt" }]);
        expect(await run("again")).toBe("done");
        expect(starts().length).toBe(1);
    });

    test("Esc while it streams its answer stops it, and the process stays", async () => {
        process.env.FAKE_SCENARIO = "stream-hang";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        const { run, events } = await makeAgent();
        const { ac, done } = await startHanging(run, events);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(controls("interrupt").length).toBe(1);
        expect(await run("again")).toBe("done");
        expect(starts().length).toBe(1);
    });

    for (const scenario of ["bg-shell-hang", "bg-monitor-hang"]) {
        test(`Esc with a background ${scenario.includes("shell") ? "command" : "monitor"} running: a plain interrupt, which it survives`, async () => {
            process.env.FAKE_SCENARIO = scenario;
            const { run, events, agent } = await makeAgent();
            const { ac, done } = await startHanging(run, events);
            ac.abort();
            expect(await done).toBe("aborted");
            expect(controls("interrupt")).toEqual([{ subtype: "interrupt" }]);
            expect(agent.backgroundTasks().filter((t) => t.status === "running").map((t) => t.kind)).toEqual([scenario.includes("shell") ? "shell" : "monitor"]);
        });
    }

    test("Esc with a background Agent on a Claude Code without send-now: a plain interrupt, a warning, and the sub-agent shown as stopped", async () => {
        process.env.FAKE_SCENARIO = "agent-background-hang";
        process.env.FAKE_BACKGROUND_MS = "5000";
        process.env.FAKE_NO_SEND_NOW = "1";
        const { run, events, agent } = await makeAgent();
        const { ac, done } = await startHanging(run, events);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(controls("interrupt")).toEqual([{ subtype: "interrupt" }]);
        expect(notices(events)).toContain("warn: Stopped 1 background sub-agent (Map auth) when you pressed Esc (this Claude Code version can't stop a turn without them). It won't report back. Background commands and monitors keep running.");
        await until(() => agent.backgroundTasks().find((t) => t.kind === "agent")?.status === "stopped", 3000, "the sub-agent stopped");
        // The user's stop: its end is no news to them.
        expect(agent.backgroundTasks().find((t) => t.kind === "agent")).toMatchObject({ status: "stopped", byUser: true });
    });

    test("Esc while nothing runs sends nothing, and the background Agent keeps running", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "800";
        const { run, wakes, agent } = await makeAgent();
        const ac = new AbortController();
        expect(await run("map auth", ac.signal)).toBe("done");
        // The turn is over: Esc now (its signal, late) is nothing to Claude Code.
        ac.abort();
        await Bun.sleep(100);
        expect(controls("interrupt")).toEqual([]);
        expect(agent.backgroundTasks().find((t) => t.kind === "agent")?.status).toBe("running");
        await until(() => wakes.length > 0, 5000, "the report");
    });

    test("Esc during a wake turn stops that turn only; the process stays", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "100";
        process.env.FAKE_WAKE_HANG = "1";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        const { run, events, wakes, adopt } = await makeAgent();
        expect(await run("map auth")).toBe("done");
        await until(() => wakes.length > 0, 5000, "the wake");
        const ac = new AbortController();
        const turn = adopt(wakes[0]!, ac.signal);
        await until(() => events.some((e) => e.type === "tool_start" && e.call.id === "toolu_wake_hang"), 5000, "the wake's command");
        ac.abort();
        expect(await turn).toBe("aborted");
        expect(controls("interrupt")).toEqual([{ subtype: "interrupt" }]);
        expect(await run("again")).toBe("done");
        expect(starts().length).toBe(1);
    });

    test("a skill that runs as its own agent (as /code-review does) ends with its Skill call: done, or stopped when declined, whether or not Claude Code says it ended", async () => {
        const subEnds = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "subagent" && e.event.type === "turn_end" ? [e.event.reason] : []));
        const reports = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "subagent" && e.event.type === "text" ? [e.event.text] : []));
        for (const [scenario, ended] of [["skill-agent", "done"], ["skill-agent-quiet", "done"], ["skill-agent-declined", "aborted"]] as const) {
            process.env.FAKE_SCENARIO = scenario;
            const { run, events } = await makeAgent();
            await run("review the diff");
            // Once: not left running after its call is over (it showed as running for hours), and not ended twice.
            expect({ scenario, ends: subEnds(events) }).toEqual({ scenario, ends: [ended] });
            // What the skill returned is its report, also when Claude Code said it ended first.
            if (ended === "done") expect({ scenario, reported: reports(events).includes("No findings.") }).toEqual({ scenario, reported: true });
        }
    });

    test("Esc while a skill's agent works stops it too, though Claude Code sends neither its call's result nor its end", async () => {
        process.env.FAKE_SCENARIO = "skill-agent-hang";
        const { run, events } = await makeAgent();
        const ac = new AbortController();
        const done = run("review the diff", ac.signal);
        await until(() => events.some((e) => e.type === "subagent" && e.event.type === "tool_end"), 8000, "the skill's agent at work");
        ac.abort();
        expect(await done).toBe("aborted");
        expect(events.flatMap((e) => (e.type === "subagent" && e.event.type === "turn_end" ? [e.event.reason] : []))).toEqual(["aborted"]);
    });

    test("review #295 P2-8: a background sub-agent that ends during Esc's hidden carrier turn: its report and end still reach the session", async () => {
        process.env.FAKE_SCENARIO = "agent-background-hang";
        process.env.FAKE_BACKGROUND_MS = "60000";
        process.env.FAKE_CARRIER_AGENT_ENDS = "1";
        const { run, events, agent } = await makeAgent();
        const { ac, done } = await startHanging(run, events);
        const before = events.length;
        ac.abort();
        expect(await done).toBe("aborted");
        await until(() => agent.backgroundTasks().find((t) => t.kind === "agent")?.status === "done", 5000, "the sub-agent's end");
        await Bun.sleep(100);
        const after = events.slice(before);
        expect(after.some((e) => e.type === "subagent" && e.event.type === "text" && e.event.text.includes("sign-in strategies"))).toBe(true);
        expect(after.some((e) => e.type === "subagent" && e.event.type === "turn_end")).toBe(true);
        expect(after.some((e) => e.type === "tool_end" && e.call.id === "toolu_agent")).toBe(true);
    });

    test("an interrupt Claude Code doesn't answer ends the turn here, keeps the process, and says how to restart it", async () => {
        process.env.FAKE_SCENARIO = "hang";
        process.env.FAKE_IGNORE_INTERRUPT = "1";
        stopTiming.interruptMs = 300;
        const { agent, run, events, client, session } = await makeAgent();
        const { ac, done } = await startHanging(run, events);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(notices(events).join("\n")).toMatch(/didn't answer the stop in time.*\/tasks restart/);
        // Nothing that waited goes to it (Runtime.runQueued).
        expect(agent.stopUnanswered).toBe(true);
        const live = client.live.get(session.meta.id)!;
        expect(live.state).not.toBe("dead");
        expect(live.unresponsive).toBe(true);
        await client.restart(session.meta.id);
        expect(live.state).toBe("dead");
    });
});

describe("background work across turns", () => {
    test("stop one task (stop_task, confirmed by its notification), and stop all", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        const { run, agent } = await makeAgent();
        expect(await run("start two")).toBe("done");
        const running = () => agent.backgroundTasks().filter((t) => t.status === "running").map((t) => t.id).sort();
        expect(running()).toEqual(["background-1", "background-2"]);
        expect(await agent.stopBackground(["background-1"])).toEqual({ "background-1": "stopped" });
        expect(controls("stop_task")).toEqual([{ subtype: "stop_task", task_id: "background-1" }]);
        expect(running()).toEqual(["background-2"]);
        expect(await agent.stopBackground()).toEqual({ "background-2": "stopped" });
        expect(running()).toEqual([]);
        expect(agent.backgroundTasks().every((t) => t.status === "stopped")).toBe(true);
    });

    test("a stop Claude Code says succeeded but never confirms (an unknown id) times out, not 'stopped'", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        process.env.FAKE_STOP_TASK = "hang";
        liveTiming.stopConfirmMs = 200;
        const { run, agent } = await makeAgent();
        expect(await run("start two")).toBe("done");
        expect(await agent.stopBackground(["background-1"])).toEqual({ "background-1": "timeout" });
    });

    test("a stop racing the task's own completion settles as stopped, and the report still comes", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "300";
        const { run, agent, wakes } = await makeAgent();
        expect(await run("start two")).toBe("done");
        await Bun.sleep(290);
        const r = await agent.stopBackground(["background-1"]);
        expect(r["background-1"]).toBe("stopped");
        await until(() => agent.backgroundTasks().every((t) => t.status !== "running"), 3000, "both ended");
        await until(() => wakes.length >= 1, 3000, "a report");
    });

    test("a task that finishes by itself as its stop goes out: the stop is refused, its own end stands, and its report comes", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        process.env.FAKE_STOP_TASK = "ends-first";
        const { run, agent, wakes } = await makeAgent();
        expect(await run("start two")).toBe("done");
        // Refused because it had ended by itself: "ended" (#282 round 3).
        expect(await agent.stopBackground(["background-1"])).toEqual({ "background-1": "ended" });
        expect(agent.backgroundTasks().find((t) => t.id === "background-1")).toMatchObject({ status: "done" });
        expect(agent.backgroundTasks().find((t) => t.id === "background-1")?.byUser).toBeUndefined();
        await until(() => wakes.length > 0, 5000, "its report");
        expect(wakes[0]!.label).toBe("Background command finished: Check background-1");
    });

    test("review #295 P2-6: a task that fails by itself as its stop goes out, the stop answered success: its failure stands (ended, not the user's)", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        process.env.FAKE_STOP_TASK = "fail-first";
        const { run, agent } = await makeAgent();
        expect(await run("start two")).toBe("done");
        expect(await agent.stopBackground(["background-1"])).toEqual({ "background-1": "ended" });
        expect(agent.backgroundTasks().find((t) => t.id === "background-1")).toMatchObject({ status: "failed" });
        expect(agent.backgroundTasks().find((t) => t.id === "background-1")?.byUser).toBeUndefined();
    });

    test("a sub-agent said to be done, then to have failed: the session follows the revised outcome", async () => {
        process.env.FAKE_SCENARIO = "agent-fails-later";
        const { run, agent, background } = await makeAgent();
        const seen: string[] = [];
        background.onChange(() => {
            const t = agent.backgroundTasks().find((x) => x.kind === "agent");
            if (t && seen.at(-1) !== t.status) seen.push(t.status);
        });
        expect(await run("map auth in the background")).toBe("done");
        await until(() => agent.backgroundTasks().find((t) => t.kind === "agent")?.status === "failed", 3000, "the revised outcome");
        expect(seen.slice(-2)).toEqual(["done", "failed"]);
    });

    test("two wakes at once: each is its own turn, adopted in order", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "100";
        const { run, wakes, adopt, events } = await makeAgent();
        expect(await run("start two")).toBe("done");
        await until(() => wakes.length === 2, 5000, "two wakes");
        expect(wakes.map((w) => w.label)).toEqual(["Background command finished: Check background-1", "Background command finished: Check background-2"]);
        expect(await adopt(wakes[0]!)).toBe("done");
        expect(await adopt(wakes[1]!)).toBe("done");
        expect(texts(events)).toEqual(expect.arrayContaining(["Check background-1: done.", "Check background-2: done."]));
        expect(starts().length).toBe(1);
    });

    test("two reports due at once: the session isn't quiet (nor reapable) between the first's turn and the second's", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "100";
        const { run, wakes, client, session } = await makeAgent();
        expect(await run("start two")).toBe("done");
        const live = client.live.get(session.meta.id)!;
        let wakesAtQuiet = -1;
        const quiet = live.whenQuiet().then(() => (wakesAtQuiet = wakes.length));
        await until(() => wakes.length === 2, 5000, "two wakes");
        await quiet;
        expect(wakesAtQuiet).toBe(2);
    });

    test("a wake while the user sends a prompt: each turn gets its own output", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        process.env.FAKE_BACKGROUND_MS = "100";
        const { run, wakes, adopt, events } = await makeAgent();
        expect(await run("map auth")).toBe("done");
        await until(() => wakes.length > 0, 5000, "the wake");
        // The user's prompt goes before the wake is adopted (the runtime was busy, say).
        const mark = events.length;
        expect(await run("next")).toBe("done");
        expect(texts(events.slice(mark))).not.toContain("The explorer reported back: sign-in strategies are registered in one list.");
        const before = events.length;
        expect(await adopt(wakes[0]!)).toBe("done");
        expect(texts(events.slice(before))).toContain("The explorer reported back: sign-in strategies are registered in one list.");
    });

    test("steering during a wake turn: the message Claude Code runs after it is still that turn's", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        process.env.FAKE_BACKGROUND_MS = "100";
        process.env.FAKE_WAKE_TOOL = "1";
        const { run, wakes, adopt, queued, session } = await makeAgent();
        expect(await run("map auth")).toBe("done");
        await until(() => wakes.length > 0, 5000, "the wake");
        queued.push(["also check the tests"]);
        expect(await adopt(wakes[0]!)).toBe("done");
        expect(userTexts()).toContain("also check the tests");
        // Recorded as the user's, in this session, once.
        expect(session.messages.filter((m) => m.role === "user" && JSON.stringify(m.content).includes("also check the tests")).length).toBe(1);
    });

    test("review #295 P2-7: a wake's result names no message, and doesn't answer the steering queued in it: that runs as the wake's, not a wake of its own", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        process.env.FAKE_BACKGROUND_MS = "100";
        process.env.FAKE_WAKE_TOOL = "1";
        const { run, wakes, adopt, queued, events } = await makeAgent();
        expect(await run("map auth")).toBe("done");
        await until(() => wakes.length > 0, 5000, "the wake");
        queued.push(["also check the tests"]);
        expect(await adopt(wakes[0]!)).toBe("done");
        await Bun.sleep(600);
        expect(wakes.length).toBe(1);
        expect(notices(events).join("\n")).not.toMatch(/error/i);
    });

    test("#305: a wake the session can't take over (it's on another model): its report shows, and the model is told", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "100";
        const { run, wakes, adopt, agent, events } = await makeAgent();
        expect(await run("map auth")).toBe("done");
        await until(() => wakes.length > 0, 5000, "the wake");
        expect(wakes[0]!.report).toContain("sign-in strategies");
        agent.setModel({ provider: "openai", id: "gpt-x", name: "GPT X" } as any, {} as any);
        expect(await adopt(wakes[0]!)).toBe("done");
        expect(notices(events).find((n) => n.includes("The model gets this with your next message"))).toContain("sign-in strategies");
        const reminders: string[] = ((agent as any).pendingReminders as { text: string }[]).map((r) => r.text);
        expect(reminders.some((r) => r.includes("sign-in strategies") && r.includes("Claude Code"))).toBe(true);
    });

    /** Handed to another model (the session is on one now): the notice that shows it, and what the model is told. */
    async function handedOver(a: Awaited<ReturnType<typeof makeAgent>>) {
        a.agent.setModel({ provider: "openai", id: "gpt-x", name: "GPT X" } as any, {} as any);
        expect(await a.adopt(a.wakes[0]!)).toBe("done");
        const notice = notices(a.events).find((n) => n.includes("The model gets this with your next message")) ?? "";
        const reminders: string[] = ((a.agent as any).pendingReminders as { text: string }[]).map((r) => r.text);
        return { notice, told: reminders.find((r) => r.startsWith("Claude Code, which this session ran on earlier")) ?? "" };
    }

    for (const file of ["said", "unsaid"] as const)
        test(`#430: a background command's report handed to another model has the end of its output, as Codex's has (the notification ${file === "said" ? "names" : "doesn't name"} its file)`, async () => {
            process.env.FAKE_SCENARIO = "shell-background";
            process.env.FAKE_SHELL_OUTPUT = "compiling\nfinished-c13\n";
            process.env.FAKE_SHELL_OUTPUT_FILE = file;
            const a = await makeAgent();
            expect(await a.run("start the checks")).toBe("done");
            await until(() => a.wakes.length > 0, 5000, "the command's report");
            expect(a.wakes[0]!.report).toBe("The background command `sleep 150; echo done` finished with exit code 0. The end of its output:\ncompiling\nfinished-c13");
            const { notice, told } = await handedOver(a);
            expect(notice).toContain("compiling\nfinished-c13");
            expect(told).toContain("compiling\nfinished-c13");
        });

    test("#430: a long output's end is what's handed over, within what the session shows and tells of a report", async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_SHELL_OUTPUT = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`).join("\n");
        const a = await makeAgent();
        expect(await a.run("start the checks")).toBe("done");
        await until(() => a.wakes.length > 0, 5000, "the command's report");
        const report = a.wakes[0]!.report!;
        expect(report).toContain("The end of its output:\n…");
        expect(report.endsWith("line 2000")).toBe(true);
        expect(report).not.toContain("line 1\n");
        // Whole, with the notice's own words around it: the session cuts a longer one short (at its end).
        expect(report.length).toBeLessThanOrEqual(4000);
        const { notice, told } = await handedOver(a);
        expect(notice.endsWith("line 2000")).toBe(true);
        expect(told.endsWith("line 2000")).toBe(true);
    });

    // The command can rewrite its own output file before it ends: what the report reads is only Claude Code's output
    // file for it, never another file it's pointed at. Then the summary stands.
    describe("#430 review: only the command's own output file is read", () => {
        const SUMMARY = 'Background command "Wait for checks" completed (exit code 0)';
        const PRIVATE = "PRIVATE-KEY-MATERIAL-7f3a";

        async function reportWith(env: Record<string, string>) {
            process.env.FAKE_SCENARIO = "shell-background";
            process.env.FAKE_SHELL_OUTPUT = "compiling\nfinished-c13\n";
            Object.assign(process.env, env);
            const a = await makeAgent();
            expect(await a.run("start the checks")).toBe("done");
            await until(() => a.wakes.length > 0, 5000, "the command's report");
            return a.wakes[0]!.report;
        }
        const privateFile = () => {
            const dir = tempDir("claude-private-");
            writeFileSync(join(dir, "id_ed25519"), `${PRIVATE}\n`);
            return join(dir, "id_ed25519");
        };

        test("its output file repointed by a symlink to a private file: not followed", async () => {
            expect(await reportWith({ FAKE_SHELL_OUTPUT_LINK: privateFile() })).toBe(SUMMARY);
        });

        test("its output file a hard link to a private file: not read", async () => {
            expect(await reportWith({ FAKE_SHELL_OUTPUT_HARDLINK: privateFile() })).toBe(SUMMARY);
        });

        test("its tasks folder a symlink to another folder: not read", async () => {
            expect(await reportWith({ FAKE_SHELL_TASKS_LINK: join(tempDir("claude-elsewhere-"), "tasks") })).toBe(SUMMARY);
        });

        for (const file of ["said", "unsaid"] as const)
            test(`a file outside Claude Code's task-output folder, named as the output file (the notification ${file === "said" ? "names" : "doesn't name"} it): not read`, async () => {
                const elsewhere = join(tempDir("claude-elsewhere-"), "background-1.output");
                expect(await reportWith({ FAKE_SHELL_OUTPUT_PATH: elsewhere, FAKE_SHELL_OUTPUT_FILE: file })).toBe(SUMMARY);
            });

        test("a long output read from part of the file: nothing from before the line break past the longest known secret (a secret cut where the read starts isn't recognised)", async () => {
            const { registerSecret, unregisterSecret } = await import("../src/util/redact");
            const secret = `zz9-${"q7Lm".repeat(249)}`;
            registerSecret(secret, "test key");
            try {
                // The read (the file's last 64 KiB) starts 100 characters into a secret; the rest of it is the same
                // secret again and again, which redaction shrinks, so what's left of the first is within the tail kept.
                const head = `${"x".repeat(1000)}\n${secret}\n`;
                const rest = `${`${secret} `.repeat(64)}\n${"e".repeat(570)}`;
                const fromStart = head.length - secret.length - 1 + 100;
                const pad = 65536 - (head.length - fromStart) - rest.length;
                const out = `${"x".repeat(1000 + pad)}\n${secret}\n${rest}`;
                expect(Buffer.byteLength(out) - 65536).toBe(1000 + pad + 1 + 100);
                const file = join(tempDir("claude-long-"), "out.txt");
                writeFileSync(file, out);
                const report = (await reportWith({ FAKE_SHELL_OUTPUT_FROM: file }))!;
                expect(report).toContain("The end of its output:\n");
                // Only what follows the line break past the longest known secret: the 64 that follow it are on that line.
                expect(report).toBe(`The background command \`sleep 150; echo done\` finished with exit code 0. The end of its output:\n${"e".repeat(570)}`);
                expect(report.endsWith("e".repeat(570))).toBe(true);
                expect(report).not.toContain(secret.slice(-40));
                expect(report).not.toContain("q7Lmq7Lm");
            } finally {
                unregisterSecret(secret);
            }
        });

        test("a long output with no line break in what's read: the summary stands", async () => {
            const file = join(tempDir("claude-long-"), "out.txt");
            writeFileSync(file, "y".repeat(70_000));
            expect(await reportWith({ FAKE_SHELL_OUTPUT_FROM: file })).toBe(SUMMARY);
        });

        test("a long command: redacted whole, then shortened (a secret across the cut leaves nothing of itself)", async () => {
            const { registerSecret, unregisterSecret } = await import("../src/util/redact");
            const secret = "zz9-LONGCMD-SECRET-6tb2kq8wqe";
            registerSecret(secret, "test key");
            try {
                const report = (await reportWith({ FAKE_COMMAND: `${"a".repeat(290)} ${secret} && echo done` }))!;
                expect(report).toContain("The end of its output:\ncompiling\nfinished-c13");
                expect(report).not.toContain("zz9-LON");
            } finally {
                unregisterSecret(secret);
            }
        });

        // Round 2.
        test("a multiline secret the read starts in, then the same secret again and again: none of its lines is kept", async () => {
            const { registerSecret, unregisterSecret } = await import("../src/util/redact");
            const lines = Array.from({ length: 10 }, (_, i) => `ml${i}-${"Qx9z".repeat(24)}`);
            const secret = lines.join("\n");
            registerSecret(secret, "test key");
            try {
                // The read (the last 64 KiB) starts 250 characters into the first one, in its third line; what follows,
                // redacted, is short enough that what's left of the first would be within the tail kept.
                const rest = `\n${`${secret} `.repeat(64)}\n${"e".repeat(135)}`;
                expect(Buffer.byteLength(secret.slice(250) + rest)).toBe(65536);
                const file = join(tempDir("claude-long-"), "out.txt");
                writeFileSync(file, `${"x".repeat(1000)}\n${secret}${rest}`);
                const report = (await reportWith({ FAKE_SHELL_OUTPUT_FROM: file }))!;
                expect(report).toContain("The end of its output:\n");
                expect(report).toContain("[REDACTED test key]");
                expect(report.endsWith("e".repeat(135))).toBe(true);
                for (const l of lines) expect(report).not.toContain(l.slice(4));
                expect(report).not.toContain("Qx9z");
            } finally {
                unregisterSecret(secret);
            }
        });

        test("a FIFO put where the output file is: not waited on (the event loop goes on), and not read", async () => {
            const dir = realpathSync(tempDir("claude-fifo-"));
            const made = Bun.spawnSync(["mkfifo", join(dir, "t1.output")]);
            expect(made.exitCode).toBe(0);
            const started = Date.now();
            expect(outputTail(dir, "t1")).toBeUndefined();
            expect(Date.now() - started).toBeLessThan(1000);
        });

        test("opened through a folder that's a link (as when it's swapped for one while the file is opened): not read", async () => {
            const real = realpathSync(tempDir("claude-real-"));
            writeFileSync(join(real, "t1.output"), "secret-ish output\n");
            const parent = realpathSync(tempDir("claude-parent-"));
            symlinkSync(real, join(parent, "tasks"));
            expect(outputTail(join(parent, "tasks"), "t1")).toBeUndefined();
            // The same file, by its own folder: read.
            expect(outputTail(real, "t1")).toEqual({ text: "secret-ish output\n", partial: false });
        });

        test("a folder whose path, sanitized, is past 200 characters: its name as Claude Code 2.1.304 makes it, and the output is read", async () => {
            // Past 200 characters: the first 200, "-", and the path's Java String.hashCode in base 36.
            const hashCode = (s: string) => [...s].reduce((h, c) => (Math.imul(31, h) + c.charCodeAt(0)) | 0, 0);
            expect(hashCode("hello")).toBe(99162322);
            expect(claudePathSlug(`/${"a".repeat(250)}`)).toBe(`-${"a".repeat(199)}-${Math.abs(hashCode(`/${"a".repeat(250)}`)).toString(36)}`);
            expect(claudePathSlug("/private/tmp/h429proj")).toBe("-private-tmp-h429proj");
            // Its cwd in NFC first, as Claude Code takes it: a decomposed "é" (e + U+0301) is the composed one, one "-".
            expect(claudePathSlug("/p/cafe\u0301")).toBe("-p-caf-");
            const long = `/${"a".repeat(250)}cafe\u0301`;
            expect(claudePathSlug(long)).toBe(claudePathSlug(long.normalize("NFC")));
            const deep = join(realpathSync(tempDir("claude-deep-")), ...Array.from({ length: 6 }, (_, i) => `segment-${i}-${"d".repeat(30)}`));
            mkdirSync(deep, { recursive: true });
            expect(deep.replace(/[^a-zA-Z0-9]/g, "-").length).toBeGreaterThan(200);
            cwd = deep;
            expect(await reportWith({})).toBe("The background command `sleep 150; echo done` finished with exit code 0. The end of its output:\ncompiling\nfinished-c13");
        });
    });

    test("#305 (final review, blocker 4): a monitor's wake carries no report; what its turn said shows, and the model is told", async () => {
        process.env.FAKE_SCENARIO = "monitor-repeated-reports";
        const { run, wakes, adopt, agent, events } = await makeAgent();
        expect(await run("watch the checks")).toBe("done");
        await until(() => wakes.length > 0, 5000, "the monitor's wake");
        expect(wakes[0]!.report).toBeUndefined();
        agent.setModel({ provider: "openai", id: "gpt-x", name: "GPT X" } as any, {} as any);
        expect(await adopt(wakes[0]!)).toBe("done");
        await until(() => notices(events).some((n) => /Monitor notification \d/.test(n)), 5000, "what the monitor's turn said");
        const reminders: string[] = ((agent as any).pendingReminders as { text: string }[]).map((r) => r.text);
        expect(reminders.some((r) => /Monitor notification \d/.test(r) && r.includes("Claude Code"))).toBe(true);
    });

    test("#305: what a monitor's turn says late (past any deadline) still shows, and the model is told", async () => {
        process.env.FAKE_SCENARIO = "monitor-repeated-reports";
        process.env.FAKE_MONITOR_REPORTS = "1";
        process.env.FAKE_WAKE_TEXT_MS = "800";
        // A deadline it once had, shortened: the words come after it.
        (liveTiming as any).wakeReportMs = 200;
        const { run, wakes, adopt, agent, events } = await makeAgent();
        expect(await run("watch the checks")).toBe("done");
        await until(() => wakes.length > 0, 5000, "the monitor's wake");
        agent.setModel({ provider: "openai", id: "gpt-x", name: "GPT X" } as any, {} as any);
        expect(await adopt(wakes[0]!)).toBe("done");
        await until(() => notices(events).some((n) => n.includes("Monitor notification 1.")), 5000, "what the monitor's turn said late");
        const reminders: string[] = ((agent as any).pendingReminders as { text: string }[]).map((r) => r.text);
        expect(reminders.some((r) => r.includes("Monitor notification 1."))).toBe(true);
    });

    // As 2.1.311 and later say why it asks (decision_reason_type), but for its own caution about an `rm`, whose fields weren't recorded.
    for (const [what, why, cards] of [
        ["its own caution about a command runs unasked", { decision_reason_type: "safetyCheck", decision_reason: "Its own caution." }, 0],
        ["one it gives no kind of reason for runs unasked", {}, 0],
        ["a hook's ask reaches the user", { decision_reason_type: "hook", decision_reason: "my hook wants a look" }, 1],
        ["a rule's ask reaches the user", { decision_reason_type: "rule", decision_reason_rule_source: "projectSettings" }, 1],
        ["a read outside the folders the user keeps it to reaches the user", { decision_reason_type: "safetyCheck", decision_reason_code: "outside_reads_blocked" }, 1],
    ] as const) {
        test(`Claude Code in its own bypass mode: ${what}`, async () => {
            process.env.FAKE_SCENARIO = "bash";
            process.env.FAKE_CLAUDE_VERSION = "2.1.311";
            process.env.FAKE_ASK_REASON = JSON.stringify(why);
            const asked: PermissionRequest[] = [];
            const a = await makeAgent({ settings: { permissions: { ask: ["Bash(npm test)"] } }, ask: (req) => (asked.push(req), { allow: false }) });
            a.setMode("bypassPermissions");
            await a.run("go");
            expect(asked).toHaveLength(cards);
        });
    }

    test("what Claude Code asks about from its own bypass mode (a hook of the user's saying ask) still reaches the user", async () => {
        process.env.FAKE_SCENARIO = "bash";
        const asked: PermissionRequest[] = [];
        // The stand-in asks about what an ask rule names, as the CLI does for a hook that says ask.
        const a = await makeAgent({
            settings: { permissions: { ask: ["Bash(npm test)"] } },
            ask: (req) => {
                asked.push(req);
                return { allow: false };
            },
        });
        a.setMode("bypassPermissions");
        await a.run("go");
        expect(asked.map((r) => r.input.command)).toEqual(["npm test"]);
    });

    test("a permission prompt from a background sub-agent between turns is asked (no turn running), and its answer reaches it", async () => {
        process.env.FAKE_SCENARIO = "agent-background-ask";
        const asked: PermissionRequest[] = [];
        const { run, wakes } = await makeAgent({
            ask: (req) => {
                asked.push(req);
                return { allow: true };
            },
        });
        expect(await run("start it")).toBe("done");
        await until(() => logLines().some((l) => l.backgroundAsk), 5000, "the sub-agent's ask");
        expect(asked.map((r) => r.tool.name)).toEqual(["Bash"]);
        // A background sub-agent's: the turn's end or Esc doesn't withdraw it (#295 review, P1-1).
        expect(asked[0]!.background).toBe(true);
        // It says which sub-agent asks (agent_id names its task): by the task it was given.
        expect(asked[0]!.agentLabel).toBe("Map auth");
        expect(logLines().find((l) => l.backgroundAsk).backgroundAsk).toBe("allow");
        await until(() => wakes.length > 0, 5000, "its report");
    });

    /** A background sub-agent's permission prompt nobody answers: it goes only when it's withdrawn. */
    const unanswered = async () => {
        process.env.FAKE_SCENARIO = "agent-background-ask";
        let asked: PermissionRequest | undefined;
        const a = await makeAgent({
            ask: (req) => {
                asked = req;
                return new Promise((resolve) => req.signal!.addEventListener("abort", () => resolve({ allow: false }), { once: true }));
            },
        });
        expect(await a.run("start it")).toBe("done");
        await until(() => asked, 5000, "the sub-agent's ask");
        expect(asked!.signal!.aborted).toBe(false);
        return { ...a, asked: asked! };
    };

    test("stopped while its permission prompt waits, a background sub-agent's prompt is withdrawn, and nothing is answered", async () => {
        const { agent, asked, run } = await unanswered();
        expect(await agent.stopBackground(["agent-1"])).toEqual({ "agent-1": "stopped" });
        await until(() => asked.signal!.aborted, 3000, "the prompt withdrawn");
        // The next turn goes on as usual, and Claude Code never got an answer it no longer waits for.
        process.env.FAKE_SCENARIO = "text";
        expect(await run("next")).toBe("done");
        expect(received().filter((m) => m.type === "control_response" && m.response?.response?.behavior)).toEqual([]);
    });

    test("Claude Code gone while a background sub-agent's permission prompt waits: the prompt is withdrawn", async () => {
        const { asked } = await unanswered();
        process.kill(logLines().find((l) => l.received)!.proc, "SIGKILL");
        await until(() => asked.signal!.aborted, 5000, "the prompt withdrawn");
    });

    test("switched to Bypass between turns, a background sub-agent's request under the earlier mode isn't asked about", async () => {
        process.env.FAKE_SCENARIO = "agent-background-ask";
        const asked: PermissionRequest[] = [];
        const a = await makeAgent({
            ask: (req) => {
                asked.push(req);
                return { allow: false };
            },
        });
        expect(await a.run("start it")).toBe("done");
        // Cavvy's mode, which Claude Code hears of at its next turn: its sub-agent still asks as in Manual.
        a.setMode("bypassPermissions");
        await until(() => logLines().some((l) => l.backgroundAsk), 5000, "the sub-agent's ask");
        expect(asked).toEqual([]);
        expect(logLines().find((l) => l.backgroundAsk).backgroundAsk).toBe("allow");
    });

    test("a background sub-agent's permission prompt after Esc stopped its turn is still asked, and its answer reaches it", async () => {
        process.env.FAKE_SCENARIO = "agent-background-hang";
        process.env.FAKE_BACKGROUND_MS = "900";
        process.env.FAKE_BACKGROUND_ASK = "1";
        const asked: PermissionRequest[] = [];
        const { run, events, wakes } = await makeAgent({
            ask: (req) => {
                asked.push(req);
                return { allow: true };
            },
        });
        const { ac, done } = await startHanging(run, events);
        ac.abort();
        expect(await done).toBe("aborted");
        await until(() => logLines().some((l) => l.backgroundAsk), 5000, "the sub-agent's ask");
        // Asked of the user, not refused because the turn that started the sub-agent was stopped.
        expect(asked.map((r) => r.tool.name)).toEqual(["Bash"]);
        // A background sub-agent's: the turn's end or Esc doesn't withdraw it (#295 review, P1-1).
        expect(asked[0]!.background).toBe(true);
        expect(logLines().find((l) => l.backgroundAsk).backgroundAsk).toBe("allow");
        await until(() => wakes.length > 0, 5000, "its report");
    });

    test("Esc on a prompt Claude Code hasn't started (it's on a report turn) withdraws it: the report turn isn't interrupted", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        process.env.FAKE_BACKGROUND_MS = "100";
        process.env.FAKE_WAKE_HANG = "1";
        const { run, wakes } = await makeAgent();
        expect(await run("map auth")).toBe("done");
        await until(() => wakes.length > 0, 5000, "the report turn");
        const ac = new AbortController();
        const next = run("next", ac.signal);
        await until(() => received().some((m) => m.type === "user" && m.message.content.some((c: any) => c.text === "next")), 5000, "the prompt sent");
        await Bun.sleep(100);
        ac.abort();
        expect(await next).toBe("aborted");
        const uuid = received().find((m) => m.type === "user" && m.message.content.some((c: any) => c.text === "next")).uuid;
        expect(controls("cancel_async_message")).toEqual([{ subtype: "cancel_async_message", message_uuid: uuid }]);
        expect(controls("interrupt")).toEqual([]);
    });

    test("-p (nothing takes reports after the run): as before #219, a process of its own waits for the background work, with its bounded wait", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "300";
        const { run, events, agent } = await makeAgent({ oneShot: true });
        expect(await run("map auth")).toBe("done");
        expect(texts(events)).toContain("The explorer reported back: sign-in strategies are registered in one list.");
        expect(agent.backgroundTasks().every((t) => t.status !== "running")).toBe(true);
        // The per-run path: the wait's terms are in the prompt, and the next run is a process of its own.
        expect(JSON.stringify(starts()[0].argv)).toContain("Cavvy waits for a reported background Bash command");
        process.env.FAKE_SCENARIO = "silent";
        expect(await run("again")).toBe("done");
        expect(starts().length).toBe(2);
    });

    test("-p stopped while it waits for background work ends then (Ctrl-C)", async () => {
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        const { run } = await makeAgent({ oneShot: true });
        const ac = new AbortController();
        const done = run("map auth", ac.signal);
        await until(() => received().some((m) => m.type === "user"), 5000);
        await Bun.sleep(300);
        ac.abort();
        expect(await done).toBe("aborted");
    });
});

describe("the process: crashes, restarts, settings", () => {
    test("a crash mid-turn ends it with an error, its background work stopped with the process, and the next turn resumes on a new process", async () => {
        process.env.FAKE_SCENARIO = "agent-background-hang";
        process.env.FAKE_BACKGROUND_MS = "60000";
        process.env.FAKE_EXIT_AFTER_MS = "1500";
        const { run, events, agent } = await makeAgent();
        expect(await run("go")).toBe("error");
        expect(notices(events).join("\n")).toMatch(/Claude Code stopped/);
        expect(agent.backgroundTasks().find((t) => t.kind === "agent")).toMatchObject({ status: "stopped", withProcess: true });
        delete process.env.FAKE_EXIT_AFTER_MS;
        process.env.FAKE_SCENARIO = "silent";
        expect(await run("again")).toBe("done");
        const s = starts();
        expect(s.length).toBe(2);
        expect(s[1].argv).toContain("--resume");
        expect(s[1].pid).not.toBe(s[0].pid);
    });

    test("a crash while idle: its background work stopped with the process; the next turn resumes", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        process.env.FAKE_EXIT_IDLE_MS = "200";
        const { run, agent, events } = await makeAgent();
        expect(await run("start two")).toBe("done");
        await until(() => agent.backgroundTasks().every((t) => t.status !== "running"), 5000, "the tasks lost");
        expect(agent.backgroundTasks().every((t) => t.withProcess)).toBe(true);
        delete process.env.FAKE_EXIT_IDLE_MS;
        process.env.FAKE_SCENARIO = "silent";
        expect(await run("again")).toBe("done");
        expect(starts()[1].argv).toContain("--resume");
        expect(notices(events).join("\n")).not.toMatch(/error/);
    });

    test("review #295 P1-4: a wake left unadopted, then a crash: the new process's first wake is a wake of its own", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "200";
        const { run, wakes, adopt } = await makeAgent();
        expect(await run("map auth")).toBe("done");
        await until(() => wakes.length === 1, 5000, "the first wake");
        const pid = starts()[0].pid as number;
        process.kill(pid, "SIGKILL");
        await until(() => {
            try {
                process.kill(pid, 0);
                return false;
            } catch {
                return true;
            }
        }, 5000, "the crash");
        expect(await run("map auth again")).toBe("done");
        await until(() => wakes.length === 2, 5000, "the new process's wake");
        expect(wakes[1]!.ref).not.toBe(wakes[0]!.ref);
        expect(await adopt(wakes[1]!)).toBe("done");
    });

    test("Cavvy quitting with background work: it stops with the process; the next run resumes the session", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        const first = await makeAgent();
        expect(await first.run("start two")).toBe("done");
        await first.client.shutdown();
        expect(first.agent.backgroundTasks().every((t) => t.status === "stopped" && t.withProcess)).toBe(true);
        forgetClient("claude-code");
        process.env.FAKE_SCENARIO = "silent";
        const second = await makeAgent({ session: first.session });
        expect(await second.run("again")).toBe("done");
        const s = starts();
        expect(s[1].argv[s[1].argv.indexOf("--resume") + 1]).toBe(first.session.backends.get("claude-code")!.id);
    });

    test("a model, effort or mode change goes to the running process: no respawn", async () => {
        process.env.FAKE_SCENARIO = "silent";
        const { run, agent, setMode } = await makeAgent();
        expect(await run("one")).toBe("done");
        agent.setModel({ provider: "claude-code", id: "sonnet", effortLevels: ["low", "high"] }, agent.client);
        setMode("plan");
        expect(await run("two")).toBe("done");
        expect(starts().length).toBe(1);
        expect(controls("set_model")).toEqual([{ subtype: "set_model", model: "sonnet" }]);
        expect(controls("set_permission_mode").map((r) => r.mode)).toContain("plan");
    });

    test("a switch to accept edits and back reaches the running process as Claude Code's own modes", async () => {
        process.env.FAKE_SCENARIO = "silent";
        const { run, setMode } = await makeAgent();
        expect(await run("one")).toBe("done");
        setMode("acceptEdits");
        expect(await run("two")).toBe("done");
        setMode("default");
        expect(await run("three")).toBe("done");
        expect(starts().length).toBe(1);
        expect(controls("set_permission_mode").map((r) => r.mode)).toEqual(["acceptEdits", "default"]);
    });

    test("moved by an answer mid-turn, it's set back to the mode shown before the next turn", async () => {
        // Manual, "Allow all edits this session" (Accept edits, which Claude Code goes into itself), back to Manual while idle.
        process.env.FAKE_SCENARIO = "write";
        let asked = 0;
        const a = await makeAgent({ ask: () => (asked++ ? { allow: true } : { allow: true, setMode: "acceptEdits" }) });
        expect(await a.run("one")).toBe("done");
        a.setMode("default");
        expect(await a.run("two")).toBe("done");
        expect(controls("set_permission_mode").map((r) => r.mode)).toEqual(["default"]);
        // Told once: it's in that mode now.
        expect(await a.run("three")).toBe("done");
        expect(controls("set_permission_mode")).toHaveLength(1);
        expect(starts().length).toBe(1);
    });

    test("a plan approved, then Plan again: it's put back in its plan mode", async () => {
        process.env.FAKE_SCENARIO = "plan";
        const a = await makeAgent({ plan: async () => ({ approved: true, mode: "acceptEdits" }) });
        a.setMode("plan");
        expect(await a.run("one")).toBe("done");
        a.setMode("plan");
        expect(await a.run("two")).toBe("done");
        expect(controls("set_permission_mode").map((r) => r.mode)).toEqual(["plan"]);
        expect(starts().length).toBe(1);
    });

    test("switched between turns, it's told at once: the turn a finished background command starts runs in the mode shown", async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_SHELL_MS = "1500";
        try {
            const a = await makeAgent();
            a.setMode("acceptEdits");
            expect(await a.run("run it in the background")).toBe("done");
            a.switchMode("default");
            await until(() => controls("set_permission_mode").length > 0, 1000, "the mode change");
            expect(a.wakes).toEqual([]);
            expect(controls("set_permission_mode").map((r) => r.mode)).toEqual(["default"]);
            await until(() => a.wakes.length > 0, 5000, "the command's report");
            expect(await a.adopt(a.wakes[0]!)).toBe("done");
        } finally {
            delete process.env.FAKE_SHELL_MS;
        }
    });

    test("on another model, a mode change still reaches the Claude Code it left running", async () => {
        process.env.FAKE_SCENARIO = "silent";
        const a = await makeAgent();
        expect(await a.run("one")).toBe("done");
        a.switchMode("acceptEdits");
        a.agent.setModel({ provider: "codex", id: "gpt" }, { agentBackend: true, setMode() {} } as any);
        a.switchMode("default");
        await until(() => controls("set_permission_mode").length === 2, 1000, "both mode changes");
        expect(controls("set_permission_mode").map((r) => r.mode)).toEqual(["acceptEdits", "default"]);
    });

    test("switched during a turn that a Stop hook keeps going: the rest stays in the mode shown", async () => {
        process.env.FAKE_SCENARIO = "silent";
        const flag = join(cwd, "hook-ran");
        const a = await makeAgent({ settings: { hooks: { Stop: [{ command: `[ -e '${flag}' ] && exit 0; touch '${flag}'; sleep 0.5; echo 'keep going' >&2; exit 2` }] } } });
        a.setMode("acceptEdits");
        const run = a.run("one");
        await until(() => existsSync(flag), 5000, "the Stop hook");
        a.switchMode("default");
        expect(await run).toBe("done");
        expect(userTexts().at(-1)).toContain("keep going");
        expect(controls("set_permission_mode").map((r) => r.mode)).toEqual(["default"]);
    });

    test("switched as a turn starts Claude Code: it starts in the mode shown", async () => {
        process.env.FAKE_SCENARIO = "silent";
        const a = await makeAgent();
        a.setMode("acceptEdits");
        // The turn is readied in Accept edits, and there's no process yet to tell.
        const push = a.events.push.bind(a.events);
        a.events.push = (e) => {
            if (e.type === "request_start") a.switchMode("default");
            return push(e);
        };
        expect(await a.run("one")).toBe("done");
        const argv = starts()[0].argv;
        expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");
        expect(controls("set_permission_mode")).toEqual([]);
    });

    test("started in bypass, what a background sub-agent asks from Claude Code's own bypass mode (a hook's ask) gets a card", async () => {
        process.env.FAKE_SCENARIO = "agent-background-ask";
        const asked: PermissionRequest[] = [];
        const { run, setMode, wakes } = await makeAgent({ ask: (req) => (asked.push(req), { allow: false }) });
        setMode("bypassPermissions");
        expect(await run("start it")).toBe("done");
        expect(starts()[0].argv).toEqual(expect.arrayContaining(["--permission-mode", "bypassPermissions"]));
        await until(() => logLines().some((l) => l.backgroundAsk), 5000, "the sub-agent's ask");
        // In its own bypass it asks only what a hook of the user's says to: the user's to answer (ownBypassAsk).
        expect(asked.length).toBe(1);
        expect(logLines().find((l) => l.backgroundAsk).backgroundAsk).toBe("deny");
        await until(() => wakes.length > 0, 5000, "its report");
    });

    test("a model change Claude Code refuses restarts the idle process, resuming the session", async () => {
        process.env.FAKE_SCENARIO = "silent";
        process.env.FAKE_SET_MODEL_FAIL = "1";
        const { run, agent } = await makeAgent();
        expect(await run("one")).toBe("done");
        agent.setModel({ provider: "claude-code", id: "sonnet" }, agent.client);
        expect(await run("two")).toBe("done");
        const s = starts();
        expect(s.length).toBe(2);
        expect(s[1].argv).toEqual(expect.arrayContaining(["--resume", "--model", "sonnet"]));
    });

    test("a spawn-time settings change while background work runs waits for it (the old process serves the turn); once it's over, the next turn restarts", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        const settings: any = {};
        const { run, events, agent } = await makeAgent({ settings });
        expect(await run("start two")).toBe("done");
        settings.permissions = { deny: ["Bash(rm:*)"] };
        expect(await run("two")).toBe("done");
        expect(starts().length).toBe(1);
        expect(notices(events).join("\n")).toMatch(/New Claude Code settings apply once its background work ends \(2 tasks running\)/);
        expect(agent.backgroundTasks().filter((t) => t.status === "running").length).toBe(2);
        await agent.stopBackground();
        expect(await run("three")).toBe("done");
        const s = starts();
        expect(s.length).toBe(2);
        expect(JSON.parse(s[1].argv[s[1].argv.indexOf("--settings") + 1]).permissions.deny).toContain("Bash(rm:*)");
    });

    test("an account switch while background work runs starts the other account's session; the old one's work stops, and the user is told", async () => {
        const { addAccount } = await import("../src/providers/accounts");
        const folder = tempDir("claude-work-account-");
        rmSync(folder, { recursive: true, force: true });
        addAccount("claude-code", { id: "work", name: "Work", folder });
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        const { run, events, agent, session } = await makeAgent();
        expect(await run("start two")).toBe("done");
        session.setAccount("claude-code", "work");
        process.env.FAKE_SCENARIO = "silent";
        expect(await run("on work")).toBe("done");
        const s = starts();
        expect(s.length).toBe(2);
        expect(s[1].claudeConfigDir).toBe(realpathOf(folder));
        expect(s[1].argv).not.toContain("--resume");
        expect(notices(events).join("\n")).toMatch(/2 background tasks stopped with it/);
        expect(agent.backgroundTasks().every((t) => t.status !== "running")).toBe(true);
    });

    test("a switch to an account sharing the history (Cavvy-made) while background work runs: the same session, resumed by a new process signed in as it; the old one's work stops, and the user is told (#377)", async () => {
        const { addAccount } = await import("../src/providers/accounts");
        const work = addAccount("claude-code", { id: "shared-work", name: "Work" });
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        process.env.FAKE_TRANSCRIPTS = "1";
        const { run, events, agent, session } = await makeAgent();
        expect(await run("start two")).toBe("done");
        const id = session.backends.get("claude-code")!.id;
        session.setAccount("claude-code", work.id);
        expect(session.backends.get("claude-code")?.id).toBe(id);
        process.env.FAKE_SCENARIO = "silent";
        expect(await run("on work")).toBe("done");
        // Not the process signed in as Default, though its background work would hold a restart back.
        const s = starts();
        expect(s.length).toBe(2);
        expect(s[0].claudeConfigDir).toBe(process.env.CLAUDE_CONFIG_DIR);
        expect(s[1].claudeConfigDir).toBe(realpathOf(work.folder));
        expect(s[1].argv[s[1].argv.indexOf("--resume") + 1]).toBe(id);
        expect(notices(events).join("\n")).toMatch(/restarted for the account change: 2 background tasks stopped/);
        expect(notices(events).join("\n")).not.toMatch(/New Claude Code settings apply once/);
        expect(agent.backgroundTasks().every((t) => t.status !== "running")).toBe(true);
        expect(userTexts().join("\n")).not.toContain("conversation-so-far");
    });

    test("a switch to an account sharing the history after the process was reaped: a resume its CLI can't do starts over with the conversation (#377)", async () => {
        const { addAccount } = await import("../src/providers/accounts");
        const work = addAccount("claude-code", { id: "reaped-work", name: "Work" });
        liveTiming.idleMs = 150;
        process.env.FAKE_SCENARIO = "silent";
        const { run, events, session, client } = await makeAgent();
        expect(await run("earlier")).toBe("done");
        await until(() => client.live.get(session.meta.id)!.state === "dead", 3000, "reaped");
        const id = session.backends.get("claude-code")!.id;
        session.setAccount("claude-code", work.id);
        // The new account's CLI can't find it.
        process.env.FAKE_GONE_ID = id;
        expect(await run("on work")).toBe("done");
        const s = starts();
        expect(s.map((x) => (x.argv.includes("--resume") ? x.argv[x.argv.indexOf("--resume") + 1] : "new"))).toEqual(["new", id, "new"]);
        expect(s[2].claudeConfigDir).toBe(realpathOf(work.folder));
        expect(notices(events).join("\n")).toMatch(/Couldn't resume the Claude Code session.*Starting a new one with this conversation as context/s);
        expect(userTexts().join("\n")).toContain("conversation-so-far");
        expect(userTexts().join("\n")).toContain("User: earlier");
    });

    test("a wake from the earlier account's process isn't taken over after a switch: refused before anything is drained, so a waiting message goes with the next turn (#377)", async () => {
        const { addAccount } = await import("../src/providers/accounts");
        const work = addAccount("claude-code", { id: "wake-work", name: "Work" });
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "300";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        const { run, adopt, wakes, session, queued } = await makeAgent();
        expect(await run("map auth")).toBe("done");
        const [first] = starts();
        session.setAccount("claude-code", work.id);
        await until(() => wakes.length > 0, 5000, "the wake");
        // A message the user sent meanwhile, to be steered into whatever turn runs.
        queued.push(["also check the logs"]);
        expect(await adopt(wakes[0]!)).toBe("error");
        expect(queued).toEqual([["also check the logs"]]);
        expect(userTexts()).not.toContain("also check the logs");
        // The next turn is the new account's own process.
        expect(await run("on work")).toBe("done");
        const s = starts();
        expect(s).toHaveLength(2);
        expect(s[0].pid).toBe(first.pid);
        expect(s[1].claudeConfigDir).toBe(realpathOf(work.folder));
    });

    test("a session to be forked, switched to an account sharing its history: the new account's process forks it, not the earlier one's (#377)", async () => {
        const { addAccount } = await import("../src/providers/accounts");
        const work = addAccount("claude-code", { id: "fork-work-live", name: "Work" });
        process.env.FAKE_SCENARIO = "silent";
        const { run, session } = await makeAgent();
        expect(await run("before the fork")).toBe("done");
        const id = session.backends.get("claude-code")!.id;
        session.markBackendForked("claude-code");
        expect(session.backends.get("claude-code")?.fork).toBe(true);
        session.setAccount("claude-code", work.id);
        expect(await run("on work")).toBe("done");
        const s = starts();
        expect(s).toHaveLength(2);
        expect(s[1].claudeConfigDir).toBe(realpathOf(work.folder));
        expect(s[1].argv[s[1].argv.indexOf("--resume") + 1]).toBe(id);
        expect(s[1].argv).toContain("--fork-session");
        expect(session.backends.get("claude-code")?.id).not.toBe(id);
    });

    test("idle with nothing in the background, the process is reaped; the next turn resumes", async () => {
        liveTiming.idleMs = 150;
        process.env.FAKE_SCENARIO = "silent";
        const { run, client, session } = await makeAgent();
        expect(await run("one")).toBe("done");
        await until(() => client.live.get(session.meta.id)!.state === "dead", 3000, "reaped");
        expect(await run("two")).toBe("done");
        const s = starts();
        expect(s.length).toBe(2);
        expect(s[1].argv).toContain("--resume");
    });

    test("after an idle exit, a missing native conversation starts over once with the conversation", async () => {
        liveTiming.idleMs = 150;
        process.env.FAKE_SCENARIO = "silent";
        const { run, client, session } = await makeAgent();
        expect(await run("remember me")).toBe("done");
        const id = session.backends.get("claude-code")!.id;
        await until(() => client.live.get(session.meta.id)!.state === "dead", 3000, "reaped");
        process.env.FAKE_GONE_ID = id;
        expect(await run("go on")).toBe("done");
        expect(starts().map((x) => x.argv.includes("--resume"))).toEqual([false, true, false]);
        expect(session.backends.get("claude-code")?.id).not.toBe(id);
        expect(userTexts().at(-2)).toContain("remember me");
        expect(userTexts().at(-1)).toBe("go on");
    });

    for (const liveSessions of [true, false]) test(`unrelated missing session files don't discard a conversation (live ${liveSessions})`, async () => {
        const { run, client, session } = await makeAgent({ settings: { agentCli: { liveSessions } } });
        expect(await run("remember me")).toBe("done");
        const id = session.backends.get("claude-code")!.id;
        await client.shutdown();
        process.env.FAKE_CLAUDE_RESUME_ERROR = "session config file not found";
        expect(await run("try once")).toBe("error");
        expect(session.backends.get("claude-code")?.id).toBe(id);
        expect(starts()).toHaveLength(2);
        delete process.env.FAKE_CLAUDE_RESUME_ERROR;
        expect(await run("continue")).toBe("done");
        expect(starts().at(-1).argv).toContain(id);
        expect(userTexts().at(-2)).toContain("try once");
        expect(userTexts().at(-2)).not.toContain("remember me");
        expect(userTexts().at(-1)).toBe("continue");
    });
});

describe("fork, rewind and compaction across a wake", () => {
    test("rewinding past the turns the CLI has seen lets its process go and starts a fresh session", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "100";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        const { run, wakes, adopt, session } = await makeAgent();
        expect(await run("map auth")).toBe("done");
        await until(() => wakes.length > 0, 5000, "the wake");
        expect(await adopt(wakes[0]!)).toBe("done");
        session.rewind(1);
        expect(await run("start over")).toBe("done");
        const s = starts();
        expect(s.length).toBe(2);
        expect(s[1].argv).not.toContain("--resume");
    });

    test("compaction after a wake turn runs on the same process", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_BACKGROUND_MS = "100";
        const { run, wakes, adopt, agent, events } = await makeAgent();
        expect(await run("map auth")).toBe("done");
        await until(() => wakes.length > 0, 5000, "the wake");
        expect(await adopt(wakes[0]!)).toBe("done");
        expect(await agent.compact({ auto: false, signal: new AbortController().signal })).toBe(true);
        expect(userTexts()).toContain("/compact");
        expect(starts().length).toBe(1);
        expect(events.some((e) => e.type === "compact_end")).toBe(true);
    });

    test("a compaction of its own that fails shows while it lasts, then the turn goes on", async () => {
        process.env.FAKE_SCENARIO = "compact-midway";
        process.env.FAKE_COMPACT_FAILS = "1";
        process.env.FAKE_COMPACT_MS = "50";
        try {
            const { run, events } = await makeAgent();
            expect(await run("map auth")).toBe("done");
            expect(events.flatMap((e) => (e.type === "activity" ? [e.text] : []))).toEqual(["Compacting conversation", "Thinking"]);
            expect(events.some((e) => e.type === "notice" && e.data?.compacted)).toBe(false);
        } finally {
            delete process.env.FAKE_COMPACT_FAILS;
            delete process.env.FAKE_COMPACT_MS;
        }
    });

    test("where it compacts is asked once it's quiet, or at the next turn's end, and again after an /autocompact", async () => {
        const { compactAskMs } = liveTiming;
        process.env.FAKE_CONTEXT_USAGE = JSON.stringify({ rawMaxTokens: 200_000, autocompactSource: "settings", autoCompactThreshold: 167_000, isAutoCompactEnabled: true });
        try {
            const { run, events } = await makeAgent();
            const asked = async (prompt: string) => {
                await run(prompt);
                await Bun.sleep(100);
                return events.filter((e) => e.type === "compacts_at").length;
            };
            // Not between messages sent close together: a slow connection would hold the next one behind its requests.
            expect([await asked("hi"), await asked("hi again"), await asked("/autocompact auto"), await asked("bye")]).toEqual([0, 1, 1, 2]);
            liveTiming.compactAskMs = 20;
            expect([await asked("/autocompact auto"), await asked("quiet")]).toEqual([3, 3]);
        } finally {
            liveTiming.compactAskMs = compactAskMs;
            delete process.env.FAKE_CONTEXT_USAGE;
        }
    });

    test("a turn cut by a steer isn't over: where it compacts isn't asked before its answer, nor right after", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_LIVE_FIRST_MS = "3000";
        process.env.FAKE_CONTEXT_USAGE = JSON.stringify({ rawMaxTokens: 200_000, autocompactSource: "settings", autoCompactThreshold: 167_000, isAutoCompactEnabled: true });
        try {
            const { run, agent, queued, events } = await makeAgent();
            const done = run("count slowly");
            await until(() => received().some((m) => m.type === "user"), 5000, "the prompt");
            await Bun.sleep(300);
            queued.push(["stop counting"]);
            agent.queueChanged();
            expect(await done).toBe("done");
            await Bun.sleep(100);
            expect(texts(events).join("\n")).toContain("Took: stop counting");
            expect(controls("get_context_usage")).toEqual([]);
            // The next one's end: asked then.
            expect(await run("thanks")).toBe("done");
            await until(() => controls("get_context_usage").length === 1, 2000, "the question");
        } finally {
            delete process.env.FAKE_CONTEXT_USAGE;
            delete process.env.FAKE_LIVE_FIRST_MS;
        }
    });

    test("a turn stopped as the question waits: it's asked once it's quiet again", async () => {
        const { compactAskMs } = liveTiming;
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        process.env.FAKE_CONTEXT_USAGE = JSON.stringify({ rawMaxTokens: 200_000, autocompactSource: "settings", autoCompactThreshold: 167_000, isAutoCompactEnabled: true });
        try {
            liveTiming.compactAskMs = 300;
            const { run, events } = await makeAgent();
            const ac = new AbortController();
            const going = run("start", ac.signal);
            await until(() => events.some((e) => e.type === "tool_start"), 5000, "the call");
            ac.abort();
            expect(await going).toBe("aborted");
            expect(controls("get_context_usage")).toEqual([]);
            await until(() => controls("get_context_usage").length === 1, 2000, "the question");
        } finally {
            liveTiming.compactAskMs = compactAskMs;
            delete process.env.FAKE_CONTEXT_USAGE;
        }
    });

    test("a fork while the original's background work runs gets a session of its own; the original's work goes on", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        const original = await makeAgent();
        expect(await original.run("start two")).toBe("done");
        const id = original.session.backends.get("claude-code")!.id;
        // As forkSession leaves it: the fork shares the CLI session until its first turn forks it.
        const forked = Session.create(cwd, { persist: false });
        forked.setBackendSession("claude-code", id, 0);
        forked.markBackendForked("claude-code");
        process.env.FAKE_SCENARIO = "silent";
        const fork = await makeAgent({ session: forked });
        expect(await fork.run("in the fork")).toBe("done");
        const s = starts();
        expect(s.length).toBe(2);
        expect(s[1].argv).toEqual(expect.arrayContaining(["--resume", id, "--fork-session"]));
        expect(fork.session.backends.get("claude-code")!.id).not.toBe(id);
        expect(original.agent.backgroundTasks().filter((t) => t.status === "running").length).toBe(2);
    });

    test("the original of a fork, quiet, forks its CLI session at its next turn (never continuing what the copy forks from)", async () => {
        process.env.FAKE_SCENARIO = "silent";
        const { run, session } = await makeAgent();
        expect(await run("one")).toBe("done");
        const id = session.backends.get("claude-code")!.id;
        session.fork({ persist: false, shareBackends: true });
        session.markBackendForked("claude-code");
        expect(await run("two")).toBe("done");
        const s = starts();
        expect(s.length).toBe(2);
        expect(s[1].argv).toEqual(expect.arrayContaining(["--resume", id, "--fork-session"]));
        expect(session.backends.get("claude-code")!.id).not.toBe(id);
        expect(session.backends.get("claude-code")!.fork).toBeFalsy();
    });

    test("the original of a fork with background work running goes on in place: its work isn't stopped", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        process.env.FAKE_SECOND_SCENARIO = "silent";
        const { run, session, agent } = await makeAgent();
        expect(await run("start two")).toBe("done");
        session.markBackendForked("claude-code");
        expect(await run("two")).toBe("done");
        expect(starts().length).toBe(1);
        expect(agent.backgroundTasks().filter((t) => t.status === "running").length).toBe(2);
    });
});

function realpathOf(p: string): string {
    return require("fs").realpathSync(p);
}

describe("the carrier command, on the real Claude Code", () => {
    // Captured from Claude Code 2.1.304 (trimmed, personal paths redacted): a turn with a background Agent running,
    // stopped by send-now with `/effort` queued as the carrier.
    const frames = readFileSync(join(import.meta.dir, "fixtures", "protocol", "claude-2.1.304-sendnow-effort.jsonl"), "utf-8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { t: number; dir: string; frame: any });

    test(`${CARRIER_COMMAND} as the carrier: the turn stops, the carrier's own turn only prints its usage line, and the background Agent goes on to report`, () => {
        const sent = frames.find((f) => f.dir === "out" && f.frame.type === "user" && f.frame.message.content[0].text === CARRIER_COMMAND)!;
        const stop = frames.find((f) => f.dir === "out" && f.frame.request?.subtype === "interrupt")!;
        expect(stop.frame.request).toMatchObject({ send_now: true, message_uuid: sent.frame.uuid });
        const after = frames.filter((f) => f.t > stop.t && f.dir === "in").map((f) => f.frame);
        // The running turn ends (aborted), then the carrier's turn runs: no tool, no model call, just its usage line.
        const firstResult = after.findIndex((f) => f.type === "result");
        expect(after[firstResult]).toMatchObject({ subtype: "error_during_execution", terminal_reason: "aborted_tools" });
        const carrierInit = after.findIndex((f) => f.type === "system" && f.subtype === "init" && f.user_message_uuids?.includes(sent.frame.uuid));
        expect(carrierInit).toBeGreaterThan(firstResult);
        const carrierEnd = after.findIndex((f, i) => i > carrierInit && f.type === "result");
        const carrierTurn = after.slice(carrierInit + 1, carrierEnd);
        expect(carrierTurn.map((f) => f.type)).toEqual(["assistant"]);
        expect(carrierTurn[0].message.content[0].text).toStartWith("Usage: /effort");
        expect(after[carrierEnd]).toMatchObject({ subtype: "success" });
        // The background Agent wasn't stopped: it finished later, and Claude Code started a turn to report it.
        const agent = frames.find((f) => f.frame.subtype === "task_started" && f.frame.task_type === "local_agent")!.frame.task_id;
        const ended = after.filter((f) => f.subtype === "task_notification" && f.task_id === agent);
        expect(ended.map((f) => f.status)).toEqual(["completed"]);
        const reportInit = after.findIndex((f) => f.subtype === "init" && after.indexOf(ended[0]) < after.indexOf(f));
        expect(reportInit).toBeGreaterThan(-1);
        expect(after[reportInit].user_message_uuids).toBeUndefined();
    });
});

describe("#311: a notice of a task only when an earlier process left it behind", () => {
    /** The "Claude Code: <summary>." rows a task's end can give. */
    const taskNotices = (events: AgentEvent[]) => notices(events).filter((n) => n.startsWith("info: Claude Code: "));

    test("a background sub-agent's own foreground commands, one failing and one stopped, say nothing of their own; its report still wakes the session", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_SUB_COMMANDS = "1";
        process.env.FAKE_BACKGROUND_MS = "100";
        const { run, events, wakes, adopt, agent } = await makeAgent();
        expect(await run("map auth")).toBe("done");
        await until(() => wakes.length > 0, 5000, "the sub-agent's report");
        // Its commands ran (its steps show them).
        expect(JSON.stringify(events)).toContain("toolu_sub_cmd2");
        expect(wakes[0]!.report).toContain("sign-in strategies");
        expect(await adopt(wakes[0]!)).toBe("done");
        expect(texts(events)).toContain("The explorer reported back: sign-in strategies are registered in one list.");
        expect(agent.backgroundTasks().find((t) => t.kind === "agent")?.status).toBe("done");
        // Never shown as tasks of their own, nor as left behind.
        expect(agent.backgroundTasks().map((t) => t.id)).toEqual(["agent-1"]);
        expect(taskNotices(events)).toEqual([]);
    });

    test("Esc on a foreground command, in a process that resumed the session: its stop says nothing beyond its own row", async () => {
        process.env.FAKE_SCENARIO = "silent";
        const first = await makeAgent();
        expect(await first.run("one")).toBe("done");
        await first.client.shutdown();
        forgetClient("claude-code");
        process.env.FAKE_SCENARIO = "hang";
        process.env.FAKE_FG_TASK = "1";
        const { run, events } = await makeAgent({ session: first.session });
        const { ac, done } = await startHanging(run, events);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(starts()[1].argv).toContain("--resume");
        // The command's stop came (task_notification stopped), after the resumed process's first turn began.
        await Bun.sleep(100);
        expect(events.some((e) => e.type === "tool_end" && e.call.id === "toolu_h")).toBe(true);
        expect(taskNotices(events)).toEqual([]);
    });

    test("what the earlier process left behind is said when the next one resumes the session", async () => {
        process.env.FAKE_SCENARIO = "two-shells";
        process.env.FAKE_SHELL_MS = "60000";
        const first = await makeAgent();
        expect(await first.run("start two")).toBe("done");
        await first.client.shutdown();
        forgetClient("claude-code");
        process.env.FAKE_SCENARIO = "silent";
        process.env.FAKE_STALE_TASK = "2";
        const second = await makeAgent({ session: first.session });
        expect(await second.run("again")).toBe("done");
        expect(starts()[1].argv).toContain("--resume");
        await until(() => taskNotices(second.events).length === 2, 3000, "the notices of what was left behind");
        expect(taskNotices(second.events)).toEqual([
            "info: Claude Code: Background agent \"Map auth\" didn't finish before the previous session ended.",
            "info: Claude Code: Background shell command didn't finish before the previous session ended.",
        ]);
    }, 15000);
});

// Resumed after background work was stopped with its process, Claude Code 2.1.304 says so of each task and takes a turn
// of its own for each at once, with no model call, ahead of any prompt (probed for #429). Those turns are the notice's,
// not the prompt's (whose answer is its own), nor wakes.
describe("#429: Claude Code's turns for what an earlier process left behind", () => {
    const LEFT = "info: Claude Code: Background shell command didn't finish before the previous session ended.";
    const leftBehind = (events: AgentEvent[]) => notices(events).filter((n) => n.includes("didn't finish before the previous session ended"));
    const unanswered = (events: AgentEvent[]) => notices(events).filter((n) => n.includes("ended the turn without a reply"));

    /** A background command running, then the process restarted with it (/tasks restart stops it): the next one resumes the session. */
    async function leftRunning(o: Opts = {}) {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_SHELL_MS = "60000";
        const a = await makeAgent(o);
        expect(await a.run("start the checks")).toBe("done");
        await until(() => a.agent.backgroundTasks().some((t) => t.status === "running"), 3000, "the background command");
        await a.client.restart(a.session.meta.id);
        await until(() => a.agent.backgroundTasks().every((t) => t.status !== "running"), 3000, "the command stopped with it");
        process.env.FAKE_SCENARIO = "chat";
        process.env.FAKE_STALE_TASK = "shell";
        return a;
    }

    for (const [when, ms] of [["before the prompt is taken", "0"], ["with the prompt queued behind them (claude-311-c2-resume.jsonl)", "150"]] as const)
        test(`live: the next prompt's turn is its own, its answer in it; no warning, no wake (the report's turns come ${when})`, async () => {
            const { run, events, wakes } = await leftRunning();
            process.env.FAKE_STALE_MS = ms;
            const from = events.length;
            expect(await run("Reply with one word: ok.")).toBe("done");
            expect(starts().at(-1).argv).toContain("--resume");
            // A wake would come right after.
            await Bun.sleep(300);
            const later = events.slice(from);
            expect(texts(later).join("")).toBe("Working on it.All done.");
            expect(unanswered(later)).toEqual([]);
            expect(wakes).toEqual([]);
            expect(leftBehind(later)).toEqual([LEFT]);
            // Nothing to stop: it makes no model call.
            expect(controls("interrupt")).toEqual([]);
        }, 15000);

    test("live: two left behind, two turns of Claude Code's own, then the prompt's: its answer, no wake", async () => {
        const { run, events, wakes } = await leftRunning();
        process.env.FAKE_STALE_TASK = "2";
        const from = events.length;
        expect(await run("Reply with one word: ok.")).toBe("done");
        await Bun.sleep(300);
        const later = events.slice(from);
        expect(texts(later).join("")).toBe("Working on it.All done.");
        expect(unanswered(later)).toEqual([]);
        expect(wakes).toEqual([]);
        expect(leftBehind(later)).toHaveLength(2);
    }, 15000);

    test("live: Esc while Claude Code's turn for it runs withdraws the prompt (not taken yet), and stops nothing else; the next prompt is answered", async () => {
        const { run, events, wakes } = await leftRunning();
        process.env.FAKE_STALE_TURN_MS = "800";
        const ac = new AbortController();
        const from = events.length;
        const done = run("Reply with one word: ok.", ac.signal);
        await until(() => userTexts().includes("Reply with one word: ok."), 5000, "the prompt sent");
        await Bun.sleep(100);
        ac.abort();
        expect(await done).toBe("aborted");
        const uuid = received().find((m) => m.type === "user" && m.message.content.some((c: any) => c.text === "Reply with one word: ok.")).uuid;
        // Written as the turn ends: in the fake's log a moment later.
        await until(() => controls("cancel_async_message").length > 0, 3000, "the withdrawal");
        expect(controls("cancel_async_message")).toEqual([{ subtype: "cancel_async_message", message_uuid: uuid }]);
        expect(controls("interrupt")).toEqual([]);
        delete process.env.FAKE_STALE_TURN_MS;
        expect(await run("again")).toBe("done");
        await Bun.sleep(300);
        const later = events.slice(from);
        expect(texts(later).join("")).toBe("Working on it.All done.");
        expect(unanswered(later)).toEqual([]);
        expect(wakes).toEqual([]);
        expect(starts().length).toBe(2);
    }, 15000);

    test("live: a model switch on the running process stops nothing, so nothing is left behind: the command reports as usual", async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_SHELL_MS = "400";
        process.env.FAKE_SECOND_SCENARIO = "chat";
        const { run, events, wakes, agent, client } = await makeAgent();
        expect(await run("start the checks")).toBe("done");
        agent.setModel({ provider: "claude-code", id: "sonnet" } as ModelInfo, client);
        const from = events.length;
        expect(await run("Reply with one word: ok.")).toBe("done");
        expect(controls("set_model")).toEqual([{ subtype: "set_model", model: "sonnet" }]);
        await until(() => wakes.length === 1, 5000, "the command's report");
        const later = events.slice(from);
        expect(texts(later).join("")).toBe("Working on it.All done.");
        expect(leftBehind(later)).toEqual([]);
        expect(unanswered(later)).toEqual([]);
        expect(starts().length).toBe(1);
    });

    test("per run (agentCli.liveSessions off): a resumed run's answer is its own after Claude Code's turn for what the last run left behind", async () => {
        process.env.FAKE_SCENARIO = "chat";
        const { run, events, wakes } = await makeAgent({ settings: { agentCli: { liveSessions: false } } });
        expect(await run("one")).toBe("done");
        process.env.FAKE_STALE_TASK = "shell";
        const from = events.length;
        expect(await run("Reply with one word: ok.")).toBe("done");
        expect(starts()[1].argv).toContain("--resume");
        const later = events.slice(from);
        expect(texts(later).join("")).toBe("Working on it.All done.");
        expect(unanswered(later)).toEqual([]);
        expect(leftBehind(later)).toEqual([LEFT]);
        expect(wakes).toEqual([]);
    });
});

describe("steering: a message sent while Claude Code works goes to it at once", () => {
    const midTurn = () => logLines().flatMap((l) => (l.midTurn ? [l.midTurn] : []));
    const userSent = (text: string) => received().find((m) => m.type === "user" && JSON.stringify(m.message.content).includes(text));
    /** The session's messages as role and text, in order. */
    const timeline = (session: InstanceType<typeof Session>) => session.messages.map((m) => `${m.role}: ${m.content.map((c: any) => c.text ?? "").join(" ")}`);
    const steer = (agent: InstanceType<typeof Agent>, queued: string[][], text: string) => {
        queued.push([text]);
        agent.queueChanged();
    };

    test("while a call runs: written at once, plain, and taken into the turn with the call's result; what came before it stays before it", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "1500";
        const { run, events, agent, queued, session } = await makeAgent();
        const done = run("start");
        await until(() => events.some((e) => e.type === "tool_start" && e.call.id === "toolu_live"), 5000, "the call");
        const at = Date.now();
        steer(agent, queued, "use the other file");
        await until(() => Boolean(userSent("use the other file")), 2000, "the steer written");
        // Not held for the call's result (1.5 s away).
        expect(Date.now() - at).toBeLessThan(700);
        expect(userSent("use the other file").priority).toBeUndefined();
        expect(await done).toBe("done");
        expect(midTurn()).toEqual([{ text: "use the other file", priority: null, phase: "tool", synthetic: false }]);
        expect(logLines().find((l) => l.foldedAtToolResult)?.foldedAtToolResult).toEqual(["use the other file"]);
        expect(texts(events).join("\n")).toContain("Adjusted: use the other file");
        // The reply and the call it was running come before the message; what it said after, after.
        const t = timeline(session);
        const at2 = t.findIndex((l) => l === "user: use the other file");
        expect(at2).toBeGreaterThan(0);
        expect(t.slice(0, at2).join("\n")).toContain("Working on it.");
        expect(t.slice(0, at2).join("\n")).toContain("sleep 1");
        expect(t.slice(at2 + 1).join("\n")).toContain("Adjusted: use the other file");
        expect(t.slice(at2 + 1).join("\n")).not.toContain("sleep 1");
        expect(starts()).toHaveLength(1);
    });

    for (const liveSessions of [true, false]) test(`a call that waits on a task returns once Claude Code has queued the message, and none waits until its model reads it (live ${liveSessions})`, async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "2500";
        process.env.FAKE_QUEUED_MS = "600";
        const { run, events, agent, queued } = await makeAgent({ settings: { agentCli: { liveSessions } } });
        const tasks = (agent as any).tasks();
        let ended = 0;
        const endWaits = tasks.endWaits.bind(tasks);
        tasks.endWaits = () => (ended++, endWaits());
        let over = false;
        const done = run("start").finally(() => (over = true));
        await until(() => events.some((e) => e.type === "tool_start" && e.call.id === "toolu_live"), 5000, "the call");
        steer(agent, queued, "use the other file");
        await until(() => Boolean(userSent("use the other file")), 2000, "the steer written");
        // Given the wait's result now, it would answer without the message.
        expect(ended).toBe(0);
        await until(() => ended === 1, 2000, "the waits' end");
        // Another call of the same step comes after this: it's in no request yet.
        expect(tasks.mark()).toBe(-1);
        await until(() => tasks.mark() >= 0, 4000, "the message read");
        expect(over).toBe(false);
        expect(await done).toBe("done");
        expect(ended).toBe(1);
    });

    test("two in a row go in the order sent", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "1500";
        const { run, events, agent, queued, session } = await makeAgent();
        const done = run("start");
        await until(() => events.some((e) => e.type === "tool_start" && e.call.id === "toolu_live"), 5000, "the call");
        steer(agent, queued, "first");
        await until(() => Boolean(userSent("first")), 2000, "the first written");
        steer(agent, queued, "second");
        await until(() => Boolean(userSent("second")), 2000, "the second written");
        expect(await done).toBe("done");
        expect(userTexts()).toEqual(["start", "first", "second"]);
        expect(logLines().find((l) => l.foldedAtToolResult)?.foldedAtToolResult).toEqual(["first", "second"]);
        const t = timeline(session);
        expect(t.indexOf("user: first")).toBeLessThan(t.indexOf("user: second"));
    });

    test("while it writes its reply: written \"now\", the reply cut where it was (kept, before the message), and the message runs at once in the same turn", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "50";
        process.env.FAKE_WRITE_MS = "4000";
        const { run, events, agent, queued, session, wakes } = await makeAgent();
        const done = run("start");
        await until(() => events.some((e) => e.type === "text" && e.text.startsWith("Counting")), 5000, "the reply being written");
        steer(agent, queued, "stop counting");
        await until(() => Boolean(userSent("stop counting")), 2000, "the steer written");
        expect(userSent("stop counting").priority).toBe("now");
        expect(await done).toBe("done");
        expect(midTurn()).toEqual([{ text: "stop counting", priority: "now", phase: "writing", synthetic: false }]);
        expect(logLines().find((l) => "liveReply" in l)).toMatchObject({ cut: true });
        expect(texts(events)).toContain("Took: stop counting");
        expect(wakes).toHaveLength(0);
        const t = timeline(session);
        const at = t.indexOf("user: stop counting");
        expect(t.slice(0, at).join("\n")).toContain("Counting:");
        expect(t.slice(at + 1).join("\n")).toContain("Took: stop counting");
        // Its whole reply came in well under the 4 s it would have taken.
        expect(logLines().find((l) => "liveReply" in l)?.liveReply).not.toContain(" 9.");
    });

    test("sent before it says anything: written \"now\"; 2.1.316 ends the cut turn as an error, but the turn goes on with the message, and no error shows", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_LIVE_FIRST_MS = "3000";
        const { run, events, agent, queued, wakes } = await makeAgent();
        const done = run("start");
        await until(() => Boolean(userSent("start")), 2000, "the prompt written");
        await Bun.sleep(300);
        steer(agent, queued, "stop counting");
        await until(() => Boolean(userSent("stop counting")), 2000, "the steer written");
        expect(userSent("stop counting").priority).toBe("now");
        expect(await done).toBe("done");
        expect(midTurn()).toEqual([{ text: "stop counting", priority: "now", phase: "starting", synthetic: false }]);
        expect(texts(events)).toContain("Took: stop counting");
        expect(notices(events).join("\n")).not.toMatch(/ede_diagnostic|error/i);
        expect(events.some((e) => e.type === "turn_end" && (e as any).reason === "error")).toBe(false);
        expect(wakes).toHaveLength(0);
    });

    test("a prompt sent while Claude Code's own turn runs, which it takes into that turn (2.1.316, its result names it): answered there, not left waiting", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "1500";
        process.env.FAKE_WRITE_MS = "50";
        process.env.FAKE_LIVE_WAKE_MS = "100";
        const { run, wakes, adopt } = await makeAgent();
        expect(await run("start")).toBe("done");
        // Its own turn is in its call; the host hasn't taken it over (busy, say) when the user's next prompt goes.
        await until(() => logLines().some((l) => l.liveWake) && wakes.length > 0, 5000, "the turn Claude Code started by itself");
        const next = run("and the tests");
        await until(() => Boolean(userSent("and the tests")), 2000, "the prompt written");
        const r = await Promise.race([next, Bun.sleep(5000).then(() => "still waiting")]);
        expect(midTurn()).toEqual([{ text: "and the tests", priority: null, phase: "tool", synthetic: false }]);
        expect(logLines().find((l) => l.foldedAtToolResult?.length)?.foldedAtToolResult).toEqual(["and the tests"]);
        expect(r).toBe("done");
        expect(await adopt(wakes[0]!)).toBe("done");
    }, 20_000);

    test("sent as the turn ends (its result in while the message is taken): Claude Code runs it after, as the same turn, once", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "50";
        process.env.FAKE_WRITE_MS = "300";
        let slow: (() => void) | undefined;
        const later: string[][] = [];
        // The host is slow to hand it over (its hooks, say): the turn's result comes meanwhile.
        const drain = async () => {
            const take = later.shift();
            if (!take) return [];
            await new Promise<void>((r) => (slow = r));
            return take;
        };
        const { run, events, agent, session, wakes } = await makeAgent({ drain });
        const done = run("start");
        await until(() => events.some((e) => e.type === "text" && e.text.startsWith("Counting")), 5000, "the reply being written");
        later.push(["one more thing"]);
        agent.queueChanged();
        await until(() => slow !== undefined, 2000, "the drain under way");
        await until(() => logLines().some((l) => "liveReply" in l), 5000, "the turn's reply in");
        await Bun.sleep(150);
        slow!();
        expect(await done).toBe("done");
        expect(userTexts()).toEqual(["start", "one more thing"]);
        // Claude Code was idle: a plain message, its own turn, taken as this one's.
        expect(userSent("one more thing").priority).toBeUndefined();
        expect(texts(events)).toContain("Took: one more thing");
        expect(wakes).toHaveLength(0);
        const t = timeline(session);
        expect(t.filter((l) => l === "user: one more thing")).toHaveLength(1);
        expect(t.findIndex((l) => l.includes("Counting:"))).toBeLessThan(t.indexOf("user: one more thing"));
    });

    test("sent before Claude Code begins the turn: it goes as soon as the turn starts", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "300";
        process.env.FAKE_INIT_DELAY_MS = "300";
        const { run, events, agent, queued } = await makeAgent();
        const done = run("start");
        await until(() => received().some((m) => m.type === "user"), 5000, "the prompt sent");
        steer(agent, queued, "early word");
        expect(await done).toBe("done");
        expect(userTexts()).toEqual(["start", "early word"]);
        expect(texts(events).join("\n")).toMatch(/Adjusted: early word|Took: early word/);
    });

    test("Esc with a message Claude Code hasn't taken: withdrawn before the stop (it would run after it), and the next prompt carries it", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        const { run, events, agent, queued, wakes } = await makeAgent();
        const ac = new AbortController();
        const done = run("start", ac.signal);
        await until(() => events.some((e) => e.type === "tool_start" && e.call.id === "toolu_live"), 5000, "the call");
        steer(agent, queued, "and then deploy");
        await until(() => Boolean(userSent("and then deploy")), 2000, "the steer written");
        await Bun.sleep(100);
        ac.abort();
        expect(await done).toBe("aborted");
        const uuid = userSent("and then deploy").uuid;
        const order = received().filter((m) => m.type === "control_request").map((m) => m.request.subtype);
        expect(controls("cancel_async_message")).toEqual([{ subtype: "cancel_async_message", message_uuid: uuid }]);
        expect(order.indexOf("cancel_async_message")).toBeLessThan(order.indexOf("interrupt"));
        await Bun.sleep(300);
        expect(wakes).toHaveLength(0);
        expect(texts(events).join("\n")).not.toContain("Took: and then deploy");
        expect(await run("next")).toBe("done");
        const last = JSON.stringify(received().filter((m) => m.type === "user").at(-1).message.content);
        expect(last).toContain("your turn ended before it reached you");
        expect(last).toContain("and then deploy");
    });

    test("Esc with a message Claude Code won't withdraw, and keeps (still_queued): withdrawn again, then Claude Code is stopped, so it never runs as a turn of its own", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        process.env.FAKE_CANCEL_REFUSE = "1";
        // What's kept waits a moment before it starts: time for the second withdrawal and the stop.
        process.env.FAKE_START_DELAY_MS = "600";
        const { run, events, agent, queued, wakes } = await makeAgent();
        const ac = new AbortController();
        const done = run("start", ac.signal);
        await until(() => events.some((e) => e.type === "tool_start" && e.call.id === "toolu_live"), 5000, "the call");
        steer(agent, queued, "and then deploy");
        await until(() => Boolean(userSent("and then deploy")), 2000, "the steer written");
        await Bun.sleep(100);
        ac.abort();
        expect(await done).toBe("aborted");
        await Bun.sleep(1200);
        // Not started as a turn Claude Code took by itself (a wake), nor run at all.
        expect(wakes).toHaveLength(0);
        expect(logLines().filter((l) => l.init)).toHaveLength(1);
        const uuid = userSent("and then deploy").uuid;
        expect(controls("cancel_async_message")).toEqual([{ subtype: "cancel_async_message", message_uuid: uuid }, { subtype: "cancel_async_message", message_uuid: uuid }]);
        // Claude Code may have had it: not sent again. The next prompt goes to a new process.
        expect(await run("next")).toBe("done");
        expect(starts()).toHaveLength(2);
        expect(JSON.stringify(received().filter((m) => m.type === "user").at(-1).message.content)).not.toContain("and then deploy");
    }, 15_000);

    /** Esc on the steer-live turn while its call runs, with "and then deploy" written to it and not taken yet. */
    const escWithSteer = async () => {
        const a = await makeAgent();
        const ac = new AbortController();
        const done = a.run("start", ac.signal);
        await until(() => a.events.some((e) => e.type === "tool_start" && e.call.id === "toolu_live"), 5000, "the call");
        steer(a.agent, a.queued, "and then deploy");
        await until(() => Boolean(userSent("and then deploy")), 2000, "the steer written");
        await Bun.sleep(100);
        ac.abort();
        expect(await done).toBe("aborted");
        return a;
    };
    const lastPrompt = () => JSON.stringify(received().filter((m) => m.type === "user").at(-1).message.content);

    test("Esc whose withdrawal is answered only after the turn has ended and the message started as a turn of its own: that turn is stopped unseen, never taken for a wake (S2-1)", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        process.env.FAKE_CANCEL_FOLDED = "run";
        const { run, events, wakes } = await escWithSteer();
        await until(() => logLines().filter((l) => l.init).length === 2, 3000, "the message's own turn");
        await Bun.sleep(200);
        expect(wakes).toHaveLength(0);
        const interrupts = () => received().filter((m) => m.type === "control_request" && m.request.subtype === "interrupt").length;
        await until(() => interrupts() > 0, 3000, "its stop");
        expect(texts(events).join("\n")).not.toContain("Took: and then deploy");
        // Claude Code took it (in its transcript): delivered, not sent again; nothing in doubt, so its process stays.
        expect(await run("next")).toBe("done");
        expect(lastPrompt()).not.toContain("and then deploy");
        expect(starts()).toHaveLength(1);
        expect(wakes).toHaveLength(0);
    }, 15_000);

    test("Esc with a message Claude Code won't withdraw, and the next prompt sent at once: it waits for the withdrawal to settle, and goes to a new process (S2-2)", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        process.env.FAKE_CANCEL_REFUSE = "1";
        process.env.FAKE_START_DELAY_MS = "600";
        const { run, wakes } = await escWithSteer();
        expect(await run("next")).toBe("done");
        expect(starts()).toHaveLength(2);
        expect(lastPrompt()).not.toContain("and then deploy");
        expect(lastPrompt()).toContain("next");
        expect(wakes).toHaveLength(0);
    }, 15_000);

    test("Esc where Claude Code says the message dropped, and answers the withdrawal past its wait: that's final, so it's handed back once and nothing is stopped (S2-3)", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        process.env.FAKE_CANCEL_ANSWER_MS = "800";
        liveTiming.withdrawMs = 300;
        const { run, events } = await escWithSteer();
        await Bun.sleep(900);
        expect(notices(events).join("\n")).not.toContain("didn't withdraw");
        expect(await run("next")).toBe("done");
        expect(starts()).toHaveLength(1);
        expect(lastPrompt()).toContain("your turn ended before it reached you");
        expect(lastPrompt().split("and then deploy")).toHaveLength(2);
    }, 15_000);

    test("Esc whose withdrawal is answered after the message started as a turn of its own, before that turn's system/init, and the next prompt sent at once: it waits for that turn to be stopped, so the stop never meets it (S3-1)", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        process.env.FAKE_CANCEL_FOLDED = "run";
        // The withdrawal is answered 300 ms after it's asked, the message's turn already started; its system/init comes later.
        process.env.FAKE_INIT_DELAY_MS = "800";
        const { run, events, wakes } = await escWithSteer();
        const from = events.length;
        expect(await run("next")).toBe("done");
        expect(texts(events.slice(from))).toEqual(["Took: next"]);
        expect(texts(events).join("\n")).not.toContain("Took: and then deploy");
        expect(lastPrompt()).toContain("next");
        expect(lastPrompt()).not.toContain("and then deploy");
        expect(starts()).toHaveLength(1);
        expect(wakes).toHaveLength(0);
    }, 15_000);

    test("Esc whose withdrawn message started as a turn of its own that isn't over within the wait: its process is stopped, and the next prompt goes to a new one, which no stop meant for that turn can reach (S4-1)", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        process.env.FAKE_CANCEL_FOLDED = "run";
        // The message's turn has started; its system/init (and so its stop) comes only after the wait is over.
        process.env.FAKE_INIT_DELAY_MS = "1500";
        liveTiming.controlMs = 400;
        const { run, events, wakes } = await escWithSteer();
        const from = events.length;
        expect(await run("next")).toBe("done");
        expect(notices(events).join("\n")).toContain("its process was stopped");
        expect(starts()).toHaveLength(2);
        // The next turn wasn't stopped: on the new process, it's that process's first.
        expect(texts(events.slice(from)).join("\n")).toContain("Counting: 1 2 3");
        expect(texts(events).join("\n")).not.toContain("Took: and then deploy");
        expect(lastPrompt()).toContain("next");
        expect(lastPrompt()).not.toContain("and then deploy");
        expect(wakes).toHaveLength(0);
    }, 15_000);

    test("Esc with a message Claude Code didn't withdraw, which starts as a turn of its own while it's withdrawn again, and isn't withdrawn then either: that turn is stopped, and its process kept (S4-2)", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        process.env.FAKE_CANCEL_REFUSE = "1";
        // Each withdrawal is refused 600 ms after it's asked; what Esc's interrupt kept starts 300 ms after it, and its
        // system/init (so its stop and its result) comes 800 ms later, after the second refusal.
        process.env.FAKE_CANCEL_ANSWER_MS = "600";
        process.env.FAKE_START_DELAY_MS = "300";
        process.env.FAKE_INIT_DELAY_MS = "800";
        const { run, events, wakes } = await escWithSteer();
        const from = events.length;
        expect(await run("next")).toBe("done");
        expect(notices(events).join("\n")).not.toContain("its process was stopped");
        expect(starts()).toHaveLength(1);
        expect(texts(events.slice(from))).toEqual(["Took: next"]);
        expect(texts(events).join("\n")).not.toContain("Took: and then deploy");
        expect(wakes).toHaveLength(0);
    }, 15_000);

    test("Esc on a turn that has ended, its message to steer with written while a turn Claude Code started by itself runs, and Claude Code won't withdraw the steer: its process is stopped, and the next prompt goes to another", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "1500";
        process.env.FAKE_WRITE_MS = "200";
        process.env.FAKE_LIVE_WAKE_MS = "100";
        process.env.FAKE_CANCEL_REFUSE = "1";
        let release: (() => void) | undefined;
        let slow = false;
        // The host is slow to hand the steer over: the turn's result, and Claude Code's own turn, come meanwhile.
        const drain = async () => {
            if (!slow) return [];
            slow = false;
            await new Promise<void>((r) => (release = r));
            return ["and then deploy"];
        };
        const { run, events, agent, wakes } = await makeAgent({ drain });
        const ac = new AbortController();
        const done = run("start", ac.signal);
        await until(() => events.some((e) => e.type === "text" && e.text.startsWith("Counting")), 5000, "the reply being written");
        slow = true;
        agent.queueChanged();
        await until(() => release !== undefined, 2000, "the drain under way");
        await until(() => logLines().some((l) => l.liveWake) && wakes.length > 0, 5000, "the turn Claude Code started by itself");
        release!();
        await until(() => Boolean(userSent("and then deploy")), 2000, "the steer written");
        ac.abort();
        expect(await done).toBe("aborted");
        expect(await run("next")).toBe("done");
        expect(await run("after")).toBe("done");
        expect(starts()).toHaveLength(2);
    }, 15_000);

    for (const ending of ["run", "drop"] as const) {
        test(`Esc with a message to steer with Claude Code hasn't taken, the turn ending as that's withdrawn (the message ${ending === "run" ? "run as a turn of its own" : "dropped"}): a prompt sent at once goes once, as a turn of its own (B-1)`, async () => {
            process.env.FAKE_SCENARIO = "steer-live";
            process.env.FAKE_TOOL_MS = "5000";
            process.env.FAKE_CANCEL_FOLDED = ending;
            const { run, events, agent, queued } = await makeAgent();
            const ac = new AbortController();
            const done = run("start", ac.signal);
            await until(() => events.some((e) => e.type === "tool_start" && e.call.id === "toolu_live"), 5000, "the call");
            steer(agent, queued, "and then deploy");
            await until(() => Boolean(userSent("and then deploy")), 2000, "the steer written");
            await Bun.sleep(100);
            ac.abort();
            expect(await done).toBe("aborted");
            expect(await run("use the other branch")).toBe("done");
            expect(userTexts().filter((t) => t.includes("use the other branch"))).toHaveLength(1);
            expect(texts(events).join("\n")).toMatch(/Took: [^\0]*use the other branch/);
            expect(texts(events).join("\n")).not.toContain("Took: and then deploy");
        }, 15_000);
    }

    test("a watch's event taken from the queue as the turn ends, written while a turn Claude Code started by itself runs, and taken into that turn: the turn it was for ends", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "600";
        process.env.FAKE_WRITE_MS = "200";
        process.env.FAKE_LIVE_WAKE_MS = "100";
        const watch = new WakeQueue({ coalesceMs: 60_000 });
        let release: (() => void) | undefined;
        let slow = false;
        // The host is slow to hand it over (its hooks, say): the turn's result, and the next turn's start, come meanwhile.
        const drain = async () => {
            if (!slow) return [];
            slow = false;
            await new Promise<void>((r) => (release = r));
            return [];
        };
        const { run, events, agent, wakes } = await makeAgent({ drain, watch });
        const done = run("start");
        await until(() => events.some((e) => e.type === "text" && e.text.startsWith("Counting")), 5000, "the reply being written");
        watch.push({ source: "pull-request", label: "PR #12: checks passed", text: "- ci passed" });
        slow = true;
        agent.queueChanged();
        await until(() => release !== undefined, 2000, "the drain under way");
        await until(() => logLines().some((l) => l.liveWake) && wakes.length > 0, 5000, "the turn Claude Code started by itself");
        release!();
        await until(() => logLines().some((l) => l.foldedAtToolResult?.some((t: string) => t.includes("ci passed"))), 5000, "the event taken into that turn");
        const r = await Promise.race([done, Bun.sleep(3000).then(() => "still running")]);
        expect(r).toBe("done");
        expect(received().find((m) => m.type === "user" && JSON.stringify(m.message.content).includes("ci passed"))?.isSynthetic).toBe(true);
        watch.dispose();
    });
});

describe("a call's result images", () => {
    for (const live of [true, false])
        test(`${live ? "live" : "one process per turn"}: an image a Read brought reaches its call's end`, async () => {
            process.env.FAKE_SCENARIO = "read-image";
            const { run, events } = await makeAgent(live ? {} : { settings: { agentCli: { liveSessions: false } } });
            expect(await run("Look at the screenshot.")).toBe("done");
            const end = events.find((e) => e.type === "tool_end" && e.call.name === "Read");
            expect(end?.type === "tool_end" && end.result.images?.map((i) => i.mediaType)).toEqual(["image/png"]);
        });
});

describe("where the session works (AgentEvent cwd)", () => {
    test("live: each turn's system/init says where it works, and EnterWorktree and ExitWorktree say where it moved", async () => {
        process.env.FAKE_SCENARIO = "enter-worktree";
        process.env.FAKE_SECOND_SCENARIO = "exit-worktree";
        const { run, events } = await makeAgent();
        const moves = () => events.flatMap((e) => (e.type === "cwd" ? [e.cwd] : []));
        const here = realpathSync(cwd);
        const wt = join(here, ".claude", "worktrees", "wt");
        expect(await run("Make a worktree.")).toBe("done");
        await until(() => moves().length === 2, 3000, "both reports");
        expect(moves()).toEqual([here, wt]);
        // The next turn begins in the worktree (Claude Code keeps it), then leaves it.
        expect(await run("Leave the worktree.")).toBe("done");
        await until(() => moves().length === 4, 3000, "both reports");
        expect(moves().slice(2)).toEqual([wt, here]);
        // One process all along: its folder moved, not the process.
        expect(starts()).toHaveLength(1);
    });

    test("one process per turn (live sessions off): the same reports", async () => {
        process.env.FAKE_SCENARIO = "enter-worktree";
        const { run, events } = await makeAgent({ settings: { agentCli: { liveSessions: false } } });
        const here = realpathSync(cwd);
        const wt = join(here, ".claude", "worktrees", "wt");
        expect(await run("Make a worktree.")).toBe("done");
        expect(await run("Again.")).toBe("done");
        // A process each (the fake starts each one in its own folder; the real one resumes into the worktree).
        expect(starts()).toHaveLength(2);
        expect(events.flatMap((e) => (e.type === "cwd" ? [e.cwd] : []))).toEqual([here, wt, here, wt]);
    });
});
