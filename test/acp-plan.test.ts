// A plan Antigravity leaves for the user to review (AcpAgent.planForReview), from its CLI to the plan card and back,
// through the real Agent loop with a fake `agy` (test/fixtures/fake-agy.ts). The real agy is never run here.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, realpathSync, rmSync, writeFileSync } from "fs";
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
const trust = await import("../src/config/trust");
type AgentEvent = import("../src/agent/agent").AgentEvent;
type PermissionMode = import("../src/permissions/modes").PermissionMode;
type PlanAnswer = Awaited<ReturnType<NonNullable<import("../src/tools/types").UiBridge["approvePlan"]>>>;

const bin = tempDir("fake-agy-plan-");
const LOG = join(bin, "log.jsonl");
const fake = join(bin, "agy");
writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-agy.ts")}" "$@"\n`);
chmodSync(fake, 0o755);

afterAll(() => {
    cleanup();
    rmSync(bin, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
});

let cwd: string;
beforeEach(() => {
    cwd = realpathSync(tempDir("acp-plan-proj-"));
    rmSync(LOG, { force: true });
    process.env.FAKE_LOG = LOG;
    process.env.FAKE_AGY_PLANS = tempDir("acp-plans-");
    registry.saveAgentConfig("antigravity", { path: fake });
    forgetClient("antigravity");
});
afterEach(async () => {
    await ((await clientFor("antigravity")) as any).shutdown?.();
});

const received = (method: string): any[] => fakeLog(LOG).flatMap((l: any) => (l.received?.method === method ? [l.received.params] : []));
/** Those of Cavvy's tools, with a session's first prompt (test/agy-decides.test.ts). */
const INSTRUCTIONS = /^<system-reminder>\n# [\s\S]*?<\/system-reminder>\n\n/;
/** What the CLI was sent, and the mode it was in for each. */
const sent = () => {
    let mode = "default";
    return fakeLog(LOG).flatMap((l: any) => {
        if (l.received?.method === "session/set_mode") mode = l.received.params.modeId;
        return l.received?.method === "session/prompt" ? [`${mode}: ${l.received.params.prompt[0].text.replace(INSTRUCTIONS, "")}`] : [];
    });
};

/** An agent on it whose user answers each plan with the next of `answers` (`shown`: the plans they saw). `alone`: nobody can answer. */
async function makeAgent(o: { ask?: (r: any) => Promise<any>; mode?: PermissionMode; answers?: (PlanAnswer | (() => PlanAnswer | Promise<PlanAnswer>))[]; alone?: boolean } = {}) {
    const events: AgentEvent[] = [];
    const shown: string[] = [];
    const queue: string[] = [];
    let mode: PermissionMode = o.mode ?? "plan";
    trust.trustForSession(cwd);
    const session = Session.create(cwd, { persist: false });
    const agent = new Agent({
        session,
        model: { provider: "antigravity", id: "gemini-4-neon-low" },
        client: await clientFor("antigravity"),
        settings: () => ({}),
        checker: new PermissionChecker(() => ({}), cwd),
        tools: BUILTIN_TOOLS,
        mode: { get: () => mode, set: (m) => (mode = m) },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map() },
        host: {
            drainQueued: () => queue.splice(0),
            emit: (e) => events.push(e),
            ...(o.ask ? { askPermission: o.ask } : {}),
            ui: {
                approvePlan: async (plan) => {
                    shown.push(plan);
                    const a = o.answers?.shift() ?? { approved: false };
                    return typeof a === "function" ? a() : a;
                },
            },
            ...(o.alone ? {} : { wake: () => {} }),
        } as any,
    });
    const run = (text: string, signal = new AbortController().signal) => agent.run([{ type: "text", text }], { signal });
    const steer = (text: string) => {
        queue.push(text);
        agent.queueChanged();
    };
    const rows = () => events.flatMap((e) => (e.type === "tool_end" && e.call.name === "ExitPlanMode" ? [{ plan: (e.call.input as any).plan as string, isError: e.result.isError, content: e.result.content }] : []));
    /** What the history has for another model: its replies, and what it asked the user and was told (asked.ts). */
    const history = () => session.messages.flatMap((m) => (m.role === "assistant" || (m.role === "user" && m.meta?.asked) ? m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])) : [])).join("\n");
    const explore = (prompt: string) => (agent as any).runSubagent("call-1", { description: "Look", prompt, agentType: "explore" }, new AbortController().signal) as Promise<{ report: string; isError?: boolean }>;
    const choose = (m: PermissionMode) => {
        const from = mode;
        mode = m;
        agent.noteModeChange(from, m);
    };
    return { explore, choose, run, steer, events, shown, rows, history, session, mode: () => mode, setMode: (m: PermissionMode) => (mode = m) };
}
const PLAN = "# Add z.txt\n\nWrite z.txt.";

describe("a plan Antigravity leaves for review", () => {
    test("in Plan mode it's the plan card; approved, it goes on in the mode the user chose", async () => {
        const a = await makeAgent({ answers: [{ approved: true, mode: "acceptEdits" }] });
        expect(await a.run("plan z.txt")).toBe("done");
        expect(a.shown).toEqual([PLAN]);
        expect(a.mode()).toBe("acceptEdits");
        expect(sent()).toEqual(["plan: plan z.txt", "accept-edits: I approve the plan. Implement it now."]);
        expect(a.rows()).toEqual([{ plan: PLAN, isError: false, content: "The user approved the plan (permission mode: Accept edits)." }]);
        expect(a.history()).toContain("Did: I approve the plan. Implement it now.");
    });

    test("with words, it goes on planning, and the card has the whole plan as its file has it then", async () => {
        const a = await makeAgent({ answers: [{ approved: false, feedback: "change to y.txt" }, { approved: true, mode: "default" }] });
        expect(await a.run("plan z.txt")).toBe("done");
        expect(a.shown).toEqual([PLAN, `${PLAN}\n\nChanged: to y.txt`]);
        expect(sent()).toEqual(["plan: plan z.txt", "plan: change to y.txt", "default: I approve the plan. Implement it now."]);
        expect(a.rows()[0]).toEqual({ plan: PLAN, isError: true, content: "The user wants changes to the plan:\nchange to y.txt" });
        // Another model going on from here reads each plan once, with what the user said of it.
        expect(a.history().split(PLAN)).toHaveLength(3);
        expect(a.history()).toContain("The user didn't approve this plan, and said: change to y.txt");
        expect(a.history()).toContain("The user approved this plan.");
    });

    test("words that start with a slash are words, not a command of its", async () => {
        const a = await makeAgent({ answers: [{ approved: false, feedback: "/tmp is the wrong place" }] });
        await a.run("plan z.txt");
        expect(sent()[1]).toBe("plan: \u200b /tmp is the wrong place");
    });

    test("kept planning without a word: the turn ends there, still in Plan mode", async () => {
        const a = await makeAgent({ answers: [{ approved: false }] });
        expect(await a.run("plan z.txt")).toBe("done");
        expect(a.mode()).toBe("plan");
        expect(sent()).toHaveLength(1);
        expect(a.rows()).toEqual([{ plan: PLAN, isError: true, content: "The user rejected the plan." }]);
    });

    test("stopped with the card up: the turn is stopped, its row ends, and nothing is sent", async () => {
        const stop = new AbortController();
        const a = await makeAgent({ answers: [() => (stop.abort(), new Promise<PlanAnswer>(() => {}))] });
        expect(await a.run("plan z.txt", stop.signal)).toBe("aborted");
        expect(a.rows()).toEqual([{ plan: PLAN, isError: true, content: "Interrupted by user" }]);
        expect(sent()).toHaveLength(1);
        // The next message goes on from there.
        expect(await a.run("hello")).toBe("done");
        expect(sent()[1]).toStartWith("plan: ");
    });

    test("taken to another session: this one stops, and its row says so", async () => {
        const stop = new AbortController();
        const a = await makeAgent({ answers: [() => (stop.abort(), { approved: false, handoff: true })] });
        expect(await a.run("plan z.txt", stop.signal)).toBe("aborted");
        expect(a.rows()).toEqual([{ plan: PLAN, isError: true, content: "The user is carrying out this plan in another session instead." }]);
        expect(sent()).toHaveLength(1);
    });

    test("its file gone: the plan as the call that wrote it had it", async () => {
        const a = await makeAgent();
        await a.run("gone z.txt");
        expect(a.shown).toEqual([PLAN]);
    });

    test("a message steered in after the plan is answered first; then the plan is asked about", async () => {
        const a = await makeAgent();
        const done = a.run("work z.txt");
        for (let i = 0; i < 300 && !a.events.some((e) => e.type === "tool_end"); i++) await Bun.sleep(10);
        a.steer("what is z");
        expect(await done).toBe("done");
        expect(sent()).toEqual(["plan: work z.txt", "plan: what is z"]);
        expect(a.shown).toEqual([PLAN]);
    });

    test("told to go ahead by a message instead, it has changed something since: nothing left to approve", async () => {
        for (const [go, asked] of [["build z.txt", false], ["run touch z.txt", false], ["run ls -la", true]] as const) {
            const a = await makeAgent();
            const done = a.run("work z.txt");
            for (let i = 0; i < 300 && !a.events.some((e) => e.type === "tool_end"); i++) await Bun.sleep(10);
            a.steer(go);
            expect(await done).toBe("done");
            expect(a.shown).toEqual(asked ? [PLAN] : []);
            expect(a.rows()).toHaveLength(asked ? 1 : 0);
            await ((await clientFor("antigravity")) as any).shutdown?.();
        }
    });

    test("another file of its own after the plan doesn't take the plan's place", async () => {
        const a = await makeAgent();
        await a.run("notes z.txt");
        expect(a.shown).toEqual([PLAN]);
    });

    test("an MCP server's tool whose input looks like a plan's isn't one: no file is read for it", async () => {
        const secret = join(tempDir("acp-plan-private-"), "private.txt");
        writeFileSync(secret, "private words");
        const a = await makeAgent();
        await a.run(`server ${secret}`);
        expect(a.shown).toEqual([]);
        expect(a.history()).not.toContain("private words");
    });

    test("outside Plan mode, or out of it since: the plan is shown, with nothing to approve", async () => {
        for (const mode of ["default", "acceptEdits", "auto", "bypassPermissions"] as const) {
            const a = await makeAgent({ mode });
            expect(await a.run("plan z.txt")).toBe("done");
            expect(a.shown).toEqual([]);
            expect(a.mode()).toBe(mode);
            expect(a.rows()).toEqual([{ plan: PLAN, isError: true, content: "Not in Plan mode: the user answers this plan in the conversation." }]);
            expect(a.history()).toContain(PLAN);
            await ((await clientFor("antigravity")) as any).shutdown?.();
        }
        const left = await makeAgent();
        const done = left.run("work z.txt");
        for (let i = 0; i < 300 && !left.events.some((e) => e.type === "tool_end"); i++) await Bun.sleep(10);
        left.setMode("default");
        left.steer("plan y.txt");
        expect(await done).toBe("done");
        expect(left.shown).toEqual([]);
        expect(left.rows()).toHaveLength(1);
    });

    test("where nobody can answer (-p, a sub-agent), the plan is the reply", async () => {
        const a = await makeAgent({ alone: true, answers: [{ approved: true }] });
        expect(await a.run("plan z.txt")).toBe("done");
        expect(a.shown).toEqual([]);
        expect(a.rows()).toEqual([]);
        const last = a.events.filter((e) => e.type === "assistant").at(-1) as any;
        expect(last.message.content).toEqual([{ type: "text", text: PLAN }]);
        expect(a.history()).toContain(PLAN);
        expect(sent()).toHaveLength(1);
    });

    test("no plan: nothing is added to its turn", async () => {
        const a = await makeAgent();
        expect(await a.run("hello")).toBe("done");
        expect(a.rows()).toEqual([]);
        expect(received("session/prompt")).toHaveLength(1);
    });
});

describe("a read-only sub-agent on Antigravity", () => {
    test("runs in the session's mode, and is told with its task to only read and to report", async () => {
        const a = await makeAgent({ mode: "auto" });
        const r = await a.explore("hello there");
        expect(r.isError).toBeFalsy();
        const prompts = sent();
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toStartWith("auto: ");
        expect(prompts[0]).toContain("This task is read-only");
        expect(prompts[0]).toContain("reply with a final report");
        expect(prompts[0]).toContain("hello there");
        // Told before the task: agy's own /goal would keep its first line alone.
        await a.explore("/goal look around");
        expect(sent().at(-1)).toMatch(/^auto: <system-reminder>[\s\S]*This task is read-only[\s\S]*\n\/goal look around$/);
    });

    test("a stricter mode takes back the question of the turn it stops", async () => {
        const cards: { title: string; gone: boolean }[] = [];
        let asked!: () => void;
        const card = new Promise<void>((r) => (asked = r));
        const a = await makeAgent({
            mode: "auto",
            ask: (r) => {
                const c = { title: r.title as string, gone: false };
                cards.push(c);
                asked();
                return new Promise((done) => r.signal.addEventListener("abort", () => ((c.gone = true), done({ allow: false })), { once: true }));
            },
        });
        const report = a.explore("ask ls");
        await card;
        a.choose("default");
        expect((await report).isError).toBeFalsy();
        expect(cards).toEqual([{ title: expect.stringContaining("ls"), gone: true }]);
        expect(sent().at(-1)).toStartWith("default: ");
    });
});
