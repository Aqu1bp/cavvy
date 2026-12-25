import { afterAll, expect, spyOn, test } from "bun:test";
import { isolate } from "./helpers/isolate";
import type { AgentEvent } from "../src/agent/agent";
import type { PermissionMode } from "../src/permissions/modes";
import type { BackendTurn, SessionHost, SteerMessage } from "../src/backends/types";

const iso = isolate();
afterAll(iso.cleanup);
const { CodexTurn } = await import("../src/backends/codex-turn");
const { getProvider } = await import("../src/providers/registry");
const { CodexAgents } = await import("../src/backends/codex-agents");
const { CodexModes } = await import("../src/backends/codex-modes");
const { CodexSteering } = await import("../src/backends/codex-steering");
const { CodexRequests } = await import("../src/backends/codex-requests");
const { CodexOutput } = await import("../src/backends/codex-output");
const { CodexPlans } = await import("../src/backends/codex-plans");
const { decodeGoal, decodeNotification, decodeThread, decodeTurn } = await import("../src/backends/codex-protocol");

const output = (): import("../src/backends/codex-items").TurnOutput => ({ texts: [], actions: [], answer: { parts: [], last: "" } });
const sink = { emit() {}, drainQueued: () => [] };
const ids = { threadId: "main", turnId: "one", itemId: "call" };
const command = { ...ids, command: "pwd", cwd: "." };
const signal = new AbortController().signal;
const rpc = { closed: false, request: async () => { throw new Error("Unexpected request"); } };

test("a Codex that isn't there to run leaves nothing to call the user's hooks", async () => {
    const mcp = await import("../src/mcp/server");
    const offered = spyOn(mcp, "registerTools");
    const { PATH, HOME } = process.env;
    Object.assign(process.env, { PATH: iso.home, HOME: iso.home });
    try {
        const t = { signal, cwd: iso.home, prompt: "go", images: [], model: { provider: "codex", id: "default" }, hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "true" }] }] }, session: { mode: () => "default", hooks: async () => undefined }, sink } as unknown as BackendTurn;
        await expect(new CodexTurn(getProvider("codex")!, t).run()).rejects.toThrow("Codex isn't installed");
        const { url, authorization } = offered.mock.results[0]!.value as ReturnType<typeof mcp.registerTools>;
        const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: authorization }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
        expect(r.status).toBe(401);
    } finally {
        Object.assign(process.env, { PATH, HOME });
        offered.mockRestore();
    }
});

test("a refused steer goes to the next turn once, even when the first turn ends too", async () => {
    const sent: unknown[] = [];
    const queue: SteerMessage[] = [{ text: "keep the tests", images: [], documents: [] }];
    const accepted: SteerMessage[] = [];
    const host = {
        ...ids, t: { signal }, status: undefined, aborted: false, output,
        plans: { passPlan() {} }, modes: { restartIfStale: () => false },
        input: (text: string) => [{ type: "text", text }],
        sink: { ...sink, drainQueued: () => queue.splice(0), steered: (messages: SteerMessage[]) => accepted.push(...messages) },
        rpc: {
            async request<T>(method: string, params: unknown) {
                sent.push({ method, params });
                if (sent.length === 1) throw new Error("turn already over");
                return {} as T;
            },
        },
    };
    const steers = new CodexSteering(host);
    steers.steerQueued();
    await steers.steering;
    steers.steersDropped("one");
    await steers.steering;
    expect(accepted).toEqual([]);
    const back = steers.takeUnsteered()!;
    expect(back.map((m) => m.text)).toEqual(["keep the tests"]);
    host.turnId = "two";
    queue.push(...back);
    expect(steers.takeUnsteered()).toBeUndefined();
    steers.steerQueued();
    await steers.steering;
    steers.steerTaken({ id: "message", type: "userMessage", content: [{ type: "text", text: "keep the tests" }] });
    steers.steersDropped();
    await steers.steering;
    expect(sent).toMatchObject([
        { method: "turn/steer", params: { expectedTurnId: "one", input: [{ text: "keep the tests" }] } },
        { method: "turn/steer", params: { expectedTurnId: "two", input: [{ text: "keep the tests" }] } },
    ]);
    expect(accepted).toHaveLength(1);
    expect(steers.takeUnsteered()).toBeUndefined();
});

test("a message Codex took counts as taken, whatever of its content can't be read", () => {
    const item = { id: "m", type: "userMessage", clientId: "mine", status: 7, content: [null, { type: "text" }, { type: "text", text: "keep" }] };
    expect(decodeNotification("item/started", { ...ids, item })?.params).toMatchObject({ item: { clientId: "mine", content: [{ type: "text", text: "keep" }] } });
    expect(decodeNotification("item/completed", { ...ids, item: { type: "userMessage", clientId: "mine" } })?.params).toMatchObject({ item: { clientId: "mine" } });
});

test("a sub-agent that outlives its parent reports under the original call", () => {
    const events: AgentEvent[] = [];
    const agents = new CodexAgents({
        threadId: "main", labels: new Map(), def: { id: "codex" }, t: {}, rpc,
        cliSession: { mode: () => "default" },
        modes: { restarting: false, interruptForMode() {}, async sendInterrupt() {}, subMode: () => "default" },
        requests: { hooked: () => false, nativeHooks: false },
        sink: { ...sink, emit: (e) => events.push(e) },
        stream: { items: new Map(), endItem() {}, patchUpdated() {} },
        forgetSub() {}, sayStoppedSubs() {}, onItemStarted() {},
        onItemCompleted(item, turn, sub) {
            sub!.answer = { turn, parts: [item.text!], last: item.text! };
        },
    });
    agents.onSubThread(decodeNotification("turn/started", { threadId: "child", turn: { id: "child-turn" } })!, "child");
    agents.claimThreads(["child"], "spawn", "Check tests");
    events.push({ type: "turn_end", reason: "done" });
    agents.onSubThread(decodeNotification("item/completed", { threadId: "child", item: { id: "answer", type: "agentMessage", text: "Passed" }, turnId: "child-turn" })!, "child");
    agents.onSubThread(decodeNotification("turn/completed", { threadId: "child", turn: { id: "child-turn", status: "completed" } })!, "child");
    agents.stop();
    expect(events).toMatchObject([
        { type: "subagent", parentId: "spawn", event: { type: "request_start" } },
        { type: "turn_end" },
        { type: "subagent", parentId: "spawn", event: { type: "text", text: "Passed" } },
        { type: "subagent", parentId: "spawn", event: { type: "turn_end", reason: "done" } },
    ]);
});

test("a sub-agent's end in words we don't know is no success: neither its chip nor the user's hook says it's done", () => {
    const ended = (status?: string) => {
        const events: AgentEvent[] = [];
        const hooks: string[] = [];
        const agents = new CodexAgents({
            threadId: "main", labels: new Map(), def: { id: "codex" }, t: {}, rpc,
            cliSession: { mode: () => "default", hooks: async (name: string) => void hooks.push(name) },
            modes: { restarting: false, interruptForMode() {}, async sendInterrupt() {}, subMode: () => "default" },
            requests: { hooked: () => true, nativeHooks: false },
            sink: { ...sink, emit: (e: AgentEvent) => events.push(e) },
            stream: { items: new Map(), endItem() {}, patchUpdated() {} },
            forgetSub() {}, sayStoppedSubs() {}, onItemStarted() {}, onItemCompleted() {},
        } as unknown as ConstructorParameters<typeof CodexAgents>[0]);
        agents.claimThreads(["child"], "spawn", "Check tests");
        agents.onSubThread(decodeNotification("turn/started", { threadId: "child", turn: { id: "child-turn" } })!, "child");
        agents.onSubThread(decodeNotification("turn/completed", { threadId: "child", turn: { id: "child-turn", status } })!, "child");
        agents.stop();
        const end = events.at(-1) as { event?: AgentEvent };
        return [(end.event as { reason?: string }).reason, hooks.includes("SubagentStop")];
    };
    expect(["completed", "interrupted", "failed", "expired", undefined].map(ended)).toEqual([["done", true], ["aborted", false], ["error", false], ["error", false], ["error", false]]);
});

test("a stricter mode stops the announced turn before turn/start answers and requests a restart", () => {
    let mode: PermissionMode = "bypassPermissions";
    const sent: unknown[] = [];
    const host = {
        t: {}, cliSession: { mode: () => mode }, aborted: false, threadId: "main", turnId: undefined as string | undefined,
        stoppedCodex() {}, plans: { goalGoesOn: false, setGoal() {} }, agents: { subs: new Map(), stopStaleSubs() {} },
        rpc: { closed: false, proc: { async kill() {} }, async request<T>(method: string, params: unknown) { sent.push({ method, params }); return {} as T; } },
    };
    const modes = new CodexModes(host);
    try {
        modes.threadMode = mode;
        modes.turnMode = mode;
        modes.begin(mode);
        modes.started("one");
        expect(sent).toEqual([]);
        mode = "plan";
        modes.modeChanged(mode);
        expect(sent).toEqual([{ method: "turn/interrupt", params: { threadId: "main", turnId: "one" } }]);
        host.turnId = "one";
        modes.settleStarted("one", "bypassPermissions");
        modes.ownTurns.add("one");
        expect(modes.restartIfStale()).toBe(true);
        expect(modes.takeRestart()).toMatchObject({ mode: "plan" });
        expect(modes.restarting).toBe(false);
    } finally {
        modes.close();
    }
});

function requests(permission: SessionHost["permission"], emit: (e: AgentEvent) => void = () => {}, session: Partial<SessionHost> = {}, hooks?: BackendTurn["hooks"]) {
    return new CodexRequests({
        ...ids, aborted: false, status: undefined, labels: new Map(), output, sink: { ...sink, emit }, rpc,
        t: { signal, sink, cwd: ".", additionalDirectories: [], hooks },
        cliSession: { permission, mode: () => "bypassPermissions", askQuestions: async () => { throw new Error("Unexpected question"); }, ...session },
        agents: { subs: new Map(), subEmit() {}, unclaimedChanges: () => [] },
        modes: { adopted: false, interrupt() {} }, plans: {},
        steers: { steer() {}, steerTurn: async () => false, waitFor() {}, giveBack() {} },
        stream: { items: new Map(), clearAsync() {} },
        input: () => [], subAsk: () => ({}),
    });
}

test("process exit withdraws an open approval", async () => {
    let waiting: AbortSignal | undefined;
    const owner = requests((req) => new Promise((resolve) => {
        waiting = req.signal;
        waiting!.addEventListener("abort", () => resolve({ allow: false, stop: false, message: "Stopped" }));
    }));
    const response = owner.onRequest("item/commandExecution/requestApproval", command);
    expect(waiting?.aborted).toBe(false);
    owner.close();
    expect(waiting?.aborted).toBe(true);
    expect(await response).toEqual({ decision: "decline" });
});

test("malformed approvals never reach an allowing host, even in bypass", async () => {
    let asks = 0;
    const said: AgentEvent[] = [];
    const owner = requests(async () => { asks++; return { allow: true }; }, (e) => said.push(e));
    for (const bad of [null, [], {}, ...[{ command: 3 }, { command: " " }, { cwd: null }, { cwd: "a\0b" }, { threadId: [] }, { itemId: "" }, { turnId: 2 }, { networkApprovalContext: { host: [] } }].map((patch) => ({ ...command, ...patch }))]) {
        expect(await owner.onRequest("item/commandExecution/requestApproval", bad)).toEqual({ decision: "decline" });
    }
    for (const bad of [{ ...ids, grantRoot: 4 }, { ...ids, grantRoot: ".", changes: [null] }, { ...ids, grantRoot: ".", itemId: false }]) {
        expect(await owner.onRequest("item/fileChange/requestApproval", bad)).toEqual({ decision: "decline" });
    }
    for (const permissions of [null, { fileSystem: { write: ["ok", {}] } }, { network: { enabled: true }, fileSystem: { entries: [null] } }]) {
        expect(await owner.onRequest("item/permissions/requestApproval", { ...ids, cwd: ".", permissions })).toEqual({ permissions: {}, scope: "turn" });
    }
    expect(await owner.onRequest("item/tool/requestUserInput", { ...ids, questions: [{ id: "q", question: "Size?", options: [null] }] })).toEqual({ answers: {} });
    const badMcp = { ...ids, serverName: "demo", mode: "form", message: "Allow?", requestedSchema: { type: "object", properties: {} }, _meta: { codex_approval_kind: "mcp_tool_call", tool_params: [] } };
    expect(await owner.onRequest("mcpServer/elicitation/request", badMcp)).toMatchObject({ action: "decline" });
    expect(asks).toBe(0);
    // Each refusal is said, so it doesn't look like the user's own.
    expect(said).toHaveLength(19);
    expect(said[0]).toMatchObject({ type: "notice", level: "warn", message: "Refused a command from Codex that Cavvy couldn't read." });
    expect(await owner.onRequest("item/commandExecution/requestApproval", command)).toEqual({ decision: "accept" });
    expect(asks).toBe(1);
    owner.close();
});

test("bad ids, changes, goals and usage are ignored before dispatch", () => {
    expect(decodeThread({ thread: { id: [] } })).toBeUndefined();
    expect(decodeTurn({ turn: { id: " " } })).toBeUndefined();
    const cases: [string, unknown][] = [
        ["turn/started", { ...ids, turn: { id: 7 } }],
        ["item/started", { ...ids, item: { type: "fileChange", id: "a", changes: [{ path: "p", kind: { type: "update", move_path: 0 }, diff: "" }] } }],
        ["item/completed", { ...ids, item: { id: [], type: "agentMessage" } }],
        ["item/agentMessage/delta", { ...ids, delta: {} }],
        ["item/fileChange/patchUpdated", { ...ids, changes: [null] }],
        ["thread/tokenUsage/updated", { ...ids, tokenUsage: { total: { inputTokens: 2 }, last: { inputTokens: -3 } } }],
        ["thread/goal/updated", { ...ids, goal: { status: "active", objective: [] } }],
        ["thread/goal/cleared", { threadId: 1 }],
    ];
    for (const [method, raw] of cases) expect(decodeNotification(method, raw)).toBeUndefined();
});

test("what Codex may leave out or word its own way still arrives", () => {
    // A warning about no thread in particular.
    expect(decodeNotification("warning", { threadId: null, message: "Slow network" })).toMatchObject({ method: "warning", params: { message: "Slow network" } });
    // A turn's end is never missed: the session would wait for it for good.
    expect(decodeNotification("turn/completed", { ...ids, turn: { id: "one", status: "expired", error: "?", rootTurnId: 4 } })).toMatchObject({ params: { turn: { id: "one", status: "unknown" } } });
    expect(decodeNotification("turn/completed", { ...ids, turn: { id: "one", status: "failed", error: { message: "No" } } })).toMatchObject({ params: { turn: { status: "failed", error: { message: "No" } } } });
    // No goal any more, whichever way it's said; counts Codex doesn't know.
    expect(decodeNotification("thread/goal/updated", { ...ids, goal: null })).toMatchObject({ params: { goal: null } });
    expect(decodeGoal(undefined)).toBeNull();
    expect(decodeNotification("thread/tokenUsage/updated", { ...ids, tokenUsage: { last: { inputTokens: 5, outputTokens: 1, cacheWriteInputTokens: null } } })).toBeDefined();
    // A tool's arguments are any JSON.
    expect(decodeNotification("item/started", { ...ids, item: { id: "a", type: "mcpToolCall", server: "s", tool: "t", arguments: ["x"] } })).toBeDefined();
});

test("a message without its thread or turn is the main one's; an end needn't repeat its start", () => {
    expect(decodeNotification("turn/completed", { turn: { id: "one", status: "completed" } })).toMatchObject({ params: { turn: { id: "one" } } });
    expect(decodeNotification("thread/compacted", {})).toMatchObject({ method: "thread/compacted" });
    expect(decodeNotification("item/completed", { threadId: "main", item: { id: "u", type: "userMessage", clientId: "steer" } })).toMatchObject({ params: { item: { clientId: "steer" } } });
    expect(decodeNotification("item/completed", { ...ids, item: { id: "a", type: "commandExecution", status: "completed", exitCode: 0, aggregatedOutput: "ok" } })).toBeDefined();
    expect(decodeNotification("item/completed", { ...ids, item: { id: "a", type: "fileChange", status: "completed" } })).toBeDefined();
    // A goal in a state we don't know is still the goal.
    expect(decodeGoal({ objective: "Check tests", status: "pending", createdAt: "soon", tokensUsed: -1 })).toEqual({ objective: "Check tests", status: "pending", createdAt: undefined, tokensUsed: undefined });
});

test("a question without an id, and a form without fields, reach the user", async () => {
    const asked: string[] = [];
    const owner = requests(async () => ({ allow: false, stop: false, message: "" }), undefined, { askQuestions: async (qs) => (asked.push(qs[0]!.question), ["Accept"]).map((x) => [x]).slice(-1) });
    expect(await owner.onRequest("item/tool/requestUserInput", { ...ids, questions: [{ question: "Which branch?" }] })).toEqual({ answers: { "0": { answers: ["Accept"] } } });
    expect(await owner.onRequest("mcpServer/elicitation/request", { ...ids, serverName: "demo", mode: "form", message: "Proceed?", requestedSchema: { type: "object" } })).toMatchObject({ action: "accept" });
    expect(asked).toEqual(["Which branch?", "The demo MCP server asks: Proceed?"]);
    owner.close();
});

test("an approval that leaves out what it needn't say is asked about, not refused", async () => {
    const asked: string[] = [];
    const said: AgentEvent[] = [];
    const owner = requests(async (req) => { asked.push(req.toolName); return { allow: true }; }, (e) => said.push(e));
    const permissions = { network: { enabled: true }, fileSystem: null, other: null };
    expect(await owner.onRequest("item/permissions/requestApproval", { ...ids, permissions })).toEqual({ permissions, scope: "turn" });
    const call = { ...ids, serverName: "demo", mode: "form", message: 'Allow demo to run tool "list"?', requestedSchema: { type: "object", properties: {} } };
    expect(await owner.onRequest("mcpServer/elicitation/request", { ...call, _meta: { codex_approval_kind: "mcp_tool_call" } })).toMatchObject({ action: "accept" });
    expect(asked).toEqual(["Codex permissions", "mcp__demo__list"]);
    expect(said).toEqual([]);
    owner.close();
});

test("network access for a host only is asked about as any command is", async () => {
    const asked: unknown[] = [];
    const network = { ...ids, itemId: "call", command: null, cwd: null, networkApprovalContext: { host: "example.com", protocol: "https" } };
    const said = { signal: expect.anything(), toolName: "Bash", reason: "It needs network access to example.com.", callId: "call" };
    const owner = requests(async (req) => { asked.push(req); return { allow: true }; });
    expect(await owner.onRequest("item/commandExecution/requestApproval", network)).toEqual({ decision: "accept" });
    expect(asked).toEqual([expect.objectContaining({ ...said, input: { command: "", description: undefined } })]);
    // Asked from another folder: the rules see which.
    await owner.onRequest("item/commandExecution/requestApproval", { ...network, cwd: "/" });
    expect(asked[1]).toMatchObject({ input: { command: "cd '/' && " } });
    owner.close();
    // A PreToolUse hook that says no to every command says no to its network access too.
    const hooked: unknown[] = [];
    const guarded = requests(async () => ({ allow: true }), undefined, { hooks: async (event, call) => (hooked.push([event, call.tool_name]), { decision: "deny", messages: [], errors: [] }) }, { PreToolUse: [{ type: "command", command: "no" }] });
    expect(await guarded.onRequest("item/commandExecution/requestApproval", network)).toEqual({ decision: "decline" });
    expect(hooked).toEqual([["PreToolUse", "Bash"]]);
    guarded.close();
});

test("an invalid goal cannot replace the active goal or wake its waiter", () => {
    const events: AgentEvent[] = [];
    const plans = new CodexPlans({
        ...ids, aborted: false, t: { sink, signal }, output,
        sink: { ...sink, emit: (e) => events.push(e) }, rpc: { ...rpc, done: Promise.resolve() },
        cliSession: { mode: () => "default", setMode() {}, approvePlan: async () => ({ approved: false }) },
        modes: { started() {}, completedTurns: new Map(), stoppedForMode: new Set(), ownTurns: new Set(), goalPausedForMode: false, goalPauseOver() {}, restartIfStale: () => false, restartUnder() {}, stopTaken: () => false },
        steers: { heldOver: false, steerWaiting: false, steerQueued() {}, steerTurn: async () => false, giveBack() {} },
        threadModels: new Map(), threadEfforts: new Map(), turnDone() {}, fail() {}, ended() {}, follow() {}, input: () => [],
    });
    plans.setGoal({ objective: "Check tests", status: "active" });
    let woke = false;
    plans.goalWake = () => { woke = true; };
    plans.setGoal({ status: 1 });
    expect(woke).toBe(false);
    expect(plans.goal?.status).toBe("active");
    expect(events).toHaveLength(1);
});

test("a streamed answer is recorded once and its completion doesn't echo its text", () => {
    const events: AgentEvent[] = [];
    const out = output();
    const stream = new CodexOutput({
        ...ids, aborted: false, t: { model: { provider: "codex", id: "test" }, cwd: "." }, def: { id: "codex" },
        cliSession: {}, labels: new Map(), output: () => out, sink: { ...sink, emit: (e) => events.push(e) },
        requests: { hooked: () => false, nativeHooks: false, itemOpened() {}, ran() {}, takeRefusal: () => "" },
        agents: { claimThreads() {}, subEmit() {}, subs: new Map(), unknownThreads: () => [] },
        askAsync: () => false, steers: { steer() {} },
    });
    stream.delta(decodeNotification("item/agentMessage/delta", { ...ids, delta: "Done" })!);
    stream.onItemCompleted({ id: ids.itemId, type: "agentMessage", text: "Done" }, ids.turnId);
    expect(out.texts).toEqual(["Done"]);
    expect(events.map((e) => e.type)).toEqual(["text", "assistant"]);
});

test("an unreadable patch cannot be approved against the previous list of files", async () => {
    class Connection extends CodexTurn {
        notify(method: string, raw: unknown) {
            this.threadId = ids.threadId;
            this.onNotification(method, raw);
        }
        approve(raw: unknown) {
            return this.onRequest("item/fileChange/requestApproval", raw);
        }
    }

    const permitted: string[] = [];
    const turn = new Connection(getProvider("codex")!, {
        cwd: ".", model: { provider: "codex", id: "test" }, mode: "bypassPermissions",
        prompt: "", images: [], additionalDirectories: [], trusted: true, rules: { root: ".", deny: [], ask: [] },
        sessionKey: "test", signal, sink,
        session: {
            mode: () => "bypassPermissions", setMode() {}, usage() {}, sessionId() {},
            askQuestions: async () => undefined, approvePlan: async () => ({ approved: false }),
            async permission(req) {
                permitted.push(String(req.input.file_path));
                return { allow: true };
            },
        },
    });
    const changes = [{ path: "hello.txt", kind: { type: "add" }, diff: "Hello" }];
    turn.notify("item/started", { ...ids, item: { id: ids.itemId, type: "fileChange", changes } });
    expect(await turn.approve(ids)).toEqual({ decision: "accept" });
    turn.notify("item/fileChange/patchUpdated", { ...ids, changes: [...changes, { path: [] }] });
    expect(await turn.approve(ids)).toEqual({ decision: "decline" });
    expect(await turn.approve({ ...ids, grantRoot: "." })).toEqual({ decision: "decline" });
    expect(permitted).toEqual(["hello.txt"]);
});

test("an end whose own turnId can't be read still ends the turn, once", async () => {
    const lost: string[] = [];
    class Connection extends CodexTurn {
        async wait() {
            this.rpc = { done: new Promise<void>(() => {}) } as typeof this.rpc;
            this.threadId = ids.threadId;
            this.turnId = "one";
            this.steers.steersDropped = (turn) => void lost.push(turn!);
            const end = { threadId: ids.threadId, turnId: { id: "one" }, turn: { id: "one", status: "completed" } };
            await this.waitFor(async () => {
                // One that isn't this turn's doesn't end it.
                this.onNotification("turn/completed", { ...end, turn: { id: "other", status: "failed", error: { message: "No" } } });
                expect(this.status).toBeUndefined();
                this.onNotification("turn/completed", end);
            });
            return this.status;
        }
    }
    const turn = new Connection(getProvider("codex")!, {
        cwd: ".", model: { provider: "codex", id: "test" }, mode: "default", prompt: "", images: [], additionalDirectories: [], trusted: true,
        rules: { root: ".", deny: [], ask: [] }, sessionKey: "test", signal, sink, session: {} as BackendTurn["session"],
    });
    expect(await turn.wait()).toBe("completed");
    expect(lost).toEqual(["other", "one"]);
});
