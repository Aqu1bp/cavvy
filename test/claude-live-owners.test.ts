import { afterAll, expect, test } from "bun:test";
import type { AgentEvent } from "../src/agent/agent";
import type { CliTurn, LiveTurnConfig } from "../src/backends/claude-live";
import type { ClaudeFields, ClaudeResponse } from "../src/backends/claude-protocol";
import type { CliEvent } from "../src/backends/live/types";
import type { BackendTurn, SessionHost, SteerMessage } from "../src/backends/types";
import { isolate } from "./helpers/isolate";

const { cleanup } = isolate();
afterAll(cleanup);
const { ClaudeLivePrompts } = await import("../src/backends/claude-live-prompts");
const { ClaudeLiveRequests } = await import("../src/backends/claude-live-requests");
const { ClaudeLiveTasks } = await import("../src/backends/claude-live-tasks");
const { ClaudeLiveOutput } = await import("../src/backends/claude-live-output");
const { ClaudeLiveUsage } = await import("../src/backends/claude-live-usage");
const { claudeQuestions } = await import("../src/backends/claude-protocol");

const def = { id: "claude-code", name: "Claude Code" };
const model = { provider: def.id, id: "haiku", name: "Haiku" };
const message: SteerMessage = { text: "change", images: [], documents: [] };

async function running(steer: LiveTurnConfig["steer"]) {
    const log: unknown[] = [];
    const writes: ClaudeFields[] = [];
    const cancel = Promise.withResolvers<ClaudeResponse>();
    const t = { signal: new AbortController().signal };
    const config = { t, steer, undelivered: (parts: SteerMessage[]) => log.push(parts) };
    let cur: CliTurn | undefined;
    const prompts = new ClaudeLivePrompts({
        def, turn: () => config, ended: false, midTurnInput: true, sendNowCap: false,
        get cur() { return cur; },
        proc: {
            hasExited: false,
            async send(frame) { writes.push(frame as ClaudeFields); return true; },
            async kill() { throw Error("unexpected kill"); },
        },
        control: async (r) => {
            log.push(r);
            if (r.subtype === "cancel_async_message") return cancel.promise;
            return { request_id: "stop", subtype: "success" };
        },
        tasks: { runningAgents: () => [], escStoppedByUser() {}, due: undefined, stillDue() {} },
        events: (e) => log.push(e), emit: (e) => log.push(e), autocompact() {}, async attach() {},
    });
    const { ref } = await prompts.prompt({ text: "go", images: [] });
    expect(prompts.begin({ user_message_uuids: [ref] }, true)).toEqual({ uuids: [ref] });
    cur = { ref, kind: "user" };
    return { prompts, ref, log, writes, cancel, result() {
        const turn = cur!;
        cur = undefined;
        prompts.stillWaiting(turn, [ref], false);
        prompts.endTurn(ref, "aborted");
    } };
}

test("Esc during a drain returns recorded words, keeps attachments queued and releases the frame gate", async () => {
    const draining = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const settled: boolean[] = [];
    const { prompts, ref, writes, log } = await running(async ({ live, recording }) => {
        recording();
        draining.resolve();
        await resume.promise;
        expect(live()).toBe(false);
        return [{ text: message.text, parts: [message] }, { text: "photo", async settle(sent) { settled.push(sent); } }];
    });
    const delivery = prompts.steering.steerSoon();
    await draining.promise;
    const gate = prompts.steering.writing;
    expect(gate).toBeDefined();
    await prompts.interrupt(ref);
    resume.resolve();
    await delivery;
    await gate;
    expect(prompts.steering.writing).toBeUndefined();
    expect(writes).toHaveLength(1);
    expect(settled).toEqual([false]);
    expect(log).toEqual([{ subtype: "interrupt" }, [message]]);
});

test("a result during withdrawal waits for the answer and the handback before ending once", async () => {
    const { prompts, ref, writes, log, cancel, result } = await running(async () => [{ text: message.text, parts: [message] }]);
    await prompts.steering.steerSoon();
    expect(writes[1]).toMatchObject({ type: "user", priority: "now" });
    const uuid = writes[1]!.uuid;
    prompts.onLifecycle({ state: "queued", command_uuid: uuid });
    const stop = prompts.interrupt(ref);
    result();
    expect(log).toEqual([{ subtype: "cancel_async_message", message_uuid: uuid }, { t: "turn_ending", ref }]);
    cancel.resolve({ request_id: "cancel", subtype: "success", response: { cancelled: true } });
    await stop;
    expect(await prompts.settled()).toBe(true);
    expect(log.slice(2)).toEqual([[message], { t: "turn_ended", ref, answers: [ref], reason: "aborted" }]);
});

test("a background command ends after its turn and leaves a report for the next wake", () => {
    const events: CliEvent[] = [];
    let cur: CliTurn | undefined = { kind: "user", ref: "first" };
    const tasks = new ClaudeLiveTasks({
        def, cfg: { cwd: "." }, caps: { stopTask: true }, get cur() { return cur; },
        events: (e) => events.push(e), emit() {}, tool: () => undefined, endTool() {},
    });
    try {
        const input = { command: "pwd" };
        tasks.toolStarted({ type: "tool_use", id: "call", name: "Bash", input }, input);
        tasks.onSystem({ subtype: "task_started", tool_use_id: "call", task_id: "job", task_type: "local_bash", is_backgrounded: true, description: "location" });
        expect(events[0]).toMatchObject({ task: { kind: "shell", status: "running", command: "pwd" } });
        cur = undefined;
        tasks.onSystem({ subtype: "task_notification", task_id: "job", status: "completed", summary: "finished", handback_report: null });
        expect(events[1]).toMatchObject({ task: { id: "job", status: "done" } });
        expect(events[2]).toMatchObject({ task: { id: "job", status: "done" }, wakeDue: true });
        expect(tasks.due).toMatchObject({ label: "Background command finished: location", report: "finished" });
        tasks.takeDue();
        expect(tasks.due).toBeUndefined();
    } finally {
        tasks.close();
    }
});

test("a background command that left Claude Code's list has ended, but not by a list with an entry that can't be read", async () => {
    const { liveTiming } = await import("../src/backends/claude-protocol");
    const was = liveTiming.unlistedMs;
    liveTiming.unlistedMs = 10;
    const events: CliEvent[] = [];
    const tasks = new ClaudeLiveTasks({
        def, cfg: { cwd: "." }, caps: { stopTask: true }, cur: undefined,
        events: (e) => events.push(e), emit() {}, tool: () => undefined, endTool() {},
    });
    const state = () => events.map((e) => (e.t === "task" ? e.task.status : e.t));
    try {
        tasks.onSystem({ subtype: "background_tasks_changed", tasks: [{ task_id: "job", task_type: "local_bash", description: "build" }] });
        for (const entry of [{ task_id: 7 }, {}, null]) tasks.onSystem({ subtype: "background_tasks_changed", tasks: [entry] });
        await Bun.sleep(40);
        expect(state()).toEqual(["running"]);
        tasks.onSystem({ subtype: "background_tasks_changed", tasks: [] });
        await Bun.sleep(40);
        expect(state()).toEqual(["running", "done"]);
    } finally {
        liveTiming.unlistedMs = was;
        tasks.close();
    }
});

function controls(permission: SessionHost["permission"], cur?: CliTurn) {
    const writes: unknown[] = [];
    const notices: AgentEvent[] = [];
    const requests = new ClaudeLiveRequests({
        def, cfg: { model }, cur, ended: false, tool: () => undefined,
        proc: { hasExited: false, async send(frame) { writes.push(frame); return true; } },
        session: { mode: () => "default", permission, async askQuestions(qs) { return qs[0]?.question === "Dismissed?" ? undefined : []; }, async approvePlan() { return { approved: true }; }, setMode() {} },
        tasks: { asker: () => ({ agentType: undefined, asker: undefined, background: false }) },
        refused: (message) => notices.push({ type: "notice", level: "warn", message }),
        emit: (e) => notices.push(e), modelChanged() {}, failed() {}, reportFastMode() {}, retire() {},
    });
    return { requests, writes, notices };
}

const ask = { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pwd" }, tool_use_id: "call" };

test("process exit aborts an open permission card, ignores a late approval and settles outbound controls", async () => {
    const answer = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    const { requests, writes } = controls(async (req) => {
        signal = req.signal;
        await answer.promise;
        return { allow: true };
    });
    const waiting = requests.control({ subtype: "interrupt" });
    const reply = requests.onControlRequest({ request_id: "ask", request: ask });
    expect(signal?.aborted).toBe(false);
    requests.abort();
    requests.finish();
    expect(signal?.aborted).toBe(true);
    expect(await waiting).toBeUndefined();
    answer.resolve();
    await reply;
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ type: "control_request" });
});

test("an invalid request never reaches an allowing host and gets a refusal notice", async () => {
    let asked = 0;
    const { requests, writes, notices } = controls(async () => { asked++; return { allow: true }; });
    for (const request of [
        { ...ask, tool_name: null }, { ...ask, tool_use_id: [] }, { ...ask, input: null }, { ...ask, input: [] },
        { ...ask, input: { command: {} } }, { ...ask, tool_name: "AskUserQuestion", input: { questions: [null] } },
        { ...ask, tool_name: "ExitPlanMode", input: { plan: {} } },
    ]) {
        await requests.onControlRequest({ request_id: "bad", request });
        expect(writes.at(-1)).toMatchObject({ response: { request_id: "bad", response: { behavior: "deny" } } });
    }
    await requests.onControlRequest({ request_id: "unknown", request: { subtype: "future" } });
    expect(writes.at(-1)).toMatchObject({ response: { subtype: "error" } });
    await requests.onControlRequest({ request_id: {}, request: ask });
    expect(asked).toBe(0);
    expect(writes).toHaveLength(8);
    expect(notices).toHaveLength(9);
    for (const notice of notices) expect(notice).toMatchObject({ type: "notice", level: "warn", message: expect.stringContaining("Declined") });
});

test("a dismissed question is the user's stop; one that can't be read isn't", async () => {
    const { requests } = controls(async () => ({ allow: true }), { ref: "turn", kind: "user" } as CliTurn);
    const question = (questions: unknown[]) => requests.onControlRequest({ request_id: "q", request: { ...ask, tool_name: "AskUserQuestion", input: { questions } } });
    await question([null]);
    expect(requests.takeTurnedDown("turn")).toBe(false);
    await question([{ question: "Dismissed?", options: [] }]);
    expect(requests.takeTurnedDown("turn")).toBe(true);
    expect(requests.takeTurnedDown("turn")).toBe(false);
});

test("a question without choices is asked for the user's own words", () => {
    expect(claudeQuestions([{ question: "Which branch?" }])).toMatchObject([{ question: "Which branch?", options: [] }]);
    expect(claudeQuestions([{ question: "Which branch?", options: [null] }])).toBeUndefined();
});

test("bad stream fields and blocks do not hide good text in the same message", () => {
    const events: CliEvent[] = [];
    const out = new ClaudeLiveOutput({
        def, cfg: { cwd: ".", model }, events: (e) => events.push(e),
        steering: { toolStarted() {}, toolEnded() {} }, usage: { assistant: () => false },
        tasks: { ofBackground: () => false, onAssistant: () => false, toolStarted() {}, finishTool: () => true, toolResult: () => undefined },
    });
    out.onStreamEvent({ type: "content_block_delta", delta: { type: "text_delta", text: {} } });
    out.onAssistant({ parent_tool_use_id: null, message: { content: [null, { type: "tool_use", id: "bad", name: {} }, { type: "text", text: "kept" }] } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: { type: "assistant", message: { content: [{ type: "text", text: "kept" }] } } });
});

test("an unknown result with malformed optional usage still reports the readable tokens and failure", () => {
    const recorded: unknown[] = [];
    const usage = new ClaudeLiveUsage({
        def, cfg: { model }, stopping: () => false, control: async () => undefined, events() {}, emit() {},
        session: { usage: (u) => recorded.push(u) },
    }, new Map(), new Map());
    const result = { subtype: "future", errors: [null, "failure"], modelUsage: { haiku: null }, usage: { input_tokens: { toString: false }, output_tokens: 3 } };
    expect(usage.result(result, { ref: "first", kind: "user" }, [])).toBe("failure");
    expect(recorded[0]).toMatchObject({ inputTokens: 0, outputTokens: 3 });
});

test("a malformed tool result and a new result subtype still end the call and the turn", async () => {
    const { ClaudeConnection } = await import("../src/backends/claude-live");
    const { agentCli } = await import("../src/backends/defs");
    const { claudeRecord } = await import("../src/backends/claude-protocol");
    const sent = Promise.withResolvers<unknown>();
    const events: CliEvent[] = [];
    const proc = {
        pid: 1, hasExited: false, end() {}, async kill() {},
        async send(frame: unknown) { sent.resolve(claudeRecord(frame)?.uuid); return true; },
        async *messages() {
            const uuid = await sent.promise;
            yield { type: "system", subtype: "init", user_message_uuids: [uuid] };
            // Whose it is can't be read: a sub-agent's words, say. Never the reply.
            for (const parent of [7, [], {}, { toString: null }]) yield { type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "text", text: "a step's words" }] } };
            yield { type: "assistant", message: { content: [{ type: "tool_use", id: "read", name: "Read", input: {} }] } };
            yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read", content: [{ type: "text", text: { toString: null } }, { type: "text", text: "valid" }] }] } };
            yield { type: "result", subtype: "future", user_message_uuid: null, user_message_uuids: [uuid, null], usage: { input_tokens: { toString: false } }, errors: ["failed"] };
        },
    };
    const host: SessionHost = {
        mode: () => "default", usage() {}, setMode() {}, sessionId() {},
        async permission() { throw Error("unexpected permission"); },
        async askQuestions() { throw Error("unexpected question"); },
        async approvePlan() { throw Error("unexpected plan"); },
    };
    const t = { model, signal: new AbortController().signal, cwd: "." } as BackendTurn;
    const conn = new ClaudeConnection(proc, (e) => events.push(e), host, agentCli("claude-code")!, () => ({ t }), new Map(), new Map());
    const { ref } = await conn.prompt({ text: "go", images: [] });
    await conn.done;
    expect(JSON.stringify(events)).not.toContain("a step's words");
    expect(events.filter((e) => e.t === "turn_event" && e.event.type === "tool_end")).toMatchObject([{ event: { result: { content: "valid" } } }]);
    expect(events.filter((e) => e.t === "turn_ended")).toEqual([{ t: "turn_ended", ref, answers: [ref], reason: "error", error: "failed" }]);
});

test("a result held during a drain ends the turn when the drain comes back empty", async () => {
    const { ClaudeLiveSteering } = await import("../src/backends/claude-live-steering");
    const started = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<[]>();
    const ends: unknown[] = [];
    let cur: CliTurn | undefined = { ref: "turn", kind: "user" };
    const steering = new ClaudeLiveSteering({
        get cur() { return cur; },
        midTurnInput: true, ended: false, stopping: () => false,
        prepare: () => 1, outstanding: () => false, waiting: () => false,
        turn: () => ({ steer: () => { started.resolve(); return drained.promise; } }),
        track() { throw Error("unexpected message"); },
        async sendUser() { throw Error("unexpected write"); },
        endTurn: (ref, reason) => ends.push([ref, reason]),
    });
    const delivery = steering.steerSoon();
    await started.promise;
    cur = undefined;
    expect(steering.hold("turn", "done", true)).toBe(true);
    expect(ends).toHaveLength(0);
    drained.resolve([]);
    await delivery;
    expect(steering.held("turn")).toBe(false);
    expect(ends).toEqual([["turn", "done"]]);
});

test("a null agent and unknown optional metadata do not discard a valid permission request", async () => {
    const { requests, writes, notices } = controls(async () => ({ allow: true }));
    await requests.onControlRequest({ request_id: "valid", request: { ...ask, agent_id: null, decision_reason: null, future: [true] } });
    expect(writes).toMatchObject([{ response: { request_id: "valid", response: { behavior: "allow", updatedInput: ask.input } } }]);
    expect(notices).toEqual([]);
});

test("a malformed goal cannot clear the current one, but a null goal can", async () => {
    const { ClaudeLiveGoals } = await import("../src/backends/claude-live-goals");
    const events: AgentEvent[] = [];
    const watch = new ClaudeLiveGoals({ def, cfg: { cwd: "." }, onScreen: undefined, emit: (e) => events.push(e) });
    watch.active({ condition: "finish", iterations: null });
    watch.active({ condition: {} });
    watch.active(null);
    expect(events).toMatchObject([{ type: "goal", goal: { condition: "finish" } }, { type: "goal", goal: null }]);
});
