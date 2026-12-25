// Codex's sub-agents under the session's permission mode. Codex keeps a sub-agent's policy as it was when its thread
// was loaded, in later turns too, and takes no change to it (seen with 0.177): a mode that got stricter stops one
// that's working, and has Codex load its thread again before it goes on. Fake Codex (fixtures/fake-codex.ts, helper).

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { fakeEnvFile, fakeLog, stopLiveCodex } from "./helpers/fake-env";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const registry = await import("../src/providers/registry");
const { clientFor, forgetClient } = await import("../src/providers/models");
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { SessionBackground } = await import("../src/agent/background");
const { PermissionChecker } = await import("../src/permissions/checker");
const { BUILTIN_TOOLS } = await import("../src/tools/index");
const trust = await import("../src/config/trust");
const { liveCodexRpcs } = await import("../src/backends/codex-account");
const { stopTiming } = await import("../src/backends/cli");

type Mode = import("../src/permissions/modes").PermissionMode;
type AgentEvent = import("../src/agent/agent").AgentEvent;
type PermissionRequest = import("../src/agent/agent").PermissionRequest;
type BackendWake = import("../src/backends/types").BackendWake;

const bin = tempDir("fake-codex-subs-");
const LOG = join(bin, "log.jsonl");
const codexBin = join(bin, "codex");
writeFileSync(codexBin, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-codex.ts")}" "$@"\n`);
chmodSync(codexBin, 0o755);
const fakeEnv = fakeEnvFile(bin);
const clearFakes = () => {
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
};

let cwd: string;
const agents: InstanceType<typeof Agent>[] = [];
beforeEach(() => {
    cwd = realpathSync(tempDir("codex-subs-proj-"));
    for (const f of [LOG, LOG + ".goals.json", LOG + ".tiers.json", LOG + ".usage.json"]) rmSync(f, { force: true });
    clearFakes();
    process.env.FAKE_LOG = LOG;
    process.env.FAKE_SCENARIO = "helper";
    fakeEnv.write();
    registry.saveAgentConfig("codex", { path: codexBin });
    forgetClient("codex");
});
afterEach(async () => {
    await Promise.all(agents.splice(0).map((a) => a.dispose(500)));
    await stopLiveCodex();
});
afterAll(() => {
    iso.cleanup();
    rmSync(bin, { recursive: true, force: true });
    clearFakes();
});

const calls = (method: string): any[] => fakeLog(LOG).flatMap((l: any) => (l.received?.method === method ? [l.received.params] : []));
const logged = (key: string): any[] => fakeLog(LOG).flatMap((l: any) => (l[key] ? [l[key]] : []));
const texts = (method: string) => calls(method).map((p) => (p.input ?? []).map((i: any) => i.text ?? "").join("\n"));
async function until(ok: () => boolean, what: string, ms = 5000) {
    for (const end = Date.now() + ms; !ok(); ) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await Bun.sleep(10);
    }
}

async function makeAgent(start: Mode, live = true, codex?: { wakeOnBackgroundCommand: boolean }) {
    const settings = { agentCli: { liveSessions: live }, ...(codex ? { codex } : {}) } as any;
    const session = Session.create(cwd, { persist: false });
    trust.trustForSession(cwd);
    const background = new SessionBackground(session);
    const wakes: BackendWake[] = [];
    const events: AgentEvent[] = [];
    const asked: PermissionRequest[] = [];
    let mode = start;
    const agent = new Agent({
        session,
        model: { provider: "codex", id: "default" } as any,
        client: await clientFor("codex"),
        settings: () => settings,
        checker: new PermissionChecker(() => settings, cwd),
        tools: BUILTIN_TOOLS,
        mode: { get: () => mode, set: (m) => (mode = m) },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map(), background },
        host: {
            drainQueued: () => [],
            emit: (e) => events.push(e),
            ui: {},
            wake: (w) => void wakes.push(w),
            backgroundChanged: () => background.persist(),
            askPermission: async (req) => (asked.push(req), { allow: true }),
        },
    });
    agents.push(agent);
    const setMode = (m: Mode) => {
        const from = mode;
        mode = m;
        agent.noteModeChange(from, m);
    };
    const run = (text: string, signal = new AbortController().signal) => {
        fakeEnv.write();
        return agent.run([{ type: "text", text }], { signal });
    };
    const adopt = (w: BackendWake) => agent.run([{ type: "text", text: w.label ?? "" }], { signal: new AbortController().signal, kind: "wake", display: w.label, adopt: w });
    /** The rows sub-agents show under, and how each of their turns ended. */
    const rows = () => events.flatMap((e) => (e.type === "tool_end" && e.call.name === "Task" ? [e.call.input.description] : []));
    const ends = () => events.flatMap((e) => (e.type === "subagent" && e.event.type === "turn_end" ? [e.event.reason] : []));
    return { agent, run, setMode, adopt, wakes, asked, rows, ends, tasks: () => background.list() };
}

/** Its turn is the thread's now: what a mode change finds. */
const working = (n = 1) => until(() => logged("helper").length === n, `the sub-agent's turn ${n}`);

for (const live of [true, false]) {
    describe(live ? "live app-server" : "an app-server per run", () => {
        test("a stricter mode while one works: it's stopped, and goes on under the mode once Codex messages it", async () => {
            process.env.FAKE_HELPER = "works";
            const a = await makeAgent("bypassPermissions", live);
            const done = a.run("have a helper do it");
            await working();
            process.env.FAKE_HELPER = "runs";
            fakeEnv.write();
            await Bun.sleep(30);
            a.setMode("default");
            expect(await done).toBe("done");
            expect(calls("turn/interrupt").map((p) => p.threadId).sort()).toEqual(["thr-helper", "thr-new"]);
            const note = texts("turn/start")[1]!;
            expect(note).toContain('switched the permission mode to "default"');
            expect(note).toContain('your sub-agent "helper" was stopped. If the work is still needed, message it');
            expect(logged("helper").map((h) => h.approvalPolicy)).toEqual(["never", "untrusted"]);
            expect(logged("helperRan")).toEqual([{ turn: "turn-helper-2", asked: true, ran: true }]);
            expect(a.asked).toHaveLength(1);
            expect(a.rows()).toEqual(["helper", "helper"]);
            expect(a.ends()).toEqual(["aborted", "done"]);
        });

        test("a looser mode leaves it as it is", async () => {
            const a = await makeAgent("default", live);
            const done = a.run("have a helper do it");
            await working();
            a.setMode("bypassPermissions");
            expect(await done).toBe("done");
            expect(calls("turn/interrupt")).toEqual([]);
            expect(calls("thread/archive")).toEqual([]);
        });
    });
}

describe("one from an earlier turn", () => {
    test("messaged after the mode got stricter, it asks: its thread was loaded again before the turn", async () => {
        const a = await makeAgent("bypassPermissions");
        expect(await a.run("have a helper do it")).toBe("done");
        expect(a.asked).toEqual([]);
        a.setMode("default");
        expect(await a.run("have the same helper do more")).toBe("done");
        expect(calls("thread/archive")).toEqual([{ threadId: "thr-helper" }]);
        expect(calls("thread/unarchive")).toEqual([{ threadId: "thr-helper" }]);
        expect(logged("helperRan").map((r) => r.asked)).toEqual([false, true]);
        expect(a.asked).toHaveLength(1);
        // Nothing of it was stopped, so Codex isn't told anything.
        expect(texts("turn/start")[1]).not.toContain("sub-agent");
        expect(calls("turn/interrupt")).toEqual([]);
        // Under the mode now: not again.
        expect(await a.run("and more")).toBe("done");
        expect(calls("thread/archive")).toHaveLength(1);
    });

    test("the same mode, or a looser one, loads nothing again", async () => {
        const a = await makeAgent("default");
        expect(await a.run("have a helper do it")).toBe("done");
        a.setMode("bypassPermissions");
        expect(await a.run("more")).toBe("done");
        expect(calls("thread/archive")).toEqual([]);
        expect(calls("thread/loaded/list")).toEqual([]);
    });

    test("a Codex that keeps it loaded: messaged, it's stopped before it runs anything, and Codex is told to start another", async () => {
        process.env.FAKE_NO_ARCHIVE = "1";
        process.env.FAKE_STEER_WAKES = "1";
        const a = await makeAgent("bypassPermissions");
        expect(await a.run("have a helper do it")).toBe("done");
        a.setMode("default");
        expect(await a.run("have the same helper do more")).toBe("done");
        expect(logged("helperRan")).toHaveLength(1);
        expect(calls("turn/interrupt").map((p) => p.threadId)).toEqual(["thr-helper"]);
        expect(texts("turn/steer").join("\n")).toContain("If it's stopped again, start a new sub-agent instead");
    });
});

test("a stricter mode just as an earlier turn's is set going, not named yet: stopped before it runs anything", async () => {
    const a = await makeAgent("bypassPermissions");
    expect(await a.run("have a helper do it")).toBe("done");
    process.env.FAKE_HELPER_EARLY = "1";
    const done = a.run("have the same helper do more");
    await working(2);
    a.setMode("default");
    delete process.env.FAKE_HELPER_EARLY;
    fakeEnv.write();
    expect(await done).toBe("done");
    expect(logged("helperRan").map((r) => [r.turn, r.asked])).toEqual([["turn-helper-1", false], ["turn-helper-3", true]]);
});

test("Codex doesn't stop it, and the user presses Esc: Codex is stopped all the same", async () => {
    process.env.FAKE_HELPER = "works";
    process.env.FAKE_IGNORE_INTERRUPT = "helper";
    const was = stopTiming.interruptMs;
    stopTiming.interruptMs = 500;
    try {
        const a = await makeAgent("bypassPermissions");
        const stop = new AbortController();
        const done = a.run("have a helper do it", stop.signal);
        await working();
        await Bun.sleep(30);
        const rpc = [...liveCodexRpcs.values()][0]!.rpc;
        a.setMode("default");
        await Bun.sleep(100);
        stop.abort();
        await done;
        await until(() => rpc.closed, "Codex to be stopped");
    } finally {
        stopTiming.interruptMs = was;
    }
});

test("the main turn fails as it restarts for the mode: its sub-agent isn't gone on with by itself", async () => {
    process.env.FAKE_HELPER = "works";
    process.env.FAKE_FAIL_TURN_START_AT = "2";
    const a = await makeAgent("bypassPermissions");
    const done = a.run("have a helper do it");
    await working();
    await Bun.sleep(30);
    a.setMode("default");
    expect(await done).toBe("error");
    await Bun.sleep(400);
    expect(a.wakes).toEqual([]);
});

test("let go under a stricter mode, then set going in a looser one: a stricter mode stops it before it's named", async () => {
    const a = await makeAgent("bypassPermissions");
    expect(await a.run("have a helper do it")).toBe("done");
    // Loaded no more, and not messaged in this turn.
    process.env.FAKE_CODEX_SCENARIOS = "helper,cmd,helper,helper";
    a.setMode("default");
    expect(await a.run("something else")).toBe("done");
    expect(calls("thread/archive")).toHaveLength(1);
    a.setMode("bypassPermissions");
    process.env.FAKE_HELPER_EARLY = "1";
    const done = a.run("have the same helper do more");
    await working(2);
    a.setMode("default");
    delete process.env.FAKE_HELPER_EARLY;
    fakeEnv.write();
    expect(await done).toBe("done");
    expect(logged("helperRan").map((r) => r.asked)).toEqual([false, true]);
});

describe("a Codex that keeps its threads loaded", () => {
    test("set going before the main thread names it: stopped before it runs anything", async () => {
        process.env.FAKE_NO_ARCHIVE = "1";
        process.env.FAKE_STEER_WAKES = "1";
        const a = await makeAgent("bypassPermissions");
        expect(await a.run("have a helper do it")).toBe("done");
        process.env.FAKE_HELPER_EARLY = "1";
        a.setMode("default");
        expect(await a.run("have the same helper do more")).toBe("done");
        expect(logged("helper")).toHaveLength(2);
        expect(logged("helperRan")).toHaveLength(1);
    });

    test("Esc right after it was stopped: Codex isn't told to go on with it, nor woken", async () => {
        process.env.FAKE_NO_ARCHIVE = "1";
        const a = await makeAgent("bypassPermissions");
        expect(await a.run("have a helper do it")).toBe("done");
        a.setMode("default");
        const stop = new AbortController();
        const done = a.run("have the same helper do more", stop.signal);
        await until(() => calls("turn/interrupt").length === 1, "the helper's stop");
        stop.abort();
        expect(await done).toBe("aborted");
        await Bun.sleep(400);
        expect(a.wakes).toEqual([]);
        expect(texts("turn/steer")).toEqual([]);
        expect(calls("turn/start")).toHaveLength(2);
    });

    test("an app-server per run: a main thread that doesn't wait for it still hears to start another", async () => {
        process.env.FAKE_NO_ARCHIVE = "1";
        process.env.FAKE_HELPER = "works";
        const a = await makeAgent("bypassPermissions", false);
        const done = a.run("have a helper do it");
        await working();
        process.env.FAKE_AGENT_PARENT = "done";
        process.env.FAKE_CODEX_SCENARIOS = "helper,helper,cmd";
        fakeEnv.write();
        await Bun.sleep(30);
        a.setMode("default");
        expect(await done).toBe("done");
        expect(texts("turn/start").at(-1)).toContain("If it's stopped again, start a new sub-agent instead");
        expect(logged("helperRan")).toEqual([]);
    });
});

describe("one working in the background, its turn over", () => {
    test("a stricter mode stops it, and a turn of its own tells Codex to go on with it, which asks", async () => {
        process.env.FAKE_HELPER = "works";
        process.env.FAKE_AGENT_PARENT = "done";
        const a = await makeAgent("bypassPermissions");
        expect(await a.run("have a helper do it, don't wait")).toBe("done");
        delete process.env.FAKE_HELPER;
        delete process.env.FAKE_AGENT_PARENT;
        fakeEnv.write();
        a.setMode("default");
        await until(() => a.wakes.length > 0, "a wake");
        expect(a.wakes[0]!.label).toBe("Codex goes on with its sub-agent under the new mode");
        // Its row ends as the one it was.
        expect(a.tasks().filter((t) => t.id === "thr-helper").map((t) => [t.label, t.status, Boolean(t.toolUseId)])).toEqual([["helper", "stopped", true]]);
        expect(await a.adopt(a.wakes.shift()!)).toBe("done");
        expect(texts("turn/start")[1]).toContain('your sub-agent "helper" was stopped');
        expect(logged("helperRan")).toEqual([{ turn: "turn-helper-2", asked: true, ran: true }]);
        expect(a.asked).toHaveLength(1);
    });

    test("where background work doesn't wake Codex, it hears of it with the next prompt", async () => {
        process.env.FAKE_HELPER = "works";
        process.env.FAKE_AGENT_PARENT = "done";
        const a = await makeAgent("bypassPermissions", true, { wakeOnBackgroundCommand: false });
        expect(await a.run("have a helper do it, don't wait")).toBe("done");
        delete process.env.FAKE_HELPER;
        delete process.env.FAKE_AGENT_PARENT;
        a.setMode("default");
        await until(() => calls("thread/loaded/list").length > 0, "the helper to be let go");
        await Bun.sleep(300);
        expect(a.wakes).toEqual([]);
        expect(await a.run("go on")).toBe("done");
        expect(texts("turn/start")[1]).toContain('your sub-agent "helper" was stopped');
    });

    test("back to the mode it ran under at once: it goes on, and isn't written off", async () => {
        process.env.FAKE_HELPER = "works";
        process.env.FAKE_AGENT_PARENT = "done";
        const a = await makeAgent("bypassPermissions");
        expect(await a.run("have a helper do it, don't wait")).toBe("done");
        delete process.env.FAKE_HELPER;
        fakeEnv.write();
        a.setMode("default");
        a.setMode("bypassPermissions");
        await until(() => a.wakes.length > 0, "a wake");
        expect(texts("turn/start")[1]).toContain("message it to go on");
    });

    test("one the user stops, whose stop Codex didn't take, is stopped for the mode all the same, and left at that", async () => {
        process.env.FAKE_HELPER = "works";
        process.env.FAKE_AGENT_PARENT = "done";
        process.env.FAKE_IGNORE_INTERRUPT = "1";
        const a = await makeAgent("bypassPermissions");
        expect(await a.run("have a helper do it, don't wait")).toBe("done");
        void a.agent.stopBackground(["thr-helper"]).catch(() => {});
        await until(() => calls("turn/interrupt").length === 1, "the user's stop");
        delete process.env.FAKE_IGNORE_INTERRUPT;
        fakeEnv.write();
        await Bun.sleep(30);
        a.setMode("default");
        await until(() => calls("turn/interrupt").length === 2, "the mode's stop");
        await Bun.sleep(400);
        expect(a.wakes).toEqual([]);
        expect(calls("turn/start")).toHaveLength(1);
    });

    test("stopped by the user right after the mode: a later mode change doesn't bring it back", async () => {
        process.env.FAKE_HELPER = "works";
        const a = await makeAgent("bypassPermissions");
        const stop = new AbortController();
        const done = a.run("have a helper do it", stop.signal);
        await working();
        await Bun.sleep(30);
        a.setMode("default");
        stop.abort();
        await done;
        process.env.FAKE_CODEX_SCENARIOS = "helper,hang,cmd";
        fakeEnv.write();
        const next = a.run("something else");
        await until(() => calls("turn/start").length === 2, "the next turn");
        await Bun.sleep(100);
        a.setMode("plan");
        await next;
        expect(texts("turn/start").join("\n")).not.toContain("your sub-agent");
        expect(a.wakes).toEqual([]);
    });

    test("one the user stops isn't set going again", async () => {
        process.env.FAKE_HELPER = "works";
        const a = await makeAgent("bypassPermissions");
        const stop = new AbortController();
        const done = a.run("have a helper do it", stop.signal);
        await working();
        await Bun.sleep(30);
        stop.abort();
        a.setMode("default");
        await done;
        await Bun.sleep(400);
        expect(a.wakes).toEqual([]);
        expect(calls("turn/start")).toHaveLength(1);
    });
});
