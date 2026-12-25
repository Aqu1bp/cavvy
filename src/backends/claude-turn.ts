// Start and drive a single Claude Code process, handling its requests and accounting for its results.

import { isAbsolute } from "path";
import type { Usage } from "../providers/types";
import type { ProviderDef } from "../providers/registry";
import type { PlanLimits } from "../server/protocol";
import { cliNotice } from "./notice-data";
import { creditsNote, limitAccountLabel, limitNews, limitNotice, limitStopOf, limitStopReport, mergeLimits, nearLimitWords, parseClaudeRateLimit, resetPhrase, resetSentence } from "./limits";
import { cliEnv } from "../providers/agent-env";
import { claudeCodeWindow } from "../providers/anthropic-models";
import { signInAdvice } from "./account-login";
import { claudeMemoryDirectory } from "./claude-memory";
import type { PermissionMode } from "../permissions/modes";
import { redact } from "../util/redact";
import { cliCommandNames } from "../agent/custom-commands";
import { CLAUDE_PREFIX } from "./native-skills";
import { JsonLinesProcess, cliMessage } from "./cli";
import { writeAgentsFile } from "./claude-agents";
import type { BackgroundStop, SessionHost, TurnSink, BackendResult, BackendTurn } from "./types";
import { ClaudeGoalWatch, claudeTranscriptFile, claudeGoal } from "./claude-goal";
import { suggestNote } from "../tools/suggest-tools";
import { SESSION_VAR } from "../util/session-processes";
import { ClaudeSteering } from "./claude-steering";
import { ClaudeOutput } from "./claude-output";
import { ClaudeBackground, backgroundNote, backgroundTiming } from "./claude-background";
import { answerPermission, ClaudeHooks, refusal } from "./claude-answers";
import { type ClaudeControls, type ClaudeFields, liveTiming, requestId, attachTiming, claudeBlocks, claudeNumber, claudeParent, claudeRecord, claudeRequest, claudeResults, claudeRetryReason, claudeSessionGone, claudeText } from "./claude-protocol";
import { MODES, saysWhyItAsks, servedToolPolicies } from "./claude-policy";
import { claudeArgs, claudeConfigDir, servedUrl } from "./claude-args";
import { toCavvy, titleFor, claudeWorktreeMove, resultText, resultDisplay, resultImages } from "./claude-items";

/** How often the transcript is looked at for the goal's progress while Claude Code runs. */
const GOAL_POLL_MS = 400;

/** One `claude -p` run: a prompt, plus any messages queued while it worked. */
export class ClaudeTurn {
    private proc!: JsonLinesProcess;

    private readonly output: ClaudeOutput;
    private steering!: ClaudeSteering;
    private background!: ClaudeBackground;
    private sessionId?: string;
    /** Its /goal, followed in its transcript. */
    private goals?: ClaudeGoalWatch;
    private billedToPlan = false;
    private resolvedModel?: string;
    private contextTokens?: number;

    /** It said it's compacting its context, and not yet that it's done. */
    private compacting = false;
    private failure?: string;
    /** CLI-generated assistant error prose, kept out of model history. */
    private diagnostic?: string;
    private reason?: BackendResult["reason"];
    private signedOut = false;
    /** The turn failed on the plan's usage limit; when that resets (ms), if Claude Code said. */
    private limitHit = false;
    private limits?: PlanLimits;
    /** This turn said the limit was reached (its error says it again, with when it resets). */
    private reachedNoted = false;

    private controls: ClaudeControls = new Map();
    /** It says why it asks (saysWhyItAsks). */
    private saysWhy = false;

    /** The run is being ended (its process stopped). */
    private finishing = false;

    /** Cavvy's hooks registered with Claude Code, by the callback id it sends back. */
    private hooks = new ClaudeHooks();
    /** Cavvy's skills, as a plugin folder (src/backends/native-skills.ts). */
    pluginDir?: string;
    /** The name Claude Code runs each of Cavvy's skills by (claudeNames), for the prompts sent during the run. */
    skillNames: ReadonlyMap<string, string> = new Map();

    /** Where --agents reads from, removed when the process exits. */
    private agentsFile?: { path: string; remove: () => void };

    constructor(
        private def: ProviderDef,
        private bin: string,
        private t: BackendTurn,
        /** What the session it resumes had spent before (its totals include that). */
        private spent?: number,
        /** The client's: each limit window's last status and reset (limitNews). */
        private limitSeen = new Map<string, string>(),
    ) {
        this.output = new ClaudeOutput(t.sink);
    }

    get sessionKey(): string {
        return this.t.sessionKey;
    }

    stopBackground(ids?: string[]): Promise<Record<string, BackgroundStop>> {
        // A synchronous startup notice can arrive before the process exists.
        if (!this.background) return Promise.resolve(Object.fromEntries((ids ?? []).map((id) => [id, "unknown" as const])));
        return this.background.stopBackground(ids);
    }

    private get aborted(): boolean {
        return this.steering.stopped;
    }

    /** The session's spend so far, as its last result put it. */
    spending(): { sessionId: string; total: number } | undefined {
        return this.sessionId && this.spent !== undefined ? { sessionId: this.sessionId, total: this.spent } : undefined;
    }

    /** The session's side of the host: permissions, usage, background tasks. */
    private get cliSession(): SessionHost {
        return this.t.session;
    }

    /** This turn's events and steering. */
    private get sink(): TurnSink {
        return this.t.sink;
    }

    /** The mode of the agent running this turn, as it is now. */
    agentMode(): PermissionMode {
        return this.cliSession.mode();
    }

    private args(): string[] {
        const t = this.t;
        // Cavvy's agents, for its own Agent tool (a file: -p reads one, and prompts can outgrow an argument).
        if (t.agents && Object.keys(t.agents).length && !t.readOnly) this.agentsFile ??= writeAgentsFile(t.agents);
        const { args, mcpWarning } = claudeArgs(this.def.id, t, {
            pluginDir: this.pluginDir,
            memoryDir: claudeMemoryDirectory(claudeConfigDir(this.def.id, t), t.cwd, t.trusted),
            agentsPath: this.agentsFile?.path,
            append: [t.appendSystemPrompt, t.goalContext, t.readOnly ? undefined : suggestNote(t.orchestrator),
                backgroundNote(t.backgroundWaitSec),
            ],
        });
        if (mcpWarning) this.sink.emit({ type: "notice", level: "warn", message: mcpWarning });
        return args;
    }

    setMode(m: PermissionMode) {
        this.proc?.send({ type: "control_request", request_id: requestId(), request: { subtype: "set_permission_mode", mode: MODES[m] } });
    }

    /** End the run from outside its loop: Claude Code is stopped (it would otherwise wait on its background work), and its output ends. */
    private finish() {
        if (this.finishing) return;
        this.finishing = true;
        this.background.stopTimers();
        // Then its output stops being read, even if something it started still holds it open.
        void this.proc.stop(this.aborted ? 1000 : 3000).then(() => this.proc.kill());
    }

    /** Keep delegation credentials on stdin; native project/user/plugin MCP servers load through Claude Code. */
    private async attach() {
        const o = this.t.orchestrator;
        if (!o || this.t.readOnly) return;
        const warn = (message: string) => this.sink.emit({ type: "notice", level: "warn", message });
        const servers = {
            [o.name]: {
                type: "http",
                url: servedUrl(o),
                headers: { Authorization: o.authorization },
                timeout: o.toolTimeoutSec * 1000,
                // Loaded when a task needs them (Claude Code's ToolSearch; their names are listed to the model): always loaded, their
                // definitions were ~13 KB, ~3,300 tokens, on every request of every step, for tools most turns never use.
                alwaysLoad: false,
                tools: servedToolPolicies(o),
            },
        };
        const id = requestId();
        const answered = new Promise<ClaudeFields>((resolve) => this.controls.set(id, resolve));
        this.proc.send({ type: "control_request", request_id: id, request: { subtype: "mcp_set_servers", servers } }, { required: true });
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const r = await Promise.race([answered, this.proc.exited.then(() => undefined), new Promise<undefined>((resolve) => (timer = setTimeout(() => {
            timedOut = true;
            resolve(undefined);
        }, attachTiming.timeoutMs)))]);
        clearTimeout(timer);
        this.controls.delete(id);
        if (this.aborted) return;
        // CLI errors may echo arbitrary env/header values; names and static reasons only.
        const failed = !r || r.subtype !== "success" ? Object.keys(servers) : Object.keys(servers).filter((name) => claudeRecord(claudeRecord(r.response)?.errors)?.[name]);
        if (failed.length) warn(`Claude Code ${timedOut ? "timed out waiting for" : "couldn't connect to"} MCP servers: ${failed.map((name) => redact(name)).join(", ")}.`);
    }

    private startProcess() {
        let env: ReturnType<typeof cliEnv>;
        try {
            env = cliEnv(this.def.id, this.t.accountId, this.t.cwd);
            // Marked as its session's, as a live process is (LiveCliSession.start): a sub-agent's turns run here.
            this.proc = new JsonLinesProcess(this.bin, this.args(), { cwd: this.t.cwd, env: this.t.processMark ? { ...env, [SESSION_VAR]: this.t.processMark } : env });
        } catch (e) {
            this.agentsFile?.remove();
            throw e;
        }
        // Its /goal, as it goes: read from its transcript (src/backends/claude-goal.ts).
        this.goals = new ClaudeGoalWatch(() => (this.sessionId ? claudeTranscriptFile(env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR, this.t.cwd, this.sessionId) : undefined), Date.now(), (goal) => this.sink.emit({ type: "goal", goal }));
        this.steering = new ClaudeSteering(this.proc, this.controls, this.sink, this.output, {
            sessionId: () => this.sessionId,
            finishing: () => this.finishing,
            sending: () => this.background.sending(),
            resetReason: () => { this.reason = undefined; },
        }, this.t.skills, this.skillNames);
        this.background = new ClaudeBackground(this.def.id, this.t, this.proc, this.controls, this.steering, this.output, {
            finishing: () => this.finishing,
            finish: () => this.finish(),
            replay: (message) => this.onSystem(message),
        });
    }

    private initialize(content: unknown[]) {
        // As on the live path, don't hand over a prompt before the CLI accepts the initialization
        // (including its hooks). The MCP server can still be attached while that answer is on its way.
        const id = requestId();
        const failStart = (message: string) => {
            if (this.finishing || this.aborted || this.proc.hasExited) return;
            this.failure = message;
            void this.proc.kill();
        };
        const initTimer = setTimeout(() => failStart("Claude Code didn't answer initialize in time."), liveTiming.initializeMs);
        const initialized = Promise.withResolvers<boolean>();
        this.controls.set(id, (r) => {
            clearTimeout(initTimer);
            this.controls.delete(id);
            if (r.subtype !== "success") failStart(`Claude Code: ${redact(String(r.error ?? "initialize failed"))}`);
            initialized.resolve(r.subtype === "success");
        });
        void this.proc.send({ type: "control_request", request_id: id, request: { subtype: "initialize", ...this.hooks.registration(this.cliSession, this.t.hooks) } }).then((sent) => {
            if (!sent && this.controls.has(id)) failStart("Claude Code closed its input before initialization.");
        });
        void Promise.all([initialized.promise, this.attach()]).then(async ([ok]) => {
            if (ok && !this.aborted && !(await this.steering.sendUser(content, this.t.synthetic))) failStart("Claude Code closed its input before the prompt could be sent.");
        });
        return () => {
            clearTimeout(initTimer);
            if (this.controls.delete(id)) initialized.resolve(false);
        };
    }

    private resultReceived(m: ClaudeFields) {
        this.output.endTurn();
        this.goals?.poll();
        this.background.endTurn();
        const ours = this.steering.endTurn(m);
        this.background.promptsAnswered();
        this.onResult(m, ours);
        this.steering.noteAnswer(ours);
        this.background.syncBackground();
    }

    async run(content: unknown[]): Promise<BackendResult> {
        const { signal } = this.t;
        if (signal.aborted) return { reason: "aborted", text: "", actions: [], refused: true };
        this.startProcess();
        const { steering, background } = this;
        const stopSteering = steering.listen(signal);
        const stopInitializing = this.initialize(content);
        const goalTimer = setInterval(() => this.goals?.poll(), GOAL_POLL_MS);
        let threw = true;
        try {
            // Claude Code gone (a crash) while something it started holds its output open: once all it wrote is
            // read and nothing more comes for a moment, the run ends rather than waiting for good.
            for await (const m of this.proc.messages({ quietAfterExitMs: backgroundTiming.exitDrainMs })) {
                while (steering.frameGate) await steering.frameGate;
                if (m.type === "result") {
                    this.resultReceived(m);
                    if (steering.waitForWithdrawal()) continue;
                    if (this.aborted || (await background.idle())) break;
                    continue;
                }
                this.onMessage(m);
                background.syncBackground();
                this.output.endStep(m);
                // A step ended: what a host that doesn't say when it queues (TurnSink.onQueued) has waiting goes now.
                // Awaited, so the timeline keeps the order they were delivered in.
                if (steering.shouldDrain(m)) await steering.deliverQueued();
                // Between turns, what changes in the background can end the run.
                if (!steering.active && (await background.idle())) break;
            }
            threw = false;
        } finally {
            stopSteering?.();
            stopInitializing();
            clearInterval(goalTimer);
            this.goals?.poll();
            steering.unlisten(signal);
            background.stopTimers();
            this.finishing = true;
            // Not stopped (stdin closed, it would run what it has queued) before Esc's withdrawal has settled.
            await steering.withdrawal;
            await this.proc.stop(this.aborted ? 1000 : 3000);
            background.processGone(threw);
            this.agentsFile?.remove();
            // Polling may still be recording a queued prompt's start. Finish it before Agent records the end.
            try {
                await background.checking;
                await steering.delivery;
            } finally {
                steering.clearInterrupt();
            }
        }
        const backgroundStopped = background.close();
        this.output.closeOpen(this.aborted);
        const { text, actions } = this.output;
        steering.returnWithdrawn();
        // Stopped before the prompt went: Claude Code never had it.
        if (this.aborted) return { reason: "aborted", text, actions, backgroundStopped, ...(steering.sent ? {} : { refused: true }) };
        const error = this.failure && this.diagnostic && !this.failure.includes(this.diagnostic) ? `${this.failure} ${this.diagnostic}` : this.failure;
        // A session it can't find ends with an error result (or exit) before init.
        const err = this.proc.stderr();
        const resumeFailed = !this.sessionId && claudeSessionGone(this.t.resumeId, `${this.failure ?? ""}\n${err}`);
        // An initialization error can arrive as a result with no prompt id. It didn't answer our
        // prompt if the CLI exited before we could send one.
        if (!steering.sent || !steering.complete || steering.pending || resumeFailed) {
            const code = await this.proc.exited;
            const why = [error, cliMessage(err)].filter(Boolean).join(": ") || `claude exited with code ${code}`;
            // No turn started (no init): it exited before taking the prompt, which isn't in its session. Once a turn has
            // started, it keeps the prompt in its transcript, even when the request then fails (signed out, the limit).
            const refused = (!steering.sent || !background.started) && !resumeFailed;
            return { reason: "error", text, actions, backgroundStopped, error: resumeFailed ? `Couldn't resume the Claude Code session: ${why}` : `Claude Code stopped: ${why}`, resumeFailed, ...this.limitStop(), ...(refused ? { refused } : {}) };
        }
        const reason = this.reason ?? "done";
        // An answer with nothing in it (not a command of Claude Code's own, like /compact): said, so the turn isn't just blank.
        if (reason === "done" && !text.trim() && !actions.length && !this.t.prompt.trimStart().startsWith("/")) this.sink.emit({ type: "notice", level: "warn", message: "Claude Code ended the turn without a reply." });
        return { reason, text, actions, error, backgroundStopped, ...(reason === "error" ? this.limitStop() : {}) };
    }

    /** The turn stopped on the plan's usage limit: when it resets, for an automatic resume. */
    private limitStop(): Pick<BackendResult, "limit"> {
        return this.limitHit ? { limit: limitStopOf(this.limits, this.limits?.reached ? this.limits.resetsAt : undefined) } : {};
    }

    private fastModeNotice?: string;
    private fastModeObserved = false;

    private reportFastMode(m: ClaudeFields) {
        if (m.fast_mode_state === "on") this.fastModeObserved = true;
        if (!this.t.fastMode || typeof m.fast_mode_state !== "string" || m.fast_mode_state === "on") return;
        const reason = typeof m.fast_mode_disabled_reason === "string" ? m.fast_mode_disabled_reason.replace(/_/g, " ") : m.fast_mode_state;
        if (reason === this.fastModeNotice) return;
        this.fastModeNotice = reason;
        this.sink.emit({ type: "notice", level: "warn", message: `Claude Code is not using fast mode (${reason}). Account, organization settings or capacity can limit availability.` });
    }

    private onMessage(m: ClaudeFields) {
        const parent = claudeParent(m);
        switch (m.type) {
            case "control_request":
                void this.onControlRequest(m);
                break;
            case "command_lifecycle":
                this.steering.onLifecycle(m);
                break;
            case "control_response": {
                const r = claudeRecord(m.response) ?? {};
                const answer = claudeRecord(r.response) ?? {};
                this.reportFastMode(answer);
                if (Array.isArray(answer.models)) {
                    this.saysWhy = saysWhyItAsks(answer.claude_code_version);
                    this.steering.setVersion(answer.claude_code_version);
                }
                this.controls.get(claudeText(r.request_id) ?? "")?.(r);
                break;
            }
            case "system":
                this.onSystem(m);
                break;
            case "stream_event":
                if (parent === null) this.output.onStreamEvent(claudeRecord(m.event) ?? {});
                break;
            case "assistant":
                if (parent !== undefined) this.onAssistant(parent, m);
                break;
            case "user":
                if (parent === null) this.onToolResults(m);
                else if (parent) this.background.onSubToolResults(parent, m);
                break;
            case "rate_limit_event":
                this.onRateLimit(claudeRecord(m.rate_limit_info) ?? {});
                break;
            case "active_goal":
                // Its remote sessions report the goal themselves; the transcript says the same, and more (met, impossible).
                this.goals?.poll();
                if (!this.goals?.found) this.sink.emit({ type: "goal", goal: claudeGoal(m.value) });
                break;
        }
    }

    private onSystem(m: ClaudeFields) {
        this.reportFastMode(m);
        switch (m.subtype) {
            case "init":
                this.onInit(m);
                break;
            case "background_tasks_changed":
                this.background.tasksChanged(m);
                break;
            case "task_progress":
                this.background.agentUsage(claudeText(m.tool_use_id) ?? "", m.usage);
                break;
            case "task_started":
                this.background.taskStarted(m);
                break;
            case "task_notification":
                this.background.taskEnded(m);
                break;
            case "api_retry": {
                const delay = claudeNumber(m.retry_delay_ms ?? m.delay_ms);
                this.sink.emit({ type: "retry", attempt: claudeNumber(m.attempt, 1), delayMs: delay, reason: claudeRetryReason(m) });
                break;
            }
            case "status":
                this.onStatus(m);
                break;
            case "compact_boundary":
                this.sink.emit({ type: "notice", level: "info", message: "Claude Code compacted its context.", data: { compacted: true } });
                break;
            case "informational":
                if (typeof m.content === "string" && m.content.trim()) {
                    const level = m.level === "warning" ? "warn" : m.level === "error" ? "error" : "info";
                    this.sink.emit({ type: "notice", level, message: m.content, data: cliNotice(this.def.id, level, m.content) });
                }
                break;
        }
    }

    private onInit(m: ClaudeFields) {
        this.background.clearWait();
        this.steering.beginTurn();
        this.background.beginTurn();
        if (typeof m.session_id === "string" && m.session_id) {
            this.sessionId = m.session_id;
            this.cliSession.sessionId(m.session_id);
        }
        // No API key behind it: the turn runs on the user's plan, not per-token billing.
        this.billedToPlan = m.apiKeySource === "none";
        if (typeof m.model === "string") this.resolvedModel = m.model;
        // Where it works this turn: a worktree it entered stays its folder, across turns and when resumed.
        if (typeof m.cwd === "string" && isAbsolute(m.cwd)) this.sink.emit({ type: "cwd", cwd: m.cwd });
        // It runs these itself when one is the prompt (/context, a skill): they aren't mistyped commands.
        // Not Cavvy's own skills (cavvy:name): the menus have those already.
        const names = cliCommandNames(m.slash_commands)?.filter((n) => !n.startsWith(CLAUDE_PREFIX));
        if (names) this.sink.emit({ type: "cli_commands", provider: this.def.id, names });
        this.steering.deliverEarly();
    }

    private onStatus(m: ClaudeFields) {
        // Its own compaction, at a full context: nothing else comes until it's done (about a minute at 370K).
        // A sub-agent's isn't said (2.1.354).
        if (m.status === "compacting") {
            if (this.aborted) return;
            this.compacting = true;
            this.sink.emit({ type: "activity", text: "Compacting conversation" });
        } else if (this.compacting) {
            // Done, or it couldn't: either way the model's request follows. A stop says so itself.
            this.compacting = false;
            if (!this.aborted) this.sink.emit({ type: "activity", text: "Thinking" });
        }
    }

    private onAssistant(parent: string | null, m: ClaudeFields) {
        const msg = claudeRecord(m.message) ?? {};
        const blocks = claudeBlocks(msg.content);
        if (parent) return this.background.onSubAssistant(parent, blocks);
        const u = claudeRecord(msg.usage);
        if (u) {
            const tokens = claudeNumber(u.input_tokens) + claudeNumber(u.cache_read_input_tokens) + claudeNumber(u.cache_creation_input_tokens) + claudeNumber(u.output_tokens);
            // Shown as it works: a long turn's context doesn't wait for its result.
            if (tokens && tokens !== this.contextTokens) this.cliSession.context?.(tokens, claudeCodeWindow(this.resolvedModel));
            this.contextTokens = tokens;
        }
        if (m.error) {
            this.onAssistantError(claudeText(m.error) ?? "unknown");
            // These blocks are CLI diagnostics, not model prose. Preserve genuine
            // earlier replies; the Agent records failure as a notice, outside history.
            const detail = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
            if (detail.trim()) this.diagnostic = redact(detail);
            return;
        }
        for (const b of blocks) {
            if (b.type === "text" && b.text.trim()) {
                this.output.recordText(b.text);
                this.sink.emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: b.text }], provider: this.def.id, model: this.t.model.id } });
            } else if (b.type === "tool_use") {
                const { name, input } = toCavvy(b.name, b.input);
                const title = titleFor(name, input);
                this.output.startTool(b.id, name, input, title, this.steering.active);
                this.background.toolStarted(b, input);
                this.sink.emit({ type: "tool_start", call: { type: "tool_call", id: b.id, name, input }, title });
            }
        }
    }

    private onToolResults(m: ClaudeFields) {
        const blocks = claudeResults(m);
        for (const b of blocks) {
            const p = this.output.pending(b.tool_use_id);
            if (!p) continue;
            let content = resultText(b.content);
            if (p.name === "Task" || p.name === "Skill") {
                const report = this.background.agentResult(p, b, m, content);
                if (report === undefined) continue;
                content = report;
            }
            // The structured result (for diffs) describes the message's one tool result.
            const structured = blocks.length === 1 && !b.is_error ? resultDisplay(p, m.tool_use_result, this.t.cwd) : undefined;
            this.output.endTool(b.tool_use_id, p, content, b.is_error, structured, resultImages(b.content));
            const moved = blocks.length === 1 && !b.is_error ? claudeWorktreeMove(p.name, m.tool_use_result) : undefined;
            if (moved) this.sink.emit({ type: "cwd", cwd: moved });
        }
    }

    private onAssistantError(error: string) {
        if (error === "authentication_failed") {
            this.signedOut = true;
            this.failure = `Claude Code isn't signed in, or its sign-in expired. ${signInAdvice(this.def.id, this.t.accountId)}`;
        } else if (error === "rate_limit") {
            this.limitHit = true;
            this.noteLimits(limitStopReport(this.def.id, this.t.accountId ?? "default"), true);
            this.failure = this.limitFailure();
        }
        else if (error === "billing_error") this.failure = "Claude Code reported a billing problem with the account it's signed in to.";
        else this.failure = `Claude Code reported an error: ${error}`;
    }

    private noteLimits(limits: PlanLimits, partial: boolean) {
        this.limits = mergeLimits(this.limits, limits, partial);
        this.cliSession.limits?.(limits, partial);
    }

    private limitFailure(): string {
        return `${limitAccountLabel(this.def.id, this.t.accountId)}: usage limit reached. ${resetSentence(this.limits?.resetsAt, "Claude Code")} Choose another account with /account or the plan meter, then send again.`;
    }

    private onRateLimit(info: ClaudeFields) {
        const parsed = parseClaudeRateLimit(info, Date.now(), this.t.accountId ?? "default");
        if (parsed) {
            // A sparse rejection must not forget another window that still blocks this turn.
            this.limits = mergeLimits(this.limits, parsed.limits, parsed.partial);
            this.cliSession.limits?.(parsed.limits, parsed.partial);
        }
        const w = parsed?.limits.windows.find((x) => x.id === info.rateLimitType);
        // Every status counts, so a warning after the window was fine again (or reset) is news again.
        const news = typeof info.status === "string" && limitNews(this.limitSeen, `${this.t.accountId ?? "default"}:${String(info.rateLimitType ?? "")}`, info.status, w?.resetsAt);
        if (info.status !== "rejected" && info.status !== "allowed_warning") return;
        const which = w ? `${w.label.charAt(0).toLowerCase()}${w.label.slice(1)} ` : "";
        if (info.status === "rejected") {
            // The turn's error (it may have come first) says when, now that it's known.
            if (this.limitHit) this.failure = this.limitFailure();
            if (this.reachedNoted) return;
            this.reachedNoted = true;
            // On extra usage it isn't a stop: the turn goes on, and it costs.
            const credits = creditsNote(this.limits, "extra usage");
            this.sink.emit({ type: "notice", level: "warn", message: `${limitAccountLabel(this.def.id, this.t.accountId)}: ${which}usage limit reached${credits}. ${resetSentence(this.limits?.resetsAt, "Claude Code")}`, data: { source: this.def.id, limit: limitNotice(this.def.id, this.t.accountId, this.limits, { window: w?.label, credits: Boolean(credits) }) } });
        } else if (news) this.sink.emit({ type: "notice", level: "info", message: `${limitAccountLabel(this.def.id, this.t.accountId)}: ${nearLimitWords(w?.usedPercent, which)}${w?.resetsAt ? ` It resets ${resetPhrase(w.resetsAt)}.` : ""}`, data: { source: this.def.id } });
    }

    /** A result: one answering the run's prompts (`ours`), or one for a turn Claude Code took itself. */
    private onResult(m: ClaudeFields, ours: boolean) {
        this.reportFastMode(m);
        const u = claudeRecord(m.usage) ?? {};
        const cache = claudeRecord(u.cache_creation);
        // Each result's total_cost_usd includes the session's earlier ones: what's new is this result's.
        const total = typeof m.total_cost_usd === "number" && Number.isFinite(m.total_cost_usd) ? m.total_cost_usd : undefined;
        const spent = total === undefined ? undefined : this.spent === undefined ? total : Math.max(0, total - this.spent);
        if (total !== undefined) this.spent = Math.max(total, this.spent ?? 0);
        const usage: Usage = {
            inputTokens: claudeNumber(u.input_tokens),
            outputTokens: claudeNumber(u.output_tokens),
            cacheReadTokens: claudeNumber(u.cache_read_input_tokens),
            cacheWriteTokens: claudeNumber(u.cache_creation_input_tokens),
            // How long its cache lasts (an hour on a subscription): idle compaction goes by it.
            ...(cache ? { cacheWrite1hTokens: claudeNumber(cache.ephemeral_1h_input_tokens) } : {}),
            // Fast service uses paid credits even on a subscription. A final cooldown
            // must not erase earlier fast spend; the CLI only gives a whole-turn total.
            cost: this.billedToPlan && !this.fastModeObserved ? 0 : spent,
            billing: this.billedToPlan && !this.fastModeObserved ? "plan" : "api",
        };
        // A turn of Claude Code's own that made no request (a report it passes on from an earlier run): nothing to count.
        const nothing = !ours && !usage.inputTokens && !usage.outputTokens && !usage.cacheReadTokens && !usage.cacheWriteTokens && !spent;
        if (!nothing) {
            const mixedPlanCost = this.billedToPlan && this.fastModeObserved && m.fast_mode_state !== "on";
            if (mixedPlanCost) this.sink.emit({ type: "notice", level: "info", message: "Claude Code changed speed during this turn. The displayed cost is its total estimate; the share covered by your plan is not reported." });
            if (mixedPlanCost) usage.costEstimated = true;
            const modelUsage = claudeRecord(m.modelUsage) ?? {};
            const models = Object.keys(modelUsage);
            // A result can include several models; its init identifies the main one.
            const served = models.length === 1 ? models[0] : models.find((id) => id === this.resolvedModel);
            if (served) usage.resolvedModel = `${this.def.id}:${served}`;
            const window = Object.values(modelUsage).map((x) => claudeRecord(x)?.contextWindow).find((x): x is number => typeof x === "number" && Number.isFinite(x));
            this.cliSession.usage(usage, { contextTokens: this.contextTokens, contextWindow: window });
        }
        if (this.aborted) return;
        // How a turn of Claude Code's own went counts only when it went wrong.
        if (!ours && m.subtype === "success" && !m.is_error) return;
        const turnedDown = this.turnedDown && m.terminal_reason === "aborted_tools";
        this.turnedDown = false;
        if (turnedDown) this.reason = "aborted";
        else if (m.subtype === "error_max_turns") this.reason = "max_turns";
        else if (m.subtype !== "success" || m.is_error) {
            this.reason = "error";
            const errs = Array.isArray(m.errors) ? m.errors.filter((x: unknown) => typeof x === "string") : [];
            this.failure ??= redact(errs.join("; ") || (typeof m.result === "string" && m.result) || `Claude Code ended the turn with ${claudeText(m.subtype) ?? "an unknown result"}`);
            if (this.signedOut) this.failure = `Claude Code isn't signed in, or its sign-in expired. ${signInAdvice(this.def.id, this.t.accountId)}`;
        } else this.reason = "done";
    }

    /** The user turned down its question or plan: Claude Code ends the turn there, which isn't an error. */
    private turnedDown = false;

    private async onControlRequest(m: ClaudeFields) {
        const refuse = (message: string) => {
            this.sink.emit({ type: "notice", level: "warn", message });
            const frame = refusal(m, message);
            if (frame) this.proc.send(frame, { required: true });
        };
        const req = claudeRequest(m);
        if (!req) return refuse("Declined an invalid or unsupported Claude Code request.");
        const reply = (response: Record<string, unknown>) => this.proc.send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } }, { required: true });
        if (req.subtype === "hook_callback") {
            const r = await this.hooks.answer(req, this.cliSession, this.t.orchestrator?.name, this.t.signal);
            return "refused" in r ? refuse(r.refused) : reply(r.output);
        }
        const agentType = typeof req.agent_id === "string" ? this.background.agentType(req.agent_id) : undefined;
        const asker = typeof req.agent_id === "string" ? (this.background.asker(req.agent_id) || agentType) : undefined;
        try {
            reply({
                ...(await answerPermission(req, {
                    session: this.cliSession, orchestrator: this.t.orchestrator, cliMode: MODES[this.cliSession.mode()], saysWhy: this.saysWhy,
                    tool: () => this.output.pending(req.tool_use_id),
                    asker: { agentType, asker },
                    refused: (message) => this.sink.emit({ type: "notice", level: "warn", message }),
                    turnedDown: () => { this.turnedDown = true; },
                    modeChanged() {},
                })),
                toolUseID: req.tool_use_id,
            });
        } catch (e) {
            reply({ behavior: "deny", message: `The permission check failed: ${redact((e as Error).message)}`, interrupt: true, toolUseID: req.tool_use_id });
        }
    }
}
