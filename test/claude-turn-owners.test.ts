import { afterAll, expect, jest, test } from "bun:test";
import { isolate } from "./helpers/isolate";
import type { ClaudeControls } from "../src/backends/claude-protocol";
import type { SteerMessage, TurnSink } from "../src/backends/types";
import type { BackgroundTaskInfo } from "../src/backends/live/info";

const { cleanup } = isolate();
afterAll(cleanup);
const { ClaudeOutput } = await import("../src/backends/claude-output");
const { ClaudeTurn } = await import("../src/backends/claude-turn");
const { ClaudeSteering } = await import("../src/backends/claude-steering");
const { ClaudeBackground, backgroundTiming } = await import("../src/backends/claude-background");

function channel() {
    const controls: ClaudeControls = new Map();
    const exit = Promise.withResolvers<number>();
    const writes: Record<string, any>[] = [];
    const proc = {
        exited: exit.promise,
        hasExited: false,
        writable: true,
        async send(frame: unknown) {
            writes.push(frame as Record<string, any>);
            return this.writable;
        },
        async kill() { writes.push({ kill: true }); },
        async stop(graceMs?: number) { writes.push({ stop: graceMs }); },
    };
    return { proc, controls, writes, exit };
}

test("a steer splits the streamed reply and records a running call exactly once, even if the process dies", () => {
    const events: unknown[] = [];
    const out = new ClaudeOutput({ emit: (e) => events.push(e) });
    out.onStreamEvent({ type: "message_start" });
    out.onStreamEvent({ type: "content_block_delta", delta: { type: "text_delta", text: "first" } });
    out.startTool("t", "Read", {}, "Read(a)", true);
    expect(out.progress(true)).toEqual({ reason: "done", text: "first", actions: ["Read(a)"] });
    expect(out.progress(true)).toEqual({ reason: "done", text: "", actions: [] });
    out.recordText("first and last");
    out.closeOpen(false);
    expect(out.pending("t")).toBeUndefined();
    expect(out.text).toBe(" and last");
    expect(out.actions).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "tool_end", result: { content: "Claude Code stopped before this finished.", isError: true } });
});

const message = (text: string): SteerMessage => ({ text, images: [], documents: [] });

function prompts(overrides: Partial<TurnSink>) {
    const c = channel();
    const sink: TurnSink = { emit() {}, drainQueued: () => [], ...overrides };
    const steering = new ClaudeSteering(c.proc, c.controls, sink, new ClaudeOutput(sink), {
        sessionId: () => "session",
        finishing: () => false,
        sending() {},
        resetReason() {},
    }, [], new Map());
    steering.setVersion("2.1.301");
    return { ...c, steering };
}

test("a failed attachment write releases the frame gate and the delivery, leaving no answer due", async () => {
    const settled: boolean[] = [];
    const { steering, proc } = prompts({
        drainQueued: (progress) => {
            progress!();
            return [{ ...message("photo"), images: [{ type: "image", data: "YQ==", mediaType: "image/png" }], async settle(sent) { settled.push(sent); } }];
        },
    });
    proc.writable = false;
    const first = steering.deliverQueued();
    expect(steering.deliverQueued()).toBe(first);
    const gate = steering.frameGate;
    expect(gate).toBeDefined();
    expect(await first).toBe(false);
    await gate;
    expect(settled).toEqual([false]);
    expect(steering.frameGate).toBeUndefined();
    expect(steering.delivery).toBeUndefined();
    expect(steering.pending).toBe(false);
    expect(steering.active).toBe(false);
});

test("a rejected drain releases the frame gate for the next delivery", async () => {
    const { steering } = prompts({ drainQueued(progress) { progress!(); throw new Error("hook failed"); } });
    const delivery = steering.deliverQueued();
    const gate = steering.frameGate;
    expect(gate).toBeDefined();
    await expect(delivery).rejects.toThrow("hook failed");
    await gate;
    expect(steering.frameGate).toBeUndefined();
    expect(steering.delivery).toBeUndefined();
});

test("Esc returns only a confirmed withdrawal, after reading a result during cancellation", async () => {
    const abort = new AbortController();
    const returned: SteerMessage[] = [];
    const { steering, controls, writes } = prompts({
        drainQueued: () => [message("change"), message("watch")],
        fromWake: (text) => text === "watch",
        undelivered: (ms) => returned.push(...ms),
    });
    steering.listen(abort.signal);
    await steering.sendUser([]);
    await steering.deliverQueued();
    expect(writes[1]).toMatchObject({ type: "user", priority: "now" });
    expect(writes[2]).toMatchObject({ type: "user", isSynthetic: true });
    steering.onLifecycle({ state: "started", command_uuid: writes[2]!.uuid });
    abort.abort();
    expect(writes[3]!.request).toEqual({ subtype: "cancel_async_message", message_uuid: writes[1]!.uuid });
    expect(steering.endTurn({ user_message_uuid: writes[0]!.uuid })).toBe(true);
    expect(steering.waitForWithdrawal()).toBe(true);
    controls.get(writes[3]!.request_id)!({ subtype: "success", response: { cancelled: true } });
    await steering.withdrawal;
    expect(controls.size).toBe(0);
    expect(writes.slice(4)).toEqual([{ stop: 1000 }]);
    steering.returnWithdrawn();
    steering.returnWithdrawn();
    expect(returned).toEqual([message("change")]);
});

test("a process lost during withdrawal leaves no control waiting and no message to send twice", async () => {
    const abort = new AbortController();
    const returned: SteerMessage[] = [];
    const { steering, controls, writes, exit } = prompts({
        drainQueued: () => [message("change")],
        undelivered: (ms) => returned.push(...ms),
    });
    steering.listen(abort.signal);
    await steering.sendUser([]);
    await steering.deliverQueued();
    abort.abort();
    expect(controls.size).toBe(1);
    exit.resolve(1);
    await steering.withdrawal;
    steering.returnWithdrawn();
    expect(writes.at(-1)).toEqual({ kill: true });
    expect(controls.size).toBe(0);
    expect(returned).toEqual([]);
});

function backgroundRun(finish = () => {}) {
    const c = channel();
    const tasks: BackgroundTaskInfo[] = [];
    const sink = { emit() {} };
    const prompts = { active: true, pending: false, complete: true, stopped: false, async deliverQueued() { return false; } };
    const bg = new ClaudeBackground("claude-code", {
        cwd: "/project", sink,
        session: { emitSession(e) { if (e.type === "background_task") tasks.push(e.task); } },
    }, c.proc, c.controls, prompts, new ClaudeOutput(sink), {
        finishing: () => false,
        finish,
        replay(m) { bg.taskEnded(m); },
    });
    bg.tasksChanged({ tasks: [{ task_type: "local_bash", task_id: "job", description: "build" }] });
    bg.syncBackground();
    return { ...c, bg, tasks, prompts };
}

test("two stops use one request and honor the failure reported while that request was pending", async () => {
    const { bg, controls, writes, tasks } = backgroundRun();
    const a = bg.stopBackground();
    const b = bg.stopBackground(["job"]);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.request).toEqual({ subtype: "stop_task", task_id: "job" });
    bg.taskEnded({ task_id: "job", status: "failed" });
    expect(tasks.map((t) => t.status)).toEqual(["running"]);
    controls.get(writes[0]!.request_id)!({ subtype: "error" });
    expect(await Promise.all([a, b])).toEqual([{ job: "ended" }, { job: "ended" }]);
    expect(tasks.map((t) => t.status)).toEqual(["running", "failed"]);
    expect(controls.size).toBe(0);
});

test("a timed-out user stop still waits for a late answer until the process is gone", async () => {
    const { bg, controls, tasks, exit } = backgroundRun();
    jest.useFakeTimers();
    try {
        const stop = bg.stopBackground();
        jest.advanceTimersByTime(backgroundTiming.stopTimeoutMs);
        expect(await stop).toEqual({ job: "timeout" });
        expect(controls.size).toBe(1);
        expect(tasks.map((t) => t.status)).toEqual(["running"]);
        exit.resolve(1);
        bg.processGone(true);
        expect(controls.size).toBe(0);
        expect(tasks.map((t) => t.status)).toEqual(["running", "stopped"]);
        expect(tasks.at(-1)?.withProcess).toBe(true);
    } finally {
        jest.useRealTimers();
    }
});

test("idle checks share the pending drain and recheck whether another prompt started while it ran", async () => {
    const { bg, prompts } = backgroundRun();
    const drain = Promise.withResolvers<boolean>();
    prompts.active = false;
    prompts.deliverQueued = () => drain.promise;
    const checking = bg.idle();
    expect(bg.idle()).toBe(checking);
    prompts.active = true;
    drain.resolve(false);
    expect(await checking).toBe(false);
    expect(bg.checking).toBeUndefined();
    bg.stopTimers();
});

test("shutdown cancels both polling a running shell and settling a report that never came", async () => {
    let finishes = 0;
    const running = backgroundRun(() => finishes++);
    const ended = backgroundRun(() => finishes++);
    let drains = 0;
    jest.useFakeTimers();
    try {
        ended.bg.taskEnded({ task_id: "job", status: "completed" });
        for (const { prompts, bg } of [running, ended]) {
            prompts.active = false;
            prompts.deliverQueued = async () => { drains++; return false; };
            expect(await bg.idle()).toBe(false);
            bg.stopTimers();
        }
        jest.advanceTimersByTime(backgroundTiming.pollMs + backgroundTiming.settleMs);
        expect(drains).toBe(2);
        expect(finishes).toBe(0);
    } finally {
        running.bg.stopTimers();
        ended.bg.stopTimers();
        jest.useRealTimers();
    }
});

test("a watch event stays pending across an unrelated result until its lifecycle completes", async () => {
    const { steering, writes } = prompts({
        drainQueued: () => [message("watch")],
        fromWake: () => true,
    });
    await steering.sendUser([]);
    await steering.deliverQueued();
    expect(writes[1]).toMatchObject({ type: "user", isSynthetic: true });
    expect(steering.endTurn({ origin: { kind: "task-notification" } })).toBe(false);
    expect(steering.endTurn({ user_message_uuid: writes[0]!.uuid })).toBe(true);
    expect(steering.pending).toBe(true);
    expect(steering.endTurn({ user_message_uuid: writes[0]!.uuid })).toBe(false);
    expect(steering.pending).toBe(true);
    steering.onLifecycle({ state: "completed", command_uuid: writes[1]!.uuid });
    expect(steering.pending).toBe(false);
});

test("a message that waited for the turn's end, taken as Claude Code went away, goes to the next turn", async () => {
    const returned: SteerMessage[] = [];
    const next = { text: "and then this", images: [], documents: [] };
    const { steering, proc } = prompts({ drainWaiting: async () => next, undelivered: (ms) => returned.push(...ms) });
    expect(await steering.deliverQueued(true)).toBe(true);
    expect(returned).toEqual([]);
    proc.writable = false;
    expect(await steering.deliverQueued(true)).toBe(false);
    expect(returned).toEqual([next]);
});

test("messages steered in that couldn't be written are handed back; one with a photo stays queued", async () => {
    const returned: SteerMessage[] = [];
    const settled: boolean[] = [];
    const { steering, proc } = prompts({
        drainQueued: () => [message("change"), message("watch"), { ...message("photo"), async settle(sent) { settled.push(sent); } }],
        fromWake: (text) => text === "watch",
        undelivered: (ms) => returned.push(...ms),
    });
    proc.writable = false;
    expect(await steering.deliverQueued()).toBe(false);
    expect(returned.map((m) => m.text)).toEqual(["change", "watch"]);
    expect(settled).toEqual([false]);
});

test("once a follow-up couldn't be written, nothing more is taken from the queue", async () => {
    const waiting = ["first", "second"];
    const returned: SteerMessage[] = [];
    let drained = 0;
    const { steering, proc } = prompts({
        drainWaiting: async () => {
            const text = waiting.shift();
            return text ? message(text) : undefined;
        },
        drainQueued: () => {
            drained++;
            return [message("steer")];
        },
        undelivered: (ms) => returned.push(...ms),
    });
    proc.writable = false;
    expect(await steering.deliverQueued(true)).toBe(false);
    expect(returned.map((m) => m.text)).toEqual(["first"]);
    expect(waiting).toEqual(["second"]);
    expect(drained).toBe(0);
});

test("what can't be read of a sub-agent's parent or a call's input keeps its place: not the reply's words, still a call", () => {
    const events: any[] = [];
    const sub: unknown[] = [];
    const sink = { emit: (e: unknown) => events.push(e) };
    const output = new ClaudeOutput(sink);
    const turn = Object.create(ClaudeTurn.prototype);
    const parts = { sink, output, steering: { active: false }, background: { toolStarted() {}, onSubAssistant: (...a: unknown[]) => sub.push(a) } };
    for (const [k, value] of Object.entries(parts)) Object.defineProperty(turn, k, { value });
    const said = { content: [{ type: "text", text: "a step's words" }] };
    turn.onMessage({ type: "assistant", parent_tool_use_id: "agent", message: said });
    expect(sub).toEqual([["agent", said.content]]);
    // Whose it is can't be read: nobody's, and never the reply.
    for (const parent of [7, [], {}, { toString: null }, false]) {
        turn.onMessage({ type: "assistant", parent_tool_use_id: parent, message: said });
        turn.onMessage({ type: "stream_event", parent_tool_use_id: parent, event: { type: "content_block_delta", delta: { type: "text_delta", text: "a step's words" } } });
    }
    expect(sub).toHaveLength(1);
    expect(events).toEqual([]);
    expect(output.text).toBe("");
    turn.onMessage({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t", name: "Read", input: "?" }] } });
    expect(events).toMatchObject([{ type: "tool_start", call: { id: "t", name: "Read", input: {} } }]);
    expect(output.pending("t")).toBeDefined();
});

test("figures that can't be read count nothing: the session's cost and tokens stay numbers", () => {
    const events: unknown[] = [];
    const used: unknown[] = [];
    const turn = Object.create(ClaudeTurn.prototype);
    const parts = { def: { id: "claude-code" }, t: {}, steering: { stopped: false }, sink: { emit: (e: unknown) => events.push(e) }, cliSession: { usage: (...u: unknown[]) => used.push(u) } };
    for (const [k, value] of Object.entries(parts)) Object.defineProperty(turn, k, { value });
    turn.onMessage({ type: "system", subtype: "api_retry", attempt: "soon", retry_delay_ms: {} });
    expect(events).toEqual([{ type: "retry", attempt: 1, delayMs: 0, reason: "connection error" }]);
    turn.onResult({ subtype: "success", usage: { input_tokens: "bad", output_tokens: 3, cache_creation: { ephemeral_1h_input_tokens: [] } }, modelUsage: "opus" }, true);
    expect(used).toEqual([[{ inputTokens: 0, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, cost: undefined, billing: "api" }, { contextTokens: undefined, contextWindow: undefined }]]);
});
