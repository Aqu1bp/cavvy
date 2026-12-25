// Codex's own plan mode: the plan it writes is a card the user answers, as Claude Code's is. On the live app-server and
// on one of a turn's own (agentCli.liveSessions off). Fake Codex (test/fixtures/fake-codex.ts); no network.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { fakeEnvFile, fakeLog, stopLiveCodex } from "./helpers/fake-env";

const iso = isolate();
const registry = await import("../src/providers/registry");
const { clientFor, forgetClient } = await import("../src/providers/models");
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { SessionBackground } = await import("../src/agent/background");
const { PermissionChecker } = await import("../src/permissions/checker");
const { BUILTIN_TOOLS } = await import("../src/tools/index");
const { textOf } = await import("../src/providers/types");
const trust = await import("../src/config/trust");

type AgentEvent = import("../src/agent/agent").AgentEvent;
type Admitted = import("../src/agent/agent").Admitted;
type Mode = import("../src/permissions/modes").PermissionMode;
type BackendWake = import("../src/backends/types").BackendWake;
type Answer = { approved: boolean; mode?: Mode; feedback?: string; handoff?: boolean };

const bin = tempDir("fake-codex-plan-");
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
    cwd = realpathSync(tempDir("codex-plan-proj-"));
    for (const f of ["", ".goals.json", ".tiers.json", ".usage.json", ".modes.json", ".crash"]) rmSync(LOG + f, { force: true });
    clearFakes();
    process.env.FAKE_LOG = LOG;
    process.env.FAKE_SCENARIO = "plan";
    process.env.FAKE_THREAD_EFFORT = "high";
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

const PLAN = "# Add a greeting\n\n1. Write hello.txt";
/** Each turn/start: the prompt, and the mode it says (undefined: none, the thread's stays). */
const turns = () =>
    fakeLog(LOG)
        .flatMap((l: any) => (l.received?.method === "turn/start" ? [l.received.params] : []))
        .map((p: any) => ({ text: (p.input ?? []).map((i: any) => i.text ?? "").join("\n") as string, mode: p.collaborationMode?.mode as string | undefined, settings: p.collaborationMode?.settings, sandbox: p.sandboxPolicy?.type as string }));

async function until(ok: () => boolean, what: string, ms = 5000) {
    for (const end = Date.now() + ms; !ok(); ) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await Bun.sleep(5);
    }
}

for (const live of [true, false]) {
    async function makeAgent(o: { mode?: Mode; answers?: (Answer | (() => Promise<Answer>))[]; queue?: string[]; adopts?: boolean; session?: InstanceType<typeof Session>; drain?: () => (string | Admitted)[]; ask?: () => Promise<string[] | undefined> } = {}) {
        fakeEnv.write();
        const settings = { agentCli: { liveSessions: live } } as any;
        const session = o.session ?? Session.create(cwd, { persist: false });
        const events: AgentEvent[] = [];
        const wakes: BackendWake[] = [];
        const shown: string[] = [];
        const queue = o.queue ?? [];
        trust.trustForSession(cwd);
        let mode: Mode = o.mode ?? "plan";
        const agent: InstanceType<typeof Agent> = new Agent({
            session,
            model: { provider: "codex", id: "default" } as any,
            client: await clientFor("codex"),
            settings: () => settings,
            checker: new PermissionChecker(() => settings, cwd),
            tools: BUILTIN_TOOLS,
            // As the session does: what an agent changes itself isn't noted for its model.
            mode: { get: () => mode, set: (m) => void (mode = m) },
            toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map(), background: new SessionBackground(session) },
            host: {
                drainQueued: () => o.drain?.() ?? queue.splice(0),
                emit: (e) => events.push(e),
                ui: {
                    approvePlan: async (plan: string) => {
                        shown.push(plan);
                        const a = o.answers?.shift() ?? { approved: false };
                        return typeof a === "function" ? a() : a;
                    },
                    ...(o.ask ? { askWhileWorking: o.ask } : {}),
                } as any,
                ...(o.adopts === false ? {} : { wake: (w: BackendWake) => void wakes.push(w) }),
            },
        });
        const setMode = (m: Mode) => {
            const from = mode;
            mode = m;
            agent.noteModeChange(from, m);
        };
        agents.push(agent);
        const run = (text: string, signal = new AbortController().signal) => {
            fakeEnv.write();
            return agent.run([{ type: "text", text }], { signal });
        };
        const adopt = (w: BackendWake) => agent.run([{ type: "text", text: w.label ?? "" }], { signal: new AbortController().signal, kind: "wake", display: w.label, adopt: w });
        /** The plans' rows: how each ended. */
        const rows = () => events.flatMap((e) => (e.type === "tool_end" && e.call.name === "ExitPlanMode" ? [{ plan: e.call.input.plan, error: Boolean(e.result.isError), said: e.result.content, summary: e.result.display?.summary }] : []));
        return { agent, session, events, wakes, shown, queue, run, adopt, setMode, mode: () => mode, rows };
    }

    describe(live ? "live" : "an app-server a turn", () => {
        test("the user approves the plan: Codex carries it out in the mode they chose", async () => {
            const a = await makeAgent({ answers: [{ approved: true, mode: "acceptEdits" }] });
            expect(await a.run("add a greeting")).toBe("done");
            expect(a.shown).toEqual([PLAN]);
            expect(a.mode()).toBe("acceptEdits");
            const [first, second, ...more] = turns();
            expect(more).toEqual([]);
            // Its own plan mode, with the thread's model and effort: neither is reset by it.
            expect(first).toMatchObject({ mode: "plan", settings: { model: "gpt-test", reasoning_effort: "high", developer_instructions: null }, sandbox: "readOnly" });
            expect(first!.text).toContain("add a greeting");
            expect(first!.text).not.toContain("Plan mode is active");
            expect(second).toMatchObject({ text: "Implement the plan.", mode: "default", settings: { model: "gpt-test", reasoning_effort: "high" }, sandbox: "dangerFullAccess" });
            // The row says it's being written, then shows the plan, and ends with the answer.
            const row = a.events.filter((e) => (e.type === "tool_call_start" && e.name === "ExitPlanMode") || ((e.type === "tool_start" || e.type === "tool_end") && e.call.name === "ExitPlanMode"));
            expect(row.map((e) => e.type)).toEqual(["tool_call_start", "tool_start", "tool_end"]);
            expect(new Set(row.map((e) => ("call" in e ? e.call.id : (e as { id: string }).id))).size).toBe(1);
            expect(a.rows()).toEqual([{ plan: PLAN, error: false, said: "The user approved the plan (permission mode: Accept edits).", summary: undefined }]);
            // Another model the session goes on with has the plan in its history.
            expect(a.session.messages.map(textOf).join("\n")).toContain(PLAN);
            // Out of plan mode for good: nothing is said of it again.
            expect(await a.run("and now?")).toBe("done");
            expect(turns().at(-1)!.mode).toBeUndefined();
        });

        test("the user wants changes: Codex goes on planning with their words, and presents a new plan", async () => {
            const a = await makeAgent({ answers: [{ approved: false, feedback: "Make it French." }, { approved: true, mode: "default" }] });
            expect(await a.run("add a greeting")).toBe("done");
            expect(turns().map((t) => [t.mode, t.text.split("\n").at(-1)])).toEqual([["plan", "add a greeting"], ["plan", "Make it French."], ["default", expect.stringContaining("Implement the plan.")]]);
            expect(a.rows().map((r) => r.said)).toEqual(["The user wants changes to the plan:\nMake it French.", "The user approved the plan (permission mode: Manual)."]);
            // Another model the session goes on with knows what they said to the first one.
            expect(a.session.messages.map(textOf).join("\n")).toContain("The user didn't approve this plan, and said: Make it French.");
        });

        test("the user keeps planning: the turn is over, still in plan mode", async () => {
            const a = await makeAgent({ answers: [{ approved: false }] });
            expect(await a.run("add a greeting")).toBe("done");
            expect(a.mode()).toBe("plan");
            expect(turns()).toHaveLength(1);
            expect(a.rows()).toMatchObject([{ error: true, said: "The user rejected the plan." }]);
            // What they say next goes on in plan mode.
            expect(await a.run("shorter")).toBe("done");
            expect(turns()[1]!.mode).toBe("plan");
        });

        test("stopped while the plan waits for an answer", async () => {
            const a = await makeAgent({ answers: [() => new Promise<Answer>(() => {})] });
            const stop = new AbortController();
            const done = a.run("add a greeting", stop.signal);
            await until(() => a.shown.length === 1, "the plan");
            stop.abort();
            expect(await done).toBe("aborted");
            expect(turns()).toHaveLength(1);
            expect(a.rows()).toMatchObject([{ error: true, summary: "Interrupted" }]);
            expect(a.mode()).toBe("plan");
        });

        test("the plan is taken to another session: this one stops, and says so", async () => {
            const stop = new AbortController();
            const a = await makeAgent({ answers: [async () => (stop.abort(), { approved: false, handoff: true })] });
            expect(await a.run("add a greeting", stop.signal)).toBe("aborted");
            expect(turns()).toHaveLength(1);
            expect(a.rows().map((r) => r.said)).toEqual(["The user is carrying out this plan in another session instead."]);
        });

        test("a message sent meanwhile goes first, and its plan is the one to answer", async () => {
            const queue: string[] = [];
            const a = await makeAgent({ queue, answers: [{ approved: false }] });
            process.env.FAKE_PLAN_AFTER_MS = "100";
            const done = a.run("add a greeting");
            await until(() => a.events.some((e) => e.type === "tool_start" && e.call.name === "ExitPlanMode"), "the plan");
            queue.push("In French, please.");
            expect(await done).toBe("done");
            expect(turns().map((t) => t.mode)).toEqual(["plan", "plan"]);
            expect(turns()[1]!.text).toContain("In French, please.");
            expect(a.shown).toHaveLength(1);
            expect(a.rows().map((r) => r.said)).toEqual(["The user went on without answering this plan: keep planning.", "The user rejected the plan."]);
        });

        test("out of plan mode before the plan is written: it's shown, with nothing to answer", async () => {
            const a = await makeAgent({});
            process.env.FAKE_PLAN_MS = "150";
            const done = a.run("add a greeting");
            await until(() => a.events.some((e) => e.type === "tool_call_start" && e.name === "ExitPlanMode"), "the plan being written");
            a.setMode("acceptEdits");
            expect(await done).toBe("done");
            expect(a.shown).toEqual([]);
            expect(turns()).toHaveLength(1);
            expect(a.rows()).toMatchObject([{ plan: PLAN, error: true, said: "Plan mode had ended before the plan was written." }]);
            expect(await a.run("do it")).toBe("done");
            expect(turns()[1]!.mode).toBe("default");
        });

        test("into plan mode and out of it by hand, between turns", async () => {
            const a = await makeAgent({ mode: "default" });
            await a.run("hello");
            a.setMode("plan");
            await a.run("add a greeting");
            a.setMode("default");
            await a.run("never mind");
            await a.run("bye");
            expect(turns().map((t) => t.mode)).toEqual([undefined, "plan", "default", undefined]);
            // The CLI presents a plan its own way: no tool of Cavvy's is named.
            expect(turns()[1]!.text).toContain("Plan mode is now active.");
            expect(turns()[1]!.text).not.toContain("ExitPlanMode");
        });

        for (const says of [true, false])
            test(`a thread left in plan mode, on a new app-server (the thread's mode ${says ? "in its answer" : "unknown"})`, async () => {
                if (!says) process.env.FAKE_NO_MODES = "1";
                const a = await makeAgent({ answers: [{ approved: false }] });
                await a.run("add a greeting");
                await stopLiveCodex();
                a.setMode("default");
                await a.run("just do it");
                await a.run("and again");
                expect(turns().map((t) => t.mode)).toEqual(live || says ? ["plan", "default", undefined] : ["plan", "default", "default"]);
            });

        test("nobody to approve a plan (-p, the SDK, a sub-agent): Codex answers with it", async () => {
            const a = await makeAgent({ adopts: false });
            expect(await a.run("add a greeting")).toBe("done");
            expect(turns()).toHaveLength(1);
            expect(turns()[0]!.mode).toBeUndefined();
            expect(turns()[0]!.text).toContain("Plan mode is active");
            expect(a.shown).toEqual([]);
        });

        test("a goal: Codex doesn't go on with one in its plan mode, so it's told to only plan", async () => {
            process.env.FAKE_GOAL_TURNS = "1";
            const a = await makeAgent({ answers: [{ approved: false }] });
            await a.run("add a greeting");
            await a.run("/goal greet everyone");
            const t = turns()[1]!;
            expect(t.mode).toBe("default");
            expect(t.text).toContain("Plan mode is active");
            expect(t.text).toContain("greet everyone");
        });

        test("a goal still active on the thread as it's opened: known before the turn is planned, so Codex can go on with it", async () => {
            process.env.FAKE_GOAL_TURNS = "2";
            const a = await makeAgent({ mode: "default" });
            await a.run("/goal greet everyone");
            const before = turns().length;
            // As a run that was killed leaves it: active, on an app-server that's gone.
            await a.agent.dispose(500);
            await stopLiveCodex();
            const goals = JSON.parse(readFileSync(LOG + ".goals.json", "utf-8"));
            for (const g of Object.values<any>(goals)) Object.assign(g, { status: "active" });
            writeFileSync(LOG + ".goals.json", JSON.stringify(goals));
            const b = await makeAgent({ session: a.session, answers: [{ approved: false }] });
            const stop = new AbortController();
            const done = b.run("add a greeting", stop.signal);
            await until(() => turns().length > before, "the turn");
            stop.abort();
            await done;
            expect(turns()[before]!.mode).not.toBe("plan");
            expect(turns()[before]!.text).toContain("Plan mode is active");
        });

        test("a message Codex takes after its plan, in the same turn: the plan isn't asked about, as in its own app", async () => {
            const a = await makeAgent({ answers: [{ approved: true, mode: "default" }] });
            process.env.FAKE_PLAN_AFTER_MS = "150";
            const done = a.run("add a greeting");
            await until(() => a.rows().length === 0 && a.events.some((e) => e.type === "tool_start" && e.call.name === "ExitPlanMode"), "the plan");
            a.queue.push("Which file is it?");
            a.agent.queueChanged();
            expect(await done).toBe("done");
            expect(a.shown).toEqual([]);
            expect(turns()).toHaveLength(1);
            expect(a.rows().map((r) => r.said)).toEqual(["The user went on without answering this plan: keep planning."]);
        });

        test("a question answered after the plan, in the same turn: the plan is without the answer, so it isn't asked about", async () => {
            let answer = (_: string[] | undefined) => {};
            const a = await makeAgent({ answers: [{ approved: false }], ask: () => new Promise((r) => (answer = r)) });
            Object.assign(process.env, { FAKE_PLAN_ASKS: "Which language?", FAKE_PLAN_AFTER_MS: "2000", FAKE_STEER_WAKES: "1", FAKE_PLAN_AGAIN: "# In French" });
            const done = a.run("add a greeting");
            await until(() => a.events.some((e) => e.type === "tool_start" && e.call.name === "ExitPlanMode"), "the plan");
            answer(["French"]);
            expect(await done).toBe("done");
            expect(turns()).toHaveLength(1);
            expect(a.shown).toEqual(["# In French"]);
        });

        for (const skipped of [false, true])
            test(`a question still open as the plan's turn ends is asked first; ${skipped ? "skipped, the plan is asked about" : "its answer goes to Codex, which plans again"}`, async () => {
                const order: string[] = [];
                const a = await makeAgent({
                    answers: [async () => (order.push("plan"), { approved: false })],
                    ask: async () => {
                        await until(() => fakeLog(LOG).length > 0 && a.events.some((e) => e.type === "tool_start" && e.call.name === "ExitPlanMode"), "the plan");
                        await Bun.sleep(60);
                        order.push("question");
                        return skipped ? undefined : ["French"];
                    },
                });
                process.env.FAKE_PLAN_ASKS = "Which language?";
                expect(await a.run("add a greeting")).toBe("done");
                expect(order).toEqual(["question", "plan"]);
                expect(turns().map((t) => t.mode)).toEqual(skipped ? ["plan"] : ["plan", "plan"]);
                if (!skipped) expect(turns()[1]!.text).toContain('Answer to "Which language?": French');
                expect(a.rows().map((r) => r.said)).toEqual([...(skipped ? [] : ["The user went on without answering this plan: keep planning."]), "The user rejected the plan."]);
            });

        test("what the user says as they decline a command, after the plan: the plan is without it, so it isn't asked about", async () => {
            const a = await makeAgent({ answers: [{ approved: true, mode: "default" }] });
            Object.assign(process.env, { FAKE_PLAN_AFTER_MS: "2000", FAKE_STEER_WAKES: "1" });
            const done = a.run("add a greeting");
            await until(() => a.events.some((e) => e.type === "tool_start" && e.call.name === "ExitPlanMode"), "the plan");
            const client = (await clientFor("codex")) as any;
            const turn = live ? client.live.pool.list()[0].adapter.conn : [...client.turns][0];
            expect(turn.requests.decision({ allow: false, message: "Write it in French.", fromUser: true }, "cmd-1", undefined)).toBe("decline");
            expect(await done).toBe("done");
            expect(a.shown).toEqual([]);
            expect(a.rows().map((r) => r.said)).toEqual(["The user went on without answering this plan: keep planning."]);
        });

        test("a Codex that doesn't say what the thread's goal is: it's told in words to only plan, as before", async () => {
            process.env.FAKE_NO_GOALS = "1";
            const a = await makeAgent({ answers: [{ approved: true, mode: "default" }] });
            expect(await a.run("add a greeting")).toBe("done");
            expect(turns()[0]!.mode).toBeUndefined();
            expect(turns()[0]!.text).toContain("Plan mode is active");
            expect(a.shown).toEqual([]);
        });

        if (live)
            test("a plan Codex writes in a turn of its own, then the user's prompt goes into that turn: the plan isn't asked about once the turn is taken over", async () => {
                const env = { FAKE_CODEX_SCENARIOS: "bg,plan,cmd", FAKE_BG_MS: "100", FAKE_PLAN_AFTER_MS: "1500", FAKE_STEER_WAKES: "1", FAKE_ONE_TURN: "1" };
                Object.assign(process.env, env);
                const a = await makeAgent({ answers: [{ approved: true, mode: "default" }] });
                expect(await a.run("start it")).toBe("done");
                await until(() => a.wakes.length > 0 && turns().length === 2, "Codex's own turn");
                expect(turns()[1]!.mode).toBe("plan");
                await Bun.sleep(200);
                expect(await a.run("In French, please.")).toBe("done");
                await a.adopt(a.wakes[0]!);
                expect(a.shown).toEqual([]);
                expect(a.rows().map((r) => r.said)).toEqual(["The user went on without answering this plan: keep planning."]);
            });

        test("two plans in one turn, a message of the user's between them: each keeps its own row, and the last is asked about", async () => {
            const a = await makeAgent({ answers: [{ approved: false }] });
            Object.assign(process.env, { FAKE_PLAN_AFTER_MS: "2000", FAKE_STEER_WAKES: "1", FAKE_PLAN_AGAIN: "# In French" });
            const done = a.run("add a greeting");
            await until(() => a.events.some((e) => e.type === "tool_start" && e.call.name === "ExitPlanMode"), "the plan");
            a.queue.push("In French, please.");
            a.agent.queueChanged();
            expect(await done).toBe("done");
            expect(turns()).toHaveLength(1);
            expect(a.shown).toEqual(["# In French"]);
            expect(a.rows().map((r) => [r.plan, r.said])).toEqual([
                [PLAN, "The user went on without answering this plan: keep planning."],
                ["# In French", "The user rejected the plan."],
            ]);
            const ids = a.events.flatMap((e) => (e.type === "tool_end" && e.call.name === "ExitPlanMode" ? [e.call.id] : []));
            expect(new Set(ids).size).toBe(2);
        });

        test("into plan mode while the thread is being resumed: a goal active on it is still known first", async () => {
            process.env.FAKE_GOAL_TURNS = "2";
            const a = await makeAgent({ mode: "default" });
            await a.run("/goal greet everyone");
            const before = turns().length;
            await a.agent.dispose(500);
            await stopLiveCodex();
            const goals = JSON.parse(readFileSync(LOG + ".goals.json", "utf-8"));
            for (const g of Object.values<any>(goals)) Object.assign(g, { status: "active" });
            writeFileSync(LOG + ".goals.json", JSON.stringify(goals));
            process.env.FAKE_SLOW_RESUME = "150";
            const b = await makeAgent({ session: a.session, mode: "default", answers: [{ approved: false }] });
            const stop = new AbortController();
            const done = b.run("add a greeting", stop.signal);
            const resumes = () => fakeLog(LOG).filter((l: any) => l.received?.method === "thread/resume").length;
            await until(() => resumes() > 0, "the resume");
            b.setMode("plan");
            await until(() => turns().length > before, "the turn");
            stop.abort();
            await done;
            expect(turns()[before]!.mode).not.toBe("plan");
            expect(turns()[before]!.text).toContain("Plan mode is active");
        });

        test("a message that has to wait for the turn's end (an image Codex refused then) goes before the plan is asked about", async () => {
            const waiting = { text: "Like this picture.", refused: 0 };
            const image = { type: "image" as const, mediaType: "image/png", data: "iVBORw0KGgo=" };
            let queued = false;
            const a = await makeAgent({
                answers: [{ approved: true, mode: "default" }],
                drain: () => (queued ? [{ text: waiting.text, admission: "go" as const, attachments: [image], transaction: { accepted: () => true, refused: () => void waiting.refused++ } }] : []),
            });
            process.env.FAKE_PLAN_AFTER_MS = "150";
            process.env.FAKE_STEER_FAIL = "1";
            const done = a.run("add a greeting");
            await until(() => a.events.some((e) => e.type === "tool_start" && e.call.name === "ExitPlanMode"), "the plan");
            queued = true;
            a.agent.queueChanged();
            expect(await done).toBe("done");
            expect(waiting.refused).toBeGreaterThan(0);
            expect(a.shown).toEqual([]);
            expect(a.rows().map((r) => r.said)).toEqual(["The user went on without answering this plan: keep planning."]);
        });

        test("one Codex refused, then taken out of the queue again: nothing waits, so the plan is asked about", async () => {
            const image = { type: "image" as const, mediaType: "image/png", data: "iVBORw0KGgo=" };
            let queued = false;
            const a = await makeAgent({
                answers: [{ approved: false }],
                drain: () => (queued ? [{ text: "Like this picture.", admission: "go" as const, attachments: [image], transaction: { accepted: () => true, refused: () => void (queued = false) } }] : []),
            });
            process.env.FAKE_PLAN_AFTER_MS = "150";
            process.env.FAKE_STEER_FAIL = "1";
            const done = a.run("add a greeting");
            await until(() => a.events.some((e) => e.type === "tool_start" && e.call.name === "ExitPlanMode"), "the plan");
            queued = true;
            a.agent.queueChanged();
            expect(await done).toBe("done");
            expect(a.shown).toEqual([PLAN]);
            expect(a.rows().map((r) => r.said)).toEqual(["The user rejected the plan."]);
        });

        if (live)
            test("Codex told of a finished background command after its plan: that isn't the user going on, so the plan is asked about", async () => {
                process.env.FAKE_PLAN_AFTER_MS = "200";
                const a = await makeAgent({ answers: [{ approved: false }] });
                const done = a.run("add a greeting");
                await until(() => a.events.some((e) => e.type === "tool_start" && e.call.name === "ExitPlanMode"), "the plan");
                ((await clientFor("codex")) as any).live.pool.list()[0].adapter.conn.addNote({ text: "The background command `sleep 1` has finished.", label: "Background command finished", wake: true });
                expect(await done).toBe("done");
                expect(fakeLog(LOG).filter((l: any) => l.received?.method === "turn/steer")).toHaveLength(1);
                expect(a.shown).toEqual([PLAN]);
                expect(a.rows().map((r) => r.said)).toEqual(["The user rejected the plan."]);
            });

        test("into plan mode while Codex works, then the plan approved: the next prompt doesn't say plan mode is on", async () => {
            const a = await makeAgent({ mode: "default", answers: [{ approved: true, mode: "acceptEdits" }] });
            process.env.FAKE_SLOW_TURN_START = "100";
            const done = a.run("add a greeting");
            await until(() => turns().length === 1, "the turn");
            a.setMode("plan");
            expect(await done).toBe("done");
            expect(a.shown).toEqual([PLAN]);
            delete process.env.FAKE_SLOW_TURN_START;
            await a.run("thanks");
            expect(turns().at(-1)!.text).toContain("thanks");
            expect(turns().at(-1)!.text).not.toContain("Plan mode is now active");
        });

        test("Codex gone after its plan, before its turn ended: nothing could carry it out, so it isn't asked about", async () => {
            process.env.FAKE_CRASH_FILE = LOG + ".crash";
            process.env.FAKE_PLAN_AFTER_MS = "5000";
            const a = await makeAgent({ answers: [{ approved: true, mode: "default" }] });
            const done = a.run("add a greeting");
            await until(() => a.events.some((e) => e.type === "tool_start" && e.call.name === "ExitPlanMode"), "the plan");
            writeFileSync(LOG + ".crash", "");
            expect(await done).toBe("error");
            expect(a.shown).toEqual([]);
            expect(a.rows()).toMatchObject([{ error: true, said: "Codex stopped before the plan could be answered.", summary: "Interrupted" }]);
        });

        if (live)
            test("the app-server let go while the plan waits (idle too long): the answer goes to a new one, and only that one takes what's sent next", async () => {
                const client = (await clientFor("codex")) as any;
                const held = () => client.live?.pool.list()[0];
                let old: any;
                const a = await makeAgent({
                    answers: [
                        async () => {
                            old = held().adapter.conn;
                            expect(held().reapable()).toBe(true);
                            await held().stop();
                            return { approved: true, mode: "acceptEdits" };
                        },
                    ],
                });
                let steers = 0;
                expect(await a.run("add a greeting")).toBe("done");
                const steer = old.steers.steerQueued.bind(old.steers);
                old.steers.steerQueued = () => (steers++, steer());
                a.agent.queueChanged();
                expect(steers).toBe(0);
                expect(turns().map((t) => t.mode)).toEqual(["plan", "default"]);
                expect(a.rows()).toMatchObject([{ error: false }]);
                expect(a.events.filter((e) => e.type === "notice" && e.level !== "info")).toEqual([]);
            });

        test("Codex fails before the plan is answered: no card is left waiting", async () => {
            process.env.FAKE_CODEX_SCENARIOS = "plan,usage-limit";
            const a = await makeAgent({ answers: [{ approved: true, mode: "default" }] });
            expect(await a.run("add a greeting")).toBe("error");
            expect(a.rows()).toMatchObject([{ error: false }]);
            expect(turns()).toHaveLength(2);
        });
    });
}
