// Codex on the live CLI layer (#219 PR 3): one app-server per session, kept across turns. What must hold
// when things go wrong: Esc never ends the app-server or its background work, a stop and a command's own
// end can race, the app-server can crash (mid-turn, idle), Cavvy can quit, the account can change, and
// wakes meet the user's own messages, steering, forks, rewinds and compactions. Fake Codex
// (test/fixtures/fake-codex.ts, persistent); no network.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { fakeEnvFile, stopLiveCodex, fakeLog } from "./helpers/fake-env";

const iso = isolate();
const registry = await import("../src/providers/registry");
const { clientFor, forgetClient } = await import("../src/providers/models");
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { SessionBackground } = await import("../src/agent/background");
const { forkSession } = await import("../src/agent/fork");
const { requestTiming } = await import("../src/backends/live/requests");
const controlMs = requestTiming.controlMs;
const { PermissionChecker } = await import("../src/permissions/checker");
const { BUILTIN_TOOLS } = await import("../src/tools/index");
const trust = await import("../src/config/trust");

type AgentEvent = import("../src/agent/agent").AgentEvent;
type PermissionRequest = import("../src/agent/agent").PermissionRequest;
type PermissionResponse = import("../src/agent/agent").PermissionResponse;
type BackendWake = import("../src/backends/types").BackendWake;
type Session = InstanceType<typeof Session>;

const bin = tempDir("fake-codex-live-");
const LOG = join(bin, "log.jsonl");
const CRASH = join(bin, "crash");
const codexBin = join(bin, "codex");
writeFileSync(codexBin, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-codex.ts")}" "$@"\n`);
chmodSync(codexBin, 0o755);
const fakeEnv = fakeEnvFile(bin);

let cwd: string;
const agents: InstanceType<typeof Agent>[] = [];
beforeEach(() => {
    cwd = realpathSync(tempDir("codex-live-proj-"));
    for (const f of [LOG, LOG + ".goals.json", LOG + ".tiers.json", LOG + ".usage.json", CRASH]) rmSync(f, { force: true });
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
    process.env.FAKE_LOG = LOG;
    process.env.FAKE_CRASH_FILE = CRASH;
    fakeEnv.write();
    registry.saveAgentConfig("codex", { path: codexBin });
    forgetClient("codex");
});
afterEach(async () => {
    requestTiming.controlMs = controlMs;
    await Promise.all(agents.splice(0).map((a) => a.dispose(500)));
    await stopLiveCodex();
});
afterAll(() => {
    iso.cleanup();
    rmSync(bin, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
});

const logLines = (): any[] => fakeLog(LOG);
const received = () => logLines().flatMap((l) => (l.received ? [l.received] : []));
const calls = (method: string) => received().filter((m) => m.method === method).map((m) => m.params);
/** Each app-server started: its pid. */
const pids = () => logLines().flatMap((l) => (l.argv ? [l.pid as number] : []));
const turnTexts = () => calls("turn/start").map((p) => (p.input ?? []).map((i: any) => i.text ?? "").join("\n"));
const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

async function until(ok: () => boolean, what: string, ms = 5000) {
    for (const end = Date.now() + ms; !ok(); ) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await Bun.sleep(10);
    }
}

async function makeAgent(o: { session?: Session; settings?: Record<string, unknown>; queue?: string[]; mode?: import("../src/permissions/modes").PermissionMode; ask?: (req: PermissionRequest) => Promise<PermissionResponse> } = {}) {
    const settings = { agentCli: { liveSessions: true }, ...o.settings } as any;
    const session = o.session ?? Session.create(cwd, { persist: false });
    const wakes: BackendWake[] = [];
    const events: AgentEvent[] = [];
    const queue = o.queue ?? [];
    trust.trustForSession(cwd);
    const background = new SessionBackground(session);
    let mode: import("../src/permissions/modes").PermissionMode = o.mode ?? "bypassPermissions";
    const agent = new Agent({
        session,
        model: { provider: "codex", id: "default" } as any,
        client: await clientFor("codex"),
        settings: () => settings,
        checker: new PermissionChecker(() => settings, cwd),
        tools: BUILTIN_TOOLS,
        mode: { get: () => mode, set: (m) => (mode = m) },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map(), background },
        // As the runtime does: the list is kept in the session log as it changes.
        host: { drainQueued: () => queue.splice(0), emit: (e) => events.push(e), ui: {}, wake: (w) => void wakes.push(w), backgroundChanged: () => background.persist(), ...(o.ask ? { askPermission: o.ask } : {}) },
    });
    agents.push(agent);
    const run = (text: string, signal = new AbortController().signal) => {
        fakeEnv.write();
        return agent.run([{ type: "text", text }], { signal });
    };
    /** The next wake: adopted as the runtime adopts one (a wake turn of the session). */
    const nextWake = async (ms = 5000) => {
        await until(() => wakes.length > 0, "a wake", ms);
        return wakes.shift()!;
    };
    const adopt = (w: BackendWake, signal = new AbortController().signal) => agent.run([{ type: "text", text: w.label ?? "" }], { signal, kind: "wake", display: w.label, adopt: w });
    const task = (id: string) => agent.backgroundTasks().find((t) => t.id === id);
    const notices = () => events.flatMap((e) => (e.type === "notice" ? [e.message] : []));
    /** As the user switches it: the running turn is told. */
    const switchMode = (m: typeof mode) => {
        const from = mode;
        mode = m;
        agent.noteModeChange(from, m);
    };
    return { agent, session, events, run, wakes, nextWake, adopt, task, notices, queue, background, settings, switchMode };
}

describe("one app-server per session", () => {
    for (const liveSessions of [true, false]) {
        test(`the matching user item identifies our prompt even without a start acknowledgement (live ${liveSessions})`, async () => {
            process.env.FAKE_PROMPT_NO_ACK = "1";
            const a = await makeAgent({ settings: { agentCli: { liveSessions } } });
            expect(await a.run("answer here")).toBe("done");
            expect(a.wakes).toHaveLength(0);
            expect(calls("turn/start")).toHaveLength(1);
            expect(calls("turn/steer")).toHaveLength(0);
            expect(a.events.some((e) => e.type === "text")).toBe(true);
        });

        test(`a temporary failure opening a thread preserves tools, history and unsent input (live ${liveSessions})`, async () => {
            const a = await makeAgent({ settings: { agentCli: { liveSessions } } });
            expect(await a.run("already answered")).toBe("done");
            const before = { ...a.session.backends.get("codex")! };
            await stopLiveCodex();
            process.env.FAKE_THREAD_ERROR = "session temporarily busy";
            expect(await a.run("not received")).toBe("error");
            expect(calls("thread/resume")).toHaveLength(1);
            expect(calls("thread/resume")[0].config.mcp_servers.cavvy).toBeDefined();
            expect(calls("thread/start")).toHaveLength(1);
            expect(a.session.backends.get("codex")).toEqual(before);
            expect(a.notices().join(" ")).toContain("temporarily busy");
            delete process.env.FAKE_THREAD_ERROR;
            expect(await a.run("continue")).toBe("done");
            expect(calls("thread/resume").map((x) => x.threadId)).toEqual([before.id, before.id]);
            expect(turnTexts()).toHaveLength(2);
            expect(turnTexts().at(-1)).toContain("not received");
            expect(turnTexts().at(-1)).not.toContain("already answered");
        });

        test(`an unreadable Codex rollout starts a new thread with the saved conversation once (live ${liveSessions})`, async () => {
            process.env.FAKE_UNIQUE_THREADS = "1";
            const a = await makeAgent({ settings: { agentCli: { liveSessions } } });
            expect(await a.run("prior message")).toBe("done");
            const before = a.session.backends.get("codex")!.id;
            await stopLiveCodex();
            process.env.FAKE_ROLLOUT_ERROR = liveSessions ? "does not start with session metadata" : "is empty";
            expect(await a.run("new request")).toBe("done");
            expect(calls("thread/resume").map((x) => x.threadId)).toEqual([before]);
            expect(calls("thread/start")).toHaveLength(2);
            expect(a.session.backends.get("codex")!.id).not.toBe(before);
            expect(turnTexts()).toHaveLength(2);
            expect(turnTexts()[1]).toContain("prior message");
            expect(turnTexts()[1]!.split("new request")).toHaveLength(2);
            expect(a.notices().filter((m) => m.includes("Starting a new one"))).toHaveLength(1);
        });

        test(`a failed new thread doesn't retry without tools (live ${liveSessions})`, async () => {
            const a = await makeAgent({ settings: { agentCli: { liveSessions } } });
            process.env.FAKE_THREAD_ERROR = "invalid model";
            expect(await a.run("never sent")).toBe("error");
            expect(calls("thread/start")).toHaveLength(1);
            expect(calls("turn/start")).toHaveLength(0);
        });
    }

    test("an error naming a different missing thread keeps our own thread", async () => {
        const a = await makeAgent();
        expect(await a.run("one")).toBe("done");
        const before = { ...a.session.backends.get("codex")! };
        await stopLiveCodex();
        process.env.FAKE_THREAD_ERROR = "no rollout found for thread id different";
        expect(await a.run("two")).toBe("error");
        expect(a.session.backends.get("codex")).toEqual(before);
        expect(calls("thread/start")).toHaveLength(1);
    });

    test("a repeated lock error reading metadata keeps the thread", async () => {
        const a = await makeAgent();
        expect(await a.run("one")).toBe("done");
        const before = { ...a.session.backends.get("codex")! };
        await stopLiveCodex();
        process.env.FAKE_ROLLOUT_ERROR = "already has an active writer";
        expect(await a.run("two")).toBe("error");
        expect(await a.run("three")).toBe("error");
        expect(a.session.backends.get("codex")).toEqual(before);
        expect(calls("thread/start")).toHaveLength(1);
        expect(calls("thread/resume").map((x) => x.threadId)).toEqual([before.id, before.id]);
    });

    test("no resume acknowledgement: keep the thread and retry only on the next user turn", async () => {
        const a = await makeAgent();
        expect(await a.run("one")).toBe("done");
        const before = { ...a.session.backends.get("codex")! };
        await stopLiveCodex();
        requestTiming.controlMs = 350;
        process.env.FAKE_CODEX_SILENT = "thread/resume";
        expect(await a.run("two")).toBe("error");
        expect(a.session.backends.get("codex")).toEqual(before);
        expect(calls("thread/resume")).toHaveLength(1);
        expect(a.notices().join(" ")).toContain("thread/resume");
        delete process.env.FAKE_CODEX_SILENT;
        expect(await a.run("three")).toBe("done");
        expect(turnTexts().at(-1)).toContain("two");
    });

    test("a turn/start answered later than other requests may be is still our turn, sent once", async () => {
        process.env.FAKE_STARTED_FIRST_AT = "2:700";
        const a = await makeAgent();
        expect(await a.run("hello")).toBe("done");
        requestTiming.controlMs = 350;
        expect(await a.run("only once")).toBe("done");
        expect(calls("turn/steer")).toHaveLength(0);
        expect(calls("turn/start")).toHaveLength(2);
        expect(a.wakes).toHaveLength(0);
        expect(await a.run("go on")).toBe("done");
        expect(turnTexts().at(-1)).not.toContain("only once");
    });

    test("Esc before a late turn/start answer still stops the turn", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "cmd,hang";
        process.env.FAKE_STARTED_FIRST_AT = "2:700";
        const a = await makeAgent();
        expect(await a.run("hello")).toBe("done");
        requestTiming.controlMs = 350;
        const stop = new AbortController();
        const running = a.run("go", stop.signal);
        await until(() => calls("turn/start").length === 2, "turn/start");
        stop.abort();
        expect(await running).toBe("aborted");
        expect(calls("turn/interrupt")).toHaveLength(1);
        expect(a.wakes).toHaveLength(0);
    });

    test("a finished command's report whose steer goes unanswered isn't sent again", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,hang";
        process.env.FAKE_BG_MS = "400";
        process.env.FAKE_CODEX_SILENT = "turn/steer";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        requestTiming.controlMs = 250;
        const stop = new AbortController();
        const running = a.run("something long", stop.signal);
        try {
            await until(() => calls("turn/steer").length === 1, "the report");
            await Bun.sleep(1200);
            expect(calls("turn/steer")).toHaveLength(1);
        } finally {
            stop.abort();
            await running;
        }
    });

    test("a finished command's report Codex refuses late still reaches it, once", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,hang,cmd";
        process.env.FAKE_BG_MS = "400";
        process.env.FAKE_HANG_MS = "600";
        process.env.FAKE_STEER_MS = "900";
        process.env.FAKE_STEER_FAIL = "1";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        requestTiming.controlMs = 250;
        expect(await a.run("something else")).toBe("done");
        expect(calls("turn/steer")).toHaveLength(1);
        expect(await a.adopt(await a.nextWake())).toBe("done");
        expect(turnTexts().filter((t) => t.includes("has finished with exit code 0"))).toHaveLength(1);
    });

    test("a thread that can't be opened for now doesn't keep the turn's prompt in memory", async () => {
        const a = await makeAgent();
        expect(await a.run("one")).toBe("done");
        await stopLiveCodex();
        process.env.FAKE_THREAD_ERROR = "session temporarily busy";
        expect(await a.run("a very long pasted log")).toBe("error");
        const live = (await clientFor("codex") as any).live;
        const adapter = [...live.pool.sessions.values()].at(-1)?.get("codex")?.adapter;
        expect(adapter).toBeDefined();
        expect(adapter.t.prompt).toBe("");
        expect(adapter.conn.t.prompt).toBe("");
        expect(adapter.conn.accountReadFor).toBeUndefined();
    });

    for (const liveSessions of [true, false]) test(`a Codex without thread/fork: both sides go on in threads of their own, with the conversation (live ${liveSessions})`, async () => {
        process.env.FAKE_UNIQUE_THREADS = "1";
        process.env.FAKE_NO_FORK = "1";
        const session = Session.create(cwd, {});
        const a = await makeAgent({ session, settings: { agentCli: { liveSessions } } });
        expect(await a.run("before the fork")).toBe("done");
        const shared = session.backends.get("codex")!.id;
        const fork = forkSession(session, { cut: session.messages.length });
        const b = await makeAgent({ session: fork, settings: { agentCli: { liveSessions } } });
        try {
            for (const [side, words] of [[a, "on the original"], [b, "on the fork"]] as const) {
                expect(await side.run(words)).toBe("done");
                expect(side.session.backends.get("codex")!.id).not.toBe(shared);
                expect(turnTexts().at(-1)).toContain("before the fork");
                expect(turnTexts().at(-1)).toContain(words);
            }
        } finally {
            fork.release();
            session.release();
        }
    });

    for (const liveSessions of [true, false]) test(`a message sent before Codex has the turn is steered into it once it starts (live ${liveSessions})`, async () => {
        process.env.FAKE_SCENARIO = "hang";
        const a = await makeAgent({ settings: { agentCli: { liveSessions } } });
        const stop = new AbortController();
        const running = a.run("first", stop.signal);
        a.queue.push("use the other file");
        a.agent.queueChanged();
        try {
            await until(() => calls("turn/steer").length === 1, "the steer");
        } finally {
            stop.abort();
            await running;
        }
    });

    for (const said of ["yes", "no", "nothing", "only that it took it"] as const) test(`a call that waits on a task returns once Codex has the message, and not else (Codex says ${said})`, async () => {
        const has = said === "yes" || said === "only that it took it";
        process.env.FAKE_SCENARIO = "hang";
        process.env.FAKE_STEER_MS = "500";
        if (said === "no") process.env.FAKE_STEER_FAIL = "1";
        if (said === "only that it took it") process.env.FAKE_STEER_NO_ACK = "1";
        if (said === "nothing") process.env.FAKE_CODEX_SILENT = "turn/steer";
        const a = await makeAgent();
        const tasks = (a.agent as any).subagents.tasks();
        let ended = 0;
        tasks.endWaits = () => void ended++;
        const stop = new AbortController();
        const running = a.run("first", stop.signal);
        try {
            await until(() => JSON.stringify(a.events).includes("sleep 60"), "the command");
            if (said === "nothing") requestTiming.controlMs = 300;
            a.queue.push("use the other file");
            a.agent.queueChanged();
            await until(() => calls("turn/steer").length === 1, "the steer");
            expect(ended).toBe(0);
            if (has) await until(() => ended > 0, "the waits' end", 2000);
            await Bun.sleep(900);
            expect(ended).toBe(has ? 1 : 0);
        } finally {
            stop.abort();
        }
        expect(await running).toBe("aborted");
    });

    test("Codex confirms delivery with the user item but loses the steer acknowledgement: the next input goes at once", async () => {
        process.env.FAKE_SCENARIO = "hang";
        process.env.FAKE_STEER_NO_ACK = "1";
        const a = await makeAgent();
        const stop = new AbortController();
        const running = a.run("first", stop.signal);
        try {
            await until(() => JSON.stringify(a.events).includes("sleep 60"), "the command");
            for (const [i, message] of ["steer one", "steer two"].entries()) {
                a.queue.push(message);
                a.agent.queueChanged();
                await until(() => calls("turn/steer").length === i + 1, message, 2000);
            }
        } finally {
            stop.abort();
        }
        expect(await running).toBe("aborted");
        process.env.FAKE_SCENARIO = "steps";
        expect(await a.run("go on")).toBe("done");
        expect(turnTexts().at(-1)).not.toContain("steer");
        expect(calls("turn/steer")).toHaveLength(2);
    });

    for (const method of ["getAuthStatus", "skills/extraRoots/set", "skills/list"]) test(`Esc during a stalled warm ${method} keeps the cancelled prompt as history only`, async () => {
        const a = await makeAgent();
        expect(await a.run("one")).toBe("done");
        process.env.FAKE_CODEX_SILENT = method;
        const stop = new AbortController();
        const next = a.run("second", stop.signal);
        await until(() => calls(method).length === 2, "the warm check");
        stop.abort();
        expect(await next).toBe("aborted");
        expect(calls("turn/start")).toHaveLength(1);
        expect(calls("turn/interrupt")).toHaveLength(0);
        delete process.env.FAKE_CODEX_SILENT;
        expect(await a.run("third")).toBe("done");
        expect(turnTexts()).toHaveLength(2);
        expect(turnTexts().at(-1)).toMatch(/Treat interrupted requests as context only.*second.*Request interrupted by user.*<\/conversation-so-far>.*third/s);
        expect(pids()).toHaveLength(1);
    });

    test("checks the billing method without requesting a token or waiting on a full profile, every turn", async () => {
        const a = await makeAgent();
        expect(await a.run("first")).toBe("done");
        process.env.FAKE_ACCOUNT = "apikey";
        expect(await a.run("changed sign-in")).toBe("done");
        process.env.FAKE_ACCOUNT = "none";
        expect(await a.run("signed out")).toBe("error");
        expect(calls("getAuthStatus")).toEqual(Array(3).fill({ includeToken: false, refreshToken: false }));
        expect(calls("account/read")).toHaveLength(0);
        expect(calls("turn/start")).toHaveLength(2);
        expect(calls("account/rateLimits/read")).toHaveLength(1);
        expect(a.notices().join(" ")).toContain("isn't signed in");
    });

    for (const reply of ["unsupported", "malformed", "busy"]) test(`getAuthStatus ${reply}: use the full profile only for compatibility`, async () => {
        process.env.FAKE_AUTH_STATUS = reply;
        const a = await makeAgent();
        const busy = reply === "busy";
        expect(await a.run("first")).toBe(busy ? "error" : "done");
        expect(calls("account/read")).toHaveLength(busy ? 0 : 1);
        expect(calls("turn/start")).toHaveLength(busy ? 0 : 1);
    });

    test("the session's turns go to one app-server, on one thread", async () => {
        const a = await makeAgent();
        expect(await a.run("one")).toBe("done");
        expect(await a.run("two")).toBe("done");
        expect(pids()).toHaveLength(1);
        expect(calls("thread/start")).toHaveLength(1);
        expect(calls("thread/resume")).toEqual([]);
        expect(calls("turn/start").map((p) => p.threadId)).toEqual(["thr-new", "thr-new"]);
        expect(calls("initialize")[0].capabilities).toEqual({ experimentalApi: true });
    });

    test("the kill switch (agentCli.liveSessions false): an app-server per turn, as before", async () => {
        const a = await makeAgent({ settings: { agentCli: { liveSessions: false } } });
        expect(await a.run("one")).toBe("done");
        expect(await a.run("two")).toBe("done");
        expect(pids()).toHaveLength(2);
        expect(calls("thread/resume").map((p) => p.threadId)).toEqual(["thr-new"]);
    });
});

describe("background terminals", () => {
    test("a secret across the cut of a finished command's output isn't left in part: the output is redacted whole, then cut", async () => {
        const { registerSecret, unregisterSecret } = await import("../src/util/redact");
        const secret = "sk-test-0a1b2c3d4e5f-Qw7Zk9Lp2X";
        registerSecret(secret, "test key");
        try {
            process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
            process.env.FAKE_BG_MS = "100";
            // The cut keeps the last 4000 characters: the secret's last 10 are inside it.
            process.env.FAKE_BG_OUTPUT = `start ${secret}${"x".repeat(3990)}`;
            const a = await makeAgent();
            expect(await a.run("start the build")).toBe("done");
            expect(await a.adopt(await a.nextWake())).toBe("done");
            const told = turnTexts()[1]!;
            expect(told).toContain("xxxx");
            expect(told).not.toContain("Qw7Zk9Lp2X");
        } finally {
            unregisterSecret(secret);
        }
    });

    test("a command still running when its turn ends is a background task; its end starts a turn the session adopts as a wake", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "500";
        const a = await makeAgent();
        expect(await a.run("start the build")).toBe("done");
        expect(a.task("exec-turn-1-1")).toMatchObject({ provider: "codex", kind: "shell", status: "running", stoppable: true });
        // The turn's row for it says it goes on.
        expect(JSON.stringify(a.events)).toContain("Still running in the background (process 40001)");
        const w = await a.nextWake();
        expect(w.provider).toBe("codex");
        expect(w.label).toBe("Background command finished: sleep 1; echo bg 1");
        expect(await a.adopt(w)).toBe("done");
        expect(a.task("exec-turn-1-1")?.status).toBe("done");
        const told = turnTexts()[1]!;
        expect(told).toContain("(process 40001) has finished with exit code 0");
        expect(told).toContain("bg 1 done");
        // The wake turn's answer is the session's.
        expect(JSON.stringify(a.session.messages)).toContain("Running it.\\n\\nFinished.");
        expect(pids()).toHaveLength(1);
    });

    test("a command that goes on past its turn has stopped only when Codex's list can be read and doesn't have it", async () => {
        Object.assign(process.env, { FAKE_CODEX_SCENARIOS: "bg,cmd", FAKE_BG_MS: "never" });
        for (const [list, status] of [["{}", "running"], ['{"data":[{"processId":true}]}', "running"], ['{"data":[]}', "stopped"]] as const) {
            process.env.FAKE_TERMINALS_LIST = list;
            const a = await makeAgent();
            expect(await a.run("start the build")).toBe("done");
            expect(calls("thread/backgroundTerminals/list").length).toBeGreaterThan(0);
            await Bun.sleep(1300);
            expect(a.task("exec-turn-1-1")?.status).toBe(status);
        }
    });

    // Codex 0.167 gives a command it asked about first no process id, and runs it on past its turn (measured with the
    // real CLI on macOS and Linux): only its list of what it's running names it.
    test("a command Codex asked about first, its turn stopped at once: named from Codex's list, and ended with the turn", async () => {
        Object.assign(process.env, { FAKE_SCENARIO: "hang", FAKE_HANG_ASK: "1", FAKE_HANG_MS: "20000" });
        const a = await makeAgent({ mode: "default", ask: async () => ({ allow: true }) as any });
        const stop = new AbortController();
        const running = a.run("go", stop.signal);
        // Usually before Cavvy has asked by itself: then it's the stop that asks.
        await until(() => logLines().some((l) => l.terminalStarted), "the command to start");
        stop.abort();
        expect(await running).toBe("aborted");
        expect(calls("thread/backgroundTerminals/list")[0]).toEqual({ threadId: "thr-new" });
        // The user's stop ends what the turn was running: nothing of it is left going, or listed.
        await until(() => calls("thread/backgroundTerminals/terminate").length > 0, "the command to be ended");
        expect(calls("thread/backgroundTerminals/terminate")).toEqual([{ threadId: "thr-new", processId: "40001" }]);
        expect(logLines().some((l) => l.terminated === "40001")).toBe(true);
        expect(JSON.stringify(a.events)).toContain("Interrupted by user");
        expect(JSON.stringify(a.events)).not.toContain("Still running in the background");
        // And nothing starts a turn for its end.
        await Bun.sleep(300);
        expect([a.task("hang-turn-1"), a.wakes]).toEqual([undefined, []]);
    });

    for (const answer of ["refuse-once", "unsaid"]) test(`a stopped turn's command that Codex won't end (${answer}) is a background task after all: listed, stoppable, and its end is no news`, async () => {
        Object.assign(process.env, { FAKE_SCENARIO: "hang", FAKE_HANG_ASK: "1", FAKE_HANG_MS: "20000", FAKE_TERMINATE_LATE: answer });
        const a = await makeAgent({ mode: "default", ask: async () => ({ allow: true }) as any });
        const stop = new AbortController();
        const running = a.run("go", stop.signal);
        await until(() => logLines().some((l) => l.terminalStarted), "the command to start");
        stop.abort();
        expect(await running).toBe("aborted");
        await until(() => a.task("hang-turn-1") !== undefined, "it to be listed");
        expect(a.task("hang-turn-1")).toMatchObject({ provider: "codex", kind: "shell", status: "running", stoppable: true, label: "sleep 60" });
        expect(await a.agent.stopBackground(["hang-turn-1"])).toEqual({ "hang-turn-1": "stopped" });
        expect(a.task("hang-turn-1")?.status).toBe("stopped");
        await Bun.sleep(300);
        expect(a.wakes).toEqual([]);
    });

    test("a stopped turn's command that Codex won't end and that then finishes by itself starts nothing: the user had stopped", async () => {
        Object.assign(process.env, { FAKE_SCENARIO: "hang", FAKE_HANG_ASK: "1", FAKE_HANG_MS: "20000", FAKE_TERMINATE_LATE: "refuse-then-ends" });
        const a = await makeAgent({ mode: "default", ask: async () => ({ allow: true }) as any });
        const stop = new AbortController();
        const running = a.run("go", stop.signal);
        await until(() => logLines().some((l) => l.terminalStarted), "the command to start");
        stop.abort();
        expect(await running).toBe("aborted");
        await until(() => a.task("hang-turn-1")?.status === "done", "its own end");
        await Bun.sleep(300);
        expect(a.wakes).toEqual([]);
    });

    test("a command Codex asked about first, still running when its turn ends by itself: a background task, as one with a process id is", async () => {
        Object.assign(process.env, { FAKE_SCENARIO: "hang", FAKE_HANG_ASK: "1", FAKE_HANG_MS: "700" });
        const a = await makeAgent({ mode: "default", ask: async () => ({ allow: true }) as any });
        expect(await a.run("go")).toBe("done");
        expect(a.task("hang-turn-1")).toMatchObject({ kind: "shell", status: "running", stoppable: true });
        expect(JSON.stringify(a.events)).toContain("Still running in the background (process 40001)");
        expect(await a.agent.stopBackground()).toEqual({ "hang-turn-1": "stopped" });
    });

    test("a stopped turn's command that Codex doesn't list ends with the turn, as before", async () => {
        Object.assign(process.env, { FAKE_SCENARIO: "hang", FAKE_HANG_ASK: "1", FAKE_HANG_MS: "20000", FAKE_HANG_START_MS: "5000" });
        const a = await makeAgent({ mode: "default", ask: async () => ({ allow: true }) as any });
        const stop = new AbortController();
        const running = a.run("go", stop.signal);
        await until(() => calls("thread/backgroundTerminals/list").length > 0, "Cavvy to ask what's running");
        stop.abort();
        expect(await running).toBe("aborted");
        expect(a.task("hang-turn-1")).toBeUndefined();
        expect(JSON.stringify(a.events)).toContain("Interrupted by user");
    });

    test("a command that starts only after its turn was stopped is ended: it was said to be interrupted", async () => {
        Object.assign(process.env, { FAKE_SCENARIO: "hang", FAKE_HANG_ASK: "1", FAKE_HANG_MS: "20000", FAKE_HANG_START_MS: "5000", FAKE_HANG_LATE: "100" });
        const a = await makeAgent({ mode: "default", ask: async () => ({ allow: true }) as any });
        const stop = new AbortController();
        const running = a.run("go", stop.signal);
        await until(() => calls("thread/backgroundTerminals/list").length > 0, "Cavvy to ask what's running");
        stop.abort();
        expect(await running).toBe("aborted");
        expect(JSON.stringify(a.events)).toContain("Interrupted by user");
        await until(() => logLines().some((l) => l.terminalStarted), "the command to start late");
        await until(() => calls("thread/backgroundTerminals/terminate").length > 0, "it to be ended");
        expect(calls("thread/backgroundTerminals/terminate")).toEqual([{ threadId: "thr-new", processId: "40001" }]);
        // Nothing is listed, and no turn starts for its end.
        expect(a.task("hang-turn-1")).toBeUndefined();
        await Bun.sleep(300);
        expect(a.wakes).toEqual([]);
        process.env.FAKE_SCENARIO = "cmd";
        for (const k of ["FAKE_HANG_ASK", "FAKE_HANG_MS", "FAKE_HANG_START_MS", "FAKE_HANG_LATE"]) delete process.env[k];
        expect(await a.run("next")).toBe("done");
    });

    test("codex.wakeOnBackgroundCommand false: no turn starts for it; Codex hears with the next prompt", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "100";
        const a = await makeAgent({ settings: { codex: { wakeOnBackgroundCommand: false } } });
        expect(await a.run("start it")).toBe("done");
        await until(() => a.task("exec-turn-1-1")?.status === "done", "the command's end");
        await Bun.sleep(300);
        expect(a.wakes).toEqual([]);
        expect(calls("turn/start")).toHaveLength(1);
        expect(await a.run("what happened?")).toBe("done");
        expect(turnTexts()[1]).toMatch(/has finished with exit code 0[\s\S]*what happened\?/);
    });

    test("two commands ending together: one turn tells Codex of both", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_COUNT = "2";
        process.env.FAKE_BG_MS = "300";
        // A few milliseconds apart, as two ends are.
        process.env.FAKE_BG_STAGGER_MS = "20";
        const a = await makeAgent();
        expect(await a.run("start both")).toBe("done");
        const w = await a.nextWake();
        expect(w.label).toBe("2 background commands finished");
        expect(await a.adopt(w)).toBe("done");
        await Bun.sleep(300);
        expect(a.wakes).toEqual([]);
        expect(calls("turn/start")).toHaveLength(2);
        expect(turnTexts()[1]).toContain("(process 40001) has finished");
        expect(turnTexts()[1]).toContain("(process 40002) has finished");
    });

    test("stop one, then all: thread/backgroundTerminals/terminate; no turn starts for them, and Codex hears with the next prompt", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_COUNT = "2";
        process.env.FAKE_BG_MS = "never";
        const a = await makeAgent();
        expect(await a.run("start both")).toBe("done");
        expect(await a.agent.stopBackground(["exec-turn-1-1"])).toEqual({ "exec-turn-1-1": "stopped" });
        expect(calls("thread/backgroundTerminals/terminate")).toEqual([{ threadId: "thr-new", processId: "40001" }]);
        expect(a.task("exec-turn-1-1")?.status).toBe("stopped");
        expect(a.task("exec-turn-1-2")?.status).toBe("running");
        expect(await a.agent.stopBackground()).toEqual({ "exec-turn-1-2": "stopped" });
        expect(a.task("exec-turn-1-2")?.status).toBe("stopped");
        await Bun.sleep(300);
        expect(a.wakes).toEqual([]);
        expect(calls("turn/start")).toHaveLength(1);
        expect(await a.run("next")).toBe("done");
        expect(turnTexts()[1]).toContain("The user stopped the background command `sleep 1; echo bg 1` (process 40001).");
        expect(turnTexts()[1]).toContain("(process 40002).");
        expect(pids()).toHaveLength(1);
    });

    test("a stop racing the command's own end: it ended by itself (done), the stop says so (ended), and no turn starts for it", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        process.env.FAKE_TERMINATE_LATE = "1";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        // Not terminated: it had ended by itself (BackgroundStop "ended").
        expect(await a.agent.stopBackground(["exec-turn-1-1"])).toEqual({ "exec-turn-1-1": "ended" });
        expect(a.task("exec-turn-1-1")?.status).toBe("done");
        await Bun.sleep(300);
        expect(a.wakes).toEqual([]);
        expect(await a.run("next")).toBe("done");
        expect(turnTexts()[1]).toContain("has finished with exit code 0. The end of its output:\nfinished first");
    });

    test("a sub-agent still working when its turn ends is a background task; a stop interrupts its thread's turn", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bgagent,cmd";
        process.env.FAKE_BG_MS = "never";
        const a = await makeAgent();
        expect(await a.run("watch the build")).toBe("done");
        expect(a.task("thr-bg-1")).toMatchObject({ provider: "codex", kind: "agent", status: "running", stoppable: true });
        const began = a.task("thr-bg-1")!.startedAt;
        await Bun.sleep(5);
        expect(await a.agent.stopBackground(["thr-bg-1"])).toEqual({ "thr-bg-1": "stopped" });
        expect(calls("turn/interrupt")).toEqual([{ threadId: "thr-bg-1", turnId: "turn-bg-1" }]);
        expect(a.task("thr-bg-1")?.status).toBe("stopped");
        // It began when it did, however it ended: what ran past a turn's end is told by that (SessionBackground.ranAfter).
        expect(a.task("thr-bg-1")!.startedAt).toBe(began);
        expect(pids()).toHaveLength(1);
    });
});

describe("final review, blocker 2: a prompt Codex's own turn takes keeps its images", () => {
    test("refused because Codex started a turn of its own: the words and the image go into that turn", async () => {
        process.env.FAKE_REFUSE_TURN_START_AT = "2";
        const a = await makeAgent();
        expect(await a.run("one")).toBe("done");
        fakeEnv.write();
        const r = await a.agent.run([{ type: "text", text: "match this mockup" }, { type: "image", mediaType: "image/png", data: "iVBORw0KGgo=" }], { signal: new AbortController().signal });
        expect(r).toBe("done");
        // Refused (it carried the image), then steered into Codex's own turn: that steer has the image too.
        const steer = calls("turn/steer").find((p) => p.expectedTurnId === "turn-2");
        expect(steer?.input).toContainEqual(expect.objectContaining({ type: "text", text: "match this mockup" }));
        expect(steer?.input).toContainEqual({ type: "image", url: "data:image/png;base64,iVBORw0KGgo=" });
    });
});

describe("#310: a sub-agent's prompt is its own, not the turn's that started it", () => {
    /** The host's prompts: a sub-agent's answered when the test says, the turn's own approved at once. */
    function prompts() {
        const asked: { req: PermissionRequest; answer: (r: PermissionResponse) => void }[] = [];
        const ask = (req: PermissionRequest) => (req.agentLabel ? new Promise<PermissionResponse>((answer) => asked.push({ req, answer })) : Promise.resolve({ allow: true }));
        return { asked, ask };
    }

    test("asked once its turn is over, it outlives later turns and their Esc; the answer reaches Codex", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bgagent,cmd,hang";
        process.env.FAKE_BG_MS = "never";
        process.env.FAKE_CHILD_ASK = "1";
        const p = prompts();
        const a = await makeAgent({ mode: "default", ask: p.ask });
        expect(await a.run("spawn a sub-agent and end the turn")).toBe("done");
        await until(() => p.asked.length === 1, "the sub-agent's prompt");
        const [asked] = p.asked;
        expect(asked!.req).toMatchObject({ background: true, agentLabel: expect.any(String) });
        expect(asked!.req.signal?.aborted).toBe(false);
        // Another turn ends, and one is stopped with Esc: the prompt stays, and Codex hasn't had an answer.
        expect(await a.run("reply TWO")).toBe("done");
        const stop = new AbortController();
        const hanging = a.run("go", stop.signal);
        await until(() => calls("turn/start").length === 3, "the third turn");
        await Bun.sleep(50);
        stop.abort();
        expect(await hanging).toBe("aborted");
        await Bun.sleep(50);
        expect(asked!.req.signal?.aborted).toBe(false);
        expect(logLines().some((l) => l.childAsked)).toBe(false);
        expect(calls("turn/interrupt").map((c) => c.threadId)).toEqual(["thr-new"]);
        asked!.answer({ allow: true });
        await until(() => logLines().some((l) => l.childAsked), "Codex to have the answer");
        expect(logLines().find((l) => l.childAsked)?.childAsked).toEqual({ thread: "thr-bg-1", decision: "accept" });
    });

    test("Esc of the turn that runs the sub-agent stops it, and withdraws its prompt", async () => {
        process.env.FAKE_SCENARIO = "bgagent";
        process.env.FAKE_AGENT_PARENT = "hang";
        process.env.FAKE_BG_MS = "never";
        process.env.FAKE_CHILD_ASK = "1";
        const p = prompts();
        const a = await makeAgent({ mode: "default", ask: p.ask });
        const stop = new AbortController();
        const running = a.run("spawn a sub-agent", stop.signal);
        await until(() => p.asked.length === 1, "the sub-agent's prompt");
        expect(p.asked[0]!.req.signal?.aborted).toBe(false);
        stop.abort();
        expect(await running).toBe("aborted");
        await until(() => p.asked[0]!.req.signal?.aborted === true, "the prompt withdrawn");
        expect(calls("turn/interrupt")).toContainEqual({ threadId: "thr-bg-1", turnId: "turn-bg-1" });
    });
});

describe("Esc interrupts the turn, never the app-server or its background work", () => {
    for (const phase of ["stream", "tool"] as const)
        test(`while Codex is ${phase === "stream" ? "streaming its answer" : "running a command"}`, async () => {
            process.env.FAKE_SCENARIO = "hang";
            process.env.FAKE_HANG_PHASE = phase;
            const a = await makeAgent();
            const stop = new AbortController();
            const running = a.run("go", stop.signal);
            await until(() => calls("turn/start").length === 1 && (phase === "tool" ? JSON.stringify(a.events).includes("sleep 60") : a.events.some((e) => e.type === "text")), "the turn to be under way");
            stop.abort();
            expect(await running).toBe("aborted");
            expect(calls("turn/interrupt")).toEqual([{ threadId: "thr-new", turnId: "turn-1" }]);
            expect(logLines().find((l) => l.hangEnded)?.hangEnded).toEqual({ turnId: "turn-1", interrupted: true });
            const [pid] = pids();
            expect(alive(pid!)).toBe(true);
            process.env.FAKE_SCENARIO = "cmd";
            expect(await a.run("again")).toBe("done");
            expect(pids()).toEqual([pid!]);
            expect(calls("thread/resume")).toEqual([]);
        });

    test("with a background command and a sub-agent working: the turn and the sub-agent's turn stop, the command goes on", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,bgagent";
        process.env.FAKE_BG_MS = "never";
        process.env.FAKE_AGENT_PARENT = "hang";
        const a = await makeAgent();
        expect(await a.run("start the build")).toBe("done");
        const stop = new AbortController();
        const running = a.run("watch it", stop.signal);
        await until(() => logLines().some((l) => l.childStarted), "the sub-agent");
        await Bun.sleep(50);
        stop.abort();
        expect(await running).toBe("aborted");
        expect(calls("turn/interrupt")).toEqual([
            { threadId: "thr-bg-2", turnId: "turn-bg-2" },
            { threadId: "thr-new", turnId: "turn-2" },
        ]);
        expect(logLines().find((l) => l.childEnded)?.childEnded).toEqual({ thread: "thr-bg-2", status: "interrupted" });
        expect(calls("thread/backgroundTerminals/terminate")).toEqual([]);
        expect(a.task("exec-turn-1-1")?.status).toBe("running");
        expect(alive(pids()[0]!)).toBe(true);
        expect(await a.agent.stopBackground(["exec-turn-1-1"])).toEqual({ "exec-turn-1-1": "stopped" });
    });

    test("in a wake turn: it stops, and the app-server stays", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,hang,cmd";
        process.env.FAKE_BG_MS = "100";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const w = await a.nextWake();
        const stop = new AbortController();
        const running = a.adopt(w, stop.signal);
        await until(() => JSON.stringify(a.events).includes("sleep 60"), "the wake turn's command");
        stop.abort();
        expect(await running).toBe("aborted");
        expect(calls("turn/interrupt")).toEqual([{ threadId: "thr-new", turnId: "turn-2" }]);
        expect(alive(pids()[0]!)).toBe(true);
        expect(await a.run("again")).toBe("done");
        expect(pids()).toHaveLength(1);
    });

    test("in a turn Codex started for its goal: it stops, the goal pauses, and no more of its turns start", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "cmd,hang";
        process.env.FAKE_GOAL_TURNS = "5";
        const a = await makeAgent();
        expect(await a.run("/goal the docs build")).toBe("done");
        const w = await a.nextWake();
        expect(w.label).toBe("Codex went on with the goal: the docs build");
        const stop = new AbortController();
        const running = a.adopt(w, stop.signal);
        await until(() => JSON.stringify(a.events).includes("sleep 60"), "the goal's turn");
        stop.abort();
        expect(await running).toBe("aborted");
        expect(calls("turn/interrupt")).toEqual([{ threadId: "thr-new", turnId: "turn-2" }]);
        // (The /goal itself set it paused, then active once its turn had started.)
        const afterStop = () => received().slice(received().findIndex((m) => m.method === "turn/start") + 1);
        await until(() => afterStop().some((m) => m.method === "thread/goal/set" && m.params.status === "paused"), "the goal's pause");
        await Bun.sleep(300);
        expect(calls("turn/start")).toHaveLength(1);
        expect(logLines().filter((l) => l.hangEnded)).toHaveLength(1);
        expect(a.wakes).toEqual([]);
        expect(alive(pids()[0]!)).toBe(true);
    });

    test("while idle, or as a prompt starts: nothing is interrupted, and the background command goes on", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const stop = new AbortController();
        stop.abort();
        expect(await a.run("never sent", stop.signal)).toBe("aborted");
        expect(calls("turn/interrupt")).toEqual([]);
        expect(calls("turn/start")).toHaveLength(1);
        expect(a.task("exec-turn-1-1")?.status).toBe("running");
        expect(await a.run("next")).toBe("done");
        expect(a.task("exec-turn-1-1")?.status).toBe("running");
        expect(pids()).toHaveLength(1);
        expect(alive(pids()[0]!)).toBe(true);
        expect(await a.agent.stopBackground()).toEqual({ "exec-turn-1-1": "stopped" });
    });
});

describe("the app-server goes away", () => {
    test("a crash mid-turn ends the turn with an error; the next turn resumes the thread on a new app-server", async () => {
        process.env.FAKE_SCENARIO = "hang";
        const a = await makeAgent();
        const running = a.run("go");
        await until(() => JSON.stringify(a.events).includes("sleep 60"), "the command");
        writeFileSync(CRASH, "");
        expect(await running).toBe("error");
        process.env.FAKE_SCENARIO = "cmd";
        expect(await a.run("again")).toBe("done");
        expect(pids()).toHaveLength(2);
        expect(calls("thread/resume").map((p) => p.threadId)).toEqual(["thr-new"]);
        expect(calls("thread/start")).toHaveLength(1);
        expect(a.session.backends.get("codex")?.id).toBe("thr-new");
    });

    test("a crash while idle: its background command is reported stopped, and Codex hears so with the next prompt (resumed)", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const [pid] = pids();
        writeFileSync(CRASH, "");
        await until(() => a.task("exec-turn-1-1")?.status === "stopped", "the task's end");
        expect(a.task("exec-turn-1-1")?.withProcess).toBe(true);
        expect(alive(pid!)).toBe(false);
        expect(a.wakes).toEqual([]);
        expect(await a.run("is it done?")).toBe("done");
        expect(calls("thread/resume").map((p) => p.threadId)).toEqual(["thr-new"]);
        expect(turnTexts()[1]).toMatch(/background command `sleep 1; echo bg 1` \(exec-turn-1-1\) stopped when Codex's app-server stopped[\s\S]*is it done\?/);
    });

    test("Cavvy quits with a background command running: the log keeps it running, and the reopened session tells Codex it stopped", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        const session = Session.create(cwd, {});
        const a = await makeAgent({ session });
        expect(await a.run("start it")).toBe("done");
        const [pid] = pids();
        expect(session.backgroundTasks.get("exec-turn-1-1")?.status).toBe("running");
        // Quitting: the agent is let go (its app-server stops), and what the app-server's end reports no longer
        // reaches the session (its agent is disposed): the log keeps the command running.
        agents.splice(agents.indexOf(a.agent), 1);
        await a.agent.dispose(500);
        await until(() => !alive(pid!), "the app-server to stop");
        expect(session.backgroundTasks.get("exec-turn-1-1")?.status).toBe("running");
        session.release();

        const reopened = Session.load(session.path);
        const b = await makeAgent({ session: reopened });
        expect(b.background.shown().map((t) => [t.id, t.status, t.lost])).toEqual([["exec-turn-1-1", "stopped", true]]);
        expect(await b.run("where were we?")).toBe("done");
        expect(pids()).toHaveLength(2);
        expect(calls("thread/resume").map((p) => p.threadId)).toEqual(["thr-new"]);
        expect(turnTexts()[1]).toContain("These background tasks stopped when Cavvy quit: background command: sleep 1; echo bg 1 (exec-turn-1-1).");
        reopened.release();
    });

    test("released while the session goes on (a sub-agent's run over, say): its background command is reported stopped with the app-server", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const [pid] = pids();
        expect(a.task("exec-turn-1-1")?.status).toBe("running");
        await a.agent.releaseBackends();
        expect(alive(pid!)).toBe(false);
        await until(() => a.task("exec-turn-1-1")?.status === "stopped", "the task's end");
        expect(a.task("exec-turn-1-1")?.withProcess).toBe(true);
        expect(a.wakes).toEqual([]);
    });

    test("an agent that switched to another model's client still lets the Codex app-server it used go when it's disposed", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const [pid] = pids();
        // Another provider now: Codex's client is no longer the agent's, but its app-server still runs the command.
        a.agent.setModel({ provider: "openai", id: "gpt-x" } as any, {} as any);
        expect(alive(pid!)).toBe(true);
        agents.splice(agents.indexOf(a.agent), 1);
        await a.agent.dispose(500);
        await until(() => !alive(pid!), "the app-server to stop");
    });
});

describe("the account changes during background work", () => {
    /** Existing-folder accounts: each keeps a history of its own, so neither can resume the other's threads. */
    function accounts(ids: string[]) {
        const list = ids.map((id) => {
            const folder = join(iso.home, "accounts", "codex", id);
            mkdirSync(folder, { recursive: true });
            return { id, name: id, folder, managed: false };
        });
        registry.saveAgentConfig("codex", { path: codexBin, accounts: list });
        return list;
    }

    test("another account: a new app-server and thread (its CODEX_HOME), and the background command is reported stopped", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        const [personal, work] = accounts(["personal", "work"]);
        const a = await makeAgent();
        a.session.setAccount("codex", "personal");
        expect(await a.run("start it")).toBe("done");
        const [pid] = pids();
        // (The new app-server's first turn is a plain one.)
        process.env.FAKE_CODEX_SCENARIOS = "cmd";
        a.session.setAccount("codex", "work");
        expect(await a.run("now on work")).toBe("done");
        expect(a.task("exec-turn-1-1")?.status).toBe("stopped");
        expect(a.notices()).toContain("Codex starts a new thread for this session, so its background task stopped.");
        expect(alive(pid!)).toBe(false);
        const homes = logLines().flatMap((l) => (l.argv ? [l.codexHome] : []));
        expect(homes.map((h: string) => realpathSync(h))).toEqual([realpathSync(personal!.folder), realpathSync(work!.folder)]);
        expect(calls("thread/start")).toHaveLength(2);
    });

    test("another account sharing the history (Cavvy-made): the same thread, resumed on a new app-server signed in as it; the old one and its background work stop, and the user is told (#377)", async () => {
        const { addAccount } = await import("../src/providers/accounts");
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        process.env.FAKE_TRANSCRIPTS = "1";
        const work = addAccount("codex", { id: "shared-work", name: "Work" });
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const [pid] = pids();
        const thread = a.session.backends.get("codex")!.id;
        process.env.FAKE_CODEX_SCENARIOS = "cmd";
        a.session.setAccount("codex", work.id);
        expect(a.session.backends.get("codex")?.id).toBe(thread);
        expect(await a.run("now on work")).toBe("done");
        // Never the app-server signed in as Default, though its background work would hold a restart back.
        expect(alive(pid!)).toBe(false);
        expect(a.task("exec-turn-1-1")?.status).toBe("stopped");
        expect(a.notices()).toContain("Codex was restarted for the account change, so its background task stopped.");
        const homes = logLines().flatMap((l) => (l.argv ? [l.codexHome] : []));
        expect(homes.map((h: string) => realpathSync(h))).toEqual([realpathSync(process.env.CODEX_HOME!), realpathSync(work.folder)]);
        expect(calls("thread/start")).toHaveLength(1);
        expect(calls("thread/resume").map((p) => p.threadId)).toEqual([thread]);
        expect(turnTexts().at(-1)).not.toContain("conversation-so-far");
    });

    test("a wake from the earlier account's app-server isn't taken over after a switch: refused before anything is bound, so a waiting message goes with the next turn (#377)", async () => {
        const { addAccount } = await import("../src/providers/accounts");
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "100";
        const work = addAccount("codex", { id: "wake-work", name: "Work" });
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        a.session.setAccount("codex", work.id);
        const w = await a.nextWake();
        a.queue.push("also check the logs");
        expect(await a.adopt(w)).toBe("error");
        expect(a.queue).toEqual(["also check the logs"]);
        expect(calls("turn/steer")).toHaveLength(0);
        expect(await a.run("now on work")).toBe("done");
        const homes = logLines().flatMap((l) => (l.argv ? [l.codexHome] : []));
        expect(realpathSync(homes.at(-1))).toBe(realpathSync(work.folder));
    });

    test("a session to be forked, switched to an account sharing its history: the new account's app-server forks it, not the idle earlier one in place (#377)", async () => {
        const { addAccount } = await import("../src/providers/accounts");
        process.env.FAKE_CODEX_SCENARIOS = "cmd";
        const work = addAccount("codex", { id: "fork-work-live", name: "Work" });
        const a = await makeAgent();
        expect(await a.run("before the fork")).toBe("done");
        const [pid] = pids();
        const thread = a.session.backends.get("codex")!.id;
        a.session.markBackendForked("codex");
        a.session.setAccount("codex", work.id);
        expect(await a.run("on work")).toBe("done");
        expect(alive(pid!)).toBe(false);
        const homes = logLines().flatMap((l) => (l.argv ? [l.codexHome] : []));
        expect(homes.map((h: string) => realpathSync(h))).toEqual([realpathSync(process.env.CODEX_HOME!), realpathSync(work.folder)]);
        expect(calls("thread/fork").map((p) => p.threadId)).toEqual([thread]);
        // Forked by the new app-server as it started (not by the earlier one, then resumed).
        const lines = logLines();
        const second = lines.findIndex((l, i) => l.argv && i > lines.findIndex((x) => x.argv));
        expect(lines.findIndex((l) => l.received?.method === "thread/fork")).toBeGreaterThan(second);
        expect(calls("thread/resume")).toHaveLength(0);
        expect(a.session.backends.get("codex")?.id).not.toBe(thread);
    });

    test("another account added while it's idle restarts nothing: the next turn goes to the same app-server, its background work going on (#375)", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        accounts(["personal"]);
        const a = await makeAgent();
        a.session.setAccount("codex", "personal");
        expect(await a.run("start it")).toBe("done");
        const [pid] = pids();
        process.env.FAKE_CODEX_SCENARIOS = "cmd";
        accounts(["personal", "work"]);
        await Bun.sleep(600);
        expect(await a.run("next")).toBe("done");
        expect(alive(pid!)).toBe(true);
        expect(pids()).toHaveLength(1);
        expect(a.notices().join("\n")).not.toContain("restarted");
        expect(a.task("exec-turn-1-1")?.status).toBe("running");
        expect(calls("thread/resume")).toHaveLength(0);
    });
});

describe("wakes meet the user", () => {
    test("steering a wake turn: the message goes into it (turn/steer)", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,hang";
        process.env.FAKE_BG_MS = "100";
        process.env.FAKE_HANG_MS = "1500";
        process.env.FAKE_STEER_WAKES = "1";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const w = await a.nextWake();
        const running = a.adopt(w);
        await until(() => JSON.stringify(a.events).includes("sleep 60"), "the wake turn's command");
        a.queue.push("also check the logs");
        a.agent.queueChanged();
        await until(() => calls("turn/steer").length > 0, "the steer");
        expect(calls("turn/steer").map((p) => [p.expectedTurnId, p.input[0].text])).toEqual([["turn-2", "also check the logs"]]);
        expect(await running).toBe("done");
        expect(logLines().find((l) => l.hangSteered)?.hangSteered).toEqual(["also check the logs"]);
    });

    test("a prompt sent as a wake turn starts (before it's adopted): it goes into that turn, and nothing is lost", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,hang,cmd";
        process.env.FAKE_BG_MS = "100";
        process.env.FAKE_HANG_MS = "800";
        process.env.FAKE_STEER_WAKES = "1";
        process.env.FAKE_ONE_TURN = "1";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const w = await a.nextWake();
        await until(() => JSON.stringify(a.events).includes("sleep 60") || logLines().some((l) => l.received?.method === "turn/start" && l.received.params.input?.[0]?.text?.includes("has finished")), "the wake turn");
        expect(await a.run("what's the status?")).toBe("done");
        expect(a.notices()).toContain("Codex was already in a turn of its own, so your message went into that turn: its answer shows there.");
        expect(await a.adopt(w)).toBe("done");
        expect(logLines().find((l) => l.hangSteered)?.hangSteered.join("\n")).toContain("what's the status?");
    });

    test("a command ending while the user's turn runs: Codex hears in that turn (turn/steer), and no wake starts", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,hang";
        process.env.FAKE_BG_MS = "400";
        process.env.FAKE_HANG_MS = "1200";
        process.env.FAKE_STEER_WAKES = "1";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        expect(await a.run("meanwhile")).toBe("done");
        expect(logLines().find((l) => l.hangSteered)?.hangSteered.join("\n")).toContain("(process 40001) has finished");
        await Bun.sleep(200);
        expect(a.wakes).toEqual([]);
        expect(calls("turn/start")).toHaveLength(2);
    });
});

describe("forks, rewinds and compactions across a wake", () => {
    test("compaction while a command runs: on the same app-server; its end then wakes the session as before", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "1000";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        expect(await a.agent.context.compact({ auto: false, signal: new AbortController().signal })).toBe(true);
        expect(calls("thread/compact/start")).toHaveLength(1);
        expect(a.task("exec-turn-1-1")?.status).toBe("running");
        const w = await a.nextWake();
        expect(await a.adopt(w)).toBe("done");
        expect(a.task("exec-turn-1-1")?.status).toBe("done");
        expect(pids()).toHaveLength(1);
    });

    test("a rewind while a command runs: a new thread on a new app-server; the old one's command neither wakes nor reaches it", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "600";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        a.session.rewind(0);
        process.env.FAKE_CODEX_SCENARIOS = "cmd";
        expect(await a.run("start over")).toBe("done");
        expect(a.notices()).toContain("Codex starts a new thread for this session, so its background task stopped.");
        expect(calls("thread/start")).toHaveLength(2);
        expect(pids()).toHaveLength(2);
        await Bun.sleep(800);
        expect(a.wakes).toEqual([]);
        expect(a.task("exec-turn-1-1")?.status).toBe("stopped");
    });

    test("a compaction that forks the thread first keeps it to the mode of the last turn, not the one it was opened in", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "10000";
        const session = Session.create(cwd, {});
        const a = await makeAgent({ session, mode: "default" });
        expect(await a.run("start it")).toBe("done");
        expect(calls("thread/start")[0]).toMatchObject({ approvalPolicy: "untrusted", sandbox: "danger-full-access" });
        a.switchMode("plan");
        await a.run("plan it");
        const fork = forkSession(session, { cut: session.messages.length });
        try {
            await a.agent.context.compact({ auto: false, signal: new AbortController().signal });
            expect(calls("thread/fork")[0]).toMatchObject({ approvalPolicy: "untrusted", sandbox: "read-only" });
        } finally {
            fork.release();
            session.release();
        }
    });

    test("a temporary fork failure leaves the original app-server and its background command available", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "10000";
        const session = Session.create(cwd, {});
        const a = await makeAgent({ session });
        expect(await a.run("start it")).toBe("done");
        const fork = forkSession(session, { cut: session.messages.length });
        try {
            process.env.FAKE_THREAD_ERROR = "temporarily busy";
            expect(await a.run("not yet sent")).toBe("error");
            expect(calls("thread/fork")).toHaveLength(1);
            expect(calls("turn/start")).toHaveLength(1);
            expect(a.task("exec-turn-1-1")?.status).toBe("running");
            delete process.env.FAKE_THREAD_ERROR;
            expect(await a.run("continue")).toBe("done");
            expect(calls("thread/fork").map((p) => p.threadId)).toEqual(["thr-new", "thr-new"]);
            expect(calls("turn/start")[1].threadId).toStartWith("thr-fork-");
            expect(turnTexts().at(-1)).toContain("not yet sent");
            expect(pids()).toHaveLength(1);
        } finally {
            fork.release();
            session.release();
        }
    });

    test("the original of a fork goes on in a copy of its thread on the same app-server; the command's end wakes it there", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd,cmd";
        process.env.FAKE_BG_MS = "800";
        const session = Session.create(cwd, {});
        const a = await makeAgent({ session });
        expect(await a.run("start it")).toBe("done");
        const fork = forkSession(session, { cut: session.messages.length });
        expect(await a.run("go on here")).toBe("done");
        const forked = calls("thread/fork");
        expect(forked.map((p) => p.threadId)).toEqual(["thr-new"]);
        const copy = calls("turn/start")[1].threadId;
        expect(copy).toStartWith("thr-fork-");
        expect(a.task("exec-turn-1-1")?.status).toBe("running");
        const w = await a.nextWake();
        expect(await a.adopt(w)).toBe("done");
        expect(calls("turn/start")[2].threadId).toBe(copy);
        expect(pids()).toHaveLength(1);
        fork.release();
        session.release();
    });
});

describe("review round 1 (#293)", () => {
    test("Esc while a steer sent as the turn ended is unanswered, and Codex refuses it: the message reaches Codex with the next prompt", async () => {
        process.env.FAKE_SCENARIO = "hang";
        process.env.FAKE_HANG_MS = "300";
        process.env.FAKE_STEER_DELAY_MS = "800";
        process.env.FAKE_STEER_FAIL = "1";
        const a = await makeAgent();
        const esc = new AbortController();
        const running = a.run("go", esc.signal);
        await until(() => JSON.stringify(a.events).includes("sleep 60"), "the command");
        a.queue.push("and check the logs");
        a.agent.queueChanged();
        await until(() => calls("turn/steer").length > 0, "the steer");
        await until(() => logLines().some((l) => l.hangEnded), "the turn's end");
        await Bun.sleep(100);
        esc.abort();
        expect(await running).toBe("aborted");
        for (const k of ["FAKE_STEER_DELAY_MS", "FAKE_STEER_FAIL", "FAKE_HANG_MS"]) delete process.env[k];
        process.env.FAKE_SCENARIO = "cmd";
        expect(await a.run("next")).toBe("done");
        expect(turnTexts().at(-1)).toContain("and check the logs");
    });

    test("live sessions turned off with an app-server running: it goes (its background command reported stopped with it) before the per-turn app-server runs", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const [pid] = pids();
        a.settings.agentCli = { liveSessions: false };
        expect(await a.run("again")).toBe("done");
        expect(alive(pid!)).toBe(false);
        expect(a.task("exec-turn-1-1")?.status).toBe("stopped");
        expect(a.task("exec-turn-1-1")?.withProcess).toBe(true);
        expect(a.notices().join("\n")).toContain("background task");
    });

    test("CAVVY_DEBUG: a wake's label (a command, perhaps with a credential in it) isn't logged", async () => {
        const file = join(bin, "live-cli.log");
        rmSync(file, { force: true });
        process.env.CAVVY_DEBUG = "1";
        process.env.CAVVY_DEBUG_FILE = file;
        try {
            process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
            process.env.FAKE_BG_MS = "100";
            process.env.FAKE_BG_COMMAND = "curl -u alice:private-password https://example.invalid";
            const a = await makeAgent();
            expect(await a.run("start it")).toBe("done");
            await a.nextWake();
            await until(() => existsSync(file) && readFileSync(file, "utf-8").includes('"what":"wake"'), "the wake's line");
            expect(readFileSync(file, "utf-8")).not.toContain("private-password");
        } finally {
            delete process.env.CAVVY_DEBUG;
            delete process.env.CAVVY_DEBUG_FILE;
        }
    });

    test("a finished command's note (no wake for it) survives the app-server's crash: Codex hears with the next prompt", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "100";
        const a = await makeAgent({ settings: { codex: { wakeOnBackgroundCommand: false } } });
        expect(await a.run("start it")).toBe("done");
        await until(() => a.task("exec-turn-1-1")?.status === "done", "the command's end");
        const [pid] = pids();
        writeFileSync(CRASH, "");
        await until(() => !alive(pid!), "the crash");
        rmSync(CRASH, { force: true });
        expect(await a.run("is it done?")).toBe("done");
        expect(turnTexts().at(-1)).toMatch(/background command `sleep 1; echo bg 1` you started earlier[\s\S]*has finished[\s\S]*is it done\?/);
    });

    test("a turn/start Codex refuses doesn't use up the notes it carried: the next prompt has them", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd,cmd";
        process.env.FAKE_BG_MS = "100";
        process.env.FAKE_FAIL_TURN_START_AT = "2";
        const a = await makeAgent({ settings: { codex: { wakeOnBackgroundCommand: false } } });
        expect(await a.run("start it")).toBe("done");
        await until(() => a.task("exec-turn-1-1")?.status === "done", "the command's end");
        expect(await a.run("refused")).toBe("error");
        expect(await a.run("is it done?")).toBe("done");
        expect(turnTexts().at(-1)).toMatch(/you started earlier[\s\S]*has finished[\s\S]*is it done\?/);
    });

    test("turn/started before turn/start's answer: the turn is the prompt's, and no wake is made of it", async () => {
        process.env.FAKE_STARTED_FIRST = "1";
        const a = await makeAgent();
        expect(await a.run("one")).toBe("done");
        expect(await a.run("two")).toBe("done");
        await Bun.sleep(200);
        expect(a.wakes).toEqual([]);
        expect(pids()).toHaveLength(1);
    });
});

describe("review round 2 (#293)", () => {
    test("a wake's label and the task's name are redacted whole, before they're cut short", async () => {
        const { registerSecret, unregisterSecret } = await import("../src/util/redact");
        const short = "sk-shortsecret-0123456789";
        const long = "zz-longsecret-abcdefghijklmnopqrstuvwxyz0123456789";
        registerSecret(short);
        registerSecret(long);
        try {
            process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
            process.env.FAKE_BG_MS = "100";
            // The long one crosses the label's 60-character cut.
            process.env.FAKE_BG_COMMAND = `curl -H ${short} https://example.invalid/x && echo ${long}`;
            const a = await makeAgent();
            expect(await a.run("start it")).toBe("done");
            const w = await a.nextWake();
            for (const shown of [w.label ?? "", a.task("exec-turn-1-1")?.label ?? ""]) {
                expect(shown).not.toContain("sk-shortsecret");
                expect(shown).not.toContain("zz-longsecret");
            }
            expect(w.label).toContain("[REDACTED");
        } finally {
            unregisterSecret(short);
            unregisterSecret(long);
        }
    });

    test("a host wake whose turn ends before its turn/start answers: the wake is over, and adopting it ends", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "100";
        process.env.FAKE_WHOLE_TURN_AT = "2";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const w = await a.nextWake();
        const adopted = await Promise.race([a.adopt(w), Bun.sleep(3000).then(() => "hung")]);
        expect(adopted).toBe("done");
        expect(a.wakes).toEqual([]);
    });

    for (const answer of ["fail", "unsaid-fail"]) test(`a stop Codex refuses (${answer}) because the command failed by itself first: its failure and output stand, not a user stop`, async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        process.env.FAKE_TERMINATE_LATE = answer;
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        expect(await a.agent.stopBackground(["exec-turn-1-1"])).toEqual({ "exec-turn-1-1": "ended" });
        expect(a.task("exec-turn-1-1")?.status).toBe("failed");
        expect(await a.run("next")).toBe("done");
        expect(turnTexts().at(-1)).toContain("has finished with exit code 1. The end of its output:\nboom");
        expect(turnTexts().at(-1)).not.toContain("The user stopped");
    });

    for (const answer of ["after", "unsaid-after"]) test(`a stop Codex refuses (${answer}) for a command already leaving its list: the end that comes after is how it ended`, async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        process.env.FAKE_TERMINATE_LATE = answer;
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        expect(await a.agent.stopBackground(["exec-turn-1-1"])).toEqual({ "exec-turn-1-1": "ended" });
        expect(a.task("exec-turn-1-1")?.status).toBe("failed");
        expect(await a.run("next")).toBe("done");
        expect(turnTexts().at(-1)).toContain("has finished with exit code 1. The end of its output:\nboom");
    });

    test("a background sub-agent's report while no turn runs reaches the session (under its call)", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bgagent,cmd";
        process.env.FAKE_BG_MS = "300";
        process.env.FAKE_CHILD_REPORT = "Tests failed; do not deploy";
        const a = await makeAgent();
        expect(await a.run("watch the build")).toBe("done");
        const before = a.events.length;
        await until(() => a.task("thr-bg-1")?.status === "done", "the sub-agent's end");
        await until(() => JSON.stringify(a.events.slice(before)).includes("Tests failed; do not deploy"), "its report");
    });

    test("a background sub-agent whose turn ends in words we don't know didn't finish its work", async () => {
        Object.assign(process.env, { FAKE_CODEX_SCENARIOS: "bgagent,cmd", FAKE_CHILD_END: "expired" });
        const a = await makeAgent();
        expect(await a.run("watch the build")).toBe("done");
        await until(() => a.task("thr-bg-1")?.status !== "running", "the sub-agent's end");
        expect(a.task("thr-bg-1")?.status).toBe("failed");
    });

    test("a disposed agent passes on no wake its backend still reports (a new session took its place)", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "never";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const { codexLive } = await import("../src/backends/codex-live");
        const live = codexLive((await clientFor("codex")) as any);
        const host = (live.pool.get(a.session.meta.id, "codex")!.adapter as any).t.session;
        agents.splice(agents.indexOf(a.agent), 1);
        await a.agent.dispose(500);
        host.onWake?.({ provider: "codex", ref: "turn-late", label: "late" });
        expect(a.wakes).toEqual([]);
    });
});

describe("review round 2 (#293), from #295's", () => {
    test("live sessions turned off with a wake waiting: adopting it still takes it on the live app-server", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "100";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const w = await a.nextWake();
        a.settings.agentCli = { liveSessions: false };
        expect(await a.adopt(w)).toBe("done");
        expect(pids()).toHaveLength(1);
    });
});

describe("#305: a wake the session can't take over (it's on another model)", () => {
    test("its report shows in the transcript, and the session's model is told with its next prompt", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "100";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const w = await a.nextWake();
        expect(w.report).toContain("bg 1 done");
        // Another provider's model now: the wake can't be adopted.
        a.agent.setModel({ provider: "openai", id: "gpt-x", name: "GPT X" } as any, {} as any);
        expect(await a.adopt(w)).toBe("done");
        const notice = a.notices().find((n) => n.includes("The model gets this with your next message"));
        expect(notice).toContain("bg 1 done");
        const reminders: string[] = ((a.agent as any).pendingReminders as { text: string }[]).map((r) => r.text);
        expect(reminders.some((r) => r.includes("bg 1 done") && r.includes("Codex"))).toBe(true);
    });

    // As Claude Code's is (#430, test/claude-live.test.ts): the command, how it ended, and the end of its output.
    test("#430: a background command's report handed to another model has the command, its exit code and the end of its output", async () => {
        process.env.FAKE_CODEX_SCENARIOS = "bg,cmd";
        process.env.FAKE_BG_MS = "100";
        process.env.FAKE_BG_OUTPUT = "compiling\nfinished-c13\n";
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const w = await a.nextWake();
        expect(w.report).toMatch(/^The background command `.+` you started earlier \(process \d+\) has finished with exit code 0\. The end of its output:\ncompiling\nfinished-c13\n$/);
        a.agent.setModel({ provider: "openai", id: "gpt-x", name: "GPT X" } as any, {} as any);
        expect(await a.adopt(w)).toBe("done");
        expect(a.notices().find((n) => n.includes("The model gets this with your next message"))).toContain("compiling\nfinished-c13");
        const reminders: string[] = ((a.agent as any).pendingReminders as { text: string }[]).map((r) => r.text);
        expect(reminders.some((r) => r.startsWith("Codex, which this session ran on earlier") && r.includes("compiling\nfinished-c13"))).toBe(true);
    });
});

// #439: Codex 0.163 answers turn/start a few ms before the turn is active, and refuses an interrupt in between ("no active
// turn to interrupt"). An Esc there must still stop the turn: the interrupt goes again as the turn starts.
describe("#439: Esc after turn/start is answered, before the turn is active", () => {
    for (const live of [true, false])
        test(`${live ? "live" : "per run"}: the interrupt goes again once the turn starts, and stops it`, async () => {
            process.env.FAKE_SCENARIO = "hang";
            process.env.FAKE_HANG_MS = "20000";
            process.env.FAKE_STARTED_LATE_MS = "400";
            const a = await makeAgent(live ? {} : { settings: { agentCli: { liveSessions: false } } });
            const stop = new AbortController();
            const running = a.run("go", stop.signal);
            await until(() => calls("turn/start").length === 1, "turn/start");
            // Answered at once; active 400 ms later.
            await Bun.sleep(100);
            const esc = Date.now();
            stop.abort();
            expect(await running).toBe("aborted");
            // Stopped by Codex, not by the stop's deadline (8 s) or the process's end.
            expect(Date.now() - esc).toBeLessThan(3000);
            expect(logLines().filter((l) => l.interruptRefused)).toHaveLength(1);
            expect(calls("turn/interrupt")).toEqual([
                { threadId: "thr-new", turnId: "turn-1" },
                { threadId: "thr-new", turnId: "turn-1" },
            ]);
            expect(logLines().find((l) => l.hangEnded)?.hangEnded).toEqual({ turnId: "turn-1", interrupted: true });
        }, 15_000);

    /** A CodexTurn whose Codex answers turn/interrupt with `answer` (a refusal when it throws). */
    async function interrupter(answer: (n: number) => void) {
        const { CodexTurn } = await import("../src/backends/codex-turn");
        const sent: { threadId: string; turnId: string }[] = [];
        const turn = new CodexTurn(registry.getProvider("codex")!, {} as never) as any;
        turn.rpc = {
            closed: false,
            request: async (method: string, params: any) => {
                if (method !== "turn/interrupt") return {};
                sent.push(params);
                answer(sent.length);
                return {};
            },
        };
        return { turn: turn.modes, sent, settle: () => Bun.sleep(5) };
    }
    const refuse = () => {
        throw new Error("Codex: no active turn to interrupt");
    };

    test("only that turn's start sends it again, once; another turn's doesn't", async () => {
        const { turn, sent, settle } = await interrupter((n) => n === 1 && refuse());
        await turn.sendInterrupt("thr", "turn-1");
        expect(sent).toHaveLength(1);
        turn.turnState("thr", "turn-2", "active");
        turn.turnState("other-thread", "turn-1", "active");
        await settle();
        expect(sent).toHaveLength(1);
        turn.turnState("thr", "turn-1", "active");
        await settle();
        expect(sent).toEqual([
            { threadId: "thr", turnId: "turn-1" },
            { threadId: "thr", turnId: "turn-1" },
        ]);
        // Taken: nothing more.
        turn.turnState("thr", "turn-1", "active");
        await settle();
        expect(sent).toHaveLength(2);
    });

    test("refused after the turn started (its turn/started overtook the answer): again at once", async () => {
        const { turn, sent } = await interrupter((n) => n === 1 && refuse());
        turn.turnState("thr", "turn-1", "active");
        await turn.sendInterrupt("thr", "turn-1");
        expect(sent).toHaveLength(2);
    });

    test("not again for a turn that has ended, nor for another refusal", async () => {
        const ended = await interrupter(refuse);
        ended.turn.turnState("thr", "turn-1", "active");
        ended.turn.turnState("thr", "turn-1", "ended");
        await ended.turn.sendInterrupt("thr", "turn-1");
        expect(ended.sent).toHaveLength(1);
        const other = await interrupter(() => {
            throw new Error("Codex: thread not found");
        });
        await other.turn.sendInterrupt("thr", "turn-1");
        other.turn.turnState("thr", "turn-1", "active");
        await other.settle();
        expect(other.sent).toHaveLength(1);
    });

    test("not forever: refused every time, it gives up after two more tries", async () => {
        const { turn, sent, settle } = await interrupter(refuse);
        await turn.sendInterrupt("thr", "turn-1");
        turn.turnState("thr", "turn-1", "active");
        await settle();
        turn.turnState("thr", "turn-1", "active");
        await settle();
        expect(sent).toHaveLength(3);
    });
});

// #438: Codex answers turn/steer at once but holds steered input until the turn's next model step, and an interrupt
// before that drops it without a word. A steered message counts as delivered only once Codex takes it (its userMessage
// item); dropped, it goes with the next prompt. Either way Codex's thread has it once, and the catch-up cursor stays right.
describe("#438: a steer Codex accepted but hadn't taken when Esc came", () => {
    const TOKEN = "otter-kettle-438";
    /** How many times `word` is in what the thread's model was sent (its rollout's fake-sent lines, FAKE_TRANSCRIPTS). */
    const inRollout = (word: string) => {
        const f = join(process.env.CODEX_HOME!, "sessions", "thr-new.jsonl");
        if (!existsSync(f)) return 0;
        return fakeLog(f).filter((l) => l.type === "fake-sent").reduce((n, l) => n + String(l.text).split(word).length - 1, 0);
    };
    const count = (s: string | undefined, word: string) => (s ?? "").split(word).length - 1;
    beforeEach(() => rmSync(join(process.env.CODEX_HOME!, "sessions"), { recursive: true, force: true }));

    /** A turn ("first"), another model's (TOKEN), then a turn running a command, steered with `word` once Codex runs it. */
    async function steered(live: boolean, word: string, env: Record<string, string> = {}) {
        Object.assign(process.env, { FAKE_TRANSCRIPTS: "1", FAKE_STEER_PENDING: "1", FAKE_SCENARIO: "cmd" });
        const a = await makeAgent(live ? {} : { settings: { agentCli: { liveSessions: false } } });
        expect(await a.run("first")).toBe("done");
        a.session.push({ role: "user", content: [{ type: "text", text: `hello ${TOKEN}` }], meta: { kind: "prompt", display: `hello ${TOKEN}` } });
        a.session.push({ role: "assistant", content: [{ type: "text", text: "Noted." }], provider: "mock", model: "mock-opus", stopReason: "end_turn" } as any);
        Object.assign(process.env, { FAKE_SCENARIO: "hang", FAKE_HANG_MS: "20000", ...env });
        const stop = new AbortController();
        const running = a.run("go", stop.signal);
        await until(() => JSON.stringify(a.events).includes("sleep 60"), "the command");
        a.queue.push(word);
        a.agent.queueChanged();
        await until(() => calls("turn/steer").length === 1, "the steer");
        return { a, stop, running };
    }
    /** The prompts after: the next carries what it must, and the one after nothing. */
    async function after(a: Awaited<ReturnType<typeof makeAgent>>) {
        for (const k of ["FAKE_HANG_MS", "FAKE_STEER_MS"]) delete process.env[k];
        process.env.FAKE_SCENARIO = "cmd";
        expect(await a.run("next")).toBe("done");
        const next = turnTexts().at(-1);
        expect(await a.run("and after")).toBe("done");
        return { next, last: turnTexts().at(-1) };
    }

    for (const live of [true, false]) {
        const how = live ? "live" : "per run";
        test(`${how}: the turn ends before Codex answers or takes a steer, so it starts the next turn without waiting for the missing answer`, async () => {
            const word = `lychee-${live ? "live" : "run"}`;
            const { running, stop } = await steered(live, word, { FAKE_HANG_MS: "800", FAKE_CODEX_SILENT: "turn/steer" });
            process.env.FAKE_SCENARIO = "steps";
            try {
                await until(() => calls("turn/start").length === 3, "the steer's next turn");
                expect(await running).toBe("done");
                expect(count(turnTexts().at(-1), word)).toBe(1);
                expect(inRollout(word)).toBe(1);
            } finally {
                stop.abort();
            }
        }, 15_000);

        test(`${how}: Esc with no steer acknowledgement uses the turn's end to return the dropped message once`, async () => {
            const word = `grapefruit-${live ? "live" : "run"}`;
            const { a, stop, running } = await steered(live, word, { FAKE_STEER_NO_ACK: "1" });
            await until(() => logLines().some((l) => l.steerPending), "Codex to hold it");
            stop.abort();
            expect(await running).toBe("aborted");
            expect(inRollout(word)).toBe(0);
            const { next, last } = await after(a);
            expect(count(next, word)).toBe(1);
            expect(count(last, word)).toBe(0);
            expect(inRollout(word)).toBe(1);
        }, 15_000);

        test(`${how}: accepted while a command runs, then Esc before Codex's next step: it goes with the next prompt, once`, async () => {
            const word = `kumquat-${live ? "live" : "run"}`;
            const { a, stop, running } = await steered(live, word);
            await until(() => logLines().some((l) => l.steerPending), "Codex to hold it");
            stop.abort();
            expect(await running).toBe("aborted");
            expect(logLines().find((l) => l.steerDropped)?.steerDropped.text).toBe(word);
            expect(inRollout(word)).toBe(0);
            const { next, last } = await after(a);
            expect(count(next, word)).toBe(1);
            expect(count(last, word)).toBe(0);
            // The catch-up cursor: the other model's turn went with "go", once.
            expect(count(turnTexts().at(-3), TOKEN)).toBe(1);
            expect(count(next, TOKEN)).toBe(0);
            expect(inRollout(word)).toBe(1);
            expect(inRollout(TOKEN)).toBe(1);
        }, 30_000);

        test(`${how}: a call that comes between Codex's answer and its taking the steer doesn't wait; one after it does`, async () => {
            const { a, stop, running } = await steered(live, "papaya", { FAKE_STEER_TAKE_MS: "600" });
            const tasks = (a.agent as any).subagents.tasks();
            try {
                await until(() => tasks.mark() === -1, "its answer");
                expect(logLines().some((l) => l.steerTaken)).toBe(false);
                await until(() => logLines().some((l) => l.steerTaken), "Codex to take it");
                await until(() => tasks.mark() > 0, "the message read");
            } finally {
                stop.abort();
                await running;
            }
        }, 15_000);

        test(`${how}: a turn that starts again for a stricter mode, the steer it dropped in its prompt: calls wait again`, async () => {
            const { a, stop, running } = await steered(live, "guava");
            const tasks = (a.agent as any).subagents.tasks();
            try {
                await until(() => tasks.mark() === -1, "its answer");
                const before = turnTexts().length;
                a.switchMode("default");
                await until(() => turnTexts().length > before, "the turn's restart");
                expect(count(turnTexts().at(-1), "guava")).toBe(1);
                expect(tasks.mark()).toBeGreaterThan(0);
            } finally {
                stop.abort();
                await running;
            }
        }, 15_000);

        // As live Codex 0.163 did: it took the steer a moment after answering, the command still running.
        test(`${how}: accepted and taken while a command runs, then Esc: Codex's thread has it, so the next prompt doesn't carry it`, async () => {
            const word = `cherimoya-${live ? "live" : "run"}`;
            const { a, stop, running } = await steered(live, word, { FAKE_STEER_TAKE_MS: "5" });
            await until(() => logLines().some((l) => l.steerTaken), "Codex to take it");
            stop.abort();
            expect(await running).toBe("aborted");
            expect(logLines().some((l) => l.steerDropped)).toBe(false);
            delete process.env.FAKE_STEER_TAKE_MS;
            const { next, last } = await after(a);
            expect(count(next, word)).toBe(0);
            expect(count(last, word)).toBe(0);
            expect(inRollout(word)).toBe(1);
        }, 30_000);

        test(`${how}: dropped, then a new thread (another account's, say): its catch-up has the message once, not again in the note`, async () => {
            const word = `loquat-${live ? "live" : "run"}`;
            const { a, stop, running } = await steered(live, word);
            await until(() => logLines().some((l) => l.steerPending), "Codex to hold it");
            stop.abort();
            expect(await running).toBe("aborted");
            await a.agent.releaseBackends();
            a.session.forgetBackendSession("codex");
            const { next, last } = await after(a);
            // The whole conversation: the steered message (as the user sent it) once, the other model's turn once.
            expect(count(next, word)).toBe(1);
            expect(count(next, TOKEN)).toBe(1);
            expect(count(last, word)).toBe(0);
        }, 30_000);

        test(`${how}: accepted while a command runs, and the command ends: Codex takes it, so the next prompt doesn't carry it`, async () => {
            const word = `tamarind-${live ? "live" : "run"}`;
            const { a, running } = await steered(live, word, { FAKE_HANG_MS: "800" });
            expect(await running).toBe("done");
            expect(logLines().find((l) => l.steerTaken)?.steerTaken.text).toBe(word);
            const { next, last } = await after(a);
            expect(count(next, word)).toBe(0);
            expect(count(last, word)).toBe(0);
            expect(inRollout(word)).toBe(1);
        }, 30_000);

        test(`${how}: Esc while its turn/steer is on its way: Codex refuses it, and it goes with the next prompt, once`, async () => {
            const word = `rambutan-${live ? "live" : "run"}`;
            const { a, stop, running } = await steered(live, word, { FAKE_STEER_MS: "400" });
            stop.abort();
            expect(await running).toBe("aborted");
            const { next, last } = await after(a);
            expect(count(next, word)).toBe(1);
            expect(count(last, word)).toBe(0);
            expect(inRollout(word)).toBe(1);
        }, 30_000);
    }
});

// #451 review: more ways a message counted as delivered on Codex's answer, or came back only in part.
describe("#451 review: delivered only once Codex takes it, and back whole when it doesn't", () => {
    const inRollout = (word: string) => {
        const f = join(process.env.CODEX_HOME!, "sessions", "thr-new.jsonl");
        if (!existsSync(f)) return 0;
        return fakeLog(f).filter((l) => l.type === "fake-sent").reduce((n, l) => n + String(l.text).split(word).length - 1, 0);
    };
    const count = (s: string | undefined, word: string) => (s ?? "").split(word).length - 1;
    beforeEach(() => rmSync(join(process.env.CODEX_HOME!, "sessions"), { recursive: true, force: true }));

    test("one userMessage item (no clientId) takes one steer, though its started and completed both come and two wait with its words", async () => {
        const { CodexTurn } = await import("../src/backends/codex-turn");
        const turn = new CodexTurn(registry.getProvider("codex")!, { signal: new AbortController().signal } as never) as any;
        turn.threadId = "thr";
        turn.rpc = { closed: false, request: async () => ({}) };
        const taken: number[] = [];
        const dropped: number[] = [];
        for (const n of [1, 2]) await turn.steers.steerTurn("turn-1", [{ type: "text", text: "same words" }], "same words", { taken: async () => void taken.push(n), dropped: () => void dropped.push(n) });
        const item = { type: "userMessage", id: "user-9", clientId: null, content: [{ type: "text", text: "same words", text_elements: [] }] };
        turn.steers.steerTaken(item);
        turn.steers.steerTaken(item);
        await Bun.sleep(5);
        expect(taken).toEqual([1]);
        turn.steers.steersDropped("turn-1");
        await turn.steers.steering;
        expect(dropped).toEqual([2]);
    });

    test("a prompt steered into a wake turn (turn/start refused for it), then stopped before Codex took it: it goes with the next prompt, once", async () => {
        Object.assign(process.env, { FAKE_CODEX_SCENARIOS: "bg,hang,cmd", FAKE_BG_MS: "100", FAKE_HANG_MS: "20000", FAKE_ONE_TURN: "1", FAKE_STEER_PENDING: "1", FAKE_TRANSCRIPTS: "1" });
        const a = await makeAgent();
        expect(await a.run("start it")).toBe("done");
        const w = await a.nextWake();
        await until(() => logLines().some((l) => l.received?.method === "turn/start" && l.received.params.input?.[0]?.text?.includes("has finished")), "the wake turn");
        const word = "feijoa-wake";
        const stop = new AbortController();
        const running = a.run(`what's the status? ${word}`, stop.signal);
        await until(() => logLines().some((l) => l.steerPending?.text.includes(word)), "Codex to hold it");
        // Esc: the run waits for how it went, so its stop stops that turn too. (Had the run ended already, the wake is stopped.)
        stop.abort();
        await running;
        await Bun.sleep(100);
        if (!logLines().some((l) => l.hangEnded)) {
            const esc = new AbortController();
            const wake = a.adopt(w, esc.signal);
            await Bun.sleep(100);
            esc.abort();
            await wake;
        }
        expect(logLines().find((l) => l.steerDropped)?.steerDropped.text).toContain(word);
        delete process.env.FAKE_CODEX_SCENARIOS;
        process.env.FAKE_SCENARIO = "cmd";
        expect(await a.run("next")).toBe("done");
        expect(count(turnTexts().at(-1), word)).toBe(1);
        expect(inRollout(word)).toBe(1);
    }, 30_000);

    test("an image prompt Codex's own turn took (claim), stopped before Codex took it: the next prompt carries its words and its image", async () => {
        Object.assign(process.env, { FAKE_CODEX_SCENARIOS: "cmd,hang,cmd", FAKE_HANG_MS: "20000", FAKE_REFUSE_TURN_START_AT: "2", FAKE_STEER_PENDING: "1" });
        const a = await makeAgent();
        expect(await a.run("one")).toBe("done");
        fakeEnv.write();
        const stop = new AbortController();
        const running = a.agent.run([{ type: "text", text: "match this mockup" }, { type: "image", mediaType: "image/png", data: "iVBORw0KGgo=" }], { signal: stop.signal });
        await until(() => logLines().some((l) => l.steerPending?.text.includes("match this mockup")), "Codex to hold it");
        stop.abort();
        expect(await running).toBe("aborted");
        expect(logLines().some((l) => l.steerDropped)).toBe(true);
        delete process.env.FAKE_CODEX_SCENARIOS;
        process.env.FAKE_SCENARIO = "cmd";
        expect(await a.run("next")).toBe("done");
        const next = calls("turn/start").at(-1)!;
        expect(JSON.stringify(next.input)).toContain("match this mockup");
        expect(next.input).toContainEqual({ type: "image", url: "data:image/png;base64,iVBORw0KGgo=" });
        expect(await a.run("after")).toBe("done");
        expect(calls("turn/start").at(-1)!.input.filter((i: any) => i.type === "image")).toEqual([]);
    }, 30_000);

    for (const live of [true, false])
        test(`${live ? "live" : "per run"}: what the user said declining a command, stopped before Codex took it: it goes with the next prompt, once`, async () => {
            Object.assign(process.env, { FAKE_SCENARIO: "cmd", FAKE_DECLINE: "1", FAKE_STEP_MS: "20000", FAKE_STEER_PENDING: "1", FAKE_TRANSCRIPTS: "1" });
            const said = "Use staging instead";
            let feedback: string | undefined = said;
            const a = await makeAgent({ mode: "default", ask: async () => (feedback ? { allow: false, feedback } : { allow: true }) as any, ...(live ? {} : { settings: { agentCli: { liveSessions: false } } }) });
            const stop = new AbortController();
            const running = a.run("deploy it", stop.signal);
            await until(() => logLines().some((l) => l.steerPending?.text.includes(said)), "Codex to hold it", 10_000);
            stop.abort();
            expect(await running).toBe("aborted");
            expect(logLines().find((l) => l.steerDropped)?.steerDropped.text).toContain(said);
            for (const k of ["FAKE_STEP_MS", "FAKE_DECLINE"]) delete process.env[k];
            feedback = undefined;
            expect(await a.run("next")).toBe("done");
            expect(count(turnTexts().at(-1), said)).toBe(1);
            expect(inRollout(said)).toBe(1);
        }, 30_000);
});

// #451 final review: a turn's own input comes as a userMessage item too. With an id of ours (clientUserMessageId), it's
// never taken for a steer waiting with the same words, which Esc would then lose.
describe("#451 final review: the prompt's own item isn't a steer's", () => {
    for (const live of [true, false])
        test(`${live ? "live" : "per run"}: a steer with the prompt's words, waiting as the prompt's item comes, then Esc: it goes with the next prompt`, async () => {
            Object.assign(process.env, { FAKE_SCENARIO: "hang", FAKE_HANG_MS: "20000", FAKE_STEER_PENDING: "1", FAKE_PROMPT_ITEM_MS: "600" });
            const a = await makeAgent(live ? {} : { settings: { agentCli: { liveSessions: false } } });
            const words = "look at this";
            const stop = new AbortController();
            const running = a.run(words, stop.signal);
            await until(() => JSON.stringify(a.events).includes("sleep 60"), "the command");
            a.queue.push(words);
            a.agent.queueChanged();
            await until(() => logLines().some((l) => l.steerPending), "Codex to hold the steer");
            // The prompt's own item, after it.
            await Bun.sleep(800);
            stop.abort();
            expect(await running).toBe("aborted");
            expect(logLines().find((l) => l.steerDropped)?.steerDropped.text).toBe(words);
            for (const k of ["FAKE_HANG_MS", "FAKE_PROMPT_ITEM_MS"]) delete process.env[k];
            process.env.FAKE_SCENARIO = "cmd";
            expect(await a.run("next")).toBe("done");
            expect(turnTexts().at(-1)!.split(words).length - 1).toBe(1);
            // Each with an id of ours, which Codex gives back as its item's clientId.
            expect(calls("turn/start").every((p) => /-turn-/.test(p.clientUserMessageId))).toBe(true);
            expect(calls("turn/steer")[0]!.clientUserMessageId).toMatch(/-steer-/);
        }, 30_000);
});
