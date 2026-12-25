// Persistent effort: Codex's, on a model that lists it. It's asked for only there; the rest a persistent turn takes
// between checks is a row, and a message or a stop ends it. Fake Codex (test/fixtures/fake-codex.ts); no network.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { stripAnsi } from "../src/util/ansi-text";
import { fakeLog, stopLiveCodex } from "./helpers/fake-env";
import type { ChatRequest, ModelInfo } from "../src/providers/types";
import type { Effort } from "../src/config/settings";

const iso = isolate();
const registry = await import("../src/providers/registry");
const { clientFor, forgetClient } = await import("../src/providers/models");
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { PermissionChecker } = await import("../src/permissions/checker");
const { inheritedEffort } = await import("../src/agent/delegation");
const { modelEfforts } = await import("../src/agent/peers");
const { runCommand } = await import("../src/commands/index");
type AgentEvent = import("../src/agent/agent").AgentEvent;

const bin = tempDir("fake-codex-persistent-");
const LOG = join(bin, "log.jsonl");
const codexBin = join(bin, "codex");
writeFileSync(codexBin, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-codex.ts")}" "$@"\n`);
chmodSync(codexBin, 0o755);
const clearFakes = () => {
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
};

const ASTRA: ModelInfo = { provider: "codex", id: "gpt-test", effortLevels: ["low", "high", "persistent"], defaultEffort: "low" };
const OTHER: ModelInfo = { provider: "codex", id: "gpt-other", effortLevels: ["low", "medium"], defaultEffort: "medium" };

let cwd: string;
const agents: InstanceType<typeof Agent>[] = [];
beforeEach(() => {
    cwd = realpathSync(tempDir("persistent-proj-"));
    rmSync(LOG, { force: true });
    clearFakes();
    Object.assign(process.env, { FAKE_LOG: LOG, FAKE_SCENARIO: "rest", FAKE_PERSISTENT: "1", FAKE_STEER_PENDING: "1", FAKE_STEER_WAKES: "1" });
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

async function until(ok: () => boolean, what: string, ms = 5000) {
    for (const end = Date.now() + ms; !ok(); ) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await Bun.sleep(5);
    }
}

async function makeAgent(o: { model: ModelInfo; client?: any; live?: boolean; effort?: Effort }) {
    const settings = { effort: o.effort ?? "persistent", agentCli: { liveSessions: o.live !== false } } as any;
    const events: AgentEvent[] = [];
    const queue: string[] = [];
    let mode: "default" | "plan" = "default";
    const agent = new Agent({
        session: Session.create(cwd, { persist: false }),
        model: o.model,
        client: o.client ?? (await clientFor("codex")),
        settings: () => settings,
        checker: new PermissionChecker(() => settings, cwd),
        tools: [],
        mode: { get: () => mode, set() {} },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map() },
        host: { emit: (e) => events.push(e), drainQueued: () => queue.splice(0), ui: {} as any, wake() {} },
    });
    agents.push(agent);
    const rests = (type: "tool_start" | "tool_end") => events.filter((e): e is Extract<AgentEvent, { type: "tool_start" | "tool_end" }> => e.type === type && e.call.name === "Sleep");
    return { agent, events, queue, rests, settings, plan: () => void (mode = "plan") };
}
const asked = () => fakeLog(LOG).flatMap((l: any) => (l.received?.method === "turn/start" ? [l.received.params.effort] : []));
const say = (text: string) => [{ type: "text" as const, text }];

for (const live of [true, false]) {
    describe(live ? "live" : "an app-server a turn", () => {
        test("Codex is asked for it on a model that lists it, and what it rests is a row that ends with it", async () => {
            process.env.FAKE_REST_MS = "30";
            const a = await makeAgent({ model: ASTRA, live });
            expect(await a.agent.run(say("watch the build"), { signal: new AbortController().signal })).toBe("done");
            expect(asked()).toEqual(["persistent"]);
            expect(a.rests("tool_start")).toMatchObject([{ title: "Wait(0s)", call: { input: { duration_ms: 30 } } }]);
            expect(a.rests("tool_end")).toMatchObject([{ result: { isError: false } }]);
        });

        test("on another model it isn't asked for: that one runs at its default", async () => {
            process.env.FAKE_REST_MS = "1";
            const a = await makeAgent({ model: OTHER, live });
            expect(await a.agent.run(say("hi"), { signal: new AbortController().signal })).toBe("done");
            expect(asked()).toEqual([undefined]);
        });

        test("turned off, or on a model without it, the thread doesn't run on at it", async () => {
            process.env.FAKE_REST_MS = "1";
            const a = await makeAgent({ model: ASTRA, live });
            const turn = async () => expect(await a.agent.run(say("go on"), { signal: new AbortController().signal })).toBe("done");
            await turn();
            // What a thread resumed in another app-server says of itself.
            if (!live) process.env.FAKE_THREAD_EFFORT = "persistent";
            // Codex keeps a thread's last effort when a turn names none: it's told the model's own, once.
            a.settings.effort = undefined;
            await turn();
            if (!live) process.env.FAKE_THREAD_EFFORT = "low";
            await turn();
            expect(asked()).toEqual(["persistent", "low", undefined]);
            // Straight to another model, planning: nothing says persistent there either.
            a.settings.effort = "persistent";
            await turn();
            if (!live) process.env.FAKE_THREAD_EFFORT = "persistent";
            a.agent.setModel(OTHER, await clientFor("codex"));
            a.plan();
            await turn();
            const last = fakeLog(LOG).filter((l: any) => l.received?.method === "turn/start").at(-1).received.params;
            expect(last.effort).toBe("medium");
            expect(last.collaborationMode).toMatchObject({ mode: "plan", settings: { model: "gpt-other", reasoning_effort: "medium" } });
        });

        test("a stop ends the turn while it rests", async () => {
            const a = await makeAgent({ model: ASTRA, live });
            const stop = new AbortController();
            const run = a.agent.run(say("watch the build"), { signal: stop.signal });
            await until(() => a.rests("tool_start").length === 1, "the rest");
            expect(a.rests("tool_start")[0]).toMatchObject({ title: "Wait(10m 0s)" });
            stop.abort();
            expect(await run).toBe("aborted");
        });
    });
}

test("an API model is never sent it, whatever it lists or doesn't", async () => {
    const sent: ChatRequest[] = [];
    const client = { listModels: async () => [], stream: async (r: ChatRequest) => (sent.push(r), { role: "assistant" as const, content: say("ok"), stopReason: "end_turn" as const }) };
    for (const model of [{ provider: "anthropic", id: "claude-opus-5-6", effortLevels: ["low", "max"] }, { provider: "openai", id: "gpt-6.3-astra" }] as ModelInfo[]) {
        const a = await makeAgent({ model, client });
        await a.agent.run(say("hi"), { signal: new AbortController().signal });
    }
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(sent.every((r) => r.effort === undefined)).toBe(true);
    // A step still is.
    const a = await makeAgent({ model: { provider: "anthropic", id: "claude-opus-5-6" }, client, effort: "max" });
    await a.agent.run(say("hi"), { signal: new AbortController().signal });
    expect(sent.at(-1)!.effort).toBe("max");
});

test("a sub-agent or a session started from this one takes it only on a model that lists it", () => {
    expect(inheritedEffort(ASTRA, "persistent")).toBe("persistent");
    expect(inheritedEffort(OTHER, "persistent")).toBeUndefined();
    // One that doesn't say what it takes takes the steps, not this.
    expect(inheritedEffort({ provider: "x", id: "y" }, "persistent")).toBeUndefined();
    expect(inheritedEffort({ provider: "x", id: "y" }, "max")).toBe("max");
    expect(modelEfforts({ effortLevels: ["low", "ultra", "persistent"] as never })).toEqual(["low", "persistent"]);
    expect(modelEfforts({})).not.toContain("persistent");
});

test("turned off while a background command runs, the turn its end starts isn't at it", async () => {
    Object.assign(process.env, { FAKE_CODEX_SCENARIOS: "bg,cmd", FAKE_BG_MS: "200" });
    const a = await makeAgent({ model: ASTRA });
    expect(await a.agent.run(say("start it"), { signal: new AbortController().signal })).toBe("done");
    a.settings.effort = undefined;
    await until(() => asked().length === 2, "the turn the command's end starts");
    expect(asked()).toEqual(["persistent", "low"]);
});

test("the turn a command's end starts isn't at it on a model that doesn't say what it takes", async () => {
    Object.assign(process.env, { FAKE_CODEX_SCENARIOS: "bg,cmd", FAKE_BG_MS: "200" });
    const a = await makeAgent({ model: { provider: "codex", id: "gpt-other" } });
    expect(await a.agent.run(say("start it"), { signal: new AbortController().signal })).toBe("done");
    a.agent.setModel(ASTRA, await clientFor("codex"));
    await until(() => asked().length === 2, "the turn the command's end starts");
    expect(asked()).toEqual([undefined, undefined]);
});

test("Codex's list says which effort a model runs at by itself", async () => {
    const models = await (await clientFor("codex")).listModels();
    expect(models.find((m) => m.id === "gpt-test")).toMatchObject({ effortLevels: ["low", "high", "persistent"], defaultEffort: "low" });
});

describe("the terminal app", () => {
    const status = async (model: ModelInfo) => {
        let shown = "";
        const app: any = { customCommands: [], print: (x: unknown) => (shown += JSON.stringify(x)), renderLive() {}, model, session: Session.create(cwd, { persist: false }), cwd, settings: { effort: "persistent" }, mode: "default", listings: [], busy: false, notice: (x: string) => (shown += x), mcp: { servers: new Map(), promptCommands: () => [] }, init: { trusted: true } };
        await runCommand(app, "/status");
        return shown;
    };
    test("/model offers it on the row that has it, says so only there, and doesn't keep it for another", async () => {
        const settings: any = {};
        const printed: string[] = [];
        const picked: string[] = [];
        let during: unknown[] = [];
        const key = (name: string) => ({ name }) as any;
        /** Opens on gpt-other; `keys` move through it. The effort line after each. */
        const pick = async (...keys: string[]) => {
            const lines: string[] = [];
            during = [];
            const app: any = {
                customCommands: [], renderLive() {}, model: OTHER, cwd, settings, mode: "default", busy: false, notice() {}, print: (x: unknown) => printed.push(JSON.stringify(x)),
                mcp: { servers: new Map(), promptCommands: () => [] }, listings: [{ provider: { id: "codex", name: "Codex" }, models: [OTHER, ASTRA], status: "ok" }], refreshListings: async () => {},
                setModel: async (ref: string) => picked.push(ref),
                requests: { showDialog: (d: any) => {
                    for (const k of keys) {
                        d.onKey(key(k));
                        lines.push(stripAnsi(d.render(120, 40).find((l: string) => l.includes("Effort:")) ?? "").match(/◀ (.*) ▶/)?.[1] ?? "");
                    }
                    during = [...new Set([...during, settings.effort])];
                    return d.done;
                } },
            };
            await runCommand(app, "/model");
            return lines;
        };
        expect(await pick("down", "left", "up", "enter")).toEqual(["model default", "persistent", "model default", "model default"]);
        expect(settings.effort).toBeUndefined();
        expect(printed.join()).not.toContain("Effort set");
        expect(await pick("down", "left", "enter")).toEqual(["model default", "persistent", "persistent"]);
        expect(settings.effort).toBe("persistent");
        expect(printed.join()).toContain("Effort set to");
        expect(picked).toEqual(["codex:gpt-test"]);
        // Enter takes what the row says, not what was set before; Esc leaves that alone. Nothing is set while it's open.
        settings.effort = "low";
        expect(await pick("down", "left", "left", "up", "enter")).toEqual(["low", "model default", "persistent", "model default", "model default"]);
        expect(during).toEqual(["low"]);
        expect(settings.effort).toBeUndefined();
        settings.effort = "low";
        await pick("down", "left", "left", "escape");
        expect(settings.effort).toBe("low");
    });
    test("/status says persistent only where it's in force", async () => {
        expect(await status(ASTRA)).toMatch(/Effort +persistent/);
        expect(await status(OTHER)).toMatch(/Effort +model default/);
    });
});
