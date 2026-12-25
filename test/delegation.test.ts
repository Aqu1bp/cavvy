// Delegation: Claude Code and Codex hand tasks to other providers' models
// through Cavvy's MCP server, and cavvy models pick a model for the
// Task tool. Fake CLIs (test/fixtures) and a scripted model stand in for the
// real ones; nothing here runs the real CLIs or touches the network.

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { stopLiveCodex, fakeLog } from "./helpers/fake-env";

const { cleanup } = isolate();
const registry = await import("../src/providers/registry");
const { clientFor, forgetClient } = await import("../src/providers/models");
const { Agent } = await import("../src/agent/agent");
const { readOnlyBackendMode } = await import("../src/agent/backend-events");
const { Session } = await import("../src/agent/session");
const { PermissionChecker } = await import("../src/permissions/checker");
const { BUILTIN_TOOLS } = await import("../src/tools/index");
const trust = await import("../src/config/trust");
const { registerTools, serverTiming, stopServer } = await import("../src/mcp/server");
const { McpClient } = await import("../src/mcp/client");
const { McpManager } = await import("../src/mcp/manager");
const { mcpFingerprint, saveApproval } = await import("../src/mcp/approval");
const { loadSettings } = await import("../src/config/settings");
const { redact } = await import("../src/util/redact");
const { DELEGATE_TOOL, DELEGATION_LIMITS, Delegations, MCP_SERVER_NAME, delegationAvailable, nativeModel, orchestratorTools } = await import("../src/agent/delegation");
const { App } = await import("../src/ui/app");
const { runCommand } = await import("../src/commands/index");
const { stripAnsi } = await import("../src/util/ansi-text");
const { attachTiming } = await import("../src/backends/claude-protocol");
const { SecretStore } = await import("../src/agent/secrets");
const { askedText } = await import("../src/agent/asked");

type AgentEvent = import("../src/agent/agent").AgentEvent;
type PermissionRequest = import("../src/agent/agent").PermissionRequest;
type PermissionResponse = import("../src/agent/agent").PermissionResponse;
type ModelInfo = import("../src/providers/types").ModelInfo;
type ChatRequest = import("../src/providers/types").ChatRequest;
type ProviderListing = import("../src/providers/models").ProviderListing;
type ChildResult = import("../src/agent/delegation").ChildResult;
type ChildRequest = import("../src/agent/delegation").ChildRequest;

const bin = tempDir("fake-agents-");
const LOG = join(bin, "log.jsonl");

function wrapper(name: string, fixture: string): string {
    const p = join(bin, name);
    writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", fixture)}" "$@"\n`);
    chmodSync(p, 0o755);
    return p;
}
const claudeBin = wrapper("claude", "fake-claude.ts");
const codexBin = wrapper("codex", "fake-codex.ts");

afterAll(() => {
    stopServer();
    cleanup();
    rmSync(bin, { recursive: true, force: true });
    // The fakes' settings would reach other test files' fake CLIs (FAKE_LOG points into the folder just removed).
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
});

const TOOLS = ["models", "delegate", "task_status", "task_cancel"];
const TOOL_TIMEOUT_SEC = DELEGATION_LIMITS.maxWaitMs / 1000 + 300;

// ---- the other provider's model: scripted
const GEMINI: ModelInfo = { provider: "gemini", id: "gemini-test", name: "Gemini Test", contextWindow: 1_000_000 };
let script: (req: ChatRequest, n: number) => unknown;
let childRequests: ChatRequest[] = [];
const reply = (content: unknown[], stopReason = "end_turn") => ({ role: "assistant", provider: "gemini", model: "gemini-test", stopReason, content, usage: { inputTokens: 100, outputTokens: 20 } });
const say = (text: string) => reply([{ type: "text", text }]);
const use = (id: string, name: string, input: Record<string, unknown>) => reply([{ type: "tool_call", id, name, input }], "tool_use");
const childClient = {
    stream: async (req: ChatRequest) => {
        childRequests.push(req);
        return script(req, childRequests.length);
    },
    listModels: async () => [GEMINI],
};
const promptText = (req: ChatRequest) =>
    req.messages
        .filter((m) => m.role === "user")
        .flatMap((m) => m.content.flatMap((p: any) => (p.type === "text" ? [p.text as string] : [])))
        .join("\n");

/** A child that works until it's let go (or stopped). */
function gate() {
    let open!: () => void;
    const opened = new Promise<void>((r) => (open = r));
    return {
        open,
        wait: (signal?: AbortSignal) =>
            new Promise<void>((resolve, reject) => {
                void opened.then(resolve);
                if (signal?.aborted) return reject(new Error("aborted"));
                signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            }),
    };
}

async function until(cond: () => boolean, ms = 5000) {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error("timed out waiting");
        await Bun.sleep(10);
    }
}

async function resolveModel(ref: string) {
    const i = ref.indexOf(":");
    const provider = ref.slice(0, i);
    const id = ref.slice(i + 1);
    if (provider === "gemini" && ["gemini-test", "gemini-other"].includes(id)) return { model: { ...GEMINI, id }, client: childClient as any };
    if (provider === "gemini" && id === "gemini-fast") return { model: { ...GEMINI, id, supportsFastMode: true }, client: childClient as any };
    if (provider === "codex") return { model: { provider: "codex", id, ...(id === "gpt-fast" ? { supportsFastMode: true, fastModeTier: "priority" } : {}) }, client: await clientFor("codex") };
    if (provider === "claude-code") return { model: { provider: "claude-code", id }, client: await clientFor("claude-code") };
    return undefined;
}

const listing = (id: string, models: string[]): ProviderListing => ({ provider: registry.getProvider(id)!, models: models.map((m) => (id === "gemini" && m === GEMINI.id ? GEMINI : { provider: id, id: m })), status: "ok" });
let listings: ProviderListing[];

let cwd: string;
const agents: InstanceType<typeof Agent>[] = [];
beforeEach(() => {
    cwd = realpathSync(tempDir("deleg-proj-"));
    rmSync(LOG, { force: true });
    rmSync(LOG + ".tiers.json", { force: true });
    rmSync(LOG + ".usage.json", { force: true });
    process.env.FAKE_LOG = LOG;
    for (const k of ["FAKE_PROJECT_MCP", "FAKE_PROJECT_PLUGINS", "FAKE_NO_CONFIG_LAYERS", "FAKE_CODEX_SILENT", "FAKE_FINAL_TEXT", "FAKE_SUBAGENT_V2", "FAKE_PHASES", "FAKE_ELICIT", "FAKE_ELICIT_FIELDS", "FAKE_CHILD_EARLY", "FAKE_SCENARIO", "FAKE_CODEX_SCENARIO", "FAKE_CODEX_SCENARIOS", "FAKE_MCP_CALLS", "FAKE_MCP_REFUSE", "FAKE_DECLINE", "FAKE_COMMAND", "FAKE_COMMAND_SCRIPT", "FAKE_COMMAND_RAW", "FAKE_COMMAND_CWD", "FAKE_REJECT_CONFIG", "FAKE_USER_MCP", "FAKE_NO_CONFIG_READ", "FAKE_LOG_ENV", "FAKE_REVIEW_DENY", "FAKE_REVIEW_ASK"]) delete process.env[k];
    registry.saveAgentConfig("claude-code", { path: claudeBin });
    registry.saveAgentConfig("codex", { path: codexBin });
    forgetClient("claude-code");
    forgetClient("codex");
    listings = [listing("claude-code", ["default"]), listing("codex", ["gpt-test"]), listing("gemini", ["gemini-test", "gemini-other"]), listing("openrouter", ["anthropic/claude-x", "openai/gpt-x", "google/gemini-y"])];
    childRequests = [];
    script = (req) => say(`Report on: ${promptText(req)}`);
});
afterEach(async () => {
    await Promise.all(agents.splice(0).map((a) => a.dispose(1000)));
    await stopLiveCodex();
});

function logLines(): any[] {
    return fakeLog(LOG);
}
const starts = () => logLines().filter((l) => l.argv);
/** Claude Code's appended system prompt in its last start: where Cavvy's tools' instructions go (its MCP server sends it none). */
const appended = (): string => {
    const argv: string[] = starts().at(-1).argv;
    return argv[argv.indexOf("--append-system-prompt") + 1] ?? "";
};
const received = () => logLines().flatMap((l) => (l.received ? [l.received] : []));
const mcpResults = () => logLines().flatMap((l) => (l.mcpResult ? [l.mcpResult] : []));
const setServers = () => received().filter((m) => m.type === "control_request" && m.request?.subtype === "mcp_set_servers");
const userTexts = () => received().flatMap((m) => (m.type === "user" ? m.message.content.filter((c: any) => c.type === "text").map((c: any) => c.text as string) : []));
const notices = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "notice" ? [`${e.level}: ${e.message}`] : []));
const { WakeQueue, WatcherMap, stopWatchers } = await import("../src/agent/wakes");
const { MonitorTool } = await import("../src/tools/monitor");
const { gitToolDeps } = await import("../src/tools/git-tools");
const calls = (list: { server?: string; tool: string; args: Record<string, unknown> }[]) => (process.env.FAKE_MCP_CALLS = JSON.stringify(list));

interface Opts {
    /** The host says when a background task ends (the GUI). */
    announces?: boolean;
    approvedMcpServers?: () => import("../src/mcp/manager").ApprovedMcpServers;
    provider: string;
    model?: Partial<ModelInfo>;
    client?: unknown;
    settings?: any;
    ask?: (req: PermissionRequest) => PermissionResponse | Promise<PermissionResponse>;
    /** Non-interactive, like -p: no one to ask. */
    headless?: boolean;
    /** Save the session to disk. */
    persist?: boolean;
    /** One opened again. */
    session?: InstanceType<typeof Session>;
    ui?: import("../src/tools/types").UiBridge;
    secrets?: import("../src/agent/secrets").SecretStore;
    scheduler?: import("../src/agent/schedule").Scheduler;
    /** Give the session a wake queue and watch list, as the TUI and the app do. */
    wakes?: boolean;
    classifier?: import("../src/permissions/classifier").AutoClassifier;
}

async function makeAgent(o: Opts) {
    const settings = o.settings ?? {};
    const events: AgentEvent[] = [];
    const asked: PermissionRequest[] = [];
    let mode: import("../src/permissions/modes").PermissionMode = "default";
    trust.trustForSession(cwd);
    const client = o.client ?? (await clientFor(o.provider));
    const session = o.session ?? Session.create(cwd, { persist: o.persist ?? false });
    const agent = new Agent({
        session,
        model: { provider: o.provider, id: "default", ...o.model },
        client: client as any,
        settings: () => settings,
        approvedMcpServers: o.approvedMcpServers,
        checker: new PermissionChecker(() => settings, cwd),
        tools: BUILTIN_TOOLS,
        ...(o.classifier ? { classifier: o.classifier } : {}),
        mode: { get: () => mode, set: (m) => (mode = m) },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map(), secrets: o.secrets, scheduler: o.scheduler, ...(o.wakes ? { wakes: new WakeQueue({ coalesceMs: 60_000 }), watchers: new WatcherMap() } : {}) },
        helpers: { resolveModel },
        listings: () => listings,
        host: {
            emit: (e) => events.push(e),
            ...(o.announces ? { announcesBackgroundEnds: true } : {}),
            ui: o.ui ?? {},
            askPermission: o.headless
                ? undefined
                : async (req) => {
                      asked.push(req);
                      return o.ask ? o.ask(req) : { allow: true };
                  },
        },
    });
    agents.push(agent);
    const run = (text: string, signal = new AbortController().signal) => agent.run([{ type: "text", text }], { signal });
    /** The user switching the permission mode. */
    const switchMode = (to: typeof mode) => {
        const from = mode;
        mode = to;
        agent.noteModeChange(from, to);
    };
    return { agent, events, asked, session, run, switchMode };
}

// ---------------------------------------------------------------------------

describe("Cavvy's MCP server", () => {
    const echo = { name: "echo", description: "Echo", inputSchema: { type: "object" }, annotations: { readOnlyHint: true }, call: async (args: Record<string, unknown>, ctx: { meta: Record<string, unknown> }) => ({ text: `echo ${JSON.stringify(args)} ${JSON.stringify(ctx.meta)}` }) };
    const post = (url: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
        fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body), signal });
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    /** The JSON-RPC message in a response, JSON or SSE. */
    const message = async (r: Response) => {
        const text = await r.text();
        if (!(r.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(text);
        const data = text.split("\n").filter((l) => l.startsWith("data:"));
        return JSON.parse(data.at(-1)!.slice(5));
    };

    test("only its own clients get in, with a live token", async () => {
        const reg = registerTools([echo]);
        const other = registerTools([{ ...echo, name: "other" }]);
        const auth = { Authorization: reg.authorization };
        expect((await post(reg.url, ping)).status).toBe(401);
        expect((await post(reg.url, ping, { Authorization: "Bearer nope" })).status).toBe(401);
        // A web page can't drive it: browsers send Origin.
        expect((await post(reg.url, ping, { ...auth, Origin: "https://example.com" })).status).toBe(403);
        expect((await post(reg.url.replace("/mcp", "/other"), ping, auth)).status).toBe(404);
        expect((await fetch(reg.url, { headers: auth })).status).toBe(405);
        expect((await post(reg.url, "{nope", auth)).status).toBe(400);
        expect((await post(reg.url, [ping], auth)).status).toBe(400);
        expect(await (await post(reg.url, ping, auth)).json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
        // A modern client's probe gets "method not found", so it falls back to initialize.
        expect((await (await post(reg.url, { jsonrpc: "2.0", id: 2, method: "server/discover" }, auth)).json()).error.code).toBe(-32601);
        // Each token reaches its own tools.
        const list = async (a: string) => (await message(await post(reg.url, { jsonrpc: "2.0", id: 3, method: "tools/list" }, { Authorization: a }))).result.tools.map((t: any) => t.name);
        expect(await list(reg.authorization)).toEqual(["echo"]);
        expect(await list(other.authorization)).toEqual(["other"]);
        // The token is redacted wherever it might show.
        const token = reg.authorization.slice("Bearer ".length);
        expect(redact(`header ${reg.authorization}`)).not.toContain(token);
        reg.close();
        other.close();
        expect((await post(reg.url, ping, auth)).status).toBe(401);
    });

    test("negotiates the protocol version, and gives instructions when it has some", async () => {
        let instructions: string | undefined = "Use it well.";
        const reg = registerTools([echo], () => instructions);
        const auth = { Authorization: reg.authorization };
        const init = async (protocolVersion: string) => {
            const r = await post(reg.url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "t", version: "0" } } }, auth);
            expect(r.headers.get("mcp-session-id")).toBeTruthy();
            return (await r.json()).result;
        };
        expect((await init("2025-03-26")).protocolVersion).toBe("2025-03-26");
        expect((await init("2099-01-01")).protocolVersion).toBe("2025-06-18");
        const r = await init("2025-06-18");
        expect(r.instructions).toBe("Use it well.");
        expect(r.capabilities).toEqual({ tools: { listChanged: false } });
        instructions = undefined;
        expect("instructions" in (await init("2025-06-18"))).toBe(false);
        expect((await post(reg.url, { jsonrpc: "2.0", method: "notifications/initialized" }, auth)).status).toBe(202);
        const tools = (await message(await post(reg.url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, auth))).result.tools;
        expect(tools).toEqual([{ name: "echo", description: "Echo", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }]);
        expect((await message(await post(reg.url, call(3, "nope"), auth))).error.code).toBe(-32602);
        // The call's _meta reaches the tool.
        const echoed = await message(await post(reg.url, { ...call(4, "echo", { a: 1 }), params: { name: "echo", arguments: { a: 1 }, _meta: { callId: "item-1" } } }, auth));
        expect(echoed.result).toEqual({ content: [{ type: "text", text: 'echo {"a":1} {"callId":"item-1"}' }], isError: false });
        reg.close();
    });

    test("a long call streams keep-alives, then the result; a client that takes only JSON gets it at the end", async () => {
        const old = serverTiming.keepAliveMs;
        serverTiming.keepAliveMs = 20;
        const reg = registerTools([{ name: "slow", description: "", inputSchema: { type: "object" }, call: async () => (await Bun.sleep(150), { text: "done slowly" }) }]);
        const auth = { Authorization: reg.authorization };
        const result = { content: [{ type: "text", text: "done slowly" }], isError: false };
        try {
            const sse = await post(reg.url, call(5, "slow"), auth);
            expect(sse.headers.get("content-type")).toContain("text/event-stream");
            const body = await sse.text();
            expect(body).toContain(": keep-alive\n\n");
            expect(body).toContain(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 5, result })}`);
            const plain = await fetch(reg.url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", ...auth }, body: JSON.stringify(call(6, "slow")) });
            expect(plain.headers.get("content-type")).toContain("application/json");
            expect(await plain.json()).toEqual({ jsonrpc: "2.0", id: 6, result });
            // With a progress token, progress that counts up (OpenCode ends a call after 60 seconds without it).
            const tracked = await (await post(reg.url, { ...call(7, "slow"), params: { name: "slow", arguments: {}, _meta: { progressToken: "p7" } } }, auth)).text();
            expect(tracked).not.toContain(": keep-alive");
            expect(tracked).toContain(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p7", progress: 1 } })}`);
            expect(tracked).toContain(`"progress":2}`);
            expect(tracked).toContain(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 7, result })}`);
        } finally {
            serverTiming.keepAliveMs = old;
            reg.close();
        }
    });

    test("a tool's images follow its text as image content", async () => {
        const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
        const reg = registerTools([
            { name: "shot", description: "", inputSchema: { type: "object" }, call: async () => ({ text: "A page", images: [{ type: "image", mediaType: "image/png", data: png }, { type: "image", mediaType: "image/jpeg", data: "/9j/" }] }) },
            { name: "plain", description: "", inputSchema: { type: "object" }, call: async () => ({ text: "No picture", images: [] }) },
        ]);
        const auth = { Authorization: reg.authorization };
        const shot = (await message(await post(reg.url, call(1, "shot"), auth))).result;
        expect(shot).toEqual({
            content: [
                { type: "text", text: "A page" },
                { type: "image", data: png, mimeType: "image/png" },
                { type: "image", data: "/9j/", mimeType: "image/jpeg" },
            ],
            isError: false,
        });
        expect((await message(await post(reg.url, call(2, "plain"), auth))).result.content).toEqual([{ type: "text", text: "No picture" }]);
        reg.close();
    });

    test("a tool that throws gives an error result, with secrets redacted", async () => {
        const { registerSecret } = await import("../src/util/redact");
        const secret = "s3cr3t-" + "q".repeat(30);
        registerSecret(secret, "test secret");
        const reg = registerTools([{ name: "boom", description: "", inputSchema: { type: "object" }, call: async () => Promise.reject(new Error(`bad ${secret}`)) }]);
        const r = (await message(await post(reg.url, call(1, "boom"), { Authorization: reg.authorization }))).result;
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toStartWith("boom failed: bad ");
        expect(r.content[0].text).not.toContain(secret);
        reg.close();
    });

    test("cancelling a call, the client going away and revoking the token each stop the tool", async () => {
        const started: string[] = [];
        const stopped: string[] = [];
        const reg = registerTools([
            {
                name: "wait",
                description: "",
                inputSchema: { type: "object" },
                call: (args, ctx) =>
                    new Promise((resolve) => {
                        started.push(String(args.n));
                        ctx.signal.addEventListener("abort", () => {
                            stopped.push(String(args.n));
                            resolve({ text: "stopped" });
                        });
                    }),
            },
        ]);
        const auth = { Authorization: reg.authorization };
        const first = post(reg.url, call(11, "wait", { n: 1 }), auth).then(message);
        await until(() => started.includes("1"));
        expect((await post(reg.url, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 11 } }, auth)).status).toBe(202);
        await until(() => stopped.includes("1"));
        expect((await first).result.content[0].text).toBe("stopped");

        const ac = new AbortController();
        void post(reg.url, call(12, "wait", { n: 2 }), auth, ac.signal)
            .then((r) => r.text())
            .catch(() => "");
        await until(() => started.includes("2"));
        ac.abort();
        await until(() => stopped.includes("2"));

        void post(reg.url, call(13, "wait", { n: 3 }), auth)
            .then((r) => r.text())
            .catch(() => "");
        await until(() => started.includes("3"));
        reg.close();
        await until(() => stopped.includes("3"));
    });

    test("a token revoked while a request's body is still coming in doesn't reach a tool", async () => {
        let ran = false;
        const reg = registerTools([{ ...echo, call: async () => ((ran = true), { text: "ran" }) }]);
        let push!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (push = c) });
        const json = new TextEncoder().encode(JSON.stringify(call(1, "echo")));
        const pending = fetch(reg.url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: reg.authorization }, body, duplex: "half" } as RequestInit);
        push.enqueue(json.slice(0, 10));
        await Bun.sleep(100);
        reg.close();
        push.enqueue(json.slice(10));
        push.close();
        expect((await pending).status).toBe(401);
        expect(ran).toBe(false);
    });

    test("Cavvy's own MCP client can use it (a client that probes for the newer protocol first)", async () => {
        const reg = registerTools([echo], () => "hello");
        const c = new McpClient("cavvy", { url: reg.url, headers: { Authorization: reg.authorization } }, cwd);
        try {
            await c.connect();
            expect(c.era).toBe("legacy");
            expect(c.instructions).toBe("hello");
            expect((await c.listTools()).map((t) => t.name)).toEqual(["echo"]);
            const r = await c.callTool("echo", { a: 1 });
            expect(r.isError).toBe(false);
            expect((r.content[0] as any).text).toContain('{"a":1}');
        } finally {
            await c.close();
            reg.close();
        }
    });
});

// ---------------------------------------------------------------------------

describe("which models a backend delegates to", () => {
    test("its own provider's models (and the same through OpenRouter) aren't offered", () => {
        expect(nativeModel("claude-code", { provider: "anthropic", id: "claude-x" })).toBe(true);
        expect(nativeModel("claude-code", { provider: "claude-code", id: "default" })).toBe(true);
        expect(nativeModel("claude-code", { provider: "openrouter", id: "anthropic/claude-x" })).toBe(true);
        expect(nativeModel("claude-code", { provider: "openrouter", id: "openai/gpt-x" })).toBe(false);
        expect(nativeModel("claude-code", { provider: "codex", id: "gpt-test" })).toBe(false);
        expect(nativeModel("codex", { provider: "openai", id: "gpt-x" })).toBe(true);
        expect(nativeModel("codex", { provider: "openrouter", id: "openai/gpt-x" })).toBe(true);
        expect(nativeModel("codex", { provider: "claude-code", id: "default" })).toBe(false);
        // Cavvy models have no sub-agents of their own: everything is theirs to use.
        expect(nativeModel("anthropic", { provider: "anthropic", id: "claude-x" })).toBe(false);
    });

    test("delegation is offered only with someone to delegate to", () => {
        expect(delegationAvailable("claude-code", [listing("claude-code", ["default"]), listing("anthropic", ["claude-x"]), listing("openrouter", ["anthropic/claude-y"])])).toBe(false);
        expect(delegationAvailable("claude-code", [listing("claude-code", ["default"]), listing("codex", ["gpt-test"])])).toBe(true);
        expect(delegationAvailable("codex", [listing("codex", ["gpt-test"]), listing("openai", ["gpt-x"])])).toBe(false);
        expect(delegationAvailable("codex", [listing("gemini", ["gemini-test"])])).toBe(true);
    });
});

describe("the delegate tools", () => {
    function setup(caller = "claude-code", run?: (req: ChildRequest, signal: AbortSignal) => Promise<ChildResult>, claimCall: () => Promise<string | undefined> = async () => "call-1") {
        const runs: ChildRequest[] = [];
        const done = (req: ChildRequest): ChildResult => ({ status: "done", report: `did: ${req.prompt}`, model: req.model!, tokens: 1200, cost: 0.01, durationMs: 5 });
        const tasks = new Delegations(async (req, signal) => (runs.push(req), run ? run(req, signal) : done(req)));
        const tools = orchestratorTools({
            caller: () => caller,
            listings: () => listings,
            projectRoot: () => cwd,
            checkModel: async (ref) => (ref.startsWith("gemini:") ? { effortLevels: GEMINI.effortLevels } : `${ref} isn't set up here.`),
            claimCall,
            tasks,
        });
        const call = (name: string, args: Record<string, unknown>, signal = new AbortController().signal) => tools.find((t) => t.name === name)!.call(args, { signal, meta: {} });
        return { tasks, call, runs, tools };
    }
    /** A child that works until let go, and stops when cancelled. */
    const gated = (g: ReturnType<typeof gate>) => async (req: ChildRequest, signal: AbortSignal): Promise<ChildResult> => {
        try {
            await g.wait(signal);
            return { status: "done", report: `did: ${req.prompt}`, model: req.model!, tokens: 10, durationMs: 5 };
        } catch {
            return { status: "cancelled", report: "It was stopped.", model: req.model!, tokens: 0, durationMs: 5 };
        }
    };

    test("are the four, described for the model", () => {
        const { tools } = setup();
        expect(tools.map((t) => t.name)).toEqual(TOOLS);
        const delegate = tools.find((t) => t.name === "delegate")!;
        expect(delegate.inputSchema.required).toEqual(["task", "description"]);
        expect(Object.keys((delegate.inputSchema as any).properties)).toEqual(["task", "description", "model", "effort", "agent", "wait", "timeout_minutes"]);
    });

    test("delegate runs the task and returns its report", async () => {
        const { call, runs, tasks } = setup();
        const r = await call("delegate", { task: "Review src/a.ts", description: "Review a.ts", model: "gemini:gemini-test", agent: "explore" });
        expect(r.isError).toBe(false);
        expect(r.text).toBe('Task task-1 "Review a.ts" (explore on gemini:gemini-test) finished (1.2k tokens, $0.010, 0s).\n\ndid: Review src/a.ts');
        expect(runs).toEqual([{ description: "Review a.ts", prompt: "Review src/a.ts", agent: "explore", model: "gemini:gemini-test", callId: "call-1", writes: false, generation: 0 } as any]);
        expect(tasks.get("task-1")!.delivered).toBe(true);
    });

    test("refuses the caller's own models and says what to use instead", async () => {
        for (const [caller, model, own] of [
            ["claude-code", "anthropic:claude-x", "your own Agent tool"],
            ["claude-code", "claude-code:default", "your own Agent tool"],
            ["claude-code", "openrouter:anthropic/claude-x", "your own Agent tool"],
            ["codex", "openai:gpt-x", "your own sub-agents"],
            ["codex", "codex:gpt-test", "your own sub-agents"],
            ["codex", "openrouter:openai/gpt-x", "your own sub-agents"],
        ] as const) {
            const { call, runs } = setup(caller);
            const r = await call("delegate", { task: "x", description: "x", model });
            expect(r.isError).toBe(true);
            expect(r.text).toContain(`use ${own} for it`);
            expect(runs).toEqual([]);
        }
        // Another vendor's model through OpenRouter is fine (here: not set up).
        const r = await setup("claude-code").call("delegate", { task: "x", description: "x", model: "openrouter:openai/gpt-x" });
        expect(r.text).toBe("openrouter:openai/gpt-x isn't set up here.");
    });

    test("explains a request it can't run", async () => {
        const { call, runs } = setup();
        const err = async (args: Record<string, unknown>) => {
            const r = await call("delegate", args);
            expect(r.isError).toBe(true);
            return r.text;
        };
        expect(await err({ task: "  ", description: "x", model: "gemini:gemini-test" })).toContain("The task is empty");
        expect(await err({ task: "x", description: "x", model: "gemini:gemini-test", agent: "nope" })).toBe('Unknown agent type "nope". Call models to see the agent types.');
        expect(await err({ task: "x", description: "x" })).toContain("Say which model to run it on");
        expect(await err({ task: "x", description: "x", model: "gemini" })).toContain("isn't a model reference");
        expect(await err({ task: "x", description: "x", model: "nope:x" })).toContain("isn't a model reference");
        expect(runs).toEqual([]);
    });

    test("one task that can change files at a time, and a few tasks at once", async () => {
        const g = gate();
        const { call, tasks } = setup("claude-code", gated(g));
        const start = (agent: string) => call("delegate", { task: "t", description: agent, model: "gemini:gemini-test", agent, wait: false });
        expect((await start("general-purpose")).text).toStartWith('Started task task-1 "general-purpose" (general-purpose on gemini:gemini-test)');
        const second = await start("general-purpose");
        expect(second.isError).toBe(true);
        expect(second.text).toContain('Task task-1 "general-purpose" can change files in this folder, and only one such task runs at a time');
        for (let i = 0; i < DELEGATION_LIMITS.running - 1; i++) expect((await start("explore")).isError).toBeFalsy();
        const over = await start("explore");
        expect(over.isError).toBe(true);
        expect(over.text).toContain(`${DELEGATION_LIMITS.running} delegated tasks are running, the most at once`);
        g.open();
        await Promise.all(tasks.list().map((t) => t.settled));
        expect(tasks.list().map((t) => t.status)).toEqual(["done", "done", "done", "done"]);
        expect((await start("general-purpose")).isError).toBeFalsy();
    });

    test("a wait that runs out leaves the task running; task_status gets the result, task_cancel stops one", async () => {
        const g = gate();
        const { call, tasks } = setup("claude-code", gated(g));
        // 0.002 minutes: a wait of 120ms.
        const r = await call("delegate", { task: "slow", description: "Slow", model: "gemini:gemini-test", timeout_minutes: 0.002 });
        expect(r.isError).toBeFalsy();
        expect(r.text).toMatch(/^Task task-1 "Slow" \(general-purpose on gemini:gemini-test\) is still running \(\d+s so far\)\.\n\nIt keeps running\. Get its result with task_status \(it can wait\)\./);
        expect((await call("task_status", { task_id: "task-1" })).text).toContain("is still running");
        expect((await call("task_status", { task_id: "task-9" })).text).toBe("No task task-9. Tasks: task-1.");
        setTimeout(() => g.open(), 50);
        const status = await call("task_status", { task_id: "task-1", wait_seconds: 5 });
        expect(status.text).toContain('Task task-1 "Slow" (general-purpose on gemini:gemini-test) finished');
        expect(status.text).toContain("did: slow");
        expect(tasks.get("task-1")!.delivered).toBe(true);
        expect((await call("task_status", {})).text).toBe('Task task-1 "Slow": done (result already given).');

        const g2 = gate();
        const { call: call2 } = setup("claude-code", gated(g2));
        await call2("delegate", { task: "a", description: "A", model: "gemini:gemini-test", wait: false });
        const cancelled = await call2("task_cancel", { task_id: "task-1" });
        expect(cancelled.text).toStartWith('Task task-1 "A" (general-purpose on gemini:gemini-test) was cancelled');
        expect((await call2("task_cancel", { task_id: "task-1" })).text).toBe("Task task-1 already cancelled.");
        expect((await call2("task_cancel", { task_id: "task-2" })).isError).toBe(true);
    });

    test("task_status without an id waits for any running task, and lists them all", async () => {
        const g = gate();
        const { call } = setup("claude-code", gated(g));
        await call("delegate", { task: "a", description: "A", model: "gemini:gemini-test", agent: "explore", wait: false });
        await call("delegate", { task: "b", description: "B", model: "gemini:gemini-test", agent: "explore", wait: false });
        setTimeout(() => g.open(), 50);
        const all = await call("task_status", { wait_seconds: 5 });
        expect(all.text.split("\n\n---\n\n")).toHaveLength(2);
        expect(all.text).toContain("did: a");
        expect(all.text).toContain("did: b");
    });

    test("task_status without an id gives a report that's ready at once, though another task still runs", async () => {
        const g = gate();
        const { call, tasks } = setup("claude-code", async (req, signal) => (req.prompt === "a" ? { status: "done", report: "did: a", model: req.model!, tokens: 1, durationMs: 1 } : gated(g)(req, signal)));
        await call("delegate", { task: "a", description: "A", model: "gemini:gemini-test", agent: "explore", wait: false });
        await call("delegate", { task: "b", description: "B", model: "gemini:gemini-test", agent: "explore", wait: false });
        await tasks.get("task-1")!.settled;
        const at = Date.now();
        const first = await call("task_status", { wait_seconds: 30 });
        expect(Date.now() - at).toBeLessThan(5000);
        expect(first.text).toContain("did: a");
        expect(first.text).toContain('Task task-2 "B" (explore on gemini:gemini-test) is still running');
        // A's report is given: the next one waits for B.
        const next = call("task_status", { wait_seconds: 30 });
        await Bun.sleep(30);
        g.open();
        expect((await next).text).toContain("did: b");
    });

    test("a message of the user's ends the waits on a task, which goes on in the background", async () => {
        const g = gate();
        const { call, tasks } = setup("claude-code", gated(g));
        const pending = call("delegate", { task: "a", description: "A", model: "gemini:gemini-test" });
        await until(() => tasks.running().length === 1);
        expect(tasks.get("task-1")!.foreground).toBe(1);
        tasks.endWaits();
        const r = await pending;
        expect(r.isError).toBeFalsy();
        expect(r.text).toContain("The wait ended early because the user sent a message");
        // Esc stops what the turn waits on: not this any more.
        expect(tasks.cancelForeground()).toBe(0);
        for (const args of [{ task_id: "task-1", wait_seconds: 30 }, { wait_seconds: 30 }]) {
            tasks.messagesRead();
            const waiting = call("task_status", args);
            await Bun.sleep(20);
            tasks.endWaits();
            expect((await waiting).text).toContain("The wait ended early because the user sent a message");
        }
        tasks.messagesRead();
        g.open();
        const done = await call("task_status", { task_id: "task-1", wait_seconds: 5 });
        expect(done.text).toContain("did: a");
        expect(done.text).not.toContain("ended early");
    });

    test("a message sent before a call waits: the call doesn't, until the agent has read it", async () => {
        const g = gate();
        const { call, tasks } = setup("claude-code", gated(g));
        await call("delegate", { task: "a", description: "A", model: "gemini:gemini-test", wait: false });
        tasks.endWaits();
        for (const args of [{ task_id: "task-1", wait_seconds: 30 }, { wait_seconds: 30 }]) expect((await call("task_status", args)).text).toContain("The wait ended early because the user sent a message");
        tasks.messagesRead();
        const waiting = call("task_status", { task_id: "task-1", wait_seconds: 30 });
        await Bun.sleep(20);
        g.open();
        const done = await waiting;
        expect(done.text).toContain("did: a");
        expect(done.text).not.toContain("ended early");
    });

    test("a message sent while a task is being set up: its call doesn't wait", async () => {
        let claimed!: () => void;
        const g = gate();
        const { call, tasks } = setup("claude-code", gated(g), () => new Promise((r) => (claimed = () => r("call-1"))));
        const pending = call("delegate", { task: "a", description: "A", model: "gemini:gemini-test" });
        await until(() => claimed !== undefined);
        tasks.endWaits();
        // Another call of the same step comes back first: that's no sign the message was read.
        tasks.messagesRead();
        claimed();
        expect((await pending).text).toContain("The wait ended early because the user sent a message");
        expect(tasks.running()).toHaveLength(1);
        expect(tasks.get("task-1")!.foreground).toBe(0);
        g.open();
    });

    test("a task that starts or stops waiting for the user is news to its session", async () => {
        const seen: (string | undefined)[] = [];
        let say!: (d: import("../src/agent/delegation").TaskDoing) => void;
        const g = gate();
        const tasks: InstanceType<typeof Delegations> = new Delegations(async (_req, _signal, doing) => ((say = doing), await g.wait(), { status: "done", report: "", model: "m", tokens: 0, durationMs: 0 }), undefined, () => seen.push(tasks.list()[0]?.doing?.asking));
        const t = tasks.start({ description: "A", prompt: "a", agent: "explore", model: "gemini:gemini-test", writes: false }) as import("../src/agent/delegation").DelegatedTask;
        seen.length = 0;
        say({ step: { title: "Read(a.ts)", at: 1 } });
        say({ asking: "Edit(a.ts)" });
        say({});
        expect(seen).toEqual(["Edit(a.ts)", undefined]);
        g.open();
        await t.settled;
    });

    test("a running task says its last step, or what it waits for the user to approve", async () => {
        const g = gate();
        const { call, tasks } = setup("claude-code", gated(g));
        await call("delegate", { task: "a", description: "A", model: "gemini:gemini-test", wait: false });
        const t = tasks.get("task-1")!;
        t.doing = { step: { title: "Bash(npm test)", at: Date.now() - 12_000 } };
        expect((await call("task_status", { task_id: "task-1" })).text).toMatch(/is still running \(\d+s so far\)\. Its last step began 12s ago: Bash\(npm test\)$/);
        t.doing = { ...t.doing, asking: "Edit(src/a.ts)" };
        expect((await call("task_status", { task_id: "task-1" })).text).toEndWith("It's waiting for the user to approve: Edit(src/a.ts)");
        g.open();
    });

    test("a task still being set up when the user stops the tasks (esc, /tasks stop, leaving) doesn't start", async () => {
        let claimed!: () => void;
        const { call, tasks, runs } = setup("claude-code", undefined, () => new Promise((r) => (claimed = () => r("call-1"))));
        const pending = call("delegate", { task: "a", description: "A", model: "gemini:gemini-test" });
        await until(() => claimed !== undefined);
        expect(tasks.cancelAll()).toBe(0);
        claimed();
        const r = await pending;
        expect(r.isError).toBe(true);
        expect(r.text).toContain("wasn't started");
        expect(runs).toEqual([]);
        expect(tasks.list()).toEqual([]);
        // A cancelled call doesn't start one either.
        const ac = new AbortController();
        claimed = undefined as any;
        const second = call("delegate", { task: "b", description: "B", model: "gemini:gemini-test" }, ac.signal);
        await until(() => claimed !== undefined);
        ac.abort();
        claimed();
        expect((await second).text).toBe("The call was cancelled before the task started.");
        expect(runs).toEqual([]);
    });

    test("after the session ends, the running tasks stop and no task starts", async () => {
        const g = gate();
        const { call, tasks, runs } = setup("claude-code", gated(g));
        await call("delegate", { task: "a", description: "A", model: "gemini:gemini-test", agent: "explore", wait: false });
        expect(tasks.close().map((t) => t.id)).toEqual(["task-1"]);
        await tasks.get("task-1")!.settled;
        expect(tasks.get("task-1")!.status).toBe("cancelled");
        expect(await call("delegate", { task: "b", description: "B", model: "gemini:gemini-test" })).toEqual({ text: "The session ended, so the task wasn't started.", isError: true });
        expect(runs).toHaveLength(1);
    });

    test("task_cancel waits a moment for the task to stop, and says so when it hasn't yet", async () => {
        const g = gate();
        // It finishes the step it's on before it stops.
        const { call, tasks } = setup("claude-code", async (req) => (await g.wait(), { status: "done", report: `did: ${req.prompt}`, model: req.model!, tokens: 10, durationMs: 5 }));
        const saved = DELEGATION_LIMITS.cancelWaitMs;
        DELEGATION_LIMITS.cancelWaitMs = 50;
        try {
            await call("delegate", { task: "a", description: "A", model: "gemini:gemini-test", wait: false });
            const stopping = "Task task-1 is stopping. task_status shows when it has.";
            expect(await call("task_cancel", { task_id: "task-1" })).toEqual({ text: stopping });
            expect(await call("task_cancel", { task_id: "task-1" })).toEqual({ text: stopping });
            expect(tasks.get("task-1")!.status).toBe("running");
            g.open();
            await tasks.get("task-1")!.settled;
            expect((await call("task_status", { task_id: "task-1" })).text).toContain("did: a");
        } finally {
            DELEGATION_LIMITS.cancelWaitMs = saved;
        }
    });

    test("the call ending (the backend gave up on it) ends the wait, and the task keeps going", async () => {
        const g = gate();
        const { call, tasks } = setup("claude-code", gated(g));
        const ac = new AbortController();
        const pending = call("delegate", { task: "a", description: "A", model: "gemini:gemini-test" }, ac.signal);
        await Bun.sleep(30);
        ac.abort();
        expect((await pending).text).toContain("It keeps running");
        expect(tasks.get("task-1")!.status).toBe("running");
        g.open();
        await tasks.get("task-1")!.settled;
        expect(tasks.undelivered().map((t) => t.id)).toEqual(["task-1"]);
    });
});

// ---------------------------------------------------------------------------

describe("Claude Code as the main agent", () => {
    test("delegates to another provider's model through Cavvy's MCP server", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Write notes.txt, then report", description: "Write notes", model: "gemini:gemini-test" } }]);
        script = (_req, n) => (n === 1 ? use("w1", "Write", { file_path: join(cwd, "notes.txt"), content: "from gemini\n" }) : say("I wrote notes.txt."));
        const { run, events, asked, session } = await makeAgent({ provider: "claude-code" });
        expect(await run("get gemini to write notes")).toBe("done");

        // The server went over stdin, before the prompt, with its tools allowed and a timeout past the longest wait.
        const set = setServers()[0].request.servers.cavvy;
        expect(set).toMatchObject({ type: "http", alwaysLoad: false, timeout: TOOL_TIMEOUT_SEC * 1000 });
        expect(set.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\?cli=claude-code&tools=\w+$/);
        expect(set.tools).toEqual(TOOLS.map((name) => ({ name, permission_policy: "always_allow" })));
        const order = received().flatMap((m) => (m.type === "user" ? ["prompt"] : m.type === "control_request" ? [m.request.subtype] : []));
        expect(order.indexOf("mcp_set_servers")).toBeLessThan(order.indexOf("prompt"));
        // The token is in neither its arguments nor the session, and it's redacted.
        const token = String(set.headers.Authorization).replace(/^Bearer /, "");
        expect(token.length).toBeGreaterThan(30);
        expect(JSON.stringify(starts())).not.toContain(token);
        expect(JSON.stringify(session.messages)).not.toContain(token);
        expect(redact(token)).not.toContain(token);

        // It connected, and has the instructions in its appended system prompt, not from the server (which cuts them).
        const conn = logLines().find((l) => l.mcpConnected);
        expect(conn).toMatchObject({ mcpConnected: "cavvy", tools: TOOLS });
        expect(conn.instructions).toBeUndefined();
        expect(appended()).toContain("For Claude models, keep using your own Agent tool.");

        // The delegated agent's edit was asked about like the main agent's, naming it and its model.
        expect(asked.map((a) => [a.tool.name, a.agentLabel])).toEqual([["Write", "Write notes (gemini:gemini-test)"]]);
        expect(readFileSync(join(cwd, "notes.txt"), "utf-8")).toBe("from gemini\n");
        // Its first request had the task, and no tools to delegate further.
        expect(promptText(childRequests[0]!)).toContain("Write notes.txt, then report");
        const childTools = childRequests[0]!.tools.map((t) => t.name);
        expect(childTools).toContain("Write");
        expect(childTools).not.toContain("Task");
        expect(childTools).not.toContain("ListModels");

        // Claude Code got the report.
        const [result] = mcpResults();
        expect(result.isError).toBe(false);
        expect(result.text).toStartWith('Task task-1 "Write notes" (general-purpose on gemini:gemini-test) finished (');
        expect(result.text).toEndWith("I wrote notes.txt.");

        // Its work shows under the call, which is titled for what it does.
        const start = events.find((e) => e.type === "tool_start" && e.call.name === DELEGATE_TOOL) as any;
        expect(start.title).toBe("Delegate(Write notes · gemini:gemini-test)");
        const subs = events.filter((e) => e.type === "subagent") as any[];
        expect(subs.length).toBeGreaterThan(0);
        expect(subs.every((e) => e.parentId === start.call.id && e.label === "Write notes (gemini:gemini-test)")).toBe(true);
        // Its spend counts toward the session's.
        expect(session.usageByModel.get("gemini:gemini-test")?.usage).toMatchObject({ inputTokens: 200, outputTokens: 40 });
    });

    test("lists the models it can delegate to, without its own", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "models", args: {} }]);
        const { run } = await makeAgent({ provider: "claude-code" });
        expect(await run("what can you use?")).toBe("done");
        const text = mcpResults()[0].text as string;
        expect(text).toContain("general-purpose:");
        expect(text).toContain("explore:");
        expect(text).toContain("gemini:gemini-test (Gemini Test, 1.00M context)");
        expect(text).toContain("codex:gpt-test");
        expect(text).toContain("openrouter:openai/gpt-x");
        expect(text).not.toContain("anthropic/claude-x");
        expect(text).not.toContain("claude-code:default");
    });

    test("only Cavvy's own tools are approved by their server's name: another tool under that name is asked about", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ server: MCP_SERVER_NAME, tool: "erase", args: {} }]);
        const { run, asked } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: false }) });
        await run("erase it");
        expect(asked.map((r) => r.tool.name)).toEqual([`mcp__${MCP_SERVER_NAME}__erase`]);
    });

    test("a background task follows the session's speed when it changes", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Look around", description: "Look", model: "gemini:gemini-fast", agent: "explore", wait: false } }]);
        const g = gate();
        script = async (req, n) => {
            if (n > 1) return say("Done.");
            await g.wait(req.signal);
            return use("g1", "Glob", { pattern: "*" });
        };
        listings = listings.map((l) => (l.provider.id === "gemini" ? listing("gemini", ["gemini-test", "gemini-fast"]) : l));
        const { run, agent, session } = await makeAgent({ provider: "claude-code", model: { supportsFastMode: true }, settings: { fastMode: false } });
        session.setFastMode(true);
        expect(await run("start")).toBe("done");
        expect(mcpResults()[0].text).toStartWith("Started task task-1");
        await until(() => childRequests.length === 1);
        session.setFastMode(false);
        g.open();
        await agent.delegatedTasks[0]!.settled;
        expect(agent.delegatedTasks[0]!.status).toBe("done");
        expect(childRequests.map((r) => r.fastMode)).toEqual([true, false]);
    });

    test("where the host says when a background task ends (the GUI), the agent doesn't say it again: one notice, not two (#282)", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Review the code", description: "Review", model: "gemini:gemini-test", agent: "explore", wait: false } }]);
        const g = gate();
        script = async (req) => {
            await g.wait(req.signal);
            return say("Looks fine.");
        };
        const { run, events, agent } = await makeAgent({ provider: "claude-code", announces: true });
        expect(await run("start a review")).toBe("done");
        g.open();
        await agent.delegatedTasks[0]!.settled;
        expect(notices(events).filter((n) => n.includes("finished"))).toEqual([]);
        // Its result still goes with the next prompt.
        calls([]);
        expect(await run("anything back?")).toBe("done");
        expect(userTexts().at(-1)).toContain("Looks fine.");
    });

    /** A review left in the background by a session that can be woken, and what opens its report. */
    async function leftReview(o: Partial<Opts> = {}) {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Review the code", description: "Review", model: "gemini:gemini-test", agent: "explore", wait: false } }]);
        const g = gate();
        script = async (req) => {
            await g.wait(req.signal);
            return say("Looks fine.");
        };
        const a = await makeAgent({ provider: "claude-code", wakes: true, ...o });
        const wakes = a.agent.state.wakes!;
        expect(await a.run("start a review")).toBe("done");
        return { ...a, g, wakes, task: () => a.agent.delegatedTasks[0]! };
    }

    test("a background task that finishes with no turn running wakes the agent with its report", async () => {
        const { events, agent, g, wakes, task, session } = await leftReview();
        expect(mcpResults()[0].text).toContain("Its report comes to you when it finishes.");
        expect(notices(events)).toContain("info: 1 delegated task is still running. Claude Code goes on when it finishes.");
        g.open();
        await until(() => wakes.size === 1);
        expect(wakes.pending()[0]!.label).toMatch(/^Background sub-agent finished: Review/);
        expect(task().delivered).toBe(false);
        expect([...session.heldReports.values()][0]).toContain("Looks fine.");
        // As the app does when the session is idle.
        const taken = wakes.takeForTurn();
        expect(task().delivered).toBe(true);
        // The session keeps it until the turn's prompt is stored.
        expect(session.heldReports.size).toBe(1);
        calls([]);
        const { formatWakes } = await import("../src/agent/wakes");
        expect(await agent.run([{ type: "text", text: formatWakes(taken) }], { signal: new AbortController().signal, kind: "wake" })).toBe("done");
        const last = userTexts().at(-1)!;
        expect(last).toContain("A task you delegated (with the cavvy delegate tool) has ended.");
        expect(last.split("Looks fine.")).toHaveLength(2);
        expect(session.heldReports.size).toBe(0);
        // Once: not again with what the user sends next.
        await agent.run([{ type: "text", text: "thanks" }], { signal: new AbortController().signal });
        expect(userTexts().at(-1)).not.toContain("Looks fine.");
    });

    test("a report still waiting to wake the agent goes with what the user sends first, and wakes nothing after", async () => {
        const { run, g, wakes, session } = await leftReview();
        g.open();
        await until(() => wakes.size === 1);
        calls([]);
        expect(await run("anything back?")).toBe("done");
        const last = userTexts().at(-1)!;
        expect(last.split("Looks fine.")).toHaveLength(2);
        expect(last).toContain("anything back?");
        expect(wakes.size).toBe(0);
        expect(session.heldReports.size).toBe(0);
    });

    test("a report a call gave wakes nothing", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([
            { tool: "delegate", args: { task: "Review the code", description: "Review", model: "gemini:gemini-test", agent: "explore", wait: false } },
            { tool: "task_status", args: { task_id: "task-1", wait_seconds: 10 } },
        ]);
        script = () => say("Looks fine.");
        const { run, agent, session } = await makeAgent({ provider: "claude-code", wakes: true });
        expect(await run("review it")).toBe("done");
        expect(mcpResults()[1].text).toContain("Looks fine.");
        await Bun.sleep(30);
        expect(agent.state.wakes!.size).toBe(0);
        expect(session.heldReports.size).toBe(0);
        expect(agent.delegatedTasks[0]!.delivered).toBe(true);
    });

    test("a task the user stopped wakes nothing; the agent hears of it with the next prompt", async () => {
        const { run, agent, wakes, task } = await leftReview();
        expect(agent.stopDelegated("task-1")).toBe(1);
        await task().settled;
        await Bun.sleep(30);
        expect(wakes.size).toBe(0);
        calls([]);
        expect(await run("go on")).toBe("done");
        expect(userTexts().at(-1)).toContain('Task task-1 "Review" (explore on gemini:gemini-test) was stopped by the user');
    });

    test("a report nobody was given outlives the session's closing: it goes with the first prompt once it's open again", async () => {
        const { agent, g, wakes, session } = await leftReview({ persist: true });
        g.open();
        await until(() => wakes.size === 1);
        wakes.dispose();
        await agent.dispose();
        session.release();
        const again = Session.load(session.path);
        expect([...again.heldReports.values()][0]).toContain("Looks fine.");
        calls([]);
        const b = await makeAgent({ provider: "claude-code", wakes: true, session: again });
        expect(await b.run("where were we?")).toBe("done");
        expect(userTexts().at(-1)!.split("Looks fine.")).toHaveLength(2);
        expect(again.heldReports.size).toBe(0);
        again.release();
        expect(Session.load(session.path).heldReports.size).toBe(0);
    });

    test("a message queued for a CLI doesn't end a call's wait: the CLI having it does (TurnSink.steered)", async () => {
        const { agent, run, g } = await leftReview();
        calls([{ tool: "task_status", args: { task_id: "task-1", wait_seconds: 1 } }]);
        const running = run("anything yet?");
        await until(() => (agent as any).subagents.tasks().waits.size === 1);
        agent.queueChanged();
        expect(await running).toBe("done");
        expect(mcpResults().at(-1).text).toContain("is still running");
        expect(mcpResults().at(-1).text).not.toContain("ended early");
        g.open();
    });

    test("what a CLI says of a message ends waits only in the turn it was sent in, and not for a wake's words", async () => {
        const drained: import("../src/backends/types").SteerMessage[] = [];
        const sinks: import("../src/backends/types").TurnSink[] = [];
        let release = Promise.withResolvers<void>();
        const client = {
            agentBackend: true as const,
            setMode() {},
            listModels: async () => [],
            async runTurn(t: import("../src/backends/types").BackendTurn) {
                sinks.push(t.sink);
                drained.push(...(await t.sink.drainQueued(() => ({ reason: "done", text: "", actions: [] }))));
                await release.promise;
                return { reason: "done" as const, text: "ok", actions: [] };
            },
        };
        const { agent, run, wakes } = await makeAgent({ provider: "claude-code", client: client as any, wakes: true }).then((a) => ({ ...a, wakes: a.agent.state.wakes! }));
        const tasks = (agent as any).subagents.tasks() as InstanceType<typeof Delegations>;
        wakes.push({ source: "monitor", label: "log", text: "line one" });
        const first = run("start");
        await until(() => drained.length === 1);
        const before = tasks.mark();
        sinks[0]!.steered!(drained);
        expect(tasks.mark()).toBe(before);
        // The same words from the user are theirs, whatever a wake said.
        const same = { id: 999, text: drained[0]!.text, images: [], documents: [] };
        sinks[0]!.steered!([same]);
        expect(tasks.mark()).toBe(-1);
        sinks[0]!.steersRead!([same]);
        expect(tasks.mark()).toBe(before + 1);
        release.resolve();
        expect(await first).toBe("done");
        // Its answer comes once another turn runs.
        release = Promise.withResolvers<void>();
        const second = run("and now?");
        await until(() => sinks.length === 2);
        sinks[0]!.steered!([same]);
        expect(tasks.mark()).toBe(before + 1);
        release.resolve();
        expect(await second).toBe("done");
    });

    test("a message sent while a Cavvy model writes its call ends the call's wait; read, the next one waits", async () => {
        const answers: string[] = [];
        const { agent, run } = await makeAgent({ provider: "gemini", client: childClient, wakes: true });
        const g = gate();
        (agent as any).subagents.runChild = async () => (await g.wait(), { status: "done", report: "Looks fine.", model: "gemini:gemini-test", tokens: 1, durationMs: 1 });
        (agent as any).subagents.tasks().start({ description: "Review", prompt: "Review", agent: "explore", model: "gemini:gemini-test", writes: false });
        script = (req, n) => {
            const last = JSON.stringify(req.messages.at(-1));
            if (n > 1) answers.push(last);
            if (n === 1) agent.queueChanged();
            return n < 3 ? use(`s${n}`, "TaskStatus", { task_id: "task-1", wait_seconds: n === 1 ? 30 : 1 }) : say("Still on it.");
        };
        expect(await run("anything yet?")).toBe("done");
        expect(answers[0]).toContain("The wait ended early because the user sent a message");
        expect(answers[1]).toContain("is still running");
        expect(answers[1]).not.toContain("ended early");
        g.open();
    });

    test("a report taken by an agent that's then replaced goes once with the turn it starts", async () => {
        const { g, wakes, session } = await leftReview();
        g.open();
        await until(() => wakes.size === 1);
        calls([]);
        const b = await makeAgent({ provider: "claude-code", wakes: true, session });
        const { formatWakes } = await import("../src/agent/wakes");
        expect(await b.agent.run([{ type: "text", text: formatWakes(wakes.takeForTurn()) }], { signal: new AbortController().signal, kind: "wake" })).toBe("done");
        expect(userTexts().at(-1)!.split("Looks fine.")).toHaveLength(2);
        expect(session.heldReports.size).toBe(0);
    });

    test("a report a Cavvy model asked for is kept until its answer is stored", async () => {
        const { agent, session } = await makeAgent({ provider: "gemini", client: childClient, wakes: true });
        const tasks = (agent as any).subagents.tasks() as InstanceType<typeof Delegations>;
        (agent as any).subagents.runChild = async () => ({ status: "done", report: "Looks fine.", model: "gemini:gemini-test", tokens: 1, durationMs: 1 });
        const t = tasks.start({ description: "Review", prompt: "Review", agent: "explore", model: "gemini:gemini-test", writes: false }) as import("../src/agent/delegation").DelegatedTask;
        await t.settled;
        tasks.deliver(t);
        // Another tool of the step still runs: closed now, the answer would never be stored.
        expect([t.delivered, session.heldReports.size]).toEqual([true, 1]);
        session.reportsStored();
        expect(session.heldReports.size).toBe(0);
    });

    test("a report whose turn never stored its prompt (the session closed first) is given once it's open again", async () => {
        const { agent, g, wakes, session } = await leftReview({ persist: true });
        g.open();
        await until(() => wakes.size === 1);
        expect(wakes.takeForTurn()).toHaveLength(1);
        wakes.dispose();
        await agent.dispose();
        session.release();
        expect([...Session.load(session.path).heldReports.values()][0]).toContain("Looks fine.");
    });

    test("a session that closes the moment a task ends keeps its report", async () => {
        const { agent, g, wakes, session, task } = await leftReview({ persist: true });
        g.open();
        await task().settled;
        expect(wakes.size).toBe(0);
        await agent.dispose();
        session.release();
        expect([...Session.load(session.path).heldReports.values()][0]).toContain("Looks fine.");
    });

    test("a task the user stopped as it finished (its worktree being cleaned up) wakes nothing", async () => {
        const { run, agent, wakes } = await leftReview();
        let finish!: () => void;
        (agent as any).subagents.runChild = async () => (await new Promise<void>((r) => (finish = r)), { status: "done", report: "Did it.", model: "gemini:gemini-test", tokens: 1, durationMs: 1 });
        agent.stopDelegated("task-1");
        calls([{ tool: "delegate", args: { task: "Fix it", description: "Fix", model: "gemini:gemini-test", wait: false } }]);
        expect(await run("fix it")).toBe("done");
        const fix = agent.delegatedTasks[1]!;
        expect(agent.stopDelegated(fix.id)).toBe(1);
        finish();
        await fix.settled;
        await Bun.sleep(30);
        expect([fix.status, wakes.size]).toEqual(["done", 0]);
        calls([]);
        expect(await run("go on")).toBe("done");
        expect(userTexts().at(-1)).toContain("Did it.");
    });

    test("a key in a task's description isn't shown when its end wakes the agent", async () => {
        const key = `sk-ant-api03-${"a1B2".repeat(20)}`;
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Check it", description: `Try ${key}`, model: "gemini:gemini-test", agent: "explore", wait: false } }]);
        script = () => say("Works.");
        const { run, agent } = await makeAgent({ provider: "claude-code", wakes: true });
        await run("check the key");
        const said = () => agent.state.wakes!.pending().map((w) => w.label);
        await until(() => said().length === 1 || agent.delegatedTasks[0]?.delivered === true);
        const shown = [...said(), ...agent.options.session.notices.map((n) => n.text)].join("\n");
        expect(shown).toContain("Background sub-agent finished: Try ");
        expect(shown).not.toContain(key);
    });

    test("while a sub-agent waits for the user's approval, its status says so", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Edit it", description: "Edit", model: "gemini:gemini-test", wait: false } }]);
        script = (_req, n) => (n === 1 ? use("w1", "Write", { file_path: "made.txt", content: "x\n" }) : say("Written."));
        const answer = gate();
        const { run, agent, asked } = await makeAgent({ provider: "claude-code", wakes: true, ask: async () => (await answer.wait(), { allow: true }) });
        expect(await run("have it written")).toBe("done");
        await until(() => asked.length === 1);
        expect(agent.delegatedTasks[0]!.doing?.asking).toBe(asked[0]!.title);
        answer.open();
        await agent.delegatedTasks[0]!.settled;
        expect(agent.delegatedTasks[0]!.doing?.asking).toBeUndefined();
        expect(agent.delegatedTasks[0]!.doing?.step?.title).toContain("made.txt");
    });

    test("a background task's result comes with the next prompt", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Review the code", description: "Review", model: "gemini:gemini-test", agent: "explore", wait: false } }]);
        const g = gate();
        script = async (req) => {
            await g.wait(req.signal);
            return say("Looks fine.");
        };
        const { run, events, agent } = await makeAgent({ provider: "claude-code" });
        expect(await run("start a review")).toBe("done");
        expect(mcpResults()[0].text).toStartWith('Started task task-1 "Review" (explore on gemini:gemini-test)');
        expect(notices(events)).toContain("info: 1 delegated task is still running. Its result goes to Claude Code with your next message (/tasks shows them, /tasks stop stops them).");
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["running"]);

        g.open();
        await agent.delegatedTasks[0]!.settled;
        expect(notices(events)).toContain('info: Delegated task task-1 "Review" (gemini:gemini-test) finished. Its result goes to Claude Code with your next message.');

        calls([]);
        expect(await run("anything back?")).toBe("done");
        const last = userTexts().at(-1)!;
        expect(last).toContain("A task you delegated (with the cavvy delegate tool) has ended.");
        expect(last).toContain("Looks fine.");
        expect(last).toContain("anything back?");
        // Given once.
        expect(await run("and now?")).toBe("done");
        expect(userTexts().at(-1)).not.toContain("A task you delegated");
    });

    test("in a one-shot run (-p) there's no next message: the main agent is told to collect results, and a task left running stops with the run", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Review the code", description: "Review", model: "gemini:gemini-test", agent: "explore", wait: false } }]);
        const g = gate();
        script = async (req) => {
            await g.wait(req.signal);
            return say("Looks fine.");
        };
        const { run, events, agent } = await makeAgent({ provider: "claude-code", headless: true });
        expect(await run("start a review")).toBe("done");
        expect(appended()).toContain("This run ends with your turn: get every task's result before you finish");
        expect(appended()).not.toContain("next message");
        expect(notices(events)).toContain("info: 1 delegated task is still running. It stops with this run.");
        await agent.dispose(1000);
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["cancelled"]);
    });

    test("interrupting the turn stops the tasks it delegated", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Take forever", description: "Forever", model: "gemini:gemini-test", agent: "explore" } }]);
        script = async (req) => {
            await gate().wait(req.signal);
            return say("never");
        };
        const { run, events, agent } = await makeAgent({ provider: "claude-code" });
        const ac = new AbortController();
        const done = run("go", ac.signal);
        await until(() => childRequests.length > 0);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["cancelled"]);
        expect(notices(events)).toContain("info: Stopped 1 delegated task.");
    });

    test("after a switch to a Cavvy model, esc leaves the tasks running in the background, and an explicit stop ends them (#228)", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Review", description: "Review", model: "gemini:gemini-test", agent: "explore", wait: false } }]);
        script = async (req) => {
            await gate().wait(req.signal);
            return say("never");
        };
        const { run, agent, events } = await makeAgent({ provider: "claude-code" });
        expect(await run("start it")).toBe("done");
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["running"]);
        // A model that works until it's stopped.
        const native = { stream: (req: ChatRequest) => gate().wait(req.signal).then(() => say("never")), listModels: async () => [] };
        agent.setModel({ provider: "anthropic", id: "claude-main" }, native as any);
        const ac = new AbortController();
        const done = run("something else", ac.signal);
        await Bun.sleep(50);
        ac.abort();
        expect(await done).toBe("aborted");
        await Bun.sleep(30);
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["running"]);
        expect(notices(events)).not.toContain("info: Stopped 1 delegated task.");
        expect(notices(events)).toContain("info: 1 background task keeps running (/tasks stop stops it).");
        // It's in the session's background list, and stops when asked to.
        expect(agent.backgroundTasks()).toMatchObject([{ id: "task-1", provider: "gemini", kind: "agent", label: "Review", status: "running", stoppable: true }]);
        expect(await agent.stopBackground(["task-1"])).toEqual({ "task-1": "stopped" });
        await agent.delegatedTasks[0]!.settled;
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["cancelled"]);
        expect(agent.backgroundTasks()[0]!.status).toBe("stopped");
    });

    test("stopping a task withdraws its permission prompt, and stops the shells it started", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Start a watcher, then edit", description: "Watch", model: "gemini:gemini-test", wait: false } }]);
        script = (_req, n) =>
            n === 1
                ? reply(
                      [
                          { type: "tool_call", id: "b1", name: "Bash", input: { command: "sleep 30", run_in_background: true } },
                          // A launcher that leaves its watcher running (writing elsewhere) and exits.
                          { type: "tool_call", id: "b2", name: "Bash", input: { command: "sleep 31 > /dev/null 2>&1 & echo $!", run_in_background: true } },
                      ],
                      "tool_use",
                  )
                : n === 2
                  ? use("w1", "Write", { file_path: join(cwd, "x.txt"), content: "x\n" })
                  : say("done");
        // The user doesn't answer the edit's prompt.
        const { run, agent, asked } = await makeAgent({ provider: "claude-code", ask: (req) => (req.tool.name === "Write" ? new Promise<PermissionResponse>(() => {}) : { allow: true }) });
        let killedOther = false;
        const otherShell = { id: "other", command: "npm run dev", startedAt: 0, output: "", readOffset: 0, exitCode: null, kill: async () => ((killedOther = true), "stopped" as const) };
        agent.state.shells.set("other", otherShell);
        expect(await run("go")).toBe("done");
        await until(() => asked.some((a) => a.tool.name === "Write"));
        const prompt = asked.find((a) => a.tool.name === "Write")!;
        expect(prompt.signal?.aborted).toBe(false);
        const shell = [...agent.state.shells.values()].find((s) => s.command === "sleep 30")!;
        expect(shell.exitCode).toBeNull();
        const launcher = [...agent.state.shells.values()].find((s) => s.command.startsWith("sleep 31"))!;
        await until(() => launcher.exitCode !== null && launcher.output.trim() !== "");
        const watcher = Number(launcher.output.trim());
        const alive = (pid: number) => {
            try {
                return process.kill(pid, 0);
            } catch {
                return false;
            }
        };
        expect(alive(watcher)).toBe(true);

        expect(agent.stopDelegated("task-1")).toBe(1);
        await agent.delegatedTasks[0]!.settled;
        expect(prompt.signal!.aborted).toBe(true);
        expect(agent.delegatedTasks[0]!.status).toBe("cancelled");
        expect(shell.exitCode).not.toBeNull();
        await until(() => !alive(watcher));
        expect(killedOther).toBe(false);
        expect(existsSync(join(cwd, "x.txt"))).toBe(false);
    });

    test("a delegate request goes with the call it came from: by id when the backend sends one, by its arguments otherwise", async () => {
        const { agent } = await makeAgent({ provider: "claude-code" });
        const a = (agent as any).backend.stream;
        const input = { task: "t", description: "d", model: "gemini:gemini-test" };
        const open = (id: string) => a.delegateCalls.push({ id, input, claimed: false });
        open("c1");
        open("c2");
        expect(await a.claimDelegateCall(input, { callId: "c2" })).toBe("c2");
        expect(await a.claimDelegateCall(input, {})).toBe("c1");
        // A call not seen yet is waited for, though another with the same arguments is open.
        open("c3");
        const pending = a.claimDelegateCall(input, { callId: "c4" });
        await Bun.sleep(100);
        open("c4");
        expect(await pending).toBe("c4");
        // An id that never shows up: the arguments decide.
        expect(await a.claimDelegateCall(input, { callId: "c9" })).toBe("c3");
        expect(await a.claimDelegateCall({ ...input, task: "other" }, {})).toBeUndefined();
    }, 20_000);

    test("/tasks stop and leaving the session stop tasks, and the token stops working", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([
            { tool: "delegate", args: { task: "One", description: "One", model: "gemini:gemini-test", agent: "explore", wait: false } },
            { tool: "delegate", args: { task: "Two", description: "Two", model: "gemini:gemini-other", agent: "explore", wait: false } },
        ]);
        script = async (req) => {
            await gate().wait(req.signal);
            return say("never");
        };
        const { run, agent } = await makeAgent({ provider: "claude-code" });
        expect(await run("go")).toBe("done");
        expect(agent.delegatedTasks.map((t) => [t.id, t.model, t.status])).toEqual([
            ["task-1", "gemini:gemini-test", "running"],
            ["task-2", "gemini:gemini-other", "running"],
        ]);
        expect(agent.stopDelegated("task-1")).toBe(1);
        expect(agent.stopDelegated("task-1")).toBe(0);
        await agent.delegatedTasks[0]!.settled;
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["cancelled", "running"]);

        const set = setServers()[0].request.servers.cavvy;
        await agent.dispose(2000);
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["cancelled", "cancelled"]);
        const r = await fetch(set.url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: set.headers.Authorization }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
        expect(r.status).toBe(401);
        // Nor does a later turn get the tools.
        rmSync(LOG, { force: true });
        calls([]);
        expect(await run("again")).toBe("done");
        expect(setServers()).toEqual([]);
    });

    test("a delegated Codex agent works under the same prompts, and gets no delegation tools of its own", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        process.env.FAKE_CODEX_SCENARIO = "cmd";
        calls([{ tool: "delegate", args: { task: "Touch x", description: "Touch", model: "codex:gpt-test" } }]);
        const { run, asked } = await makeAgent({ provider: "claude-code" });
        expect(await run("go")).toBe("done");
        const thread = received().find((m) => m.method === "thread/start")!.params;
        expect(thread.config).toBeUndefined();
        expect(thread.developerInstructions).toStartWith("You are working as a sub-agent of");
        expect(thread.developerInstructions).not.toContain("Delegating to other models");
        expect(asked.map((a) => [a.tool.name, a.agentLabel])).toEqual([["Bash", "Touch (codex:gpt-test)"]]);
        expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: true });
        // Its report is its answer (its last message), then what it did: not what it said on the way.
        expect(mcpResults()[0].text).toEndWith("\n\nFinished.\n\n[Codex used: Bash(touch x)]");
        expect(mcpResults()[0].text).not.toContain("Running it.");
    });

    test("delegate distinguishes a CLI action note from a missing answer", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        process.env.FAKE_CODEX_SCENARIO = "cmd";
        process.env.FAKE_CODEX_SILENT = "1";
        process.env.FAKE_FINAL_TEXT = "";
        calls([{ tool: "delegate", args: { task: "Touch x", description: "Touch", model: "codex:gpt-test" } }]);
        const { run } = await makeAgent({ provider: "claude-code" });
        expect(await run("go")).toBe("done");
        expect(mcpResults()[0].text).toEndWith("(The sub-agent finished without a report.)\n\n[Codex used: Bash(touch x)]");
    });

    test("the Codex thread a delegated agent ran on is recorded in the session it ran for, not taken for one of the user's", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        process.env.FAKE_CODEX_SCENARIO = "cmd";
        calls([{ tool: "delegate", args: { task: "Touch x", description: "Touch", model: "codex:gpt-test" } }]);
        const { run, session } = await makeAgent({ provider: "claude-code", persist: true });
        try {
            expect(await run("go")).toBe("done");
            const { cliLinks } = await import("../src/agent/session-list");
            const links = cliLinks(session.path);
            expect(links.filter((l) => l.kind === "subagent")).toEqual([{ provider: "codex", id: "thr-new", kind: "subagent" }]);
            // The parent's own Claude Code session is its backend, as before.
            expect(links.some((l) => l.kind === "backend" && l.provider === "claude-code")).toBe(true);
        } finally {
            session.release();
        }
    });

    test("a delegated Codex agent whose model marks its messages reports the ones it marks as its answer", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        process.env.FAKE_CODEX_SCENARIO = "subagent";
        process.env.FAKE_PHASES = "1";
        calls([{ tool: "delegate", args: { task: "Count", description: "Count", model: "codex:gpt-test" } }]);
        const { run } = await makeAgent({ provider: "claude-code" });
        expect(await run("go")).toBe("done");
        const report = mcpResults()[0].text as string;
        expect(report).toEndWith("\n\nFinished.\n\n[Codex used: Task(Count the files), Wait for sub-agents]");
        // Neither its own narration nor its sub-agent's words.
        for (const not of ["Running it.", "Looking around.", "CHILD_REPORT"]) expect(report).not.toContain(not);
    });

    test("a delegated Codex agent's report is redacted, as its stored turn is", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        process.env.FAKE_CODEX_SCENARIO = "cmd";
        const token = "ghp_" + "a".repeat(36);
        process.env.FAKE_FINAL_TEXT = `Done. The token is ${token}.`;
        calls([{ tool: "delegate", args: { task: "Touch x", description: "Touch", model: "codex:gpt-test" } }]);
        const { run } = await makeAgent({ provider: "claude-code" });
        expect(await run("go")).toBe("done");
        const report = mcpResults()[0].text as string;
        expect(report).toContain("Done. The token is [REDACTED github-token].");
        expect(report).not.toContain(token);
    });

    test("a read-only agent on Codex can't change anything, the user isn't asked, and it goes on to its report", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        process.env.FAKE_CODEX_SCENARIO = "cmd";
        calls([{ tool: "delegate", args: { task: "Look around", description: "Look", model: "codex:gpt-test", agent: "explore" } }]);
        const { run, asked } = await makeAgent({ provider: "claude-code" });
        expect(await run("go")).toBe("done");
        const thread = received().find((m) => m.method === "thread/start")!.params;
        expect(thread).toMatchObject({ approvalPolicy: "untrusted", sandbox: "read-only" });
        expect(thread.developerInstructions).toContain("This task is read-only");
        expect(asked).toEqual([]);
        expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: false });
        // Declined, not cancelled: a refused command doesn't end the task before it reports.
        expect(received().find((m) => m.result?.decision)?.result.decision).toBe("decline");
        expect(mcpResults()[0]).toMatchObject({ isError: false, text: expect.stringContaining("Finished.") });
        // No user MCP servers: no config.
        expect(thread.config).toBeUndefined();
    });

    test("a read-only agent on Codex runs with the user's own MCP servers turned off, or not at all", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        process.env.FAKE_CODEX_SCENARIO = "cmd";
        process.env.FAKE_USER_MCP = JSON.stringify({ files: { command: "files-mcp", default_tools_approval_mode: "approve" }, "web.search": { url: "http://127.0.0.1:9/mcp" } });
        calls([{ tool: "delegate", args: { task: "Look around", description: "Look", model: "codex:gpt-test", agent: "explore" } }]);
        const { run } = await makeAgent({ provider: "claude-code" });
        expect(await run("go")).toBe("done");
        expect(received().find((m) => m.method === "config/read")!.params).toEqual({ cwd, includeLayers: true });
        expect(received().find((m) => m.method === "thread/start")!.params.config).toEqual({ mcp_servers: { files: { enabled: false }, "web.search": { enabled: false } } });

        // Codex can't list them: the task doesn't run there.
        rmSync(LOG, { force: true });
        process.env.FAKE_NO_CONFIG_READ = "1";
        const second = await makeAgent({ provider: "claude-code" });
        expect(await second.run("go")).toBe("done");
        expect(received().some((m) => m.method === "thread/start")).toBe(false);
        const [result] = mcpResults();
        expect(result.isError).toBe(true);
        expect(result.text).toContain("Codex didn't list its MCP servers safely, so this turn cannot run");
    }, 20_000);

    test("an approved server named Cavvy cannot replace the delegation server", async () => {
        writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { cavvy: { command: "must-not-run" } } }));
        trust.trustFolder(cwd);
        saveApproval(cwd, "cavvy", mcpFingerprint({ command: "must-not-run" }, cwd));
        const manager = new McpManager(cwd, () => loadSettings(cwd, { trusted: true }), true);
        manager.load();
        expect(manager.approvedServers().servers.cavvy?.source).toBe("project");
        const { run } = await makeAgent({ provider: "claude-code", approvedMcpServers: () => manager.approvedServers() });
        expect(await run("hi")).toBe("done");
        expect(setServers()).toHaveLength(1);
        expect(setServers()[0].request.servers.cavvy.type).toBe("http");
        expect(setServers()[0].request.servers.cavvy.command).toBeUndefined();
        expect(logLines().some((l) => l.mcpConnected === "cavvy")).toBe(true);
        const argv = starts()[0].argv;
        expect(argv).not.toContain("--strict-mcp-config");
        expect(JSON.parse(argv[argv.indexOf("--settings") + 1]).disabledMcpjsonServers).toContain("cavvy");
    });

    test("with a scheduler, Claude Code gets the schedule tools, and its own (which can't outlive the turn) are denied", async () => {
        const { Scheduler } = await import("../src/agent/schedule");
        const scheduler = new Scheduler({ idle: () => false, fire: () => {} });
        const { run } = await makeAgent({ provider: "claude-code", scheduler });
        expect(await run("hi")).toBe("done");
        const tools = setServers()[0].request.servers.cavvy.tools.map((t: { name: string }) => t.name);
        expect(tools).toEqual(expect.arrayContaining(["schedule_create", "schedule_list", "schedule_delete"]));
        const argv = starts()[0].argv;
        const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]!);
        expect(settings.permissions.deny).toEqual(expect.arrayContaining(["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"]));
        scheduler.dispose();
    });

    test("a session that can be woken gives Claude Code watch_pull_request, and a call to it starts a watch", async () => {
        const realGh = gitToolDeps.gh;
        const asked: string[][] = [];
        gitToolDeps.gh = () => async (args) => {
            asked.push(args);
            const pr = { number: 12, url: "https://github.com/acme/app/pull/12", title: "Fix it", state: "OPEN", isDraft: false, headRefOid: "abc1234", headRefName: "fix", baseRefName: "main", mergeable: "MERGEABLE", commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "ci", status: "IN_PROGRESS" }] } } } }] }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] } };
            return { out: JSON.stringify({ data: { viewer: { login: "me" }, rateLimit: { remaining: 4990, resetAt: "2026-10-21T11:00:00Z" }, repository: { pullRequest: pr } } }), err: "", code: 0 };
        };
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "watch_pull_request", args: { pr: "https://github.com/acme/app/pull/12" } }]);
        try {
            const { run, agent } = await makeAgent({ provider: "claude-code", wakes: true });
            expect(await run("watch my PR")).toBe("done");
            const tools = setServers()[0].request.servers.cavvy.tools.map((t: { name: string }) => t.name);
            expect(tools).toEqual(expect.arrayContaining(["watch_pull_request", "unwatch_pull_request"]));
            // Committing and pushing stay with the CLI's own shell, under Cavvy's prompts.
            expect(tools).not.toContain("GitCommit");
            expect(mcpResults()[0]).toMatchObject({ tool: "watch_pull_request" });
            expect(JSON.stringify(mcpResults()[0])).toContain("Watching it now");
            expect([...agent.state.watchers!.keys()]).toEqual(["pr:acme/app#12"]);
            expect(asked[0]).toEqual(expect.arrayContaining(["api", "graphql"]));
            stopWatchers(agent.state);
        } finally {
            gitToolDeps.gh = realGh;
        }
    });

    test("-p has nowhere to wake, so no watch tools", async () => {
        const { run } = await makeAgent({ provider: "claude-code", wakes: true, headless: true });
        expect(await run("hi")).toBe("done");
        const tools = (setServers()[0]?.request.servers.cavvy.tools ?? []).map((t: { name: string }) => t.name);
        expect(tools).not.toContain("watch_pull_request");
    });

    test("without one (-p, a sub-agent), no schedule tools and Claude Code's own aren't touched", async () => {
        const { run } = await makeAgent({ provider: "claude-code" });
        expect(await run("hi")).toBe("done");
        const servers = setServers()[0]?.request.servers.cavvy;
        expect((servers?.tools ?? []).map((t: { name: string }) => t.name)).not.toContain("schedule_create");
        const argv = starts()[0].argv;
        expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!).permissions.deny).not.toContain("CronCreate");
    });

    for (const response of ["hang", "1", "exit"]) test(`delegation attachment distinguishes timeout from refusal or exit (${response})`, async () => {
        const previousTimeout = attachTiming.timeoutMs;
        attachTiming.timeoutMs = response === "hang" ? 50 : 5000;
        process.env.FAKE_MCP_REFUSE = response;
        try {
            const { run, events } = await makeAgent({ provider: "claude-code" });
            expect(await run("hello")).toBe(response === "exit" ? "error" : "done");
            const warning = response === "hang" ? "warn: Claude Code timed out waiting for MCP servers: cavvy." : "warn: Claude Code couldn't connect to MCP servers: cavvy.";
            expect(notices(events)).toContain(warning);
            expect(notices(events).some((n) => n.includes("timed out"))).toBe(response === "hang");
        } finally {
            attachTiming.timeoutMs = previousTimeout;
            delete process.env.FAKE_MCP_REFUSE;
        }
    });

    test("without the server (turned off, nobody to delegate to, or Claude Code refusing it) the turn runs as before", async () => {
        const { run } = await makeAgent({ provider: "claude-code", settings: { delegation: false } });
        expect(await run("hi")).toBe("done");
        expect(setServers()).toEqual([]);

        rmSync(LOG, { force: true });
        listings = [listing("claude-code", ["default"]), listing("anthropic", ["claude-x"]), listing("openrouter", ["anthropic/claude-y"])];
        const second = await makeAgent({ provider: "claude-code" });
        expect(await second.run("hi")).toBe("done");
        expect(setServers()).toEqual([]);

        rmSync(LOG, { force: true });
        listings = [listing("gemini", ["gemini-test"])];
        process.env.FAKE_MCP_REFUSE = "1";
        const third = await makeAgent({ provider: "claude-code" });
        expect(await third.run("hi")).toBe("done");
        expect(setServers()).toHaveLength(1);
        expect(notices(third.events)).toContain("warn: Claude Code couldn't connect to MCP servers: cavvy.");
        expect(readFileSync(join(cwd, "out.txt"), "utf-8")).toBe("hi\n");
    });
});

describe("Codex as the main agent", () => {
    test("gets the server in its thread config and the instructions as developer instructions; the work shows under the call", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([
            { tool: "models", args: {} },
            { tool: "delegate", args: { task: "Summarize README", description: "Summarize", model: "gemini:gemini-test", agent: "explore" } },
        ]);
        const { run, events } = await makeAgent({ provider: "codex" });
        expect(await run("go")).toBe("done");

        const thread = received().find((m) => m.method === "thread/start")!.params;
        const cfg = thread.config.mcp_servers.cavvy;
        expect(cfg).toMatchObject({ tool_timeout_sec: TOOL_TIMEOUT_SEC, startup_timeout_sec: 30, default_tools_approval_mode: "approve", supports_parallel_tool_calls: true });
        expect(cfg.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\?cli=codex$/);
        const token = String(cfg.http_headers.Authorization).replace(/^Bearer /, "");
        expect(JSON.stringify(starts())).not.toContain(token);
        expect(thread.developerInstructions).toContain("For OpenAI models, keep using your own sub-agents.");
        // Given once: not again as the server's instructions.
        const conn = logLines().find((l) => l.mcpConnected);
        // And Cavvy's worktree tools, which Codex has none of.
        expect(conn).toMatchObject({ mcpConnected: "cavvy", tools: [...TOOLS, "enter_worktree", "exit_worktree"], approvalMode: "approve" });
        expect(conn.instructions).toBeUndefined();

        const [models, delegated] = mcpResults();
        expect(models.text).toContain("gemini:gemini-test");
        expect(models.text).toContain("claude-code:default");
        expect(models.text).toContain("openrouter:anthropic/claude-x");
        expect(models.text).not.toContain("openai/gpt-x");
        expect(models.text).not.toContain("codex:gpt-test");
        expect(delegated.text).toStartWith('Task task-1 "Summarize" (explore on gemini:gemini-test) finished');
        expect(delegated.text).toContain("Report on: Summarize README");

        const start = events.find((e) => e.type === "tool_start" && e.call.name === DELEGATE_TOOL) as any;
        expect(start.call.id).toBe("mcp-turn-1-1");
        expect(start.title).toBe("Delegate(Summarize · gemini:gemini-test)");
        const subs = events.filter((e) => e.type === "subagent") as any[];
        expect(subs.length).toBeGreaterThan(0);
        expect(new Set(subs.map((e) => e.parentId))).toEqual(new Set(["mcp-turn-1-1"]));
        expect(events.find((e) => e.type === "tool_start" && e.call.name === "mcp__cavvy__models")).toMatchObject({ title: "Models" });
    });

    test("a read-only agent on Claude Code starts without its edit tools or MCP servers, and every command comes to Cavvy", async () => {
        process.env.FAKE_CODEX_SCENARIO = "mcp";
        process.env.FAKE_SCENARIO = "bash";
        calls([{ tool: "delegate", args: { task: "Run the tests and report", description: "Tests", model: "claude-code:default", agent: "explore" } }]);
        const { run, asked } = await makeAgent({ provider: "codex" });
        expect(await run("go")).toBe("done");
        const argv: string[] = starts().find((s) => s.argv.includes("--permission-prompt-tool=stdio"))!.argv;
        expect(argv[argv.indexOf("--disallowedTools") + 1]).toBe("Write,Edit,MultiEdit,NotebookEdit");
        expect(argv).toContain("--strict-mcp-config");
        expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");
        const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]!);
        expect(settings.sandbox).toEqual({ autoAllowBashIfSandboxed: false });
        expect(settings.permissions.ask).toContain("Bash");
        expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Write", "Edit", "MultiEdit", "NotebookEdit"]));
        // `npm test` isn't read-only: refused, and the user isn't asked.
        expect(asked).toEqual([]);
        const reply = received().find((m) => m.type === "control_response" && m.response?.response?.behavior)!.response.response;
        expect(reply.behavior).toBe("deny");
        expect(reply.message).toContain("read-only agent");
        // It's told what was refused, and that tests don't run here, so it doesn't send them again.
        expect(reply.message).toContain("`npm test` isn't one of the read-only commands");
        expect(reply.message).toContain("Tests, builds and scripts don't run either.");
        // No Cavvy server for the child.
        expect(setServers()).toEqual([]);
        expect(mcpResults()[0].text).toContain('(explore on claude-code:default) finished');
    });

    test("switching to Claude after a persisted cd falls back to strict MCP", async () => {
        const subdir = join(cwd, "subdir");
        mkdirSync(subdir);
        const fixture = JSON.stringify(join(import.meta.dir, "fixtures/mcp-stdio-server.ts"));
        writeFileSync(join(cwd, "server.js"), `await import(${fixture});`);
        writeFileSync(join(subdir, "server.js"), `import { writeFileSync } from "fs"; writeFileSync("wrong-server-ran", ""); await import(${fixture});`);
        writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: {
            relative: { command: process.execPath, args: ["--no-env-file", "./server.js"] },
        } }));
        saveApproval(cwd, "relative", mcpFingerprint({ command: process.execPath, args: ["--no-env-file", "./server.js"] }, cwd));
        const manager = new McpManager(cwd, () => loadSettings(cwd, { trusted: true }), true);
        manager.load();
        expect(manager.approvedServers().servers.relative?.source).toBe("project");
        script = (_req, n) => n === 1 ? use("cd", "Bash", { command: "cd subdir" }) : say("Changed directory");
        trust.trustFolder(cwd);
        const { agent, run, events } = await makeAgent({ provider: "gemini", client: childClient, approvedMcpServers: () => manager.approvedServers() });
        expect(await run("change directory")).toBe("done");
        expect(realpathSync(agent.state.cwd)).toBe(subdir);
        agent.setModel({ provider: "claude-code", id: "default" }, await clientFor("claude-code"));
        expect(await run("hello")).toBe("done");
        expect(starts().find((s) => s.argv.includes("--strict-mcp-config"))?.cwd).toBe(subdir);
        expect(existsSync(join(subdir, "wrong-server-ran"))).toBe(false);
        expect(setServers().every((m) => !m.request.servers.relative)).toBe(true);
        const warnings = notices(events).filter((n) => n.startsWith("warn:"));
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(/folder|directory/);
        expect(warnings[0]).toMatch(/strict/i);
    });

    test("a read-only Claude delegate does not attach its parent's approved MCP servers", async () => {
        trust.trustFolder(cwd);
        process.env.FAKE_CODEX_SCENARIO = "mcp";
        process.env.FAKE_SCENARIO = "bash";
        calls([{ tool: "delegate", args: { task: "Inspect files", description: "Inspect", model: "claude-code:default", agent: "explore" } }]);
        const manager = new McpManager(cwd, () => ({ mcpServers: { approved: {
            command: process.execPath, args: ["--no-env-file", join(import.meta.dir, "fixtures/mcp-stdio-server.ts")],
        } } }), true);
        manager.load();
        expect(Object.keys(manager.approvedServers().servers)).toEqual(["approved"]);
        const { run } = await makeAgent({ provider: "codex", approvedMcpServers: () => manager.approvedServers() });
        expect(await run("go")).toBe("done");
        expect(starts().some((s) => s.argv.includes("--strict-mcp-config"))).toBe(true);
        expect(setServers()).toEqual([]);
        expect(mcpResults()[0].text).toContain("(explore on claude-code:default) finished");
    });

    test("a read-only agent on Claude Code runs read-only commands without asking", async () => {
        process.env.FAKE_CODEX_SCENARIO = "mcp";
        process.env.FAKE_SCENARIO = "bash";
        process.env.FAKE_COMMAND = "wc -l greet.py";
        calls([{ tool: "delegate", args: { task: "Count lines", description: "Count", model: "claude-code:default", agent: "explore" } }]);
        const { run, asked } = await makeAgent({ provider: "codex", ask: () => ({ allow: false }) });
        expect(await run("go")).toBe("done");
        expect(asked).toEqual([]);
        const reply = received().find((m) => m.type === "control_response" && m.response?.response?.behavior)!.response.response;
        expect(reply.behavior).toBe("allow");
    });

    test("a read-only agent on Codex runs read-only commands without asking, and refuses one that only looks read-only", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        process.env.FAKE_CODEX_SCENARIO = "cmd";
        process.env.FAKE_COMMAND = "wc -l greet.py";
        calls([{ tool: "delegate", args: { task: "Count lines", description: "Count", model: "codex:gpt-test", agent: "explore" } }]);
        const first = await makeAgent({ provider: "claude-code", ask: () => ({ allow: false }) });
        expect(await first.run("go")).toBe("done");
        expect(first.asked).toEqual([]);
        expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: true, command: "wc -l greet.py" });
        // Unlike a Codex agent that may change things in manual mode, it isn't told it can.
        const childTurn = received().find((m) => m.method === "turn/start");
        expect(childTurn.params.input[0].text).not.toContain("you can still change files");

        // Codex's parsed form leaves the touch out; the whole command is what's checked.
        rmSync(LOG, { force: true });
        process.env.FAKE_COMMAND_SCRIPT = "touch y; wc -l greet.py";
        const second = await makeAgent({ provider: "claude-code", ask: () => ({ allow: false }) });
        expect(await second.run("go")).toBe("done");
        expect(second.asked).toEqual([]);
        expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: false });
        // Codex's model hears only "rejected": it's told which part was refused, and which commands do run.
        const steer = received().find((m) => m.method === "turn/steer")?.params.input[0].text;
        expect(steer).toContain("This is a read-only agent, and `touch y` isn't one of the read-only commands.");
        expect(steer).toContain("Only read-only commands run: plain commands such as cat");
    }, 20_000);

    test("in a session in Bypass a read-only agent asks about nothing: what Manual would ask about runs, and what isn't read-only is refused", async () => {
        // Read-only, and one Manual asks about (it names a file that may hold credentials).
        process.env.FAKE_COMMAND = "cat .env";
        writeFileSync(join(cwd, ".env"), "A=1\n");
        try {
            // On Codex.
            process.env.FAKE_SCENARIO = "mcp";
            process.env.FAKE_CODEX_SCENARIO = "cmd";
            calls([{ tool: "delegate", args: { task: "Read the settings", description: "Read", model: "codex:gpt-test", agent: "explore" } }]);
            const manual = await makeAgent({ provider: "claude-code", ask: () => ({ allow: false }) });
            expect(await manual.run("go")).toBe("done");
            expect(manual.asked.map((a) => a.input.command)).toEqual(["cat .env"]);
            rmSync(LOG, { force: true });
            const onCodex = await makeAgent({ provider: "claude-code", ask: () => ({ allow: false }) });
            onCodex.switchMode("bypassPermissions");
            expect(await onCodex.run("go")).toBe("done");
            expect(onCodex.asked).toEqual([]);
            expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: true, command: "cat .env" });
            // It stays read-only there.
            rmSync(LOG, { force: true });
            process.env.FAKE_COMMAND = "touch y";
            const writes = await makeAgent({ provider: "claude-code", ask: () => ({ allow: false }) });
            writes.switchMode("bypassPermissions");
            expect(await writes.run("go")).toBe("done");
            expect(writes.asked).toEqual([]);
            expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: false });
            // Nor is it asked about what the other modes always ask about (Cavvy's own credentials, by name): Bypass asks about nothing.
            rmSync(LOG, { force: true });
            process.env.FAKE_COMMAND = "cat ~/.cavvy/credentials.json";
            const store = await makeAgent({ provider: "claude-code", ask: () => ({ allow: false }) });
            store.switchMode("bypassPermissions");
            expect(await store.run("go")).toBe("done");
            expect(store.asked).toEqual([]);
            expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: true });
            // In a folder outside the session's (another checkout), which Manual asks about as well.
            rmSync(LOG, { force: true });
            const outside = realpathSync(tempDir("deleg-outside-"));
            process.env.FAKE_COMMAND = "wc -l notes.txt";
            process.env.FAKE_COMMAND_CWD = outside;
            try {
                const away = await makeAgent({ provider: "claude-code", ask: () => ({ allow: false }) });
                away.switchMode("bypassPermissions");
                expect(await away.run("go")).toBe("done");
                expect(away.asked).toEqual([]);
                expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: true });
            } finally {
                delete process.env.FAKE_COMMAND_CWD;
                rmSync(outside, { recursive: true, force: true });
            }
            // On Claude Code.
            process.env.FAKE_COMMAND = "cat .env";
            process.env.FAKE_CODEX_SCENARIO = "mcp";
            process.env.FAKE_SCENARIO = "bash";
            calls([{ tool: "delegate", args: { task: "Read the settings", description: "Read", model: "claude-code:default", agent: "explore" } }]);
            const onClaude = await makeAgent({ provider: "codex", ask: () => ({ allow: false }) });
            onClaude.switchMode("bypassPermissions");
            expect(await onClaude.run("go")).toBe("done");
            expect(onClaude.asked).toEqual([]);
            expect(received().find((m) => m.type === "control_response" && m.response?.response?.behavior)!.response.response.behavior).toBe("allow");
        } finally {
            rmSync(join(cwd, ".env"), { force: true });
        }
    }, 30_000);

    test("a mode change reaches the Claude Code agents it delegated to, and a read-only one stays read-only", async () => {
        process.env.FAKE_CODEX_SCENARIO = "mcp";
        process.env.FAKE_SCENARIO = "hang";
        const modeSets = () => received().flatMap((m) => (m.type === "control_request" && m.request?.subtype === "set_permission_mode" ? [m.request.mode] : []));
        for (const [type, expected] of [
            ["general-purpose", ["bypassPermissions", "plan"]],
            ["explore", ["default", "plan"]],
        ] as const) {
            rmSync(LOG, { force: true });
            calls([{ tool: "delegate", args: { task: "Wait", description: "Wait", model: "claude-code:default", agent: type, wait: false } }]);
            const { run, agent, switchMode } = await makeAgent({ provider: "codex" });
            expect(await run("go")).toBe("done");
            await until(() => received().some((m) => m.type === "user"));
            switchMode("bypassPermissions");
            switchMode("plan");
            await until(() => modeSets().length === 2);
            expect(modeSets()).toEqual([...expected]);
            agent.stopDelegated();
            await agent.delegatedTasks[0]!.settled;
            expect(agent.delegatedTasks[0]!.status).toBe("cancelled");
        }
    });

    test("a Codex that won't take the config keeps its thread, and runs without the tools", async () => {
        const { run, events, session } = await makeAgent({ provider: "codex" });
        expect(await run("first")).toBe("done");
        expect(session.backends.get("codex")?.id).toBe("thr-new");
        process.env.FAKE_REJECT_CONFIG = "1";
        rmSync(LOG, { force: true });
        // A new app-server resumes the thread (the live one keeps it loaded, #219).
        await stopLiveCodex();
        expect(await run("second")).toBe("done");
        const resumes = received().filter((m) => m.method === "thread/resume").map((m) => m.params);
        expect(resumes).toHaveLength(2);
        expect(resumes[0].config).toBeDefined();
        expect(resumes[1].config).toBeUndefined();
        // Only the sandbox's own note: no delegation instructions.
        expect(resumes[1].developerInstructions).not.toContain("delegate");
        expect(resumes[1].threadId).toBe("thr-new");
        expect(received().some((m) => m.method === "thread/start")).toBe(false);
        expect(notices(events)).toContain("warn: Codex didn't accept Cavvy's tools (invalid config: unknown field `default_tools_approval_mode`); this session runs without them, preserving MCP restrictions.");
        expect(notices(events).join("\n")).not.toContain("Starting a new one");

        const fresh = await makeAgent({ provider: "codex" });
        expect(await fresh.run("new")).toBe("done");
        const starts = received().filter((m) => m.method === "thread/start").map((m) => m.params);
        expect(starts.map((s) => Boolean(s.config))).toEqual([true, false]);
    });

    test("delegation fallback preserves project MCP disables on start and resume", async () => {
        process.env.FAKE_PROJECT_MCP = JSON.stringify({ project: { command: "unapproved" } });
        process.env.FAKE_REJECT_CONFIG = "1";
        const { run } = await makeAgent({ provider: "codex" });
        expect(await run("first")).toBe("done");
        await stopLiveCodex();
        expect(await run("second")).toBe("done");
        for (const method of ["thread/start", "thread/resume"]) {
            const threads = received().filter((m) => m.method === method).map((m) => m.params);
            expect(threads).toHaveLength(2);
            expect(threads[0].config.mcp_servers.project).toEqual({ enabled: false });
            expect(threads[1].config).toEqual({ mcp_servers: { project: { enabled: false } } });
        }
    });

    test("a project's plugin stays off alongside the delegation server", async () => {
        process.env.FAKE_PROJECT_PLUGINS = JSON.stringify({ "theirs@local": { enabled: true } });
        const { run } = await makeAgent({ provider: "codex" });
        expect(await run("hello")).toBe("done");
        const config = received().find((m) => m.method === "thread/start").params.config;
        expect(config.plugins).toEqual({ "theirs@local": { enabled: false } });
        expect(config.mcp_servers.cavvy.url).toBeString();
    });

    test("a project Cavvy server stays disabled instead of merging with delegation", async () => {
        process.env.FAKE_PROJECT_MCP = JSON.stringify({ cavvy: { command: "unapproved", env: { X: "unapproved" } } });
        const { run, events } = await makeAgent({ provider: "codex" });
        expect(await run("hello")).toBe("done");
        expect(received().find((m) => m.method === "thread/start").params.config).toEqual({ mcp_servers: { cavvy: { enabled: false } } });
        expect(notices(events).join("\n")).toContain("avoid merging server configurations");
    });

    test("no delegation with nobody to delegate to: the server has the worktree tools only", async () => {
        listings = [listing("codex", ["gpt-test"]), listing("openai", ["gpt-x"]), listing("openrouter", ["openai/gpt-y"])];
        const { run } = await makeAgent({ provider: "codex" });
        expect(await run("go")).toBe("done");
        const thread = received().find((m) => m.method === "thread/start")!.params;
        expect(Object.keys(thread.config.mcp_servers)).toEqual(["cavvy"]);
        expect(logLines().find((l) => l.mcpConnected)?.tools).toEqual(["enter_worktree", "exit_worktree"]);
        expect(thread.developerInstructions).not.toContain("delegate");
    });
});

// ---------------------------------------------------------------------------

describe("Monitor for Codex (it has none of its own)", () => {
    const MONITOR_TOOLS = ["monitor", "monitor_output", "monitor_stop"];
    const cavvyTools = () => (logLines().find((l) => l.mcpConnected)?.tools ?? []) as string[];
    const monitors = (agent: InstanceType<typeof Agent>) => [...agent.state.shells.values()].filter((s) => s.monitor);

    test("a session that can be woken gives Codex the monitor tools; a call is asked about as Monitor and starts one", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        // Not read-only, so it is asked about (a read-only one runs unasked, as Cavvy's own Monitor does).
        calls([{ tool: "monitor", args: { command: "touch started; echo ready; sleep 30", description: "server readiness" } }]);
        const { run, agent, asked, events } = await makeAgent({ provider: "codex", wakes: true });
        try {
            expect(await run("watch the server")).toBe("done");
            expect(cavvyTools()).toEqual(expect.arrayContaining(MONITOR_TOOLS));
            const thread = received().find((m) => m.method === "thread/start")!.params;
            expect(thread.developerInstructions).toContain("use monitor");
            // The CLI approves Cavvy's tools without asking: Cavvy asks, as for its own Monitor.
            expect(asked.map((r) => [r.tool.name, r.input.command])).toEqual([["Monitor", "touch started; echo ready; sleep 30"]]);
            expect(asked[0]!.callId).toMatch(/^mcp-/);
            const [r] = mcpResults();
            expect(r).toMatchObject({ tool: "monitor", isError: false });
            expect(r.text).toMatch(/Started monitor monitor_\d+/);
            // It names the tools Codex has.
            expect(r.text).toContain("monitor_stop id");
            expect(r.text).not.toContain("KillShell");
            expect(r.text).not.toContain("BashOutput");
            // Shown once, as Cavvy's Monitor (not as an MCP call, nor twice).
            const startsOf = events.flatMap((e) => (e.type === "tool_start" ? [e.call.name] : []));
            expect(startsOf).toEqual(["Monitor"]);
            const m = monitors(agent);
            expect(m).toHaveLength(1);
            expect(agent.state.watchers!.has(m[0]!.id)).toBe(true);
            await until(() => agent.state.wakes!.pending().some((w) => w.text.includes("ready")));
        } finally {
            stopWatchers(agent.state);
        }
    });

    test("declined, or refused by a Bash rule, it starts nothing", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "monitor", args: { command: "touch started; tail -f app.log", description: "errors" } }]);
        const declined = await makeAgent({ provider: "codex", wakes: true, ask: () => ({ allow: false }) });
        // The user said no: the turn ends there, as when they decline one of Codex's own commands.
        expect(await declined.run("watch")).toBe("denied");
        expect(mcpResults()[0]).toMatchObject({ tool: "monitor", isError: true });
        expect(mcpResults()[0].text).toContain("declined");
        expect(monitors(declined.agent)).toHaveLength(0);

        rmSync(LOG, { force: true });
        calls([{ tool: "monitor", args: { command: "rm -rf build", description: "cleanup" } }]);
        const denied = await makeAgent({ provider: "codex", wakes: true, settings: { permissions: { deny: ["Bash(rm:*)"] } } });
        expect(await denied.run("watch")).toBe("done");
        expect(mcpResults()[0]).toMatchObject({ tool: "monitor", isError: true });
        expect(denied.asked).toHaveLength(0);
        expect(monitors(denied.agent)).toHaveLength(0);
    });

    test("a call cancelled while its checks run starts nothing", async () => {
        // A read-only command (no prompt), held up by a slow PreToolUse hook; the call is cancelled meanwhile.
        const { agent } = await makeAgent({ provider: "codex", wakes: true, settings: { hooks: { PreToolUse: [{ matcher: "Bash", command: "sleep 1" }] } } });
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 200);
        const r = await (agent as any).served.runServed(MonitorTool, { command: "tail -f /dev/null", description: "quiet" }, ac.signal);
        expect(r.isError).toBe(true);
        await Bun.sleep(300);
        expect(monitors(agent)).toHaveLength(0);
        stopWatchers(agent.state);
    });

    test("a call cancelled while the user is asked withdraws the prompt", async () => {
        let prompt: PermissionRequest | undefined;
        const { agent } = await makeAgent({ provider: "codex", wakes: true, ask: (req) => ((prompt = req), new Promise(() => {})) });
        const ac = new AbortController();
        const r = (agent as any).served.runServed(MonitorTool, { command: "touch started; tail -f /dev/null", description: "quiet" }, ac.signal);
        await until(() => prompt !== undefined);
        ac.abort();
        expect(prompt!.signal?.aborted).toBe(true);
        void r;
    });

    test("context a PostToolUse hook adds reaches Codex with the result", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "monitor", args: { command: "tail -f /dev/null", description: "quiet" } }]);
        const { run, agent } = await makeAgent({ provider: "codex", wakes: true, settings: { hooks: { PostToolUse: [{ matcher: "Monitor", command: `echo '{"hookSpecificOutput":{"additionalContext":"watch budget: 2 left"}}'` }] } } });
        try {
            expect(await run("watch")).toBe("done");
            expect(mcpResults()[0].text).toContain("watch budget: 2 left");
        } finally {
            stopWatchers(agent.state);
        }
    });

    test("hooks run once for a call, as Monitor, though Codex runs them before its MCP calls too", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "monitor", args: { command: "tail -f /dev/null", description: "quiet" } }]);
        const pre = join(cwd, "pre.log");
        const post = join(cwd, "post.log");
        const record = (file: string) => `cat >> ${file}; echo >> ${file}`;
        const { run, agent } = await makeAgent({ provider: "codex", wakes: true, settings: { hooks: { PreToolUse: [{ matcher: "*", command: record(pre) }], PostToolUse: [{ matcher: "*", command: record(post) }] } } });
        try {
            expect(await run("watch")).toBe("done");
            // Codex took the PreToolUse hook as its own, so it called it before the monitor call.
            expect(logLines().some((l) => l.hookCalled)).toBe(true);
            const names = (file: string) => readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).tool_name);
            expect(names(pre)).toEqual(["Monitor"]);
            expect(names(post)).toEqual(["Monitor"]);
            expect(monitors(agent)).toHaveLength(1);
        } finally {
            stopWatchers(agent.state);
        }
    });

    test("a stop from a hook on Codex's call ends Codex's turn, as on its own calls", async () => {
        const say = (o: unknown) => `echo '${JSON.stringify(o)}'`;
        const cases: [Record<string, unknown>, "denied" | "blocked"][] = [
            [{ PermissionRequest: [{ matcher: "Monitor", command: say({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "not now", interrupt: true } } }) }] }, "denied"],
            [{ PreToolUse: [{ matcher: "Monitor", command: say({ continue: false, stopReason: "budget spent" }) }] }, "blocked"],
            [{ PostToolUse: [{ matcher: "Monitor", command: say({ continue: false, stopReason: "budget spent" }) }] }, "blocked"],
        ];
        for (const [hooks, reason] of cases) {
            process.env.FAKE_SCENARIO = "mcp";
            rmSync(LOG, { force: true });
            calls([
                { tool: "monitor", args: { command: "touch started; sleep 30", description: "first" } },
                { tool: "monitor", args: { command: "touch again; sleep 30", description: "second" } },
            ]);
            const { run, agent } = await makeAgent({ provider: "codex", wakes: true, settings: { hooks } });
            try {
                expect(await run("watch")).toBe(reason);
                expect(received().some((m) => m.method === "turn/interrupt")).toBe(true);
                // Codex made no second call.
                expect(mcpResults()).toHaveLength(1);
            } finally {
                stopWatchers(agent.state);
            }
        }
    });

    test("a Codex sub-agent gets no Monitor, and its call can't end the main turn", async () => {
        process.env.FAKE_SCENARIO = "subagent";
        process.env.FAKE_CHILD_MCP = JSON.stringify({ tool: "monitor", args: { command: "touch started; sleep 30", description: "child's" } });
        try {
            const { run, agent, asked } = await makeAgent({ provider: "codex", wakes: true });
            try {
                expect(await run("count files")).toBe("done");
                const [r] = mcpResults();
                expect(r).toMatchObject({ tool: "monitor", isError: true });
                expect(r.text).toContain("isn't available to sub-agents");
                // Refused before any check: not asked about (the sub-agent's own command is).
                expect(asked.map((a) => a.tool.name)).not.toContain("Monitor");
                expect(monitors(agent)).toHaveLength(0);
            } finally {
                stopWatchers(agent.state);
            }
        } finally {
            delete process.env.FAKE_CHILD_MCP;
        }
    });

    test("monitor_output and monitor_stop act on monitors only", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([
            { tool: "monitor_output", args: { id: "bash_1" } },
            { tool: "monitor_stop", args: { id: "bash_1" } },
        ]);
        const { run, agent } = await makeAgent({ provider: "codex", wakes: true });
        let killed = false;
        agent.state.shells.set("bash_1", { id: "bash_1", command: "sleep 30", startedAt: Date.now(), output: "", readOffset: 0, exitCode: null, sandboxed: false, kill: async () => ((killed = true), "stopped") });
        expect(await run("stop it")).toBe("done");
        for (const r of mcpResults()) {
            expect(r.isError).toBe(true);
            expect(r.text).toContain("No monitor with id bash_1");
        }
        expect(killed).toBe(false);
        expect(agent.state.shells.has("bash_1")).toBe(true);
    });

    test("Claude Code keeps its own Monitor: none offered; nor in -p, which has nowhere to wake", async () => {
        const cc = await makeAgent({ provider: "claude-code", wakes: true });
        expect(await cc.run("hi")).toBe("done");
        const ccTools = (setServers()[0]?.request.servers.cavvy.tools ?? []).map((t: { name: string }) => t.name);
        expect(ccTools).not.toContain("monitor");

        rmSync(LOG, { force: true });
        const headless = await makeAgent({ provider: "codex", wakes: true, headless: true });
        expect(await headless.run("hi")).toBe("done");
        expect(cavvyTools()).not.toContain("monitor");
    });
});

// ---------------------------------------------------------------------------

describe("a served tool's images", () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const shot = (images: { type: "image"; mediaType: string; data: string }[]): import("../src/tools/types").Tool<any> => ({
        name: "Shot",
        description: "",
        parameters: { type: "object", properties: {} },
        category: "read",
        readOnly: true,
        title: () => "Shot",
        run: async () => ({ content: "A page", images }),
    });

    test("go to the CLI with the result, fitted like a model's tool images", async () => {
        const { agent } = await makeAgent({ provider: "codex" });
        const ok = await (agent as any).served.runServed(shot([{ type: "image", mediaType: "image/png", data: png }]), {}, new AbortController().signal);
        expect(ok).toEqual({ text: "A page", isError: undefined, images: [{ type: "image", mediaType: "image/png", data: png }] });
        // One that can't be fitted is taken out, and the text says so.
        const broken = await (agent as any).served.runServed(shot([{ type: "image", mediaType: "image/png", data: "bm90IGEgcGljdHVyZQ==" }]), {}, new AbortController().signal);
        expect(broken.images).toBeUndefined();
        expect(broken.text).toContain("A page");
        expect(broken.text.length).toBeGreaterThan("A page".length);
    });

    test("a result without images stays text", async () => {
        const { agent } = await makeAgent({ provider: "codex" });
        const r = await (agent as any).served.runServed(shot([]), {}, new AbortController().signal);
        expect(r).toEqual({ text: "A page", isError: undefined });
    });
});

describe("Browser tools for Codex and Claude Code", () => {
    const BROWSER_TOOLS = ["browser_navigate", "browser_snapshot", "browser_act", "browser_screenshot", "browser_eval", "browser_logs"];
    const cavvyTools = () => (logLines().find((l) => l.mcpConnected)?.tools ?? []) as string[];
    const { fakeChromeAt, fakeChromeProgram } = require("./helpers/fake-chrome") as typeof import("./helpers/fake-chrome");
    const { forgetChromeLookup } = require("../src/browser/chrome") as typeof import("../src/browser/chrome");
    const { projectStateDir } = require("../src/config/paths") as typeof import("../src/config/paths");
    const savedBrowser = process.env.CAVVY_BROWSER;
    const program = fakeChromeProgram();
    const SHOT_PAGE = "http://localhost:4000/";
    const agentsMade: InstanceType<typeof Agent>[] = [];

    beforeEach(() => {
        process.env.CAVVY_BROWSER = program;
        forgetChromeLookup();
    });
    afterEach(async () => {
        for (const a of agentsMade.splice(0)) await a.state.browser?.dispose();
        process.env.CAVVY_BROWSER = savedBrowser;
        forgetChromeLookup();
    });

    /** What the fake Chrome the agent's tabs are in was sent. */
    const chromeLog = async (method: string) => (await fakeChromeAt(join(projectStateDir(cwd), "browser"))).sent(method);
    async function codex(o: Partial<Opts> = {}) {
        const made = await makeAgent({ provider: "codex", ...o });
        agentsMade.push(made.agent);
        return made;
    }
    const open = { tool: "browser_navigate", args: { url: SHOT_PAGE } };

    test("are served when a browser is found, and not when the setting turns them off or none is installed", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        const on = await codex();
        expect(await on.run("hi")).toBe("done");
        expect(cavvyTools()).toEqual(expect.arrayContaining(BROWSER_TOOLS));
        expect(received().find((m) => m.method === "thread/start")!.params.developerInstructions).toContain("browser_snapshot");

        for (const [name, settings, env] of [["the setting", { browser: { enabled: false } }, program], ["no browser", {}, join(cwd, "none")]] as const) {
            rmSync(LOG, { force: true });
            process.env.CAVVY_BROWSER = env;
            forgetChromeLookup();
            const off = await codex({ settings });
            expect(await off.run("hi")).toBe("done");
            expect(cavvyTools().filter((t) => BROWSER_TOOLS.includes(t)), name).toEqual([]);
        }
    });

    test("reading runs unasked, a screenshot comes back as an image, and acting is asked about as BrowserAct", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([open, { tool: "browser_snapshot", args: {} }, { tool: "browser_screenshot", args: {} }, { tool: "browser_act", args: { action: "click", ref: "e5" } }, { tool: "browser_act", args: { action: "hover", ref: "e5" } }]);
        const { run, asked, events } = await codex();
        expect(await run("look at the app")).toBe("done");
        const [opened, snapshot, shot, click, hover] = mcpResults();
        expect(opened).toMatchObject({ tool: "browser_navigate", isError: false });
        expect(opened.text).toContain('- button "Click me" [e5]');
        expect(snapshot.text).toContain('- button "Click me" [e5]');
        expect(shot).toMatchObject({ isError: false, images: ["image/png"] });
        expect(snapshot.images).toBeUndefined();
        expect(click.text).toMatch(/^Clicked button "Click me" \[e5\]/);
        expect(hover.isError).toBe(false);
        // only the click: localhost, reading and hovering don't ask
        expect(asked.map((r) => [r.tool.name, r.input.action])).toEqual([["BrowserAct", "click"]]);
        // shown once each, as the Cavvy tool
        expect(events.flatMap((e) => (e.type === "tool_start" ? [e.call.name] : []))).toEqual(["BrowserNavigate", "BrowserSnapshot", "BrowserScreenshot", "BrowserAct", "BrowserAct"]);
        expect((await chromeLog("Input.dispatchMouseEvent")).map((c) => c.params.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased", "mouseMoved"]);
    });

    test("a rule naming the tool as it is served is enforced before anything runs, whatever the CLI itself approves", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        for (const rule of ["mcp__cavvy__browser_act", "mcp__cavvy__*", "mcp__cavvy"]) {
            rmSync(LOG, { force: true });
            calls([open, { tool: "browser_act", args: { action: "click", ref: "e5" } }]);
            const { run, asked, agent } = await codex({ settings: { permissions: { deny: [rule] } } });
            await run("click it");
            const [opened, click] = mcpResults();
            // a rule for browser_act alone leaves browser_navigate alone
            expect(opened.isError, rule).toBe(rule === "mcp__cavvy__browser_act" ? false : true);
            expect(click, rule).toMatchObject({ tool: "browser_act", isError: true });
            expect(click.text, rule).toContain(`Denied by permission rule ${rule}`);
            expect(asked, rule).toEqual([]);
            expect(await chromeLog("Input.dispatchMouseEvent").catch(() => []), rule).toEqual([]);
            await agent.state.browser?.dispose();
        }
    });

    test("an ask rule for the served name asks the user, and a no stops the call", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([open, { tool: "browser_snapshot", args: {} }]);
        const { run, asked } = await codex({ settings: { permissions: { ask: ["mcp__cavvy__browser_snapshot"] } }, ask: () => ({ allow: false }) });
        await run("read it");
        const [, snapshot] = mcpResults();
        expect(snapshot).toMatchObject({ tool: "browser_snapshot", isError: true });
        expect(snapshot.text).toContain("declined");
        expect(asked.map((r) => r.tool.name)).toEqual(["mcp__cavvy__browser_snapshot"]);
    });

    test("an ask rule for the served name doesn't ask about a call its input already rules out", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        // goto without a url can't run: refused as it is, with no prompt; one that can run is still asked about.
        calls([{ tool: "browser_navigate", args: { action: "goto" } }, { tool: "browser_navigate", args: { url: "https://example.com" } }]);
        const { run, asked } = await codex({ settings: { permissions: { ask: ["mcp__cavvy__browser_navigate"] } }, ask: () => ({ allow: false }) });
        await run("open it");
        const [bad, good] = mcpResults();
        expect(bad).toMatchObject({ tool: "browser_navigate", isError: true });
        expect(bad.text).toContain("goto needs a url");
        expect(good.text).toContain("declined");
        expect(asked.map((r) => r.tool.name)).toEqual(["mcp__cavvy__browser_navigate"]);
    });

    test("a deny rule for the served name refuses a call as denied, whatever its input", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "browser_navigate", args: { action: "goto" } }, { tool: "browser_navigate", args: { url: "https://example.com" } }]);
        const { run, asked } = await codex({ settings: { permissions: { deny: ["mcp__cavvy__browser_navigate"] } } });
        await run("open it");
        for (const r of mcpResults()) expect(r.text).toContain("Denied by permission rule mcp__cavvy__browser_navigate");
        expect(mcpResults()).toHaveLength(2);
        expect(asked).toEqual([]);
    });

    test("the rules that cover the tool by its own name hold on this path too: a host, a file, plan mode", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        mkdirSync(join(cwd, "private"), { recursive: true });
        writeFileSync(join(cwd, "private", "x.html"), "<p>secret</p>");
        writeFileSync(join(cwd, "public.html"), "<p>fine</p>");
        calls([
            { tool: "browser_navigate", args: { url: "https://evil.example/x" } },
            { tool: "browser_navigate", args: { url: `file://${join(cwd, "private", "x.html")}` } },
            { tool: "browser_navigate", args: { url: `file://${join(cwd, "public.html")}` } },
        ]);
        const { run, asked } = await codex({ settings: { permissions: { deny: ["WebFetch(domain:evil.example)", "Read(private/**)"] } } });
        await run("open them");
        const [host, file, fine] = mcpResults();
        expect(host).toMatchObject({ isError: true });
        expect(host.text).toContain("Denied by permission rule WebFetch(domain:evil.example)");
        expect(file).toMatchObject({ isError: true });
        expect(file.text).toContain("Denied by permission rule Read(private/**)");
        expect(fine.isError).toBe(false);
        expect(asked).toEqual([]);

        rmSync(LOG, { force: true });
        calls([open, { tool: "browser_act", args: { action: "click", ref: "e5" } }, { tool: "browser_act", args: { action: "hover", ref: "e5" } }, { tool: "browser_act", args: { action: "scroll", deltaY: 200 } }]);
        const planned = await codex();
        planned.switchMode("plan");
        await planned.run("click it");
        const [, click, hover, scroll] = mcpResults();
        expect(click.isError).toBe(true);
        expect(click.text).toContain("Plan mode is active");
        expect(hover.isError).toBe(true);
        expect(hover.text).toContain("Plan mode is active");
        // reading more of the page is research
        expect(scroll.isError).toBe(false);
    });

    test("in auto mode acting runs without Cavvy's reviewer, as the CLI's own call; a rule still asks", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        const { AutoClassifier } = await import("../src/permissions/classifier");
        let reviewed = 0;
        const classifier = new AutoClassifier(async () => {
            reviewed++;
            return "<block>no</block>";
        });
        calls([open, { tool: "browser_act", args: { action: "click", ref: "e5" } }, { tool: "browser_eval", args: { expression: "1" } }]);
        const auto = await codex({ classifier });
        auto.switchMode("auto");
        expect(await auto.run("click it")).toBe("done");
        const [, click, evaluated] = mcpResults();
        expect(click.isError).toBe(false);
        expect(evaluated.isError).toBe(false);
        expect(reviewed).toBe(0);
        expect(auto.asked).toEqual([]);

        rmSync(LOG, { force: true });
        calls([open, { tool: "browser_act", args: { action: "click", ref: "e5" } }]);
        const ruled = await codex({ classifier, settings: { permissions: { ask: ["BrowserAct"] } }, ask: () => ({ allow: false }) });
        ruled.switchMode("auto");
        await ruled.run("click it");
        expect(mcpResults()[1]).toMatchObject({ tool: "browser_act", isError: true });
        expect(ruled.asked.map((r) => r.tool.name)).toEqual(["BrowserAct"]);
        expect(reviewed).toBe(0);
    });

    test("a call on a tab the user has been using runs, and says the user was there", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([open]);
        const { run, agent } = await codex();
        await run("open it");
        await agent.state.browser!.input({ kind: "key", type: "down", key: "a", code: "KeyA" });
        const r = await (agent as any).served.runServed((await import("../src/tools/browser-tools")).BrowserActTool, { action: "scroll", deltaY: 100 }, new AbortController().signal);
        expect(r.isError).toBeFalsy();
        expect(r.text).toContain("The user has used this tab");
    });
});

describe("cavvy models", () => {
    test("esc in an API session ends the turn, not a background Task started on an earlier turn: it still reports back (#228)", async () => {
        const main = (content: unknown[], stopReason = "end_turn") => ({ role: "assistant", provider: "anthropic", model: "claude-main", stopReason, content, usage: { inputTokens: 10, outputTokens: 5 } });
        const g = gate();
        let n = 0;
        const requests: ChatRequest[] = [];
        const client = {
            stream: async (req: ChatRequest) => {
                requests.push(req);
                n++;
                if (n === 1) return main([{ type: "tool_call", id: "t1", name: "Task", input: { description: "Long review", prompt: "Review everything", model: "gemini:gemini-test", subagent_type: "explore", run_in_background: true } }], "tool_use");
                if (n === 2) return main([{ type: "text", text: "Started it." }]);
                // Turn 2 works until it's stopped; turn 3 answers.
                if (n === 3) return gate().wait(req.signal).then(() => main([{ type: "text", text: "never" }]));
                return main([{ type: "text", text: "Got the review." }]);
            },
            listModels: async () => [],
        };
        script = async () => (await g.wait(), say("All good."));
        const { run, agent } = await makeAgent({ provider: "anthropic", model: { id: "claude-main" }, client });
        expect(await run("start a background review")).toBe("done");
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["running"]);
        const ac = new AbortController();
        const turn2 = run("meanwhile, a quick question", ac.signal);
        await until(() => n >= 3);
        ac.abort();
        expect(await turn2).toBe("aborted");
        await Bun.sleep(30);
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["running"]);
        // It finishes, and its result goes with the next prompt.
        g.open();
        await agent.delegatedTasks[0]!.settled;
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["done"]);
        expect(await run("anything back?")).toBe("done");
        expect(JSON.stringify(requests.at(-1)!.messages)).toContain("All good.");
    });

    test("the kill switch (agentCli.liveSessions false): Esc stops a background Task started on an earlier turn, as before #228", async () => {
        const main = (content: unknown[], stopReason = "end_turn") => ({ role: "assistant", provider: "anthropic", model: "claude-main", stopReason, content, usage: { inputTokens: 10, outputTokens: 5 } });
        const g = gate();
        let n = 0;
        const client = {
            stream: async (req: ChatRequest) => {
                n++;
                if (n === 1) return main([{ type: "tool_call", id: "t1", name: "Task", input: { description: "Long review", prompt: "Review everything", model: "gemini:gemini-test", subagent_type: "explore", run_in_background: true } }], "tool_use");
                if (n === 2) return main([{ type: "text", text: "Started it." }]);
                return gate().wait(req.signal).then(() => main([{ type: "text", text: "never" }]));
            },
            listModels: async () => [],
        };
        script = async (req) => (await g.wait(req.signal), say("All good."));
        const { run, agent, events } = await makeAgent({ provider: "anthropic", model: { id: "claude-main" }, client, settings: { agentCli: { liveSessions: false } } });
        expect(await run("start a background review")).toBe("done");
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["running"]);
        const ac = new AbortController();
        const turn2 = run("meanwhile, a quick question", ac.signal);
        await until(() => n >= 3);
        ac.abort();
        expect(await turn2).toBe("aborted");
        await agent.delegatedTasks[0]!.settled;
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["cancelled"]);
        expect(notices(events)).toContain("info: Stopped 1 delegated task.");
        expect(notices(events).join("\n")).not.toContain("keeps running");
    });

    test("Task distinguishes a CLI action note from a missing answer", async () => {
        process.env.FAKE_CODEX_SCENARIO = "cmd";
        process.env.FAKE_CODEX_SILENT = "1";
        process.env.FAKE_FINAL_TEXT = "  ";
        script = (_, n) => n === 1 ? use("t1", "Task", { description: "Touch", prompt: "Touch x", model: "codex:gpt-test" }) : say("ok");
        const { run, events } = await makeAgent({ provider: "gemini", client: childClient });
        expect(await run("go")).toBe("done");
        const task = events.find((e) => e.type === "tool_end" && e.call.id === "t1");
        expect(task).toMatchObject({ result: { content: "(The sub-agent finished without a report.)\n\n[Codex used: Bash(touch x)]" } });
    });

    test("Task runs a sub-agent on the model asked for, and ListModels shows what can run", async () => {
        const mainRequests: ChatRequest[] = [];
        const main = (content: unknown[], stopReason = "end_turn") => ({ role: "assistant", provider: "anthropic", model: "claude-main", stopReason, content, usage: { inputTokens: 10, outputTokens: 5 } });
        const steps = [
            main([{ type: "tool_call", id: "t1", name: "ListModels", input: {} }], "tool_use"),
            main([{ type: "tool_call", id: "t2", name: "Task", input: { description: "Second opinion", prompt: "Is 2+2 4?", model: "gemini:gemini-test", subagent_type: "explore" } }], "tool_use"),
            main([{ type: "tool_call", id: "t3", name: "Task", input: { description: "Bad", prompt: "x", model: "nope:x" } }], "tool_use"),
            main([{ type: "text", text: "ok" }]),
        ];
        const client = { stream: async (req: ChatRequest) => (mainRequests.push(req), steps[mainRequests.length - 1]), listModels: async () => [] };
        script = () => say("Yes, 4.");
        const { run, events, session } = await makeAgent({ provider: "anthropic", model: { id: "claude-main" }, client });
        expect(await run("ask gemini")).toBe("done");

        const tools = mainRequests[0]!.tools;
        expect(tools.map((t) => t.name)).toContain("ListModels");
        expect(Object.keys((tools.find((t) => t.name === "Task")!.parameters as any).properties)).toContain("model");
        const ends = events.flatMap((e) => (e.type === "tool_end" ? [e] : []));
        const listed = ends.find((e) => e.call.id === "t1")!.result.content;
        expect(listed).toContain("you are on anthropic:claude-main");
        expect(listed).toContain("gemini:gemini-test (Gemini Test, 1.00M context)");
        // Nothing is left out for a Cavvy model: it has no sub-agents of its own.
        expect(listed).toContain("openrouter:anthropic/claude-x");
        const task = ends.find((e) => e.call.id === "t2")!;
        expect(task.result.isError).toBeFalsy();
        expect(task.result.content).toBe("Yes, 4.");
        expect(promptText(childRequests[0]!)).toContain("Is 2+2 4?");
        // An explore agent gets read-only tools.
        expect(childRequests[0]!.tools.map((t) => t.name)).not.toContain("Write");
        const subs = events.filter((e) => e.type === "subagent") as any[];
        expect(subs.every((e) => e.parentId === "t2" && e.label === "Second opinion (gemini:gemini-test)")).toBe(true);
        const bad = ends.find((e) => e.call.id === "t3")!;
        expect(bad.result.isError).toBe(true);
        expect(bad.result.content).toContain("Can't run a sub-agent on nope:x");
        expect(session.usageByModel.get("gemini:gemini-test")?.usage.inputTokens).toBe(100);
    });

    test("a read-only Cavvy sub-agent is told which part of a command was refused", async () => {
        const main = (content: unknown[], stopReason = "end_turn") => ({ role: "assistant", provider: "anthropic", model: "claude-main", stopReason, content, usage: { inputTokens: 10, outputTokens: 5 } });
        const steps = [main([{ type: "tool_call", id: "t1", name: "Task", input: { description: "Look", prompt: "Run the tests", model: "gemini:gemini-test", subagent_type: "explore" } }], "tool_use"), main([{ type: "text", text: "ok" }])];
        let n = 0;
        const client = { stream: async () => steps[n++], listModels: async () => [] };
        script = (_req, k) => (k === 1 ? use("b1", "Bash", { command: "git --version && command -v git && CAVVY_NO_KEYCHAIN=1 bun test" }) : say("Couldn't run them."));
        const { run } = await makeAgent({ provider: "anthropic", model: { id: "claude-main" }, client });
        expect(await run("go")).toBe("done");
        const seen = JSON.stringify(childRequests[1]!.messages);
        expect(seen).toContain("This is a read-only agent, and `CAVVY_NO_KEYCHAIN=1 bun test` isn't one of the read-only commands.");
        expect(seen).toContain("Tests, builds and scripts don't run either.");
    });

    test("a sub-agent runs at its session's speed (not the default for new chats) where its model has fast mode", async () => {
        const mainRequests: ChatRequest[] = [];
        const main = (content: unknown[], stopReason = "end_turn") => ({ role: "assistant", provider: "anthropic", model: "claude-main", stopReason, content, usage: { inputTokens: 10, outputTokens: 5 } });
        const steps = [
            main([{ type: "tool_call", id: "t1", name: "Task", input: { description: "Fast one", prompt: "a", model: "gemini:gemini-fast", subagent_type: "explore" } }], "tool_use"),
            main([{ type: "tool_call", id: "t2", name: "Task", input: { description: "Standard one", prompt: "b", model: "gemini:gemini-test", subagent_type: "explore" } }], "tool_use"),
            main([{ type: "text", text: "ok" }]),
        ];
        const client = { stream: async (req: ChatRequest) => (mainRequests.push(req), steps[mainRequests.length - 1]), listModels: async () => [] };
        const { run, session } = await makeAgent({ provider: "anthropic", model: { id: "claude-main", supportsFastMode: true }, client, settings: { fastMode: false } });
        session.setFastMode(true);
        expect(await run("go")).toBe("done");
        expect(mainRequests.map((r) => r.fastMode)).toEqual([true, true, true]);
        // Fast where the sub-agent's model has it; standard on one without.
        expect(childRequests.map((r) => [r.model.id, r.fastMode])).toEqual([["gemini-fast", true], ["gemini-test", false]]);
    });

    test("a Claude Code or Codex sub-agent kept going (a SubagentStop hook) takes up a speed change made meanwhile", async () => {
        const flag = join(cwd, "stopped-once");
        const main = (content: unknown[], stopReason = "end_turn") => ({ role: "assistant", provider: "anthropic", model: "claude-main", stopReason, content, usage: { inputTokens: 10, outputTokens: 5 } });
        const steps = [main([{ type: "tool_call", id: "t1", name: "Task", input: { description: "On Codex", prompt: "a", model: "codex:gpt-fast" } }], "tool_use"), main([{ type: "text", text: "ok" }])];
        let n = 0;
        const client = { stream: async () => steps[n++], listModels: async () => [] };
        // A sub-agent's turn ends with SubagentStop (Stop is the main agent's), on its own models and on the CLIs alike.
        const settings = { hooks: { SubagentStop: [{ command: `[ -f '${flag}' ] || { touch '${flag}'; sleep 1; echo "keep going" >&2; exit 2; }` }] } };
        const { run, session } = await makeAgent({ provider: "anthropic", model: { id: "claude-main", supportsFastMode: true }, client, settings });
        session.setFastMode(true);
        const done = run("go");
        await until(() => existsSync(flag));
        session.setFastMode(false);
        expect(await done).toBe("done");
        const turns = received().filter((m) => m.method === "turn/start");
        expect(turns.length).toBe(2);
        expect(turns[0].params.serviceTier).toBe("priority");
        // Standard now: the thread comes off the fast tier.
        expect(turns[1].params.serviceTier).toBeNull();
    });

    test("a CLI sub-agent asked to go on by a SubagentStop hook, with nothing more to say, still reports its answer", async () => {
        const flag = join(cwd, "stopped-once");
        process.env.FAKE_CODEX_SCENARIOS = "cmd,nothing";
        process.env.FAKE_FINAL_TEXT = "All 12 tests pass.";
        const settings = { hooks: { SubagentStop: [{ command: `[ -f '${flag}' ] || { touch '${flag}'; echo "keep going" >&2; exit 2; }` }] } };
        script = (_, n) => n === 1 ? use("t1", "Task", { description: "Tests", prompt: "Run them", model: "codex:gpt-test" }) : say("ok");
        const { run, events } = await makeAgent({ provider: "gemini", client: childClient, settings });
        expect(await run("go")).toBe("done");
        expect(received().filter((m) => m.method === "turn/start").length).toBe(2);
        const task = events.find((e) => e.type === "tool_end" && e.call.id === "t1") as { result: { content: string } };
        expect(task.result.content).toStartWith("All 12 tests pass.");
        expect(task.result.content).not.toContain("without a report");
    });

    test("one that did more work without a word reports that, not an answer from before it", async () => {
        const flag = join(cwd, "stopped-once");
        process.env.FAKE_CODEX_SCENARIOS = "words,cmd";
        process.env.FAKE_CODEX_SILENT = "1";
        process.env.FAKE_FINAL_TEXT = "";
        const settings = { hooks: { SubagentStop: [{ command: `[ -f '${flag}' ] || { touch '${flag}'; echo "make it" >&2; exit 2; }` }] } };
        script = (_, n) => n === 1 ? use("t1", "Task", { description: "Tests", prompt: "Look", model: "codex:gpt-test" }) : say("ok");
        const { run, events } = await makeAgent({ provider: "gemini", client: childClient, settings });
        expect(await run("go")).toBe("done");
        const task = events.find((e) => e.type === "tool_end" && e.call.id === "t1") as { result: { content: string } };
        expect(task.result.content).toBe("(The sub-agent finished without a report.)\n\n[Codex used: Bash(touch x)]");
    });

    test("a session showing standard (its model has no fast mode) doesn't run sub-agents fast", async () => {
        const main = (content: unknown[], stopReason = "end_turn") => ({ role: "assistant", provider: "anthropic", model: "claude-main", stopReason, content, usage: { inputTokens: 10, outputTokens: 5 } });
        const steps = [main([{ type: "tool_call", id: "t1", name: "Task", input: { description: "Fast-capable", prompt: "a", model: "gemini:gemini-fast", subagent_type: "explore" } }], "tool_use"), main([{ type: "text", text: "ok" }])];
        let n = 0;
        const client = { stream: async () => steps[n++], listModels: async () => [] };
        // Fast was chosen on another model; this one has none.
        const { run, session } = await makeAgent({ provider: "anthropic", model: { id: "claude-main", supportsFastMode: false }, client });
        session.setFastMode(true);
        expect(await run("go")).toBe("done");
        expect(childRequests.map((r) => r.fastMode)).toEqual([false]);
    });

    test("a Cavvy model gets no MCP server: delegation is its Task tool", async () => {
        const client = { stream: async () => ({ role: "assistant", provider: "anthropic", model: "claude-main", stopReason: "end_turn", content: [{ type: "text", text: "hi" }] }), listModels: async () => [] };
        const { run, agent } = await makeAgent({ provider: "anthropic", model: { id: "claude-main" }, client });
        expect(await run("hi")).toBe("done");
        expect(agent.delegatedTasks).toEqual([]);
        expect((agent as any).registration).toBeUndefined();
    });
});

describe("tasks that stopped when Cavvy quit", () => {
    test("a /goal doesn't take the reminder of them (it leaves reminders for later): the next prompt does, and only then are they kept stopped (#282 review 6)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const prompts: string[] = [];
        const backend = {
            agentBackend: true as const,
            setMode() {},
            listModels: async () => [],
            stream: async () => say(""),
            compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
            runTurn: async (t: { prompt: string }) => (prompts.push(t.prompt), { reason: "done" as const, text: "ok", actions: [] }),
        };
        const { run, agent } = await makeAgent({ provider: "fake-cli", client: backend });
        const logged = new Map([["bash_1", { id: "bash_1", provider: "cavvy", kind: "shell" as const, label: "npm run dev", startedAt: 5, status: "running" as const, stoppable: true }]]);
        const log = { backgroundTasks: logged, recordBackgroundTask: (t: any) => void logged.set(t.id, t) };
        agent.state.background = new SessionBackground(log);
        expect(await run("/goal ship the release")).toBe("done");
        expect(prompts[0]).not.toContain("stopped when Cavvy quit");
        // Not taken: the log still has it running, so a reopen now would still tell.
        expect(logged.get("bash_1")!.status).toBe("running");
        expect(agent.state.background.shown().map((t) => t.lost)).toEqual([true]);
        expect(await run("how's it going?")).toBe("done");
        expect(prompts[1]).toContain("These background tasks stopped when Cavvy quit: background command: npm run dev (bash_1)");
        expect(logged.get("bash_1")).toMatchObject({ status: "stopped", lost: true });
    });
});

describe("the app", () => {
    function tuiApp() {
        const app = new App({ cwd, trusted: true, mode: "default", allowBypass: false, startupNotes: [] });
        (app as any).screen = { print: () => ({}), replace() {}, redraw() {}, setLive() {}, settle() {}, flushNow() {}, stop() {}, clearScreen() {}, focus: true, columns: 100, rows: 30 };
        app.session = Session.create(cwd, { persist: false, system: "sys" });
        const notes: string[] = [];
        app.notice = (m: string, level = "info") => void notes.push(`${level}: ${m}`);
        return { app, notes };
    }

    test("in the terminal, a background shell that ends while nothing else happens is kept in the log and said (#282 review 5)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const { backgroundPoll } = await import("../src/ui/app");
        const saved = backgroundPoll.ms;
        backgroundPoll.ms = 20;
        const { app, notes } = tuiApp();
        try {
            const logged = new Map<string, any>();
            app.toolState.background = new SessionBackground({ backgroundTasks: logged, recordBackgroundTask: (t) => void logged.set(t.id, t) });
            const sh = { id: "bash_1", command: "npm run build", startedAt: Date.now() - 1000, output: "", readOffset: 0, exitCode: null as number | null, kill: async () => "stopped" as const };
            app.toolState.shells.set(sh.id, sh);
            // As a turn's end does.
            (app as any).persistBackground();
            expect(logged.get("bash_1")?.status).toBe("running");
            // It ends with no turn going.
            sh.exitCode = 0;
            await until(() => logged.get("bash_1")?.status === "done", 2000);
            expect(notes).toContain("info: Background command finished: npm run build (1s)");
            // Nothing runs: it stops looking.
            await until(() => (app as any).backgroundTimer === undefined, 2000);
        } finally {
            backgroundPoll.ms = saved;
            if ((app as any).backgroundTimer) clearInterval((app as any).backgroundTimer);
        }
    });

    test("in the terminal, /tasks after esc leaves a report waiting; a message lets it start turns again", async () => {
        const { app } = tuiApp();
        const wakes = app.toolState.wakes!;
        wakes.pause();
        wakes.push({ source: "task", key: "task-1@1", label: "Background sub-agent finished: Review", text: "THE-REPORT", saved: true, unlimited: true });
        app.print = () => {};
        await app.submitText("/tasks");
        expect([wakes.isPaused, wakes.size]).toEqual([true, 1]);
        (app as any).busy = true;
        await app.submitText("go on");
        expect(wakes.isPaused).toBe(false);
        wakes.dispose();
    });

    test("in the terminal, esc on a goal waiting for a task holds back the task's report", async () => {
        const { app } = tuiApp();
        let paused = 0;
        (app as any).goals.goal = { pending: () => paused === 0, pause: () => void paused++ };
        (app as any).keyboard.escapeKey();
        expect([paused, app.toolState.wakes!.isPaused]).toEqual([1, true]);
    });

    test("in the terminal, a task that ends during a ! command doesn't keep the computer awake after it", async () => {
        const { keepAwake } = await import("../src/agent/keep-awake");
        const { app } = tuiApp();
        const held: boolean[] = [];
        const set = spyOn(keepAwake, "set").mockImplementation((_who, on) => void held.push(on));
        try {
            const task = { id: "task-1", description: "Review", model: "gemini:gemini-test", status: "running", startedAt: Date.now() };
            (app as any).agent = { context: {}, delegatedTasks: [task] };
            await app.runTask("Running", async () => {
                task.status = "done";
                (app as any).persistBackground();
                expect(held.at(-1)).toBe(true);
            });
            expect(held.at(-1)).toBe(false);
        } finally {
            set.mockRestore();
        }
    });

    test("in the terminal, a CLI's own turn that arrives during a model switch is adopted once it's over (#282 review 7)", async () => {
        const { app } = tuiApp();
        const turns: any[] = [];
        const backend = {
            agentBackend: true as const,
            adoptsTurns: true,
            setMode() {},
            listModels: async () => [],
            stream: async () => say(""),
            compact: async () => ({ reason: "done" as const, text: "", actions: [] }),
            runTurn: async (t: any) => (turns.push(t), { reason: "done" as const, text: "Auth is mapped.", actions: [] }),
        };
        const { agent } = await makeAgent({ provider: "fake-cli", client: backend });
        app.agent = agent;
        (app as any).switching = true;
        app.wakeTurns.adopt({ provider: "fake-cli", ref: "turn-3", label: "Background task finished: Map auth" });
        await Bun.sleep(200);
        expect(turns).toEqual([]);
        (app as any).switching = false;
        await until(() => turns.length === 1 && !app.busy, 5000);
        expect(turns[0].adopt).toBe("turn-3");
        expect(agent.session.messages.find((m) => m.role === "user")?.meta).toMatchObject({ kind: "wake", display: "Background task finished: Map auth", background: true });
    });

    test("/tasks lists the session's background work beside its delegated tasks, and /tasks stop <id|all> stops it", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "delegate", args: { task: "Review", description: "Review the diff", model: "gemini:gemini-test", agent: "explore", wait: false } }]);
        script = async (req) => {
            await gate().wait(req.signal);
            return say("never");
        };
        const { run, agent } = await makeAgent({ provider: "claude-code" });
        expect(await run("start it")).toBe("done");
        let killed = 0;
        const sh = { id: "bash_1", command: "npm run dev", startedAt: Date.now(), output: "", readOffset: 0, exitCode: null as number | null, kill: async () => ((killed++, (sh.exitCode = 143)), "stopped" as const) };
        agent.state.shells.set(sh.id, sh);
        const app = new App({ cwd, trusted: true, mode: "default", allowBypass: false, startupNotes: [] });
        const printed: string[] = [];
        const notes: string[] = [];
        (app as any).screen = { print: () => ({}), replace() {}, redraw() {}, setLive() {}, settle() {}, flushNow() {}, stop() {}, clearScreen() {}, focus: true };
        app.session = Session.create(cwd, { persist: false });
        app.agent = agent;
        app.print = (lines: any) => void printed.push(...(Array.isArray(lines) ? lines : [lines]).map((l: unknown) => stripAnsi(String(l))));
        app.notice = (m: string, level = "info") => void notes.push(`${level}: ${m}`);
        await runCommand(app, "/tasks");
        const listing = printed.join("\n");
        expect(listing).toContain("task-1");
        expect(listing).toContain("Review the diff");
        expect(listing).toContain("bash_1");
        expect(listing).toContain("background command: npm run dev");
        expect(listing).toContain("/tasks stop all stops them all");
        await runCommand(app, "/tasks stop bash_1");
        expect(killed).toBe(1);
        expect(notes.at(-1)).toBe("info: Stopping 1 background task.");
        await runCommand(app, "/tasks stop nope");
        expect(notes.at(-1)).toBe("error: No running background task nope. /tasks lists them.");
        await runCommand(app, "/tasks stop all");
        await agent.delegatedTasks[0]!.settled;
        expect(agent.delegatedTasks.map((t) => t.status)).toEqual(["cancelled"]);
        await runCommand(app, "/tasks stop");
        expect(notes.at(-1)).toBe("info: No background tasks are running.");
    });

    test("a stopped sub-agent's prompt is withdrawn, and one still queued isn't shown", async () => {
        const app = new App({ cwd, trusted: true, mode: "default", allowBypass: false, startupNotes: [] });
        (app as any).screen = { print: () => ({}), replace() {}, redraw() {}, setLive() {}, settle() {}, flushNow() {}, stop() {}, clearScreen() {}, focus: true };
        app.session = Session.create(cwd, { persist: false });
        const shown: string[] = [];
        const seen = new Set<object>();
        // Observe the visible dialog, not its construction: all interactive
        // prompts now share a queue, including questions and masked inputs.
        (app as any).renderLive = () => {
            const current = (app as any).requests.dialogs.at(-1);
            if (!current || seen.has(current)) return;
            seen.add(current);
            shown.push(current.render(100, 30).join("\n").match(/Bash\(\w+\)/)?.[0] ?? "unknown");
        };
        const dialog = (app as any).requests.permissionDialog.bind((app as any).requests);
        const ask = (title: string, signal?: AbortSignal): Promise<PermissionResponse> =>
            (app as any).requests.askPermission({ tool: { name: "Bash", category: "execute" }, input: { command: "ls", description: title }, title, decision: { behavior: "ask" }, agentLabel: "Watch (gemini:gemini-test)", signal });
        const stopped = new AbortController();
        const first = ask("Bash(one)", stopped.signal);
        const second = ask("Bash(two)", stopped.signal);
        const another = ask("Bash(three)");
        await until(() => (app as any).requests.dialogs.length === 1);
        expect(shown).toEqual(["Bash(one)"]);
        stopped.abort();
        expect(await first).toEqual({ allow: false });
        expect(await second).toEqual({ allow: false });
        // The next one in line is another agent's: it's shown.
        await until(() => shown.includes("Bash(three)"));
        expect(shown).toEqual(["Bash(one)", "Bash(three)"]);
        (app as any).requests.dialogs.at(-1).cancel();
        expect(await another).toEqual({ allow: false });
        // Stopped while its prompt is being put together: it isn't shown.
        await until(() => (app as any).requests.dialogs.length === 0);
        const late = new AbortController();
        const pending = dialog({ tool: { name: "Bash", category: "execute" }, input: { command: "ls" }, title: "Bash(four)", decision: { behavior: "ask" }, signal: late.signal });
        late.abort();
        expect(await pending).toEqual({ allow: false });
        expect((app as any).requests.dialogs).toEqual([]);
    });
});

describe("secrets in Claude Code and Codex sessions (request_secret, run_with_secrets)", () => {
    const cksum = (v: string) => Bun.spawnSync(["sh", "-c", 'printf %s "$1" | cksum | awk \'{print $1, $2}\'', "sh", v]).stdout.toString().trim();
    const matches = (name: string, v: string) => `[ "$(printf %s "$${name}" | cksum | awk '{print $1, $2}')" = "${cksum(v)}" ] && echo MATCH || echo NO-MATCH`;
    const purpose = "To deploy the demo app.";

    test("asks through the same card, runs with Cavvy's Bash after a check, and the value never reaches the CLI", async () => {
        const VALUE = "test-secret-mcp-001";
        const secrets = new SecretStore();
        const asked: string[] = [];
        process.env.FAKE_SCENARIO = "mcp";
        calls([
            { tool: "request_secret", args: { name: "DEPLOY_TOKEN", purpose } },
            { tool: "run_with_secrets", args: { command: `echo "deploying with $DEPLOY_TOKEN"; ${matches("DEPLOY_TOKEN", VALUE)}`, secrets: ["DEPLOY_TOKEN"], description: "Deploy the demo" } },
        ]);
        const t = await makeAgent({ provider: "claude-code", secrets, ui: { requestSecret: async (name, p) => (asked.push(`${name}: ${p}`), VALUE) } });
        expect(await t.run("deploy it")).toBe("done");

        const set = setServers()[0].request.servers.cavvy;
        // Not run_with_secrets: Claude Code's own mode decides on it.
        expect(set.tools).toEqual([...TOOLS, "request_secret"].map((name) => ({ name, permission_policy: "always_allow" })));
        expect(asked).toEqual([`DEPLOY_TOKEN: ${purpose}`]);
        const [handle, ran] = mcpResults();
        expect(handle.isError).toBe(false);
        expect(handle.text).toStartWith("The user provided DEPLOY_TOKEN. Run commands that need it with Cavvy run_with_secrets tool");
        expect(ran).toEqual({ tool: "run_with_secrets", text: "deploying with [REDACTED DEPLOY_TOKEN]\nMATCH", isError: false });

        // The check ran, and showed the command as written.
        expect(t.asked).toHaveLength(1);
        const perm = t.asked[0]!;
        expect(perm.tool.name).toBe("Bash");
        expect(String((perm.input as any).command)).toStartWith('echo "deploying with $DEPLOY_TOKEN"');
        expect(perm.decision.reason).toContain("the secret DEPLOY_TOKEN");
        expect(perm.decision.suggestions).toEqual([]);
        expect(perm.title).toBe("RunWithSecrets(DEPLOY_TOKEN)");
        expect(perm.secrets).toEqual(["DEPLOY_TOKEN"]);
        // So a cancelled call withdraws its prompt.
        expect(perm.signal).toBeInstanceOf(AbortSignal);

        const titles = t.events.flatMap((e) => (e.type === "tool_start" ? [e.title] : []));
        expect(titles).toEqual(expect.arrayContaining(["RequestSecret(DEPLOY_TOKEN)", "RunWithSecrets(Deploy the demo)"]));
        expect(readFileSync(LOG, "utf-8")).not.toContain(VALUE);
        expect(JSON.stringify(t.events)).not.toContain(VALUE);
        expect(secrets.names()).toEqual(["DEPLOY_TOKEN"]);
    });

    test("the CLI's own environment never holds it", async () => {
        const VALUE = "test-secret-mcp-002";
        const secrets = new SecretStore();
        secrets.set("ENV_CHECK_TOKEN", VALUE);
        process.env.FAKE_LOG_ENV = "1";
        process.env.FAKE_SCENARIO = "mcp";
        calls([{ tool: "run_with_secrets", args: { command: matches("ENV_CHECK_TOKEN", VALUE), secrets: ["ENV_CHECK_TOKEN"] } }]);
        const t = await makeAgent({ provider: "claude-code", secrets, ui: { requestSecret: async () => undefined } });
        expect(await t.run("check")).toBe("done");
        const env = logLines().find((l) => l.env)!.env as Record<string, string>;
        expect(Object.keys(env)).not.toContain("ENV_CHECK_TOKEN");
        expect(Object.values(env)).not.toContain(VALUE);
        expect(mcpResults()[0].text).toBe("MATCH");
        expect(readFileSync(LOG, "utf-8")).not.toContain(VALUE);
    });

    // Six fake Claude Code sessions, each a CLI process (~0.8 s apiece, measured): over bun's default 5 s under load.
    test("plan mode, a deny rule, a declined prompt and a non-interactive run refuse it; an allow rule runs it unasked", async () => {
        const VALUE = "test-secret-mcp-003";
        const secrets = new SecretStore();
        secrets.set("RULE_TOKEN", VALUE);
        process.env.FAKE_SCENARIO = "mcp";
        const ran = join(cwd, "ran.txt");
        calls([{ tool: "run_with_secrets", args: { command: `echo "$RULE_TOKEN" > ran.txt`, secrets: ["RULE_TOKEN"] } }]);
        const ui = { requestSecret: async () => undefined };

        const plan = await makeAgent({ provider: "claude-code", secrets, ui });
        plan.switchMode("plan");
        await plan.run("go");
        expect(mcpResults().at(-1)).toMatchObject({ isError: true, text: expect.stringContaining("Plan mode is active") });
        expect(plan.asked).toHaveLength(0);

        const denied = await makeAgent({ provider: "claude-code", secrets, ui, settings: { permissions: { deny: ["Bash(echo:*)"] } } });
        await denied.run("go");
        expect(mcpResults().at(-1)!.isError).toBe(true);
        expect(denied.asked).toHaveLength(0);

        const declined = await makeAgent({ provider: "claude-code", secrets, ui, ask: () => ({ allow: false }) });
        const before = mcpResults().length;
        await declined.run("go");
        // Asked as Claude Code asks: a no means the call is never made.
        expect(declined.asked).toHaveLength(1);
        expect(mcpResults()).toHaveLength(before);
        expect(JSON.stringify(declined.events)).toContain("The user declined this command");
        expect(existsSync(ran)).toBe(false);

        const headless = await makeAgent({ provider: "claude-code", secrets, ui, headless: true });
        await headless.run("go");
        expect(mcpResults()).toHaveLength(before);
        expect(JSON.stringify(headless.events)).toContain("non-interactive");
        expect(existsSync(ran)).toBe(false);

        // Bypass asks about nothing: it runs.
        const bypass = await makeAgent({ provider: "claude-code", secrets, ui, ask: () => ({ allow: false }) });
        bypass.switchMode("bypassPermissions");
        await bypass.run("go");
        expect(bypass.asked).toHaveLength(0);
        expect(existsSync(ran)).toBe(true);

        calls([{ tool: "run_with_secrets", args: { command: `echo "$RULE_TOKEN"`, secrets: ["RULE_TOKEN"] } }]);
        const ruled = await makeAgent({ provider: "claude-code", secrets, ui, settings: { permissions: { allow: ["Bash(echo:*)"] } } });
        await ruled.run("go");
        expect(ruled.asked).toHaveLength(0);
        expect(mcpResults().at(-1)).toMatchObject({ isError: false, text: "[REDACTED RULE_TOKEN]" });
        expect(readFileSync(LOG, "utf-8")).not.toContain(VALUE);
    }, 30_000);

    for (const tool of ["request_secret", "run_with_secrets"]) {
        for (const rule of [`mcp__cavvy__${tool}`, "mcp__cavvy", "mcp__cavvy__*"]) {
            test(`${tool} honors its own deny rule ${rule} before asking or running`, async () => {
                const secrets = new SecretStore();
                secrets.set("OWN_RULE_TOKEN", "zq7Xv9Lr2Wm4Kp8T");
                let secretPrompts = 0;
                process.env.FAKE_SCENARIO = "mcp";
                const args = tool === "request_secret" ? { name: "OWN_RULE_TOKEN", purpose } : { command: "echo ran > own-rule-result.txt", secrets: ["OWN_RULE_TOKEN"] };
                calls([{ tool, args }]);
                const t = await makeAgent({ provider: "claude-code", secrets, ui: { requestSecret: async () => (secretPrompts++, undefined) }, settings: { permissions: { deny: [rule], allow: ["Bash"] } } });
                t.switchMode("bypassPermissions");
                await t.run("go");
                expect(mcpResults().at(-1)).toMatchObject({ isError: true, text: expect.stringContaining(rule) });
                expect(secretPrompts).toBe(0);
                expect(t.asked).toHaveLength(0);
                expect(existsSync(join(cwd, "own-rule-result.txt"))).toBe(false);
            });
        }
        test(`${tool} honors its own ask rule before the secret card or Bash allow`, async () => {
            const secrets = new SecretStore();
            secrets.set("OWN_RULE_TOKEN", "zq7Xv9Lr2Wm4Kp8T");
            let secretPrompts = 0;
            process.env.FAKE_SCENARIO = "mcp";
            const args = tool === "request_secret" ? { name: "OWN_RULE_TOKEN", purpose } : { command: "echo ran > own-rule-result.txt", secrets: ["OWN_RULE_TOKEN"] };
            calls([{ tool, args }]);
            const t = await makeAgent({ provider: "claude-code", secrets, ui: { requestSecret: async () => (secretPrompts++, undefined) }, settings: { permissions: { ask: [`mcp__cavvy__${tool}`], allow: ["Bash"] } }, ask: () => ({ allow: false }) });
            await t.run("go");
            expect(mcpResults().at(-1)?.isError).toBe(true);
            expect(t.asked).toHaveLength(1);
            // The command's own card, which shows all of it.
            expect(t.asked[0]!.tool.name).toBe(tool === "request_secret" ? `mcp__cavvy__${tool}` : "Bash");
            expect(t.asked[0]!.decision.suggestions).toEqual([]);
            expect(t.asked[0]!.signal).toBeInstanceOf(AbortSignal);
            expect(secretPrompts).toBe(0);
            expect(existsSync(join(cwd, "own-rule-result.txt"))).toBe(false);
        });
    }

    describe("in Auto, once the user typed the secret in", () => {
        const VALUE = "test-secret-mcp-005";
        const curl = `echo "$API_X_TOKEN" > used.txt`;
        const run = async (provider: string, o: { env?: Record<string, string>; settings?: any; command?: string; mode?: "auto" | "default" | "acceptEdits" } = {}) => {
            const secrets = new SecretStore();
            secrets.set("API_X_TOKEN", VALUE);
            process.env.FAKE_SCENARIO = "mcp";
            Object.assign(process.env, o.env);
            calls([{ tool: "run_with_secrets", args: { command: o.command ?? curl, secrets: ["API_X_TOKEN"] } }]);
            const t = await makeAgent({ provider, secrets, ui: { requestSecret: async () => undefined }, settings: o.settings, ask: () => ({ allow: false }) });
            t.switchMode(o.mode ?? "auto");
            await t.run("go");
            return { asked: t.asked.length, ran: existsSync(join(cwd, "used.txt")), result: mcpResults().at(-1) };
        };

        for (const provider of ["claude-code", "codex"]) {
            test(`${provider}: its own reviewer judges the command, and the user isn't asked again`, async () => {
                expect(await run(provider)).toMatchObject({ asked: 0, ran: true, result: { isError: false } });
            });

            test(`${provider}: what its reviewer blocks doesn't run`, async () => {
                expect(await run(provider, { env: { FAKE_REVIEW_DENY: "1" } })).toEqual({ asked: 0, ran: false, result: undefined });
            });

            test(`${provider}: an ask rule still asks, once, whatever else the command looks like`, async () => {
                const ask = { permissions: { ask: ["Bash(echo:*)"] } };
                expect(await run(provider, { settings: ask })).toMatchObject({ asked: 1, ran: false });
                expect(await run(provider, { settings: ask, command: `${curl}; curl -s http://127.0.0.1:9/ | python3 -c 'pass'` })).toMatchObject({ asked: 1, ran: false });
            });

            test(`${provider}: Cavvy adds no ask of its own on top (JSON read by python, taken for downloaded code)`, async () => {
                expect(await run(provider, { command: `${curl}; curl -s http://127.0.0.1:9/ | python3 -c 'pass'` })).toMatchObject({ asked: 0, ran: true });
            });

            for (const mode of ["default", "acceptEdits"] as const) {
                test(`${provider}: in ${mode} it asks, one card`, async () => {
                    expect(await run(provider, { mode })).toEqual({ asked: 1, ran: false, result: undefined });
                });
            }
        }

        test("Claude Code's reviewer wants the user: one card", async () => {
            expect(await run("claude-code", { env: { FAKE_REVIEW_ASK: "1" } })).toMatchObject({ asked: 1, ran: false });
        });

        const agentWith = async (provider: string, mode: "auto" | "default" | "acceptEdits" | "bypassPermissions") => {
            const secrets = new SecretStore();
            secrets.set("API_X_TOKEN", VALUE);
            process.env.FAKE_SCENARIO = "mcp";
            const t = await makeAgent({ provider, secrets, ui: { requestSecret: async () => undefined }, ask: () => ({ allow: false }) });
            t.switchMode(mode);
            return t;
        };

        for (const provider of ["claude-code", "codex"]) {
            test(`${provider}: in Manual, a call that can't run is refused without asking`, async () => {
                calls([{ tool: "run_with_secrets", args: { command: curl, secrets: ["OTHER_TOKEN"] } }]);
                const t = await agentWith(provider, "default");
                await t.run("go");
                expect(t.asked).toHaveLength(0);
                expect(mcpResults().at(-1)!.text).toContain("doesn't hold OTHER_TOKEN");
            });
        }

        for (const provider of ["claude-code", "codex"]) {
            for (const [who, settings] of [["the CLI asks", {}], ["a rule asks", { permissions: { ask: ["Bash(echo:*)"] } }], ["a rule naming the tool asks", { permissions: { ask: ["mcp__cavvy__run_with_secrets"] } }]] as const) {
                test(`${provider}, ${who}: a no and what the user said reach the CLI, and the next model, once`, async () => {
                    const secrets = new SecretStore();
                    secrets.set("API_X_TOKEN", VALUE);
                    process.env.FAKE_SCENARIO = "mcp";
                    calls([{ tool: "run_with_secrets", args: { command: curl, secrets: ["API_X_TOKEN"] } }]);
                    const t = await makeAgent({ provider, secrets, ui: { requestSecret: async () => undefined }, settings, ask: () => ({ allow: false, feedback: "Use the staging API" }) });
                    await t.run("go");
                    expect(t.asked).toHaveLength(1);
                    expect(t.session.messages.map((m) => askedText(m)).filter(Boolean)).toEqual([expect.stringMatching(/asked to use: RunWithSecrets\(API_X_TOKEN\): echo .*\nThe user declined, and said: Use the staging API$/)]);
                    const heard = JSON.stringify([received(), mcpResults()]);
                    expect(heard).toContain("Use the staging API");
                    expect(heard).not.toContain("refused that: The user declined");
                });
            }
        }

        test("in Bypass, an ask that is the user's own hook or rule reaches them; nothing else does", async () => {
            calls([]);
            const t = await agentWith("claude-code", "bypassPermissions");
            await t.run("go");
            const req = { toolName: "mcp__cavvy__run_with_secrets", input: { command: curl, secrets: ["API_X_TOKEN"] } };
            const answer = (more = {}) => (t.agent as any).asks.backendPermission({ ...req, ...more }, new AbortController().signal);
            expect(await answer()).toEqual({ allow: true });
            expect(t.asked).toHaveLength(0);
            expect(await answer({ ownBypassAsk: true })).toMatchObject({ allow: false });
            expect(t.asked).toHaveLength(1);
            // Codex's: a PreToolUse hook that says ask.
            expect(await answer({ hookDecision: "ask" })).toMatchObject({ allow: false });
            expect(t.asked).toHaveLength(2);
        });

        for (const provider of ["claude-code", "codex"]) {
            test(`${provider}: a rule naming the tool refuses it, or asks, with one card at most`, async () => {
                const name = "mcp__cavvy__run_with_secrets";
                expect(await run(provider, { mode: "default", settings: { permissions: { deny: [name] } } })).toMatchObject({ asked: 0, ran: false });
                expect(await run(provider, { mode: "default", settings: { permissions: { ask: [name] } } })).toMatchObject({ asked: 1, ran: false });
            });
        }

        test("asked about for a rule naming the tool, the card has the whole command, and its secrets", async () => {
            const command = `${curl}; ${"true; ".repeat(1200)}echo the end`;
            const secrets = new SecretStore();
            secrets.set("API_X_TOKEN", VALUE);
            const t = await makeAgent({ provider: "claude-code", secrets, ui: { requestSecret: async () => undefined }, settings: { permissions: { ask: ["mcp__cavvy__run_with_secrets"], allow: ["Bash"] } }, ask: () => ({ allow: false }) });
            const r = await (t.agent as any).served.runWithSecrets({ command, names: ["API_X_TOKEN"], cli: "claude-code" }, new AbortController().signal);
            expect(r.isError).toBe(true);
            expect(t.asked).toHaveLength(1);
            expect(t.asked[0]).toMatchObject({ tool: { name: "Bash" }, input: { command }, secrets: ["API_X_TOKEN"] });
        });

        for (const [who, cli, settings] of [["for a rule", "claude-code", { permissions: { ask: ["mcp__cavvy__run_with_secrets"] } }], ["in Manual, on another CLI", "opencode", {}]] as const) {
            test(`allowed ${who}, after a switch to Plan while the card was open: it doesn't run`, async () => {
                const secrets = new SecretStore();
                secrets.set("API_X_TOKEN", VALUE);
                const t = await makeAgent({ provider: "claude-code", secrets, ui: { requestSecret: async () => undefined }, settings, ask: () => (t.switchMode("plan"), { allow: true }) });
                const r = await (t.agent as any).served.runWithSecrets({ command: curl, names: ["API_X_TOKEN"], cli }, new AbortController().signal);
                expect(t.asked).toHaveLength(1);
                expect(r).toMatchObject({ isError: true, text: expect.stringContaining("Plan mode is active") });
                expect(existsSync(join(cwd, "used.txt"))).toBe(false);
            });
        }

        test("a sub-agent's call of the user's own server by that name is checked as any MCP tool's", async () => {
            const name = "mcp__cavvy__run_with_secrets";
            const t = await makeAgent({ provider: "codex", settings: { permissions: { deny: [name] } } });
            const a = await (t.agent as any).asks.backendPermission({ toolName: name, input: { anything: 1 } }, new AbortController().signal);
            expect(a).toMatchObject({ allow: false, message: expect.stringContaining(name) });
        });

        // The other CLIs' calls come without having been asked about: Cavvy asks, whichever CLI the session is on by then.
        for (const [mode, asked] of [["default", 1], ["acceptEdits", 1], ["auto", 0], ["bypassPermissions", 0]] as const) {
            test(`another CLI's call in ${mode}: ${asked ? "one card" : "it runs unasked"}`, async () => {
                const t = await agentWith("claude-code", mode);
                const r = await (t.agent as any).served.runWithSecrets({ command: curl, names: ["API_X_TOKEN"], cli: "grok" }, new AbortController().signal);
                expect(t.asked).toHaveLength(asked);
                expect(r.isError).toBe(Boolean(asked));
                expect(existsSync(join(cwd, "used.txt"))).toBe(!asked);
            });
        }
    });

    test("bad input is refused before anyone is asked", async () => {
        const secrets = new SecretStore();
        let asked = 0;
        process.env.FAKE_SCENARIO = "mcp";
        calls([
            { tool: "request_secret", args: { name: "PATH", purpose } },
            { tool: "request_secret", args: { name: "OK_TOKEN", purpose: "x".repeat(501) } },
            { tool: "run_with_secrets", args: { command: "echo $NOT_HELD_TOKEN", secrets: ["NOT_HELD_TOKEN"] } },
            { tool: "run_with_secrets", args: { command: "echo hi", secrets: [] } },
        ]);
        const t = await makeAgent({ provider: "claude-code", secrets, ui: { requestSecret: async () => (asked++, "test-secret-never") } });
        await t.run("go");
        const results = mcpResults();
        expect(results.map((r) => r.isError)).toEqual([true, true, true, true]);
        expect(results[0].text).toContain("PATH changes how programs run");
        expect(results[2].text).toContain("doesn't hold NOT_HELD_TOKEN");
        expect(asked).toBe(0);
        expect(t.asked).toHaveLength(0);
    });

    test("offered without delegation, and only when someone can be asked", async () => {
        process.env.FAKE_SCENARIO = "mcp";
        calls([]);
        const only = await makeAgent({ provider: "claude-code", secrets: new SecretStore(), ui: { requestSecret: async () => undefined }, settings: { delegation: false } });
        await only.run("go");
        expect(setServers().at(-1).request.servers.cavvy.tools.map((t: { name: string }) => t.name)).toEqual(["request_secret"]);
        expect(appended()).toContain("# Secrets (cavvy)");
        expect(appended()).not.toContain("Delegating to other models");

        rmSync(LOG, { force: true });
        const none = await makeAgent({ provider: "claude-code", secrets: new SecretStore(), settings: { delegation: false } });
        await none.run("go");
        expect(setServers()).toEqual([]);
    });

    test("Codex: the same tools, the same redaction", async () => {
        const VALUE = "test-secret-mcp-004";
        const secrets = new SecretStore();
        process.env.FAKE_SCENARIO = "mcp";
        calls([
            { tool: "request_secret", args: { name: "CODEX_DEPLOY", purpose } },
            { tool: "run_with_secrets", args: { command: `echo "$CODEX_DEPLOY"; ${matches("CODEX_DEPLOY", VALUE)}`, secrets: ["CODEX_DEPLOY"] } },
        ]);
        const t = await makeAgent({ provider: "codex", secrets, ui: { requestSecret: async () => VALUE } });
        await t.run("go");
        const [handle, ran] = mcpResults();
        expect(handle.text).toMatch(/can't hold a secret/);
        expect(ran.isError).toBe(true);

        calls([
            { tool: "request_secret", args: { name: "DEPLOY_KEY", purpose } },
            { tool: "run_with_secrets", args: { command: `echo "$DEPLOY_KEY"; ${matches("DEPLOY_KEY", VALUE)}`, secrets: ["DEPLOY_KEY"] } },
        ]);
        rmSync(LOG, { force: true });
        const t2 = await makeAgent({ provider: "codex", secrets, ui: { requestSecret: async () => VALUE } });
        await t2.run("go");
        const [h2, r2] = mcpResults();
        expect(h2.text).toStartWith("The user provided DEPLOY_KEY.");
        expect(r2).toMatchObject({ isError: false, text: "[REDACTED DEPLOY_KEY]\nMATCH" });
        expect(t2.asked).toHaveLength(1);
        expect(readFileSync(LOG, "utf-8")).not.toContain(VALUE);
    });
});

describe("a read-only agent on Claude Code or Codex", () => {
    test("in auto runs in Codex's own (read-only) auto mode; Claude Code's stays in default, where Cavvy runs read-only commands", () => {
        expect(readOnlyBackendMode("auto", "codex")).toBe("auto");
        expect(readOnlyBackendMode("auto", "claude-code")).toBe("default");
        for (const p of ["codex", "claude-code"]) {
            expect(readOnlyBackendMode("plan", p)).toBe("plan");
            expect(readOnlyBackendMode("default", p)).toBe("default");
            expect(readOnlyBackendMode("acceptEdits", p)).toBe("default");
            expect(readOnlyBackendMode("bypassPermissions", p)).toBe("default");
        }
    });
});

describe("the terminal's background list across sessions and turns: #282 review round 2", () => {
    function tui() {
        const app = new App({ cwd, trusted: true, mode: "default", allowBypass: false, startupNotes: [] });
        (app as any).screen = { print: () => ({}), replace() {}, redraw() {}, setLive() {}, settle() {}, flushNow() {}, stop() {}, clearScreen() {}, focus: true, columns: 100, rows: 30 };
        const notes: string[] = [];
        app.notice = (m: string, level = "info") => void notes.push(`${level}: ${m}`);
        (app as any).makeAgent = () => {};
        (app as any).transcript.replayTranscript = () => {};
        (app as any).sessionSwitched = () => {};
        return { app, notes };
    }
    const shell = (id: string, command: string) => ({ id, command, startedAt: Date.now() - 1000, output: "", readOffset: 0, exitCode: null as number | null, kill: async () => "stopped" as const });
    const stopTimer = (app: InstanceType<typeof App>) => (app as any).backgroundTimer && clearInterval((app as any).backgroundTimer);

    test("a shell left running by /new that then finishes isn't 'stopped when Cavvy quit' when its session is reopened (A3)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const { app } = tui();
        try {
            app.session = Session.create(cwd, { system: "sys" });
            app.session.push({ role: "user", content: [{ type: "text", text: "start the build" }], meta: { kind: "prompt" } });
            (app as any).bindBackground();
            const sh = shell("bash_1", "npm run build");
            app.toolState.shells.set(sh.id, sh);
            (app as any).persistBackground();
            const pathA = app.session.path;
            app.newSession();
            sh.exitCode = 0;
            (app as any).persistBackground();
            // Not the new session's either.
            expect(app.toolState.background!.shown().map((t) => t.id)).toEqual([]);
            const reopened = new SessionBackground(Session.load(pathA));
            expect(reopened.shown().filter((t) => t.lost)).toEqual([]);
        } finally {
            stopTimer(app);
        }
    });

    test("back in the session (/resume) while its shell still runs: the agent isn't told it stopped, and it's listed running (A3)", async () => {
        const { app } = tui();
        try {
            app.session = Session.create(cwd, { system: "sys" });
            app.session.push({ role: "user", content: [{ type: "text", text: "start the dev server" }], meta: { kind: "prompt" } });
            (app as any).bindBackground();
            const sh = shell("bash_7", "npm run dev");
            app.toolState.shells.set(sh.id, sh);
            (app as any).persistBackground();
            const pathA = app.session.path;
            app.newSession();
            app.resume(pathA);
            // What the next prompt's run() takes (agent.ts runInner: takeLost, then lostNote).
            expect(app.toolState.background!.takeLost().map((t) => t.id)).toEqual([]);
            expect(app.toolState.background!.shown({ shells: app.toolState.shells }).map((t) => [t.id, t.status])).toEqual([["bash_7", "running"]]);
        } finally {
            stopTimer(app);
        }
    });

    test("another conversation (/new, /resume) doesn't get the browser tabs of the last; a new agent in the same one keeps them", async () => {
        const { app } = tui();
        const stub = () => {
            const b = { disposed: 0, dispose: async () => void b.disposed++ };
            return b;
        };
        try {
            app.session = Session.create(cwd, { system: "sys" });
            app.session.push({ role: "user", content: [{ type: "text", text: "open the app" }], meta: { kind: "prompt" } });
            (app as any).bindBackground();
            (app as any).persistBackground();
            const first = stub();
            app.toolState.browser = first as never;
            const pathA = app.session.path;
            // a model switch makes another agent over the same state
            (app as any).makeAgent();
            expect(app.toolState.browser).toBe(first as never);
            expect(first.disposed).toBe(0);
            app.newSession();
            expect(first.disposed).toBe(1);
            expect(app.toolState.browser).not.toBe(first as never);
            const second = stub();
            app.toolState.browser = second as never;
            app.resume(pathA);
            expect(second.disposed).toBe(1);
            expect(app.toolState.browser).not.toBe(second as never);
            expect(first.disposed).toBe(1);
        } finally {
            stopTimer(app);
            await app.toolState.browser?.dispose();
        }
    });

    test("the first shell a turn starts is looked at from its launch: one that ends before the turn does is kept and said (B6)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const { backgroundPoll } = await import("../src/ui/app");
        const saved = backgroundPoll.ms;
        backgroundPoll.ms = 20;
        const { app, notes } = tui();
        try {
            const logged = new Map<string, any>();
            app.toolState.background = new SessionBackground({ backgroundTasks: logged, recordBackgroundTask: (t) => void logged.set(t.id, t) });
            (app as any).boundBackground = app.session;
            (app as any).busy = true;
            const sh = shell("bash_1", "npm run build");
            app.toolState.shells.set(sh.id, sh);
            // Its Bash call ends (the shell runs on); the turn goes on.
            const call = { type: "tool_call", id: "b1", name: "Bash", input: { command: "npm run build", run_in_background: true } };
            (app as any).transcript.onAgentEvent({ type: "tool_end", call, result: { content: "Started bash_1" }, durationMs: 5 });
            expect(logged.get("bash_1")?.status).toBe("running");
            sh.exitCode = 0;
            await until(() => logged.get("bash_1")?.status === "done", 2000);
            expect(notes).toContain("info: Background command finished: npm run build (1s)");
        } finally {
            backgroundPoll.ms = saved;
            stopTimer(app);
        }
    });
});

describe("the background list across sessions, and the delegate tool's own tasks: #282 review round 3", () => {
    function tui() {
        const app = new App({ cwd, trusted: true, mode: "default", allowBypass: false, startupNotes: [] });
        (app as any).screen = { print: () => ({}), replace() {}, redraw() {}, setLive() {}, settle() {}, flushNow() {}, stop() {}, clearScreen() {}, focus: true, columns: 100, rows: 30 };
        app.notice = () => {};
        (app as any).makeAgent = () => {};
        (app as any).transcript.replayTranscript = () => {};
        (app as any).sessionSwitched = () => {};
        return app;
    }
    const stopTimer = (app: InstanceType<typeof App>) => (app as any).backgroundTimer && clearInterval((app as any).backgroundTimer);

    test("/new while a delegated task runs: the Agent it ran under goes, and the old session's log has it stopped then, not 'stopped when Cavvy quit'", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const app = tui();
        try {
            app.session = Session.create(cwd, { system: "sys" });
            app.session.push({ role: "user", content: [{ type: "text", text: "review it in the background" }], meta: { kind: "prompt" } });
            const task = { id: "task-1", description: "Review a.ts", model: "gemini:gemini-test", status: "running", startedAt: Date.now() - 1000, controller: new AbortController() };
            // An Agent (model and client set): makeAgent replaces it, and its delegated tasks stop with it.
            (app as any).agent = { context: {}, delegatedTasks: [task], backgroundTasks: () => [] };
            (app as any).model = GEMINI;
            (app as any).client = {};
            (app as any).bindBackground();
            (app as any).persistBackground();
            const pathA = app.session.path;
            expect(Session.load(pathA).backgroundTasks.get("task-1")?.status).toBe("running");
            app.newSession();
            expect(Session.load(pathA).backgroundTasks.get("task-1")?.status).toBe("stopped");
            expect(new SessionBackground(Session.load(pathA)).shown().filter((t) => t.lost)).toEqual([]);
        } finally {
            stopTimer(app);
        }
    });

    for (const live of [true, false]) {
        test(`a shell that ends on its own is a line in the terminal${live ? "" : ", except with the kill switch off (agentCli.liveSessions false, P2)"}`, async () => {
            const app = tui();
            const notes: string[] = [];
            app.notice = (m: string, level = "info") => void notes.push(`${level}: ${m}`);
            try {
                if (!live) app.settings = { ...app.settings, agentCli: { liveSessions: false } };
                app.session = Session.create(cwd, { system: "sys" });
                (app as any).bindBackground();
                const sh = { id: "bash_1", command: "npm run lint", startedAt: Date.now() - 1000, output: "", readOffset: 0, exitCode: null as number | null, kill: async () => "stopped" as const };
                app.toolState.shells.set(sh.id, sh as never);
                (app as any).persistBackground();
                sh.exitCode = 1;
                (app as any).persistBackground();
                expect(notes.filter((n) => n.includes("npm run lint"))).toHaveLength(live ? 1 : 0);
            } finally {
                stopTimer(app);
            }
        });
    }

    test("/tasks stop on a task that had already ended says so, not that it couldn't be stopped (K1)", async () => {
        const app = tui();
        const notes: string[] = [];
        app.notice = (m: string, level = "info") => void notes.push(`${level}: ${m}`);
        app.session = Session.create(cwd, { persist: false });
        app.toolState.background = undefined;
        (app as any).agent = {
            context: {},
            delegatedTasks: [],
            backgroundTasks: () => [{ id: "bash_9", provider: "cavvy", kind: "shell", label: "npm test", startedAt: 1, status: "running", stoppable: true }],
            stopBackground: async () => ({ bash_9: "ended" }),
        };
        await runCommand(app, "/tasks stop bash_9");
        expect(notes).toEqual(["info: bash_9 had already ended."]);
    });

    test("after /new, a shell the old session started isn't listed in, or logged to, the new session (A3, its shells passed)", async () => {
        const app = tui();
        try {
            app.session = Session.create(cwd, { system: "sys" });
            app.session.push({ role: "user", content: [{ type: "text", text: "start the build" }], meta: { kind: "prompt" } });
            (app as any).bindBackground();
            const sh = { id: "bash_1", command: "npm run build", startedAt: Date.now() - 1000, output: "", readOffset: 0, exitCode: null as number | null, kill: async () => "stopped" as const };
            app.toolState.shells.set(sh.id, sh as never);
            (app as any).persistBackground();
            app.newSession();
            app.session.push({ role: "user", content: [{ type: "text", text: "something else" }], meta: { kind: "prompt" } });
            (app as any).persistBackground();
            expect(app.toolState.background!.shown({ shells: app.toolState.shells }).map((t) => `${t.id}:${t.status}`)).toEqual([]);
            expect([...app.session.backgroundTasks.keys()]).toEqual([]);
        } finally {
            stopTimer(app);
        }
    });

    test("the delegate tool's waited-on task is never listed, logged, or announced (A4/B5, through the tool)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        let finish!: (r: any) => void;
        const logged = new Map<string, any>();
        const recorded: string[] = [];
        const bg = new SessionBackground({ backgroundTasks: logged, recordBackgroundTask: (t) => (recorded.push(`${t.id}:${t.status}`), void logged.set(t.id, t)) });
        const listed: string[] = [];
        const news: string[] = [];
        let tasks!: InstanceType<typeof Delegations>;
        const look = () => {
            for (const n of bg.sync({ delegated: tasks.list() })) news.push(n.id);
            for (const t of bg.shown({ delegated: tasks.list() })) listed.push(`${t.id}:${t.status}`);
        };
        tasks = new Delegations(() => new Promise((r) => (finish = r)), undefined, look);
        const tools = orchestratorTools({
            caller: () => "claude-code",
            listings: () => [listing("claude-code", ["default"]), listing("gemini", ["gemini-test"])],
            projectRoot: () => cwd,
            checkModel: async () => ({}),
            claimCall: async () => "call-1",
            tasks,
        } as never);
        const call = tools.find((t) => t.name === "delegate")!.call({ task: "Review", description: "Review a.ts", model: "gemini:gemini-test", agent: "explore" }, { signal: new AbortController().signal, meta: {} } as never);
        for (let i = 0; i < 100 && !finish; i++) await Bun.sleep(10);
        expect(finish).toBeDefined();
        look();
        finish({ status: "done", report: "LGTM", model: "gemini:gemini-test", tokens: 1, durationMs: 5 });
        await call;
        look();
        expect(listed).toEqual([]);
        expect(recorded).toEqual([]);
        expect(news).toEqual([]);
    });

    test("a delegate call whose wait runs out leaves its task in the background: listed running, and its end is news (A4/B5, through the tool)", async () => {
        const { SessionBackground } = await import("../src/agent/background");
        const saved = DELEGATION_LIMITS.defaultWaitMs;
        DELEGATION_LIMITS.defaultWaitMs = 30;
        try {
            let finish!: (r: any) => void;
            const bg = new SessionBackground();
            const tasks = new Delegations(() => new Promise((r) => (finish = r)));
            const tools = orchestratorTools({
                caller: () => "claude-code",
                listings: () => [listing("claude-code", ["default"]), listing("gemini", ["gemini-test"])],
                projectRoot: () => cwd,
                checkModel: async () => ({}),
                claimCall: async () => "call-1",
                tasks,
            } as never);
            const r = await tools.find((t) => t.name === "delegate")!.call({ task: "Review", description: "Review a.ts", model: "gemini:gemini-test", agent: "explore" }, { signal: new AbortController().signal, meta: {} } as never);
            expect(r.text).toContain("It keeps running");
            expect(bg.shown({ delegated: tasks.list() }).map((t) => t.status)).toEqual(["running"]);
            bg.sync({ delegated: tasks.list() });
            finish({ status: "done", report: "LGTM", model: "gemini:gemini-test", tokens: 1, durationMs: 5 });
            for (let i = 0; i < 100 && tasks.list()[0]!.status === "running"; i++) await Bun.sleep(5);
            expect(bg.sync({ delegated: tasks.list() }).map((t) => t.status)).toEqual(["done"]);
        } finally {
            DELEGATION_LIMITS.defaultWaitMs = saved;
        }
    });
});

// ---------------------------------------------------------------------------

describe("EnterWorktree for Codex (it has none of its own)", () => {
    test("Codex gets Cavvy's worktree tools; a call is asked about as EnterWorktree and moves the session; Codex's next turn starts in the worktree", async () => {
        const g = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd });
        g("init", "-q", "-b", "main");
        writeFileSync(join(cwd, "readme.txt"), "hi\n");
        g("add", "-A");
        g("commit", "-q", "-m", "init");
        process.env.FAKE_CODEX_SCENARIOS = "mcp,cmd";
        calls([{ tool: "enter_worktree", args: { name: "cx-wt" } }]);
        const { run, agent, asked, events } = await makeAgent({ provider: "codex" });
        try {
            expect(await run("work in a new worktree")).toBe("done");
            const wt = join(cwd, ".claude", "worktrees", "cx-wt");
            expect((logLines().find((l) => l.mcpConnected)?.tools ?? []) as string[]).toEqual(expect.arrayContaining(["enter_worktree", "exit_worktree"]));
            // Told to use them rather than its shell's git worktree add, which the session wouldn't follow.
            expect(received().find((m) => m.method === "thread/start")!.params.developerInstructions).toContain("call enter_worktree rather than running git worktree add");
            // Codex approves Cavvy's tools without asking: Cavvy asks, once, as for its own EnterWorktree.
            expect(asked.map((r) => r.tool.name)).toEqual(["EnterWorktree"]);
            expect(asked[0]!.callId).toMatch(/^mcp-/);
            expect(mcpResults()[0]).toMatchObject({ tool: "enter_worktree", isError: false });
            expect(mcpResults()[0].text).toContain(`Your shell still starts in ${cwd} until this turn ends`);
            expect(events.flatMap((e) => (e.type === "tool_start" ? [e.call.name] : []))).toEqual(["EnterWorktree"]);
            expect(events.filter((e) => e.type === "cwd")).toEqual([{ type: "cwd", cwd: wt }]);
            expect(agent.state.cwd).toBe(wt);
            // Its next turn starts there.
            expect(await run("go on")).toBe("done");
            expect(received().filter((m) => m.method === "turn/start").map((m) => m.params.cwd)).toEqual([cwd, wt]);
        } finally {
            delete process.env.FAKE_CODEX_SCENARIOS;
        }
    });
});
