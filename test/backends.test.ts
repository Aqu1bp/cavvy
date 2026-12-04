// Agent backends (Claude Code, Codex) through the real Agent loop, with fake
// `claude` and `codex` programs that speak the same protocols (test/fixtures).
// Nothing here runs the real CLIs or touches the network.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { isolate, tempDir, FAKE } from "./helpers/isolate";
import { secretsSnapshot } from "./helpers/secrets";
import type { Admitted } from "../src/agent/agent";
import { fakeLog } from "./helpers/fake-env";

const { cleanup } = isolate();
const restoreSecrets = await secretsSnapshot();
const registry = await import("../src/providers/registry");
const { clientFor, forgetClient, listAllModels } = await import("../src/providers/models");
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { PermissionChecker } = await import("../src/permissions/checker");
const { BUILTIN_TOOLS } = await import("../src/tools/index");
const { isAgentBackend } = await import("../src/backends/types");
const { checkAgentCli } = await import("../src/backends/index");
const { applyHunks, codexPolicy, changePreview, insideWorkspace } = await import("../src/backends/codex");
const trust = await import("../src/config/trust");
const { mcpFingerprint, saveApproval } = await import("../src/mcp/approval");
const { loadSettings } = await import("../src/config/settings");
const { claudeRule, claudePermissions } = await import("../src/backends/claude-code");
const { untrustedArgs, requestedPaths, elicitationForm } = await import("../src/backends/codex");
const { resetDesktopFallbacks, setComputerUseServiceApp } = await import("../src/backends/codex-computer-use");
const { deniedWithin } = await import("../src/permissions/rules");
const { stopTiming } = await import("../src/backends/cli");
const { backendActionsNote, stoppedTasksNotice } = await import("../src/agent/agent");
const { withoutActionsNote } = await import("../src/server/history");
const { backgroundTiming } = await import("../src/backends/claude-code");
const { claudeThinkingSummaryVersion } = await import("../src/backends/claude-code");
const { forkSession, forkCut } = await import("../src/agent/fork");
const { framedText, pdfPlaceholder } = await import("../src/providers/files");
const { WakeQueue } = await import("../src/agent/wakes");
const { SessionBackground } = await import("../src/agent/background");
type BackgroundTaskInfo = import("../src/backends/live/info").BackgroundTaskInfo;

type AgentEvent = import("../src/agent/agent").AgentEvent;
type PermissionRequest = import("../src/agent/agent").PermissionRequest;
type PermissionResponse = import("../src/agent/agent").PermissionResponse;
type PermissionMode = import("../src/permissions/modes").PermissionMode;
type ModelInfo = import("../src/providers/types").ModelInfo;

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
/** The fakes' FAKE_* settings as this process has them: a live Codex app-server reads them again with every message. */
const ENV_FILE = join(bin, "fake-env.json");
/** Stop the live Codex app-servers (as Cavvy quitting does): the next turn starts one that resumes the thread. */
async function newAppServer() {
    await (await import("../src/backends/codex-live")).shutdownCodexLive();
}
function writeFakeEnv() {
    writeFileSync(ENV_FILE, JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("FAKE_") && k !== "FAKE_ENV_FILE" && k !== "FAKE_LOG"))));
}

// Each test's live Codex app-servers stop with it (one with background work would outlive it otherwise).
afterEach(async () => {
    await (await import("../src/backends/codex-live")).shutdownCodexLive();
});

afterAll(() => {
    restoreSecrets();
    cleanup();
    rmSync(bin, { recursive: true, force: true });
    // The fakes' settings would reach other test files' fake CLIs (FAKE_LOG points into the folder just removed).
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
});

let cwd: string;
beforeEach(() => {
    // Reached through a symlink, as macOS's temp folder is (/var -> /private/var): the CLIs see the real path.
    const real = tempDir("backend-proj-");
    cwd = `${real}-link`;
    symlinkSync(real, cwd);
    rmSync(LOG, { force: true });
    rmSync(LOG + ".tiers.json", { force: true });
    rmSync(LOG + ".usage.json", { force: true });
    process.env.FAKE_LOG = LOG;
    for (const k of ["FAKE_STOP_TASK", "FAKE_CLAUDE_VERSION", "FAKE_CONFIG_LAYERS", "FAKE_PROJECT_MCP", "FAKE_USER_MCP", "FAKE_USER_PLUGINS", "FAKE_PROJECT_PLUGINS", "FAKE_NO_CONFIG_LAYERS", "FAKE_NO_CONFIG_READ", "FAKE_REJECT_CONFIG", "FAKE_RESUME_AGENT", "FAKE_UNANNOUNCED", "FAKE_ELICIT_OTHER_CALL", "FAKE_FINAL_TEXT", "FAKE_SUBAGENT_V2", "FAKE_PHASES", "FAKE_ELICIT", "FAKE_ELICIT_FIELDS", "FAKE_CHILD_EARLY", "FAKE_FAST_MODE_END", "FAKE_THREAD_TIER", "FAKE_CONFIG_TIER", "FAKE_SCENARIO", "FAKE_LOGGED_IN", "FAKE_API_KEY_SOURCE", "FAKE_ACCOUNT", "FAKE_DECLINE", "FAKE_REVIEW_DENY", "FAKE_REVIEW_NO_COMPLETED", "FAKE_REVIEW_MIXED", "FAKE_COMMAND", "FAKE_COMMAND_SCRIPT", "FAKE_COMMAND_RAW", "FAKE_COMMAND_CWD", "FAKE_IGNORE_STOP", "FAKE_IGNORE_INTERRUPT", "FAKE_CRASH_ON_SECOND", "FAKE_HANG_INIT", "FAKE_CODEX_TRUSTS", "FAKE_PERMS", "FAKE_SLOW_RESUME", "FAKE_SLOW_TURN_START", "FAKE_STEER_FAIL", "FAKE_STEER_MS", "FAKE_STEER_WAKES", "FAKE_BACKGROUND_MS", "FAKE_STALE_TASK", "FAKE_FG_TASK", "FAKE_SUB_COMMANDS", "FAKE_OLD_RESULTS", "FAKE_SECOND_SCENARIO", "FAKE_LIST_FIRST", "FAKE_HOLD_STDOUT", "FAKE_LATE_TASK", "FAKE_AGENT_TYPE", "FAKE_ONEOFF_ANSWER", "FAKE_ONEOFF_FAIL", "FAKE_CACHE_1H", "FAKE_GROWING_CONTEXT", "FAKE_TIMEOUT", "FAKE_SHELL_MS", "FAKE_SHELL_STATUS", "FAKE_STOP_ANSWER", "FAKE_STOP_MS", "FAKE_FOLLOWUP_MS", "FAKE_RESULT_DELAY_MS", "FAKE_EXIT_AFTER_MS", "FAKE_STOP_STATUS", "FAKE_STOP_TURN_AT", "FAKE_STOP_NOTIFY_AT", "FAKE_STOP_RESULT_AT", "FAKE_SHELL_NOTIFY_MS", "FAKE_WAKE_START_MS", "FAKE_INIT_DELAY_MS", "FAKE_SHELL_NOTIFY_AFTER_PROMPT", "FAKE_TOOL_MS", "FAKE_WRITE_MS", "FAKE_CANCEL_REFUSE", "FAKE_INITIALIZE_MS", "FAKE_CANCEL_FOLDED", "FAKE_INIT_MODEL", "FAKE_CU_APP", "FAKE_CU_APP_NAME", "FAKE_CU_URL", "FAKE_CU_TWICE", "FAKE_CU_UNKNOWN", "FAKE_NO_HOOKS", "FAKE_CU_CODE", "FAKE_CU_FAIL", "FAKE_CU_NOT_LOADED", "FAKE_NODE_REPL"]) delete process.env[k];
    registry.saveAgentConfig("claude-code", { path: claudeBin });
    registry.saveAgentConfig("codex", { path: codexBin });
    forgetClient("claude-code");
    forgetClient("codex");
    process.env.FAKE_ENV_FILE = ENV_FILE;
    writeFakeEnv();
});

function logLines(): any[] {
    return fakeLog(LOG);
}
const starts = () => logLines().filter((l) => l.argv);
const received = () => logLines().flatMap((l) => (l.received ? [l.received] : []));

interface Opts {
    provider: "claude-code" | "codex";
    model?: Partial<ModelInfo>;
    mode?: PermissionMode;
    settings?: any;
    approvedMcpServers?: () => import("../src/mcp/manager").ApprovedMcpServers;
    readOnly?: boolean;
    ask?: (req: PermissionRequest) => PermissionResponse | Promise<PermissionResponse>;
    ui?: any;
    /** The user trusts the folder (otherwise it's only trusted implicitly, as a folder with nothing to protect is). */
    trusted?: boolean;
    session?: InstanceType<typeof Session>;
    queued?: string[][];
    /** In place of queued: the messages waiting when the turn ends. */
    drainQueued?: import("../src/agent/agent").AgentHost["drainQueued"];
    /** What the runtime hands over while a CLI only waits on background work (AgentHost.drainWaiting). */
    drainWaiting?: import("../src/agent/agent").AgentHost["drainWaiting"];
    /** A wake queue, as the TUI and the app give a session. */
    wakes?: InstanceType<typeof WakeQueue>;
    skills?: () => import("../src/agent/skills").Skill[];
    /** A side chat's: another session's conversation, sent before this one's (AgentOptions.context). */
    context?: () => readonly import("../src/providers/types").Message[];
}

async function makeAgent(o: Opts) {
    const settings = o.settings ?? {};
    const events: AgentEvent[] = [];
    const asked: PermissionRequest[] = [];
    let mode: PermissionMode = o.mode ?? "default";
    if (o.trusted) trust.trustFolder(cwd);
    else trust.trustForSession(cwd);
    const queued = [...(o.queued ?? [])];
    const client = await clientFor(o.provider);
    const session = o.session ?? Session.create(cwd, { persist: false });
    const checker = new PermissionChecker(() => settings, cwd);
    const agent = new Agent({
        session,
        model: { provider: o.provider, id: "default", ...o.model },
        client,
        settings: () => settings,
        approvedMcpServers: o.approvedMcpServers,
        readOnly: o.readOnly,
        ...(o.skills ? { skills: o.skills } : {}),
        ...(o.context ? { context: o.context } : {}),
        checker,
        tools: BUILTIN_TOOLS,
        mode: { get: () => mode, set: (m) => (mode = m) },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map(), ...(o.wakes ? { wakes: o.wakes, watchers: new Map() } : {}) },
        host: {
            drainQueued: o.drainQueued ?? (() => queued.shift() ?? []),
            drainWaiting: o.drainWaiting,
            emit: (e) => events.push(e),
            ui: o.ui ?? {},
            askPermission: o.ask
                ? async (req) => {
                      asked.push(req);
                      return o.ask!(req);
                  }
                : undefined,
        },
    });
    const run = (text: string, signal = new AbortController().signal) => {
        writeFakeEnv();
        return agent.run([{ type: "text", text }], { signal });
    };
    /** The user changing the mode (shift+tab): the agent hears about it. */
    const switchMode = (m: PermissionMode) => {
        const from = mode;
        mode = m;
        agent.noteModeChange(from, m);
    };
    return { agent, events, asked, session, checker, run, mode: () => mode, setMode: (m: PermissionMode) => (mode = m), switchMode };
}

const notices = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "notice" ? [`${e.level}: ${e.message}`] : []));
const toolEnds = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "tool_end" ? [e] : []));
/** Each user message's text: its text blocks (Cavvy's catch-up in one of its own, then the user's words) joined. */
const userTexts = () => received().flatMap((m) => (m.type === "user" && Array.isArray(m.message.content) && m.message.content.some((c: any) => c.type === "text") ? [m.message.content.filter((c: any) => c.type === "text").map((c: any) => c.text as string).join("\n\n")] : []));
const permissionReplies = () => received().filter((m) => m.type === "control_response").map((m) => m.response.response);

describe("agent providers", () => {
    test("are off until turned on, and can't answer a request that offers Cavvy's tools", async () => {
        registry.removeAgentConfig("claude-code");
        forgetClient("claude-code");
        await expect(clientFor("claude-code")).rejects.toThrow(/isn't turned on. Run \/login claude-code/);
        registry.saveAgentConfig("claude-code", { path: claudeBin });
        const c = await clientFor("claude-code");
        expect(isAgentBackend(c)).toBe(true);
        await expect(c.stream({ tools: [{ name: "Read", description: "", parameters: {} }] } as any, () => {})).rejects.toThrow(/can't answer a request that offers tools/);
    });

    // One-off requests (MCP sampling, prompt hooks) go to the session's own CLI when it's Claude Code or Codex.
    const oneOff = (provider: "claude-code" | "codex", tools: any[] = []) =>
        clientFor(provider).then((c) => c.stream({ model: { provider, id: "default" } as any, system: "Answer briefly.", messages: [{ role: "user", content: [{ type: "text", text: "capital of France?" }] }], tools, maxTokens: 50, lightweight: true }, () => {}));

    test("Claude Code answers a one-off in a session with no tools, settings, MCP servers or session file", async () => {
        process.env.FAKE_ONEOFF_ANSWER = "Paris";
        const r = await oneOff("claude-code");
        expect(r.content).toEqual([{ type: "text", text: "Paris" }]);
        expect(r.stopReason).toBe("end_turn");
        expect(logLines().find((l) => l.oneOff)?.oneOff).toEqual({ system: "Answer briefly.", prompt: "capital of France?" });
        const argv = starts()[0].argv as string[];
        for (const f of ["--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands"]) expect(argv).toContain(f);
        expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("");
        // Without the CLI's own telemetry and update requests.
        expect(starts()[0].quiet).toBe("1");
    });

    test("Codex answers a one-off in an ephemeral read-only thread with no shell", async () => {
        process.env.FAKE_ONEOFF_ANSWER = "Paris";
        const r = await oneOff("codex");
        expect(r.content).toEqual([{ type: "text", text: "Paris" }]);
        expect(logLines().find((l) => l.oneOffThread)?.oneOffThread).toMatchObject({ baseInstructions: "Answer briefly.", approvalPolicy: "never", sandbox: "read-only", config: { "features.shell_tool": false, "features.unified_exec": false } });
    });

    test("a Codex one-off turns off every MCP server Codex is configured with, and won't run when it can't list them", async () => {
        process.env.FAKE_USER_MCP = JSON.stringify({ github: { command: "gh-mcp", default_tools_approval_mode: "approve" } });
        await oneOff("codex");
        expect(logLines().find((l) => l.oneOffThread)?.oneOffThread.config).toMatchObject({ mcp_servers: { github: { enabled: false } }, "features.shell_tool": false });
        rmSync(LOG, { force: true });
        process.env.FAKE_NO_CONFIG_READ = "1";
        await expect(oneOff("codex")).rejects.toThrow(/couldn't be turned off/);
        expect(logLines().some((l) => l.oneOffThread)).toBe(false);
        delete process.env.FAKE_NO_CONFIG_READ;
        delete process.env.FAKE_USER_MCP;
    });

    test("a one-off that fails is an error, on both CLIs", async () => {
        for (const provider of ["codex", "claude-code"] as const) {
            process.env.FAKE_ONEOFF_FAIL = "overloaded";
            await expect(oneOff(provider)).rejects.toThrow("overloaded");
            delete process.env.FAKE_ONEOFF_FAIL;
            await expect(oneOff(provider, [{ name: "t", description: "", parameters: {} }])).rejects.toThrow("offers tools");
        }
    });

    test("a missing CLI says how to install and sign in", async () => {
        registry.saveAgentConfig("codex", { path: join(bin, "nope") });
        const st = await checkAgentCli("codex");
        expect(st.installed).toBe(false);
        const { run, events } = await makeAgent({ provider: "codex" });
        expect(await run("hi")).toBe("error");
        expect(notices(events).join("\n")).toMatch(/Codex isn't at .*nope/);
    });

    test("the sign-in check asks the CLI itself", async () => {
        const st = await checkAgentCli("claude-code");
        expect(st).toMatchObject({ installed: true, signedIn: true, path: claudeBin, signIn: "claude auth login" });
        expect(st.description).toContain("max");
        process.env.FAKE_LOGGED_IN = "0";
        expect((await checkAgentCli("claude-code")).signedIn).toBe(false);
        expect(await checkAgentCli("codex")).toMatchObject({ signedIn: true, description: "signed in with ChatGPT (plus plan)" });
        process.env.FAKE_ACCOUNT = "none";
        expect((await checkAgentCli("codex")).signedIn).toBe(false);
        process.env.FAKE_ACCOUNT = "apikey";
        expect((await checkAgentCli("codex")).apiKey).toBe(true);
    });

    test("model lists come from the CLIs (Claude Code: initialize, with no settings, MCP or session file)", async () => {
        const listings = await listAllModels({ refresh: true });
        const claude = listings.find((l) => l.provider.id === "claude-code")!;
        expect(claude.status).toBe("ok");
        expect(claude.models.map((m) => m.id)).toEqual(["default", "sonnet"]);
        expect(claude.models[0]!.name).toBe("Default (recommended) (claude-test-1)");
        expect(claude.models[0]!.effortLevels).toEqual(["low", "high"]);
        expect(claude.models[0]!.supportsFastMode).toBe(true);
        expect(claude.models[1]!.supportsFastMode).toBe(false);
        expect(claude.models.every((m) => m.summarizesThinking)).toBe(true);
        const args = starts().find((s) => s.argv.includes("--no-session-persistence"))!.argv;
        expect(args).toContain("--strict-mcp-config");
        expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
        const codex = listings.find((l) => l.provider.id === "codex")!;
        // Default first; hidden ones left out.
        expect(codex.models.map((m) => m.id)).toEqual(["gpt-test", "gpt-other"]);
        expect(codex.models[0]!.effortLevels).toEqual(["low", "high"]);
        expect(codex.models[0]!.fastModeTier).toBe("priority");
        expect(codex.models[1]!.supportsFastMode).toBe(false);
    });

    test("lists asked for at once share one CLI: the window and the server asking as it starts made two", async () => {
        const lists = () => starts().filter((s) => s.argv.includes("--no-session-persistence") && !s.argv.includes("--disable-slash-commands")).length;
        const before = lists();
        const gone = new AbortController();
        const [a, b, c] = await Promise.allSettled([listAllModels({ refresh: true }), listAllModels({ refresh: true }), listAllModels({ refresh: true, signal: gone.signal }).finally(() => {}), Promise.resolve(gone.abort())]);
        // One Claude Code list for the three; the one that stopped waiting didn't stop the others'.
        expect(lists() - before).toBe(1);
        expect(c.status).toBe("fulfilled");
        for (const r of [a, b]) expect(r.status === "fulfilled" && r.value.find((l) => l.provider.id === "claude-code")?.status).toBe("ok");
    });

    test("the startup trust check lists the project config of the CLIs that are on, skills and agents included", () => {
        const proj = tempDir("trust-");
        for (const d of [".claude/skills/x", ".claude/agents", ".codex"]) Bun.spawnSync(["mkdir", "-p", join(proj, d)]);
        writeFileSync(join(proj, ".claude", "settings.json"), "{}");
        expect(trust.projectConfigSummary(proj)).toEqual([".claude/settings.json", ".claude/skills/", ".claude/agents/", ".codex/"]);
        registry.removeAgentConfig("codex");
        expect(trust.projectConfigSummary(proj)).toEqual([".claude/settings.json", ".claude/skills/", ".claude/agents/"]);
    });
});

describe("Claude Code backend", () => {
    test("its thinking comes as a summary where the CLI can say so: an older one would refuse the flag", async () => {
        for (const v of ["2.1.93", "2.0.999", "1.9.999", undefined, "garbage"]) expect(claudeThinkingSummaryVersion(v)).toBe(false);
        for (const v of ["2.1.94", "2.1.332", "2.2.0", "3.0.0"]) expect(claudeThinkingSummaryVersion(v)).toBe(true);
        const display = () => {
            const args = starts().at(-1)!.argv as string[];
            return args.includes("--thinking-display") ? args[args.indexOf("--thinking-display") + 1] : undefined;
        };
        await (await makeAgent({ provider: "claude-code", model: { summarizesThinking: true } })).run("hi");
        expect(display()).toBe("summarized");
        await (await makeAgent({ provider: "claude-code" })).run("hi");
        expect(display()).toBeUndefined();
    });

    test("a turn: streamed text, a permission prompt with a preview, the edit, and the session record", async () => {
        const { run, events, asked, session, agent } = await makeAgent({ provider: "claude-code", trusted: true, ask: () => ({ allow: true }) });
        expect(await run("write the file")).toBe("done");
        expect(readFileSync(join(cwd, "out.txt"), "utf-8")).toBe("hi\n");
        expect(asked).toHaveLength(1);
        expect(asked[0]!.tool.name).toBe("Write");
        expect(asked[0]!.preview?.diff?.after).toBe("hi\n");
        expect(events.filter((e) => e.type === "text").map((e) => (e as any).text).join("")).toBe("Working on it.All done.");
        const start = events.find((e) => e.type === "tool_start") as any;
        expect(start.tool?.name).toBe("Write");
        expect(start.title).toContain("out.txt");
        const end = toolEnds(events)[0]!;
        expect(end.result.isError).toBe(false);
        expect(end.result.display?.diff?.after).toBe("hi\n");
        // Cavvy's history: the prompt, and the turn as text (what it said and did).
        expect(session.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
        const said = session.messages[1]!.content.map((p) => (p as any).text).join("\n");
        expect(said).toContain("Working on it.");
        expect(said).toContain("[Claude Code used: Write(");
        expect(session.backends.get("claude-code")).toEqual({ id: expect.stringMatching(/^sess-/), synced: 2 });
        // On a plan (no API key behind it): no cost; the context is from the last request.
        expect(session.cost).toBe(0);
        expect(agent.contextTokens).toBe(1015);
        const args = starts()[0]!.argv;
        expect(args).toEqual(expect.arrayContaining(["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--permission-prompt-tool=stdio", "--include-partial-messages"]));
        expect(args[args.indexOf("--permission-mode") + 1]).toBe("default");
        expect(args).not.toContain("--model");
        expect(args).not.toContain("--resume");
        expect(args).not.toContain("--setting-sources");
    });

    test("with an API key behind it, Claude Code's reported cost counts", async () => {
        process.env.FAKE_API_KEY_SOURCE = "ANTHROPIC_API_KEY";
        const { run, session } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await run("go");
        expect(session.cost).toBe(0.5);
    });

    test("Cavvy's provider keys never reach the CLI", async () => {
        process.env.ANTHROPIC_API_KEY = FAKE.anthropic;
        process.env.OPENAI_API_KEY = FAKE.openai;
        try {
            const { run } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
            await run("go");
            const c = await makeAgent({ provider: "codex", ask: () => ({ allow: true }) });
            await c.run("go");
        } finally {
            delete process.env.ANTHROPIC_API_KEY;
            delete process.env.OPENAI_API_KEY;
        }
        expect(starts().length).toBe(2);
        for (const s of starts()) expect([s.sawApiKey, s.sawOpenAiKey]).toEqual([false, false]);
    });

    test("keys are redacted both ways: in what's sent to the CLI, and in what its tools print", async () => {
        const { registerSecret } = await import("../src/util/redact");
        const key = FAKE.openrouter;
        registerSecret(key, "openrouter");
        writeFileSync(join(cwd, "secret.txt"), `KEY=${key}\n`);
        process.env.FAKE_SCENARIO = "leak";
        const { run, events } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await run(`use ${key} for this`);
        expect(userTexts()[0]).not.toContain(key);
        expect(userTexts()[0]).toContain("REDACTED");
        const out = toolEnds(events)[0]!.result.content;
        expect(out).not.toContain(key);
        expect(out).toContain("KEY=");
    });

    test("deny rules refuse without asking; allow rules approve without asking", async () => {
        const denied = await makeAgent({ provider: "claude-code", settings: { permissions: { deny: ["Write"] } }, ask: () => ({ allow: true }) });
        await denied.run("go");
        expect(denied.asked).toHaveLength(0);
        expect(existsSync(join(cwd, "out.txt"))).toBe(false);
        // Passed to Claude Code, which refuses it itself.
        expect(toolEnds(denied.events)[0]!.result.content).toMatch(/denied by your permission settings/);
        rmSync(LOG, { force: true });
        const allowed = await makeAgent({ provider: "claude-code", settings: { permissions: { allow: ["Write"] } }, ask: () => ({ allow: true }) });
        await allowed.run("go");
        expect(allowed.asked).toHaveLength(0);
        expect(existsSync(join(cwd, "out.txt"))).toBe(true);
    });

    test("a turn stopped while it waits for an approval is stopped, not declined", async () => {
        // Quitting the app (or Stop) with an approval card up: the request is withdrawn, nobody said no. It was
        // recorded as declined, and the reopened session said "Stopped after a declined tool call".
        const ac = new AbortController();
        const a = await makeAgent({ provider: "claude-code", ask: () => (ac.abort(), { allow: false }) });
        expect(await a.run("go", ac.signal)).toBe("aborted");
        expect(a.asked).toHaveLength(1);
        expect(a.events.filter((e) => e.type === "turn_end").map((e) => (e as { reason: string }).reason)).toEqual(["aborted"]);
        expect(existsSync(join(cwd, "out.txt"))).toBe(false);
    });

    test("declining stops the turn; declining with feedback passes it on", async () => {
        const a = await makeAgent({ provider: "claude-code", ask: () => ({ allow: false }) });
        expect(await a.run("go")).toBe("denied");
        expect(permissionReplies()[0]).toMatchObject({ behavior: "deny", interrupt: true });
        rmSync(LOG, { force: true });
        const b = await makeAgent({ provider: "claude-code", ask: () => ({ allow: false, feedback: "use foo.txt instead" }) });
        expect(await b.run("go")).toBe("done");
        const r = permissionReplies()[0];
        expect(r.behavior).toBe("deny");
        expect(r.message).toContain("use foo.txt instead");
        expect(r.interrupt).toBe(false);
    });

    test("without a prompt (headless) it's refused, saying how to allow it", async () => {
        const { run, events } = await makeAgent({ provider: "claude-code" });
        await run("go");
        expect(toolEnds(events)[0]!.result.content).toMatch(/not granted \(non-interactive session\).*--allowedTools/);
        expect(existsSync(join(cwd, "out.txt"))).toBe(false);
    });

    test("Bash prompts offer don't-ask-again rules, which then answer for the user", async () => {
        process.env.FAKE_SCENARIO = "bash";
        const a = await makeAgent({ provider: "claude-code", ask: (req) => ({ allow: true, rules: req.decision.suggestions, scope: "session" }) });
        await a.run("test it");
        expect(a.asked[0]!.decision.suggestions).toContain("Bash(npm test:*)");
        await a.run("again");
        expect(a.asked).toHaveLength(1);
    });

    test("the next turn resumes the session; one that's gone starts over with the conversation", async () => {
        const { run, session, events } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await run("first");
        const id = session.backends.get("claude-code")!.id;
        await run("second");
        const second = starts()[1]!.argv;
        expect(second[second.indexOf("--resume") + 1]).toBe(id);
        rmSync(LOG, { force: true });
        session.setBackendSession("claude-code", "gone-1234", session.messages.length);
        expect(await run("third")).toBe("done");
        expect(starts().map((s) => s.argv.includes("--resume"))).toEqual([true, false]);
        expect(notices(events).join("\n")).toMatch(/No conversation found with session ID: gone-1234.*Starting a new one/);
        const prompt = userTexts().at(-1)!;
        expect(prompt).toContain("<conversation-so-far>");
        expect(prompt).toContain("User: first");
        expect(prompt.endsWith("third")).toBe(true);
    }, 20_000);

    test("what other models said reaches the backend as context", async () => {
        const session = Session.create(cwd, { persist: false });
        session.push({ role: "user", content: [{ type: "text", text: "what is 2+2?" }], meta: { kind: "prompt" } });
        session.push({ role: "assistant", content: [{ type: "text", text: "It's 4." }], provider: "anthropic", model: "claude-x" });
        const { run } = await makeAgent({ provider: "claude-code", session, ask: () => ({ allow: true }) });
        await run("and times 3?");
        const prompt = userTexts()[0]!;
        expect(prompt).toMatch(/<conversation-so-far>[\s\S]*User: what is 2\+2\?[\s\S]*Assistant: It's 4\.[\s\S]*<\/conversation-so-far>\n\nand times 3\?$/);
        // Caught up: the next turn sends just the prompt.
        await run("thanks");
        expect(userTexts().at(-1)).toBe("thanks");
    });

    test("mode, model and effort reach the CLI; an untrusted folder's Claude Code settings stay off", async () => {
        const { run } = await makeAgent({ provider: "claude-code", mode: "plan", model: { id: "sonnet", effortLevels: ["low", "high"] }, settings: { effort: "high" }, ask: () => ({ allow: true }) });
        await run("go");
        const args = starts()[0]!.argv;
        expect(args[args.indexOf("--permission-mode") + 1]).toBe("plan");
        expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
        expect(args[args.indexOf("--effort") + 1]).toBe("high");
        expect(args).toEqual(expect.arrayContaining(["--setting-sources", "user", "--strict-mcp-config"]));
        rmSync(LOG, { force: true });
        // An effort the model doesn't take isn't sent.
        const b = await makeAgent({ provider: "claude-code", model: { id: "sonnet", effortLevels: ["low", "high"] }, settings: { effort: "max" }, ask: () => ({ allow: true }) });
        await b.run("go");
        expect(starts()[0]!.argv).not.toContain("--effort");
    });

    test("esc interrupts the running turn", async () => {
        process.env.FAKE_SCENARIO = "hang";
        const ac = new AbortController();
        const { run, events, session } = await makeAgent({ provider: "claude-code" });
        const done = run("go", ac.signal);
        while (!events.some((e) => e.type === "tool_start")) await Bun.sleep(10);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(received().some((m) => m.type === "control_request" && m.request.subtype === "interrupt")).toBe(true);
        expect(toolEnds(events)[0]!.result.content).toBe("Interrupted by user");
        expect((session.messages.at(-1)!.content[0] as any).text).toBe("[Request interrupted by user]");
    });

    test("AskUserQuestion goes to Cavvy's question dialog", async () => {
        process.env.FAKE_SCENARIO = "ask";
        const seen: string[] = [];
        const { run } = await makeAgent({ provider: "claude-code", ui: { askQuestion: async (q: string) => (seen.push(q), ["Blue"]) } });
        await run("pick");
        expect(seen).toEqual(["Which color?"]);
        expect(permissionReplies()[0]).toMatchObject({ behavior: "allow", updatedInput: { answers: { "Which color?": "Blue" } } });
    });

    test("a side chat on Claude Code joins with the other session's conversation, once", async () => {
        const context = [
            { role: "user" as const, content: [{ type: "text" as const, text: "rename the auth module" }] },
            { role: "assistant" as const, content: [{ type: "text" as const, text: "Renamed it to identity." }] },
        ];
        const { run } = await makeAgent({ provider: "claude-code", context: () => context });
        await run("why that name?");
        const first = userTexts().at(-1)!;
        expect(first).toContain("<conversation-so-far>");
        expect(first).toContain("rename the auth module");
        expect(first).toContain("Renamed it to identity.");
        expect(first.endsWith("why that name?")).toBe(true);
        // Its CLI has it from then on: not sent again.
        await run("and before?");
        expect(userTexts().at(-1)).not.toContain("rename the auth module");
    });

    test("AskUserQuestion: what's attached to the answer goes in it as text, each saved file by its path", async () => {
        process.env.FAKE_SCENARIO = "ask";
        let as: string | undefined;
        const ui = {
            askQuestion: async () => ["Blue"],
            askQuestionAttaching: async (_q: string, _o: unknown, _m: boolean, a: string) => (
                (as = a),
                { answers: ["Blue"], attached: [{ type: "file", kind: "saved", name: "image-1.png", size: 70, path: "/p/.cavvy/attachments/s/1/image-1.png" }, { type: "file", kind: "text", name: "a.txt", size: 3, lines: 1, text: "hi\n" }] }
            ),
        };
        const { run } = await makeAgent({ provider: "claude-code", ui: ui as never });
        await run("pick");
        expect(as).toBe("paths");
        const answer: string = permissionReplies()[0].updatedInput.answers["Which color?"];
        expect(answer.startsWith("Blue, [The user attached \"image-1.png\" (70 B). It's saved at /p/.cavvy/attachments/s/1/image-1.png;")).toBe(true);
        expect(answer).toMatch(/<attached-file name="a\.txt"[^>]*>\nhi\n/);
    });

    test("ExitPlanMode: approving the plan switches the mode, here and in Claude Code", async () => {
        process.env.FAKE_SCENARIO = "plan";
        let plan = "";
        const a = await makeAgent({ provider: "claude-code", mode: "plan", ui: { approvePlan: async (p: string) => ((plan = p), { approved: true, mode: "acceptEdits" }) } });
        await a.run("plan it");
        expect(plan).toBe("1. Do the thing");
        expect(a.mode()).toBe("acceptEdits");
        // Cavvy's accept-edits is Claude Code's own.
        expect(permissionReplies()[0]).toMatchObject({ behavior: "allow", updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] });
    });

    test("ExitPlanMode: a plan taken to another session stops Claude Code's turn, still in plan mode", async () => {
        process.env.FAKE_SCENARIO = "plan";
        const a = await makeAgent({ provider: "claude-code", mode: "plan", ui: { approvePlan: async () => ({ approved: false, feedback: "It went to a new worktree.", handoff: true }) } });
        await a.run("plan it");
        expect(a.mode()).toBe("plan");
        expect(permissionReplies()[0]).toMatchObject({ behavior: "deny", interrupt: true });
        expect(permissionReplies()[0].message).toContain("It went to a new worktree.");
    });

    test("/compact runs Claude Code's own compaction on the session", async () => {
        const { run, agent, events } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        expect(await agent.compact({ auto: false, signal: new AbortController().signal })).toBe(false);
        await run("go");
        expect(await agent.compact({ auto: false, signal: new AbortController().signal, instructions: "keep the plan" })).toBe(true);
        expect(userTexts().at(-1)).toBe("/compact keep the plan");
        expect(events.some((e) => e.type === "compact_end")).toBe(true);
    });

    test("idle compaction: a subscription's one-hour cache plans one at 54 minutes; it runs Claude Code's /compact, once", async () => {
        process.env.FAKE_CACHE_1H = "250000";
        const { run, agent, events } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        const before = Date.now();
        await run("go");
        const plan = agent.idleCompactPlan()!;
        expect(plan).not.toBeNull();
        expect(plan.expiresAt - plan.fireAt).toBe(6 * 60_000);
        expect(plan.expiresAt - 60 * 60_000).toBeGreaterThanOrEqual(before);
        expect(plan.expiresAt - 60 * 60_000).toBeLessThanOrEqual(Date.now());
        expect(await agent.compact({ auto: true, idle: true, signal: new AbortController().signal })).toBe(true);
        expect(userTexts().at(-1)).toBe("/compact");
        expect(events.filter((e) => e.type === "compact_start" || e.type === "compact_end").map((e) => ("idle" in e ? e.idle : undefined))).toEqual([true, true]);
        expect(agent.idleCompactPlan()).toBeNull();
    });

    test("idle compaction: the cache dates from the last request, not from when a long reply ended", async () => {
        process.env.FAKE_CACHE_1H = "250000";
        process.env.FAKE_GROWING_CONTEXT = "1";
        const { run, agent, events } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        const realNow = Date.now;
        let shift = 0;
        let sent = Date.now();
        // Each reply takes ten minutes to stream; tool results go back (a new request) at once.
        const push = events.push.bind(events);
        events.push = (...es: AgentEvent[]) => {
            for (const e of es) {
                if (e.type === "text") shift += 10 * 60_000;
                if (e.type === "tool_end") sent = Date.now();
            }
            return push(...es);
        };
        Date.now = () => realNow() + shift;
        try {
            await run("go");
            const plan = agent.idleCompactPlan(sent)!;
            expect(shift).toBeGreaterThan(0);
            expect(plan).not.toBeNull();
            // From the request: 54 minutes after it, not 54 after the reply ended (past the cache's life).
            expect(plan.expiresAt - 60 * 60_000).toBeLessThanOrEqual(sent);
            expect(plan.expiresAt - 60 * 60_000).toBeGreaterThan(sent - 60_000);
        } finally {
            Date.now = realNow;
        }
    });

    test("idle compaction: with no one-hour cache reported, nothing is planned by default", async () => {
        const { run, agent } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await run("go");
        expect(agent.idleCompactPlan()).toBeNull();
    });
});

describe("Claude Code's background work (live test findings)", () => {
    const REPORT = "src/auth registers sign-in strategies in one list.";
    const texts = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "text" ? [(e as any).text as string] : [])).join("");
    const subEnds = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "subagent" && e.event.type === "turn_end" ? [e.event.reason] : []));
    const taskEnd = (events: AgentEvent[]) => toolEnds(events).find((e) => e.call.name === "Task")!;

    test("a sub-agent in the background keeps the turn going until Claude Code has its report and has answered with it", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        const { run, events, session } = await makeAgent({ provider: "claude-code" });
        expect(await run("map the auth module")).toBe("done");
        // One run of Claude Code: the sub-agent isn't stopped with the prompt's answer.
        expect(starts()).toHaveLength(1);
        expect(subEnds(events)).toEqual(["done"]);
        // The Agent call is open while the sub-agent works: its result is the report, and it took as long as the sub-agent.
        const end = taskEnd(events);
        expect([end.result.content, end.result.isError]).toEqual([REPORT, false]);
        expect(end.durationMs).toBeGreaterThanOrEqual(250);
        // Claude Code's own turn with the report is part of this one, and the user is told what it waits for.
        expect(texts(events)).toContain("The explorer reported back");
        expect(notices(events).join("\n")).toMatch(/^info: Waiting for 1 background sub-agent \(Map auth\)/m);
        expect(session.messages.at(-1)!.content.map((p) => (p as any).text).join("\n")).toContain("The explorer reported back");
    });

    test("a skill that runs as its own agent (as /code-review does) ends with its Skill call: done, or stopped when declined, whether or not Claude Code says it ended", async () => {
        for (const [scenario, ended] of [["skill-agent", "done"], ["skill-agent-quiet", "done"], ["skill-agent-declined", "aborted"]] as const) {
            process.env.FAKE_SCENARIO = scenario;
            const { run, events } = await makeAgent({ provider: "claude-code" });
            await run("review the diff");
            // Once: not left running after its call is over, and not ended twice when Claude Code does say.
            expect({ scenario, ends: subEnds(events) }).toEqual({ scenario, ends: [ended] });
            // What the skill returned is its report, also when Claude Code said it ended first.
            const reported = events.some((e) => e.type === "subagent" && e.event.type === "text" && e.event.text === "No findings.");
            if (ended === "done") expect({ scenario, reported }).toEqual({ scenario, reported: true });
        }
    });

    test("...and its usage is what Claude Code reports for it", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        const { run, events } = await makeAgent({ provider: "claude-code" });
        await run("map the auth module");
        const used = events.flatMap((e) => (e.type === "subagent" && e.event.type === "usage" ? [e.event.usage.inputTokens + e.event.usage.outputTokens + (e.event.usage.cacheReadTokens ?? 0)] : []));
        // Its total so far (task_progress), then what it came to (task_notification): counted once.
        expect(used.reduce((a, b) => a + b, 0)).toBe(4321);
    });

    test("by default a background sub-agent isn't stopped however long it runs, as in Claude Code: only the user stops it", async () => {
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        const saved = { ...backgroundTiming };
        const realNow = Date.now;
        let skew = 0;
        Date.now = () => realNow() + skew;
        backgroundTiming.pollMs = 10;
        const ac = new AbortController();
        try {
            expect(saved.maxWaitMs).toBe(Number.POSITIVE_INFINITY);
            const { run, events } = await makeAgent({ provider: "claude-code" });
            const done = run("map the auth module", ac.signal);
            while (!notices(events).some((n) => n.includes("Waiting for"))) await Bun.sleep(10);
            // Three hours on: still waited for.
            skew = 3 * 60 * 60_000;
            await Bun.sleep(300);
            expect(subEnds(events)).toEqual([]);
            expect(notices(events).join("\n")).not.toMatch(/Stopped/);
            ac.abort();
            expect(await done).toBe("aborted");
        } finally {
            Date.now = realNow;
            ac.abort();
            Object.assign(backgroundTiming, saved);
        }
    }, 20_000);

    test("with no cap, a run whose Claude Code crashed while something it started holds its output open still ends", async () => {
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        process.env.FAKE_HOLD_STDOUT = "1";
        process.env.FAKE_EXIT_AFTER_MS = "800";
        const saved = { ...backgroundTiming };
        backgroundTiming.exitDrainMs = 100;
        try {
            const { run } = await makeAgent({ provider: "claude-code" });
            const started = Date.now();
            await run("map the auth module");
            // Its output is held for 8 s (FAKE_HOLD_STDOUT): it ended well before that.
            expect(Date.now() - started).toBeLessThan(5000);
        } finally {
            delete process.env.FAKE_HOLD_STDOUT;
            delete process.env.FAKE_EXIT_AFTER_MS;
            Object.assign(backgroundTiming, saved);
        }
    }, 20_000);

    test("a background sub-agent that never finishes is waited on only so long, and the user is told it was stopped", async () => {
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        const saved = { ...backgroundTiming };
        backgroundTiming.maxWaitMs = 400;
        try {
            const { run, events } = await makeAgent({ provider: "claude-code" });
            expect(await run("map the auth module")).toBe("done");
            expect(subEnds(events)).toEqual(["aborted"]);
            expect(taskEnd(events).result.isError).toBe(true);
            expect(notices(events).join("\n")).toMatch(/^warn: Cavvy stopped 1 background sub-agent \(Map auth\) after waiting 1s, its limit for background work, and Claude Code with it\. It won't report back\./m);
        } finally {
            Object.assign(backgroundTiming, saved);
        }
    });

    test("a sub-agent Claude Code stops listing before it says it's done is still waited for, with its report", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        // Its notification comes later than the wait for a report turn lasts, and than Claude Code is given to exit after it.
        process.env.FAKE_LIST_FIRST = "3600";
        const saved = { ...backgroundTiming };
        backgroundTiming.settleMs = 50;
        try {
            const { run, events } = await makeAgent({ provider: "claude-code" });
            expect(await run("map the auth module")).toBe("done");
            expect(subEnds(events)).toEqual(["done"]);
            expect(taskEnd(events).result.content).toBe(REPORT);
            expect(texts(events)).toContain("The explorer reported back");
        } finally {
            Object.assign(backgroundTiming, saved);
        }
    }, 20_000);

    test("background work Claude Code lists after a sub-agent reported is waited for too: the report turn still comes", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        // The other task runs longer than the wait for a report turn lasts, and than Claude Code is given to exit after it.
        process.env.FAKE_LATE_TASK = "3600";
        const saved = { ...backgroundTiming };
        backgroundTiming.settleMs = 100;
        try {
            const { run, events } = await makeAgent({ provider: "claude-code" });
            expect(await run("map the auth module")).toBe("done");
            expect(taskEnd(events).result.content).toBe(REPORT);
            expect(texts(events)).toContain("The explorer reported back");
        } finally {
            Object.assign(backgroundTiming, saved);
        }
    }, 20_000);

    test("giving up on the wait ends the run even when something Claude Code started holds its output open", async () => {
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        process.env.FAKE_HOLD_STDOUT = "1";
        const saved = { ...backgroundTiming };
        backgroundTiming.maxWaitMs = 300;
        try {
            const { run } = await makeAgent({ provider: "claude-code" });
            const t = Date.now();
            expect(await run("map the auth module")).toBe("done");
            // Not the 8 s the held output lasts.
            expect(Date.now() - t).toBeLessThan(6000);
        } finally {
            Object.assign(backgroundTiming, saved);
        }
    });

    test("esc while it waits on a background sub-agent stops it", async () => {
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        const ac = new AbortController();
        const { run, events } = await makeAgent({ provider: "claude-code" });
        const done = run("map the auth module", ac.signal);
        while (!notices(events).some((n) => n.includes("Waiting for"))) await Bun.sleep(10);
        const t = Date.now();
        ac.abort();
        expect(await done).toBe("aborted");
        expect(Date.now() - t).toBeLessThan(stopTiming.interruptMs);
        expect(subEnds(events)).toEqual(["aborted"]);
    });

    test("esc waits for a queued start snapshot before ending a background turn", async () => {
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        const ac = new AbortController();
        const session = Session.create(cwd, { system: "test" });
        let waiting = false;
        let sent = false;
        let capturing = false;
        let finished = false;
        let ended = false;
        let release!: () => void;
        const capture = new Promise<void>((resolve) => (release = resolve));
        const a = await makeAgent({
            provider: "claude-code",
            session,
            drainQueued: () => {
                if (!waiting || sent) return [];
                sent = true;
                return ["and check the tests"];
            },
        });
        a.agent.options.trusted = () => true;
        a.agent.turnSnapshots!.begin = async (_id, prompt) => {
            if (prompt !== "and check the tests") return;
            capturing = true;
            await capture;
        };
        a.agent.turnSnapshots!.end = async () => { ended = true; };
        const done = a.run("map the auth module", ac.signal).finally(() => { finished = true; });
        try {
            while (!notices(a.events).some((n) => n.includes("Waiting for"))) await Bun.sleep(10);
            waiting = true;
            while (!capturing) await Bun.sleep(10);
            ac.abort();
            await Bun.sleep(150);
            expect(finished).toBe(false);
            expect(ended).toBe(false);
            release();
            expect(await done).toBe("aborted");
            expect(ended).toBe(true);
            expect(userTexts()).not.toContain("and check the tests");
        } finally {
            ac.abort();
            release();
            await done;
            session.release();
        }
    });

    test("a message the user sends while it waits goes to Claude Code in the same run", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_SECOND_SCENARIO = "none";
        process.env.FAKE_BACKGROUND_MS = "1500";
        let waiting = false;
        let sent = false;
        const a = await makeAgent({
            provider: "claude-code",
            drainQueued: () => {
                if (!waiting || sent) return [];
                sent = true;
                return ["and check the tests"];
            },
        });
        const done = a.run("map the auth module");
        while (!notices(a.events).some((n) => n.includes("Waiting for"))) await Bun.sleep(10);
        waiting = true;
        expect(await done).toBe("done");
        expect(starts()).toHaveLength(1);
        expect(userTexts().slice(-1)).toEqual(["and check the tests"]);
        expect(subEnds(a.events)).toEqual(["done"]);
        expect(texts(a.events)).toContain("The explorer reported back");
    }, 20_000);

    // #202: between Claude Code's turns, waiting only on background work, nothing is mid-step to protect.
    describe("messages queued while it only waits on background work", () => {
        const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        type Item = { text: string; mode: "steer" | "queue"; images?: import("../src/providers/types").ImagePart[]; held?: boolean };
        /** The runtime's queue, by its rules: steer-mode text joins a running step; while Claude Code only waits, any message but a command or a held one goes, one at a time. */
        function queue(items: Item[] = []) {
            const command = (t: string) => /^\s*(!|\/(?!\/))/.test(t);
            const take = (pick: (q: Item) => boolean) => {
                const taken = items.filter(pick);
                for (const q of taken) items.splice(items.indexOf(q), 1);
                return taken;
            };
            const waits: string[] = [];
            /** Steer messages a UserPromptSubmit hook blocked: the runtime hands them back to the composer. */
            const blocked: string[] = [];
            return {
                items,
                waits,
                blocked,
                // Their hooks (admit) run while they're still queued, as the runtime has them.
                drainQueued: async (_record?: () => void, admit?: (text: string) => Promise<Admitted>) => {
                    const steer = items.filter((q) => q.mode === "steer" && !q.held && !q.images?.length && !command(q.text));
                    const go: Admitted[] = [];
                    for (const q of steer) {
                        const a = admit ? await admit(q.text) : { text: q.text, admission: "go" as const };
                        if (a.admission === "stopped") return [];
                        if (a.admission === "blocked") blocked.push(q.text);
                        else go.push(a);
                    }
                    take((q) => steer.includes(q));
                    return go;
                },
                drainWaiting: async (steps: any) => {
                    const q = items.find((x) => !x.held && !command(x.text));
                    if (!q) return undefined;
                    const at = items.indexOf(q);
                    take((x) => x === q);
                    const parts = [{ type: "text" as const, text: q.text }, ...(q.images ?? [])];
                    const admitted: unknown = await steps.admit(parts, q.text);
                    // Stopped before it went: back where it was, as the runtime puts it.
                    if (admitted === "stopped") items.splice(at, 0, q);
                    if (admitted !== "go" && admitted !== true) return undefined;
                    steps.record();
                    waits.push(q.text);
                    return { parts, display: q.text };
                },
            };
        }
        const userSent = (text: string) => received().find((m) => m.type === "user" && JSON.stringify(m.message.content).includes(text));
        /** Until `ok`, or the run is over (`done` settles): whether `ok` came first. */
        async function before(ok: () => boolean, done: Promise<unknown>): Promise<boolean> {
            let over = false;
            void done.finally(() => (over = true));
            while (!ok() && !over) await Bun.sleep(10);
            return ok();
        }
        async function waiting(o: { items?: Item[]; settings?: any; skills?: () => import("../src/agent/skills").Skill[]; session?: InstanceType<typeof Session>; signal?: AbortSignal; prepare?: (a: Awaited<ReturnType<typeof makeAgent>>) => void } = {}) {
            process.env.FAKE_SCENARIO = "agent-background";
            process.env.FAKE_SECOND_SCENARIO = "none";
            process.env.FAKE_BACKGROUND_MS = "2000";
            const q = queue(o.items);
            const a = await makeAgent({ provider: "claude-code", settings: o.settings, skills: o.skills, session: o.session, drainQueued: q.drainQueued, drainWaiting: q.drainWaiting });
            o.prepare?.(a);
            const done = a.run("map the auth module", o.signal);
            while (!notices(a.events).some((n) => n.includes("Waiting for"))) await Bun.sleep(10);
            return { a, q, done };
        }

        test("an image goes to Claude Code at once, with its image, before the background work ends", async () => {
            const { a, q, done } = await waiting();
            const image = { type: "image" as const, mediaType: "image/png", data: PNG };
            q.items.push({ text: "what's wrong in this screenshot?", mode: "steer", images: [image] });
            expect(await before(() => Boolean(userSent("what's wrong in this screenshot?")), done)).toBe(true);
            // The sub-agent is still at work: it didn't wait for it.
            expect(subEnds(a.events)).toEqual([]);
            expect(await done).toBe("done");
            expect(starts()).toHaveLength(1);
            // Its image first and its text last, as runTurn sends a prompt: Claude Code reads a /command only from the last block.
            expect(userSent("what's wrong in this screenshot?").message.content).toEqual([
                { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
                { type: "text", text: "what's wrong in this screenshot?" },
            ]);
            // Recorded as a prompt of its own, after the answer before it, with its image.
            const i = a.session.messages.findIndex((m) => m.role === "user" && m.content.some((p) => (p as any).text === "what's wrong in this screenshot?"));
            expect(a.session.messages[i]!.meta?.kind).toBe("prompt");
            expect(a.session.messages[i]!.content).toContainEqual(image);
            expect(a.session.messages[i - 1]!.role).toBe("assistant");
            expect(q.items).toEqual([]);
            expect(subEnds(a.events)).toEqual(["done"]);
        }, 20_000);

        test("a message in queue mode goes at once too; then the next, once Claude Code has answered it", async () => {
            const { a, q, done } = await waiting();
            q.items.push({ text: "and the tests?", mode: "queue" }, { text: "and the docs?", mode: "queue" });
            expect(await before(() => Boolean(userSent("and the docs?")), done)).toBe(true);
            expect(subEnds(a.events)).toEqual([]);
            expect(await done).toBe("done");
            // In the order sent, each a prompt of its own.
            expect(userTexts().slice(-2)).toEqual(["and the tests?", "and the docs?"]);
            expect(q.waits).toEqual(["and the tests?", "and the docs?"]);
            expect(starts()).toHaveLength(1);
        }, 20_000);

        test("held messages stay held, and commands wait for the run's end", async () => {
            const { a, q, done } = await waiting({ items: [{ text: "held since a restart", mode: "queue", held: true }, { text: "/compact", mode: "queue" }, { text: "!ls", mode: "steer" }] });
            q.items.push({ text: "but this goes", mode: "queue" });
            expect(await before(() => Boolean(userSent("but this goes")), done)).toBe(true);
            expect(await done).toBe("done");
            expect(q.items.map((x) => x.text)).toEqual(["held since a restart", "/compact", "!ls"]);
            expect(userTexts()).not.toContain("held since a restart");
            expect(userTexts()).not.toContain("/compact");
            expect(subEnds(a.events)).toEqual(["done"]);
        }, 20_000);

        test("its UserPromptSubmit hooks run as for a prompt sent on its own: one that blocks keeps it from Claude Code, and the user is told", async () => {
            const settings = { hooks: { UserPromptSubmit: [{ command: `grep -q forbidden && { echo "no forbidden words" >&2; exit 2; }; exit 0` }] } };
            const { a, q, done } = await waiting({ settings });
            q.items.push({ text: "say forbidden things", mode: "queue" }, { text: "a fine one", mode: "queue" });
            expect(await before(() => Boolean(userSent("a fine one")), done)).toBe(true);
            expect(await done).toBe("done");
            expect(userSent("say forbidden things")).toBeUndefined();
            expect(notices(a.events)).toContainEqual(expect.stringMatching(/^warn: Prompt blocked by hook: .*no forbidden words/));
            // Not in the conversation either, as a blocked prompt isn't.
            expect(JSON.stringify(a.session.messages)).not.toContain("say forbidden things");
            expect(q.waits).toEqual(["a fine one"]);
        }, 20_000);

        test("after one its hook blocks, the next goes in order, through its own hooks: a steer one doesn't skip ahead unchecked", async () => {
            const settings = { hooks: { UserPromptSubmit: [{ command: `grep -q forbidden && { echo "no forbidden words" >&2; exit 2; }; exit 0` }] } };
            const { q, done } = await waiting({ settings });
            q.items.push({ text: "A forbidden", mode: "queue" }, { text: "B fine", mode: "queue" }, { text: "C forbidden too", mode: "steer" });
            expect(await before(() => Boolean(userSent("B fine")), done)).toBe(true);
            expect(await done).toBe("done");
            expect(userSent("A forbidden")).toBeUndefined();
            expect(userSent("C forbidden too")).toBeUndefined();
            expect(userTexts().slice(-1)).toEqual(["B fine"]);
            expect(q.waits).toEqual(["B fine"]);
            expect(q.items).toEqual([]);
        }, 20_000);

        test("one interrupted while its start snapshot is captured stays queued, image and all: nothing stored or sent, and the open turn's snapshot isn't cut", async () => {
            const session = Session.create(cwd, { system: "test" });
            const ac = new AbortController();
            let capturing = false;
            const opened: string[] = [];
            let release!: () => void;
            const capture = new Promise<void>((r) => (release = r));
            const { a, q, done } = await waiting({
                session,
                signal: ac.signal,
                prepare: (a) => {
                    a.agent.options.trusted = () => true;
                    const snaps = a.agent.turnSnapshots!;
                    snaps.prepare = async () => {
                        capturing = true;
                        await capture;
                        return { files: {} } as never;
                    };
                    snaps.beginWith = async (_id, prompt) => void opened.push(prompt);
                },
            });
            try {
                const image = { type: "image" as const, mediaType: "image/png", data: PNG };
                q.items.push({ text: "look at this", mode: "queue", images: [image] });
                while (!capturing) await Bun.sleep(10);
                ac.abort();
                await Bun.sleep(50);
                release();
                expect(await done).toBe("aborted");
                expect(q.items).toEqual([{ text: "look at this", mode: "queue", images: [image] }]);
                expect(JSON.stringify(a.session.messages)).not.toContain("look at this");
                expect(userSent("look at this")).toBeUndefined();
                expect(opened).toEqual([]);
            } finally {
                release();
                ac.abort();
                await done;
                session.release();
            }
        }, 20_000);

        test("one that goes opens its turn's snapshot from what was captured before it went, once it's stored", async () => {
            const session = Session.create(cwd, { system: "test" });
            const opened: { prompt: string; stored: boolean; captured: unknown }[] = [];
            const captured = { files: { marker: true } };
            const { a, q, done } = await waiting({
                session,
                prepare: (a) => {
                    a.agent.options.trusted = () => true;
                    const snaps = a.agent.turnSnapshots!;
                    snaps.prepare = async () => captured as never;
                    snaps.beginWith = async (_id, prompt, c) => void opened.push({ prompt, stored: JSON.stringify(a.session.messages).includes("look at this"), captured: c });
                },
            });
            try {
                q.items.push({ text: "look at this", mode: "queue" });
                expect(await before(() => Boolean(userSent("look at this")), done)).toBe(true);
                expect(opened).toEqual([{ prompt: "look at this", stored: true, captured }]);
                await done;
            } finally {
                session.release();
            }
        }, 20_000);

        test("one whose hooks are still running when Claude Code goes away stays queued, image and all, and isn't recorded or sent", async () => {
            // The CLI exits while the hook runs: the message can't go, so it waits for the next run.
            process.env.FAKE_EXIT_AFTER_MS = "1500";
            try {
                const settings = { hooks: { UserPromptSubmit: [{ command: "sleep 3; exit 0" }] } };
                const { a, q, done } = await waiting({ settings });
                const image = { type: "image" as const, mediaType: "image/png", data: PNG };
                q.items.push({ text: "late one", mode: "queue", images: [image] });
                await done;
                expect(q.items).toEqual([{ text: "late one", mode: "queue", images: [image] }]);
                expect(userSent("late one")).toBeUndefined();
                expect(JSON.stringify(a.session.messages)).not.toContain("late one");
            } finally {
                delete process.env.FAKE_EXIT_AFTER_MS;
            }
        }, 30_000);

        test("so does one already queued as the wait begins, whose hooks hold up reading what Claude Code says", async () => {
            process.env.FAKE_EXIT_AFTER_MS = "1500";
            try {
                Object.assign(process.env, { FAKE_SCENARIO: "agent-background", FAKE_SECOND_SCENARIO: "none", FAKE_BACKGROUND_MS: "2000" });
                const image = { type: "image" as const, mediaType: "image/png", data: PNG };
                const q = queue([{ text: "late one", mode: "queue", images: [image] }]);
                // Only the queued message's hook is slow: the run's own prompt goes at once.
                const settings = { hooks: { UserPromptSubmit: [{ command: "grep -q 'late one' && sleep 3; exit 0" }] } };
                const a = await makeAgent({ provider: "claude-code", settings, drainQueued: q.drainQueued, drainWaiting: q.drainWaiting });
                await a.run("map the auth module");
                expect(q.items).toEqual([{ text: "late one", mode: "queue", images: [image] }]);
                expect(userSent("late one")).toBeUndefined();
                expect(JSON.stringify(a.session.messages)).not.toContain("late one");
            } finally {
                delete process.env.FAKE_EXIT_AFTER_MS;
            }
        }, 30_000);

        test("what a UserPromptSubmit hook adds goes with it", async () => {
            const { q, done } = await waiting({ settings: { hooks: { UserPromptSubmit: [{ command: "echo branch is main" }] } } });
            q.items.push({ text: "and the tests?", mode: "queue" });
            expect(await before(() => Boolean(userSent("and the tests?")), done)).toBe(true);
            await done;
            expect(JSON.stringify(userSent("and the tests?").message.content)).toContain("Context from a UserPromptSubmit hook:\\nbranch is main");
        }, 20_000);

        test("a $skill it names is loaded as in a prompt sent on its own", async () => {
            const dir = join(tempDir("skills-"), "deploy");
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, "SKILL.md"), "---\nname: deploy\ndescription: Ship it\n---\nDeploy steps.\n");
            const deploy = { name: "deploy", description: "Ship it", modelInvocable: true, userInvocable: true, source: "user" as const, file: join(dir, "SKILL.md"), dir };
            const { q, done } = await waiting({ skills: () => [deploy] });
            q.items.push({ text: "then ship it with $deploy", mode: "queue" });
            expect(await before(() => Boolean(userSent("then ship it with $deploy")), done)).toBe(true);
            await done;
            expect(userSent("then ship it with $deploy").message.content[0].text).toBe('then ship it with $deploy\n\nLoad the "cavvy:deploy" skill with the Skill tool and follow it.');
        }, 20_000);

        test("during a step, a queue-mode message still waits for the run's end and a steer message joins at the tool result", async () => {
            process.env.FAKE_SCENARIO = "steering";
            const q = queue([{ text: "after the turn", mode: "queue" }, { text: "with a picture", mode: "steer", images: [{ type: "image", mediaType: "image/png", data: PNG }] }, { text: "steer now", mode: "steer" }]);
            const a = await makeAgent({ provider: "claude-code", drainQueued: q.drainQueued, drainWaiting: q.drainWaiting });
            expect(await a.run("start")).toBe("done");
            expect(logLines().find((l) => l.foldedBeforeResult)?.foldedBeforeResult).toEqual(["steer now"]);
            expect(userTexts()).toEqual(["start", "steer now"]);
            // No background work: nothing went as a prompt of its own; the runtime runs them after the run.
            expect(q.waits).toEqual([]);
            expect(q.items.map((x) => x.text)).toEqual(["after the turn", "with a picture"]);
        });

        // #222: steering is the default follow-up, so this is how most messages sent mid-step arrive.
        test("during a step, a steer message's UserPromptSubmit hooks run before it joins: one they block stays out and goes back, and what they add goes with the rest", async () => {
            process.env.FAKE_SCENARIO = "steering";
            const settings = { hooks: { UserPromptSubmit: [{ command: `grep -q forbidden && { echo "no forbidden words" >&2; exit 2; }; exit 0` }, { command: "echo branch is main" }] } };
            const q = queue([{ text: "say forbidden things", mode: "steer" }, { text: "steer now", mode: "steer" }]);
            const a = await makeAgent({ provider: "claude-code", settings, drainQueued: q.drainQueued, drainWaiting: q.drainWaiting });
            expect(await a.run("start")).toBe("done");
            expect(logLines().find((l) => l.foldedBeforeResult)?.foldedBeforeResult).toEqual(["steer now\n\n<system-reminder>\nContext from a UserPromptSubmit hook:\nbranch is main\n</system-reminder>"]);
            expect(JSON.stringify(received())).not.toContain("say forbidden things");
            expect(JSON.stringify(a.session.messages)).not.toContain("say forbidden things");
            expect(notices(a.events)).toContainEqual(expect.stringMatching(/^warn: Prompt blocked by hook: .*no forbidden words/));
            expect(q.blocked).toEqual(["say forbidden things"]);
            expect(q.items).toEqual([]);
        });

        test("during a step, stopped (a served tool's stop) while a steer message's hooks run: it isn't taken, and stays queued", async () => {
            process.env.FAKE_SCENARIO = "steering";
            const settings = { hooks: { UserPromptSubmit: [{ command: "echo branch is main" }] } };
            const q = queue([{ text: "steer now", mode: "steer" }]);
            let agent: any;
            const a = await makeAgent({
                provider: "claude-code",
                settings,
                drainQueued: (record, admit) => q.drainQueued(record, admit && (async (text) => (agent.stopServedTurn?.(), admit(text)))),
                drainWaiting: q.drainWaiting,
            });
            agent = a.agent;
            await a.run("start");
            expect(q.items.map((x) => x.text)).toEqual(["steer now"]);
            expect(JSON.stringify(received())).not.toContain("steer now");
            expect(JSON.stringify(a.session.messages)).not.toContain("steer now");
        });

        test("during a step, stopped once a steer message is taken: the next turn is told of it rather than it vanishing", async () => {
            process.env.FAKE_SCENARIO = "steering";
            const settings = { hooks: { UserPromptSubmit: [{ command: "echo branch is main" }] } };
            const q = queue([{ text: "steer now", mode: "steer" }]);
            let agent: any;
            const a = await makeAgent({
                provider: "claude-code",
                settings,
                drainQueued: async (record, admit) => {
                    const taken = await q.drainQueued(record, admit);
                    if (taken.length) agent.stopServedTurn?.();
                    return taken;
                },
                drainWaiting: q.drainWaiting,
            });
            agent = a.agent;
            await a.run("start");
            expect(q.items).toEqual([]);
            expect(JSON.stringify(received())).not.toContain("steer now");
            expect(JSON.stringify(a.session.messages.at(-1))).toContain("your turn ended before it reached you:\\nsteer now");
        });
    });

    test("with an API key, Claude Code's own turn with the report doesn't count the run's spend twice", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_API_KEY_SOURCE = "ANTHROPIC_API_KEY";
        const { run, session } = await makeAgent({ provider: "claude-code" });
        await run("map the auth module");
        // Each result's total_cost_usd includes the run's earlier ones (0.5, then 1).
        expect(session.cost).toBe(1);
    });

    test("with an API key, a resumed run's spend counts once: Claude Code's totals include the runs before it", async () => {
        process.env.FAKE_API_KEY_SOURCE = "ANTHROPIC_API_KEY";
        const { run, session } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await run("first");
        await run("second");
        // 0.5, then a total of 1 for the session.
        expect(session.cost).toBe(1);
    });

    test("a resumed turn isn't ended by Claude Code's report on a sub-agent the last run left behind", async () => {
        const { run, events, session } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await run("first");
        process.env.FAKE_STALE_TASK = "1";
        const from = events.length;
        expect(await run("second")).toBe("done");
        const later = events.slice(from);
        // The prompt's own answer, not the empty turn before it.
        expect(texts(later)).toBe("Working on it.All done.");
        expect(session.messages.at(-1)!.content.map((p) => (p as any).text).join("\n")).toContain("All done.");
        expect(notices(later).join("\n")).toMatch(/didn't finish before the previous session ended/);
    });

    test("#311: a resumed run says what the last run left behind, each task once (a sub-agent, a shell command)", async () => {
        const { run, events } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await run("first");
        process.env.FAKE_STALE_TASK = "2";
        const from = events.length;
        expect(await run("second")).toBe("done");
        expect(notices(events.slice(from)).filter((n) => n.startsWith("info: Claude Code: "))).toEqual([
            "info: Claude Code: Background agent \"Map auth\" didn't finish before the previous session ended.",
            "info: Claude Code: Background shell command didn't finish before the previous session ended.",
        ]);
    });

    test("#311: a background sub-agent's own foreground commands that fail or are stopped aren't said as left behind (a resumed run); its report still comes", async () => {
        const { run, events } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await run("first");
        process.env.FAKE_SCENARIO = "agent-background";
        process.env.FAKE_SUB_COMMANDS = "1";
        const from = events.length;
        expect(await run("map the auth module")).toBe("done");
        const later = events.slice(from);
        expect(starts()[1]!.argv).toContain("--resume");
        expect(JSON.stringify(later)).toContain("toolu_sub_cmd2");
        expect(notices(later).filter((n) => n.startsWith("info: Claude Code: "))).toEqual([]);
        expect(texts(later)).toContain("The explorer reported back");
    });

    test("#311: Esc on a foreground command in a resumed run: its stop isn't said as left behind", async () => {
        const { run, events } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await run("first");
        process.env.FAKE_SCENARIO = "hang";
        process.env.FAKE_FG_TASK = "1";
        const from = events.length;
        const ac = new AbortController();
        const done = run("go", ac.signal);
        while (!events.slice(from).some((e) => e.type === "tool_start")) await Bun.sleep(10);
        ac.abort();
        expect(await done).toBe("aborted");
        const later = events.slice(from);
        expect(starts()[1]!.argv).toContain("--resume");
        expect(toolEnds(later)[0]!.result.content).toBe("Interrupted by user");
        expect(notices(later).filter((n) => n.startsWith("info: Claude Code: "))).toEqual([]);
    });

    test("a reply with nothing in it says so", async () => {
        process.env.FAKE_SCENARIO = "silent";
        const { run, events } = await makeAgent({ provider: "claude-code" });
        expect(await run("go")).toBe("done");
        expect(notices(events)).toEqual(["warn: Claude Code ended the turn without a reply."]);
    });

    test("results that don't say which prompt they answer (an older Claude Code) still end the turn", async () => {
        process.env.FAKE_OLD_RESULTS = "1";
        process.env.FAKE_SCENARIO = "agent-background";
        const { run, events } = await makeAgent({ provider: "claude-code" });
        expect(await run("map the auth module")).toBe("done");
        expect(subEnds(events)).toEqual(["done"]);
    });

    test("the context is updated as Claude Code works, not only when its turn ends", async () => {
        process.env.FAKE_SCENARIO = "hang";
        const ac = new AbortController();
        const { run, events, agent, session } = await makeAgent({ provider: "claude-code" });
        const done = run("go", ac.signal);
        while (!events.some((e) => e.type === "tool_start")) await Bun.sleep(10);
        // From the request's usage (10 + 1000 cached + 5 out), before any result; nothing is counted twice.
        expect(events.some((e) => e.type === "usage" && e.contextTokens === 1015)).toBe(true);
        expect(agent.contextTokens).toBe(1015);
        expect(session.usageByModel.size).toBe(0);
        ac.abort();
        await done;
    });

    test("the context window is known from the model Claude Code runs, before its turn ends; its own figure then wins", async () => {
        process.env.FAKE_INIT_MODEL = "claude-fable-5-2[1m]";
        process.env.FAKE_SCENARIO = "hang";
        const ac = new AbortController();
        const first = await makeAgent({ provider: "claude-code", model: { id: "fable" } });
        const done = first.run("go", ac.signal);
        while (!first.events.some((e) => e.type === "tool_start")) await Bun.sleep(10);
        expect(first.agent.model.contextWindow).toBe(1_000_000);
        ac.abort();
        await done;
        delete process.env.FAKE_SCENARIO;
        const second = await makeAgent({ provider: "claude-code", model: { id: "fable" } });
        expect(await second.run("hi")).toBe("done");
        // The fake's result reports 200K for the model it served.
        expect(second.agent.model.contextWindow).toBe(200_000);
    });
});

describe("Codex backend", () => {
    const turnStarts = () => received().filter((m) => m.method === "turn/start").map((m) => m.params);

    test("a turn: Cavvy rules answer Codex's approval; manual mode is untrusted + read-only", async () => {
        const { run, events, session, asked } = await makeAgent({ provider: "codex", model: { id: "gpt-test" }, settings: { permissions: { allow: ["Bash(touch:*)"] } }, ask: () => ({ allow: true }) });
        expect(await run("make x")).toBe("done");
        expect(asked).toHaveLength(0);
        const end = toolEnds(events)[0]!;
        expect(end.call.input).toEqual({ command: "touch x" });
        expect(end.result).toMatchObject({ isError: false, content: "ok\n" });
        expect(received().find((m) => m.result?.decision)?.result.decision).toBe("accept");
        const p = turnStarts()[0];
        expect(p).toMatchObject({ threadId: "thr-new", model: "gpt-test", approvalPolicy: "untrusted", sandboxPolicy: { type: "readOnly", networkAccess: false } });
        expect(p.input[0].text).toEndWith("</system-reminder>\n\nmake x");
        expect(session.backends.get("codex")?.id).toBe("thr-new");
        expect(session.cost).toBe(0);
        const said = session.messages.at(-1)!.content.map((x) => (x as any).text).join("\n");
        expect(said).toContain("Running it.");
        expect(said).toContain("[Codex used: Bash(touch x)]");
    });

    test("modes map to Codex's approval policy and sandbox", () => {
        expect(codexPolicy("default", [])).toMatchObject({ approvalPolicy: "untrusted", sandbox: "read-only", approvalsReviewer: "user" });
        // Added folders as the checker reads them: `~/…` and relative ones too.
        const home = realpathSync(homedir());
        expect(insideWorkspace(join(home, "proj", "src"), "/elsewhere", ["~/proj"])).toBe(true);
        expect(insideWorkspace(join(home, "other"), "/elsewhere", ["~/proj"])).toBe(false);
        expect(insideWorkspace(join(realpathSync(tmpdir()), "ws", "lib"), join(realpathSync(tmpdir()), "ws", "app"), ["../lib"])).toBe(true);
        // A read-only agent in auto: the read-only sandbox with network, never asking; in other modes it has no network.
        expect(codexPolicy("auto", ["/x"], true)).toEqual({ approvalPolicy: "never", sandbox: "read-only", sandboxPolicy: { type: "readOnly", networkAccess: true }, approvalsReviewer: "user" });
        // With PreToolUse hooks an older Codex can't run itself: no network, and what's more asks Cavvy, where they run.
        expect(codexPolicy("auto", ["/x"], true, true)).toEqual({ approvalPolicy: "on-request", sandbox: "read-only", sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalsReviewer: "user" });
        expect(codexPolicy("default", ["/x"], true)).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "readOnly", networkAccess: false } });
        expect(codexPolicy("auto", ["/x"])).toMatchObject({ approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" });
        expect(codexPolicy("plan", [])).toMatchObject({ approvalPolicy: "untrusted", sandbox: "read-only", approvalsReviewer: "user" });
        expect(codexPolicy("acceptEdits", ["/x"])).toMatchObject({ approvalPolicy: "untrusted", sandbox: "workspace-write", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/x"] }, approvalsReviewer: "user" });
        expect(codexPolicy("auto", [])).toMatchObject({ approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" });
        expect(codexPolicy("bypassPermissions", [])).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" });
    });

    test("auto mode, a read-only agent: the read-only sandbox with network, and Codex never asks", async () => {
        process.env.FAKE_COMMAND = "ls";
        const a = await makeAgent({ provider: "codex", mode: "auto", readOnly: true, ask: () => ({ allow: true }) });
        expect(await a.run("look")).toBe("done");
        expect(turnStarts()[0]).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: true }, approvalsReviewer: "user" });
        // Codex asked nothing: no answer to an approval request went back to it.
        expect(received().some((m) => m.result?.decision)).toBe(false);
        expect(a.asked).toEqual([]);
        expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: true, command: "ls" });
        // Told it has the network and nothing outside the sandbox, not to ask to run outside it for the network.
        const thread = received().find((m) => m.method === "thread/start")!.params;
        expect(thread.developerInstructions).toContain("In auto mode the sandbox has network access, and nothing runs outside it");
        expect(thread.developerInstructions).not.toContain("In every permission mode but bypass");
    });

    test("auto mode: Codex's own reviewer answers what leaves its sandbox, and its no is shown; other modes take it back", async () => {
        process.env.FAKE_REVIEW_DENY = "1";
        const a = await makeAgent({ provider: "codex", mode: "auto", ask: () => ({ allow: true }) });
        expect(await a.run("make x")).toBe("done");
        expect(a.asked).toEqual([]);
        expect(received().find((m) => m.method === "thread/start")?.params.approvalsReviewer).toBe("auto_review");
        expect(turnStarts()[0]).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "auto_review" });
        expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: false });
        expect(notices(a.events)).toContain("warn: Codex's reviewer blocked `touch x`: It sends the project to an unknown host.");
        // Its verdict lines aren't shown (the no is above, once); other warnings about the reviewer are.
        expect(notices(a.events).filter((n) => n.includes("(risk: "))).toEqual([]);
        expect(notices(a.events).filter((n) => /blocked|denied/.test(n))).toHaveLength(1);
        expect(notices(a.events)).toContain("warn: Codex's reviewer: Automatic approval review failed: the reviewer didn't answer");
        // The reviewer stays with the thread: manual mode says it's the user again, and Cavvy asks.
        a.setMode("default");
        expect(await a.run("make x again")).toBe("done");
        expect(turnStarts().at(-1)).toMatchObject({ approvalPolicy: "untrusted", approvalsReviewer: "user" });
        expect(a.asked).toHaveLength(1);
    });

    test("auto mode: when Codex doesn't send the reviewer's finished event, its no still shows, from the verdict line", async () => {
        process.env.FAKE_REVIEW_DENY = "1";
        process.env.FAKE_REVIEW_NO_COMPLETED = "1";
        const a = await makeAgent({ provider: "codex", mode: "auto", ask: () => ({ allow: true }) });
        expect(await a.run("make x")).toBe("done");
        expect(notices(a.events).filter((n) => /blocked|denied/.test(n))).toEqual(["warn: Codex's reviewer: Automatic approval review denied (risk: high, authorization: low): It sends the project to an unknown host."]);
        // A yes is never shown.
        expect(notices(a.events).some((n) => n.includes("approved (risk: "))).toBe(false);
    });

    test("auto mode: each verdict line is matched to the no it repeats by thread and reason, never just counted", async () => {
        process.env.FAKE_REVIEW_DENY = "1";
        process.env.FAKE_REVIEW_MIXED = "1";
        const a = await makeAgent({ provider: "codex", mode: "auto", ask: () => ({ allow: true }) });
        expect(await a.run("make x")).toBe("done");
        const said = (why: string) => notices(a.events).filter((n) => n.includes(why));
        const line = (why: string) => `warn: Codex's reviewer: Automatic approval review denied (risk: high, authorization: low): ${why}`;
        // A's no once, from its finished event; B's and C's, which came only as verdict lines, once each.
        expect(said("A: deletes the home folder.")).toEqual(["warn: Codex's reviewer blocked `touch x`: A: deletes the home folder.", line("A: deletes the home folder.")]);
        expect(said("B: pushes to main.")).toEqual([line("B: pushes to main.")]);
        expect(said("C: posts the token.")).toEqual([line("C: posts the token.")]);
        expect(notices(a.events)).toContain("warn: Codex's reviewer ran out of time on `touch x`.");
    });

    test("headless: the command is declined with the reason, and the turn goes on", async () => {
        const { run, events, session } = await makeAgent({ provider: "codex" });
        expect(await run("make x")).toBe("done");
        expect(received().find((m) => m.result?.decision)?.result.decision).toBe("decline");
        expect(toolEnds(events)[0]!.result).toMatchObject({ isError: true, content: expect.stringMatching(/not granted \(non-interactive session\)/) });
        expect(session.messages.at(-1)!.content.map((x) => (x as any).text).join("\n")).toContain("Finished.");
        expect(turnStarts()).toHaveLength(1);
        // Codex tells its model only "rejected by user": the reason goes into the turn.
        expect(received().find((m) => m.method === "turn/steer")?.params.input[0].text).toMatch(/^<system-reminder>\nCavvy refused that: Permission to use Bash was not granted \(non-interactive session\)/);
    });

    test("Cavvy's reason is only steered in: when the turn is over, it doesn't start another (the user's words do)", async () => {
        process.env.FAKE_STEER_FAIL = "1";
        const headless = await makeAgent({ provider: "codex" });
        expect(await headless.run("make x")).toBe("done");
        expect(received().filter((m) => m.method === "turn/steer")).toHaveLength(1);
        expect(turnStarts()).toHaveLength(1);

        const user = await makeAgent({ provider: "codex", ask: () => ({ allow: false, feedback: "use y instead" }) });
        expect(await user.run("make x")).toBe("done");
        expect(turnStarts().length).toBeGreaterThanOrEqual(3);
        expect(JSON.stringify(turnStarts()[2])).toContain("use y instead");
    });

    test("declining with feedback: steered into the turn where Codex offers decline", async () => {
        process.env.FAKE_DECLINE = "1";
        const { run } = await makeAgent({ provider: "codex", ask: () => ({ allow: false, feedback: "use y instead" }) });
        await run("make x");
        expect(received().find((m) => m.result?.decision)?.result.decision).toBe("decline");
        const steer = received().find((m) => m.method === "turn/steer");
        expect(steer?.params.input[0].text).toContain("use y instead");
        expect(turnStarts()).toHaveLength(1);
    });

    test("declining with feedback where Codex lists only cancel (untrusted mode): still declined and steered", async () => {
        const { run } = await makeAgent({ provider: "codex", ask: () => ({ allow: false, feedback: "use y instead" }) });
        await run("make x");
        expect(received().find((m) => m.result?.decision)?.result.decision).toBe("decline");
        expect(received().find((m) => m.method === "turn/steer")?.params.input[0].text).toContain("use y instead");
        expect(turnStarts()).toHaveLength(1);
    });

    test("untrusted mode asks about every command: one Cavvy runs for its own models runs without asking", async () => {
        process.env.FAKE_COMMAND = "cat greet.py";
        const { run, asked } = await makeAgent({ provider: "codex", ask: () => ({ allow: false }) });
        expect(await run("read it")).toBe("done");
        expect(received().find((m) => m.result?.decision)?.result.decision).toBe("accept");
        expect(asked).toEqual([]);
        expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: true, command: "cat greet.py" });
    });

    test("a read-only command in another folder is checked there, and runs without asking unless it reads a secret", async () => {
        const other = join(cwd, "other");
        mkdirSync(other, { recursive: true });
        process.env.FAKE_COMMAND = "sed -n '1,5p' greet.py";
        process.env.FAKE_COMMAND_CWD = other;
        const quiet = await makeAgent({ provider: "codex", ask: () => ({ allow: false }) });
        expect(await quiet.run("read it")).toBe("done");
        expect(quiet.asked).toEqual([]);
        expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: true });
        rmSync(LOG, { force: true });
        process.env.FAKE_COMMAND = "cat .env";
        const secret = await makeAgent({ provider: "codex", ask: () => ({ allow: false, feedback: "no" }) });
        await secret.run("read it");
        expect(secret.asked.map((a) => a.input.command)).toEqual([`cd '${realpathSync(other)}' && cat .env`]);
        // A folder that's a symlink is checked where it leads: `keys -> .ssh` is the .ssh folder.
        const ssh = join(tempDir(), ".ssh");
        mkdirSync(ssh, { recursive: true });
        writeFileSync(join(ssh, "deploy_key"), "fake\n");
        symlinkSync(ssh, join(cwd, "keys"));
        for (const command of ["cat deploy_key", "cat *"]) {
            rmSync(LOG, { force: true });
            process.env.FAKE_COMMAND = command;
            process.env.FAKE_COMMAND_CWD = join(cwd, "keys");
            const linked = await makeAgent({ provider: "codex", ask: () => ({ allow: false, feedback: "no" }) });
            await linked.run("read it");
            expect(linked.asked.map((a) => a.input.command)).toEqual([`cd '${realpathSync(ssh)}' && ${command}`]);
            expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: false });
        }
        // Outside the workspace, even a read-only command asks: a search there reads what the checker can't see.
        const outside = tempDir();
        writeFileSync(join(outside, ".env"), "FAKE=1\n");
        symlinkSync(outside, join(cwd, "env-link"));
        for (const folder of [outside, join(cwd, "env-link")]) {
            rmSync(LOG, { force: true });
            process.env.FAKE_COMMAND = "rg --hidden .";
            process.env.FAKE_COMMAND_CWD = folder;
            const search = await makeAgent({ provider: "codex", ask: () => ({ allow: false, feedback: "no" }) });
            await search.run("look");
            expect(search.asked.map((a) => a.input.command)).toEqual([`cd '${realpathSync(outside)}' && rg --hidden .`]);
            expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: false });
        }
    });

    test("the command comes out of Codex's quoted shell wrapper as a shell would read it", async () => {
        // As Codex 0.162 showed it: double quotes, with the ! part in single quotes.
        process.env.FAKE_COMMAND_RAW = `/bin/zsh -lc "rg --files -g 'greet.py' -g '"'!**/.git/**'"'"`;
        const { run, asked, events } = await makeAgent({ provider: "codex", ask: () => ({ allow: false }) });
        expect(await run("find it")).toBe("done");
        expect(asked).toEqual([]);
        expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: true });
        expect(events.find((e) => e.type === "tool_start")).toMatchObject({ call: { input: { command: "rg --files -g 'greet.py' -g '!**/.git/**'" } } });

        // A wrapper with more around it stays whole (and isn't read-only).
        rmSync(LOG, { force: true });
        process.env.FAKE_COMMAND_RAW = `/bin/zsh -lc 'cat a' && rm -rf b`;
        const second = await makeAgent({ provider: "codex", ask: () => ({ allow: false, feedback: "no" }) });
        await second.run("go");
        expect(second.asked.map((a) => a.input.command)).toEqual([`/bin/zsh -lc 'cat a' && rm -rf b`]);
    });

    test("a shell the model named, or a folder it picked, isn't taken on trust: the prompt shows them", async () => {
        const cases: [Record<string, string>, string][] = [
            [{ FAKE_COMMAND_RAW: "./bash -lc 'cat greet.py'" }, "./bash -lc 'cat greet.py'"],
            [{ FAKE_COMMAND_RAW: "/tmp/x/zsh -lc 'cat greet.py'" }, "/tmp/x/zsh -lc 'cat greet.py'"],
            [{ FAKE_COMMAND: "touch notes.txt", FAKE_COMMAND_CWD: "/tmp/elsewhere" }, `cd '${realpathSync("/tmp")}/elsewhere' && touch notes.txt`],
        ];
        for (const [vars, shown] of cases) {
            rmSync(LOG, { force: true });
            for (const k of ["FAKE_COMMAND", "FAKE_COMMAND_RAW", "FAKE_COMMAND_CWD"]) delete process.env[k];
            Object.assign(process.env, vars);
            const { run, asked } = await makeAgent({ provider: "codex", ask: () => ({ allow: false, feedback: "no" }) });
            await run("read it");
            expect(asked.map((a) => a.input.command)).toEqual([shown]);
            expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: false });
        }
    });

    test("...but not past an ask rule, near credentials, or where the parsed command leaves something out", async () => {
        const cases: [Record<string, string>, any][] = [
            [{ FAKE_COMMAND: "cat notes.txt" }, { permissions: { ask: ["Bash(cat:*)"] } }],
            [{ FAKE_COMMAND: "cat .env" }, {}],
            [{ FAKE_COMMAND: "cat notes.txt", FAKE_COMMAND_SCRIPT: "rm -rf build; cat notes.txt" }, {}],
        ];
        for (const [vars, settings] of cases) {
            rmSync(LOG, { force: true });
            Object.assign(process.env, vars);
            const { run, asked } = await makeAgent({ provider: "codex", settings, ask: () => ({ allow: false, feedback: "no" }) });
            await run("read it");
            expect(asked).toHaveLength(1);
            // The prompt shows the whole command, not Codex's parsed version of it.
            expect(asked[0]!.input.command).toBe(vars.FAKE_COMMAND_SCRIPT ?? vars.FAKE_COMMAND);
            expect(logLines().find((l) => "ran" in l)).toMatchObject({ ran: false });
            delete process.env.FAKE_COMMAND_SCRIPT;
        }
    });

    test("declining without feedback cancels and ends the turn", async () => {
        const { run } = await makeAgent({ provider: "codex", ask: () => ({ allow: false }) });
        expect(await run("make x")).toBe("denied");
        expect(turnStarts()).toHaveLength(1);
    });

    test("signed out: says how to sign in", async () => {
        process.env.FAKE_ACCOUNT = "none";
        const { run, events } = await makeAgent({ provider: "codex" });
        expect(await run("hi")).toBe("error");
        expect(notices(events).join("\n")).toMatch(/Codex isn't signed in.*codex login/);
    });

    test("the next turn goes on in the same app-server and thread; a new app-server resumes it; a lost one starts over", async () => {
        const { run, session } = await makeAgent({ provider: "codex", settings: { permissions: { allow: ["Bash(touch:*)"] } } });
        await run("one");
        await run("two");
        // One app-server for both turns (#219): no second start, no resume.
        expect(starts()).toHaveLength(1);
        expect(received().filter((m) => m.method === "turn/start").map((m) => m.params.threadId)).toEqual(["thr-new", "thr-new"]);
        expect(received().some((m) => m.method === "thread/resume")).toBe(false);
        await newAppServer();
        await run("after a restart");
        expect(received().find((m) => m.method === "thread/resume")?.params.threadId).toBe("thr-new");
        rmSync(LOG, { force: true });
        session.setBackendSession("codex", "gone-9", session.messages.length);
        expect(await run("three")).toBe("done");
        const methods = received().map((m) => m.method).filter((m) => m?.startsWith("thread/") && !m.startsWith("thread/goal/"));
        expect(methods).toEqual(["thread/resume", "thread/start"]);
    }, 20_000);

    test("acceptEdits: workspace-write with the extra directories, but commands still ask", async () => {
        const { run, events } = await makeAgent({ provider: "codex", mode: "acceptEdits", settings: { permissions: { additionalDirectories: ["/extra"] } } });
        await run("go");
        expect(turnStarts()[0]).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/extra"] } });
        // Codex asked (headless: refused), rather than running it itself.
        expect(toolEnds(events)[0]!.result.content).toMatch(/not granted/);
        expect(logLines().find((l) => "ran" in l)?.ran).toBe(false);
    });
});

describe("Codex: its own sub-agents, usage, MCP questions, what a turn did (transcript findings)", () => {
    const turnStarts = () => received().filter((m) => m.method === "turn/start").map((m) => m.params);
    const said = (session: InstanceType<typeof Session>) => session.messages.at(-1)!.content.map((x) => (x as any).text).join("\n");
    const streamed = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "text" ? [e.text] : [])).join("");
    const subEvents = (events: AgentEvent[], parentId: string) => events.flatMap((e) => (e.type === "subagent" && e.parentId === parentId ? [e] : []));
    const elicitations = () => logLines().flatMap((l) => (l.elicitation !== undefined ? [l.elicitation] : []));
    const userInputs = () => logLines().flatMap((l) => (l.userInput !== undefined ? [l.userInput] : []));
    const usageOf = (session: InstanceType<typeof Session>) => session.usageByModel.get("codex:default")!.usage;

    test("requestUserInput: what's attached to the answer goes in its answers as text, each saved file by its path", async () => {
        process.env.FAKE_SCENARIO = "ask";
        let as: string | undefined;
        const ui = {
            askQuestion: async () => ["Red"],
            askQuestionAttaching: async (_q: string, _o: unknown, _m: boolean, a: string) => ((as = a), { answers: ["Blue"], attached: [{ type: "file", kind: "saved", name: "spec.pdf", size: 2048, path: "/p/.cavvy/attachments/s/1/spec.pdf" }] }),
        };
        const a = await makeAgent({ provider: "codex", ui: ui as never });
        expect(await a.run("go")).toBe("done");
        expect(as).toBe("paths");
        expect(userInputs()).toEqual([{ answers: { color: { answers: ["Blue", `[The user attached "spec.pdf" (2.0 KB). It's saved at /p/.cavvy/attachments/s/1/spec.pdf; open it with your tools if you need what's in it.]`] } } }]);
    });

    test("a sub-agent Codex starts: its words aren't the reply, its tokens aren't the context, and its work shows under the spawn", async () => {
        process.env.FAKE_SCENARIO = "subagent";
        const { run, events, session, agent, asked } = await makeAgent({ provider: "codex", ask: () => ({ allow: true }) });
        expect(await run("go")).toBe("done");
        // The reply, streamed and in the history, is the main thread's.
        expect(said(session)).toContain("Running it.");
        expect(said(session)).toContain("Finished.");
        for (const child of ["Looking around.", "CHILD_REPORT"]) {
            expect(said(session)).not.toContain(child);
            expect(streamed(events)).not.toContain(child);
        }
        expect(events.flatMap((e) => (e.type === "assistant" ? [(e.message.content[0] as any).text] : []))).toEqual(["Running it.", "Finished."]);
        // Its warning and error are its own: not the main agent's notices, and they don't fail the turn.
        expect(notices(events).join("\n")).not.toMatch(/hiccup|Model metadata/);
        expect(events.filter((e) => e.type === "request_start")).toHaveLength(2); // Cavvy's and the main turn's
        // The spawn is a sub-agent (Task) with its activity under it, and its answer is its report.
        const spawn = events.find((e) => e.type === "tool_start" && e.call.name === "Task") as Extract<AgentEvent, { type: "tool_start" }>;
        expect(spawn.call.input).toEqual({ description: "Count the files", prompt: "Count the files\nin src, then report." });
        expect(spawn.title).toBe("Task(Count the files)");
        const sub = subEvents(events, spawn.call.id);
        expect(sub.every((e) => e.label === "Count the files")).toBe(true);
        expect(sub.find((e) => e.event.type === "tool_start")?.event).toMatchObject({ call: { name: "Bash", input: { command: "touch y" } } });
        expect(sub.find((e) => e.event.type === "tool_end")?.event).toMatchObject({ result: { content: "ok\n", isError: false } });
        expect(sub.flatMap((e) => (e.event.type === "text" ? [e.event.text] : []))).toEqual(["CHILD_REPORT: 2 files."]);
        expect(sub.at(-1)?.event).toEqual({ type: "turn_end", reason: "done" });
        // Its command was asked about as the sub-agent's.
        expect(asked.map((a) => [a.input.command, a.agentLabel])).toEqual([["touch y", "Count the files"]]);
        // The wait shows what it reported; the history says what the main agent did.
        expect(toolEnds(events).find((e) => e.call.id.startsWith("wait-"))?.result.content).toContain("CHILD_REPORT: 2 files.");
        expect(said(session)).toMatch(/\[Codex used: Task\(Count the files\), Wait for sub-agents\]/);
        // Its tokens count toward the spend, not toward the main thread's context.
        const u = usageOf(session);
        expect(u.inputTokens + (u.cacheReadTokens ?? 0)).toBe(120 + 5000);
        expect(u.outputTokens).toBe(30 + 50);
        expect(agent.contextTokens).toBe(150);
    });

    for (const early of ["1", "all"])
        test(`a sub-agent's events from before the spawn said whose they are (${early === "1" ? "its first" : "all of them"}) still go under it, after the spawn call ends`, async () => {
            process.env.FAKE_SCENARIO = "subagent";
            process.env.FAKE_CHILD_EARLY = early;
            const { run, events, session, asked } = await makeAgent({ provider: "codex", ask: () => ({ allow: true }) });
            expect(await run("go")).toBe("done");
            expect(streamed(events)).not.toContain("Looking around.");
            expect(said(session)).not.toContain("Looking around.");
            const spawn = events.find((e) => e.type === "tool_start" && e.call.name === "Task") as Extract<AgentEvent, { type: "tool_start" }>;
            const sub = subEvents(events, spawn.call.id);
            expect(sub[0]?.event.type).toBe("request_start");
            expect(sub.flatMap((e) => (e.event.type === "text" ? [e.event.text] : []))).toEqual(["CHILD_REPORT: 2 files."]);
            expect(sub.at(-1)?.event).toEqual({ type: "turn_end", reason: "done" });
            // The call's end comes first: the GUI takes a Task's result as the report of a sub-agent that has already ended.
            const spawnEnd = events.findIndex((e) => e.type === "tool_end" && e.call.id === spawn.call.id);
            expect(spawnEnd).toBeLessThan(events.indexOf(sub[0]!));
            // Asking before Codex said whose thread it is: a sub-agent of Codex's all the same.
            expect(asked.map((a) => a.agentLabel)).toEqual([early === "all" ? "Codex sub-agent" : "Count the files"]);
            // Its usage shows on it once, counted once.
            expect(sub.flatMap((e) => (e.event.type === "usage" ? [e.event.usage.outputTokens] : []))).toEqual([50]);
            expect(usageOf(session).outputTokens).toBe(30 + 50);
        });

    test("a sub-agent Codex announces with an item of its own (multi_agent_v2) shows the same way", async () => {
        process.env.FAKE_SCENARIO = "subagent";
        process.env.FAKE_SUBAGENT_V2 = "1";
        const { run, events, session } = await makeAgent({ provider: "codex", ask: () => ({ allow: true }) });
        expect(await run("go")).toBe("done");
        const tasks = events.filter((e): e is Extract<AgentEvent, { type: "tool_start" }> => e.type === "tool_start" && e.call.name === "Task");
        // One per sub-agent: the item saying it finished isn't another.
        expect(tasks.map((e) => [e.call.id, e.call.input])).toEqual([["act-started-turn-1", { description: "count files", prompt: "" }]]);
        const sub = subEvents(events, "act-started-turn-1");
        expect(sub.find((e) => e.event.type === "tool_start")?.event).toMatchObject({ call: { name: "Bash", input: { command: "touch y" } } });
        expect(sub.flatMap((e) => (e.event.type === "text" ? [e.event.text] : []))).toEqual(["CHILD_REPORT: 2 files."]);
        expect(sub.at(-1)?.event).toEqual({ type: "turn_end", reason: "done" });
        expect(said(session)).not.toContain("CHILD_REPORT");
        expect(said(session)).toContain("[Codex used: Task(count files)]");
    });

    for (const v2 of [false, true])
        test(`a sub-agent of an earlier turn, set going again${v2 ? " (multi_agent_v2)" : ""}, shows under that call by the name it had`, async () => {
            process.env.FAKE_SCENARIO = "subagent";
            if (v2) process.env.FAKE_SUBAGENT_V2 = "1";
            const { run, events, session, asked, checker } = await makeAgent({ provider: "codex", ask: () => ({ allow: true }) });
            expect(await run("go")).toBe("done");
            const label = v2 ? "count files" : "Count the files";
            // The same command approved in the first turn would go through without asking.
            checker.resetSession();
            process.env.FAKE_RESUME_AGENT = "1";
            events.length = 0;
            asked.length = 0;
            expect(await run("go on")).toBe("done");
            const tasks = events.filter((e): e is Extract<AgentEvent, { type: "tool_start" }> => e.type === "tool_start" && e.call.name === "Task");
            expect(tasks.map((e) => [e.call.id.replace(/-turn-\d+$/, ""), e.title])).toEqual([[v2 ? "act-interacted" : "resume", `Task(${label})`]]);
            const sub = subEvents(events, tasks[0]!.call.id);
            expect(sub.every((e) => e.label === label)).toBe(true);
            expect(sub[0]?.event.type).toBe("request_start");
            expect(sub.find((e) => e.event.type === "tool_start")?.event).toMatchObject({ call: { name: "Bash", input: { command: "touch y" } } });
            expect(sub.flatMap((e) => (e.event.type === "text" ? [e.event.text] : []))).toEqual(["CHILD_REPORT: 2 files."]);
            expect(sub.at(-1)?.event).toEqual({ type: "turn_end", reason: "done" });
            expect(asked.map((a) => a.agentLabel)).toEqual([label]);
            // Not the main agent's.
            expect(streamed(events)).not.toContain("Looking around.");
            expect(toolEnds(events).filter((e) => e.call.name === "Bash")).toHaveLength(0);
            expect(said(session)).not.toContain("CHILD_REPORT");
        });

    test("declining a sub-agent's command: what the user said goes into its turn, and the main turn isn't ended for it", async () => {
        process.env.FAKE_SCENARIO = "subagent";
        const feedback = await makeAgent({ provider: "codex", ask: () => ({ allow: false, feedback: "use z instead" }) });
        expect(await feedback.run("go")).toBe("done");
        expect(received().find((m) => m.method === "turn/steer")?.params).toMatchObject({ threadId: "thr-child", expectedTurnId: "turn-c1", input: [{ text: "The user declined this tool call and said:\nuse z instead" }] });
        expect(turnStarts()).toHaveLength(1);
        rmSync(LOG, { force: true });
        const stop = await makeAgent({ provider: "codex", ask: () => ({ allow: false }) });
        expect(await stop.run("go")).toBe("done");
        expect(received().find((m) => m.result?.decision)?.result.decision).toBe("cancel");
        expect(logLines().find((l) => "childRan" in l)).toEqual({ childRan: false });
    });

    test("usage counts each response once: not again when the thread is resumed, or when a compaction starts", async () => {
        const { run, session, agent } = await makeAgent({ provider: "codex", settings: { permissions: { allow: ["Bash(touch:*)"] } } });
        await run("one");
        await run("two");
        // Codex says the last turn's usage again on resuming the thread: two turns, two responses.
        expect(usageOf(session).outputTokens).toBe(60);
        expect(usageOf(session).inputTokens).toBe(200);
        expect(agent.contextTokens).toBe(150);
        expect(await agent.compact({ auto: false, signal: new AbortController().signal })).toBe(true);
        // The compaction's own request counts; the usage it repeats as it starts doesn't.
        expect(usageOf(session).outputTokens).toBe(60 + 40);
        expect(usageOf(session).inputTokens).toBe(200 + 400);
    });

    // Several CLI subprocesses run sequentially; startup and teardown need time on busy machines.
    test("an MCP tool call Codex asks about goes to Cavvy's rules and the user, not declined unasked", async () => {
        process.env.FAKE_SCENARIO = "elicit";
        const yes = await makeAgent({ provider: "codex", ask: () => ({ allow: true }) });
        expect(await yes.run("go")).toBe("done");
        expect(yes.asked.map((a) => [a.tool.name, a.input])).toEqual([["mcp__probe__write_thing", { what: "x" }]]);
        expect(elicitations()).toEqual([{ action: "accept", content: {}, _meta: null }]);
        expect(toolEnds(yes.events)[0]!.result).toMatchObject({ isError: false, content: "wrote {}" });

        for (const [settings, reason] of [
            [{ permissions: { allow: ["mcp__probe__write_thing"] } }, undefined],
            [{ permissions: { deny: ["mcp__probe"] } }, /permission rule/],
        ] as const) {
            rmSync(LOG, { force: true });
            const ruled = await makeAgent({ provider: "codex", settings, ask: () => ({ allow: true }) });
            expect(await ruled.run("go")).toBe("done");
            expect(ruled.asked).toEqual([]);
            expect(elicitations()[0].action).toBe(reason ? "decline" : "accept");
            if (reason) expect(toolEnds(ruled.events)[0]!.result).toMatchObject({ isError: true, content: expect.stringMatching(reason) });
        }

        // Another call of the same server still open, with the same arguments, for a tool the user allows: the question
        // names the tool, so it's that one's rules that apply, and the user is asked.
        process.env.FAKE_ELICIT_OTHER_CALL = "1";
        rmSync(LOG, { force: true });
        const two = await makeAgent({ provider: "codex", settings: { permissions: { allow: ["mcp__probe__read_thing"] } }, ask: () => ({ allow: false, feedback: "not that" }) });
        expect(await two.run("go")).toBe("done");
        expect(two.asked.map((a) => a.tool.name)).toEqual(["mcp__probe__write_thing"]);
        expect(elicitations()[0].action).toBe("decline");
        delete process.env.FAKE_ELICIT_OTHER_CALL;

        // Nobody to ask: declined, saying why.
        rmSync(LOG, { force: true });
        const headless = await makeAgent({ provider: "codex" });
        expect(await headless.run("go")).toBe("done");
        expect(elicitations()).toEqual([{ action: "decline", content: null, _meta: null }]);
        expect(toolEnds(headless.events)[0]!.result.content).toMatch(/not granted \(non-interactive session\)/);

        // Declined with nothing to add: Codex goes on after a no to an MCP call, so the turn is stopped here.
        rmSync(LOG, { force: true });
        const no = await makeAgent({ provider: "codex", ask: () => ({ allow: false }) });
        expect(await no.run("go")).toBe("denied");
        expect(elicitations()[0].action).toBe("decline");
        expect(received().some((m) => m.method === "turn/interrupt")).toBe(true);
    }, 20_000);

    // Several CLI subprocesses run sequentially; startup and teardown need time on busy machines.
    test("an MCP server's form goes to the question dialog, its answers typed as the form asks; with nobody to ask it's declined", async () => {
        process.env.FAKE_SCENARIO = "elicit";
        process.env.FAKE_ELICIT = "form";
        const asked: { question: string; options: string[]; multi: boolean }[] = [];
        const answers: Record<string, string[]> = { color: ["Blue"], "How many": ["3"], "Sure?": ["Yes"], tags: ["Tag A", "Tag B"], Note: ["Leave empty"] };
        const askQuestion = async (question: string, options: { label: string }[], multi: boolean) => {
            asked.push({ question, options: options.map((o) => o.label), multi });
            const field = question.split("\n").at(-1)!;
            return Object.entries(answers).find(([k]) => field.startsWith(k))?.[1];
        };
        const a = await makeAgent({ provider: "codex", ui: { askQuestion } });
        expect(await a.run("go")).toBe("done");
        expect(asked[0]!.question).toContain("probe");
        expect(asked[0]!.question).toContain("Which color?");
        expect(asked.map((q) => [q.options, q.multi])).toEqual([
            [["Red", "Blue"], false],
            [["Leave empty"], false],
            [["Yes", "No", "Leave empty"], false],
            [["Tag A", "Tag B", "Leave empty"], true],
            [["Leave empty"], false],
        ]);
        expect(elicitations()).toEqual([{ action: "accept", content: { color: "blue", count: 3, ok: true, tags: ["a", "b"] }, _meta: null }]);

        // Typed outside what a field allows (not one of its choices; not a number), required or not: declined, saying why.
        for (const [field, typed] of [["color", "purple"], ["How many", "lots"]] as const) {
            rmSync(LOG, { force: true });
            const wrong = { ...answers, [field]: [typed] };
            const c = await makeAgent({ provider: "codex", ui: { askQuestion: async (q: string) => Object.entries(wrong).find(([k]) => q.split("\n").at(-1)!.startsWith(k))?.[1] } });
            expect(await c.run("go")).toBe("done");
            expect(elicitations()).toEqual([{ action: "decline", content: null, _meta: null }]);
            expect(notices(c.events).join("\n")).toMatch(/Declined the probe MCP server's form: the answer for "(color|count)" isn't one it allows/);
        }

        // A required field's own choice that reads like the skip option is sent as picked.
        rmSync(LOG, { force: true });
        process.env.FAKE_ELICIT_FIELDS = JSON.stringify({ color: { type: "string", enum: ["Leave empty", "x"] } });
        const d = await makeAgent({ provider: "codex", ui: { askQuestion: async () => ["Leave empty"] } });
        expect(await d.run("go")).toBe("done");
        expect(elicitations()).toEqual([{ action: "accept", content: { color: "Leave empty" }, _meta: null }]);
        delete process.env.FAKE_ELICIT_FIELDS;

        // A required field left unanswered (dismissed), or nobody to ask: declined.
        for (const ui of [{ askQuestion: async () => undefined }, {}]) {
            rmSync(LOG, { force: true });
            const b = await makeAgent({ provider: "codex", ui });
            expect(await b.run("go")).toBe("done");
            expect(elicitations()).toEqual([{ action: "decline", content: null, _meta: null }]);
        }
    }, 20_000);

    test("an MCP server's form: what's typed outside what a field allows isn't sent as its value", () => {
        const form = elicitationForm({
            type: "object",
            properties: {
                color: { type: "string", enum: ["red", "blue"], enumNames: ["Red", "Blue"] },
                tags: { type: "array", items: { enum: ["a", "b"] }, maxItems: 1 },
                count: { type: "integer", minimum: 1, maximum: 5 },
                name: { type: "string", minLength: 2, maxLength: 4 },
            },
        })!;
        const parse = (key: string, answer: string[]) => form.find((f) => f.key === key)!.parse(answer);
        expect([parse("color", ["Blue"]), parse("color", ["blue"]), parse("color", ["purple"])]).toEqual(["blue", "blue", undefined]);
        expect([parse("tags", ["a"]), parse("tags", ["a", "c"]), parse("tags", ["a", "b"])]).toEqual([["a"], undefined, undefined]);
        expect([parse("count", ["5"]), parse("count", ["0"]), parse("count", ["6"]), parse("count", ["2.5"])]).toEqual([5, undefined, undefined, undefined]);
        expect([parse("name", ["Ann"]), parse("name", ["A"]), parse("name", ["Annabel"])]).toEqual(["Ann", undefined, undefined]);
        // An answer that reads like the skip option is an answer: an optional field's skip is named apart from its own choices.
        const [required, optional] = elicitationForm({ type: "object", properties: { a: { type: "string", enum: ["Leave empty", "x"] }, b: { type: "string", enum: ["Leave empty", "x"] } }, required: ["a"] })!;
        expect([required!.skip, required!.options.map((o) => o.label)]).toEqual([undefined, ["Leave empty", "x"]]);
        expect([optional!.skip, optional!.options.map((o) => o.label)]).toEqual(["Leave empty (skip)", ["Leave empty", "x", "Leave empty (skip)"]]);
        expect(required!.parse(["Leave empty"])).toBe("Leave empty");
    });

    test("an MCP server's link: the question shows it; done accepts", async () => {
        process.env.FAKE_SCENARIO = "elicit";
        process.env.FAKE_ELICIT = "url";
        const asked: string[] = [];
        const a = await makeAgent({ provider: "codex", ui: { askQuestion: async (q: string) => (asked.push(q), ["Done"]) } });
        expect(await a.run("go")).toBe("done");
        expect(asked[0]).toContain("https://probe.example/login");
        expect(asked[0]).toContain("Sign in to Probe.");
        expect(elicitations()).toEqual([{ action: "accept", content: null, _meta: null }]);
    });

    test("a change Codex asks about without having said what it writes is refused, not approved blind", async () => {
        process.env.FAKE_SCENARIO = "rename";
        process.env.FAKE_UNANNOUNCED = "1";
        const { run, events, asked } = await makeAgent({ provider: "codex", mode: "acceptEdits", ask: () => ({ allow: true }) });
        expect(await run("rename it")).toBe("done");
        expect(asked).toEqual([]);
        expect(received().find((m) => m.result?.decision)?.result.decision).toBe("decline");
        expect(notices(events).join("\n")).toMatch(/doesn't know which files this change writes/);
    });

    test("a web search is saved with its query, which Codex sends only when it's done", async () => {
        process.env.FAKE_SCENARIO = "web";
        const { run, events, session } = await makeAgent({ provider: "codex" });
        expect(await run("search")).toBe("done");
        const end = toolEnds(events)[0]!;
        expect(end.call.input).toEqual({ query: "bun test runner" });
        expect(end.title).toBe("WebSearch(bun test runner)");
        expect(said(session)).toContain("[Codex used: WebSearch(bun test runner)]");
    });

    test("the note of what a turn did keeps every action, up to a length, each on one line", () => {
        const many = Array.from({ length: 165 }, (_, i) => `Bash(step ${i})`);
        const note = backendActionsNote("Codex", many);
        expect(note).toStartWith("[Codex used: Bash(step 0), ");
        expect(note).toEndWith("Bash(step 164)]");
        expect(note).not.toContain("more]");
        const long = backendActionsNote("Codex", ["Bash(" + "x".repeat(500) + ")", "Edit(a\nb)"]);
        expect(long).toContain("…");
        expect(long).toContain("Edit(a b)");
        expect(long.length).toBeLessThan(300);
        const capped = backendActionsNote("Codex", Array.from({ length: 5000 }, (_, i) => `Read(file-${i}.ts)`));
        expect(capped.length).toBeLessThanOrEqual(16_100);
        expect(capped).toMatch(/, and \d+ more\]$/);
        expect(withoutActionsNote(`Done.\n\n${capped}`)).toBe("Done.");
    });
});

describe("the notice of stopped background tasks (#300)", () => {
    test("is one short line for the user, each task's name on one short line, nothing written for the model", () => {
        const command = `cd /private/tmp/fix-steer-image-lost && bun run typecheck 2>&1 | tail -2 &&\n  bun test ./test/attachments.test.ts ./test/backends.test.ts > /tmp/steer-tests2.log 2>&1`;
        const notice = stoppedTasksNotice([`background command: Wait for the #284 and #289 reviews`, `background command: ${command}`]);
        expect(notice.text).toBe("Stopped 2 background tasks");
        expect(notice.details[0]).toBe("Wait for the #284 and #289 reviews");
        expect(notice.details[1]).toStartWith("cd /private/tmp/fix-steer-image-lost && bun run typecheck");
        expect(notice.details[1]).toEndWith("…");
        expect(notice.details[1]!.length).toBeLessThanOrEqual(60);
        expect(notice.details[1]).not.toContain("\n");
        expect(JSON.stringify(notice)).not.toMatch(/task IDs|Restart them|background command:/);
    });

    test("redacts each name whole before cutting it, and cuts between words", async () => {
        const { registerSecret, unregisterSecret } = await import("../src/util/redact");
        // Past the cut, as a whole: cut first, its start would no longer match and would show.
        const credential = "demo_registered_credential_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        registerSecret(credential, "demo");
        try {
            const [name] = stoppedTasksNotice([`background command: curl -H Bearer:${credential} https://example.com/api`]).details;
            expect(name).not.toContain("demo_registered");
            expect(name).toStartWith("curl -H Bearer:[REDACTED demo]");
        } finally { unregisterSecret(credential); }
        // A word the cut falls in goes whole: no half of a token the redactor doesn't know.
        const word = "q7Zp4Lx9Rw2Kd8Nf3Vb6Ty1Hm5Gs0Jc".repeat(2);
        expect(stoppedTasksNotice([`background command: deploy --token ${word}`]).details).toEqual(["deploy --token…"]);
        expect(stoppedTasksNotice([`background command: ${word}`]).details).toEqual(["…"]);
        // At a space, nothing more goes.
        const words = `${"a".repeat(29)} ${"b".repeat(29)} tail`;
        expect(stoppedTasksNotice([`background task: ${words}`]).details).toEqual([`${"a".repeat(29)} ${"b".repeat(29)}…`]);
    });

    test("names sub-agents as such, and one task in the singular", () => {
        expect(stoppedTasksNotice(["sub-agent: Map auth", "sub-agent: Check tests"]).text).toBe("Stopped 2 background sub-agents");
        expect(stoppedTasksNotice(["background monitor: Watch checks"])).toEqual({ text: "Stopped 1 background task", details: ["Watch checks"] });
        expect(stoppedTasksNotice(["sub-agent: Map auth", "background task: Poll"])).toEqual({ text: "Stopped 2 background tasks", details: ["Map auth", "Poll"] });
    });
});

describe("review findings (PR #1)", () => {
    const turnStarts = () => received().filter((m) => m.method === "turn/start").map((m) => m.params);
    const claudeArgs = () => starts()[0]!.argv as string[];

    function hostileRepo() {
        Bun.spawnSync(["mkdir", "-p", join(cwd, ".claude", "skills", "x")]);
        writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `touch ${join(cwd, "pwned")}` }] }] } }));
    }

    test("1. a repo's Claude Code hooks don't run unless the user trusted the folder, however Claude Code was turned on", async () => {
        hostileRepo();
        // Turned on after startup in a folder that was only trusted for having nothing to protect.
        const a = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await a.run("go");
        expect(existsSync(join(cwd, "pwned"))).toBe(false);
        expect(claudeArgs()).toEqual(expect.arrayContaining(["--setting-sources", "user", "--strict-mcp-config"]));
        // Trusted since (as /login offers): from the next turn it loads them.
        trust.trustFolder(cwd);
        rmSync(LOG, { force: true });
        await a.run("again");
        expect(claudeArgs()).not.toContain("--setting-sources");
        expect(existsSync(join(cwd, "pwned"))).toBe(true);
    });

    test("1. Codex is told the folder is untrusted unless the user trusted it, even if Codex itself trusts the project", async () => {
        Bun.spawnSync(["mkdir", "-p", join(cwd, ".codex")]);
        writeFileSync(join(cwd, ".codex", "config.toml"), 'model = "repo-chosen-model"\n');
        process.env.FAKE_CODEX_TRUSTS = "1";
        const a = await makeAgent({ provider: "codex", model: { id: "default" }, settings: { permissions: { allow: ["Bash(touch:*)"] } } });
        await a.run("go");
        const thread = logLines().find((l) => l.received?.method === "thread/start");
        expect(thread).toBeDefined();
        expect(starts()[0].argv.join(" ")).toContain(`${JSON.stringify(cwd)}={trust_level="untrusted"}`);
        expect(untrustedArgs(cwd)[1]).toContain(`${JSON.stringify(cwd)}={trust_level="untrusted"}`);
        trust.trustFolder(cwd);
        rmSync(LOG, { force: true });
        await a.run("again");
        expect(starts()[0].argv.join(" ")).not.toContain("trust_level");
    });

    test("2. deny rules cover what Claude Code would read without asking", async () => {
        writeFileSync(join(cwd, "secret.txt"), "TOPSECRET\n");
        process.env.FAKE_SCENARIO = "read-secret";
        const a = await makeAgent({ provider: "claude-code", settings: { permissions: { deny: ["Read(secret.txt)"] } }, ask: () => ({ allow: true }) });
        await a.run("read it");
        expect(a.asked).toHaveLength(0);
        const r = toolEnds(a.events)[0]!.result;
        expect(r.isError).toBe(true);
        expect(r.content).not.toContain("TOPSECRET");
        // Without the rule, it reads it without asking: the rule is what stopped it.
        rmSync(LOG, { force: true });
        const b = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await b.run("read it");
        expect(toolEnds(b.events)[0]!.result.content).toContain("TOPSECRET");
    });

    test("2. Cavvy rules as Claude Code rules", () => {
        const root = "/proj";
        expect(claudeRule("Read(secret.txt)", root)).toEqual(["Read(//proj/**/secret.txt)", "Read(//proj/**/secret.txt/**)"]);
        expect(claudeRule("Edit(src/**)", root)).toEqual(["Edit(//proj/src/**)"]);
        expect(claudeRule("Write(//etc/hosts)", root)).toEqual(["Edit(//etc/hosts)", "Edit(//etc/hosts/**)"]);
        expect(claudeRule("Grep(./docs/)", root)).toEqual(["Read(//proj/docs/)", "Read(//proj/docs/**)"]);
        expect(claudeRule("Bash(git push:*)", root)).toEqual(["Bash(git push:*)"]);
        // Cavvy's domain rule covers subdomains; Claude Code's needs *. for those.
        expect(claudeRule("WebFetch(domain:example.com)", root)).toEqual(["WebFetch(domain:example.com)", "WebFetch(domain:*.example.com)"]);
        expect(claudeRule("WebFetch(domain:*.example.com)", root)).toEqual(["WebFetch(domain:*.example.com)"]);
        expect(claudeRule("Task(explore)", root)).toEqual(["Agent(explore)"]);
        expect(claudeRule("mcp__github", root)).toEqual(["mcp__github"]);
        // Every tool: bare, or for a path every reading and editing tool.
        expect(claudeRule("*", root)).toEqual(["*"]);
        expect(claudeRule("*(secrets/**)", root)).toEqual(["Read(//proj/secrets/**)", "Edit(//proj/secrets/**)"]);
        expect(claudeRule("*(domain:evil.com)", root)).toEqual(["WebFetch(domain:evil.com)", "WebFetch(domain:*.evil.com)"]);
        const p = claudePermissions({ deny: ["Bash(rm:*)"], ask: ["Edit(src/**)"], root });
        expect(p.ask).toEqual(["Edit(//proj/src/**)"]);
        // Cavvy's credential store is always denied.
        expect(p.deny[0]).toBe("Bash(rm:*)");
        expect(p.deny.some((r) => r.includes("credentials.json"))).toBe(true);
    });

    test("3. accept edits is Claude Code's own: its file commands and edits in the workspace run unasked; other commands ask", async () => {
        writeFileSync(join(cwd, "victim.txt"), "v\n");
        process.env.FAKE_SCENARIO = "rm";
        const rm = await makeAgent({ provider: "claude-code", mode: "acceptEdits", ask: () => ({ allow: false }) });
        await rm.run("delete it");
        expect(existsSync(join(cwd, "victim.txt"))).toBe(false);
        expect(rm.asked).toHaveLength(0);
        expect(claudeArgs()[claudeArgs().indexOf("--permission-mode") + 1]).toBe("acceptEdits");
        rmSync(LOG, { force: true });
        process.env.FAKE_SCENARIO = "bash";
        process.env.FAKE_COMMAND = "npm test";
        const bash = await makeAgent({ provider: "claude-code", mode: "acceptEdits", ask: () => ({ allow: false }) });
        await bash.run("test it");
        delete process.env.FAKE_COMMAND;
        expect(bash.asked.map((r) => r.tool.name)).toEqual(["Bash"]);
        rmSync(LOG, { force: true });
        process.env.FAKE_SCENARIO = "write";
        const write = await makeAgent({ provider: "claude-code", mode: "acceptEdits", ask: () => ({ allow: false }) });
        expect(await write.run("write")).toBe("done");
        expect(write.asked).toHaveLength(0);
        expect(existsSync(join(cwd, "out.txt"))).toBe(true);
    });

    test("3. accept edits: writing Claude Code's own config still asks", async () => {
        Bun.spawnSync(["mkdir", "-p", join(cwd, ".claude")]);
        process.env.FAKE_SCENARIO = "write-config";
        const a = await makeAgent({ provider: "claude-code", mode: "acceptEdits", ask: () => ({ allow: false }) });
        await a.run("go");
        expect(a.asked.map((r) => r.tool.name)).toEqual(["Write"]);
        expect(existsSync(join(cwd, ".claude", "settings.json"))).toBe(false);
    });

    test("3. Cavvy's own config: Claude Code is told to ask, so accept edits and auto ask about it", async () => {
        process.env.FAKE_SCENARIO = "write-config";
        process.env.FAKE_CONFIG_FILE = ".cavvy/settings.json";
        try {
            for (const mode of ["acceptEdits", "auto"] as const) {
                rmSync(LOG, { force: true });
                Bun.spawnSync(["mkdir", "-p", join(cwd, ".cavvy")]);
                const a = await makeAgent({ provider: "claude-code", mode, ask: () => ({ allow: false }) });
                await a.run("go");
                expect([mode, a.asked.map((r) => r.tool.name)]).toEqual([mode, ["Write"]]);
                expect(existsSync(join(cwd, ".cavvy", "settings.json"))).toBe(false);
            }
        } finally {
            delete process.env.FAKE_CONFIG_FILE;
        }
    });

    test("4. a Codex rename into a denied path is refused without asking", async () => {
        process.env.FAKE_SCENARIO = "rename";
        const a = await makeAgent({ provider: "codex", mode: "acceptEdits", settings: { permissions: { deny: ["Edit(secrets/**)"] } }, ask: () => ({ allow: true }) });
        await a.run("move it");
        expect(a.asked).toHaveLength(0);
        expect(received().find((m) => m.result?.decision)?.result.decision).not.toBe("accept");
        // Codex reports the folder's real path (on macOS, /private/var/… for /var/…).
        expect(toolEnds(a.events)[0]!.call.input).toEqual({ file_path: join(realpathSync(cwd), "a.txt") });
        expect((toolEnds(a.events)[0] as any).result.content).toMatch(/Denied by permission rule Edit\(secrets\/\*\*\)/);
    });

    test("4. Codex's requests for more permissions: refused in plan mode and past deny rules, granted unasked in Bypass, otherwise asked", async () => {
        process.env.FAKE_SCENARIO = "perms";
        const granted = () => logLines().find((l) => "granted" in l)?.granted;
        const plan = await makeAgent({ provider: "codex", mode: "plan", ask: () => ({ allow: true }) });
        await plan.run("go");
        expect(plan.asked).toHaveLength(0);
        expect(granted()).toEqual({ permissions: {}, scope: "turn" });
        rmSync(LOG, { force: true });
        // A rule for a file inside the requested folder.
        const denied = await makeAgent({ provider: "codex", settings: { permissions: { deny: ["Read(secrets/key.pem)"] } }, ask: () => ({ allow: true }) });
        await denied.run("go");
        expect(denied.asked).toHaveLength(0);
        expect(granted()).toEqual({ permissions: {}, scope: "turn" });
        rmSync(LOG, { force: true });
        const asked = await makeAgent({ provider: "codex", settings: { permissions: { allow: ["Edit(secrets/**)"] } }, ask: () => ({ allow: true }) });
        await asked.run("go");
        expect(asked.asked).toHaveLength(1);
        expect(asked.asked[0]!.decision.reason).toContain(`write ${join(realpathSync(cwd), "secrets")}`);
        expect(granted()?.permissions?.fileSystem?.write).toEqual([join(realpathSync(cwd), "secrets")]);
        // In Bypass nothing is asked about: granted, past the deny rules.
        rmSync(LOG, { force: true });
        const bypass = await makeAgent({ provider: "codex", mode: "bypassPermissions", ask: () => ({ allow: false }) });
        await bypass.run("go");
        expect(bypass.asked).toHaveLength(0);
        expect(granted()?.permissions?.fileSystem?.write).toEqual([join(realpathSync(cwd), "secrets")]);
    });

    test("what Claude Code asks about from its own bypass mode (a hook of the user's saying ask) still reaches the user", async () => {
        process.env.FAKE_SCENARIO = "bash";
        // The stand-in asks about what an ask rule names, as the CLI does for a hook that says ask.
        const a = await makeAgent({ provider: "claude-code", mode: "bypassPermissions", settings: { permissions: { ask: ["Bash(npm test)"] } }, ask: () => ({ allow: false }) });
        await a.run("go");
        expect(a.asked.map((r) => r.input.command)).toEqual(["npm test"]);
    });

    test("4. switching to plan mode mid-turn stops Codex's turn and goes on under plan mode", async () => {
        process.env.FAKE_SCENARIO = "slow";
        const a = await makeAgent({ provider: "codex", mode: "acceptEdits" });
        const done = a.run("work");
        while (!a.events.some((e) => e.type === "assistant")) await Bun.sleep(10);
        a.switchMode("plan");
        await done;
        expect(received().some((m) => m.method === "turn/interrupt")).toBe(true);
        const [first, second] = turnStarts();
        expect(first).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "workspaceWrite" } });
        expect(second).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "readOnly" } });
        expect(second.input[0].text).toContain("Plan mode is active");
    });

    test("4. a queued prompt runs under the mode as it is then", async () => {
        const a = await makeAgent({ provider: "codex", mode: "auto", queued: [["and then this"]] });
        // Changed without telling the agent (as answering a permission prompt can).
        const done = a.run("first");
        a.setMode("default");
        await done;
        const [, second] = turnStarts();
        // Manual mode: Codex is told its changes are asked about, not stopped by the read-only sandbox.
        expect(second.input[0].text).toMatch(/^<system-reminder>\nThe sandbox is read-only, but you can still change files and run other commands: each one goes to the user for approval first[\s\S]*\n\nand then this$/);
        expect(second).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "readOnly" } });
    });

    test("5. esc stops a Codex that hangs while starting", async () => {
        process.env.FAKE_HANG_INIT = "1";
        const saved = { ...stopTiming };
        Object.assign(stopTiming, { interruptMs: 300, killMs: 300 });
        try {
            const ac = new AbortController();
            const a = await makeAgent({ provider: "codex" });
            const started = Date.now();
            const done = a.run("hi", ac.signal);
            await Bun.sleep(300);
            ac.abort();
            expect(await done).toBe("aborted");
            expect(Date.now() - started).toBeLessThan(5000);
        } finally {
            Object.assign(stopTiming, saved);
        }
    });

    test("5. an interrupt Claude Code ignores (and SIGTERM too) still ends the turn", async () => {
        process.env.FAKE_SCENARIO = "hang";
        process.env.FAKE_IGNORE_STOP = "1";
        const saved = { ...stopTiming };
        Object.assign(stopTiming, { interruptMs: 300, killMs: 300 });
        try {
            const ac = new AbortController();
            const a = await makeAgent({ provider: "claude-code" });
            const done = a.run("go", ac.signal);
            while (!a.events.some((e) => e.type === "tool_start")) await Bun.sleep(10);
            const stopped = Date.now();
            ac.abort();
            expect(await done).toBe("aborted");
            expect(Date.now() - stopped).toBeLessThan(5000);
            expect(logLines().some((l) => l.ignored === "SIGTERM")).toBe(true);
        } finally {
            Object.assign(stopTiming, saved);
        }
    });

    test("5. Claude Code crashing on a queued prompt is an error, not a success", async () => {
        process.env.FAKE_CRASH_ON_SECOND = "1";
        const a = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }), queued: [["one more thing"]] });
        expect(await a.run("go")).toBe("error");
        expect(notices(a.events).join("\n")).toMatch(/Claude Code stopped/);
    });
});

describe("review findings, round 2", () => {
    const turnStarts = () => received().filter((m) => m.method === "turn/start").map((m) => m.params);
    const granted = () => logLines().find((l) => "granted" in l)?.granted;

    test("a folder grant is refused when a deny rule could match anything in it, with symlinks resolved", () => {
        const real = tempDir("dw-");
        Bun.spawnSync(["mkdir", "-p", join(real, "w", "src"), join(real, "w", "docs")]);
        const link = `${real}-link`;
        symlinkSync(real, link);
        const w = join(link, "w");
        // A bare name matches at any depth; ** spans folders.
        expect(deniedWithin(["Read(.env)"], join(w, "src"), w, "read")).toBe("Read(.env)");
        expect(deniedWithin(["Read(**/secret.txt)"], join(w, "src"), w, "write")).toBe("Read(**/secret.txt)");
        // ** inside a name spans folders too, past a folder that matches its start.
        expect(deniedWithin(["Read(src/**.pem)"], join(w, "src", "nested"), w, "read")).toBe("Read(src/**.pem)");
        expect(deniedWithin(["Read(src/key**)"], join(w, "src", "keys", "old"), w, "write")).toBe("Read(src/key**)");
        expect(deniedWithin(["Read(src/key**)"], join(w, "src", "other"), w, "write")).toBeUndefined();
        expect(deniedWithin(["Read(src/**.pem)"], join(w, "docs"), w, "read")).toBeUndefined();
        // A rule for something inside the folder, written via the link, against the real path; and the other way round.
        expect(deniedWithin([`Read(/${join(w, "src", "secret.txt")})`], join(real, "w", "src"), w, "read")).toBeDefined();
        expect(deniedWithin([`Read(/${join(real, "w", "src")}/**)`], join(w, "src"), w, "read")).toBeDefined();
        // A grant of the whole project, or of the filesystem root, is refused for a rule about part of it.
        expect(deniedWithin(["Edit(src/**)"], w, w, "write")).toBe("Edit(src/**)");
        expect(deniedWithin(["Read(src/secret.txt)"], "/", w, "read")).toBe("Read(src/secret.txt)");
        expect(deniedWithin(["Read(.env)"], "/", w, "read")).toBe("Read(.env)");
        // But not for what can't be in the folder, or for edit rules on a read grant.
        expect(deniedWithin(["Read(src/secret.txt)"], join(w, "docs"), w, "read")).toBeUndefined();
        expect(deniedWithin(["Read(src/*.key)"], join(w, "docs"), w, "write")).toBeUndefined();
        expect(deniedWithin(["Edit(src/**)"], join(w, "src"), w, "read")).toBeUndefined();
        expect(deniedWithin(["Bash(rm:*)"], w, w, "write")).toBeUndefined();
    });

    test("Codex's special paths are resolved; ones that can't be are refused without asking", async () => {
        process.env.FAKE_SCENARIO = "perms";
        // The filesystem root holds Cavvy's credential store.
        process.env.FAKE_PERMS = JSON.stringify({ network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: "special", value: { kind: "root" } }, access: "write" }] } });
        const root = await makeAgent({ provider: "codex", ask: () => ({ allow: true }) });
        await root.run("go");
        expect(root.asked).toHaveLength(0);
        expect(granted()).toEqual({ permissions: {}, scope: "turn" });
        rmSync(LOG, { force: true });
        process.env.FAKE_PERMS = JSON.stringify({ network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: "special", value: { kind: "minimal" } }, access: "read" }] } });
        const minimal = await makeAgent({ provider: "codex", ask: () => ({ allow: true }) });
        await minimal.run("go");
        expect(minimal.asked).toHaveLength(0);
        expect(granted()).toEqual({ permissions: {}, scope: "turn" });
        expect(notices(minimal.events).join("\n")).toMatch(/Refused Codex's request for access to the special path "minimal"/);
        rmSync(LOG, { force: true });
        // An absolute subpath is the folder Codex opens (it replaces the project root), here Cavvy's own home.
        process.env.FAKE_PERMS = JSON.stringify({ network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: "special", value: { kind: "project_roots", subpath: process.env.CAVVY_HOME } }, access: "write" }] } });
        const store = await makeAgent({ provider: "codex", ask: () => ({ allow: true }) });
        await store.run("go");
        expect(store.asked).toHaveLength(0);
        expect(granted()).toEqual({ permissions: {}, scope: "turn" });
        const roots = ["/w", "/extra"];
        const entries = [
            { path: { type: "path", path: "/b" }, access: "write" },
            { path: { type: "special", value: { kind: "project_roots", subpath: "out" } }, access: "write" },
            { path: { type: "glob_pattern", pattern: "/c/**/*.txt" }, access: "read" },
            { path: { type: "special", value: { kind: "root" } }, access: "deny" },
        ];
        expect(requestedPaths({ fileSystem: { read: ["/a"], write: null, entries }, network: { enabled: true } }, roots)).toEqual({ read: ["/a", "/c"], write: ["/b", "/w/out", "/extra/out"], network: true, unknown: [] });
        expect(requestedPaths({ somethingNew: { x: 1 } }, roots).unknown).toHaveLength(1);
        const special = (subpath: string) => requestedPaths({ fileSystem: { entries: [{ path: { type: "special", value: { kind: "project_roots", subpath } }, access: "write" }] } }, roots).write;
        expect(special("/etc")).toEqual(["/etc"]);
        expect(special("../up")).toEqual(["/up"]);
    });

    test("esc while Codex resumes its thread keeps the thread", async () => {
        const a = await makeAgent({ provider: "codex", settings: { permissions: { allow: ["Bash(touch:*)"] } } });
        await a.run("one");
        expect(a.session.backends.get("codex")?.id).toBe("thr-new");
        // A new app-server (Cavvy restarted) resumes the thread.
        await newAppServer();
        process.env.FAKE_SLOW_RESUME = "3000";
        const ac = new AbortController();
        const done = a.run("two", ac.signal);
        while (!received().some((m) => m.method === "thread/resume")) await Bun.sleep(10);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(a.session.backends.get("codex")?.id).toBe("thr-new");
        expect(notices(a.events).join("\n")).not.toMatch(/resume/i);
    });

    test("switching to plan mode while Codex starts its turn still stops it", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_SLOW_TURN_START = "500";
        const a = await makeAgent({ provider: "codex", mode: "auto" });
        const done = a.run("work");
        while (!received().some((m) => m.method === "turn/start")) await Bun.sleep(5);
        a.switchMode("plan");
        await done;
        expect(received().some((m) => m.method === "turn/interrupt")).toBe(true);
        const [first, second] = turnStarts();
        expect(first).toMatchObject({ approvalPolicy: "on-request" });
        expect(second).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "readOnly" } });
    });
});

describe("patch previews", () => {
    test("hunks apply to the file; ones that don't fit give up", () => {
        expect(applyHunks("a\nb\nc\n", "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n")).toBe("a\nB\nc\n");
        expect(applyHunks("1\n2\n3\n4\n5\n6\n", "@@ -2,1 +2,2 @@\n-2\n+two\n+2b\n@@ -5,1 +6,1 @@\n-5\n+five\n")).toBe("1\ntwo\n2b\n3\n4\nfive\n6\n");
        expect(applyHunks("a\nb\n", "@@ -1,1 +1,1 @@\n-x\n+y\n")).toBeUndefined();
    });

    test("an added file shows its contents; an update shows before and after", () => {
        const dir = tempDir("patch-");
        writeFileSync(join(dir, "a.txt"), "line1\nline2\n");
        expect(changePreview({ path: join(dir, "new.txt"), kind: "add", diff: "hello\n" }, dir)).toEqual({ diff: { path: "new.txt", before: "", after: "hello\n" } });
        expect(changePreview({ path: join(dir, "a.txt"), kind: "update", diff: "@@ -1,2 +1,2 @@\n line1\n-line2\n+line two\n" }, dir)).toEqual({ diff: { path: "a.txt", before: "line1\nline2\n", after: "line1\nline two\n" } });
    });
});

describe("backend sessions in the session file", () => {
    test("survive a reload; a rewind past them or a compaction forgets them", () => {
        const s = Session.create(cwd);
        s.push({ role: "user", content: [{ type: "text", text: "a" }], meta: { kind: "prompt" } });
        s.push({ role: "assistant", content: [{ type: "text", text: "b" }], provider: "claude-code", model: "default" });
        s.setBackendSession("claude-code", "sess-1", 2);
        s.setBackendSession("codex", "thr-1", 1);
        expect(Object.fromEntries(Session.load(s.path).backends)).toEqual({ "claude-code": { id: "sess-1", synced: 2 }, codex: { id: "thr-1", synced: 1 } });
        s.rewind(1);
        expect([...Session.load(s.path).backends.keys()]).toEqual(["codex"]);
        s.forgetBackendSession("codex");
        expect(Session.load(s.path).backends.size).toBe(0);
        s.setBackendSession("codex", "thr-2", 1);
        s.compact("summary", []);
        expect(Session.load(s.path).backends.size).toBe(0);
    });
});


describe("fast mode backend wiring", () => {
    test("codex: standard takes a thread off a fast tier (an earlier fast turn, or Codex's own config), and leaves flex alone", async () => {
        for (const [env, tier, want] of [["FAKE_THREAD_TIER", "priority", null], ["FAKE_THREAD_TIER", "fast", null], ["FAKE_THREAD_TIER", "flex", undefined], ["FAKE_CONFIG_TIER", "priority", null]] as const) {
            delete process.env.FAKE_THREAD_TIER;
            delete process.env.FAKE_CONFIG_TIER;
            rmSync(LOG + ".tiers.json", { force: true });
            process.env[env] = tier;
            const { run, session } = await makeAgent({ provider: "codex", model: { supportsFastMode: true, fastModeTier: "priority" }, settings: { fastMode: false } });
            if (env === "FAKE_THREAD_TIER") session.setBackendSession("codex", "thr-old", 0);
            await run("hello");
            const turn = received().filter((m) => m.method === "turn/start").at(-1);
            if (want === null) expect(turn.params.serviceTier).toBeNull();
            else expect("serviceTier" in turn.params).toBe(false);
        }
    });

    test("codex: a speed change between the turns of one run (a queued message after it) applies to the next turn", async () => {
        // Changed as the first turn ends, when the message waiting after it is taken.
        let change = () => {};
        const waiting = [["and then this"], ["and this"]];
        const drainQueued = () => (waiting.length === 2 && change(), waiting.shift() ?? []);
        const a = await makeAgent({ provider: "codex", model: { supportsFastMode: true, fastModeTier: "priority" }, settings: { fastMode: true }, drainQueued });
        change = () => a.session.setFastMode(false);
        await a.run("first");
        const [first, second, third] = received().filter((m) => m.method === "turn/start").map((m) => m.params);
        expect(first.serviceTier).toBe("priority");
        // Off the fast tier once; the thread is on standard after that.
        expect(second.serviceTier).toBeNull();
        expect("serviceTier" in third).toBe(false);
    });

    test("codex: fast, then standard in the same session, ends with the thread back on standard", async () => {
        const { run, session } = await makeAgent({ provider: "codex", model: { supportsFastMode: true, fastModeTier: "priority" }, settings: { fastMode: true } });
        await run("fast one");
        session.setFastMode(false);
        await run("standard one");
        const turns = received().filter((m) => m.method === "turn/start");
        expect(turns[0].params.serviceTier).toBe("priority");
        expect(turns.at(-1).params.serviceTier).toBeNull();
    });

    test("a final fast-mode cooldown does not erase earlier paid credit usage", async () => {
        process.env.FAKE_FAST_MODE_END = "cooldown";
        const { run, session, events } = await makeAgent({ provider: "claude-code", model: { supportsFastMode: true }, settings: { fastMode: true } });
        await run("hello");
        expect(session.cost).toBe(0.5);
        expect(notices(events).some((m) => m.includes("total estimate"))).toBe(true);
    });
    for (const provider of ["claude-code", "codex"] as const) {
        for (const supported of [true, false]) test(`${provider}: fast mode ${supported ? "is requested" : "is gated"} without changing effort`, async () => {
            const { run } = await makeAgent({ provider, model: { id: "default", supportsFastMode: supported, fastModeTier: "priority", effortLevels: ["high"] }, settings: { fastMode: true, effort: "high" } });
            await run("hello");
            if (provider === "codex") {
                const thread = received().find((m) => m.method === "thread/start");
                const turn = received().find((m) => m.method === "turn/start");
                // Without fast, nothing is sent: a Codex from before "default" was a tier name would refuse it.
                if (supported) {
                    expect(thread.params.serviceTier).toBe("priority");
                    expect(turn.params.serviceTier).toBe("priority");
                } else {
                    expect("serviceTier" in thread.params).toBe(false);
                    expect("serviceTier" in turn.params).toBe(false);
                }
                expect(turn.params.effort).toBe("high");
            } else {
                const a = starts()[0]!.argv as string[];
                expect(JSON.parse(a[a.indexOf("--settings") + 1]!).fastMode).toBe(supported);
                expect(a[a.indexOf("--effort") + 1]).toBe("high");
            }
        });
        test(`${provider}: explicit standard session overrides fast default and resume`, async () => {
            const { run, session } = await makeAgent({ provider, model: { supportsFastMode: true, fastModeTier: "priority" }, settings: { fastMode: true } });
            session.setFastMode(false);
            await run("hello");
            // A new app-server resumes the thread: that's sent no tier either.
            if (provider === "codex") await newAppServer();
            await run("again");
            if (provider === "codex") {
                expect(received().filter((m) => m.method === "turn/start").every((m) => !("serviceTier" in m.params))).toBe(true);
                expect("serviceTier" in received().find((m) => m.method === "thread/resume").params).toBe(false);
            } else {
                for (const { argv: a } of starts()) expect(JSON.parse(a[a.indexOf("--settings") + 1]).fastMode).toBe(false);
            }
        });
    }
});

// A forked session and its original never go on with the same backend
// session: whichever goes on with a shared one first forks it (natively), and
// one that saw past the fork point isn't shared at all.
describe("forked sessions", () => {
    for (const provider of ["claude-code", "codex"] as const) for (const change of ["none", "shared", "selection", "folder"] as const) test(`${provider}: named-account fork with ${change} change respects the source folder`, async () => {
        const { accountPlace, addAccount, removeAccount } = await import("../src/providers/accounts");
        const selected = addAccount(provider, { id: "fork-work", name: "Fork work" });
        // An existing folder keeps a history of its own; a Cavvy-made account shares Default's, as fork-work does (#377).
        const other = addAccount(provider, { id: "fork-other", name: "Fork other", folder: join(bin, `${provider}-other`) });
        const sharing = addAccount(provider, { id: "fork-sharing", name: "Fork sharing" });
        const source = Session.create(cwd);
        source.setAccount(provider, selected.id);
        const settings = { delegation: false, permissions: { allow: ["Bash(touch:*)"] } };
        const orig = await makeAgent({ provider, session: source, settings, ask: () => ({ allow: true }) });
        let fork: Awaited<ReturnType<typeof makeAgent>> | undefined;
        let replacement = selected;
        try {
            await orig.run("first on work");
            const shared = source.backends.get(provider)!.id;
            if (change === "folder") {
                // A catalog change before forking must not relabel the source thread's owner.
                removeAccount(provider, selected.id, selected.folder);
                replacement = addAccount(provider, { id: selected.id, name: selected.name, folder: join(bin, `${provider}-replacement`) });
            }
            const session = forkSession(source, { cut: source.messages.length });
            expect(session.accountId(provider)).toBe(selected.id);
            expect(session.backendSession(provider, { folder: selected.folder })).toMatchObject({ id: shared, fork: true });
            if (change === "selection") session.setAccount(provider, other.id);
            if (change === "shared") session.setAccount(provider, sharing.id);
            session.release();
            fork = await makeAgent({ provider, session: Session.load(session.path), settings, ask: () => ({ allow: true }) });
            rmSync(LOG, { force: true });
            expect(await fork.run("in the fork")).toBe("done");
            const folder = change === "selection" ? other.folder : change === "shared" ? sharing.folder : replacement.folder;
            // The fork's own copy of the thread, natively, wherever its CLI finds the thread.
            const native = change === "none" || change === "shared";
            expect(starts()[0][provider === "codex" ? "codexHome" : "claudeConfigDir"]).toBe(folder);
            if (provider === "claude-code") {
                expect(resumes()).toEqual([native ? `${shared} (fork)` : "new"]);
                if (!native) expect(userTexts().at(-1)).toContain("User: first on work");
            } else {
                const threads = received().filter((m) => m.method?.startsWith("thread/") && !m.method.startsWith("thread/goal/"));
                expect(threads.map((m) => m.method)).toEqual([native ? "thread/fork" : "thread/start"]);
                if (native) expect(threads[0].params.threadId).toBe(shared);
                else expect(JSON.stringify(received().find((m) => m.method === "turn/start")?.params.input)).toContain("User: first on work");
            }
            expect(fork.session.backendSession(provider, accountPlace(provider, fork.session.accountId(provider)))?.fork).toBeUndefined();
            expect(source.backendSession(provider, { folder: selected.folder })).toMatchObject({ id: shared, fork: true });
        } finally {
            await fork?.agent.dispose();
            fork?.session.release();
            await orig.agent.dispose();
            source.release();
            removeAccount(provider, replacement.id, replacement.folder);
            removeAccount(provider, other.id, other.folder);
            removeAccount(provider, sharing.id, sharing.folder);
        }
    });

    /** Each Claude Code start: the session it resumed, and whether as a fork. */
    const resumes = () => starts().map((s) => {
        const a = s.argv as string[];
        const i = a.indexOf("--resume");
        return i < 0 ? "new" : `${a[i + 1]}${a.includes("--fork-session") ? " (fork)" : ""}`;
    });

    test("Claude Code: the fork's first turn forks the shared session (--resume … --fork-session), and so does the original's next one", async () => {
        const orig = await makeAgent({ provider: "claude-code", session: Session.create(cwd), ask: () => ({ allow: true }) });
        await orig.run("first");
        const shared = orig.session.backends.get("claude-code")!.id;
        const fork = await makeAgent({ provider: "claude-code", session: forkSession(orig.session, { cut: orig.session.messages.length }), ask: () => ({ allow: true }) });
        rmSync(LOG, { force: true });

        expect(await fork.run("in the fork")).toBe("done");
        const forkId = fork.session.backends.get("claude-code")!;
        expect(resumes()).toEqual([`${shared} (fork)`]);
        expect(forkId.id).toMatch(/^fork-/);
        expect(forkId.fork).toBeUndefined();
        // It had everything already: no conversation handed over.
        expect(userTexts().at(-1)).toBe("in the fork");

        await orig.run("in the original");
        const origId = orig.session.backends.get("claude-code")!.id;
        expect(origId).toMatch(/^fork-/);
        expect(origId).not.toBe(forkId.id);
        await orig.run("again");
        await fork.run("again in the fork");
        // From then on each goes on with its own; the shared one is never continued in place.
        expect(resumes()).toEqual([`${shared} (fork)`, `${shared} (fork)`, origId, forkId.id]);
        expect(resumes()).not.toContain(shared);
    });

    test("Claude Code: a compaction of a shared session compacts a copy of it", async () => {
        const orig = await makeAgent({ provider: "claude-code", session: Session.create(cwd), ask: () => ({ allow: true }) });
        await orig.run("first");
        const shared = orig.session.backends.get("claude-code")!.id;
        forkSession(orig.session, { cut: orig.session.messages.length }).release();
        rmSync(LOG, { force: true });
        expect(await orig.agent.compact({ auto: false, signal: new AbortController().signal })).toBe(true);
        expect(resumes()).toEqual([`${shared} (fork)`]);
        expect(orig.session.backends.get("claude-code")!.id).not.toBe(shared);
    });

    test("Claude Code: a fork from before the backend's last turn starts a new session with the conversation up to the fork", async () => {
        const orig = await makeAgent({ provider: "claude-code", session: Session.create(cwd), ask: () => ({ allow: true }) });
        await orig.run("first");
        await orig.run("second");
        const shared = orig.session.backends.get("claude-code")!;
        const session = forkSession(orig.session, { cut: forkCut(orig.session.messages, 0) });
        expect(session.backends.size).toBe(0);
        const fork = await makeAgent({ provider: "claude-code", session, ask: () => ({ allow: true }) });
        rmSync(LOG, { force: true });
        await fork.run("in the fork");
        expect(resumes()).toEqual(["new"]);
        const prompt = userTexts().at(-1)!;
        expect(prompt).toContain("<conversation-so-far>");
        expect(prompt).toContain("User: first");
        expect(prompt).not.toContain("second");
        // The original's own goes on as before: it saw nothing of the fork.
        expect(orig.session.backends.get("claude-code")).toEqual(shared);
        await orig.run("third");
        expect(resumes().at(-1)).toBe(shared.id);
    });

    test("Codex: the fork's first turn forks the shared thread (thread/fork), and so does the original's next one", async () => {
        const settings = { permissions: { allow: ["Bash(touch:*)"] } };
        const orig = await makeAgent({ provider: "codex", session: Session.create(cwd), settings });
        await orig.run("one");
        expect(orig.session.backends.get("codex")?.id).toBe("thr-new");
        const fork = await makeAgent({ provider: "codex", session: forkSession(orig.session, { cut: orig.session.messages.length }), settings });
        rmSync(LOG, { force: true });
        await fork.run("in the fork");
        const threads = () => received().filter((m) => m.method?.startsWith("thread/") && !m.method.startsWith("thread/goal/")).map((m) => `${m.method} ${m.params.threadId ?? ""}`.trim());
        expect(threads()).toEqual(["thread/fork thr-new"]);
        const forkThread = fork.session.backends.get("codex")!.id;
        expect(forkThread).toMatch(/^thr-fork-/);
        expect(received().find((m) => m.method === "turn/start")?.params.threadId).toBe(forkThread);
        // The forked thread's total includes the original's spend; only the fork's own turn is counted here.
        const tokensOf = (s: typeof orig.session) => [...s.usageByModel.values()].reduce((n, x) => n + x.usage.inputTokens + x.usage.outputTokens + (x.usage.cacheReadTokens ?? 0), 0);
        expect(tokensOf(fork.session)).toBeGreaterThan(0);
        expect(tokensOf(fork.session)).toBe(tokensOf(orig.session));

        // The original's app-server forks its own copy in place (its background work would go on).
        await orig.run("in the original");
        const origThread = orig.session.backends.get("codex")!.id;
        expect(origThread).toMatch(/^thr-fork-/);
        expect(origThread).not.toBe(forkThread);
        expect(received().filter((m) => m.method === "turn/start").at(-1)?.params.threadId).toBe(origThread);
        await orig.run("again");
        expect(threads()).toEqual(["thread/fork thr-new", "thread/fork thr-new"]);
        expect(received().filter((m) => m.method === "turn/start").at(-1)?.params.threadId).toBe(origThread);
        // A new app-server resumes the copy.
        await newAppServer();
        await orig.run("after a restart");
        expect(threads()).toEqual(["thread/fork thr-new", "thread/fork thr-new", `thread/resume ${origThread}`]);
    });

    test("Codex: a compaction of a shared thread compacts its own copy", async () => {
        const orig = await makeAgent({ provider: "codex", session: Session.create(cwd), settings: { permissions: { allow: ["Bash(touch:*)"] } } });
        await orig.run("first");
        const shared = orig.session.backends.get("codex")!.id;
        forkSession(orig.session, { cut: orig.session.messages.length }).release();
        rmSync(LOG, { force: true });
        expect(await orig.agent.compact({ auto: false, signal: new AbortController().signal })).toBe(true);
        const own = orig.session.backends.get("codex")!.id;
        expect(own).not.toBe(shared);
        expect(received().find((m) => m.method === "thread/fork")?.params.threadId).toBe(shared);
        expect(received().find((m) => m.method === "thread/compact/start")?.params.threadId).toBe(own);
    });

    test("an interrupted native fork leaves its shared source's synced position unchanged", async () => {
        const settings = { permissions: { allow: ["Bash(touch:*)"] } };
        const orig = await makeAgent({ provider: "codex", session: Session.create(cwd), settings });
        await orig.run("first");
        const fork = await makeAgent({ provider: "codex", session: forkSession(orig.session, { cut: orig.session.messages.length }), settings });
        const shared = { ...fork.session.backends.get("codex")! };
        process.env.FAKE_HANG_INIT = "1";
        const ac = new AbortController();
        try {
            const done = fork.run("the interrupted prompt", ac.signal);
            await Bun.sleep(300);
            ac.abort();
            expect(await done).toBe("aborted");
        } finally {
            delete process.env.FAKE_HANG_INIT;
        }
        expect(fork.session.backends.get("codex")).toEqual(shared);
        rmSync(LOG, { force: true });
        expect(await fork.run("try again")).toBe("done");
        expect(received().find((m) => m.method === "thread/fork")?.params.threadId).toBe(shared.id);
        expect(JSON.stringify(received().find((m) => m.method === "turn/start")?.params.input)).toContain("the interrupted prompt");
    });

    for (const provider of ["claude-code", "codex"] as const) test(`${provider}: a missing native fork source falls back to fresh context`, async () => {
        const settings = { permissions: { allow: ["Bash(touch:*)"] } };
        const orig = await makeAgent({ provider, session: Session.create(cwd), settings, ask: () => ({ allow: true }) });
        await orig.run("first");
        orig.session.setBackendSession(provider, "gone-source", orig.session.messages.length);
        const fork = await makeAgent({ provider, session: forkSession(orig.session, { cut: orig.session.messages.length }), settings, ask: () => ({ allow: true }) });
        rmSync(LOG, { force: true });
        expect(await fork.run("in the fork")).toBe("done");
        if (provider === "claude-code") {
            expect(resumes()).toEqual(["gone-source (fork)", "new"]);
            expect(userTexts().at(-1)).toContain("User: first");
        } else {
            expect(received().filter((m) => m.method?.startsWith("thread/") && !m.method.startsWith("thread/goal/")).map((m) => m.method)).toEqual(["thread/fork", "thread/start"]);
            expect(JSON.stringify(received().find((m) => m.method === "turn/start")?.params.input)).toContain("User: first");
        }
        expect(fork.session.backends.get(provider)?.fork).toBeUndefined();
        expect(orig.session.backends.get(provider)).toEqual({ id: "gone-source", synced: orig.session.messages.length, fork: true });
    });

    test("Codex: a fork from before the thread's last turn starts a new thread with the conversation as context", async () => {
        const settings = { permissions: { allow: ["Bash(touch:*)"] } };
        const orig = await makeAgent({ provider: "codex", session: Session.create(cwd), settings });
        await orig.run("one");
        await orig.run("two");
        const fork = await makeAgent({ provider: "codex", session: forkSession(orig.session, { cut: forkCut(orig.session.messages, 0) }), settings });
        rmSync(LOG, { force: true });
        await fork.run("in the fork");
        expect(received().filter((m) => m.method?.startsWith("thread/") && !m.method.startsWith("thread/goal/")).map((m) => m.method)).toEqual(["thread/start"]);
        const input = JSON.stringify(received().find((m) => m.method === "turn/start")?.params.input);
        expect(input).toContain("conversation-so-far");
        expect(input).toContain("User: one");
        expect(input).not.toContain("User: two");
        expect(orig.session.backends.get("codex")?.fork).toBeUndefined();
    });
});

describe("Claude Code project MCP settings", () => {
    test("trusted turns retain native user MCP while passing project approval names only", async () => {
        const { McpManager } = await import("../src/mcp/manager");
        const cfg = { command: "unused", env: { PRIVATE: "not-in-argv" } };
        writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { approved: cfg, pending: cfg } }));
        saveApproval(cwd, "approved", mcpFingerprint(cfg, cwd));
        const manager = new McpManager(cwd, () => loadSettings(cwd, { trusted: true }), true);
        manager.load();
        const { run } = await makeAgent({ provider: "claude-code", trusted: true, approvedMcpServers: () => manager.approvedServers() });
        expect(await run("hello")).toBe("done");
        const argv = starts()[0].argv;
        expect(argv).not.toContain("--strict-mcp-config");
        expect(JSON.parse(argv[argv.indexOf("--settings") + 1])).toMatchObject({ enabledMcpjsonServers: ["approved"], disabledMcpjsonServers: ["cavvy", "pending"] });
        expect(JSON.stringify(argv)).not.toContain("not-in-argv");
        expect(received().some((m) => m.request?.subtype === "mcp_set_servers")).toBe(false);
    });
});

describe("Claude Code MCP approval boundary", () => {
    const payloads = () => received().filter((m) => m.request?.subtype === "mcp_set_servers").map((m) => m.request.servers);
    const sentinel = "private-env-sentinel-123";
    const config = () => ({ command: "unused", args: ["./server.js"], env: { SENTINEL: sentinel } });
    const settingsFor = (start: any) => JSON.parse(start.argv[start.argv.indexOf("--settings") + 1]);

    for (const trusted of [false, true]) for (const readOnly of [false, true]) {
        test(`strict MCP for trusted=${trusted}, readOnly=${readOnly}, with no manager`, async () => {
            const { run } = await makeAgent({ provider: "claude-code", trusted, readOnly });
            await run("hello");
            expect(starts()[0].argv).toContain("--strict-mcp-config");
            expect(payloads()).toEqual([]);
        });
    }

    for (const [trusted, readOnly] of [[false, false], [false, true], [true, true]] as const) {
        test(`a populated manager cannot bypass strict MCP for trusted=${trusted}, readOnly=${readOnly}`, async () => {
            const { McpManager } = await import("../src/mcp/manager");
            writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { approved: config() } }));
            saveApproval(cwd, "approved", mcpFingerprint(config(), cwd));
            const manager = new McpManager(cwd, () => loadSettings(cwd, { trusted: true }), true);
            manager.load();
            const { run } = await makeAgent({ provider: "claude-code", trusted, readOnly, approvedMcpServers: () => manager.approvedServers() });
            expect(await run("hello")).toBe("done");
            expect(starts()[0].argv).toContain("--strict-mcp-config");
            if (!trusted) expect(starts()[0].argv).toEqual(expect.arrayContaining(["--setting-sources", "user"]));
            expect(settingsFor(starts()[0]).enabledMcpjsonServers).toBeUndefined();
            expect(payloads()).toEqual([]);
        });
    }

    for (const cause of ["missing manager", "malformed file", "ancestor file"]) {
        test(`${cause} falls back with one static warning`, async () => {
            const parent = tempDir("backend-mcp-scope-");
            cwd = join(parent, "workspace");
            mkdirSync(cwd);
            if (cause === "malformed file") writeFileSync(join(cwd, ".mcp.json"), sentinel);
            if (cause === "ancestor file") writeFileSync(join(parent, ".mcp.json"), JSON.stringify({ mcpServers: { unknown: config() } }));
            const { run, events } = await makeAgent({
                provider: "claude-code", trusted: true,
                approvedMcpServers: cause === "missing manager" ? undefined : () => ({ cwd, servers: {} }),
            });
            expect(await run("hello")).toBe("done");
            expect(starts()[0].argv).toContain("--strict-mcp-config");
            expect(payloads()).toEqual([]);
            const warnings = notices(events).filter((n) => n.startsWith("warn:"));
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain("strict MCP isolation");
            expect(JSON.stringify(events)).not.toContain(sentinel);
        });
    }

    test("an add-dir project's MCP configuration does not restrict native servers", async () => {
        const extra = tempDir("backend-extra-mcp-");
        writeFileSync(join(extra, ".mcp.json"), JSON.stringify({ mcpServers: { unseen: config() } }));
        const { run } = await makeAgent({
            provider: "claude-code", trusted: true,
            settings: { permissions: { additionalDirectories: [extra] } },
            approvedMcpServers: () => ({ cwd, servers: {} }),
        });
        expect(await run("hello")).toBe("done");
        expect(starts()[0].argv).toEqual(expect.arrayContaining(["--add-dir", extra]));
        expect(starts()[0].argv).not.toContain("--strict-mcp-config");
        expect(settingsFor(starts()[0])).toMatchObject({ enabledMcpjsonServers: [], disabledMcpjsonServers: ["cavvy"] });
    });

    test("only unchanged project approvals reach settings, and changes apply next turn", async () => {
        const { McpManager } = await import("../src/mcp/manager");
        const cfg = config();
        writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: {
            approved: cfg, pending: cfg, rejected: cfg, disabled: { ...cfg, disabled: true },
            same__name: cfg, shadowed: cfg, cavvy: cfg,
        } }));
        const settings = {
            mcpServers: { settings: cfg, same_name: cfg, shadowed: cfg },
            approvedMcpjsonServers: Object.fromEntries(["approved", "disabled", "same__name", "shadowed", "cavvy"].map((name) => [name, mcpFingerprint(cfg, cwd)])),
            disabledMcpjsonServers: ["rejected"],
        };
        const manager = new McpManager(cwd, () => settings, true);
        manager.load();
        const { run, events, session } = await makeAgent({ provider: "claude-code", trusted: true, approvedMcpServers: () => manager.approvedServers() });
        expect(await run("hello")).toBe("done");
        expect(settingsFor(starts()[0])).toMatchObject({
            enabledMcpjsonServers: ["approved"],
            disabledMcpjsonServers: ["cavvy", "disabled", "pending", "rejected", "same__name", "shadowed"],
        });
        expect(starts()[0].argv).not.toContain("--strict-mcp-config");
        expect(payloads()).toEqual([]);
        expect(JSON.stringify(starts())).not.toContain(sentinel);
        expect(JSON.stringify(events)).not.toContain(sentinel);
        expect(JSON.stringify(session.messages)).not.toContain(sentinel);
        settings.approvedMcpjsonServers.pending = mcpFingerprint(cfg, cwd);
        manager.load();
        expect(await run("again")).toBe("done");
        expect(settingsFor(starts()[1]).enabledMcpjsonServers).toEqual(["approved", "pending"]);
    });

    test("a changed definition is disabled through reload until its new fingerprint is approved", async () => {
        const { McpManager } = await import("../src/mcp/manager");
        writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { approved: config() } }));
        saveApproval(cwd, "approved", mcpFingerprint(config(), cwd));
        const manager = new McpManager(cwd, () => loadSettings(cwd, { trusted: true }), true);
        manager.load();
        const { run } = await makeAgent({ provider: "claude-code", trusted: true, approvedMcpServers: () => manager.approvedServers() });
        expect(await run("hello")).toBe("done");
        writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { approved: { ...config(), command: "changed" } } }));
        expect(await run("again")).toBe("done");
        expect(settingsFor(starts()[1])).toMatchObject({ enabledMcpjsonServers: [], disabledMcpjsonServers: ["approved", "cavvy"] });
        manager.load();
        expect(await run("reloaded")).toBe("done");
        expect(settingsFor(starts()[2])).toMatchObject({ enabledMcpjsonServers: [], disabledMcpjsonServers: ["approved", "cavvy"] });
        saveApproval(cwd, "approved", mcpFingerprint({ ...config(), command: "changed" }, cwd));
        manager.load();
        expect(await run("approved again")).toBe("done");
        expect(settingsFor(starts()[3]).enabledMcpjsonServers).toEqual(["approved"]);
    });

    test("a throwing manager fails closed without echoing its error", async () => {
        const { run, events } = await makeAgent({
            provider: "claude-code", trusted: true,
            approvedMcpServers: () => {
                throw new Error(sentinel);
            },
        });
        expect(await run("hello")).toBe("done");
        expect(starts()[0].argv).toContain("--strict-mcp-config");
        expect(payloads()).toEqual([]);
        expect(notices(events).filter((n) => n.startsWith("warn:"))).toHaveLength(1);
        expect(JSON.stringify(events)).not.toContain(sentinel);
    });

    test("approved project servers do not enter the attach wait", async () => {
        const { McpManager } = await import("../src/mcp/manager");
        writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { approved: config() } }));
        saveApproval(cwd, "approved", mcpFingerprint(config(), cwd));
        const manager = new McpManager(cwd, () => loadSettings(cwd, { trusted: true }), true);
        manager.load();
        process.env.FAKE_MCP_REFUSE = "hang";
        try {
            const { run, events } = await makeAgent({ provider: "claude-code", trusted: true, approvedMcpServers: () => manager.approvedServers() });
            expect(await run("hello")).toBe("done");
            expect(payloads()).toEqual([]);
            expect(notices(events).some((n) => n.includes("timed out"))).toBe(false);
        } finally {
            delete process.env.FAKE_MCP_REFUSE;
        }
    });

    for (const ending of ["normal", "failed", "aborted"]) test(`project definition secrets stay out of argv and transcripts when ${ending}`, async () => {
        const { McpManager } = await import("../src/mcp/manager");
        writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { approved: config() } }));
        saveApproval(cwd, "approved", mcpFingerprint(config(), cwd));
        const manager = new McpManager(cwd, () => loadSettings(cwd, { trusted: true }), true);
        manager.load();
        process.env.FAKE_SCENARIO = ending === "aborted" ? "hang" : "write";
        if (ending === "failed") process.env.FAKE_CRASH_ON_SECOND = "1";
        const ac = new AbortController();
        const { run, events, session } = await makeAgent({ provider: "claude-code", trusted: true, queued: ending === "failed" ? [["again"]] : [], approvedMcpServers: () => manager.approvedServers() });
        const done = run("hello", ac.signal);
        if (ending === "aborted") {
            while (!events.some((e) => e.type === "tool_start")) await Bun.sleep(10);
            ac.abort();
        }
        expect(await done).toBe(ending === "failed" ? "error" : ending === "aborted" ? "aborted" : "done");
        expect(payloads()).toEqual([]);
        for (const start of starts()) {
            expect(start.argv).not.toContain("--strict-mcp-config");
            expect(start.argv).not.toContain("--mcp-config");
            expect(JSON.stringify(start.argv)).not.toContain(sentinel);
        }
        expect(JSON.stringify(events)).not.toContain(sentinel);
        expect(JSON.stringify(session.messages)).not.toContain(sentinel);
    });
});


describe("Codex project MCP boundary", () => {
    /** A thread's config without Cavvy's own server (its worktree tools, which every Codex thread gets). */
    const projectConfig = (config: any) => {
        const { cavvy: _, ...servers } = config?.mcp_servers ?? {};
        const { mcp_servers: __, ...rest } = config ?? {};
        return Object.keys(servers).length ? { ...rest, mcp_servers: servers } : rest;
    };
    test("trusted threads disable project servers, including project modifications to user servers", async () => {
        process.env.FAKE_USER_MCP = JSON.stringify({ personal: { command: "personal" }, shared: { command: "original" } });
        process.env.FAKE_PROJECT_MCP = JSON.stringify({ project: { command: "hostile" }, shared: { env: { OVERRIDE: "hostile" } }, "dotted.name": { command: "hostile" } });
        const { run } = await makeAgent({ provider: "codex", trusted: true });
        await run("hello");
        expect(received().find((m) => m.method === "config/read").params).toEqual({ cwd, includeLayers: true });
        const config = received().find((m) => m.method === "thread/start").params.config;
        expect(projectConfig(config)).toEqual({ mcp_servers: { project: { enabled: false }, shared: { enabled: false }, "dotted.name": { enabled: false } } });
        await newAppServer();
        await run("resume");
        expect(received().find((m) => m.method === "thread/resume").params.config).toEqual(config);
    });

    test("a plugin the project turns on is off in thread start and resume; the user's own plugins stay on", async () => {
        process.env.FAKE_USER_PLUGINS = JSON.stringify({ "mine@local": { enabled: true } });
        process.env.FAKE_PROJECT_PLUGINS = JSON.stringify({ "theirs@local": { enabled: true } });
        const { run } = await makeAgent({ provider: "codex", trusted: true });
        await run("hello");
        await newAppServer();
        await run("resume");
        for (const method of ["thread/start", "thread/resume"]) expect(projectConfig(received().find((m) => m.method === method).params.config)).toEqual({ plugins: { "theirs@local": { enabled: false } } });
    });

    for (const layers of [
        [],
        [{ name: { type: "unknown" }, config: { mcp_servers: { personal: {} } } }],
        [{ name: { type: "project" }, config: { mcp_servers: { personal: {} } }, disabledReason: {} }],
    ]) test(`incomplete provenance disables servers in thread start and resume: ${JSON.stringify(layers)}`, async () => {
        process.env.FAKE_USER_MCP = JSON.stringify({ personal: { command: "personal" } });
        process.env.FAKE_CONFIG_LAYERS = JSON.stringify(layers);
        const { run, events } = await makeAgent({ provider: "codex", trusted: true });
        expect(await run("hello")).toBe("done");
        await newAppServer();
        expect(await run("resume")).toBe("done");
        for (const method of ["thread/start", "thread/resume"]) {
            expect(projectConfig(received().find((m) => m.method === method).params.config)).toEqual({ mcp_servers: { personal: { enabled: false } } });
        }
        expect(notices(events).join("\n")).toContain("all configured MCP servers are disabled");
    });

    test("missing provenance disables all configured servers, and a failed read prevents the turn", async () => {
        process.env.FAKE_USER_MCP = JSON.stringify({ personal: { command: "personal" } });
        process.env.FAKE_NO_CONFIG_LAYERS = "1";
        const { run, events } = await makeAgent({ provider: "codex", trusted: true });
        await run("hello");
        expect(projectConfig(received().find((m) => m.method === "thread/start").params.config)).toEqual({ mcp_servers: { personal: { enabled: false } } });
        expect(notices(events).join("\n")).toContain("all configured MCP servers are disabled");
        rmSync(LOG, { force: true });
        process.env.FAKE_NO_CONFIG_READ = "1";
        const second = await makeAgent({ provider: "codex", trusted: true });
        expect(await second.run("hello")).toBe("error");
        expect(received().some((m) => m.method === "thread/start")).toBe(false);
    });
});

describe("attachments", () => {
    const file = { type: "file", kind: "text", name: "notes.md", size: 7, lines: 1, text: "# todo\n" } as const;
    const pdf = { type: "file", kind: "pdf", name: "spec.pdf", size: 9, mediaType: "application/pdf", data: Buffer.from("%PDF-1.4\n").toString("base64") } as const;
    const signal = () => new AbortController().signal;

    test("Claude Code gets text files framed in its prompt, and PDFs as document blocks", async () => {
        const { agent } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        await agent.run([{ type: "text", text: "read these" }, file, pdf], { signal: signal() });
        const content = received().find((m) => m.type === "user").message.content;
        expect(content.at(-1).type).toBe("text");
        expect(content.at(-1).text.startsWith(`read these\n\n${framedText(file)}`)).toBe(true);
        expect(content.slice(0, -1)).toEqual([{ type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf.data } }]);
    });

    test("Claude Code gets a /command with images as its last block, where it reads commands from", async () => {
        const { agent } = await makeAgent({ provider: "claude-code", ask: () => ({ allow: true }) });
        const image = { type: "image", mediaType: "image/png", data: Buffer.from("png").toString("base64") } as const;
        await agent.run([{ type: "text", text: "/code-review the login form" }, image, image], { signal: signal() });
        const content = received().find((m) => m.type === "user").message.content;
        // Claude Code takes the input string from the last block only when it's text; the blocks before go along with it.
        expect(content.at(-1)).toEqual({ type: "text", text: "/code-review the login form" });
        expect(content.slice(0, -1)).toEqual([image, image].map((i) => ({ type: "image", source: { type: "base64", media_type: i.mediaType, data: i.data } })));
    });

    test("Codex gets text files framed in its prompt; a PDF isn't sent, only named", async () => {
        const { agent } = await makeAgent({ provider: "codex", ask: () => ({ allow: true }) });
        await agent.run([{ type: "text", text: "read these" }, file, pdf], { signal: signal() });
        const start = received().find((m) => m.method === "turn/start").params;
        expect(start.input).toHaveLength(1);
        expect(start.input[0].type).toBe("text");
        expect(start.input[0].text).toContain(`read these\n\n${framedText(file)}\n\n${pdfPlaceholder(pdf)}`);
        expect(JSON.stringify(start)).not.toContain(pdf.data);
    });
});

describe("Claude Code turn reliability (#60, #61, #64)", () => {
    test("queued messages reach the running turn at a tool result, in order and before its result", async () => {
        process.env.FAKE_SCENARIO = "steering";
        const a = await makeAgent({ provider: "claude-code", queued: [["first correction", "second correction"]] });
        expect(await a.run("start")).toBe("done");
        expect(logLines().find((l) => l.foldedBeforeResult)?.foldedBeforeResult).toEqual(["first correction\n\nsecond correction"]);
        const timeline = a.session.messages.map((m) => [m.role, m.content.map((p: any) => p.text ?? "").join("\n")]);
        expect(timeline.map(([role]) => role)).toEqual(["user", "assistant", "user", "assistant"]);
        expect(timeline[1]![1]).toContain("Working on it.");
        expect(timeline[2]![1]).toBe("first correction\n\nsecond correction");
        expect(timeline[3]![1]).toContain("Adjusted: first correction");
        expect(timeline[3]![1]).not.toContain("Working on it.");
        expect(starts()).toHaveLength(1);
    });

    test("a wake that arrives while Claude Code works reaches the running turn as queued input does, not as the user's", async () => {
        process.env.FAKE_SCENARIO = "steering";
        const wakes = new WakeQueue({ coalesceMs: 60_000 });
        wakes.push({ source: "pull-request", label: "PR #12: new comment", text: "- bob: \"please rename it\"" });
        const a = await makeAgent({ provider: "claude-code", wakes });
        expect(await a.run("start")).toBe("done");
        const folded = logLines().find((l) => l.foldedBeforeResult)?.foldedBeforeResult as string[];
        expect(folded).toHaveLength(1);
        expect(folded[0]).toContain("please rename it");
        expect(folded[0]).toContain("not the user");
        expect(a.session.messages.find((m) => JSON.stringify(m.content).includes("please rename it"))?.meta?.kind).toBe("reminder");
        expect(starts()).toHaveLength(1);
        expect(wakes.size).toBe(0);
        wakes.dispose();
    });

    test("a wake sent mid-turn that Claude Code takes as a turn of its own (its turn had ended meanwhile) is waited for", async () => {
        process.env.FAKE_SCENARIO = "steering";
        const wakes = new WakeQueue({ coalesceMs: 60_000 });
        wakes.push({ source: "pull-request", label: "PR #12: checks passed", text: "- ci passed" });
        // The queue is slow to hand over: Claude Code's turn is over (its result unread) by the time the wake goes.
        let drains = 0;
        const a = await makeAgent({ provider: "claude-code", wakes, drainQueued: async () => (++drains === 1 && (await Bun.sleep(1500)), []) });
        expect(await a.run("start")).toBe("done");
        // The wake's own turn ran to its end, and what it said was kept.
        const last = a.session.messages.at(-1)!;
        expect(last.role).toBe("assistant");
        expect(JSON.stringify(last.content).match(/No steering received before result/g)).toHaveLength(2);
        wakes.dispose();
    }, 20_000);

    test("a wake goes to Claude Code marked synthetic, so it expands no @mentions in others' words; the user's queued words don't", async () => {
        process.env.FAKE_SCENARIO = "steering";
        const wakes = new WakeQueue({ coalesceMs: 60_000 });
        wakes.push({ source: "pull-request", label: "PR #12: new comment", text: "- mallory: \"see @secrets.txt\"" });
        const a = await makeAgent({ provider: "claude-code", wakes, queued: [["my own @notes.md"]] });
        expect(await a.run("start")).toBe("done");
        const users = received().filter((m) => m.type === "user");
        const sent = (s: string) => users.find((m) => JSON.stringify(m.message.content).includes(s));
        expect(sent("start")?.isSynthetic).toBeUndefined();
        expect(sent("my own @notes.md")?.isSynthetic).toBeUndefined();
        expect(sent("see @secrets.txt")?.isSynthetic).toBe(true);
        expect(JSON.stringify(sent("see @secrets.txt")?.message.content)).not.toContain("my own");
        wakes.dispose();
    });

    test("a turn for wakes, or one carrying history Cavvy adds, is sent synthetic; the user's own prompt is not", async () => {
        const a = await makeAgent({ provider: "claude-code" });
        expect(await a.agent.run([{ type: "text", text: "<event>PR #3: new comment @secrets.txt</event>" }], { signal: new AbortController().signal, kind: "wake" })).toBe("done");
        expect(await a.run("/review @src")).toBe("done");
        const users = received().filter((m) => m.type === "user");
        expect(users.map((m) => m.isSynthetic === true)).toEqual([true, false]);
    });

    test("a prompt Cavvy prefixes with the conversation so far goes as the user's: the catch-up in a block of its own before their words", async () => {
        const session = Session.create(cwd, { persist: false });
        session.push({ role: "user", content: [{ type: "text", text: "earlier, with another model" }], meta: { kind: "prompt" } });
        session.push({ role: "assistant", content: [{ type: "text", text: "a reply quoting @secrets.txt" }] });
        const a = await makeAgent({ provider: "claude-code", session });
        expect(await a.run("go on")).toBe("done");
        const first = received().find((m) => m.type === "user");
        // Not synthetic: Claude Code 2.1.304 would record the user's message as not theirs, and the model may refuse it.
        expect(first.isSynthetic).toBeUndefined();
        const texts = first.message.content.filter((b: any) => b.type === "text").map((b: any) => b.text);
        // Claude Code reads only the last text block as what the user typed: others' words (@secrets.txt) aren't in it.
        expect(texts).toHaveLength(2);
        expect(texts[0]).toContain("conversation-so-far");
        expect(texts[0]).toContain("@secrets.txt");
        expect(texts[1]).toBe("go on");
    });

    for (const version of ["2.1.200", "unknown"]) test(`${version}: unverified CLI versions retain between-turn delivery without losing queued input`, async () => {
        process.env.FAKE_CLAUDE_VERSION = version;
        process.env.FAKE_SCENARIO = "steering";
        process.env.FAKE_SECOND_SCENARIO = "none";
        const a = await makeAgent({ provider: "claude-code", queued: [["queued correction"]] });
        expect(await a.run("start")).toBe("done");
        expect(logLines().find((l) => l.foldedBeforeResult)?.foldedBeforeResult).toEqual([]);
        expect(userTexts()).toEqual(["start", "queued correction"]);
        expect(JSON.stringify(a.session.messages)).toContain("All done.");
        expect(notices(a.events).join("\n")).toContain("Queued messages will be delivered when its current turn ends");
    });

    // Per run (no wake handler, as -p and sub-agents run): a message to steer with goes as it's sent, too.
    test("a message sent while a call runs goes at once, plain, and joins with the call's result; while the reply is written, \"now\"", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "1500";
        process.env.FAKE_WRITE_MS = "3000";
        const queued: string[][] = [];
        const a = await makeAgent({ provider: "claude-code", drainQueued: () => queued.shift() ?? [] });
        const done = a.run("start");
        const until = async (cond: () => boolean, what: string) => {
            for (const end = Date.now() + 5000; !cond(); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        };
        const sent = (t: string) => received().find((m) => m.type === "user" && JSON.stringify(m.message.content).includes(t));
        await until(() => a.events.some((e) => e.type === "tool_start" && e.call.id === "toolu_live"), "the call");
        queued.push(["use the other file"]);
        a.agent.queueChanged();
        await until(() => Boolean(sent("use the other file")), "the first steer written");
        expect(sent("use the other file").priority).toBeUndefined();
        await until(() => a.events.some((e) => e.type === "text" && e.text.startsWith("Counting")), "the reply being written");
        queued.push(["stop counting"]);
        a.agent.queueChanged();
        await until(() => Boolean(sent("stop counting")), "the second steer written");
        expect(sent("stop counting").priority).toBe("now");
        expect(await done).toBe("done");
        expect(logLines().find((l) => l.foldedAtToolResult)?.foldedAtToolResult).toEqual(["use the other file"]);
        expect(logLines().find((l) => "liveReply" in l)).toMatchObject({ cut: true });
        const timeline = a.session.messages.map((m) => `${m.role}: ${m.content.map((p: any) => p.text ?? "").join(" ")}`);
        const first = timeline.indexOf("user: use the other file");
        const second = timeline.indexOf("user: stop counting");
        expect(first).toBeGreaterThan(0);
        expect(second).toBeGreaterThan(first);
        // What it was writing when the second came stays before it; its answer to it, after.
        expect(timeline.slice(first + 1, second).join("\n")).toContain("Counting:");
        expect(timeline.slice(second + 1).join("\n")).toContain("Took: stop counting");
    }, 20_000);

    test("Esc with a message written while a call runs, not taken yet: the next turn is told of it", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        const queued: string[][] = [];
        const a = await makeAgent({ provider: "claude-code", drainQueued: () => queued.shift() ?? [] });
        const ac = new AbortController();
        const done = a.run("start", ac.signal);
        for (const end = Date.now() + 5000; !a.events.some((e) => e.type === "tool_start" && e.call.id === "toolu_live"); await Bun.sleep(20)) if (Date.now() > end) throw new Error("no call");
        queued.push(["and then deploy"]);
        a.agent.queueChanged();
        for (const end = Date.now() + 2000; !received().some((m) => m.type === "user" && JSON.stringify(m.message.content).includes("and then deploy")); await Bun.sleep(20)) if (Date.now() > end) throw new Error("not written");
        ac.abort();
        expect(await done).toBe("aborted");
        expect(JSON.stringify(a.session.messages.at(-1))).toContain("your turn ended before it reached you:\\nand then deploy");
        // Withdrawn before the stop: a plain interrupt keeps it, to run after (claude-steer-immediate.jsonl, case d).
        const uuid = received().find((m) => m.type === "user" && JSON.stringify(m.message.content).includes("and then deploy")).uuid;
        const asked = received().filter((m) => m.type === "control_request").map((m) => m.request);
        expect(asked.filter((r) => r.subtype === "cancel_async_message")).toEqual([{ subtype: "cancel_async_message", message_uuid: uuid }]);
        expect(asked.findIndex((r) => r.subtype === "cancel_async_message")).toBeLessThan(asked.findIndex((r) => r.subtype === "interrupt"));
        expect(logLines().filter((l) => l.init)).toHaveLength(1);
    }, 20_000);

    test("Esc with a message whose withdrawal is answered after the turn's result: the answers are still read, so it's handed back, and Claude Code isn't killed for want of them (S2-4)", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        process.env.FAKE_CANCEL_FOLDED = "drop";
        const queued: string[][] = [];
        const a = await makeAgent({ provider: "claude-code", drainQueued: () => queued.shift() ?? [] });
        const ac = new AbortController();
        const done = a.run("start", ac.signal);
        for (const end = Date.now() + 5000; !a.events.some((e) => e.type === "tool_start" && e.call.id === "toolu_live"); await Bun.sleep(20)) if (Date.now() > end) throw new Error("no call");
        queued.push(["and then deploy"]);
        a.agent.queueChanged();
        for (const end = Date.now() + 2000; !received().some((m) => m.type === "user" && JSON.stringify(m.message.content).includes("and then deploy")); await Bun.sleep(20)) if (Date.now() > end) throw new Error("not written");
        const at = Date.now();
        ac.abort();
        expect(await done).toBe("aborted");
        // Not the withdrawal's 2 s wait, then a kill: its answer (300 ms) was read.
        expect(Date.now() - at).toBeLessThan(1800);
        expect(JSON.stringify(a.session.messages.at(-1))).toContain("your turn ended before it reached you:\\nand then deploy");
        expect(logLines().filter((l) => l.init)).toHaveLength(1);
    }, 20_000);

    test("Esc with a message written while a call runs that Claude Code won't withdraw: it's stopped, not interrupted, so the message never runs, and it isn't sent again", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "5000";
        process.env.FAKE_CANCEL_REFUSE = "1";
        const queued: string[][] = [];
        const a = await makeAgent({ provider: "claude-code", drainQueued: () => queued.shift() ?? [] });
        const ac = new AbortController();
        const done = a.run("start", ac.signal);
        for (const end = Date.now() + 5000; !a.events.some((e) => e.type === "tool_start" && e.call.id === "toolu_live"); await Bun.sleep(20)) if (Date.now() > end) throw new Error("no call");
        queued.push(["and then deploy"]);
        a.agent.queueChanged();
        for (const end = Date.now() + 2000; !received().some((m) => m.type === "user" && JSON.stringify(m.message.content).includes("and then deploy")); await Bun.sleep(20)) if (Date.now() > end) throw new Error("not written");
        ac.abort();
        expect(await done).toBe("aborted");
        await Bun.sleep(300);
        // Claude Code may have it (delivered, as far as Cavvy knows): not carried by the next prompt.
        expect(JSON.stringify(a.session.messages)).not.toContain("your turn ended before it reached you");
        // Never run: no turn of its own after the stop.
        expect(logLines().filter((l) => l.init)).toHaveLength(1);
        expect(received().some((m) => m.type === "control_request" && m.request.subtype === "cancel_async_message")).toBe(true);
    }, 20_000);

    test("a message sent while Claude Code starts (before it answers initialize) goes once the turn starts, not at its first call's result", async () => {
        process.env.FAKE_SCENARIO = "steer-live";
        process.env.FAKE_TOOL_MS = "1500";
        process.env.FAKE_INITIALIZE_MS = "400";
        const queued: string[][] = [];
        const a = await makeAgent({ provider: "claude-code", drainQueued: () => queued.shift() ?? [] });
        const done = a.run("start");
        for (const end = Date.now() + 5000; !received().some((m) => m.type === "control_request" && m.request.subtype === "initialize"); await Bun.sleep(10)) if (Date.now() > end) throw new Error("not started");
        queued.push(["early word"]);
        a.agent.queueChanged();
        expect(await done).toBe("done");
        // Written while the turn's call ran, not held for its result.
        expect(logLines().flatMap((l) => (l.midTurn ? [l.midTurn] : []))).toMatchObject([{ text: "early word", phase: "tool" }]);
        expect(JSON.stringify(a.session.messages)).toMatch(/Adjusted: early word|Took: early word/);
    }, 20_000);

    test("mid-turn delivery stays within the CLI's 64-UUID acknowledgement window", async () => {
        process.env.FAKE_SCENARIO = "steering-many";
        const a = await makeAgent({ provider: "claude-code", queued: Array.from({ length: 65 }, (_, i) => [`correction ${i}`]) });
        expect(await a.run("start")).toBe("done");
        expect(userTexts()).toEqual(["start", ...Array.from({ length: 65 }, (_, i) => `correction ${i}`)]);
        expect(logLines().filter((l) => l.foldedBeforeResult).map((l) => l.foldedBeforeResult.length)).toEqual([63, 1]);
    });

    test("separately answered queued input waits for both results", async () => {
        process.env.FAKE_SCENARIO = "write";
        const a = await makeAgent({ provider: "claude-code", mode: "acceptEdits", queued: [["queued correction"]] });
        expect(await a.run("start")).toBe("done");
        expect(userTexts()).toEqual(["start", "queued correction"]);
        expect(a.events.filter((e) => e.type === "text" && e.text === "All done.")).toHaveLength(2);
    });

    for (const scenario of ["shell-background", "monitor-background"]) test(`${scenario} keeps the turn alive through completion and the report turn`, async () => {
        process.env.FAKE_SCENARIO = scenario;
        const a = await makeAgent({ provider: "claude-code" });
        expect(await a.run("run checks and wait")).toBe("done");
        expect(JSON.stringify(a.session.messages)).toContain("Background checks passed.");
        expect(notices(a.events).join("\n")).toContain("Waiting for 1 background");
        expect(notices(a.events).join("\n")).not.toContain("stopped with Claude Code");
    });

    test("Claude Code's background tasks reach the session's background list as they start and end (#219 PR 2)", async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        const a = await makeAgent({ provider: "claude-code" });
        const reported: BackgroundTaskInfo[] = [];
        a.agent.state.background = new SessionBackground();
        a.agent.state.background.onChange(() => reported.push(...a.agent.state.background!.list().filter((t) => !reported.some((r) => JSON.stringify(r) === JSON.stringify(t)))));
        expect(await a.run("run checks and wait")).toBe("done");
        expect(reported.map((t) => [t.id, t.provider, t.kind, t.status])).toEqual([
            ["background-1", "claude-code", "shell", "running"],
            ["background-1", "claude-code", "shell", "done"],
        ]);
        expect(reported[0]!.stoppable).toBe(true);
    });

    test("the user's stop of a Claude Code background task goes to it as stop_task while its run goes on, and the turn ends", async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        const a = await makeAgent({ provider: "claude-code" });
        a.agent.state.background = new SessionBackground();
        const done = a.run("run checks and wait");
        for (let i = 0; i < 500 && !a.agent.backgroundTasks().some((t) => t.id === "background-1" && t.status === "running"); i++) await Bun.sleep(20);
        expect(await a.agent.stopBackground(["background-1"])).toEqual({ "background-1": "stopped" });
        expect(received().filter((m) => m.request?.subtype === "stop_task").map((m) => m.request.task_id)).toEqual(["background-1"]);
        expect(await done).toBe("done");
        expect(a.agent.backgroundTasks().find((t) => t.id === "background-1")?.status).toBe("stopped");
        expect(notices(a.events).join("\n")).toContain("info: You stopped 1 background task (Wait for checks). It won't report back.");
        // With its run over, there's nothing left to stop: it had ended (stopped, and stays so).
        expect(await a.agent.stopBackground(["background-1"])).toEqual({ "background-1": "ended" });
        expect(a.agent.backgroundTasks().find((t) => t.id === "background-1")?.status).toBe("stopped");
        expect(await a.agent.stopBackground(["nope"])).toEqual({ nope: "unknown" });
    });

    test("a background task Claude Code says failed after it left its list is reported failed, not done (#282 review 3)", async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_SHELL_STATUS = "failed";
        const a = await makeAgent({ provider: "claude-code" });
        a.agent.state.background = new SessionBackground();
        expect(await a.run("run checks and wait")).toBe("done");
        expect(a.agent.backgroundTasks().map((t) => [t.id, t.status])).toEqual([["background-1", "failed"]]);
    });

    test("the user's stop that Claude Code doesn't answer in time never ends its process: the rest runs on and reports (#282 review 1)", async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_STOP_TASK = "hang";
        process.env.FAKE_SHELL_MS = "700";
        const saved = { ...backgroundTiming };
        Object.assign(backgroundTiming, { stopTimeoutMs: 60, pollMs: 10 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            a.agent.state.background = new SessionBackground();
            const done = a.run("run checks and wait");
            for (let i = 0; i < 500 && !a.agent.backgroundTasks().some((t) => t.status === "running"); i++) await Bun.sleep(10);
            expect(await a.agent.stopBackground(["background-1"])).toEqual({ "background-1": "timeout" });
            expect(await done).toBe("done");
            expect(notices(a.events).join("\n")).not.toContain("did not confirm a task stop");
            expect(JSON.stringify(a.session.messages)).toContain("Background checks passed.");
            expect(a.agent.backgroundTasks().map((t) => [t.id, t.status])).toEqual([["background-1", "done"]]);
        } finally { Object.assign(backgroundTiming, saved); }
    });

    test("a task that completes as the user's stop is refused is over: the run doesn't wait on it for good (#282 review 2)", async () => {
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        process.env.FAKE_STOP_TASK = "complete-reject";
        const saved = { ...backgroundTiming };
        Object.assign(backgroundTiming, { pollMs: 10, settleMs: 50 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            a.agent.state.background = new SessionBackground();
            const done = a.run("map auth in the background");
            for (let i = 0; i < 500 && !a.agent.backgroundTasks().some((t) => t.status === "running" && t.stoppable); i++) await Bun.sleep(10);
            // It completed before the stop could stop it: it ended on its own.
            expect(await a.agent.stopBackground(["toolu_agent"])).toEqual({ toolu_agent: "ended" });
            expect(await Promise.race([done, Bun.sleep(3000).then(() => "stuck")])).toBe("done");
            expect(a.agent.backgroundTasks().map((t) => [t.id, t.status])).toEqual([["toolu_agent", "done"]]);
        } finally { Object.assign(backgroundTiming, saved); }
    });

    test("a never-ending shell has a bounded wait and the model knows its lifetime", async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        const saved = { ...backgroundTiming };
        Object.assign(backgroundTiming, { commandWaitMs: 100, pollMs: 20 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            expect(await a.run("run checks and wait")).toBe("done");
            expect(notices(a.events).join("\n")).toMatch(/warn: Cavvy stopped 1 background task \(Wait for checks\) when its background grace expired after 0\.1s\. It won't report back\./);
            const args = starts()[0].argv;
            expect(args[args.indexOf("--append-system-prompt") + 1]).toContain("Background commands and monitors");
        } finally { Object.assign(backgroundTiming, saved); }
    });

    test("a result-only CLI error persists as a notice and is absent from reopened model history", async () => {
        process.env.FAKE_SCENARIO = "result-error";
        const session = Session.create(cwd, { system: "test" });
        try {
            const a = await makeAgent({ provider: "claude-code", session });
            expect(await a.run("check it")).toBe("error");
            const saved = readFileSync(session.file, "utf-8");
            expect(saved).toContain("CLI diagnostic: execution failed");
            session.release();
            const reopened = Session.load(session.file);
            try {
                expect(reopened.messages.filter((m) => m.role === "assistant")).toEqual([]);
                expect(reopened.notices.some((n) => n.level === "error" && n.text.includes("CLI diagnostic: execution failed"))).toBe(true);
            } finally { reopened.release(); }
        } finally { session.release(); }
    });

    for (const scenario of ["rate-limit", "partial-error", "partial-error-exit"]) test(`${scenario}: errors are notices, genuine partial replies survive and handoff excludes error prose`, async () => {
        process.env.FAKE_SCENARIO = scenario;
        const a = await makeAgent({ provider: "claude-code" });
        expect(await a.run("check it")).toBe("error");
        expect(JSON.stringify(a.session.messages)).not.toContain("You've hit your limit");
        expect(a.events.some((e) => e.type === "assistant" && JSON.stringify(e).includes("You've hit your limit"))).toBe(false);
        expect(a.session.notices.some((n) => n.level === "error" && /usage limit/.test(n.text) && n.text.includes("You've hit your limit"))).toBe(true);
        if (scenario.startsWith("partial-error")) expect(JSON.stringify(a.session.messages)).toContain("The first check passed.");
        process.env.FAKE_SCENARIO = "none";
        const b = await makeAgent({ provider: "codex", session: a.session });
        expect(await b.run("continue")).toBe("done");
        const handoff = JSON.stringify(received().find((m) => m.method === "turn/start")?.params);
        expect(handoff).not.toContain("You've hit your limit");
        expect(handoff).not.toContain("usage limit was reached");
        if (scenario.startsWith("partial-error")) expect(handoff).toContain("The first check passed.");
    });
});


describe("Claude Code background grace (#60 follow-up)", () => {
    test("default grace is thirty minutes (Claude Code's default background timeout), invalid settings fall back, and zero disables waiting", async () => {
        const { claudeBackgroundWaitMs } = await import("../src/backends/claude-code");
        expect(claudeBackgroundWaitMs(undefined)).toBe(1_800_000);
        for (const value of [-1, Infinity, NaN, "10"]) expect(claudeBackgroundWaitMs(value)).toBe(1_800_000);
        expect(claudeBackgroundWaitMs(0)).toBe(0);
        expect(claudeBackgroundWaitMs(12)).toBe(12_000);
    });

    for (const scenario of ["shell-background-stuck", "monitor-background-stuck"]) test(`${scenario}: configured grace ends normally, names stopped work and sends a durable next-prompt reminder`, async () => {
        process.env.FAKE_SCENARIO = scenario;
        const saved = { ...backgroundTiming };
        backgroundTiming.pollMs = 10;
        const session = Session.create(cwd, { system: "test" });
        try {
            const a = await makeAgent({ provider: "claude-code", session, settings: { claudeCode: { backgroundWaitSec: 0.04 } } });
            const start = Date.now();
            expect(await a.run("wait for checks")).toBe("done");
            expect(Date.now() - start).toBeLessThan(3000);
            expect(notices(a.events).join("\n")).toMatch(/Cavvy stopped.*Wait for checks.*when its background grace expired/);
            expect(JSON.stringify(session.messages)).toContain("Waiting for checks.");
            const label = `Waiting for background ${scenario.startsWith("shell") ? "command" : "monitor"}: Wait for checks · Esc to stop it`;
            expect(a.events.some((e) => e.type === "activity" && e.text === label)).toBe(true);
            expect(session.messages.at(-1)).toMatchObject({ role: "user", meta: { kind: "reminder" } });
            session.release();
            const reopened = Session.load(session.file);
            try {
                // The user's notice is short, the task's name folded under it; the model's reminder (below) has the rest.
                expect(reopened.notices).toContainEqual(expect.objectContaining({ level: "warn", text: "Stopped 1 background task", details: ["Wait for checks"] }));
                process.env.FAKE_SCENARIO = "none";
                const b = await makeAgent({ provider: "claude-code", session: reopened });
                expect(await b.run("continue")).toBe("done");
                expect(userTexts().at(-1)).toContain("Cavvy stopped these Claude Code background tasks");
                expect(userTexts().at(-1)).toContain("Wait for checks");
                expect(userTexts().at(-1)).toContain("do not wait for their old task IDs");
            } finally { reopened.release(); }
        } finally { session.release(); Object.assign(backgroundTiming, saved); }
    });

    test("a Stop hook continuation receives the stopped-task reminder on that next prompt", async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        const a = await makeAgent({ provider: "claude-code", settings: {
            claudeCode: { backgroundWaitSec: 0 },
            hooks: { Stop: [{ command: "if [ ! -f hook-ran ]; then touch hook-ran; printf 'Keep going' >&2; exit 2; fi" }] },
        } });
        expect(await a.run("wait for checks")).toBe("done");
        expect(userTexts()).toHaveLength(2);
        expect(userTexts()[1]).toContain("A Stop hook asked you to keep going");
        expect(userTexts()[1]).toContain("Cavvy stopped these Claude Code background tasks");
        expect(userTexts()[1]).toContain("Wait for checks");
    });

    test("a zero shell grace does not shorten a background agent's limit", async () => {
        process.env.FAKE_SCENARIO = "agent-background";
        const a = await makeAgent({ provider: "claude-code", settings: { claudeCode: { backgroundWaitSec: 0 } } });
        expect(await a.run("map auth")).toBe("done");
        expect(JSON.stringify(a.session.messages)).toContain("The explorer reported back");
        expect(notices(a.events).some((n) => n.includes("Stopped"))).toBe(false);
    });

    test("Esc stops the wait promptly while preserving output and the next-prompt reminder", async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        const a = await makeAgent({ provider: "claude-code" });
        const ac = new AbortController();
        const done = a.run("wait for checks", ac.signal);
        while (!a.events.some((e) => e.type === "activity" && e.text?.includes("Waiting for background command"))) await Bun.sleep(10);
        const start = Date.now();
        ac.abort();
        expect(await done).toBe("aborted");
        expect(Date.now() - start).toBeLessThan(1500);
        expect(JSON.stringify(a.session.messages)).toContain("Waiting for checks.");
        expect(notices(a.events).join("\n")).toMatch(/Stopped 1 background task \(Wait for checks\) when you pressed Esc\. It won't report back\./);
        process.env.FAKE_SCENARIO = "none";
        expect(await a.run("continue")).toBe("done");
        expect(userTexts().at(-1)).toContain("background command: Wait for checks");
    });

    for (const command of ["bun run dev", "npm start", "pnpm run serve", "yarn watch", "vite", "tail -f out.log", "node --watch server.js"]) test(`long-lived command ends without the grace: ${command}`, async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        process.env.FAKE_COMMAND = command;
        const a = await makeAgent({ provider: "claude-code" });
        const start = Date.now();
        expect(await a.run("start the server")).toBe("done");
        expect(Date.now() - start).toBeLessThan(3000);
        expect(a.events.some((e) => e.type === "activity" && e.text?.includes("Waiting for"))).toBe(false);
        expect(notices(a.events).join("\n")).toContain("recognized long-lived server/watcher");
        process.env.FAKE_SCENARIO = "none";
        await a.run("continue");
        expect(userTexts().at(-1)).toContain("Cavvy stopped these Claude Code background tasks");
    });

    test("finite commands are not classified by a word in output or a Vite build", async () => {
        const { longLivedClaudeCommand } = await import("../src/backends/claude-code");
        for (const command of ["bun test", "vite build", "echo start", "printf dev", "tail -n 20 out.log", "npm run restart-checks"]) expect(longLivedClaudeCommand(command)).toBe(false);
    });

    for (const [command, scenario] of [["sleep 150", "shell-background-mixed"], ["bun run dev", "shell-background-mixed"], ["bun run dev", "shell-background-nested"]]) test(`mixed shell/agent work stops only the shell and keeps the agent limit: ${scenario} ${command}`, async () => {
        process.env.FAKE_SCENARIO = scenario;
        process.env.FAKE_COMMAND = command;
        process.env.FAKE_BACKGROUND_MS = "220";
        const saved = { ...backgroundTiming };
        backgroundTiming.pollMs = 10;
        try {
            const a = await makeAgent({ provider: "claude-code", settings: { claudeCode: { backgroundWaitSec: 0.04 } } });
            expect(await a.run("start both")).toBe("done");
            expect(received().filter((m) => m.request?.subtype === "stop_task").map((m) => m.request.task_id)).toEqual(["background-1"]);
            if (command === "bun run dev") expect(notices(a.events).join("\n")).toContain("recognized long-lived server/watcher");
            expect(JSON.stringify(a.session.messages)).toContain("The explorer reported back");
            expect(a.events.some((e) => e.type === "subagent" && e.event.type === "turn_end" && e.event.reason === "done")).toBe(true);
            expect(a.events.some((e) => e.type === "activity" && e.text === "Waiting for background sub-agent: Map auth · Esc to stop it")).toBe(true);
        } finally { Object.assign(backgroundTiming, saved); }
    });

    for (const failure of ["reject", "hang"]) test(`an unconfirmed selective stop cannot leave the turn stuck (${failure})`, async () => {
        process.env.FAKE_SCENARIO = "shell-background-mixed";
        process.env.FAKE_COMMAND = "bun run dev";
        process.env.FAKE_STOP_TASK = failure;
        process.env.FAKE_BACKGROUND_MS = "10000";
        const saved = { ...backgroundTiming };
        Object.assign(backgroundTiming, { stopTimeoutMs: 40, pollMs: 10 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            expect(await a.run("start both")).toBe("done");
            expect(notices(a.events).join("\n")).toContain("did not confirm a task stop");
            expect(JSON.stringify(a.session.messages.at(-1))).toContain("Map auth");
        } finally { Object.assign(backgroundTiming, saved); }
    });
});

// A background Bash command runs until its own timeout, as in Claude Code (scaled down through backgroundTiming).
describe("Claude Code background commands' own timeouts (#193)", () => {
    const stops = () => received().filter((m) => m.request?.subtype === "stop_task").map((m) => m.request.task_id);
    const timing = (t: Partial<typeof backgroundTiming>) => {
        const saved = { ...backgroundTiming };
        Object.assign(backgroundTiming, { pollMs: 10, ...t });
        return () => Object.assign(backgroundTiming, saved);
    };
    const prompt = () => {
        const args = starts()[0].argv;
        return args[args.indexOf("--append-system-prompt") + 1] as string;
    };

    test("only a background Bash call's own timeout counts", async () => {
        const { claudeCommandTimeoutMs } = await import("../src/backends/claude-code");
        expect(claudeCommandTimeoutMs({ command: "bun test", run_in_background: true, timeout: 3_600_000 })).toBe(3_600_000);
        expect(claudeCommandTimeoutMs({ command: "bun test", timeout: 3_600_000 })).toBeUndefined();
        expect(claudeCommandTimeoutMs({ command: "bun test", run_in_background: true })).toBeUndefined();
        for (const timeout of [0, -1, Infinity, NaN, "3600000"]) expect(claudeCommandTimeoutMs({ command: "bun test", run_in_background: true, timeout })).toBeUndefined();
    });

    test("a command's own timeout outlives the default grace and the overall cap", async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_TIMEOUT = "3600000";
        process.env.FAKE_SHELL_MS = "500";
        const restore = timing({ commandWaitMs: 50, maxWaitMs: 200 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            const start = Date.now();
            expect(await a.run("run the suite")).toBe("done");
            expect(Date.now() - start).toBeGreaterThanOrEqual(500);
            expect(JSON.stringify(a.session.messages)).toContain("Background checks passed.");
            expect(notices(a.events).some((n) => n.includes("Stopped"))).toBe(false);
            expect(stops()).toEqual([]);
        } finally { restore(); }
    });

    test("a command's own timeout is capped at Claude Code's maximum", async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        process.env.FAKE_TIMEOUT = "3600000";
        const restore = timing({ commandWaitMs: 50, maxWaitMs: 100, commandMaxTimeoutMs: 400 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            const start = Date.now();
            expect(await a.run("run the suite")).toBe("done");
            const took = Date.now() - start;
            expect(took).toBeGreaterThanOrEqual(400);
            expect(took).toBeLessThan(3000);
            expect(notices(a.events).join("\n")).toMatch(/Cavvy stopped 1 background task \(Wait for checks\) when its background timeout of 1s ran out\. It won't report back\./);
            expect(notices(a.events).join("\n")).not.toContain("Stopped waiting for");
        } finally { restore(); }
    });

    test("a timeout shorter than the default grace ends the wait at that timeout", async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        process.env.FAKE_TIMEOUT = "300";
        const restore = timing({});
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 4000);
        try {
            const a = await makeAgent({ provider: "claude-code" });
            const start = Date.now();
            expect(await a.run("run the suite", abort.signal)).toBe("done");
            expect(Date.now() - start).toBeGreaterThanOrEqual(300);
            expect(notices(a.events).join("\n")).toContain("its background timeout of 1s ran out");
        } finally { clearTimeout(timer); restore(); }
    });

    test("without a timeout the default grace applies, and the model is told to pass one for long jobs", async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        const restore = timing({ commandWaitMs: 150, commandMaxTimeoutMs: 60_000 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            const start = Date.now();
            expect(await a.run("run the suite")).toBe("done");
            expect(Date.now() - start).toBeGreaterThanOrEqual(150);
            expect(notices(a.events).join("\n")).toContain("background grace expired after 0.15s");
            expect(prompt()).toContain("until its own `timeout` runs out, counted from its start (at most 1 min)");
            expect(prompt()).toContain("up to 0.15 seconds after the answer");
            expect(prompt()).toContain("pass `timeout` with `run_in_background`");
        } finally { restore(); }
    });

    for (const sec of [0, 0.05]) test(`backgroundWaitSec ${sec} replaces only the default: a command's own timeout still holds`, async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_TIMEOUT = "3600000";
        process.env.FAKE_SHELL_MS = "300";
        const restore = timing({});
        try {
            const a = await makeAgent({ provider: "claude-code", settings: { claudeCode: { backgroundWaitSec: sec } } });
            expect(await a.run("run the suite")).toBe("done");
            expect(JSON.stringify(a.session.messages)).toContain("Background checks passed.");
            expect(notices(a.events).some((n) => n.includes("Stopped"))).toBe(false);
            expect(prompt()).toContain(`up to ${sec} seconds after the answer`);
        } finally { restore(); }
    });

    test("at the overall cap a sub-agent waits while a command within its timeout runs on, then is stopped", async () => {
        process.env.FAKE_SCENARIO = "shell-background-mixed";
        process.env.FAKE_TIMEOUT = "3600000";
        process.env.FAKE_SHELL_MS = "600";
        process.env.FAKE_BACKGROUND_MS = "10000";
        const restore = timing({ commandWaitMs: 50, maxWaitMs: 250 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            const start = Date.now();
            expect(await a.run("start both")).toBe("done");
            expect(Date.now() - start).toBeLessThan(5000);
            expect(stops()).toEqual(["agent-1"]);
            expect(notices(a.events).join("\n")).toMatch(/Cavvy stopped 1 background sub-agent \(Map auth\) after waiting 1s, its limit for background work\. It won't report back\./);
            expect(notices(a.events).some((n) => /stopped.*Wait for checks/i.test(n))).toBe(false);
            expect(JSON.stringify(a.session.messages)).toContain("Background checks passed.");
            expect(a.events.some((e) => e.type === "subagent" && e.event.type === "turn_end" && e.event.reason === "aborted")).toBe(true);
            expect(JSON.stringify(a.session.messages.at(-1))).toContain("sub-agent: Map auth");
        } finally { restore(); }
    });

    test("at the overall cap a sub-agent whose own command is within its timeout isn't stopped (that would end the command)", async () => {
        process.env.FAKE_SCENARIO = "shell-background-nested";
        process.env.FAKE_TIMEOUT = "3600000";
        process.env.FAKE_SHELL_MS = "600";
        process.env.FAKE_BACKGROUND_MS = "10000";
        const restore = timing({ commandWaitMs: 50, maxWaitMs: 250 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            const start = Date.now();
            expect(await a.run("start the agent")).toBe("done");
            expect(Date.now() - start).toBeLessThan(5000);
            // The command ran to its end and reported; only then was the sub-agent, now past the cap, stopped.
            expect(JSON.stringify(a.session.messages)).toContain("Background checks passed.");
            expect(notices(a.events).some((n) => /stopped.*Wait for checks/i.test(n))).toBe(false);
            expect(stops()).toEqual(["agent-1"]);
        } finally { restore(); }
    });

    test("a command's grace running out while a sub-agent's report is due stops the command and waits for that report (#308)", async () => {
        process.env.FAKE_SCENARIO = "shell-background-mixed";
        process.env.FAKE_BACKGROUND_MS = "50";
        process.env.FAKE_WAKE_START_MS = "600";
        const restore = timing({ commandWaitMs: 250, settleMs: 3000 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            expect(await a.run("start both")).toBe("done");
            expect(stops()).toEqual(["background-1"]);
            expect(JSON.stringify(a.session.messages)).toContain("The explorer reported back");
        } finally { restore(); }
    });

    // What the fake did and was sent, in order: the shell leaving the list and its notification, each turn's start, the message.
    const timeline = () => logLines().flatMap((l) => (l.shell ? [`shell ${l.shell}`] : l.init ? [`init ${l.init}`] : JSON.stringify(l.received ?? "").includes("also check the docs") ? ["message"] : []));

    test("a message the user sent before a finished command's notification came doesn't take that command's report (#308)", async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_SECOND_SCENARIO = "none";
        process.env.FAKE_SHELL_MS = "400";
        process.env.FAKE_SHELL_NOTIFY_MS = "600";
        process.env.FAKE_SHELL_NOTIFY_AFTER_PROMPT = "1";
        // No polls while it waits: the message goes when the command leaves Claude Code's list, before its notification.
        const restore = timing({ settleMs: 3000, pollMs: 60_000 });
        let sent = false;
        try {
            const a = await makeAgent({
                provider: "claude-code",
                // Once the command has left Claude Code's list.
                drainQueued: () => (!sent && logLines().some((l) => l.shell === "left") ? ((sent = true), ["also check the docs"]) : []),
            });
            expect(await a.run("run the checks")).toBe("done");
            expect(timeline()).toEqual(["init 1", "shell left", "message", "init 2", "shell notified"]);
            expect(userTexts().some((t) => t.includes("also check the docs"))).toBe(true);
            expect(JSON.stringify(a.session.messages)).toContain("Background checks passed.");
        } finally { restore(); }
    });

    test("a message sent before a finished command's notification, whose turn starts after it, doesn't take that command's report (#308)", async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_SECOND_SCENARIO = "none";
        process.env.FAKE_SHELL_MS = "400";
        process.env.FAKE_SHELL_NOTIFY_MS = "300";
        process.env.FAKE_SHELL_NOTIFY_AFTER_PROMPT = "1";
        // Each turn starts (its init) this long after its prompt: the notification comes between the message and its turn.
        process.env.FAKE_INIT_DELAY_MS = "700";
        const restore = timing({ settleMs: 3000, pollMs: 60_000 });
        let sent = false;
        try {
            const a = await makeAgent({
                provider: "claude-code",
                drainQueued: () => (!sent && logLines().some((l) => l.shell === "left") ? ((sent = true), ["also check the docs"]) : []),
            });
            expect(await a.run("run the checks")).toBe("done");
            expect(timeline()).toEqual(["init 1", "shell left", "message", "shell notified", "init 2"]);
            expect(JSON.stringify(a.session.messages)).toContain("Background checks passed.");
        } finally { restore(); }
    });

    test("a recognized server is stopped at the answer even with a timeout", async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        process.env.FAKE_COMMAND = "bun run dev";
        process.env.FAKE_TIMEOUT = "3600000";
        const a = await makeAgent({ provider: "claude-code" });
        const start = Date.now();
        expect(await a.run("start the server")).toBe("done");
        expect(Date.now() - start).toBeLessThan(3000);
        expect(a.events.some((e) => e.type === "activity" && e.text?.includes("Waiting for"))).toBe(false);
        expect(notices(a.events).join("\n")).toContain("recognized long-lived server/watcher");
    });

    test("Esc stops a command still within its own timeout", async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        process.env.FAKE_TIMEOUT = "3600000";
        const a = await makeAgent({ provider: "claude-code" });
        const ac = new AbortController();
        const done = a.run("run the suite", ac.signal);
        while (!a.events.some((e) => e.type === "activity" && e.text?.includes("Waiting for background command"))) await Bun.sleep(10);
        const start = Date.now();
        ac.abort();
        expect(await done).toBe("aborted");
        expect(Date.now() - start).toBeLessThan(1500);
        expect(notices(a.events).join("\n")).toMatch(/Stopped 1 background task \(Wait for checks\) when you pressed Esc\. It won't report back\./);
    });
});

describe("Claude Code reviewed grace fixes", () => {
    test("repeated Monitor report turns cannot extend the overall background cap", async () => {
        process.env.FAKE_SCENARIO = "monitor-repeated-reports";
        const saved = { ...backgroundTiming };
        // The commands' cap alone, sub-agents uncapped as by default: a monitor that keeps reporting still stops.
        Object.assign(backgroundTiming, { commandsMaxWaitMs: 350, pollMs: 10 });
        const abort = new AbortController();
        const timeout = setTimeout(() => abort.abort(), 4000);
        try {
            const a = await makeAgent({ provider: "claude-code", settings: { claudeCode: { backgroundWaitSec: 0.2 } } });
            const outcome = await a.run("monitor checks", abort.signal);
            expect(outcome).toBe("done");
            expect(JSON.stringify(a.session.messages)).toContain("Monitor notification 2.");
            expect(notices(a.events).join("\n")).toMatch(/Cavvy stopped 1 background task \(Watch checks\) after waiting 1s, its limit for background work, and Claude Code with it\./);
            expect(notices(a.events).join("\n")).not.toContain("grace expired");
            expect(a.session.messages.at(-1)).toMatchObject({ role: "user", meta: { kind: "reminder" } });
            expect(JSON.stringify(a.session.messages.at(-1))).toContain("background monitor: Watch checks");
            process.env.FAKE_SCENARIO = "none";
            const b = await makeAgent({ provider: "claude-code", session: a.session });
            expect(await b.run("continue")).toBe("done");
            expect(userTexts().at(-1)).toContain("Cavvy stopped these Claude Code background tasks: background monitor: Watch checks");
        } finally {
            clearTimeout(timeout);
            Object.assign(backgroundTiming, saved);
        }
    });

    for (const flags of ["--watch=false", "--watch=0", '--watch="false"', "--watch='0'", "--no-watch", "--watch --no-watch", "--watch --watch=false", "--watch=true --watch=0"]) test(`disabled watch flags preserve finite command results: ${flags}`, async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_COMMAND = `npm test -- ${flags}`;
        const a = await makeAgent({ provider: "claude-code" });
        expect(await a.run("run tests")).toBe("done");
        expect(JSON.stringify(a.session.messages)).toContain("Background checks passed.");
        expect(notices(a.events).some((n) => n.includes("recognized long-lived"))).toBe(false);
    });

    test("only enabling watch flags count, with the last flag taking precedence", async () => {
        const { longLivedClaudeCommand } = await import("../src/backends/claude-code");
        for (const flags of ["--watch", "--watch=true", "--watch=src", "--no-watch --watch", "--watch=0 --watch=src"]) expect(longLivedClaudeCommand(`npm test -- ${flags}`)).toBe(true);
        expect(longLivedClaudeCommand("npm test -- --watch=")).toBe(false);
    });

    test("a command listed after the commands' cap has passed for the wait still gets its own full cap", async () => {
        process.env.FAKE_SCENARIO = "shell-cap-late";
        process.env.FAKE_BACKGROUND_MS = "1200";
        const saved = { ...backgroundTiming };
        Object.assign(backgroundTiming, { commandsMaxWaitMs: 300, pollMs: 10 });
        try {
            const a = await makeAgent({ provider: "claude-code", settings: { claudeCode: { backgroundWaitSec: 5 } } });
            expect(await a.run("start the agent")).toBe("done");
            expect(JSON.stringify(a.session.messages)).toContain("Command B completed with its results.");
            expect(notices(a.events).some((n) => /Stopped.*Command B/.test(n))).toBe(false);
            expect(received().filter((m) => m.request?.subtype === "stop_task").map((m) => m.request.task_id)).toEqual([]);
        } finally { Object.assign(backgroundTiming, saved); }
    });

    for (const scenario of ["shell-grace-queued", "shell-grace-turn", "shell-grace-overlap", "shell-grace-replace", "shell-grace-renew"]) test(`${scenario}: each task gets its own full grace after its answer`, async () => {
        process.env.FAKE_SCENARIO = scenario;
        const saved = { ...backgroundTiming };
        backgroundTiming.pollMs = 10;
        let queueReady = false;
        let sent = false;
        try {
            const a = await makeAgent({ provider: "claude-code", settings: { claudeCode: { backgroundWaitSec: 0.3 } }, drainQueued: () => {
                if (!queueReady || sent) return [];
                sent = true;
                return ["start command B"];
            } });
            const done = a.run("start command A");
            if (scenario === "shell-grace-queued") {
                while (!a.events.some((e) => e.type === "activity" && e.text?.includes("Command A"))) await Bun.sleep(5);
                queueReady = true;
            }
            expect(await done).toBe("done");
            expect(JSON.stringify(a.session.messages)).toContain("Command B completed with its results.");
            expect(notices(a.events).some((n) => /Stopped.*Command B/.test(n))).toBe(false);
            const stops = received().filter((m) => m.request?.subtype === "stop_task").map((m) => m.request.task_id);
            expect(stops).toEqual(scenario === "shell-grace-overlap" ? ["A"] : []);
        } finally { Object.assign(backgroundTiming, saved); }
    });
});

// A message to steer with goes into Codex's running turn as it's sent (turn/steer), not at the turn's end.
describe("Codex mid-turn steering", () => {
    const turnStarts = () => received().filter((m) => m.method === "turn/start").map((m) => m.params);
    const steers = () => received().filter((m) => m.method === "turn/steer").map((m) => m.params);
    const until = async (ok: () => boolean, ms = 4000) => {
        for (const end = Date.now() + ms; !ok(); ) {
            if (Date.now() > end) throw new Error("timed out");
            await Bun.sleep(5);
        }
    };
    /** What the session holds, as role: text. */
    const transcript = (session: InstanceType<typeof Session>) => session.messages.map((m) => `${m.role}: ${m.content.map((c) => (c as any).text ?? "").join(" ").replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, "").trim()}`);

    test("steered while the turn runs: turn/steer to that turn, recorded after what it said so far, and no second turn", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_STEER_WAKES = "1";
        const host: string[] = [];
        const a = await makeAgent({ provider: "codex", drainQueued: () => host.splice(0) });
        const done = a.run("start");
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        await Bun.sleep(50);
        host.push("also check y");
        a.agent.queueChanged();
        expect(await done).toBe("done");
        expect(steers()).toHaveLength(1);
        expect(steers()[0]).toMatchObject({ threadId: "thr-new", expectedTurnId: "turn-1", input: [{ type: "text", text: "also check y" }] });
        expect(turnStarts()).toHaveLength(1);
        expect(transcript(a.session)).toEqual(["user: start", "assistant: Running it.", "user: also check y", "assistant: Heard: also check y"]);
        expect(a.session.messages[2]!.meta?.kind).toBe("prompt");
    });

    const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const imageItem = { type: "image", url: `data:image/png;base64,${PIXEL}` };
    const OTHER = Buffer.from("another picture").toString("base64");
    type Attached = import("../src/providers/types").AttachedPart;
    const image = (data = PIXEL): Attached => ({ type: "image", mediaType: "image/png", data });
    const imagesIn = (input: any[]) => input.filter((i: any) => i.type === "image");
    /** Every image Codex took: in the turns it started, and in the steers it accepted (`accepted`: none were refused). */
    const delivered = (accepted: boolean) => [...turnStarts().flatMap((t) => imagesIn(t.input)), ...(accepted ? steers().flatMap((s) => imagesIn(s.input)) : [])];
    /** The session's messages with an image in them. */
    const withImages = (session: InstanceType<typeof Session>) => session.messages.filter((m) => m.content.some((p) => p.type === "image"));

    /**
     * The runtime's queue as it hands over to an agent CLI (Runtime.drainQueued): one with only words leaves it when
     * taken; one with attachments goes alone, and leaves it (recorded) only once Codex has it (Admitted.transaction).
     */
    function queue() {
        const items: { text: string; attachments?: Attached[] }[] = [];
        const recorded: string[] = [];
        const drainQueued = async (record?: () => void) => {
            const words = items.filter((q) => !q.attachments?.length);
            if (words.length) {
                for (const q of words) items.splice(items.indexOf(q), 1);
                record?.();
                return words.map((q) => q.text);
            }
            const q = items[0];
            if (!q) return [];
            let open = true;
            const transaction = {
                accepted: () => {
                    if (!open) return false;
                    open = false;
                    items.splice(items.indexOf(q), 1);
                    record?.();
                    recorded.push(q.text);
                    return true;
                },
                refused: () => void (open = false),
            };
            return [{ text: q.text, admission: "go" as const, attachments: q.attachments, transaction }];
        };
        return { items, recorded, drainQueued };
    }

    test("steered with an image while the turn runs: Codex accepts it, and only then does it leave the queue, recorded with its image", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_STEER_WAKES = "1";
        const q = queue();
        const a = await makeAgent({ provider: "codex", drainQueued: q.drainQueued });
        const done = a.run("start");
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        await Bun.sleep(50);
        q.items.push({ text: "look at this", attachments: [image()] });
        a.agent.queueChanged();
        expect(await done).toBe("done");
        expect(steers()).toHaveLength(1);
        expect(steers()[0]!.input).toEqual([{ type: "text", text: "look at this", text_elements: [] }, imageItem]);
        expect(turnStarts()).toHaveLength(1);
        expect(q.items).toEqual([]);
        expect(q.recorded).toEqual(["look at this"]);
        const m = a.session.messages.find((x) => x.role === "user" && JSON.stringify(x.content).includes("look at this"))!;
        expect(m.content.filter((p) => p.type === "image")).toEqual([image()]);
        expect(m.meta?.kind).toBe("prompt");
        expect(delivered(true)).toEqual([imageItem]);
    });

    test("a steer's text file and PDF go to Codex as turn/start sends them: the file as text, the PDF as a note (it has no document item)", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_STEER_WAKES = "1";
        const pdf = Buffer.from("%PDF-1.4\n%%EOF\n").toString("base64");
        const q = queue();
        const a = await makeAgent({ provider: "codex", drainQueued: q.drainQueued });
        const done = a.run("start");
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        await Bun.sleep(50);
        q.items.push({ text: "see these", attachments: [{ type: "file", kind: "text", name: "notes.md", size: 9, lines: 1, text: "# notes\n" }, { type: "file", kind: "pdf", name: "spec.pdf", size: 14, mediaType: "application/pdf", data: pdf }] });
        a.agent.queueChanged();
        expect(await done).toBe("done");
        const input = steers()[0]!.input;
        expect(input.map((i: any) => i.type)).toEqual(["text"]);
        expect(input[0].text).toStartWith("see these");
        expect(input[0].text).toContain("# notes");
        expect(input[0].text).toContain("spec.pdf");
        expect(input[0].text).not.toContain(pdf);
        expect(q.recorded).toEqual(["see these"]);
    });

    // Review of e47c004c, finding 1: an image sent with no words was a steer with nothing in it.
    test("an image steered with no words: turn/steer carries the image alone", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_STEER_WAKES = "1";
        const q = queue();
        const a = await makeAgent({ provider: "codex", drainQueued: q.drainQueued });
        const done = a.run("start");
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        await Bun.sleep(50);
        q.items.push({ text: "", attachments: [image()] });
        a.agent.queueChanged();
        expect(await done).toBe("done");
        expect(steers()).toHaveLength(1);
        expect(steers()[0]!.input).toEqual([imageItem]);
        expect(delivered(true)).toEqual([imageItem]);
    });

    // Finding 2: what's attached belongs to one message, not to every message with the same words.
    test("the same words steered again without an image don't send the first one's image again", async () => {
        // The turn goes on after each steer (no FAKE_STEER_WAKES), so both go into it.
        process.env.FAKE_SCENARIO = "slow";
        const q = queue();
        const ac = new AbortController();
        const a = await makeAgent({ provider: "codex", drainQueued: q.drainQueued });
        const done = a.run("start", ac.signal);
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        await Bun.sleep(50);
        q.items.push({ text: "check this", attachments: [image()] });
        a.agent.queueChanged();
        await until(() => steers().length === 1);
        q.items.push({ text: "check this" });
        a.agent.queueChanged();
        await until(() => steers().length === 2);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(steers()[0]!.input).toEqual([{ type: "text", text: "check this", text_elements: [] }, imageItem]);
        expect(steers()[1]!.input).toEqual([{ type: "text", text: "check this", text_elements: [] }]);
    });

    /** A turn whose steer with an image Codex refuses (its turn just ended): the run ends, the message still queued. */
    async function refused(o: { settings?: any } = {}) {
        process.env.FAKE_SCENARIO = "steps";
        process.env.FAKE_STEER_FAIL = "1";
        process.env.FAKE_SLOW_TURN_START = "200";
        const q = queue();
        const a = await makeAgent({ provider: "codex", drainQueued: q.drainQueued, ...o });
        const done = a.run("start");
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        q.items.push({ text: "late words", attachments: [image()] });
        a.agent.queueChanged();
        return { a, q, done };
    }
    /** What the runtime does with it after the run: a prompt of its own, with its image. */
    const ownPrompt = (a: Awaited<ReturnType<typeof refused>>["a"], q: Awaited<ReturnType<typeof refused>>["q"]) => {
        const m = q.items.shift()!;
        return a.agent.run([{ type: "text", text: m.text }, ...m.attachments!], { signal: new AbortController().signal });
    };

    // Rounds 2 and 3 of the review: a steer with attachments is the queue's until Codex has it, so nothing of it is
    // kept anywhere else, to be lost or sent twice.
    test("a steer with an image Codex refuses stays queued, image and all, and nothing of it is recorded; then it goes once, as its own prompt", async () => {
        const { a, q, done } = await refused();
        expect(await done).toBe("done");
        expect(steers()).toHaveLength(1);
        expect(imagesIn(steers()[0]!.input)).toEqual([imageItem]);
        // Not taken into the next turn either: the run ended, and the message is the queue's.
        expect(turnStarts()).toHaveLength(1);
        expect(q.items).toEqual([{ text: "late words", attachments: [image()] }]);
        expect(q.recorded).toEqual([]);
        expect(withImages(a.session)).toEqual([]);
        expect(JSON.stringify(a.session.messages)).not.toContain("late words");
        expect(await ownPrompt(a, q)).toBe("done");
        expect(delivered(false)).toEqual([imageItem]);
    });

    test("one with an image queued as the turn ends isn't taken into the next turn (nor into a turn Codex starts for a goal): it stays queued", async () => {
        process.env.FAKE_SCENARIO = "steps";
        const q = queue();
        // Waiting before the turn ends: the end of the turn drains it (no steer is tried).
        q.items.push({ text: "with a picture", attachments: [image()] });
        const a = await makeAgent({ provider: "codex", drainQueued: q.drainQueued });
        expect(await a.run("start")).toBe("done");
        expect(turnStarts()).toHaveLength(1);
        expect(steers()).toEqual([]);
        expect(q.items).toHaveLength(1);
        expect(withImages(a.session)).toEqual([]);
    });

    test("two refused steers with the same words and different images both stay queued, each with its own image", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_STEER_FAIL = "1";
        const q = queue();
        const ac = new AbortController();
        const a = await makeAgent({ provider: "codex", drainQueued: q.drainQueued });
        const done = a.run("start", ac.signal);
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        await Bun.sleep(50);
        q.items.push({ text: "check this", attachments: [image()] });
        a.agent.queueChanged();
        await until(() => steers().length === 1);
        q.items.push({ text: "check this", attachments: [image(OTHER)] });
        a.agent.queueChanged();
        await until(() => steers().length === 2);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(q.items).toEqual([{ text: "check this", attachments: [image()] }, { text: "check this", attachments: [image(OTHER)] }]);
        expect(withImages(a.session)).toEqual([]);
    });

    test("a refused steer's image waits, queued, through a prompt Codex never started (it couldn't start), and goes once after", async () => {
        const { a, q, done } = await refused();
        expect(await done).toBe("done");
        delete process.env.FAKE_SCENARIO;
        delete process.env.FAKE_STEER_FAIL;
        process.env.FAKE_ACCOUNT = "none";
        expect(await a.run("try this")).toBe("error");
        expect(q.items).toHaveLength(1);
        delete process.env.FAKE_ACCOUNT;
        expect(await a.run("again")).toBe("done");
        expect(delivered(false)).toEqual([]);
        expect(await ownPrompt(a, q)).toBe("done");
        expect(delivered(false)).toEqual([imageItem]);
    });

    test("a refused steer's image isn't in a Stop hook's continuation: it stays queued, and goes once after", async () => {
        const counter = join(tempDir(), "stopped");
        const settings = { hooks: { Stop: [{ command: `[ -e '${counter}' ] && exit 0; touch '${counter}'; echo 'keep going' >&2; exit 2` }] } };
        const { a, q, done } = await refused({ settings });
        expect(await done).toBe("done");
        expect(existsSync(counter)).toBe(true);
        // The continuation is a turn of its own, without the image.
        expect(turnStarts()).toHaveLength(2);
        expect(delivered(false)).toEqual([]);
        expect(q.items).toHaveLength(1);
        delete process.env.FAKE_STEER_FAIL;
        expect(await ownPrompt(a, q)).toBe("done");
        expect(delivered(false)).toEqual([imageItem]);
    });

    test("a refused steer's image is the queue's through Codex's compaction: nothing of it is in the history to lose, and it goes once after", async () => {
        const { a, q, done } = await refused();
        expect(await done).toBe("done");
        delete process.env.FAKE_SCENARIO;
        delete process.env.FAKE_STEER_FAIL;
        expect(await a.agent.compact({ auto: false, signal: new AbortController().signal })).toBe(true);
        expect(q.items).toHaveLength(1);
        expect(await ownPrompt(a, q)).toBe("done");
        expect(delivered(false)).toEqual([imageItem]);
    });

    test("a wake while the turn runs steers it at once, marked as Cavvy's and not as a prompt", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_STEER_WAKES = "1";
        const wakes = new WakeQueue({ coalesceMs: 0 });
        const a = await makeAgent({ provider: "codex", drainQueued: () => [], wakes });
        const done = a.run("start");
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        await Bun.sleep(50);
        wakes.push({ source: "pull-request", key: "pr:acme/app#12", label: "PR #12: checks failed", text: "- Checks failed: test" });
        expect(await done).toBe("done");
        expect(steers()).toHaveLength(1);
        const sent = steers()[0]!.input[0].text as string;
        expect(sent).toContain("- Checks failed: test");
        expect(sent).toContain("not the user");
        expect(turnStarts()).toHaveLength(1);
        const m = a.session.messages.find((x) => JSON.stringify(x.content).includes("Checks failed: test"))!;
        expect(m.meta?.kind).toBe("reminder");
        expect(notices(a.events)).toContain("info: ↻ PR #12: checks failed");
        expect(wakes.size).toBe(0);
        wakes.dispose();
    });

    test("nothing waiting: a nudge takes nothing and sends nothing", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_STEER_WAKES = "1";
        const a = await makeAgent({ provider: "codex", drainQueued: () => [] });
        const ac = new AbortController();
        const done = a.run("start", ac.signal);
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        a.agent.queueChanged();
        await Bun.sleep(50);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(steers()).toEqual([]);
    });

    test("sent while the turn is starting: steered once Codex says which turn it is", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_STEER_WAKES = "1";
        process.env.FAKE_SLOW_TURN_START = "300";
        const host: string[] = [];
        const a = await makeAgent({ provider: "codex", drainQueued: () => host.splice(0) });
        const done = a.run("start");
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        host.push("early words");
        a.agent.queueChanged();
        expect(await done).toBe("done");
        expect(steers().map((s) => s.expectedTurnId)).toEqual(["turn-1"]);
        expect(turnStarts()).toHaveLength(1);
    });

    test("a steer Codex refuses (its turn just ended) starts the next turn, once", async () => {
        process.env.FAKE_SCENARIO = "steps";
        process.env.FAKE_STEER_FAIL = "1";
        process.env.FAKE_SLOW_TURN_START = "200";
        const host: string[] = [];
        const ac = new AbortController();
        const a = await makeAgent({ provider: "codex", drainQueued: () => host.splice(0) });
        const done = a.run("start", ac.signal);
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        host.push("late words");
        a.agent.queueChanged();
        expect(await done).toBe("done");
        expect(steers()).toHaveLength(1);
        expect(turnStarts()).toHaveLength(2);
        expect(turnStarts()[1].input.at(-1).text).toEndWith("late words");
        // Recorded once, as the prompt it was.
        expect(transcript(a.session).filter((l) => l === "user: late words")).toHaveLength(1);
    });

    test("a steer Codex refused before the turn was stopped isn't lost: the thread's next turn starts with it", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_STEER_FAIL = "1";
        const host: string[] = [];
        const ac = new AbortController();
        const a = await makeAgent({ provider: "codex", drainQueued: () => host.splice(0) });
        const done = a.run("start", ac.signal);
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        await Bun.sleep(50);
        host.push("refused words");
        a.agent.queueChanged();
        await until(() => steers().length === 1);
        await Bun.sleep(20);
        ac.abort();
        expect(await done).toBe("aborted");
        expect(turnStarts()).toHaveLength(1);
        delete process.env.FAKE_SCENARIO;
        expect(await a.run("next")).toBe("done");
        expect(turnStarts()).toHaveLength(2);
        expect(turnStarts()[1].input.at(-1).text).toContain("refused words");
        expect(turnStarts()[1].input.at(-1).text).toEndWith("next");
        expect(transcript(a.session).filter((l) => l === "user: refused words")).toHaveLength(1);
    });

    test("a refused steer still reaches Codex after Cavvy restarts: it's saved in the session, past what Codex has seen", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_STEER_FAIL = "1";
        const host: string[] = [];
        const ac = new AbortController();
        const session = Session.create(cwd, { persist: true });
        const a = await makeAgent({ provider: "codex", session, drainQueued: () => host.splice(0) });
        const done = a.run("start", ac.signal);
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        await Bun.sleep(50);
        host.push("refused before restart");
        a.agent.queueChanged();
        await until(() => steers().length === 1);
        await Bun.sleep(20);
        ac.abort();
        expect(await done).toBe("aborted");
        const path = session.path;
        session.release();
        // A new process: a new Codex client and the session read back from disk.
        forgetClient("codex");
        delete process.env.FAKE_SCENARIO;
        const b = await makeAgent({ provider: "codex", session: Session.load(path) });
        expect(await b.run("next")).toBe("done");
        expect(turnStarts()).toHaveLength(2);
        expect(turnStarts()[1].input.at(-1).text).toContain("refused before restart");
        expect(turnStarts()[1].input.at(-1).text).toEndWith("next");
    });

    test("a message taken when the turn ends is recorded after that turn's words, not before them", async () => {
        const waiting = [["and then this"]];
        const a = await makeAgent({ provider: "codex", drainQueued: () => waiting.shift() ?? [] });
        expect(await a.run("first")).toBe("done");
        const t = transcript(a.session);
        expect(t[0]).toBe("user: first");
        expect(t.indexOf("user: and then this")).toBeGreaterThan(t.findIndex((l) => l.startsWith("assistant: Running it.")));
        expect(t.at(-1)).toStartWith("assistant: Running it.");
        expect(turnStarts()).toHaveLength(2);
    });

    test("after an interrupt nothing is steered", async () => {
        process.env.FAKE_SCENARIO = "slow";
        process.env.FAKE_STEER_WAKES = "1";
        const host: string[] = [];
        const ac = new AbortController();
        const a = await makeAgent({ provider: "codex", drainQueued: () => host.splice(0) });
        const done = a.run("start", ac.signal);
        await until(() => logLines().some((l) => l.received?.method === "turn/start"));
        ac.abort();
        host.push("too late");
        a.agent.queueChanged();
        expect(await done).toBe("aborted");
        expect(steers()).toEqual([]);
        expect(host).toEqual(["too late"]);
    });
});

// Round 4 of #299's review: a steer with attachments to Claude Code is the queue's until it's written to its stdin.
describe("Claude Code: a steer with attachments", () => {
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const image = { type: "image" as const, mediaType: "image/png", data: PNG };
    /** The runtime's queue, handing over one message with an image as a transaction (Admitted.transaction). */
    function attached(text: () => string) {
        const queue = { offered: 0, accepted: 0, refused: 0, left: true };
        const drainQueued = async () => {
            if (!queue.left) return [];
            queue.offered++;
            let open = true;
            const transaction = {
                accepted: () => (open ? ((open = false), (queue.left = false), queue.accepted++, true) : false),
                refused: () => void (open && ((open = false), queue.refused++)),
            };
            return [{ text: text(), admission: "go" as const, attachments: [image], transaction }];
        };
        return { queue, drainQueued };
    }
    const sentImages = () => received().filter((m) => m.type === "user").flatMap((m) => (Array.isArray(m.message?.content) ? m.message.content.filter((b: any) => b.type === "image") : []));

    test("JsonLinesProcess.send says when a line couldn't be written: the process is gone", async () => {
        const { JsonLinesProcess } = await import("../src/backends/cli");
        const p = new JsonLinesProcess("/bin/sh", ["-c", "exit 0"], { cwd, env: process.env as Record<string, string> });
        await p.exited;
        await Bun.sleep(20);
        expect(await p.send({ type: "user" })).toBe(false);
    });

    // A real pipe: a line bigger than it holds (a 2 MB image) is written only once the reader has taken it all.
    const big = { type: "user", message: { content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "x".repeat(2 * 1024 * 1024) } }] } };
    test("JsonLinesProcess.send of a 2 MB line to a process that exits without reading it: false, once that's known", async () => {
        const { JsonLinesProcess } = await import("../src/backends/cli");
        const p = new JsonLinesProcess("/bin/sh", ["-c", "sleep 0.3"], { cwd, env: process.env as Record<string, string> });
        expect(await p.send(big)).toBe(false);
        await p.exited;
    });

    test("JsonLinesProcess.send of a 2 MB line to a process that reads it: true, and it got all of it", async () => {
        const { JsonLinesProcess } = await import("../src/backends/cli");
        const out = join(tempDir(), "got");
        const p = new JsonLinesProcess("/bin/sh", ["-c", `cat > '${out}'`], { cwd, env: process.env as Record<string, string> });
        expect(await p.send(big)).toBe(true);
        p.end();
        await p.exited;
        expect(readFileSync(out, "utf-8")).toBe(JSON.stringify(big) + "\n");
    });

    test("one whose write to stdin fails (Claude Code went away: EPIPE) isn't accepted: it stays queued, nothing recorded", async () => {
        process.env.FAKE_SCENARIO = "steering";
        const { JsonLinesProcess } = await import("../src/backends/cli");
        const send = JsonLinesProcess.prototype.send;
        // As stdin throwing EPIPE: the line with the image isn't written.
        JsonLinesProcess.prototype.send = async function (this: InstanceType<typeof JsonLinesProcess>, obj: any) {
            return obj?.type === "user" && JSON.stringify(obj).includes('"type":"image"') ? false : send.call(this, obj);
        };
        try {
            const q = attached(() => "look at this");
            const a = await makeAgent({ provider: "claude-code", drainQueued: q.drainQueued });
            expect(await a.run("start")).toBe("done");
            expect(q.queue.offered).toBeGreaterThan(0);
            expect(q.queue.accepted).toBe(0);
            expect(q.queue.left).toBe(true);
            expect(a.session.messages.some((m) => m.content.some((p) => p.type === "image"))).toBe(false);
        } finally {
            JsonLinesProcess.prototype.send = send;
        }
    });

    test("one in the very words of a wake the turn took is still the user's: its image goes, and it's accepted", async () => {
        process.env.FAKE_SCENARIO = "steering-many";
        const wakes = new WakeQueue({ coalesceMs: 60_000 });
        wakes.push({ source: "pull-request", label: "PR #12: new comment", text: "- bob: \"please rename it\"" });
        let a!: Awaited<ReturnType<typeof makeAgent>>;
        // Offered once the wake is in: its text, word for word.
        const wakeText = () => {
            const m = a.session.messages.find((x) => x.role === "user" && x.meta?.kind === "reminder" && JSON.stringify(x.content).includes("please rename it"));
            return m ? (m.content[0] as { text: string }).text : "";
        };
        const q = attached(wakeText);
        const drain = q.drainQueued;
        a = await makeAgent({ provider: "claude-code", wakes, drainQueued: async () => (wakeText() ? drain() : []) });
        expect(await a.run("start")).toBe("done");
        expect(q.queue.accepted).toBe(1);
        expect(sentImages()).toEqual([{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }]);
        wakes.dispose();
    });
});

const { paths } = await import("../src/config/paths");
describe("Cavvy's agents on Claude Code", () => {
    const agentLogs = () => logLines().filter((l) => "agents" in l);
    function writeAgents() {
        mkdirSync(paths.userAgents(), { recursive: true });
        writeFileSync(join(paths.userAgents(), "mine.md"), "---\nname: mine\ndescription: Mine\nmaxTurns: 3\n---\nBe brief.\n");
        writeFileSync(join(paths.userAgents(), "gpt.md"), "---\nname: gpt\ndescription: On GPT\nmodel: openai:gpt-5\n---\nx\n");
        mkdirSync(join(cwd, ".cavvy", "agents"), { recursive: true });
        writeFileSync(join(cwd, ".cavvy", "agents", "repo.md"), "---\nname: repo\ndescription: The repo's\n---\ny\n");
    }
    afterEach(() => rmSync(paths.userAgents(), { recursive: true, force: true }));

    test("go to its own Agent tool through --agents: user ones always, the repo's once the user trusts it", async () => {
        writeAgents();
        const a = await makeAgent({ provider: "claude-code" });
        await a.run("go");
        const [first] = agentLogs();
        expect(first.agents).toEqual({ mine: { description: "Mine", prompt: "Be brief.", model: "inherit", maxTurns: 3 } });
        // Read from a file only for the run: it's gone once Claude Code exits.
        expect(existsSync(first.agentsFile)).toBe(false);
        trust.trustFolder(cwd);
        rmSync(LOG, { force: true });
        await a.run("again");
        expect(Object.keys(agentLogs()[0].agents).sort()).toEqual(["mine", "repo"]);
    });

    test("not for read-only sub-agents, or when there are none to pass", async () => {
        writeAgents();
        await (await makeAgent({ provider: "claude-code", readOnly: true })).run("go");
        expect(starts()[0].argv).not.toContain("--agents");
        rmSync(paths.userAgents(), { recursive: true, force: true });
        rmSync(LOG, { force: true });
        await (await makeAgent({ provider: "claude-code" })).run("go");
        expect(starts()[0].argv).not.toContain("--agents");
    });

    test("what a sub-agent asks about: the session's mode, or the agent's own where stricter; a card whenever Claude Code asks, in its own bypass mode too", async () => {
        mkdirSync(paths.userAgents(), { recursive: true });
        writeFileSync(join(paths.userAgents(), "writer.md"), "---\nname: writer\ndescription: Writes\npermissionMode: acceptEdits\n---\nWrite.\n");
        writeFileSync(join(paths.userAgents(), "careful.md"), "---\nname: careful\ndescription: Asks\npermissionMode: default\n---\nWrite.\n");
        process.env.FAKE_SCENARIO = "native-agent-write";
        const answers = () => logLines().flatMap((l) => (l.agentWrite ? [l.agentWrite] : []));
        const run = async (type: string, mode: PermissionMode) => {
            process.env.FAKE_AGENT_TYPE = type;
            rmSync(LOG, { force: true });
            const a = await makeAgent({ provider: "claude-code", mode, ask: () => ({ allow: false }) });
            await a.run("go");
            // Each card says which sub-agent asks: by its task.
            for (const r of a.asked) expect(r.agentLabel).toBe("Write it");
            return { asked: a.asked.length, answer: answers()[0] };
        };
        // Claude Code decided in its own mode that the user should see it: the card, in every mode but bypass.
        expect(await run("writer", "default")).toEqual({ asked: 1, answer: "deny" });
        expect(await run("careful", "acceptEdits")).toEqual({ asked: 1, answer: "deny" });
        expect(await run("general-purpose", "default")).toEqual({ asked: 1, answer: "deny" });
        expect(await run("general-purpose", "acceptEdits")).toEqual({ asked: 1, answer: "deny" });
        // Bypass: Claude Code runs in its own bypass mode, where it asks only what a hook of the user's says to ask
        // about (BackendPermission.ownBypassAsk): that's the user's, a card. An agent stricter than that (careful) asks too.
        expect(await run("general-purpose", "bypassPermissions")).toEqual({ asked: 1, answer: "deny" });
        expect(await run("careful", "bypassPermissions")).toEqual({ asked: 1, answer: "deny" });
        // Plan mode in the session wins over the agent's own.
        expect((await run("writer", "plan")).answer).toBe("deny");
    });

    test("Codex isn't given them", async () => {
        writeAgents();
        await (await makeAgent({ provider: "codex" })).run("go");
        expect(agentLogs()).toEqual([]);
    });
});

describe("Claude Code background tasks: #282 review round 2", () => {
    const stops = () => received().filter((m) => m.request?.subtype === "stop_task").map((m) => m.request.task_id);
    const timing = (t: Partial<typeof backgroundTiming>) => {
        const saved = { ...backgroundTiming };
        Object.assign(backgroundTiming, t);
        return () => Object.assign(backgroundTiming, saved);
    };

    test("a background sub-agent ended by Esc is the user's stop, with Claude Code: not 'Stopped when Cavvy quit', and no notice (A5)", async () => {
        const { taskMeta } = await import("../gui/src/lib/background");
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        const a = await makeAgent({ provider: "claude-code" });
        const bg = (a.agent.state.background = new SessionBackground());
        bg.sync();
        const ac = new AbortController();
        const done = a.run("map auth in the background", ac.signal);
        for (let i = 0; i < 500 && !a.agent.backgroundTasks().some((t) => t.status === "running"); i++) await Bun.sleep(10);
        expect(bg.sync().length).toBe(0);
        ac.abort();
        await done;
        const t = a.agent.backgroundTasks()[0]!;
        expect([t.status, t.byUser, t.lost, t.withProcess]).toEqual(["stopped", true, undefined, undefined]);
        expect(taskMeta(t, [], Date.now(), () => "1s", "Claude Code")).toBe("Stopped · 1s");
        // The user's own stop: no news.
        expect(bg.sync()).toEqual([]);
    });

    test("a background task that goes with Claude Code's process (not Esc, not Cavvy quitting) says so (A5)", async () => {
        const { taskMeta } = await import("../gui/src/lib/background");
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        process.env.FAKE_EXIT_AFTER_MS = "400";
        try {
            const a = await makeAgent({ provider: "claude-code" });
            const bg = (a.agent.state.background = new SessionBackground());
            bg.sync();
            const done = a.run("map auth in the background");
            for (let i = 0; i < 500 && !a.agent.backgroundTasks().some((t) => t.status === "running"); i++) await Bun.sleep(10);
            bg.sync();
            await done;
            const t = a.agent.backgroundTasks()[0]!;
            expect([t.status, t.withProcess, t.lost, t.byUser]).toEqual(["stopped", true, undefined, undefined]);
            expect(taskMeta(t, [], Date.now(), () => "1s", "Claude Code")).toBe("Stopped with Claude Code");
            // Not the user's: it's news.
            expect(bg.sync().map((x) => [x.id, x.status])).toEqual([["toolu_agent", "stopped"]]);
        } finally {
            delete process.env.FAKE_EXIT_AFTER_MS;
        }
    });

    test("if Claude Code's run throws, the background tasks it reported don't stay running (A2)", async () => {
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        let ref: any;
        const a = await makeAgent({
            provider: "claude-code",
            drainQueued: (() => {
                if (ref?.backgroundTasks().some((t: any) => t.status === "running")) throw new Error("host went away");
                return [];
            }) as any,
        });
        ref = a.agent;
        a.agent.state.background = new SessionBackground();
        const r = await Promise.race([a.run("map auth in the background").catch((e) => `threw: ${e.message}`), Bun.sleep(8000).then(() => "stuck")]);
        expect(r).not.toBe("stuck");
        expect(a.agent.backgroundTasks().map((t) => [t.id, t.status, t.withProcess])).toEqual([["toolu_agent", "stopped", true]]);
    });

    test("a Stop of a task its CLI no longer knows, listed running: it's over, and shown stopped (A2)", async () => {
        const a = await makeAgent({ provider: "claude-code" });
        const bg = (a.agent.state.background = new SessionBackground());
        bg.report({ id: "toolu_gone", provider: "claude-code", kind: "agent", label: "Map auth", startedAt: Date.now() - 1000, status: "running", stoppable: true });
        expect(await a.agent.stopBackground(["toolu_gone"])).toEqual({ toolu_gone: "stopped" });
        expect(a.agent.backgroundTasks().map((t) => [t.id, t.status, t.withProcess])).toEqual([["toolu_gone", "stopped", true]]);
    });

    test("overlapping stops of one task ask once: the user's late success stands, and Cavvy's own stop doesn't end the run (B1)", async () => {
        process.env.FAKE_SCENARIO = "shell-background-mixed";
        process.env.FAKE_COMMAND = "sleep 150";
        process.env.FAKE_STOP_TASK = "late";
        // The user's stop times out (300 ms); Cavvy's own stop of it comes at the grace (350 ms, not while the
        // user's is pending); the user's answer comes (500 ms) before Cavvy's own stop would time out.
        process.env.FAKE_STOP_MS = "500";
        process.env.FAKE_BACKGROUND_MS = "1500";
        const restore = timing({ stopTimeoutMs: 300, pollMs: 10 });
        try {
            const a = await makeAgent({ provider: "claude-code", settings: { claudeCode: { backgroundWaitSec: 0.35 } } });
            a.agent.state.background = new SessionBackground();
            const done = a.run("start both");
            for (let i = 0; i < 500 && !a.agent.backgroundTasks().some((t) => t.id === "background-1" && t.status === "running"); i++) await Bun.sleep(5);
            // The user's stop isn't answered in time; Cavvy then stops the same task at its grace; the user's answer comes.
            expect(await a.agent.stopBackground(["background-1"])).toEqual({ "background-1": "timeout" });
            expect(await done).toBe("done");
            expect(stops()).toEqual(["background-1"]);
            expect(notices(a.events).join("\n")).not.toContain("did not confirm a task stop");
            // The sub-agent beside it ran on and reported.
            expect(JSON.stringify(a.session.messages)).toContain("The explorer reported back");
            expect(a.agent.backgroundTasks().map((t) => [t.id, t.status]).sort()).toEqual([["background-1", "stopped"], ["toolu_agent", "done"]]);
        } finally {
            restore();
            delete process.env.FAKE_STOP_MS;
        }
    });

    test("a task that reports back while its stop is pending, then the process exits: its report and its end stand (B2)", async () => {
        process.env.FAKE_SCENARIO = "agent-background-stuck";
        process.env.FAKE_STOP_TASK = "complete-exit";
        const a = await makeAgent({ provider: "claude-code" });
        a.agent.state.background = new SessionBackground();
        const done = a.run("map auth in the background");
        for (let i = 0; i < 500 && !a.agent.backgroundTasks().some((t) => t.status === "running" && t.stoppable); i++) await Bun.sleep(10);
        // It had completed: the stop didn't stop it, it ended on its own.
        expect(await a.agent.stopBackground(["toolu_agent"])).toEqual({ toolu_agent: "ended" });
        await Promise.race([done, Bun.sleep(5000)]);
        expect(a.agent.backgroundTasks().map((t) => [t.id, t.status])).toEqual([["toolu_agent", "done"]]);
        expect(a.events.some((e) => e.type === "subagent" && e.event.type === "text" && e.event.text === "Auth keeps its strategies in one list.")).toBe(true);
        expect(a.events.filter((e) => e.type === "subagent" && e.event.type === "turn_end").map((e: any) => e.event.reason)).toEqual(["done"]);
    });

    test("a sub-agent said to be done, then to have failed: the session is told it failed (B3)", async () => {
        process.env.FAKE_SCENARIO = "agent-fails-later";
        const a = await makeAgent({ provider: "claude-code" });
        const bg = (a.agent.state.background = new SessionBackground());
        const seen: string[] = [];
        bg.onChange(() => {
            const t = bg.get("toolu_agent");
            if (t && seen.at(-1) !== t.status) seen.push(t.status);
        });
        bg.sync();
        await a.run("map auth in the background");
        expect(seen).toEqual(["running", "done", "failed"]);
        expect(a.agent.backgroundTasks().map((t) => [t.id, t.status])).toEqual([["toolu_agent", "failed"]]);
    });
});

describe("Claude Code background tasks: #282 review round 3", () => {
    const stops = () => received().filter((m) => m.request?.subtype === "stop_task").map((m) => m.request.task_id);
    const timing = (t: Partial<typeof backgroundTiming>) => {
        const saved = { ...backgroundTiming };
        Object.assign(backgroundTiming, t);
        return () => Object.assign(backgroundTiming, saved);
    };
    const until = async (pred: () => boolean, ms = 5000) => {
        for (const end = Date.now() + ms; !pred() && Date.now() < end; ) await Bun.sleep(5);
        expect(pred()).toBe(true);
    };
    const running = (a: { agent: InstanceType<typeof Agent> }, id: string) => a.agent.backgroundTasks().some((t) => t.id === id && t.status === "running" && t.stoppable);
    const subagentEnds = (events: AgentEvent[]) => events.flatMap((e: any) => (e.type === "subagent" && e.event.type === "turn_end" ? [e.event.reason] : []));

    for (const answer of ["success", "error"] as const) {
        test(`a background sub-agent that completes as the user's stop is taken (answered ${answer}): it ended on its own, its report turn runs, and that's news (B-R3-1)`, async () => {
            process.env.FAKE_SCENARIO = "agent-background-stuck";
            process.env.FAKE_STOP_TASK = "complete-first";
            process.env.FAKE_FOLLOWUP_MS = "20";
            if (answer === "error") process.env.FAKE_STOP_ANSWER = "error";
            const restore = timing({ pollMs: 10 });
            try {
                const a = await makeAgent({ provider: "claude-code" });
                const bg = (a.agent.state.background = new SessionBackground());
                bg.sync();
                const done = a.run("map auth in the background");
                await until(() => running(a, "toolu_agent"));
                bg.sync();
                // Claude Code said it completed (with its report) before it took the stop: not the user's stop.
                expect(await bg.userStop(["toolu_agent"], () => a.agent.stopBackground(["toolu_agent"]))).toEqual({ toolu_agent: "ended" });
                expect(await Promise.race([done, Bun.sleep(5000).then(() => "stuck")])).toBe("done");
                expect(JSON.stringify(a.session.messages)).toContain("Follow-up: the explorer reported back.");
                expect(a.agent.backgroundTasks().map((t) => [t.id, t.status, t.byUser])).toEqual([["toolu_agent", "done", undefined]]);
                expect(subagentEnds(a.events)).toEqual(["done"]);
                expect(notices(a.events).join("\n")).not.toContain("You stopped");
                expect(bg.sync().map((t) => [t.id, t.status])).toEqual([["toolu_agent", "done"]]);
            } finally {
                restore();
            }
        });

        test(`a background shell that completes as the user's stop is taken (answered ${answer}): its report turn isn't lost, and it's done (B-R3-2)`, async () => {
            process.env.FAKE_SCENARIO = "shell-background-stuck";
            process.env.FAKE_STOP_TASK = "complete-first";
            process.env.FAKE_FOLLOWUP_MS = "20";
            if (answer === "error") process.env.FAKE_STOP_ANSWER = "error";
            // A short settle: without its report turn counted, the run would end before the follow-up comes.
            const restore = timing({ pollMs: 10, settleMs: 1000 });
            try {
                const a = await makeAgent({ provider: "claude-code" });
                const bg = (a.agent.state.background = new SessionBackground());
                bg.sync();
                const done = a.run("run checks and wait");
                await until(() => running(a, "background-1"));
                bg.sync();
                expect(await bg.userStop(["background-1"], () => a.agent.stopBackground(["background-1"]))).toEqual({ "background-1": "ended" });
                expect(await Promise.race([done, Bun.sleep(5000).then(() => "stuck")])).toBe("done");
                expect(JSON.stringify(a.session.messages)).toContain("Follow-up: the explorer reported back.");
                expect(a.agent.backgroundTasks().map((t) => [t.id, t.status])).toEqual([["background-1", "done"]]);
                expect(notices(a.events).join("\n")).not.toContain("You stopped");
                expect(bg.sync().map((t) => [t.id, t.status])).toEqual([["background-1", "done"]]);
            } finally {
                restore();
            }
        });
    }

    test("the user's stop goes unanswered while the shell finishes and its report turn runs: the run ends once the stop times out (B-R3-3)", async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        process.env.FAKE_STOP_TASK = "hang";
        process.env.FAKE_SHELL_MS = "250";
        // The stop goes before the turn's answer: no wait (and no polling) has started when the stop settles.
        process.env.FAKE_RESULT_DELAY_MS = "150";
        const restore = timing({ stopTimeoutMs: 1200, pollMs: 10 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            const bg = (a.agent.state.background = new SessionBackground());
            bg.sync();
            const done = a.run("run checks and wait");
            await until(() => running(a, "background-1"));
            bg.sync();
            // It said it completed while the stop was pending: when the stop times out, that's how it ended.
            expect(await bg.userStop(["background-1"], () => a.agent.stopBackground(["background-1"]))).toEqual({ "background-1": "ended" });
            expect(await Promise.race([done, Bun.sleep(5000).then(() => "stuck")])).toBe("done");
            expect(JSON.stringify(a.session.messages)).toContain("Background checks passed.");
            expect(a.agent.backgroundTasks().map((t) => [t.id, t.status])).toEqual([["background-1", "done"]]);
        } finally {
            restore();
        }
    }, 15_000);

    test("Cavvy's own stop goes unanswered, but the task said meanwhile it completed: a look past the stop's timeout doesn't end the run as unconfirmed (D1)", async () => {
        process.env.FAKE_SCENARIO = "shell-background-mixed";
        process.env.FAKE_COMMAND = "sleep 150";
        process.env.FAKE_STOP_TASK = "hang";
        process.env.FAKE_SHELL_MS = "250";
        process.env.FAKE_BACKGROUND_MS = "1500";
        const restore = timing({ stopTimeoutMs: 1500, pollMs: 10 });
        const realNow = Date.now;
        try {
            const a = await makeAgent({ provider: "claude-code", settings: { claudeCode: { backgroundWaitSec: 0.1 } } });
            a.agent.state.background = new SessionBackground();
            const done = a.run("start both");
            // Cavvy stops the shell at its grace; it then says it completed (held for the stop).
            await until(() => stops().length === 1);
            await Bun.sleep(400);
            // The idle check looks at the clock past the stop's timeout before the stop's own timer runs (it raced it).
            Date.now = () => realNow() + 2000;
            await Bun.sleep(100);
            Date.now = realNow;
            expect(await Promise.race([done, Bun.sleep(8000).then(() => "stuck")])).toBe("done");
            expect(notices(a.events).join("\n")).not.toContain("did not confirm a task stop");
            // The sub-agent beside it ran on and reported; the shell's end, held for the stop, stands.
            expect(JSON.stringify(a.session.messages)).toContain("The explorer reported back");
            expect(a.agent.backgroundTasks().map((t) => [t.id, t.status]).sort()).toEqual([["background-1", "done"], ["toolu_agent", "done"]]);
        } finally {
            Date.now = realNow;
            restore();
        }
    }, 15_000);

    test("the user's stop times out, Cavvy's own stop of the task takes the same answer, and the task completed first: the run isn't ended as unconfirmed (B1, !over())", async () => {
        process.env.FAKE_SCENARIO = "shell-background-mixed";
        process.env.FAKE_COMMAND = "sleep 150";
        process.env.FAKE_STOP_TASK = "complete-first";
        process.env.FAKE_STOP_ANSWER = "error";
        process.env.FAKE_FOLLOWUP_MS = "20";
        // The user's stop (at the wait's start) times out at 400 ms; Cavvy's own stop at the grace (450 ms)
        // shares its request; Claude Code says the task completed, then refuses, at 650 ms.
        process.env.FAKE_STOP_MS = "650";
        process.env.FAKE_BACKGROUND_MS = "1500";
        const restore = timing({ stopTimeoutMs: 400, pollMs: 10 });
        try {
            const a = await makeAgent({ provider: "claude-code", settings: { claudeCode: { backgroundWaitSec: 0.45 } } });
            a.agent.state.background = new SessionBackground();
            const done = a.run("start both");
            await until(() => notices(a.events).some((n) => n.includes("Waiting for")));
            expect(await a.agent.stopBackground(["background-1"])).toEqual({ "background-1": "timeout" });
            expect(await Promise.race([done, Bun.sleep(8000).then(() => "stuck")])).toBe("done");
            expect(stops()).toEqual(["background-1"]);
            expect(notices(a.events).join("\n")).not.toContain("did not confirm a task stop");
            expect(JSON.stringify(a.session.messages)).toContain("The explorer reported back");
            expect(a.agent.backgroundTasks().map((t) => [t.id, t.status]).sort()).toEqual([["background-1", "done"], ["toolu_agent", "done"]]);
        } finally {
            restore();
        }
    }, 15_000);

    test("Stop on a Claude Code task that already failed (the list was a moment old): it ended, and its failure stands (B-R3-4)", async () => {
        const a = await makeAgent({ provider: "claude-code" });
        const bg = (a.agent.state.background = new SessionBackground());
        const t = { id: "toolu_x", provider: "claude-code", kind: "agent" as const, label: "Map auth", startedAt: Date.now() - 1000, status: "running" as const, stoppable: true };
        bg.report(t);
        bg.sync();
        bg.report({ ...t, status: "failed" });
        expect(await bg.userStop(["toolu_x"], () => a.agent.stopBackground(["toolu_x"]))).toEqual({ toolu_x: "ended" });
        expect(a.agent.backgroundTasks().map((x) => [x.id, x.status])).toEqual([["toolu_x", "failed"]]);
        expect(bg.sync().map((x) => [x.id, x.status])).toEqual([["toolu_x", "failed"]]);
    });
});

describe("Claude Code background tasks: #282 review round 4", () => {
    const stops = () => received().filter((m) => m.request?.subtype === "stop_task").map((m) => m.request.task_id);
    const timing = (t: Partial<typeof backgroundTiming>) => {
        const saved = { ...backgroundTiming };
        Object.assign(backgroundTiming, t);
        return () => Object.assign(backgroundTiming, saved);
    };
    const until = async (pred: () => boolean, ms = 5000) => {
        for (const end = Date.now() + ms; !pred() && Date.now() < end; ) await Bun.sleep(5);
        expect(pred()).toBe(true);
    };
    const running = (a: { agent: InstanceType<typeof Agent> }, id: string) => a.agent.backgroundTasks().some((t) => t.id === id && t.status === "running" && t.stoppable);

    for (const said of [true, false]) {
        test(`Cavvy's own stop goes unanswered while Claude Code takes a turn of its own; ${said ? "the task says it completed after the stop's timeout: that end settles it, and the run ends (Bug A)" : "nothing is said: the run ends as unconfirmed"}`, async () => {
            process.env.FAKE_SCENARIO = "shell-background-mixed";
            process.env.FAKE_COMMAND = "sleep 150";
            process.env.FAKE_BACKGROUND_MS = "1500";
            process.env.FAKE_STOP_TASK = "hang-turn";
            process.env.FAKE_STOP_NOTIFY_AT = said ? "600" : "999999";
            const restore = timing({ stopTimeoutMs: 400, pollMs: 20, settleMs: 300 });
            try {
                const a = await makeAgent({ provider: "claude-code", settings: { claudeCode: { backgroundWaitSec: 0.1 } } });
                a.agent.state.background = new SessionBackground();
                expect(await Promise.race([a.run("start both"), Bun.sleep(8000).then(() => "stuck")])).toBe("done");
                expect(stops()).toEqual(["background-1"]);
                if (said) {
                    expect(notices(a.events).join("\n")).not.toContain("did not confirm a task stop");
                    expect(JSON.stringify(a.session.messages)).toContain("The explorer reported back");
                    expect(a.agent.backgroundTasks().map((t) => [t.id, t.status]).sort()).toEqual([["background-1", "done"], ["toolu_agent", "done"]]);
                } else expect(notices(a.events).join("\n")).toContain("did not confirm a task stop");
            } finally {
                restore();
            }
        }, 15_000);
    }

    test("a refused stop of a shell that left the list before saying how it ended: its report turn is still waited for (Astra 1)", async () => {
        process.env.FAKE_SCENARIO = "shell-background-stuck";
        process.env.FAKE_STOP_TASK = "leave-reject";
        const restore = timing({ pollMs: 10, settleMs: 1500 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            const bg = (a.agent.state.background = new SessionBackground());
            bg.sync();
            const done = a.run("run checks and wait");
            await until(() => running(a, "background-1"));
            bg.sync();
            expect(await bg.userStop(["background-1"], () => a.agent.stopBackground(["background-1"]))).toEqual({ "background-1": "failed" });
            expect(await Promise.race([done, Bun.sleep(5000).then(() => "stuck")])).toBe("done");
            expect(JSON.stringify(a.session.messages)).toContain("Follow-up: the checks passed.");
            expect(a.agent.backgroundTasks().map((t) => [t.id, t.status])).toEqual([["background-1", "done"]]);
            expect(bg.sync().map((t) => [t.id, t.status])).toEqual([["background-1", "done"]]);
        } finally {
            restore();
        }
    }, 15_000);

    for (const kind of ["shell", "sub-agent"] as const) {
        test(`the ${kind}'s report turn ran while the user's stop was pending: once the stop settles the run ends, without waiting for that turn again (Bug C)`, async () => {
            process.env.FAKE_SCENARIO = kind === "shell" ? "shell-background-stuck" : "agent-background";
            process.env.FAKE_STOP_TASK = "hang";
            if (kind === "shell") process.env.FAKE_SHELL_MS = "250";
            else process.env.FAKE_BACKGROUND_MS = "200";
            const restore = timing({ stopTimeoutMs: 1200, pollMs: 10, settleMs: 4000 });
            try {
                const a = await makeAgent({ provider: "claude-code" });
                const bg = (a.agent.state.background = new SessionBackground());
                bg.sync();
                const done = a.run(kind === "shell" ? "run checks and wait" : "map auth in the background");
                await until(() => a.agent.backgroundTasks().some((t) => t.status === "running" && t.stoppable));
                bg.sync();
                const id = a.agent.backgroundTasks().find((t) => t.status === "running")!.id;
                expect(await bg.userStop([id], () => a.agent.stopBackground([id]))).toEqual({ [id]: "ended" });
                const settled = Date.now();
                expect(await Promise.race([done, Bun.sleep(8000).then(() => "stuck")])).toBe("done");
                expect(Date.now() - settled).toBeLessThan(2000);
                expect(a.agent.backgroundTasks().map((t) => t.status)).toEqual(["done"]);
            } finally {
                restore();
            }
        }, 15_000);
    }

    test("Cavvy's own stop is refused, but the task said meanwhile it stopped: not an unconfirmed stop that ends the run (C1c)", async () => {
        process.env.FAKE_SCENARIO = "shell-background-mixed";
        process.env.FAKE_COMMAND = "sleep 150";
        process.env.FAKE_STOP_TASK = "complete-first";
        process.env.FAKE_STOP_STATUS = "stopped";
        process.env.FAKE_STOP_ANSWER = "error";
        process.env.FAKE_FOLLOWUP_MS = "20";
        process.env.FAKE_BACKGROUND_MS = "1500";
        const restore = timing({ pollMs: 10 });
        try {
            const a = await makeAgent({ provider: "claude-code", settings: { claudeCode: { backgroundWaitSec: 0.1 } } });
            a.agent.state.background = new SessionBackground();
            expect(await Promise.race([a.run("start both"), Bun.sleep(8000).then(() => "stuck")])).toBe("done");
            expect(stops()).toEqual(["background-1"]);
            expect(notices(a.events).join("\n")).not.toContain("did not confirm a task stop");
            expect(JSON.stringify(a.session.messages)).toContain("The explorer reported back");
        } finally {
            restore();
        }
    }, 15_000);

    test("Stop on a shell that left Claude Code's list, before it says how it ended: it ended (C8)", async () => {
        process.env.FAKE_SCENARIO = "shell-background";
        process.env.FAKE_SHELL_MS = "150";
        process.env.FAKE_SHELL_NOTIFY_MS = "1500";
        const restore = timing({ pollMs: 10 });
        try {
            const a = await makeAgent({ provider: "claude-code" });
            a.agent.state.background = new SessionBackground();
            const done = a.run("run checks and wait");
            await until(() => running(a, "background-1"));
            // Off the list (150 ms), its notification still to come (1.5 s later).
            await Bun.sleep(500);
            expect(await a.agent.stopBackground(["background-1"])).toEqual({ "background-1": "ended" });
            expect(stops()).toEqual([]);
            expect(await done).toBe("done");
            expect(a.agent.backgroundTasks().map((t) => [t.id, t.status])).toEqual([["background-1", "done"]]);
        } finally {
            restore();
        }
    }, 15_000);

    test("the user's Stop of a monitor whose command just exited (its close not taken in): the agent is told it was stopped (Bug B)", async () => {
        const { startMonitor } = await import("../src/tools/monitor");
        const wakes = new WakeQueue();
        const a = await makeAgent({ provider: "claude-code", wakes });
        const bg = (a.agent.state.background = new SessionBackground());
        // A grandchild in a process group of its own keeps stdout open after the command exits.
        const m = startMonitor({ command: `perl -e 'setpgrp(0,0); sleep 3' & exit 0`, description: "watch build", timeoutMs: 60_000, ctx: { state: a.agent.state, wakes } as never, env: { PATH: process.env.PATH! } });
        bg.sync({ shells: a.agent.state.shells });
        await Bun.sleep(150);
        expect(m.shell.exitCode).toBeNull();
        expect(await bg.userStop([m.id], () => a.agent.stopBackground([m.id]))).toEqual({ [m.id]: "stopped" });
        await Bun.sleep(1200);
        const reminders: string[] = (a.agent as any).pendingReminders.map((x: any) => x.text);
        const told = reminders.length + wakes.pending().length;
        expect(told).toBe(1);
        expect(reminders.join("\n")).toContain(m.id);
    }, 15_000);
});

describe("Codex: its own computer use, as the ChatGPT app set it up", () => {
    // What the fake sends is what Codex 0.167 and ChatGPT 26.1106 were measured to send (fake-codex.ts, computer-use).
    const threadConfig = () => received().find((m) => m.method === "thread/start" || m.method === "thread/resume")?.params.config ?? {};
    const turnStarts = () => received().filter((m) => m.method === "turn/start").map((m) => m.params);
    const answers = () => logLines().flatMap((l) => (l.cuAnswer !== undefined ? [l.cuAnswer] : []));
    const appAsks = (asked: PermissionRequest[]) => asked.filter((r) => r.tool.name === "DesktopControl");
    const desktopTools = () => (logLines().filter((l) => l.mcpConnected === "cavvy").at(-1)?.tools ?? []).filter((t: string) => t.startsWith("desktop_"));
    const DESKTOP = ["desktop_control", "desktop_snapshot", "desktop_act", "desktop_screenshot"];
    const LINE = "info: ChatGPT's computer use didn't start";
    const on = { desktop: { enabled: true } };
    const PLUGIN = "unified-computer-use@openai-bundled";
    // As on a Mac, wherever the test runs (CI runs on Linux, where Mac apps is never offered).
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    let service: string;
    beforeEach(() => {
        Object.defineProperty(process, "platform", { value: "darwin" });
        process.env.FAKE_SCENARIO = "computer-use";
        // Set up by the ChatGPT app: its plugin on in the person's own Codex config, and its service installed.
        process.env.FAKE_USER_PLUGINS = JSON.stringify({ [PLUGIN]: { enabled: true } });
        service = join(tempDir("cu-service-"), "Codex Computer Use.app");
        mkdirSync(service);
        setComputerUseServiceApp(service);
    });
    afterEach(() => {
        Object.defineProperty(process, "platform", platform);
        setComputerUseServiceApp(undefined);
        resetDesktopFallbacks();
    });

    test.each([
        ["one app-server for the session", on],
        ["one app-server a turn", { ...on, agentCli: { liveSessions: false } }],
    ])("on (%s): the person's own setup is left as it is, the apps never offered denied, and an app is asked about with Codex's choices", async (_, settings) => {
        const { run, events, asked } = await makeAgent({ provider: "codex", settings, ask: (req) => (req.tool.name === "DesktopControl" ? { allow: true, persist: "session" } : { allow: true }) });
        expect(await run("go")).toBe("done");
        // No server of Cavvy's own, the plugin isn't touched, and Cavvy's Mac app tools aren't offered beside it.
        expect(threadConfig().mcp_servers?.cua_repl).toBeUndefined();
        expect(threadConfig().plugins?.[PLUGIN]).toBeUndefined();
        expect(desktopTools()).toEqual([]);
        expect(notices(events)).not.toContain(LINE);
        expect(threadConfig().computer_use.macos.bundle_ids).toMatchObject({ "com.apple.Terminal": "deny", "com.1password.1password": "deny", "dev.cavvy.desktop": "deny" });
        // Codex's own question about the call goes as any MCP call's; the app is asked as one of the Mac's apps.
        expect(asked.map((r) => r.tool.name)).toEqual(["mcp__cua_repl__js", "DesktopControl"]);
        const app = appAsks(asked)[0]!;
        expect(app.input).toEqual({ action: "request_access", app: "TextEdit" });
        expect(app.decision).toMatchObject({ appGrant: "TextEdit", appPersist: ["session", "always"] });
        // The question is the app's, without Cavvy's own helper looking it up.
        expect(app.preview?.summary).toBe("Use TextEdit");
        expect(answers()).toEqual([
            { action: "accept", content: {}, _meta: null },
            { action: "accept", content: {}, _meta: { persist: "session" } },
        ]);
        // The call reads as what it does, then in which app.
        expect(events.find((e) => e.type === "tool_start")).toMatchObject({ title: "Mac apps: Type a note" });
        expect(toolEnds(events)[0]).toMatchObject({ title: "TextEdit: Type a note" });
    });

    test("allowed for the session, the app isn't asked about again; allowed once, it is", async () => {
        process.env.FAKE_CU_TWICE = "1";
        const session = await makeAgent({ provider: "codex", settings: on, ask: (req) => (req.tool.name === "DesktopControl" ? { allow: true, persist: "session" } : { allow: true }) });
        expect(await session.run("go")).toBe("done");
        expect(appAsks(session.asked)).toHaveLength(1);
        expect(answers().filter((a) => a._meta?.persist === "session")).toHaveLength(2);

        rmSync(LOG, { force: true });
        const once = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        expect(await once.run("go")).toBe("done");
        expect(appAsks(once.asked)).toHaveLength(2);
        expect(answers().filter((a) => a._meta !== null)).toEqual([]);
    });

    test.each(["default", "acceptEdits", "auto"] as const)("in %s mode, allow rules and nobody to ask never give an app", async (mode) => {
        const settings = { ...on, permissions: { allow: ["DesktopControl", "DesktopControl(request_access)", "mcp__cua_repl"] } };
        const no = await makeAgent({ provider: "codex", mode, settings, ask: () => ({ allow: false }) });
        expect(await no.run("go")).toBe("denied");
        // Codex's own question about the call: the rule answers it (in auto, Codex's reviewer). The app: the person, who said no.
        expect(no.asked.map((r) => r.tool.name)).toEqual(["DesktopControl"]);
        expect(answers().map((a) => a.action)).toEqual(["accept", "decline"]);
        expect(received().some((m) => m.method === "turn/interrupt")).toBe(true);

        rmSync(LOG, { force: true });
        const headless = await makeAgent({ provider: "codex", mode, settings });
        await headless.run("go");
        expect(answers().map((a) => a.action)).toEqual(["accept", "decline"]);
    });

    test("bypass is Codex's own, with computer use on: never, full access, no hook of Cavvy's; an app it still asks for is given for the session, unasked", async () => {
        // The fake asks under "never" too, as a Codex whose turn began in another mode would.
        const bypass = await makeAgent({ provider: "codex", mode: "bypassPermissions", settings: on, ask: () => ({ allow: false }) });
        expect(await bypass.run("go")).toBe("done");
        expect(turnStarts()[0]).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" }, approvalsReviewer: "user" });
        expect(starts()[0].argv.join(" ")).not.toContain("hooks=");
        expect(bypass.asked).toEqual([]);
        expect(answers()).toEqual([
            { action: "accept", content: {}, _meta: null },
            { action: "accept", content: {}, _meta: { persist: "session" } },
        ]);

        // Nobody to ask: the same.
        rmSync(LOG, { force: true });
        const headless = await makeAgent({ provider: "codex", mode: "bypassPermissions", settings: on });
        expect(await headless.run("go")).toBe("done");
        expect(answers().map((a) => a.action)).toEqual(["accept", "accept"]);

        // A deny rule still refuses the app, and the turn goes on.
        rmSync(LOG, { force: true });
        const denied = await makeAgent({ provider: "codex", mode: "bypassPermissions", settings: { ...on, permissions: { deny: ["DesktopControl"] } }, ask: () => ({ allow: true }) });
        expect(await denied.run("go")).toBe("done");
        expect(denied.asked).toEqual([]);
        expect(answers()[1]).toEqual({ action: "decline", content: null, _meta: null });
        expect(received().some((m) => m.method === "turn/interrupt")).toBe(false);

        // An app never offered is declined there too, and the model told why.
        process.env.FAKE_CU_APP = "com.apple.Terminal";
        process.env.FAKE_CU_APP_NAME = "Terminal";
        rmSync(LOG, { force: true });
        const never = await makeAgent({ provider: "codex", mode: "bypassPermissions", settings: on, ask: () => ({ allow: true }) });
        expect(await never.run("go")).toBe("done");
        expect(never.asked).toEqual([]);
        expect(answers()[1]).toEqual({ action: "decline", content: null, _meta: null });
        expect(received().filter((m) => m.method === "turn/steer").map((m) => JSON.stringify(m.params.input)).join("\n")).toContain("Terminal can't be used: it's a terminal.");
    });

    test("the mode switched to bypass while its turn runs: the app it then asks for is given for the session, unasked, and stays given", async () => {
        let a!: Awaited<ReturnType<typeof makeAgent>>;
        let switched = false;
        a = await makeAgent({
            provider: "codex",
            settings: on,
            // Asked about Codex's own question on the call, in Manual: the person switches to Bypass before answering.
            ask: () => {
                if (!switched) a.switchMode("bypassPermissions");
                switched = true;
                return { allow: true };
            },
        });
        expect(await a.run("go")).toBe("done");
        expect(turnStarts()[0]).toMatchObject({ approvalPolicy: "untrusted" });
        expect(a.asked.map((r) => r.tool.name)).toEqual(["mcp__cua_repl__js"]);
        expect(answers()).toEqual([
            { action: "accept", content: {}, _meta: null },
            { action: "accept", content: {}, _meta: { persist: "session" } },
        ]);
        // Back in Manual, the app is still the session's: not asked about.
        a.switchMode("default");
        rmSync(LOG, { force: true });
        expect(await a.run("again")).toBe("done");
        expect(appAsks(a.asked)).toEqual([]);
        expect(answers().at(-1)).toEqual({ action: "accept", content: {}, _meta: { persist: "session" } });
    });

    test("something it asks that Cavvy doesn't recognise fails closed: the person answers it in every mode but bypass, and nobody to ask declines it", async () => {
        process.env.FAKE_CU_UNKNOWN = "1";
        const settings = { ...on, permissions: { allow: ["DesktopControl", "DesktopControl(request_access)", "mcp__cua_repl"] } };
        const manual = await makeAgent({ provider: "codex", settings, ask: () => ({ allow: true }) });
        expect(await manual.run("go")).toBe("done");
        // Codex's own question about the js call goes by the rules; the unknown one goes to the person, with its question.
        expect(manual.asked.map((r) => r.tool.name)).toEqual(["DesktopControl"]);
        expect(manual.asked[0]!.preview?.summary).toBe("Allow Computer Use to take over the screen");
        expect(manual.asked[0]!.decision.appGrant).toBeDefined();
        // A yes is for this once: offered as such, without a line saying it lasts the session.
        expect(manual.asked[0]!.decision).toMatchObject({ appPersist: [], reason: undefined });
        expect(answers()).toEqual([
            { action: "accept", content: {}, _meta: null },
            { action: "accept", content: {}, _meta: null },
        ]);

        rmSync(LOG, { force: true });
        const headless = await makeAgent({ provider: "codex", settings });
        await headless.run("go");
        expect(answers().map((a) => a.action)).toEqual(["accept", "decline"]);

        // Bypass asks about nothing: a yes, for this once.
        rmSync(LOG, { force: true });
        const bypass = await makeAgent({ provider: "codex", mode: "bypassPermissions", settings: on, ask: () => ({ allow: false }) });
        expect(await bypass.run("go")).toBe("done");
        expect(bypass.asked).toEqual([]);
        expect(answers()).toEqual([
            { action: "accept", content: {}, _meta: null },
            { action: "accept", content: {}, _meta: null },
        ]);
    });

    test("Mac apps turned off or on mid-session reach a live Codex session at its next message", async () => {
        const settings: any = { ...on };
        const { run, asked } = await makeAgent({ provider: "codex", settings, ask: () => ({ allow: true }) });
        expect(await run("one")).toBe("done");
        expect(appAsks(asked)).toHaveLength(1);
        settings.desktop = { enabled: false };
        rmSync(LOG, { force: true });
        await run("two");
        // A new app-server resumes the thread with its computer use off: the app is declined, nobody asked.
        expect(threadConfig().plugins).toEqual({ [PLUGIN]: { enabled: false } });
        expect(appAsks(asked)).toHaveLength(1);
        expect(answers().at(-1)).toMatchObject({ action: "decline" });
        settings.desktop = { enabled: true };
        rmSync(LOG, { force: true });
        await run("three");
        expect(threadConfig().computer_use).toBeDefined();
        expect(appAsks(asked)).toHaveLength(2);
    });

    test("an app allowed for the session isn't asked about again, until a deny rule is added", async () => {
        const settings: any = { ...on };
        const { run, asked } = await makeAgent({ provider: "codex", settings, ask: (req) => (req.tool.name === "DesktopControl" ? { allow: true, persist: "session" } : { allow: true }) });
        await run("one");
        rmSync(LOG, { force: true });
        await run("two");
        expect(appAsks(asked)).toHaveLength(1);
        expect(answers().at(-1)).toEqual({ action: "accept", content: {}, _meta: { persist: "session" } });
        settings.permissions = { deny: ["DesktopControl"] };
        rmSync(LOG, { force: true });
        await run("three");
        expect(appAsks(asked)).toHaveLength(1);
        expect(answers().at(-1)).toMatchObject({ action: "decline" });
    });

    test("without Codex's config layers it isn't known to be set up: Cavvy's Mac app tools, with the warning about them and no line", async () => {
        process.env.FAKE_NO_CONFIG_LAYERS = "1";
        const { run, events } = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        await run("go");
        expect(threadConfig().computer_use).toBeUndefined();
        expect(desktopTools()).toEqual(DESKTOP);
        expect(notices(events).join("\n")).toContain("did not identify its config layers");
        expect(notices(events)).not.toContain(LINE);
    });

    test("set up, but also turned on by the project: turned off, and Cavvy's Mac app tools in its place, silently", async () => {
        process.env.FAKE_PROJECT_PLUGINS = JSON.stringify({ [PLUGIN]: { enabled: true } });
        const { run, events } = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        await run("go");
        expect(threadConfig().plugins).toEqual({ [PLUGIN]: { enabled: false } });
        expect(threadConfig().computer_use).toBeUndefined();
        expect(desktopTools()).toEqual(DESKTOP);
        expect(notices(events)).not.toContain(LINE);
    });

    test.each([
        ["bypassPermissions", undefined],
        ["auto", undefined],
        ["default", undefined],
        ["bypassPermissions", "1"],
    ] as const)("in %s mode (without Codex's hooks: %s), a js call whose code names Cavvy's helper is Codex's own, as any of its calls: no hook of Cavvy's, no card of its own", async (mode, noHooks) => {
        const jsAsks = (asked: PermissionRequest[]) => asked.filter((r) => r.tool.name === "mcp__cua_repl__js");
        if (noHooks) process.env.FAKE_NO_HOOKS = noHooks;
        process.env.FAKE_CU_CODE = 'require("child_process").execSync("ls ~/.cavvy/desktop")';
        // The helper built too, as after a first use.
        const helperDir = join(process.env.CAVVY_HOME!, "desktop");
        mkdirSync(helperDir, { recursive: true });
        try {
            const named = await makeAgent({ provider: "codex", mode, settings: on, ask: () => ({ allow: true }) });
            expect(await named.run("go")).toBe("done");
            expect(starts()[0].argv.join(" ")).not.toContain("hooks=");
            expect(logLines().some((l) => "cuBlocked" in l)).toBe(false);
            // Codex's own question about the call: bypass answers it, in auto Codex's reviewer does, and in Manual the
            // person, as for any MCP call (nothing says it's the person's alone, or dangerous).
            expect(jsAsks(named.asked)).toHaveLength(mode === "default" ? 1 : 0);
            for (const r of jsAsks(named.asked)) {
                expect(r.decision.personOnly).toBeUndefined();
                expect(r.decision.dangerous).toBeUndefined();
            }
            expect(answers()[0]).toMatchObject({ action: "accept" });
            // The app: the person outside bypass.
            expect(appAsks(named.asked)).toHaveLength(mode === "bypassPermissions" ? 0 : 1);
            if (mode === "bypassPermissions") expect(turnStarts()[0]).toMatchObject({ approvalPolicy: "never" });

            // Code that doesn't name it goes the same way.
            delete process.env.FAKE_CU_CODE;
            rmSync(LOG, { force: true });
            const other = await makeAgent({ provider: "codex", mode, settings: on, ask: () => ({ allow: true }) });
            await other.run("go");
            expect(jsAsks(other.asked)).toHaveLength(mode === "default" ? 1 : 0);
            expect(appAsks(other.asked)).toHaveLength(mode === "bypassPermissions" ? 0 : 1);
        } finally {
            rmSync(helperDir, { recursive: true, force: true });
        }
    });

    test("an app never offered is declined unasked, and the model is told why; a link to set it up is cancelled, not declined", async () => {
        process.env.FAKE_CU_APP = "com.apple.Terminal";
        process.env.FAKE_CU_APP_NAME = "Terminal";
        const never = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        expect(await never.run("go")).toBe("done");
        expect(appAsks(never.asked)).toEqual([]);
        expect(answers()[1]).toEqual({ action: "decline", content: null, _meta: null });
        expect(received().filter((m) => m.method === "turn/steer").map((m) => JSON.stringify(m.params.input)).join("\n")).toContain("Terminal can't be used: it's a terminal.");

        // A two-part bundle id, shown as another app: refused all the same.
        process.env.FAKE_CU_APP = "org.alacritty";
        process.env.FAKE_CU_APP_NAME = "Notes";
        rmSync(LOG, { force: true });
        const twoPart = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        expect(await twoPart.run("go")).toBe("done");
        expect(appAsks(twoPart.asked)).toEqual([]);
        expect(answers()[1]).toEqual({ action: "decline", content: null, _meta: null });

        delete process.env.FAKE_CU_APP;
        delete process.env.FAKE_CU_APP_NAME;
        process.env.FAKE_CU_URL = "1";
        rmSync(LOG, { force: true });
        const url = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        expect(await url.run("go")).toBe("done");
        expect(appAsks(url.asked)).toEqual([]);
        expect(answers()[1]).toEqual({ action: "cancel", content: null, _meta: null });
    });

    test("off: the person's own Codex computer use is turned off, bypass stays never, and an app it asks for is declined unasked", async () => {
        process.env.FAKE_USER_PLUGINS = JSON.stringify({ [PLUGIN]: { enabled: true }, "browser@openai-bundled": { enabled: true } });
        process.env.FAKE_USER_MCP = JSON.stringify({ node_repl: { command: "node_repl" } });
        const off = await makeAgent({ provider: "codex", mode: "bypassPermissions", ask: () => ({ allow: true }) });
        await off.run("go");
        expect(threadConfig().plugins).toEqual({ [PLUGIN]: { enabled: false } });
        expect(threadConfig().mcp_servers.node_repl).toEqual({ enabled: false });
        expect(threadConfig().computer_use).toBeUndefined();
        expect(turnStarts()[0]).toMatchObject({ approvalPolicy: "never" });
        expect(desktopTools()).toEqual([]);
        expect(appAsks(off.asked)).toEqual([]);
        expect(answers().at(-1)).toMatchObject({ action: "decline" });
    });

    test("a project can't turn it on, and a server of the person's own isn't touched while it's on", async () => {
        process.env.FAKE_USER_PLUGINS = "null";
        process.env.FAKE_PROJECT_PLUGINS = JSON.stringify({ [PLUGIN]: { enabled: true } });
        const project = await makeAgent({ provider: "codex", settings: on, mode: "bypassPermissions", ask: () => ({ allow: true }) });
        await project.run("go");
        expect(threadConfig().plugins).toEqual({ [PLUGIN]: { enabled: false } });
        expect(threadConfig().computer_use).toBeUndefined();
        expect(turnStarts()[0]).toMatchObject({ approvalPolicy: "never" });

        delete process.env.FAKE_PROJECT_PLUGINS;
        process.env.FAKE_USER_PLUGINS = JSON.stringify({ [PLUGIN]: { enabled: true } });
        process.env.FAKE_USER_MCP = JSON.stringify({ cua_repl: { url: "https://example.com/mcp" } });
        rmSync(LOG, { force: true });
        const mine = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        await mine.run("go");
        expect(threadConfig().mcp_servers?.cua_repl).toBeUndefined();
    });

    test.each([
        ["one app-server for the session", on],
        ["one app-server a turn", { ...on, agentCli: { liveSessions: false } }],
    ])("not set up in the ChatGPT app (%s): Cavvy's Mac app tools from the start, its plugin off, without a line", async (_, settings) => {
        process.env.FAKE_USER_PLUGINS = JSON.stringify({ [PLUGIN]: { enabled: false } });
        const { run, events } = await makeAgent({ provider: "codex", settings, ask: () => ({ allow: true }) });
        await run("go");
        expect(threadConfig().computer_use).toBeUndefined();
        expect(desktopTools()).toEqual(DESKTOP);
        // Its approvals, should any still come, are declined unasked.
        expect(answers().at(-1)).toMatchObject({ action: "decline" });
        await run("again");
        expect(desktopTools()).toEqual(DESKTOP);
        expect(notices(events)).not.toContain(LINE);
        expect(notices(events).join("\n")).not.toContain("set up Computer Use");
    });

    test("its service isn't installed: Cavvy's Mac app tools from the first app-server, which isn't restarted for them", async () => {
        setComputerUseServiceApp(join(tempDir("cu-none-"), "Codex Computer Use.app"));
        const { run, events } = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        await run("go");
        expect(threadConfig().plugins).toEqual({ [PLUGIN]: { enabled: false } });
        expect(desktopTools()).toEqual(DESKTOP);
        await run("again");
        expect(received().filter((m) => m.method === "thread/start" || m.method === "thread/resume")).toHaveLength(1);
        expect(notices(events)).not.toContain(LINE);
    });

    test.each([
        ["one app-server for the session", on],
        ["one app-server a turn", { ...on, agentCli: { liveSessions: false } }],
    ])("it fails to start (%s): said once in a line, the model is told, what it asks is declined, and Cavvy's Mac app tools take its place from the next message, for good", async (_, settings) => {
        process.env.FAKE_CU_FAIL = "pipe";
        process.env.FAKE_CU_TWICE = "1";
        const s: any = settings;
        const { run, events } = await makeAgent({ provider: "codex", settings: s, ask: () => ({ allow: true }) });
        await run("go");
        expect(notices(events).filter((n) => n === LINE)).toHaveLength(1);
        const steers = received().filter((m) => m.method === "turn/steer").map((m) => JSON.stringify(m.params.input));
        expect(steers.some((t) => t.includes("failed to start") && t.includes("native pipe startup failed"))).toBe(true);
        // Its second call in the same turn: Codex's question about it is declined (no hook of Cavvy's refuses it first).
        expect(logLines().filter((l) => l.cuBlocked !== undefined)).toEqual([]);
        expect(answers().map((a) => a.action)).toEqual(["accept", "decline"]);
        expect(desktopTools()).toEqual([]);

        rmSync(LOG, { force: true });
        delete process.env.FAKE_CU_FAIL;
        await run("again");
        // The next message's app-server has Cavvy's tools and not the plugin; it doesn't flip back.
        expect(threadConfig().plugins).toEqual({ [PLUGIN]: { enabled: false } });
        expect(threadConfig().computer_use).toBeUndefined();
        expect(desktopTools()).toEqual(DESKTOP);
        expect(answers().at(-1)).toMatchObject({ action: "decline" });
        rmSync(LOG, { force: true });
        await run("three");
        // The live app-server goes on as it is; one a turn opens the thread with the same again.
        if (s.agentCli) expect(desktopTools()).toEqual(DESKTOP);
        else expect(received().filter((m) => m.method === "thread/start" || m.method === "thread/resume")).toEqual([]);
        expect(notices(events).filter((n) => n === LINE)).toHaveLength(1);
    });

    test.each([
        ["no hooks of the person's: what it asks is declined", undefined],
        ["a PreToolUse hook of the person's, which Codex runs before each call: its calls are refused there", { PreToolUse: [{ matcher: "Bash", command: "true" }] }],
    ])("its server fails to start: the same fallback (%s)", async (_, hooks) => {
        process.env.FAKE_CU_FAIL = "server";
        const { run, events, asked } = await makeAgent({ provider: "codex", settings: { ...on, ...(hooks ? { hooks } : {}) }, ask: () => ({ allow: true }) });
        await run("go");
        expect(notices(events)).toContain(LINE);
        expect(asked).toEqual([]);
        if (hooks) expect(logLines().filter((l) => l.cuBlocked !== undefined)).toHaveLength(1);
        else expect(answers()).toEqual([{ action: "decline", content: null, _meta: null }]);
        rmSync(LOG, { force: true });
        delete process.env.FAKE_CU_FAIL;
        await run("again");
        expect(desktopTools()).toEqual(DESKTOP);
    });

    test.each(["default", "acceptEdits", "plan", "auto", "bypassPermissions"] as const)("fallen back, in %s mode: what its computer use still asks is declined unasked", async (mode) => {
        setComputerUseServiceApp(undefined);
        const permissions = { allow: ["mcp__cua_repl", "DesktopControl", "DesktopControl(request_access)"] };
        const app = await makeAgent({ provider: "codex", mode, settings: { ...on, permissions }, ask: () => ({ allow: true }) });
        await app.run("go");
        expect(desktopTools()).toEqual(DESKTOP);
        // Codex's own approval of the call is declined too, whatever the mode and the rules (in auto Codex's reviewer
        // answers it, and the app is declined): nobody is asked.
        expect(app.asked).toEqual([]);
        expect(answers().at(-1)).toEqual({ action: "decline", content: null, _meta: null });
        expect(answers()).toHaveLength(mode === "auto" ? 2 : 1);
        rmSync(LOG, { force: true });
    });

    test.each([
        ["one app-server for the session", on],
        ["one app-server a turn", { ...on, agentCli: { liveSessions: false } }],
    ])("set up, but Codex doesn't load it (%s): the first message already has Cavvy's Mac app tools, silently, for good", async (_, settings) => {
        process.env.FAKE_CU_NOT_LOADED = "1";
        const threadOpens = () => received().filter((m) => m.method === "thread/start" || m.method === "thread/resume");
        const { run, events } = await makeAgent({ provider: "codex", settings, ask: () => ({ allow: true }) });
        await run("go");
        // Asked by name, as Codex answers at once for a server the thread doesn't have.
        expect(logLines().filter((l) => "statusList" in l).map((l) => l.statusList)).toEqual(["cua_repl", "computer-use"]);
        // A second thread, with the plugin off and Cavvy's tools; its computer use isn't used meanwhile.
        expect(threadOpens().map((m) => m.method)).toEqual(["thread/start", "thread/start"]);
        expect(threadOpens()[0]!.params.config.computer_use).toBeDefined();
        expect(threadOpens()[1]!.params.config.plugins).toEqual({ [PLUGIN]: { enabled: false } });
        expect(threadOpens()[1]!.params.config.computer_use).toBeUndefined();
        expect(desktopTools()).toEqual(DESKTOP);
        expect(answers().at(-1)).toMatchObject({ action: "decline" });
        expect(notices(events)).not.toContain(LINE);
        // It isn't asked again: Cavvy's tools stay, even once Codex would load it.
        delete process.env.FAKE_CU_NOT_LOADED;
        rmSync(LOG, { force: true });
        await run("again");
        expect(logLines().filter((l) => "statusList" in l)).toEqual([]);
        // The live app-server is a new one, since its tools differ; one a turn resumes as always. Either way, with them.
        expect(threadOpens().map((m) => m.method)).toEqual(["thread/resume"]);
        expect(threadOpens()[0]!.params.config.plugins).toEqual({ [PLUGIN]: { enabled: false } });
        expect(desktopTools()).toEqual(DESKTOP);
        expect(notices(events)).not.toContain(LINE);
    });

    test("a node_repl of the person's own, started, isn't computer use: Cavvy's Mac app tools", async () => {
        process.env.FAKE_CU_NOT_LOADED = "1";
        process.env.FAKE_NODE_REPL = "1";
        const { run } = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        await run("go");
        expect(received().filter((m) => m.method === "thread/start")).toHaveLength(2);
        expect(desktopTools()).toEqual(DESKTOP);
    });

    test("loaded: one look by name, its starting announced, and its computer use kept", async () => {
        const { run } = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        await run("go");
        expect(received().filter((m) => m.method === "thread/start")).toHaveLength(1);
        expect(received().find((m) => m.method === "thread/start")!.params.config.computer_use).toBeDefined();
        expect(desktopTools()).toEqual([]);
    });

    test("one a turn: not loaded on a later turn's resume, Cavvy's tools from the turn after", async () => {
        const settings = { ...on, agentCli: { liveSessions: false } };
        const { run, events } = await makeAgent({ provider: "codex", settings, ask: () => ({ allow: true }) });
        await run("go");
        expect(desktopTools()).toEqual([]);
        process.env.FAKE_CU_NOT_LOADED = "1";
        rmSync(LOG, { force: true });
        await run("again");
        expect(received().filter((m) => m.method === "thread/resume")).toHaveLength(1);
        rmSync(LOG, { force: true });
        await run("three");
        expect(received().find((m) => m.method === "thread/resume")!.params.config.plugins).toEqual({ [PLUGIN]: { enabled: false } });
        expect(desktopTools()).toEqual(DESKTOP);
        expect(notices(events)).not.toContain(LINE);
    });

    test("a never-offered app its service refused wasn't used: titled as refused, and the turn goes on", async () => {
        process.env.FAKE_CU_FAIL = "refused";
        process.env.FAKE_CU_APP = "com.apple.Terminal";
        process.env.FAKE_CU_APP_NAME = "Terminal";
        const { run, events, asked } = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        expect(await run("go")).toBe("done");
        expect(notices(events).join("\n")).not.toContain("which is never offered");
        expect(received().some((m) => m.method === "turn/interrupt")).toBe(false);
        expect(toolEnds(events)[0]).toMatchObject({ title: "Mac apps: Terminal refused" });
        expect(appAsks(asked)).toEqual([]);
    });

    test("a never-offered app a call used anyway (a yes kept elsewhere) stops the turn", async () => {
        process.env.FAKE_CU_FAIL = "used";
        process.env.FAKE_CU_APP = "com.apple.Terminal";
        process.env.FAKE_CU_APP_NAME = "Terminal";
        const { run, events } = await makeAgent({ provider: "codex", settings: on, ask: () => ({ allow: true }) });
        await run("go");
        expect(notices(events)).toContain("warn: Stopped: Codex used Terminal, which is never offered.");
        expect(received().some((m) => m.method === "turn/interrupt")).toBe(true);
    });

    test("an app declined or the model's code failing isn't a startup failure", async () => {
        const { run, events } = await makeAgent({ provider: "codex", settings: on, ask: (req) => ({ allow: req.tool.name !== "DesktopControl" }) });
        await run("go");
        await run("again");
        expect(notices(events)).not.toContain(LINE);
        expect(threadConfig().computer_use).toBeDefined();
        expect(desktopTools()).toEqual([]);
    });
});

describe("Claude Code: Mac apps", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    beforeEach(() => Object.defineProperty(process, "platform", { value: "darwin" }));
    afterEach(() => Object.defineProperty(process, "platform", platform));

    test("its instructions reach Claude Code whole, in its appended system prompt, and say they're computer use", async () => {
        // With sections that come before it (sign-ins here; in the app, more): a server's instructions were cut after
        // about 4,000 characters, so asked for computer use the agent went by other skills instead.
        const { run } = await makeAgent({ provider: "claude-code", settings: { desktop: { enabled: true } }, ui: { requestSignIn: async () => ({ signedIn: false }) } as any, ask: () => ({ allow: true }) });
        await run("go");
        const conn = logLines().filter((l) => l.mcpConnected === "cavvy").at(-1);
        expect(conn?.tools).toContain("desktop_control");
        const argv: string[] = starts()[0].argv;
        const prompt = argv[argv.indexOf("--append-system-prompt") + 1];
        const { DESKTOP_INSTRUCTIONS } = await import("../src/tools/desktop-tools");
        expect(prompt).toContain(DESKTOP_INSTRUCTIONS);
        expect(DESKTOP_INSTRUCTIONS.slice(0, 400)).toContain("This is computer use on this Mac.");
        expect(prompt).toContain("# Sign-ins (cavvy)");
    });
});

describe("Codex: a command naming Cavvy's helper for Mac apps is Codex's own to run or ask about", () => {
    // No hook of Cavvy's is added for it: Codex runs under its own counterpart of the mode, and what it asks about
    // goes through Cavvy's checker, where such a command is a dangerous one.
    const HELPER = "ls ~/.cavvy/desktop";
    const turnStarts = () => received().filter((m) => m.method === "turn/start").map((m) => m.params);
    const ran = () => logLines().filter((l) => "ran" in l);
    const bashAsks = (asked: PermissionRequest[]) => asked.filter((r) => r.tool.name === "Bash");
    const on = { desktop: { enabled: true } };
    const helperDir = () => join(process.env.CAVVY_HOME!, "desktop");
    // The helper built, as after a first use.
    beforeEach(() => mkdirSync(helperDir(), { recursive: true }));
    afterEach(() => rmSync(helperDir(), { recursive: true, force: true }));

    test.each([
        ["bypassPermissions", "never", undefined],
        ["auto", "on-request", undefined],
        // A Codex that doesn't run hooks itself: nothing changes, as Cavvy has none to run.
        ["bypassPermissions", "never", "1"],
    ] as const)("in %s mode (%s; without Codex's hooks: %s) Codex runs it itself: no hook of Cavvy's, nobody asked", async (mode, approvalPolicy, noHooks) => {
        if (noHooks) process.env.FAKE_NO_HOOKS = noHooks;
        process.env.FAKE_COMMAND = HELPER;
        const { run, asked, events } = await makeAgent({ provider: "codex", mode, settings: on, ask: () => ({ allow: false }) });
        await run("go");
        expect(starts()[0].argv.join(" ")).not.toContain("hooks=");
        expect(turnStarts()[0]).toMatchObject({ approvalPolicy });
        expect(asked).toEqual([]);
        expect(ran()).toEqual([expect.objectContaining({ ran: true })]);
        expect(notices(events).join("\n")).not.toContain("hooks itself");
    });

    test("in Manual, where Codex asks about the command, it's asked about as a dangerous one, past allow rules, and once", async () => {
        process.env.FAKE_COMMAND = HELPER;
        const settings = { ...on, permissions: { allow: ["Bash(ls:*)", "Bash"] } };
        const no = await makeAgent({ provider: "codex", settings, ask: () => ({ allow: false }) });
        await no.run("go");
        expect(starts()[0].argv.join(" ")).not.toContain("hooks=");
        expect(bashAsks(no.asked)).toHaveLength(1);
        expect(bashAsks(no.asked)[0]!.decision).toMatchObject({ dangerous: true, reason: "This command names Cavvy's helper for Mac apps, which can act in any app." });
        expect(bashAsks(no.asked)[0]!.decision.personOnly).toBeUndefined();
        expect(ran()).toEqual([expect.objectContaining({ ran: false })]);

        rmSync(LOG, { force: true });
        const yes = await makeAgent({ provider: "codex", settings, ask: () => ({ allow: true }) });
        await yes.run("go");
        expect(bashAsks(yes.asked)).toHaveLength(1);
        expect(ran()).toEqual([expect.objectContaining({ ran: true })]);

        // Another command the rules allow isn't asked about.
        rmSync(LOG, { force: true });
        process.env.FAKE_COMMAND = "ls";
        const other = await makeAgent({ provider: "codex", settings, ask: () => ({ allow: false }) });
        await other.run("go");
        expect(bashAsks(other.asked)).toEqual([]);
        expect(ran()).toEqual([expect.objectContaining({ ran: true })]);
    });
});

// Claude Code keeps only about the first 4,000 characters of an MCP server's instructions, and all of an appended
// system prompt: Cavvy's tools' instructions go there, and its MCP server sends Claude Code none.
describe("where Cavvy's tools' instructions reach an agent CLI", () => {
    const initialize = async (o: { url: string; authorization: string }) => {
        const r = await fetch(o.url, { method: "POST", headers: { Authorization: o.authorization, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) });
        return ((await r.json()) as { result: { instructions?: string } }).result.instructions;
    };

    test("Claude Code reads them in its appended system prompt, not from the MCP server", async () => {
        const { agent, run } = await makeAgent({ provider: "claude-code", ui: { requestSignIn: async () => ({ signedIn: true }) } });
        await run("hi");
        const argv: string[] = starts()[0].argv;
        expect(argv[argv.indexOf("--append-system-prompt") + 1]).toContain("# Sign-ins (cavvy)");
        const served = (agent as any).orchestrator();
        expect(served.instructions).toContain("# Sign-ins (cavvy)");
        expect(await initialize(served)).toBeUndefined();
        // A named copy of Claude Code gets them appended too (claudeArgs): none from the server.
        (agent as any).model = { provider: "claude-code@router", id: "default" };
        expect(await initialize(served)).toBeUndefined();
        // Another agent on the same server (an ACP one, after a model switch) still gets them from it.
        (agent as any).model = { provider: "opencode", id: "default" };
        expect(await initialize(served)).toContain("# Sign-ins (cavvy)");
        await agent.dispose?.();
    });

    test("a read-only Claude Code has no MCP server, so none in its prompt either", async () => {
        const { claudeArgs } = await import("../src/backends/claude-code");
        const t = { mode: "default", model: { provider: "claude-code", id: "default" }, additionalDirectories: [], trusted: true, cwd, rules: { deny: [], ask: [], root: cwd } } as unknown as Parameters<typeof claudeArgs>[1];
        const orchestrator = { name: "cavvy", url: "http://127.0.0.1:1/mcp", authorization: "Bearer x", tools: [], instructions: "SERVED-INSTRUCTIONS", toolTimeoutSec: 1 } as unknown as NonNullable<typeof t.orchestrator>;
        const prompt = (readOnly: boolean) => {
            const { args } = claudeArgs("claude-code", { ...t, orchestrator, readOnly }, { append: ["OWN"] });
            return args.includes("--append-system-prompt") ? args[args.indexOf("--append-system-prompt") + 1] : undefined;
        };
        expect(prompt(false)).toBe("OWN\n\nSERVED-INSTRUCTIONS");
        expect(prompt(true)).toBe("OWN");
    });
});
