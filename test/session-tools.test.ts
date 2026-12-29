// Only the session owns these tools. A terminal and a workspace can each
// outlive more than one session.
import { afterAll, expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";
import type { ToolState } from "../src/tools/types";

const iso = isolate();
const { App } = await import("../src/ui/app");
const { Session } = await import("../src/agent/session");
const { Engine } = await import("../src/server/engine");
const { WakeQueue } = await import("../src/agent/wakes");
const { waitForMcp } = await import("../src/mcp/manager");
const { endRun } = await import("../src/run-setup");
afterAll(iso.cleanup);

function terminal() {
    const cwd = tempDir();
    const app = new App({ cwd, trusted: true, mode: "default", allowBypass: false, startupNotes: [] });
    Object.assign(app, { screen: { print: () => ({}), replace() {}, redraw() {}, setLive() {}, settle() {}, flushNow() {} }, renderLive() {} });
    app.session = Session.create(cwd, { persist: false });
    return app;
}

function devices(state: ToolState) {
    const seen: string[] = [];
    const tabs = Promise.withResolvers<void>();
    // The server registers the actual simulator for device updates. Replacing
    // it with a fake leaves those listeners running after the test has ended.
    function watched(name: string, device?: { dispose(): Promise<void> | void }) {
        const target = device ?? { dispose() {} };
        const dispose = target.dispose.bind(target);
        target.dispose = () => {
            seen.push(name);
            const done = dispose();
            return name === "browser" ? Promise.resolve(done).then(() => tabs.promise) : done;
        };
        return target;
    }
    Object.assign(state, {
        computer: watched("computer", state.computer),
        simulator: watched("simulator", state.simulator),
        browser: watched("browser", state.browser),
        lsp: watched("lsp", state.lsp),
    });
    state.shells.set("test", { async kill(ms: number) { seen.push(`shell ${ms}`); } } as never);
    return { seen, tabs };
}

for (const action of ["clear", "resume"]) {
    test(`terminal /${action} drops the old tools and leaves only the new session's plan`, async () => {
        const app = terminal();
        const s = app.toolState;
        const { seen, tabs } = devices(s);
        const { lsp, shells, wakes } = s;
        s.approvedPlan = "First plan";
        s.fileState.set("earlier", {} as never);
        s.watchers!.set("test", { stop() { seen.push("watcher"); } } as never);
        wakes!.pause();
        wakes!.push({ source: "monitor", text: "earlier", label: "earlier" });
        s.secrets!.set("SAMPLE_KEY", "switch-fixture-45593");
        try {
            if (action === "clear") app.newSession();
            else {
                const next = Session.create(app.cwd, { persist: false });
                next.push({ role: "assistant", content: [{ type: "tool_call", id: "p", name: "ExitPlanMode", input: { plan: "Other plan" } }] } as never);
                next.push({ role: "user", content: [{ type: "tool_result", toolCallId: "p", toolName: "ExitPlanMode", content: "Approved" }] } as never);
                app.resume(next);
            }
            expect({ plan: s.approvedPlan, closed: seen.sort() }).toEqual({
                plan: action === "clear" ? undefined : "Other plan",
                closed: ["browser", "computer", "simulator", "watcher"],
            });
            expect([s.browser, s.simulator, s.computer]).toEqual([undefined, undefined, undefined]);
            expect(s.watchers!.size).toBe(0);
            expect(s.secrets!.names()).toEqual([]);
            expect(s.fileState.size).toBe(0);
            expect(s.lsp).toBe(lsp);
            expect(s.shells).toBe(shells);
            expect(s.shells.has("test")).toBe(true);
            expect(s.wakes).toBe(wakes);
            expect(wakes!.pending()).toEqual([]);
            expect(wakes!.isPaused).toBe(false);
            const next = {} as NonNullable<typeof s.browser>;
            s.browser = next;
            tabs.resolve();
            await Bun.sleep(0);
            expect(s.browser).toBe(next);
        } finally {
            tabs.resolve();
            s.wakes?.dispose();
            s.secrets?.clear();
            app.session.release();
        }
    });
}

test("terminal /copy follows the session through resume, a failed switch and clear", () => {
    const app = terminal();
    try {
        app.lastResponse = "First conversation";
        const next = Session.create(app.cwd, { persist: false });
        const reply = (text: string) => next.push({ role: "assistant", provider: "test", model: "test", content: [{ type: "text", text }] });
        reply("Older answer");
        next.push({ role: "user", content: [{ type: "text", text: "Tell me more" }] });
        reply("  New an");
        next.push({ role: "user", content: [], meta: { kind: "continuation" } });
        reply("swer  ");
        next.push({ role: "user", content: [{ type: "text", text: "Interrupted question" }] });
        reply("   ");
        app.resume(next);
        expect(app.lastResponse).toBe("New answer");
        app.resume(app.cwd + "/missing.jsonl");
        expect(app.lastResponse).toBe("New answer");
        app.newSession();
        expect(app.lastResponse).toBe("");
        app.lastResponse = "Do not carry this over";
        app.resume(Session.create(app.cwd, { persist: false }));
        expect(app.lastResponse).toBe("");
    } finally {
        app.toolState.wakes?.dispose();
        app.session.release();
    }
});

test("a failed resume leaves this session's tools alone", () => {
    const app = terminal();
    const s = app.toolState;
    const { seen, tabs } = devices(s);
    try {
        const session = app.session;
        s.approvedPlan = "First plan";
        app.resume(app.cwd + "/missing.jsonl");
        expect(app.session).toBe(session);
        expect(s.approvedPlan).toBe("First plan");
        expect(seen).toEqual([]);
    } finally {
        tabs.resolve();
        s.wakes?.dispose();
        app.session.release();
    }
});

test("a one-shot run stops all its tools and waits for the tabs before releasing the session", async () => {
    const wakes = new WakeQueue();
    const state = { shells: new Map(), wakes } as ToolState;
    const { seen, tabs } = devices(state);
    const run = {
        toolState: state,
        original: { release() { seen.push("released"); } },
        mcp: { async closeAll() { seen.push("mcp"); } },
    };
    const agent = { async dispose() { seen.push("agent"); }, turnSnapshots: { async stop() { seen.push("snapshot"); } } };
    const stopped = endRun(run as never, agent as never, undefined, () => {});
    try {
        await Bun.sleep(0);
        expect([...seen].sort()).toEqual(["agent", "browser", "computer", "lsp", "mcp", "shell 1500", "simulator", "snapshot"]);
        expect(state.shells.size).toBe(0);
        wakes.push({ source: "monitor", label: "late", text: "late" });
        expect(wakes.pending()).toEqual([]);
    } finally {
        tabs.resolve();
        await stopped;
    }
    expect(seen.at(-1)).toBe("released");
});

test("the server closes each session's tools separately and the project's MCP servers only once", async () => {
    const cwd = tempDir();
    const engine = new Engine({ listModels: async () => [] });
    const client = { subs: new Set<string>(), send() {} };
    engine.clients.add(client);
    const open = async () => {
        const { state } = await engine.handle(client, "session.create", { cwd });
        const rt = engine.runtimes.get(state.id)!;
        await rt.ready;
        return rt;
    };
    let closed = 0;
    try {
        const first = await open(), second = await open();
        const manager = first.ws.mcp;
        expect(second.ws.mcp).toBe(manager);
        const close = manager.closeAll.bind(manager);
        manager.closeAll = async () => { closed++; await close(); };
        const simulator = first.simulator;
        const { seen, tabs } = devices(first.toolState);
        expect(first.simulator).toBe(simulator);
        const stopping = (engine as any).unload(first);
        try {
            await Bun.sleep(0);
            expect(seen.sort()).toEqual(["browser", "computer", "lsp", "shell 1500", "simulator"]);
        } finally {
            tabs.resolve();
            await stopping;
        }
        expect(first.toolState.shells.size).toBe(0);
        expect(closed).toBe(0);
        expect(second.ws.mcp).toBe(manager);
    } finally {
        await engine.stop();
    }
    expect(closed).toBe(1);
});

test("MCP shutdown waits for the owner, forwards a failure and can time out", async () => {
    const close = Promise.withResolvers<void>();
    let done = false;
    const waiting = waitForMcp(close.promise).then(() => { done = true; });
    await Bun.sleep(0);
    expect(done).toBe(false);
    close.resolve();
    await waiting;
    expect(done).toBe(true);
    await expect(waitForMcp(Promise.reject(new Error("close failed")))).rejects.toThrow("close failed");
    const stalled = Promise.withResolvers<void>();
    await waitForMcp(stalled.promise, 1);
    stalled.resolve();
});
