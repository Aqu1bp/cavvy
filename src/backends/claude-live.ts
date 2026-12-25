// Claude Code on the live CLI layer (#219 PR 4): one `claude -p` process per
// Cavvy session (src/backends/live), kept between turns, so what Claude Code
// runs in the background (sub-agents, shells, monitors) outlives the turn that
// started it, and reports in a turn Claude Code starts by itself (a wake).
//
// A turn is what answers a prompt we sent: it starts at the system/init that
// names the prompt's uuid (user_message_uuids) and ends at the result that
// names it. A system/init that names none of ours is a wake; its result has
// origin task-notification. Steering messages fold into the turn (the result
// names them all); one the CLI runs as a turn of its own is still that turn.
//
// Esc never stops the process. Claude Code's plain `interrupt` also stops its
// background sub-agents (docs/cli-protocol-probes.md, Q2), so with any running
// it sends a message to stand in for the turn ("the carrier") and asks for it
// at once (interrupt send_now): the turn stops, the carrier runs next, and the
// sub-agents live on. The carrier is CARRIER_COMMAND, whose turn is hidden.
// Probed on Claude Code 2.1.304, where send_now is marked @internal
// (interrupt_send_now_v1): without it Esc sends the plain interrupt and says
// the sub-agents stop.
//
// The agentCli.liveSessions setting turns this off: then claude-code.ts runs
// one process per turn, as before.

import { createHash } from "crypto";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { isAbsolute, join } from "path";
import { cavvyHome } from "../config/paths";
import type { AgentEvent, TurnEndReason } from "../agent/agent";
import { formatSkill } from "../agent/skills";
import { accountEnv } from "../providers/accounts";
import { cliEnv } from "../providers/agent-env";
import { claudeMemoryDirectory } from "./claude-memory";
import type { ProviderDef } from "../providers/registry";
import type { ModelInfo, ImagePart, PdfPart } from "../providers/types";
import { redact } from "../util/redact";
import { cliCommandNames } from "../agent/custom-commands";
import { CLAUDE_CLI, requireCli, type JsonLinesProcess } from "./cli";
import { agentCli, type AgentCliDef, type CliCapabilities } from "./defs";
import type { AgentCliStatus } from "./index";
import { cliNotice } from "./notice-data";
import { liveDebug } from "./live/debug";
import { LiveCliPool } from "./live/pool";
import { CliEnded, EXIT_DRAIN_MS, spawnFingerprint, type LiveCliSession, type LiveOptions, type LiveTurnResult } from "./live/session";
import type { AgentCliAdapter, CliConnection, CliEvent, CliEventSink, LiveSettings, SpawnConfig, SpawnSpec, TurnInput } from "./live/types";
import { CLAUDE_PREFIX, claudeNames, claudePrompt, forClaudeCode, skillFolder } from "./native-skills";
import type { BackendResult, BackendTurn, BackgroundStop, SessionHost, SteerMessage, TurnSink } from "./types";
import { settledTurn } from "./types";
import { suggestNote } from "../tools/suggest-tools";
import { titleFor } from "./claude-items";
import { claudeArgs, claudeConfigDir } from "./claude-args";
import { ClaudeLiveGoals } from "./claude-live-goals";
import { ClaudeLiveOutput } from "./claude-live-output";
import { ClaudeLivePrompts } from "./claude-live-prompts";
import { ClaudeLiveRequests } from "./claude-live-requests";
import { ClaudeLiveTasks } from "./claude-live-tasks";
import { ClaudeLiveUsage } from "./claude-live-usage";
import { type ClaudeControl, type ClaudeFields, claudeIds, claudeNumber, claudeParent, claudeRecord, liveTiming, claudeSessionGone, claudeVersionAtLeast, splitPreamble, claudeRetryReason } from "./claude-protocol";

/** Wake refs, unique in Cavvy process: a session keeps an unadopted wake across a restart of its CLI process. */
let wakeRefs = 0;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Cavvy's agents for --agents, in a file named by what's in it: the same agents, the same arguments (and spawn fingerprint). */
function agentsFileFor(agents: Record<string, unknown>): string {
    const json = JSON.stringify(agents);
    const dir = join(cavvyHome(), "cache", "claude-agents");
    const path = join(dir, `${createHash("sha256").update(json).digest("hex").slice(0, 16)}.json`);
    if (!existsSync(path)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(path, json, { mode: 0o600 });
    }
    return path;
}

/** A message to steer the running turn with, as the backend drained it (LiveTurnConfig.steer). */
export interface LiveSteer {
    text: string;
    synthetic?: boolean;
    images?: ImagePart[];
    documents?: PdfPart[];
    settle?: (sent: boolean) => Promise<void>;
    /** The drained messages it joins. */
    parts?: SteerMessage[];
}

/** The turn Claude Code is in now. */
export interface CliTurn {
    ref: string;
    kind: "user" | "wake" | "hidden";
}

/** What the backend tells a connection about the turn under way. */
export interface LiveTurnConfig {
    /** The turn's settings (spawn settings, the orchestrator, hooks…). */
    t: BackendTurn;
    /**
     * Messages to steer the running turn with, taken from the queue as they're sent: the user's together (their
     * images and files with them), a watch's events apart. `settle`: told once the write is done whether it went, for
     * those with attachments, which are the queue's until then (SteerMessage.settle, #299). `live`: whether they can
     * still go (checked before they're taken); `recording`: called just before what the turn said so far is recorded
     * ahead of them.
     */
    steer?: (o: { live: () => boolean; recording: () => void }) => Promise<LiveSteer[]>;
    /** Drained messages Claude Code dropped before it took them (Esc): the next turn is told of them (TurnSink.undelivered). */
    undelivered?: (messages: SteerMessage[]) => void;
    /** Claude Code queued these drained messages: its next request has them (TurnSink.steered). */
    steered?: (messages: SteerMessage[]) => void;
    /** That request is made now, or they were dropped (TurnSink.steersRead). */
    steersRead?: (messages: SteerMessage[]) => void;
    /** A message to steer with was sent before Claude Code began the turn (or its process was up): it goes once the turn starts. */
    steerWanted?: boolean;
    /** A context block to go before the prompt's text (the conversation so far, beside a /goal). */
    context?: string;
}

/** One Claude Code process, spoken to over stream-json. */
export class ClaudeConnection implements CliConnection {
    caps: CliCapabilities;
    readonly done: Promise<void>;
    /** Claude Code can stop a turn for a waiting message without stopping its sub-agents (interrupt send_now). */
    sendNowCap = false;
    /** Steering messages are acknowledged by uuid (2.1.301 on): they can go mid-turn. */
    private midTurnInput = false;
    /**
     * A turn's system/init names the prompts it answers (user_message_uuids): 2.1.304's always does (each probe in
     * test/fixtures/protocol), so one that names none is a turn Claude Code started by itself, never a waiting prompt's.
     */
    private namesPrompts = false;
    private initialized?: Promise<void>;
    private ended = false;
    private cur?: CliTurn;
    /** What each wake is about, for its row. */
    readonly wakeInfo = new Map<string, { label?: string; report?: string }>();
    private sessionId?: string;
    private readonly tasks: ClaudeLiveTasks;
    private readonly requests: ClaudeLiveRequests;
    private readonly prompts: ClaudeLivePrompts;
    private readonly usage: ClaudeLiveUsage;
    private readonly output: ClaudeLiveOutput;
    private readonly goals: ClaudeLiveGoals;

    constructor(
        private proc: Pick<JsonLinesProcess, "send" | "kill" | "hasExited" | "pid" | "messages" | "end">,
        private events: CliEventSink,
        host: SessionHost,
        private def: { id: string; name: string; caps: CliCapabilities },
        /** The turn under way (or the last one): its settings, steering and context. */
        private turn: () => LiveTurnConfig,
        /** What each CLI session had spent (by account:session id): a resumed session's totals include it. */
        spending: Map<string, number>,
        /** The plan-limit statuses each account was last told of (the backend's: a new process doesn't tell them again). */
        limitSeen: Map<string, string>,
        /** Started with --resume (a fork too): what an earlier process left behind is said first. */
        resumed = false,
    ) {
        this.caps = { ...def.caps, live: { model: true, effort: true, mode: "control" } };
        const conn = this;
        const emit = (event: AgentEvent) => this.output.emit(event);
        const control: ClaudeControl = (request, timeout) => this.requests.control(request, timeout);
        const stopping = (ref: string) => this.prompts.isStopping(ref);
        const tool = (id: string) => this.output.tool(id);
        this.tasks = new ClaudeLiveTasks({
            def, events, emit, tool,
            get cfg() { return conn.cfg; },
            get cur() { return conn.cur; },
            get sessionId() { return conn.sessionId; },
            get caps() { return conn.caps; },
            endTool: (...args) => this.output.endTool(...args),
        }, resumed);
        this.requests = new ClaudeLiveRequests({
            def, proc, session: host, tasks: this.tasks, emit, tool,
            refused: (message) => this.output.refused(message),
            get cfg() { return conn.cfg; },
            get cur() { return conn.cur; },
            get ended() { return conn.ended; },
            failed: (message) => { this.usage.failure = message; },
            retire: () => this.prompts.retire(),
            modelChanged: (id) => this.usage.modelChanged(id),
            reportFastMode: (m) => this.usage.reportFastMode(m),
        });
        this.usage = new ClaudeLiveUsage({
            def, session: host, events, emit, control, stopping,
            get cfg() { return conn.cfg; },
            get cur() { return conn.cur; },
            get sessionId() { return conn.sessionId; },
        }, spending, limitSeen);
        this.prompts = new ClaudeLivePrompts({
            def, proc, events, emit, control, turn, tasks: this.tasks,
            get cur() { return conn.cur; },
            get ended() { return conn.ended; },
            get sessionId() { return conn.sessionId; },
            get sendNowCap() { return conn.sendNowCap; },
            get midTurnInput() { return conn.midTurnInput; },
            autocompact: (uuid) => this.usage.autocompactSent(uuid),
            attach: () => this.requests.attach(),
        });
        this.output = new ClaudeLiveOutput({
            def, events, tasks: this.tasks, usage: this.usage, steering: this.prompts.steering,
            get cfg() { return conn.cfg; },
            get cur() { return conn.cur; },
        });
        this.goals = new ClaudeLiveGoals({
            def, emit, onScreen: () => host.onScreen?.() ?? true,
            get cfg() { return conn.cfg; },
            get sessionId() { return conn.sessionId; },
        });
        this.done = this.read();
    }

    private get cfg(): BackendTurn {
        return this.turn().t;
    }

    /** Send initialize (registering Cavvy's hooks) and wait for its answer. Rejects when the CLI ends first (a session it can't resume). */
    initialize(): Promise<void> {
        return (this.initialized ??= (async () => {
            const r = await this.requests.control({ subtype: "initialize", ...this.requests.hookRegistration() }, liveTiming.initializeMs);
            if (!r && !this.usage.failure && !this.ended && !this.proc.hasExited) throw new Error(`${this.def.name} didn't answer initialize in time.`);
            if (!r) throw this.usage.failure ? new Error(this.usage.failure) : new CliEnded(`${this.def.name} ended before it answered`);
            if (r.subtype !== "success") throw new Error(`${this.def.name}: ${String(r.error ?? "initialize failed")}`);
            const res = r.response ?? {};
            this.midTurnInput = claudeVersionAtLeast(res.claude_code_version, 301);
            this.namesPrompts = claudeVersionAtLeast(res.claude_code_version, 304);
            this.requests.version(res.claude_code_version);
            this.noteCapabilities(res.capabilities);
            liveDebug("claude", "initialized", { version: res.claude_code_version, sendNow: this.sendNowCap, pid: this.proc.pid });
            if (!this.midTurnInput) this.output.emit({ type: "notice", level: "info", message: "This Claude Code version has no verified mid-turn input acknowledgements. Queued messages will be delivered when its current turn ends." });
        })());
    }

    async open(o: { resumeId?: string; fork?: boolean; settings: LiveSettings }): Promise<{ sessionId: string }> {
        await this.initialize();
        await this.requests.attach();
        // A new session's id comes with its first turn (system/init); a resumed one keeps its own.
        return { sessionId: o.fork ? "" : (o.resumeId ?? "") };
    }

    prompt(input: TurnInput) {
        return this.prompts.prompt(input);
    }

    settled() {
        return this.prompts.settled();
    }

    interrupt(ref: string) {
        return this.prompts.interrupt(ref);
    }

    steerSoon() {
        return this.prompts.steering.steerSoon();
    }

    stopTask(id: string) {
        return this.requests.stopTask(id);
    }

    apply(s: Partial<LiveSettings>) {
        return this.requests.apply(s);
    }

    inMode() {
        return this.requests.inMode();
    }

    setMode(mode: Parameters<SessionHost["setMode"]>[0]) {
        this.requests.setMode(mode);
    }

    async close(): Promise<void> {
        this.requests.abortHooks();
        this.proc.end();
    }

    /** Whether a running Claude Code turn is one of Cavvy's (a prompt's or an adopted wake's), so Esc has something to stop. */
    running(): boolean {
        return Boolean(this.cur && this.cur.kind !== "hidden");
    }

    // ---- reading

    private async read(): Promise<void> {
        try {
            for await (const m of this.proc.messages({ quietAfterExitMs: EXIT_DRAIN_MS })) {
                while (this.prompts.steering.writing) await this.prompts.steering.writing;
                try {
                    await this.onFrame(m);
                } catch (e) {
                    liveDebug("claude", "frame failed", { type: m.type, error: redact((e as Error).message) });
                }
            }
        } finally {
            this.ended = true;
            this.requests.abort();
            this.goals.close();
            this.tasks.close();
            this.requests.finish();
            liveDebug("claude", "output ended", { pid: this.proc.pid });
        }
    }

    private async onFrame(m: ClaudeFields) {
        switch (m.type) {
            case "control_request":
                void this.requests.onControlRequest(m);
                return;
            case "control_cancel_request":
                return this.requests.cancel(m.request_id);
            case "control_response":
                return this.requests.response(m.response);
            case "command_lifecycle":
                return this.prompts.onLifecycle(m);
            case "system":
                return this.onSystem(m);
            case "stream_event":
                if (claudeParent(m) === null) this.output.onStreamEvent(claudeRecord(m.event) ?? {});
                return;
            case "assistant":
                if (claudeParent(m) !== undefined) this.output.onAssistant(m);
                return;
            case "user":
                if (claudeParent(m) === undefined) return;
                if (claudeParent(m)) return this.tasks.onSubToolResults(m);
                if (!this.output.onToolResults(m)) return;
                // A step ended: what a host that doesn't say when it queues (TurnSink.onQueued) has waiting goes now.
                // Awaited, so the timeline keeps the order they were delivered in.
                if (this.cur && this.cur.kind !== "hidden") await this.steerSoon();
                return;
            case "rate_limit_event":
                return this.usage.onRateLimit(claudeRecord(m.rate_limit_info) ?? {});
            case "active_goal":
                return this.goals.active(m.value);
            case "result":
                return this.onResult(m);
        }
    }

    private onSystem(m: ClaudeFields) {
        this.usage.reportFastMode(m);
        switch (m.subtype) {
            case "init":
                this.tasks.init();
                return this.onInit(m);
            case "background_tasks_changed":
            case "task_started":
            case "task_updated":
            case "task_progress":
            case "task_notification":
                return this.tasks.onSystem(m);
            case "api_retry": {
                const delay = claudeNumber(m.retry_delay_ms ?? m.delay_ms);
                this.output.emit({ type: "retry", attempt: claudeNumber(m.attempt, 1), delayMs: delay, reason: claudeRetryReason(m) });
                return;
            }
            case "status":
                return this.usage.status(m);
            case "compact_boundary":
                this.output.emit({ type: "notice", level: "info", message: "Claude Code compacted its context.", data: { compacted: true } });
                return;
            case "informational":
                if (typeof m.content === "string" && m.content.trim()) {
                    const level = m.level === "warning" ? "warn" : m.level === "error" ? "error" : "info";
                    this.output.emit({ type: "notice", level, message: m.content, data: cliNotice(this.def.id, level, m.content) });
                }
                return;
        }
    }

    /** A turn begins: a prompt of ours (or a carrier), or one Claude Code starts by itself. */
    private onInit(m: ClaudeFields) {
        this.startTurn(m);
        // Where it works this turn: a worktree it entered stays its folder, across turns and when resumed. The session's
        // to know whatever the turn is (one of its own, hidden here, too).
        if (typeof m.cwd === "string" && isAbsolute(m.cwd)) this.events({ t: "cwd", cwd: m.cwd });
        // It runs these itself when one is the prompt (/context, a skill): they aren't mistyped commands.
        // Not Cavvy's own skills (cavvy:name): the menus have those already.
        const names = cliCommandNames(m.slash_commands)?.filter((n) => !n.startsWith(CLAUDE_PREFIX));
        if (names) this.output.emit({ type: "cli_commands", provider: this.def.id, names });
    }

    private startTurn(m: ClaudeFields) {
        const start = this.prompts.begin(m, this.namesPrompts);
        if ("withdrawn" in start) {
            const { withdrawn } = start;
            // Left in `withdrawn` until its result: Esc's cleanup waits for that (withdrawnRunEnded).
            this.cur = { ref: withdrawn, kind: "hidden" };
            liveDebug("claude", "turn: withdrawn prompt started; stopping it", { uuid: withdrawn });
            void this.prompts.interruptHidden();
            return;
        }
        const { uuids } = start;
        this.resetTurnState(m);
        // One of Claude Code's own for what an earlier process left behind: no model call, nothing to show (#429).
        if (uuids.length) this.tasks.leftBehind = false;
        else if (this.tasks.leftBehind) {
            this.cur = { ref: `left-behind-${++wakeRefs}`, kind: "hidden" };
            liveDebug("claude", "turn: report of what was left behind (hidden)", { ref: this.cur.ref });
            return;
        }
        const first = this.prompts.first(uuids);
        if (first?.kind === "carrier") {
            this.cur = { ref: uuids[0]!, kind: "hidden" };
            liveDebug("claude", "turn: carrier (hidden)", { uuid: uuids[0] });
            return;
        }
        if (first) {
            const ref = first.ref;
            this.cur = { ref, kind: this.wakeInfo.has(ref) ? "wake" : "user" };
            this.goals.startGoalWatch();
            liveDebug("claude", "turn: started", { ref, uuids, continued: first.kind === "steer" });
            if (first.kind === "prompt") {
                this.events({ t: "turn_started", ref, origin: "user", answers: uuids });
                this.tasks.stillDue();
            }
            // Esc came after Claude Code took the prompt, before this (unstartedPrompt): stopped now, as on a running turn.
            if (this.prompts.stopAtStart(ref)) {
                liveDebug("claude", "turn: started after Esc; stopping it", { ref });
                void this.interrupt(ref);
            } else if (this.turn().steerWanted) void this.steerSoon();
            return;
        }
        this.startWake(`wake-${++wakeRefs}`, { label: this.tasks.due?.label, ...(this.tasks.due?.report ? { report: this.tasks.due.report } : {}) });
    }

    private startWake(ref: string, info: { label?: string; report?: string }) {
        this.tasks.takeDue();
        this.wakeInfo.set(ref, info);
        this.cur = { ref, kind: "wake" };
        this.goals.startGoalWatch();
        liveDebug("claude", "turn: wake", { ref });
        this.events({ t: "turn_started", ref, origin: "wake" });
        this.tasks.stillDue();
        if (this.turn().steerWanted) void this.steerSoon();
    }

    private resetTurnState(m: ClaudeFields) {
        this.prompts.steering.clearTools();
        this.usage.reset();
        if (typeof m.session_id === "string" && m.session_id && m.session_id !== this.sessionId) {
            this.sessionId = m.session_id;
            this.events({ t: "session_id", id: m.session_id });
        }
        this.usage.start(m);
        this.noteCapabilities(m.capabilities);
    }

    private noteCapabilities(caps: unknown) {
        if (Array.isArray(caps)) this.sendNowCap = caps.includes("interrupt_send_now_v1");
    }

    private onResult(m: ClaudeFields) {
        this.goals.finish();
        this.usage.reportFastMode(m);
        const turn = this.cur;
        this.cur = undefined;
        this.prompts.steering.clearTools();
        this.usage.ended();
        const ids = [m.user_message_uuid, ...claudeIds(m.user_message_uuids)].filter((x): x is string => typeof x === "string" && x !== "");
        if (turn?.kind === "hidden") {
            liveDebug("claude", "turn: hidden ended", { ref: turn.ref });
            this.prompts.hiddenEnded(turn, ids);
            return;
        }
        const failure = this.usage.result(m, turn, ids);
        if (!turn) {
            // A result with no turn: an error before one started (a session it can't resume) ends the prompt waiting.
            if (!this.prompts.failWaiting(m, failure)) this.usage.failure ??= failure;
            return;
        }
        const ref = turn.ref;
        // A question dismissed or a plan turned down ends the turn as error_during_execution: the user's stop, not an error.
        const turnedDown = this.requests.takeTurnedDown(ref) && m.terminal_reason === "aborted_tools" && !this.prompts.isStopping(ref);
        const stopped = turnedDown || this.prompts.isStopping(ref);
        this.output.finish(stopped);
        // Cut by a message of ours written "now" (steerOnce), not stopped: it goes on with that message. Cut before the model
        // said anything, 2.1.316 calls it error_during_execution, with an [ede_diagnostic] error that isn't one.
        const cut = m.terminal_reason === "aborted_streaming" && !this.prompts.isStopping(ref);
        const reason: TurnEndReason = stopped ? "aborted" : m.subtype === "error_max_turns" ? "max_turns" : !cut && (m.subtype !== "success" || m.is_error) ? "error" : "done";
        // What was steered in meanwhile Claude Code runs after a turned-down question too: it's the user's next word.
        const goesOn = turnedDown || (reason !== "aborted" && reason !== "error");
        if (this.prompts.stillWaiting(turn, ids, goesOn)) return;
        if (this.prompts.steering.hold(ref, reason, goesOn)) return;
        this.prompts.endTurn(ref, reason, reason === "error" ? failure : undefined, reason === "error" ? this.usage.stopLimit() : undefined);
    }
}

/** How a live session's process is started, and spoken to: one per Cavvy session, as each has its own turn settings. */
class ClaudeCliAdapter implements AgentCliAdapter {
    readonly def: AgentCliDef;
    /** The turn under way, or the last one (set before each). */
    current?: LiveTurnConfig;
    conn?: ClaudeConnection;
    /** The account (claudeAccountKey) the last process was started with, kept after it ends. */
    accountKey?: string;

    constructor(
        provider: ProviderDef,
        private spending: Map<string, number>,
        private limitSeen: Map<string, string>,
        private statusOf: (accountId: string | undefined, signal?: AbortSignal) => Promise<{ status: AgentCliStatus }>,
        private models: (signal?: AbortSignal) => Promise<ModelInfo[]>,
    ) {
        const base = agentCli("claude-code")!;
        this.def = { ...base, id: provider.id, name: provider.name };
    }

    spawn(cfg: SpawnConfig): SpawnSpec {
        const bin = requireCli(this.def.id, CLAUDE_CLI);
        const env = cliEnv(this.def.id, cfg.accountId, cfg.cwd);
        const t = cfg as BackendTurn;
        const { pluginDir } = claudeSkills(this.def.id, t);
        const agentsPath = cfg.agents && Object.keys(cfg.agents).length && !cfg.readOnly ? agentsFileFor(cfg.agents) : undefined;
        const o = { pluginDir, agentsPath, append: [cfg.appendSystemPrompt, cfg.readOnly ? undefined : suggestNote(cfg.orchestrator)], memoryDir: claudeMemoryDirectory(env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR, cfg.cwd, cfg.trusted) };
        // In the mode now: the user can have switched since the turn was readied, with no process to tell.
        const { args } = claudeArgs(this.def.id, { ...cfg, mode: this.current?.t.session.mode() ?? cfg.mode }, o);
        // Without what changes on a running process (the model, effort, mode and fast mode) and the session it resumes.
        // Nor the account folders' deny rules: adding or removing an account restarts nothing (#375); a new process has them.
        const fixed = claudeArgs(this.def.id, { ...cfg, model: { ...cfg.model, id: "default", effortLevels: undefined, supportsFastMode: false }, effort: undefined, mode: "default", fastMode: false, resumeId: undefined, forkSession: false }, { ...o, accountDenies: false }).args;
        const fingerprint = spawnFingerprint({ bin, args: fixed, cwd: cfg.cwd, env, hooks: cfg.hooks ?? null });
        return { bin, args, cwd: cfg.cwd, env, fingerprint };
    }

    async connect(proc: JsonLinesProcess, events: CliEventSink, host: SessionHost, resume?: { resumeId?: string }): Promise<CliConnection> {
        const t = this.current?.t;
        if (t) this.accountKey = claudeAccountKey(this.def.id, t);
        const conn = new ClaudeConnection(proc, events, host, this.def, () => this.current!, this.spending, this.limitSeen, Boolean(resume?.resumeId));
        this.conn = conn;
        liveDebug("claude", "spawned", { pid: proc.pid });
        await conn.initialize();
        return conn;
    }

    status(accountId: string | undefined, signal?: AbortSignal) {
        return this.statusOf(accountId, signal);
    }

    listModels(signal?: AbortSignal) {
        return this.models(signal);
    }
}

/** The account a turn runs on, as its home's environment: another needs another process. */
function claudeAccountKey(provider: string, t: Pick<BackendTurn, "accountId" | "cwd">): string {
    try {
        return spawnFingerprint({ env: accountEnv(provider, t.accountId, t.cwd) });
    } catch {
        return `${t.accountId ?? "default"}?`;
    }
}

/** Cavvy's skills Claude Code doesn't read itself, as a plugin of their own; and the name it runs each by. */
function claudeSkills(provider: string, t: Pick<BackendTurn, "skills" | "cwd" | "trusted" | "accountId">): { pluginDir?: string; names: Map<string, string> } {
    const configDir = t.skills?.length ? claudeConfigDir(provider, t as BackendTurn) : undefined;
    const plugged = t.skills?.length ? forClaudeCode(t.skills, t.cwd, t.trusted, configDir) : [];
    const pluginDir = skillFolder(plugged, { plugin: true });
    const names = claudeNames(t.skills ?? [], pluginDir ? plugged : [], t.cwd, t.trusted, configDir);
    return { pluginDir, names };
}

/** Collects a turn's text and actions for its BackendResult, passing its events on. */
export class TurnRecord {
    private texts: string[] = [];
    private actions: string[] = [];
    private ended = new Set<string>();
    /** The reply being written (its words so far: its assistant frame isn't in yet), and how much of it a take had. */
    private writing = "";
    private writingTaken = 0;
    /** Calls under way, by id: their titles. */
    private running = new Map<string, string>();
    any = false;
    readonly sink: TurnSink;

    constructor(inner: TurnSink) {
        this.sink = {
            ...inner,
            emit: (e) => {
                if (e.type === "request_start") {
                    this.writing = "";
                    this.writingTaken = 0;
                } else if (e.type === "text") this.writing += e.text;
                else if (e.type === "assistant") {
                    let text = e.message.content.map((c) => (c.type === "text" ? c.text : "")).join("");
                    // Its start went before a message steered in while it was written (take): the rest goes after it.
                    if (this.writingTaken && text.startsWith(this.writing.slice(0, this.writingTaken))) text = text.slice(this.writingTaken);
                    this.writing = "";
                    this.writingTaken = 0;
                    if (text.trim()) this.texts.push(text);
                    this.any = true;
                } else if (e.type === "tool_start") this.running.set(e.call.id, titleFor(e.call.name, (e.call.input ?? {}) as Record<string, unknown>));
                else if (e.type === "tool_end" && !this.ended.has(e.call.id)) {
                    this.ended.add(e.call.id);
                    this.running.delete(e.call.id);
                    this.actions.push(titleFor(e.call.name, (e.call.input ?? {}) as Record<string, unknown>));
                    this.any = true;
                }
                inner.emit(e);
            },
        };
    }

    /** Words of its shown elsewhere than in the reply (a plan, on its card), for the history another model may go on from. */
    keep(text: string) {
        this.texts.push(text);
    }

    /**
     * What it said and did since this was last taken. `inFlight`: for a message steered in now, which Claude Code
     * takes after them: with the words of the reply being written and the calls under way.
     */
    take(inFlight = false): BackendResult {
        if (inFlight) {
            const words = this.writing.slice(this.writingTaken);
            if (words.trim()) this.texts.push(words);
            this.writingTaken = this.writing.length;
            for (const [id, title] of this.running) {
                this.ended.add(id);
                this.actions.push(title);
            }
            this.running.clear();
        }
        return { reason: "done", text: this.texts.splice(0).join("\n\n"), actions: this.actions.splice(0) };
    }
}

/** Claude Code's live sessions (one per Cavvy session) for a ClaudeCodeBackend. */
export class ClaudeLive {
    readonly pool: LiveCliPool;
    /** The host each session's last turn bound: wakes and session events go to it. */
    private hosts = new Map<string, SessionHost>();
    private bound = new Set<LiveCliSession>();

    constructor(
        private provider: ProviderDef,
        shared: { spending: Map<string, number>; limitSeen: Map<string, string> },
        statusOf: (accountId: string | undefined, signal?: AbortSignal) => Promise<{ status: AgentCliStatus }>,
        models: (signal?: AbortSignal) => Promise<ModelInfo[]>,
        o: Partial<LiveOptions> & { maxIdle?: number } = {},
    ) {
        // An adapter per session (the pool makes one with each): it's told what turn is under way.
        this.pool = new LiveCliPool(() => new ClaudeCliAdapter(provider, shared.spending, shared.limitSeen, statusOf, models), { idleMs: liveTiming.idleMs, stopConfirmMs: liveTiming.stopConfirmMs, ...o });
    }

    get(key: string): LiveCliSession | undefined {
        return this.pool.get(key, this.provider.id);
    }

    private adapter(key: string): ClaudeCliAdapter | undefined {
        return this.get(key)?.adapter as ClaudeCliAdapter | undefined;
    }

    private configure(t: BackendTurn, adapter: ClaudeCliAdapter, rec: TurnRecord): string {
        const { names } = claudeSkills(this.provider.id, t);
        // What Cavvy put before the user's words goes in a block of its own before theirs (see textBlocks).
        const { preamble, text: prompt } = splitPreamble(claudePrompt(t.prompt, t.request, t.skills ?? [], names, formatSkill, t.requestAfter), t.preamble);
        adapter.current = {
            t,
            context: t.goalContext ?? preamble,
            steer: async ({ live, recording }) => {
                // What the turn said and did up to now, the reply it's writing and the calls it's running too: Claude
                // Code takes the message after them.
                const queued = await rec.sink.drainQueued(() => (recording(), rec.take(true)), live);
                // One with attachments (settle) is the user's, whatever its words.
                const fromWake = (m: SteerMessage) => !m.settle && Boolean(rec.sink.fromWake?.(m.text));
                const typed = queued.filter((m) => !fromWake(m));
                const woke = queued.filter(fromWake);
                const settles = typed.flatMap((m) => (m.settle ? [m.settle.bind(m)] : []));
                return [
                    ...(typed.length
                        ? [{
                              text: typed.map((m) => m.text).filter(Boolean).join("\n\n"),
                              images: typed.flatMap((m) => m.images),
                              documents: typed.flatMap((m) => m.documents),
                              parts: typed,
                              ...(settles.length ? { settle: async (sent: boolean) => void (await Promise.all(settles.map((s) => s(sent)))) } : {}),
                          }]
                        : []),
                    ...(woke.length ? [{ text: woke.map((m) => m.text).join("\n\n"), synthetic: true, parts: woke }] : []),
                ];
            },
            undelivered: (messages) => rec.sink.undelivered?.(messages),
            steered: (messages) => rec.sink.steered?.(messages),
            steersRead: (messages) => rec.sink.steersRead?.(messages),
            // What was sent to steer with before this subscribed (below) goes once the turn starts.
            steerWanted: true,
        };
        return prompt;
    }

    async runTurn(t: BackendTurn): Promise<BackendResult> {
        const key = t.sessionKey;
        let live = this.pool.session(key, this.provider.id);
        // Another CLI session than the one running (rewound, forked from, a fresh start after the account changed or
        // the old one couldn't be resumed): the old process goes, and what runs under it.
        if (!t.adopt && live.sessionId && t.resumeId !== live.sessionId) {
            const tasks = live.tasks.running().length;
            liveDebug("claude", "session changed: releasing", { key, was: live.sessionId, now: t.resumeId, tasks });
            await this.release(key);
            if (tasks) t.sink.emit({ type: "notice", level: "warn", message: `Claude Code's earlier session was let go: ${plural(tasks, "background task")} stopped with it.` });
            live = this.pool.session(key, this.provider.id);
        }
        // The same CLI session on another account (one sharing its history, #377): never on the process signed in as
        // the one it was switched from, even with background work running (which a restart would otherwise wait for).
        // Let go, not restarted: a fresh one resumes it, and says so if the new account's CLI can't (resumeFailed).
        const was = this.adapter(key)?.accountKey;
        const otherAccount = was !== undefined && was !== claudeAccountKey(this.provider.id, t);
        // A turn the earlier account's process started by itself is never taken over under another account's session
        // (the switch lets that process go: Runtime.setAccount). Refused before anything is bound or drained, so a
        // message waiting to be steered into it goes with the next turn instead, on the new account.
        if (t.adopt && otherAccount) {
            liveDebug("claude", "wake from another account's process: not taken", { key, ref: t.adopt });
            return { reason: "error", text: "", actions: [], error: "Claude Code's turn ran on the account this session switched from, so it isn't taken over." };
        }
        if (!t.adopt && otherAccount) {
            const tasks = live.tasks.running().length;
            liveDebug("claude", "account changed: releasing", { key, id: live.sessionId, tasks });
            await this.release(key);
            if (tasks) t.sink.emit({ type: "notice", level: "warn", message: `Claude Code was restarted for the account change: ${plural(tasks, "background task")} stopped.` });
            live = this.pool.session(key, this.provider.id);
        }
        // A copy of this session was forked off (/fork): its CLI session is to be forked, not continued in place (the
        // copy forks it later, and would see what's added here). With nothing in the background the process goes and
        // the next one forks it; with work running that would stop it, so the turn goes on in place.
        if (!t.adopt && t.forkSession && live.sessionId && t.resumeId === live.sessionId && live.state !== "dead") {
            const quiet = live.quiet();
            liveDebug("claude", quiet ? "fork asked: releasing to fork" : "fork asked with background work running: continuing in place", { key, id: live.sessionId, tasks: live.tasks.running().length });
            if (quiet) {
                await this.release(key);
                live = this.pool.session(key, this.provider.id);
            }
        }
        const adapter = this.adapter(key)!;
        this.hosts.set(key, t.session);
        this.watch(key, live);
        const rec = new TurnRecord(t.sink);
        const prompt = this.configure(t, adapter, rec);
        // A message to steer with goes to Claude Code as it's sent, not at the next step (Codex's turn/steer does the same).
        const stopSteering = t.sink.onQueued?.(() => {
            if (adapter.current?.t !== t) return;
            adapter.current.steerWanted = true;
            void this.adapter(key)?.conn?.steerSoon();
        });
        let r: LiveTurnResult;
        try {
            if (t.adopt) {
                live.bind(t.session);
                r = await live.adopt(t.adopt, rec.sink, t.signal).catch((e) => ({ reason: "error" as const, error: (e as Error).message }));
            } else {
                r = await live.runTurn({ text: prompt, images: t.images, documents: t.documents, synthetic: t.synthetic }, rec.sink, t.signal, { spawn: t, settings: { model: t.model, mode: t.mode, effort: t.effort, fastMode: t.fastMode }, host: t.session });
            }
        } finally {
            stopSteering?.();
            // Ended, or failed to start: its settings are kept, not its prompt, images and documents.
            if (adapter.current?.t === t) adapter.current = { t: settledTurn(t) };
        }
        liveDebug("claude", "turn result", { key, ref: r.ref, reason: r.reason, unanswered: r.unanswered, deferred: r.deferred });
        if (r.unanswered) t.sink.emit({ type: "notice", level: "warn", message: "Claude Code didn't answer the stop in time. The turn ended here; its process is kept, with what it runs in the background. If it stays busy, restart it with /tasks restart (that stops its background work)." });
        if (r.deferred) t.sink.emit({ type: "notice", level: "info", message: `New Claude Code settings apply once its background work ends (${plural(r.deferred.tasks, "task")} running). /tasks restart applies them now, stopping it.` });
        const out = rec.take();
        const error = r.error;
        // An idle process may have been reaped. Its id remains on the live session during the new
        // process's startup, even if that process reports the conversation has gone.
        const resumeFailed = Boolean(!t.adopt && r.reason === "error" && r.refused && claudeSessionGone(t.resumeId, error ?? ""));
        if (r.reason === "error") return { ...out, reason: "error", error: resumeFailed ? `Couldn't resume the Claude Code session: ${error}` : (error ?? "Claude Code stopped with an error."), resumeFailed, ...(r.limit ? { limit: r.limit } : {}), ...(r.refused && !t.adopt ? { refused: true } : {}) };
        if (r.reason === "done" && !rec.any && !t.adopt && !t.prompt.trimStart().startsWith("/")) t.sink.emit({ type: "notice", level: "warn", message: "Claude Code ended the turn without a reply." });
        return { ...out, reason: r.reason, ...(r.refused && !t.adopt ? { refused: true } : {}), ...(r.unanswered ? { unanswered: true } : {}) };
    }

    /** Each live session's wakes and session-level events, to the host its last turn bound. */
    private watch(key: string, live: LiveCliSession) {
        if (this.bound.has(live)) return;
        this.bound.add(live);
        live.onWake((w) => {
            const info = this.adapter(key)?.conn?.wakeInfo.get(w.ref);
            liveDebug("claude", "wake → host", { key, ref: w.ref });
            this.hosts.get(key)?.onWake?.({ provider: this.provider.id, ref: w.ref, ...(info?.label ? { label: info.label } : {}), ...(info?.report ? { report: info.report } : {}) });
        });
        live.onEvent((e: CliEvent) => {
            const host = this.hosts.get(key);
            if (!host) return;
            // The process's own account: after a switch, what it still reports is that account's (the next turn replaces it).
            if (e.t === "task") host.emitSession?.({ type: "background_task", task: e.task, accountId: live.account });
            else if (e.t === "turn_event") host.emitSession?.({ type: "event", event: e.event });
            else if (e.t === "limits") host.limits?.(e.limits, e.partial);
            else if (e.t === "cwd") host.emitSession?.({ type: "event", event: { type: "cwd", cwd: e.cwd } });
        });
    }

    async stopBackground(key: string, ids?: string[]): Promise<Record<string, BackgroundStop>> {
        const live = this.get(key);
        if (!live) return Object.fromEntries((ids ?? []).map((id) => [id, "unknown" as const]));
        return live.stopTasks(ids);
    }

    /** The user's permission mode changed: each running process takes its session's now. */
    setMode() {
        for (const [key, host] of this.hosts) {
            const live = this.get(key);
            const conn = this.adapter(key)?.conn;
            if (conn && live && live.state !== "dead" && live.state !== "stopping") conn.setMode(host.mode());
        }
    }

    async restart(key: string): Promise<void> {
        await this.get(key)?.restart();
    }

    /** What a wake turn no session takes over said (AgentBackendClient.wakeReport), from whichever process has it. */
    async wakeReport(ref: string): Promise<string | undefined> {
        const live = this.pool.list().find((s) => s.hasWake(ref));
        // However long its turn takes: what it says late isn't dropped.
        const text = await live?.wakeText(ref);
        return text?.trim() ? redact(text.trim()) : undefined;
    }

    async release(key: string): Promise<void> {
        liveDebug("claude", "release", { key, tasks: this.get(key)?.tasks.running().length ?? 0 });
        const live = this.get(key);
        // Its host still hears what stops with it (its background tasks, stopped with the process).
        await this.pool.release(key, this.provider.id);
        if (live) this.bound.delete(live);
        if (!this.get(key)) this.hosts.delete(key);
    }

    async shutdown(): Promise<void> {
        await this.pool.shutdownAll();
    }
}
