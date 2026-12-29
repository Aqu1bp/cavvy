// #408 in the terminal app: an account switch lets the CLI's process go, and the turns it started by itself that
// wait to be taken over go with it. What they reported is still shown and told to the model (#305); a message of
// the user's one of them answers goes back to the prompt, once.

import { afterAll, expect, test } from "bun:test";
import { realpathSync } from "fs";
import { isolate, tempDir } from "./helpers/isolate";
import type { AssistantMessage, ChatRequest } from "../src/providers/types";
import type { BackendWake } from "../src/backends/types";

const { cleanup } = isolate();
const { App } = await import("../src/ui/app");
const { Session } = await import("../src/agent/session");
const { addAccount } = await import("../src/providers/accounts");
const { stripAnsi } = await import("../src/ui/ansi");
afterAll(cleanup);

const MODEL = { provider: "test", id: "m1", name: "Test model" } as any;
const work = addAccount("claude-code", { id: "work-408", name: "Work" });

/** An app on a fake model that answers each request, keeping what it was sent. */
function testApp() {
    const cwd = realpathSync(tempDir("wakes-tui-account-"));
    const app = new App({ cwd, trusted: true, mode: "default", allowBypass: false, startupNotes: [] });
    const printed: string[] = [];
    const print = (l: string | string[] | ((cols: number) => string[])) => (printed.push(...(typeof l === "function" ? l(100) : Array.isArray(l) ? l : [l])), {});
    (app as any).screen = { print, replace() {}, redraw() {}, setLive() {}, settle() {}, flushNow() {}, stop() {}, clearScreen() {} };
    (app as any).renderLive = () => {};
    app.session = Session.create(cwd, { persist: false });
    const requests: ChatRequest[] = [];
    app.model = MODEL;
    app.client = {
        stream: async (req: ChatRequest): Promise<AssistantMessage> => {
            requests.push(req);
            return { role: "assistant", content: [{ type: "text", text: "Done." }], provider: "test", model: "m1", stopReason: "end_turn" };
        },
        listModels: async () => [],
    } as any;
    app.makeAgent();
    const sent = () => JSON.stringify(requests.at(-1)?.messages ?? []);
    return { app, a: app as any, sent, text: () => printed.map(stripAnsi).join("\n") };
}

async function until(what: () => boolean, ms = 5000) {
    const end = Date.now() + ms;
    while (!what()) {
        if (Date.now() > end) throw new Error("timed out");
        await Bun.sleep(5);
    }
}

/** A switch under way meanwhile: the app can't start a turn, and the CLI's turn waits to be taken over. */
function waiting(a: any, w: BackendWake) {
    a.switching = new Promise(() => {});
    a.adoptWake(w);
}

test("a background report from the CLI keeps a paused resume in the terminal", async () => {
    const { app, a, sent, text } = testApp();
    try {
        expect(app.schedules.resumeAfter(Date.now() + 3_600_000)).toBeUndefined();
        const job = app.schedules.scheduler.list()[0]!;
        app.schedules.scheduler.setPaused(job.id, true);
        a.adoptWake({ provider: "claude-code", ref: "turn-auto", label: "Background task finished: Map auth" });
        await until(() => app.session.messages.some((m) => m.meta?.kind === "wake") && !app.busy);
        expect(sent()).toBe("[]");
        expect(app.schedules.scheduler.list()).toMatchObject([{ id: job.id, paused: true }]);
        expect(text()).not.toContain("you sent a message yourself");
        await app.startTurn("continue", { kind: "command" });
        expect(app.schedules.resuming).toBe(false);
        expect(sent()).toContain("continue");
    } finally {
        app.schedules.dispose();
        app.toolState.wakes?.dispose();
        app.session.release();
    }
});

test("a report waiting to be taken over is shown, and goes to the model with the next prompt", async () => {
    const { app, a, sent, text } = testApp();
    waiting(a, { provider: "claude-code", ref: "turn-r", label: "Background task finished: Map auth", report: "AUTH-REPORT-408" });
    await app.setAccount("claude-code", work.id);
    a.switching = undefined;
    expect(text()).toContain("AUTH-REPORT-408");
    expect(app.session.notices.some((n) => n.text.includes("Claude Code started a turn of its own") && n.text.includes("AUTH-REPORT-408"))).toBe(true);
    // Past wake's 1s deferral: it isn't taken over.
    await Bun.sleep(1300);
    expect(app.session.messages.some((m) => m.meta?.kind === "wake")).toBe(false);
    await app.startTurn("and now?");
    await until(() => !app.busy);
    expect(sent()).toContain("AUTH-REPORT-408");
});

test("with two switches overlapping, a turn that comes after the second ends but before the first's release does is still not taken over", async () => {
    const codex = addAccount("codex", { id: "work-408-cx", name: "Work" });
    const { app, a, sent } = testApp();
    let finishFirst!: () => void;
    let calls = 0;
    app.agent!.releaseAccountProcess = async () => {
        if (calls++ === 0) await new Promise<void>((r) => (finishFirst = r));
        return [];
    };
    const first = app.setAccount("codex", codex.id);
    await app.setAccount("codex", "default");
    a.adoptWake({ provider: "codex", ref: "turn-g", label: "Background command finished: bun test", report: "GAP-REPORT-408" });
    finishFirst();
    await first;
    await Bun.sleep(1300);
    expect(app.session.messages.some((m) => m.meta?.kind === "wake")).toBe(false);
    expect(app.session.notices.some((n) => n.text.includes("Codex started a turn of its own") && n.text.includes("GAP-REPORT-408"))).toBe(true);
    await app.startTurn("and now?");
    await until(() => !app.busy);
    expect(sent()).toContain("GAP-REPORT-408");
});

test("turns the earlier process starts while it's being let go of get the same: none is taken over", async () => {
    const { app, a, sent } = testApp();
    const agent = app.agent!;
    const release = agent.releaseAccountProcess.bind(agent);
    agent.releaseAccountProcess = async (provider: string) => {
        a.adoptWake({ provider: "claude-code", ref: "turn-x", label: "Background command finished: bun test", report: "TESTS-REPORT-408" });
        await Bun.sleep(1200);
        return release(provider);
    };
    await app.setAccount("claude-code", work.id);
    await Bun.sleep(1300);
    expect(app.session.messages.some((m) => m.meta?.kind === "wake")).toBe(false);
    expect(app.session.notices.some((n) => n.text.includes("TESTS-REPORT-408"))).toBe(true);
    await app.startTurn("and now?");
    await until(() => !app.busy);
    expect(sent()).toContain("TESTS-REPORT-408");
});

test("leaving a session during an account change keeps the old process's results out of the new one", async () => {
    const { app, a, text } = testApp();
    let finish!: () => void;
    app.agent!.releaseAccountProcess = async () => {
        await new Promise<void>((resolve) => { finish = resolve; });
        return [{ label: "earlier session task" }];
    };
    const first = app.setAccount("claude-code", work.id);
    app.newSession();
    const released: string[] = [];
    a.releaseForAccount = (provider: string) => released.push(provider);
    const dropped: string[] = [];
    app.agent!.dropAdopt = (w) => { dropped.push(w.ref); };
    a.wake = () => {};
    app.adoptWake({ provider: "claude-code", ref: "fresh", label: "Ready" });
    finish();
    await first;
    expect(app.session.notices).toEqual([]);
    expect(text()).not.toContain("earlier session task");
    expect(released).toEqual([]);
    expect(dropped).toEqual([]);
    app.session.release();
});

test("a failed release drops only the old account's turns and accepts the new process's next turn", async () => {
    const { app, a } = testApp();
    a.wake = () => {};
    const dropped: string[] = [];
    app.agent!.dropAdopt = (w) => { dropped.push(w.ref); };
    const arrive = (provider: string, ref: string) => app.adoptWake({ provider, ref });
    arrive("codex", "first");
    arrive("claude-code", "old");
    arrive("codex", "second");
    app.agent!.releaseAccountProcess = async () => {
        arrive("claude-code", "during");
        throw new Error("release failed");
    };
    await expect(app.setAccount("claude-code", work.id)).rejects.toThrow("release failed");
    arrive("claude-code", "new");
    expect(dropped).toEqual(["old", "during"]);
    expect([a.accounts.take().ref, a.accounts.take().ref, a.accounts.take().ref]).toEqual(["first", "second", "new"]);
    expect(a.accounts.waiting).toBe(false);
});

test("a CLI account change also covers its named instances but keeps their threads separate", async () => {
    const { app, a } = testApp();
    const { runCommand } = await import("../src/commands/index");
    const provider = "claude-code@studio";
    app.model = { ...app.model!, provider };
    app.agent!.model = app.model;
    const released: string[] = [];
    const dropped: string[] = [];
    const backend = (id: string) => ({ def: { id }, release: async () => { released.push(id); } });
    const providers = ["claude-code", provider, "codex@other"];
    // A stopped task from a different instance can have the same short id.
    app.agent!.backgroundTasks = () => [
        { provider, id: "job", label: "Busy", status: released.length ? "stopped" : "running", startedAt: 2 },
        { provider: "claude-code", id: "job", label: "Old", status: "stopped", startedAt: 1 },
    ] as ReturnType<NonNullable<typeof app.agent>["backgroundTasks"]>;
    for (const id of providers) (app.agent as any).backendsUsed.add(backend(id));
    a.wake = () => {};
    app.agent!.dropAdopt = (w) => { dropped.push(w.ref); };
    for (const id of providers) app.adoptWake({ provider: id, ref: id });
    await runCommand(app, `/account ${work.id}`);
    expect(app.session.accountId(provider)).toBe(work.id);
    expect(released).toEqual(["claude-code", provider]);
    expect(app.session.notices.at(-1)?.stopped?.tasks).toEqual([{ label: "Busy" }]);
    expect(dropped).toEqual(["claude-code", provider]);
    expect(a.accounts.take()?.ref).toBe("codex@other");
    expect(a.accounts.waiting).toBe(false);
});

test("a sign-in after a stopped turn resumes work once, unless the user already went on", async () => {
    const { app, a } = testApp();
    const waits: ((done: boolean) => void)[] = [];
    const woken: string[] = [];
    a.toolState.wakes.push = (w: { key: string }) => woken.push(w.key);
    a.signIns.ask = async (req: { account: string }, then: (done: boolean) => void) => {
        expect(req.account).toBe("work");
        waits.push(then);
        return "later";
    };
    const run = app.agent!.run.bind(app.agent!);
    async function stopped() {
        app.agent!.run = async () => {
            app.agent!.signedOutStop = { target: "claude", account: "work", advice: "Sign in first" };
            return "error";
        };
        await app.startTurn("Do the work");
        app.agent!.run = run;
        expect(waits).toHaveLength(1);
        return waits.shift()!;
    }
    try {
        const first = await stopped();
        await app.startTurn("An update from a watch", { kind: "wake" });
        first(true);
        expect(woken).toEqual(["sign-in-carry:claude"]);
        const second = await stopped();
        await app.startTurn("I did that myself. Continue here.");
        second(true);
        expect(woken).toEqual(["sign-in-carry:claude"]);
        const third = await stopped();
        a.dropSignIns();
        third(true);
        expect(woken).toEqual(["sign-in-carry:claude"]);
    } finally {
        a.signIns.dispose();
        app.session.release();
    }
});

test("a sign-in that finishes opening after a session switch can't show its old error", async () => {
    const { app, a, text } = testApp();
    let finish!: (result: string) => void;
    a.signIns.ask = () => new Promise<string>((resolve) => (finish = resolve));
    app.agent!.run = async () => {
        app.agent!.signedOutStop = { target: "claude", account: "", advice: "Old turn advice" };
        return "error";
    };
    await app.startTurn("Start");
    expect(finish).toBeFunction();
    a.dropSignIns();
    finish("cannot");
    await Bun.sleep(0);
    expect(text()).not.toContain("Old turn advice");
    app.session.release();
});

test("after idle compaction yields, a CLI turn still waits for a terminal dialog, even without any tool events", async () => {
    const { app, a } = testApp();
    const seen: string[] = [];
    app.startTurn = async (text, opts) => {
        seen.push(`${opts?.adopt?.ref} ${opts?.kind} ${text}`);
    };
    let done!: () => void;
    a.idleDone = new Promise<void>((resolve) => (done = resolve));
    a.idleCompacting = true;
    a.abort = new AbortController();
    app.adoptWake({ provider: "test", ref: "first", label: "  Report  " });
    expect(a.abort.signal.aborted).toBe(true);
    expect(seen).toEqual([]);
    a.dialogs.push({});
    a.idleCompacting = false;
    done();
    await Bun.sleep(0);
    expect(seen).toEqual([]);
    a.dialogs.pop();
    await until(() => seen.length > 0);
    expect(seen).toEqual(["first wake Report"]);
    expect(app.toolState.wakes!.size).toBe(0);
});

test("a CLI turn and a tool report both wait for a queued prompt, then the CLI goes first", async () => {
    const { app, a } = testApp();
    const seen: string[] = [];
    app.startTurn = async (_, opts) => {
        seen.push(opts?.display ?? "");
    };
    const queue = app.toolState.wakes!;
    try {
        a.queued.push({ mode: "queue", text: "First", attachments: new Map() });
        queue.push({ source: "monitor", label: "Build", text: "Build finished" });
        app.adoptWake({ provider: "test", ref: "first", label: "Result" });
        expect(seen).toEqual([]);
        expect(queue.size).toBe(1);
        a.queued.shift();
        a.wake();
        expect(seen).toEqual(["Result"]);
        expect(queue.size).toBe(1);
        a.wake();
        a.wake();
        expect(seen).toEqual(["Result", "Build"]);
        expect(queue.size).toBe(0);
    } finally {
        queue.dispose();
    }
});
