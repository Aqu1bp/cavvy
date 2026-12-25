// Tasks of one Claude Code run, their reports and stops, and how long the run stays open for them.

import type { ImagePart } from "../providers/types";
import type { ToolDisplay } from "../tools/types";
import { APP_TITLE } from "../config/paths";
import type { JsonLinesProcess } from "./cli";
import type { BackgroundStop, SessionHost, TurnSink, BackendTurn } from "./types";
import type { BackgroundTaskInfo } from "./live/info";
import type { TurnEndReason } from "../agent/agent";
import type { ClaudeOutput } from "./claude-output";
import type { ClaudeSteering } from "./claude-steering";
import { type ClaudeBlock, type ClaudeControls, type ClaudeFields, type ClaudeResult, claudeRecord, claudeResults, claudeText, requestId } from "./claude-protocol";
import { type PendingTool, toCavvy, resultImages, resultText, resultDisplay, titleFor, handedBack, endedBadly, DECLINED, LAUNCH_END, describeBackground } from "./claude-items";

/** Waiting on Claude Code's background work once the prompt is answered (changeable for tests). */
export const backgroundTiming = {
    /**
     * A cap on the wait for sub-agents, workflows and other background work, across report turns; none by
     * default, as Claude Code has none: they run until they're done or the user stops them (Esc). It doesn't
     * stop a command still within its own timeout. Tests set one.
     */
    maxWaitMs: Number.POSITIVE_INFINITY,
    /**
     * The cap for background commands without a timeout of their own and for monitors, across report turns:
     * a monitor's grace starts again with each report, so one that reports often would otherwise keep the run
     * going for good. A command still within its own timeout isn't cut short. (At most maxWaitMs, when that's set.)
     */
    commandsMaxWaitMs: 60 * 60_000,
    /** After Claude Code exits, how long its output may stay quiet before it's no longer read (a child it started may hold it open). */
    exitDrainMs: 2000,
    /** The grace for a background command that passes no timeout, and for monitors: Claude Code's default background timeout. */
    commandWaitMs: 30 * 60_000,
    /** The most a background command's own timeout can give it: Claude Code's maximum background timeout. */
    commandMaxTimeoutMs: 2 * 60 * 60_000,
    /** A selective stop must answer promptly, or shutdown is the only safe fallback. */
    stopTimeoutMs: 5000,
    /** After one ends, how long Claude Code has to start its turn with the report before the run ends without it. */
    settleMs: 3000,
    /** How often to look for messages the user sent meanwhile (they go to Claude Code in the same run). */
    pollMs: 300,
};

/** The grace for a background command without a timeout of its own, and for monitors: the setting (seconds), else the default. */
export function claudeBackgroundWaitMs(seconds: unknown): number {
    return typeof seconds === "number" && seconds >= 0 && Number.isFinite(seconds * 1000) ? seconds * 1000 : backgroundTiming.commandWaitMs;
}

/**
 * A background Bash call's own timeout (ms): in Claude Code, how long the
 * command may run in the background (capped at commandMaxTimeoutMs where
 * it's used). Undefined when the call passed none or doesn't run in the
 * background (then the grace above applies).
 */
export function claudeCommandTimeoutMs(input: Record<string, unknown>): number | undefined {
    const t = input.timeout;
    if (input.run_in_background !== true || typeof t !== "number" || !(t > 0) || !Number.isFinite(t)) return undefined;
    return t;
}

/** A duration for a notice or the prompt: minutes from one up, else seconds. */
const span = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.ceil(ms / 1000)}s`);

/** Deliberately conservative command heuristic, never run on an agent's prose. */
export function longLivedClaudeCommand(command: string): boolean {
    return command.split(/(?:&&|\|\||[;\n])/).some((part) => {
        const words = part.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ""));
        while (words[0] === "env" || /^[A-Za-z_][A-Za-z_0-9]*=/.test(words[0] ?? "")) words.shift();
        const exe = words[0]?.split("/").at(-1);
        if (["echo", "printf"].includes(exe ?? "")) return false;
        // Honor explicit disabling values and later overrides (e.g. --watch --no-watch).
        let watch = false;
        for (const word of words) {
            if (word === "--no-watch") watch = false;
            else if (word === "--watch") watch = true;
            else if (word.startsWith("--watch=")) watch = !["", "false", "0"].includes(word.slice(8).replace(/^["']|["']$/g, "").toLowerCase());
        }
        if (watch) return true;
        if (exe === "tail") return words.some((w) => /^-(?:[^-]*[fF]|-follow)(?:$|=)/.test(w));
        if (["dev", "serve", "start", "watch"].includes(exe ?? "")) return true;
        if (exe === "vite") return !words.slice(1).some((w) => ["build", "optimize", "--help", "--version", "-h", "-v"].includes(w));
        if (["bun", "npm", "pnpm", "yarn"].includes(exe ?? "")) {
            const script = words[1] === "run" ? words[2] : words[1];
            return /^(?:dev|serve|start|watch)(?::[\w-]+)?$/.test(script ?? "");
        }
        return false;
    });
}

interface BackgroundWork {
    id?: string;
    agent: boolean;
    /** Shell or Monitor: subject to the shorter grace. */
    commandTask?: boolean;
    monitor?: boolean;
    command?: string;
    /** A background Bash command's own timeout (ms), and when it started: it may run until then. */
    timeoutMs?: number;
    started?: number;
    /** A sub-agent's Agent call. */
    toolUseId?: string;
    label: string;
}

/** When a background command with a timeout of its own is up: its timeout (at most Claude Code's maximum) from its start. */
function ownDeadline(t: BackgroundWork): number | undefined {
    return t.timeoutMs !== undefined && t.started !== undefined ? t.started + Math.min(t.timeoutMs, backgroundTiming.commandMaxTimeoutMs) : undefined;
}

export function backgroundNote(seconds: unknown): string {
    return `After an answer, Cavvy waits for a reported background Bash command until its own \`timeout\` runs out, counted from its start (at most ${span(backgroundTiming.commandMaxTimeoutMs)}); for one without a timeout, and for each monitor, it waits up to ${claudeBackgroundWaitMs(seconds) / 1000} seconds after the answer. ${Number.isFinite(backgroundTiming.maxWaitMs) ? `Sub-agents and other background work have a ${span(backgroundTiming.maxWaitMs)} limit, which doesn't cut short a command still within its own timeout (nor, while one is, any sub-agent or workflow).` : "Sub-agents and other background work run until they finish or the user stops them, with no time limit."} For a long finite job in the background (a test suite, a build, a benchmark), pass \`timeout\` with \`run_in_background\`, set to how long it may take. Background commands and monitors do not survive process shutdown, a user interrupt, or the end of their wait. Recognized dev servers/watchers are stopped without waiting after the answer, timeout or not. Consume finite-work results before declaring success; do not expect a background server to outlive the turn. Work not reported by the CLI cannot be waited for.`;
}

interface BackgroundSettings extends Pick<BackendTurn, "accountId" | "backgroundWaitSec" | "cwd" | "resumeId"> {
    session: Pick<SessionHost, "emitSession">;
    sink: Pick<TurnSink, "emit">;
}

interface BackgroundHost {
    finishing(): boolean;
    finish(): void;
    replay(message: ClaudeFields): void;
}

type Prompts = Pick<ClaudeSteering, "active" | "pending" | "complete" | "stopped" | "deliverQueued">;

export class ClaudeBackground {
    constructor(
        private provider: string,
        private t: BackgroundSettings,
        private proc: Pick<JsonLinesProcess, "send" | "exited">,
        private controls: ClaudeControls,
        private prompts: Prompts,
        private output: Pick<ClaudeOutput, "pending" | "endTool">,
        private host: BackgroundHost,
    ) {}

    /** Agent tool calls: their description labels the sub-agent's activity. */
    private agentLabels = new Map<string, string>();
    /** Agent calls whose sub-agent has started and hasn't finished, and those that have finished (and how). */
    private liveAgents = new Set<string>();
    private endedAgents = new Map<string, TurnEndReason>();
    /** Sub-agents' tool calls still waiting for their result, with the Agent call they're under. */
    private subTools = new Map<string, PendingTool & { parent: string }>();
    /** What each sub-agent handed back (its SubagentHandback message), by Agent call. */
    private reports = new Map<string, string>();

    /** What Claude Code says runs in the background, once it has said (background_tasks_changed). */
    private background?: { id: string; type: string; description: string }[];
    /** Agent calls whose sub-agent runs in the background. */
    private backgroundAgents = new Set<string>();
    /** Claude Code's task id for each Agent call (task_started), to match its background list. */
    private agentTasks = new Map<string, string>();
    /** Background sub-agents' Agent calls, open from their launch until the sub-agent ends. */
    private launched = new Set<string>();
    /** Those that have ended (how, and when), in case a report or another word on how it ended comes later. */
    private closedLaunches = new Map<string, PendingTool & { reason: TurnEndReason; ended: number }>();
    /** Claude Code's turns in this run so far (each starts with init, a turn it takes itself with reports too). */
    private turnCount = 0;
    /**
     * Background tasks Claude Code gave word of ending (it left its list, or said how it ended), by task id: in
     * which of its turns. The first turn after that takes its report (reportDue).
     */
    private endedIn = new Map<string, number>();
    /**
     * Shells and monitors that left Claude Code's list with no task_notification yet: their report turn follows the
     * notification, so a turn that starts before it (a queued message's) doesn't take their report (#308).
     */
    private unnotified = new Set<string>();
    /**
     * Of those, ones whose notification came while a prompt of ours was unanswered: its turn may not have started
     * yet, and doesn't take their report, so they're kept until it's answered.
     */
    private notifiedEarly = new Set<string>();
    /** What each sub-agent said last: its report, when nothing else carries one. */
    private lastWords = new Map<string, string>();
    /** Each sub-agent's token count as Claude Code last reported it. */
    private agentTokens = new Map<string, number>();
    /** Waiting on the background, since. */
    private waitingSince?: number;
    /** Each command's grace starts after an answer, or when it joins the wait. */
    private commandWaitingSince = new Map<string, number>();
    /** Each command's overall cap counts from when the wait first listed it, across answers and report turns. */
    private commandListedSince = new Map<string, number>();
    private waitingLabel?: string;
    /** Each Bash call's command and own background timeout, by its tool_use id; then by the task it started (task_started), from when. */
    private shellCommands = new Map<string, { command: string; timeoutMs?: number }>();
    private taskCommands = new Map<string, { command: string; timeoutMs?: number; started: number }>();
    private stoppedTaskIds = new Set<string>();
    private stoppedBackground = new Set<string>();
    /** Stops asked of Claude Code and not answered yet, by task id; `byUser`: the user's (a timeout of theirs never ends the run). */
    private pendingStops = new Map<string, { task: BackgroundWork; since: number; byUser: boolean; release: () => void }>();
    /** A task's end Claude Code said while its stop was pending: taken as said if the stop doesn't go through. */
    private heldEnds = new Map<string, ClaudeFields>();
    /** Background tasks that left Claude Code's list before it said how they ended (by the id they're reported with). */
    private leftList = new Set<string>();
    private stopFailed = false;
    private pollTimer?: ReturnType<typeof setInterval>;
    private settleTimer?: ReturnType<typeof setTimeout>;

    /** The user was told the background sub-agents were stopped. */
    private toldStopped = false;

    /** Each sub-agent's type, by the id it asks permission with. */
    private agentTypes = new Map<string, string>();

    /** What the session was last told runs in this run's background (SessionHost.emitSession), by task id. */
    private reportedBackground = new Map<string, BackgroundTaskInfo>();
    /** How Claude Code said each background task ended (task_notification), by its task id. */
    private taskEnds = new Map<string, string>();

    /** What the session was told of each background task that ended in this run, by its id: said again if Claude Code changes its word. */
    private endedBackground = new Map<string, BackgroundTaskInfo>();

    get started(): boolean {
        return this.turnCount > 0;
    }

    get checking() {
        return this.idlePending;
    }

    clearWait() {
        this.commandWaitingSince.clear();
        this.clearWaitStatus();
    }

    sending() {
        this.clearWait();
        // Its answer is waited for now, not a report turn.
        clearTimeout(this.settleTimer);
        this.settleTimer = undefined;
    }

    beginTurn() {
        this.turnCount++;
        // Their report turn is still to come, after this one.
        for (const id of this.unnotified) this.endedIn.set(id, this.turnCount);
        clearTimeout(this.settleTimer);
        this.settleTimer = undefined;
    }

    endTurn() {
        this.commandWaitingSince.clear();
    }

    promptsAnswered() {
        // Our prompts are answered: a report whose notification came meanwhile is due after this turn.
        if (!this.prompts.pending) {
            for (const id of this.notifiedEarly) this.unnotified.delete(id);
            this.notifiedEarly.clear();
        }
    }

    stopTimers() {
        this.stopWaiting();
        clearTimeout(this.settleTimer);
    }

    processGone(threw: boolean) {
        // Keep accepting late answers until the process goes away. Then even a stop that
        // already timed out can release its request, without claiming Claude Code answered.
        for (const { request, resolve } of this.stopRequests.values()) {
            this.controls.delete(request);
            resolve(undefined);
        }
        this.stopRequests.clear();
        // How tasks ended that Claude Code said while their stop was pending (a report among them): the
        // process is gone, so no answer will come, and that's how they ended.
        for (const [id, m] of [...this.heldEnds]) {
            this.pendingStops.delete(id);
            this.heldEnds.delete(id);
            this.host.replay(m);
        }
        // The run failed (its host gone, say): what still ran in the background stopped with the process
        // all the same, or the session would list it running for good, with nothing left to stop it.
        if (threw) this.syncBackground(true);
    }

    close(): string[] | undefined {
        // Anything still open never got a result. Sub-agents still working (in the background) stopped with Claude Code.
        const lost = [...this.liveAgents].filter((id) => this.backgroundAgents.has(id));
        if (lost.length && !this.prompts.stopped && !this.toldStopped) {
            const what = describeBackground(lost.map((id) => ({ agent: true, label: this.agentLabels.get(id) ?? "sub-agent" })));
            this.t.sink.emit({ type: "notice", level: "warn", message: `${what} stopped with Claude Code before reporting back.` });
        }
        const remaining = this.inBackground().filter((t) => !t.agent);
        if (remaining.length && !this.toldStopped) this.noteStopped(remaining, this.prompts.stopped ? "esc" : "process");
        const backgroundStopped = this.stoppedBackground.size ? [...this.stoppedBackground] : undefined;
        // Whatever still ran in the background stopped with the process.
        this.syncBackground(true);
        for (const id of [...this.liveAgents]) this.endAgent(id, "aborted");
        return backgroundStopped;
    }

    agentType(id: string): string | undefined {
        return this.agentTypes.get(id);
    }

    asker(id: string): string | undefined {
        // Its sub-agent asks (agent_id, its task's id): by its task, as the sub-agent's card names it.
        const call = [...this.agentTasks].find(([, task]) => task === id)?.[0];
        return call ? this.agentLabels.get(call) : undefined;
    }

    toolStarted(b: Extract<ClaudeBlock, { type: "tool_use" }>, input: Record<string, unknown>) {
        if (b.name === "Bash" && typeof input.command === "string") this.shellCommands.set(b.id, { command: input.command, timeoutMs: claudeCommandTimeoutMs(input) });
        if (b.name === "Agent" || b.name === "Task") this.agentLabels.set(b.id, String(input.description ?? input.subagent_type ?? "sub-agent"));
        // A skill can run as its own agent (/code-review does): one only if its steps come (task_started, its messages).
        if (b.name === "Skill") this.agentLabels.set(b.id, String(input.skill ?? "skill"));
    }

    tasksChanged(m: ClaudeFields) {
        if (Array.isArray(m.tasks)) {
            const next = m.tasks.flatMap((item: unknown) => {
                const t = claudeRecord(item);
                const id = claudeText(t?.task_id);
                return t && id ? [{ id, type: claudeText(t.task_type) ?? "", description: claudeText(t.description) ?? "" }] : [];
            });
            // A shell/Monitor may leave the list before its notification and
            // automatic report turn. Give that turn the same grace as agents.
            for (const t of this.background ?? []) {
                if (t.type === "local_agent" || this.stoppedTaskIds.has(t.id) || next.some((n) => n.id === t.id)) continue;
                if (!this.endedIn.has(t.id) && !this.taskEnds.has(t.id)) this.unnotified.add(t.id);
                this.markEnded(t.id);
            }
            for (const id of this.commandWaitingSince.keys()) {
                if (!next.some((t) => t.id === id)) this.commandWaitingSince.delete(id);
            }
            this.background = next;
        }
    }

    taskStarted(m: ClaudeFields) {
        const id = claudeText(m.tool_use_id) ?? "";
        if (this.shellCommands.has(id) && typeof m.task_id === "string") this.taskCommands.set(m.task_id, { ...this.shellCommands.get(id)!, started: Date.now() });
        if (this.agentLabels.has(id) && typeof m.task_id === "string") this.agentTasks.set(id, m.task_id);
        // Its permission requests carry this id (agent_id): which agent asks.
        if (typeof m.task_id === "string" && typeof m.subagent_type === "string") this.agentTypes.set(m.task_id, m.subagent_type);
        if (m.is_backgrounded === true && this.agentLabels.has(id)) this.backgroundAgents.add(id);
        this.agentStarted(id);
    }

    taskEnded(m: ClaudeFields) {
        const taskId = claudeText(m.task_id) ?? "";
        const status = claudeText(m.status);
        this.commandWaitingSince.delete(taskId);
        // Its report turn follows; a prompt's turn that was already waiting goes before it (notifiedEarly).
        if (this.prompts.pending && this.unnotified.has(taskId)) this.notifiedEarly.add(taskId);
        else this.unnotified.delete(taskId);
        if (taskId && status !== undefined) this.taskEnds.set(taskId, status);
        // A sub-agent finished (in the foreground, this comes before its Agent call's result). It
        // ran even if nothing of it showed. A later one replaces what this one said (the report it
        // was waiting on, or how it ended).
        const id = claudeText(m.tool_use_id) ?? "";
        const summary = typeof m.summary === "string" ? m.summary.trim() : "";
        if (this.stoppedTaskIds.has(taskId)) return;
        // A background task's end: its report turn is due from now (reportDue), unless a stop of ours ended it.
        if (taskId && (this.agentLabels.has(id) ? this.backgroundAgents.has(id) : this.background?.some((t) => t.id === taskId))) this.markEnded(taskId);
        // Its stop is being answered: if it doesn't go through, this is how the task ended.
        if (this.pendingStops.has(taskId)) {
            this.heldEnds.set(taskId, m);
            return;
        }
        const listed = this.background?.find((t) => t.id === taskId);
        if (listed && !this.agentLabels.has(id)) this.background = this.background!.filter((t) => t.id !== taskId);
        if (!this.agentLabels.has(id)) {
            // One an earlier run left behind (stopped with it): Claude Code says so as it resumes the session,
            // before the run's first turn. Not a command of this run's that ended (a foreground one stopped by Esc,
            // a sub-agent's that failed): its own row says so (#311).
            const leftBehind = Boolean(this.t.resumeId) && this.turnCount === 0 && m.owned_by_subagent !== true;
            if (leftBehind && summary && (status === "stopped" || status === "failed")) this.t.sink.emit({ type: "notice", level: "info", message: `Claude Code: ${summary}.` });
            return;
        }
        const background = this.backgroundAgents.has(id);
        // Over, whether or not Claude Code says so in its list too.
        if (this.background && taskId) this.background = this.background.filter((t) => t.id !== taskId);
        let report = claudeText(claudeRecord(m.handback_report)?.text);
        // In the background its report goes to the main agent in a turn of its own: what it said last.
        if (report === undefined && background && status === "completed") report = this.lastWords.get(id) ?? (summary || undefined);
        this.agentStarted(id);
        this.agentUsage(id, m.usage);
        this.endAgent(id, status === "completed" ? "done" : status === "failed" ? "error" : "aborted", report);
    }

    onSubAssistant(parent: string, blocks: ClaudeBlock[]) {
        // A sub-agent's step: show its tool calls under the Agent call.
        const label = this.agentLabels.get(parent) ?? "sub-agent";
        this.agentStarted(parent);
        // One Claude Code said has finished shows no more steps (they'd never be closed), only its report.
        const over = this.endedAgents.has(parent);
        for (const b of blocks) {
            if (b.type === "text" && b.text.trim()) this.lastWords.set(parent, b.text);
            if (b.type !== "tool_use") continue;
            // Its report to the main agent: what it says last, not a tool of its own.
            if (b.name === "SubagentHandback") {
                const fresh = typeof b.input.message === "string" && this.report(parent, b.input.message);
                // One that ended before it (waiting on work of its own) takes it as its report: it ends again, as it did.
                const was = this.endedAgents.get(parent);
                if (fresh && over && was !== undefined) this.t.sink.emit({ type: "subagent", parentId: parent, label, event: { type: "turn_end", reason: was } });
                continue;
            }
            if (over) continue;
            const { name, input } = toCavvy(b.name, b.input);
            const title = titleFor(name, input);
            if (b.name === "Bash" && typeof input.command === "string") this.shellCommands.set(b.id, { command: input.command, timeoutMs: claudeCommandTimeoutMs(input) });
            this.subTools.set(b.id, { name, input, title, started: Date.now(), parent });
            this.t.sink.emit({ type: "subagent", parentId: parent, label, event: { type: "tool_start", call: { type: "tool_call", id: b.id, name, input }, title } });
        }
    }

    /** The Agent or Skill call's result. A background launch handles its own tool_end when the agent ends. */
    agentResult(p: PendingTool, b: ClaudeResult, m: ClaudeFields, content: string): string | undefined {
        if (p.name === "Task") {
            // A sub-agent in the background goes on after this; one in the foreground is over.
            const background = claudeRecord(m.tool_use_result)?.status === "async_launched";
            if (background) {
                this.backgroundAgents.add(b.tool_use_id);
                this.agentStarted(b.tool_use_id);
                // Its call is open while the sub-agent works, and ends with it (with its report, and how long it ran).
                const was = this.endedAgents.get(b.tool_use_id);
                if (was === undefined) {
                    this.launched.add(b.tool_use_id);
                    return undefined;
                }
                content = this.reports.get(b.tool_use_id) ?? LAUNCH_END[was] ?? content;
                this.closedLaunches.set(b.tool_use_id, { ...p, reason: was, ended: Date.now() });
                this.output.endTool(b.tool_use_id, p, content, endedBadly(was));
                return undefined;
            }
            // Once Claude Code has said how it ended, the result only brings its report.
            const report = handedBack(m);
            if (!this.endedAgents.has(b.tool_use_id)) this.endAgent(b.tool_use_id, b.is_error ? "error" : "done", report);
            else if (report) this.report(b.tool_use_id, report, true);
            // Its report came as a handback: the result only says where to find it.
            content = this.reports.get(b.tool_use_id) || content;
        }
        // A skill that ran as its own agent: Claude Code says nothing more of it than its call's result, which ends it,
        // with what it returned; declined while it worked, it was stopped, not failed.
        // Ended already (Claude Code said so first): what it returned is still its report.
        if (p.name === "Skill" && this.liveAgents.has(b.tool_use_id)) this.endAgent(b.tool_use_id, b.is_error ? (DECLINED.test(content) ? "aborted" : "error") : "done", b.is_error ? undefined : content);
        else if (p.name === "Skill" && this.endedAgents.has(b.tool_use_id) && !b.is_error) this.report(b.tool_use_id, content, true);
        return content;
    }

    /** A sub-agent's tool results: its tool calls under the Agent call finish. */
    onSubToolResults(parent: string, m: ClaudeFields) {
        this.agentStarted(parent);
        const blocks = claudeResults(m);
        for (const b of blocks) {
            const p = this.subTools.get(b.tool_use_id);
            if (!p) continue;
            // A sub-agent's own Agent call: its report rather than where it went, as at the top level.
            const content = (p.name === "Task" && (this.reports.get(b.tool_use_id) || (blocks.length === 1 && handedBack(m)))) || resultText(b.content);
            const structured = blocks.length === 1 && !b.is_error ? resultDisplay(p, m.tool_use_result, this.t.cwd) : undefined;
            this.endSubTool(b.tool_use_id, p, content, b.is_error, structured, resultImages(b.content));
        }
    }

    private endSubTool(id: string, p: PendingTool & { parent: string }, content: string, isError: boolean, display?: ToolDisplay, images?: ImagePart[]) {
        this.subTools.delete(id);
        const label = this.agentLabels.get(p.parent) ?? "sub-agent";
        this.t.sink.emit({ type: "subagent", parentId: p.parent, label, event: { type: "tool_end", call: { type: "tool_call", id, name: p.name, input: p.input }, result: { content, isError, display, ...(images?.length ? { images } : {}) }, durationMs: Date.now() - p.started } });
    }

    /**
     * A sub-agent's report, shown as the last thing it says; whether it's new.
     * Claude Code's word on it (a notification, the call's result) replaces an
     * earlier one; its own SubagentHandback calls don't (a second is turned down).
     */
    private report(parent: string, text: string, replace = false): boolean {
        const had = this.reports.get(parent);
        if (!text.trim() || (had !== undefined && (!replace || had.trim() === text.trim()))) return false;
        this.reports.set(parent, text);
        // Only on a sub-agent that has a chip: one that never started would get one that never ends.
        if (this.liveAgents.has(parent) || this.endedAgents.has(parent)) this.t.sink.emit({ type: "subagent", parentId: parent, label: this.agentLabels.get(parent) ?? "sub-agent", event: { type: "text", text } });
        // A background sub-agent's call that ended before: its result is this report now (and it still says how it ended).
        const p = this.closedLaunches.get(parent);
        if (p) this.relaunchEnd(parent, p, text);
        return true;
    }

    /** A sub-agent's tokens as Claude Code reports them (a total so far): what's new goes to its chip. */
    agentUsage(id: string, u: unknown) {
        const total = Number((u as { total_tokens?: unknown } | undefined)?.total_tokens);
        // Only for one with a chip (one that never started would get one that never ends).
        if (!Number.isFinite(total) || !(this.liveAgents.has(id) || this.endedAgents.has(id))) return;
        const had = this.agentTokens.get(id) ?? 0;
        if (total <= had) return;
        this.agentTokens.set(id, total);
        this.t.sink.emit({ type: "subagent", parentId: id, label: this.agentLabels.get(id) ?? "sub-agent", event: { type: "usage", usage: { inputTokens: total - had, outputTokens: 0 }, cost: { usd: 0, estimated: true, unknown: true }, contextTokens: total, displayOnly: true } });
    }

    /**
     * A background sub-agent's call, open since its launch, ends with it: its
     * report is its result, and it fails as the sub-agent did. One said to end
     * another way (it failed after all) says so too; said to end as it did,
     * it keeps what it said.
     */
    private closeLaunch(id: string, reason: TurnEndReason) {
        const closed = this.closedLaunches.get(id);
        if (closed) {
            if (endedBadly(closed.reason) === endedBadly(reason)) return;
            closed.reason = reason;
            this.relaunchEnd(id, closed, this.reports.get(id) ?? LAUNCH_END[reason] ?? LAUNCH_END.aborted!);
            return;
        }
        const p = this.output.pending(id);
        if (!p || !this.launched.delete(id)) return;
        this.closedLaunches.set(id, { ...p, reason, ended: Date.now() });
        this.output.endTool(id, p, this.reports.get(id) ?? LAUNCH_END[reason] ?? LAUNCH_END.aborted!, endedBadly(reason));
    }

    /** A background sub-agent's call that ended before, ending again: with what it says now, and as long as it ran then. */
    private relaunchEnd(id: string, p: PendingTool & { reason: TurnEndReason; ended: number }, content: string) {
        this.t.sink.emit({ type: "tool_end", call: { type: "tool_call", id, name: p.name, input: p.input }, result: { content, isError: endedBadly(p.reason) }, durationMs: p.ended - p.started });
    }

    private agentStarted(id: string) {
        if (this.agentLabels.has(id) && !this.endedAgents.has(id)) this.liveAgents.add(id);
    }

    /** A sub-agent is over (or Claude Code says again how it ended): its open tool calls with it, and its chip says how. */
    private endAgent(id: string, reason: TurnEndReason, report?: string) {
        const live = this.liveAgents.delete(id);
        const was = this.endedAgents.get(id);
        if (!live && was === undefined) {
            // One that never showed has no chip: its report is for its Agent call's result.
            if (report) this.report(id, report, true);
            this.closeLaunch(id, reason);
            return;
        }
        this.endedAgents.set(id, reason);
        const reported = report ? this.report(id, report, true) : false;
        if (!live && !reported && reason === was) return;
        for (const [sub, p] of this.subTools) if (p.parent === id) this.endSubTool(sub, p, reason === "done" ? "Claude Code didn't report a result for this." : "Stopped with the sub-agent.", true);
        // Before its chip ends, so what the call says without a report isn't taken for one.
        this.closeLaunch(id, reason);
        this.t.sink.emit({ type: "subagent", parentId: id, label: this.agentLabels.get(id) ?? "sub-agent", event: { type: "turn_end", reason } });
    }

    /**
     * Tell the session what runs in the background when that changed: what started, and what ended since.
     * `gone`: the process is stopped, and whatever still ran stopped with it.
     */
    syncBackground(gone = false) {
        const emit = this.t.session.emitSession;
        if (!emit) return;
        const seen = new Set<string>();
        const calls = new Set(this.agentLabels.values());
        const mapped = new Set(this.agentTasks.values());
        for (const w of gone ? [] : this.inBackground()) {
            // A sub-agent by its Agent call (its task id may come later), the rest by task id.
            const id = w.toolUseId ?? w.id;
            if (!id) continue;
            // Listed before its task_started ties it to its Agent call: it's that call's, reported as such once tied.
            if (w.agent && !w.toolUseId && !mapped.has(id) && calls.has(w.label)) continue;
            seen.add(id);
            const was = this.reportedBackground.get(id);
            const task: BackgroundTaskInfo = {
                id,
                provider: this.provider,
                kind: w.agent ? "agent" : w.monitor ? "monitor" : w.commandTask ? "shell" : "other",
                label: w.label,
                ...(w.toolUseId ? { toolUseId: w.toolUseId } : {}),
                startedAt: was?.startedAt ?? w.started ?? Date.now(),
                status: "running",
                // stop_task needs its task id.
                stoppable: Boolean(w.id),
            };
            if (was && JSON.stringify(was) === JSON.stringify(task)) continue;
            this.reportedBackground.set(id, task);
            emit({ type: "background_task", task, accountId: this.t.accountId ?? "default" });
        }
        for (const [id, t] of this.reportedBackground) {
            if (seen.has(id)) continue;
            const taskId = t.toolUseId ? this.agentTasks.get(t.toolUseId) : id;
            const said = taskId ? this.taskEnds.get(taskId) : undefined;
            const launch = t.toolUseId ? this.closedLaunches.get(t.toolUseId)?.reason : undefined;
            const stopped = (taskId !== undefined && this.stoppedTaskIds.has(taskId)) || said === "stopped" || launch === "aborted";
            let status: BackgroundTaskInfo["status"] | undefined = stopped ? "stopped" : said === "failed" || launch === "error" ? "failed" : said || launch ? "done" : undefined;
            let withProcess = false;
            if (!status) {
                // Off Claude Code's list with no word yet of how it ended (its task_notification comes after the
                // list changes, or its stop is still being answered): it's said once that word comes.
                if (!gone) {
                    this.leftList.add(id);
                    continue;
                }
                // The process is gone: one that had left the list (its stop not pending) ended before; the rest went with it.
                const stopping = taskId !== undefined && this.pendingStops.has(taskId);
                if (this.leftList.has(id) && !stopping) status = "done";
                else {
                    status = "stopped";
                    withProcess = !stopping;
                }
            }
            this.reportedBackground.delete(id);
            this.leftList.delete(id);
            // Ended with the process by the user's Esc: their stop (no news to them), not a crash's.
            const how = status === "stopped" && this.prompts.stopped ? { byUser: true } : withProcess ? { withProcess: true } : {};
            const ended: BackgroundTaskInfo = { ...t, status, endedAt: Date.now(), ...how };
            this.endedBackground.set(id, ended);
            emit({ type: "background_task", task: ended, accountId: this.t.accountId ?? "default" });
        }
        // One said to have ended, then said to have ended otherwise (a sub-agent done, then failed after all): so it did.
        for (const [id, t] of this.endedBackground) {
            if (t.status === "stopped") continue;
            const said = this.taskEnds.get((t.toolUseId ? this.agentTasks.get(t.toolUseId) : id) ?? "");
            const launch = t.toolUseId ? this.closedLaunches.get(t.toolUseId)?.reason : undefined;
            const status: BackgroundTaskInfo["status"] | undefined = said === "failed" || (!said && launch === "error") ? "failed" : said === "completed" || (!said && launch === "done") ? "done" : undefined;
            if (!status || status === t.status) continue;
            const revised = { ...t, status };
            this.endedBackground.set(id, revised);
            emit({ type: "background_task", task: revised, accountId: this.t.accountId ?? "default" });
        }
    }

    /** The user's stop of background tasks (these, or every one): how each went, once Claude Code answers. */
    async stopBackground(ids?: string[]): Promise<Record<string, BackgroundStop>> {
        const left = this.inBackground();
        const targets = ids ?? left.map((t) => t.toolUseId ?? t.id).filter((id): id is string => Boolean(id));
        const out: Record<string, BackgroundStop> = {};
        await Promise.all(
            targets.map(async (id) => {
                const w = left.find((t) => t.toolUseId === id || t.id === id);
                // Off Claude Code's list: ended (how is said once Claude Code says), unless a stop of it is still pending.
                if (!w) out[id] = this.reportedBackground.has(id) || this.endedBackground.has(id) ? (this.pendingStops.has(this.agentTasks.get(id) ?? id) ? "timeout" : "ended") : "unknown";
                else if (!w.id || this.host.finishing()) out[id] = "not_stoppable";
                else out[id] = await this.stopTask(w, "", true);
            }),
        );
        return out;
    }

    /**
     * All reported background work, including shell commands and monitors.
     * Shells/monitors have a separate grace; all waits can be interrupted.
     */
    private inBackground(): BackgroundWork[] {
        // Its sub-agents until Claude Code says each is over, listed or not (the list can drop one before that comes).
        const agents = this.unreported();
        const tasks = new Set(agents.map((id) => this.agentTasks.get(id)));
        const labels = new Set(agents.filter((id) => !this.agentTasks.has(id)).map((id) => this.agentLabels.get(id) ?? "sub-agent"));
        // And what else it lists (a sub-agent there that's one of those once only).
        const listed = (this.background ?? []).filter((t) => !this.stoppedTaskIds.has(t.id) && !tasks.has(t.id) && !(t.type === "local_agent" && labels.has(t.description)));
        return [...agents.map((id) => ({ id: this.agentTasks.get(id), toolUseId: id, agent: true, label: this.agentLabels.get(id) ?? "sub-agent" })), ...listed.map((t) => {
            const shell = t.type === "local_bash" ? this.taskCommands.get(t.id) : undefined;
            return { id: t.id, agent: t.type === "local_agent", commandTask: t.type === "local_bash" || t.type.startsWith("monitor"), monitor: t.type.startsWith("monitor"), command: t.type === "local_bash" ? shell?.command ?? t.description : undefined, timeoutMs: shell?.timeoutMs, started: shell?.started, label: t.description || "background task" };
        })];
    }

    /** Background sub-agents Claude Code hasn't said are over. */
    private unreported(): string[] {
        // One Cavvy stopped (at the overall cap) is over too, whatever Claude Code says of it later.
        return [...this.backgroundAgents].filter((id) => this.liveAgents.has(id) && !this.stoppedTaskIds.has(this.agentTasks.get(id) ?? ""));
    }

    /**
     * With Claude Code between turns: whether the run is over. The prompts
     * are answered; messages the user sent meanwhile go to Claude Code; then
     * it waits while sub-agents run in the background, and for Claude Code's
     * turn with the reports of those that ended.
     */
    private idlePending?: Promise<boolean>;

    idle(): Promise<boolean> {
        // Timer callbacks and the message loop can both check while a snapshot is being captured.
        return (this.idlePending ??= this.checkIdle().finally(() => {
            this.idlePending = undefined;
        }));
    }

    private async checkIdle(): Promise<boolean> {
        if (this.prompts.active || this.prompts.pending || !this.prompts.complete || this.prompts.stopped || this.host.finishing()) return false;
        // Waiting only on background work, Claude Code is between its turns: nothing is mid-step, so what the
        // user queued goes now, whatever its mode, with its attachments. Otherwise only messages to steer with.
        if (await this.prompts.deliverQueued(this.inBackground().length > 0)) return false;
        if (this.prompts.stopped || this.host.finishing()) return false;
        // A timer may have awaited a snapshot while the message loop received fresh work.
        if (this.prompts.active || this.prompts.pending || !this.prompts.complete) return false;
        // Cavvy's own stops past their timeout. One whose task said how it ended while it was pending (before
        // the timeout or after it) is settled by that end, here, whichever of this and the stop's timer comes first.
        for (const [id, p] of [...this.pendingStops]) if (!p.byUser && this.heldEnds.has(id) && Date.now() - p.since >= backgroundTiming.stopTimeoutMs) p.release();
        const left = this.inBackground();
        // The rest end the run: only Cavvy's own stops do when they go unanswered; the user's never do.
        if (this.stopFailed || [...this.pendingStops.values()].some((p) => !p.byUser && Date.now() - p.since >= backgroundTiming.stopTimeoutMs)) {
            this.noteStopped(left, "cavvy", "because Claude Code did not confirm a task stop, so its process was ended");
            this.toldStopped = true;
            return true;
        }
        if (this.pendingStops.size) return false;
        return this.waitForTasks(left);
    }

    private waitForTasks(left: BackgroundWork[]): boolean {
        const commands = left.filter((t) => t.commandTask);
        const now = Date.now();
        const grace = claudeBackgroundWaitMs(this.t.backgroundWaitSec);
        for (const id of this.commandWaitingSince.keys()) {
            if (!commands.some((t) => t.id === id)) this.commandWaitingSince.delete(id);
        }
        for (const id of this.commandListedSince.keys()) {
            if (!commands.some((t) => t.id === id)) this.commandListedSince.delete(id);
        }
        const stopping: { task: BackgroundWork; why: string }[] = [];
        for (const task of commands) {
            // Command tasks come from the CLI's list and have task IDs.
            const id = task.id!;
            if (!this.commandWaitingSince.has(id)) this.commandWaitingSince.set(id, now);
            if (!this.commandListedSince.has(id)) this.commandListedSince.set(id, now);
            const until = ownDeadline(task);
            if (task.command && longLivedClaudeCommand(task.command)) stopping.push({ task, why: "without waiting: a recognized long-lived server/watcher" });
            // One with a timeout of its own runs until it's up, as in Claude Code; the setting changes only the default.
            else if (until !== undefined) {
                if (now >= until) stopping.push({ task, why: `when its background timeout of ${span(until - task.started!)} ran out` });
            } else if (now - this.commandWaitingSince.get(id)! >= grace) stopping.push({ task, why: `when its background grace expired after ${grace / 1000}s` });
        }
        if (stopping.length) {
            // All that's left is stopped, unless a task's report is still due: then they're stopped by task id and
            // that turn is waited for, as at the overall cap below (#308).
            if (stopping.length === left.length && !this.reportDue()) {
                for (const { task, why } of stopping) this.noteStopped([task], "cavvy", why);
                this.toldStopped = true;
                return true;
            }
            // Keep agents and other finite work alive: stop only these task IDs.
            this.waitFor(left);
            for (const { task, why } of stopping) this.stopTask(task, why);
            return false;
        }
        if (left.length) {
            // Work it lists after a report came: the report turn is waited for with it, not before it's done.
            clearTimeout(this.settleTimer);
            this.settleTimer = undefined;
            this.waitFor(left);
            // Commands without a timeout of their own and monitors have a cap; sub-agents and workflows none by
            // default (maxWaitMs), as in Claude Code: they run until they're done or the user stops them.
            // A command's from when it was first listed, not from the start of a wait other work kept going.
            const waited = (t: BackgroundWork) => now - (t.commandTask ? (this.commandListedSince.get(t.id!) ?? this.waitingSince!) : this.waitingSince!);
            const capOf = (t: BackgroundWork) => (t.commandTask ? Math.min(backgroundTiming.commandsMaxWaitMs, backgroundTiming.maxWaitMs) : backgroundTiming.maxWaitMs);
            // Sub-agents and workflows go on too while a command within its own timeout does: stopping one ends the
            // shells under it (a grandchild's too), and a command's completion goes to the sub-agent that ran it.
            const timed = left.some((t) => ownDeadline(t) !== undefined);
            const over = left.filter((t) => ownDeadline(t) === undefined && waited(t) >= capOf(t) && !(timed && !t.commandTask));
            if (!over.length) return false;
            const ms = Math.min(...over.map(capOf));
            // So too while a finished command's report is still due: stop the rest by task id and let that turn come.
            if (over.length < left.length || (this.reportDue() && over.every((t) => t.id))) {
                for (const task of over) this.stopTask(task, `after waiting ${span(ms)}, its limit for background work`);
                return false;
            }
            this.toldStopped = true;
            this.rememberStopped(left);
            this.t.sink.emit({ type: "notice", level: "warn", message: `${APP_TITLE} stopped ${describeBackground(left)} after waiting ${span(ms)}, its limit for background work, and Claude Code with ${left.length === 1 ? "it" : "them"}. ${left.length === 1 ? "It won't" : "They won't"} report back.` });
            return true;
        }
        return this.waitForReport();
    }

    private waitForReport(): boolean {
        this.stopWaiting();
        // A sub-agent ended: Claude Code's turn with its report is due.
        if (this.reportDue()) {
            this.settleTimer ??= setTimeout(() => {
                this.settleTimer = undefined;
                // A queued prompt may still be waiting for its start snapshot.
                if (this.idlePending) {
                    void this.idlePending.then((done) => {
                        if (done) this.host.finish();
                    });
                    return;
                }
                // It didn't come: the run is over, unless something started since (then that's waited for).
                if (this.prompts.active || this.prompts.pending || this.inBackground().length) void this.idle();
                else this.host.finish();
            }, backgroundTiming.settleMs);
            return false;
        }
        return true;
    }

    private rememberStopped(tasks: BackgroundWork[]) {
        for (const t of tasks) this.stoppedBackground.add(`${t.agent ? "sub-agent" : t.monitor ? "background monitor" : t.commandTask ? "background command" : "background task"}: ${t.label}`);
    }

    /**
     * Say that background tasks were stopped, and by whom (#285): Cavvy (`why`: at a limit, or a command's own
     * timeout), the user (their Stop, or Esc), or the process ending under them.
     */
    private noteStopped(tasks: BackgroundWork[], by: "cavvy" | "user" | "esc" | "process", why = "") {
        if (!tasks.length) return;
        this.rememberStopped(tasks);
        const what = describeBackground(tasks);
        const said = by === "cavvy" ? `${APP_TITLE} stopped ${what}${why ? ` ${why}` : ""}.` : by === "user" ? `You stopped ${what}.` : by === "esc" ? `Stopped ${what} when you pressed Esc.` : `Claude Code's process ended, and with it ${what}.`;
        this.t.sink.emit({ type: "notice", level: by === "user" ? "info" : "warn", message: `${said} ${tasks.length === 1 ? "It won't" : "They won't"} report back.` });
    }

    /**
     * Ask Claude Code to stop a background task: how it went. One Cavvy stops (at a cap) that Claude Code
     * doesn't stop ends the run; one the user stops (`byUser`) that doesn't stop is only said to have failed.
     * A second stop of a task whose stop is still unanswered (the user's timed out, then Cavvy's at a cap)
     * asks nothing more: both take the one answer. Once it's stopped, or has said how it ended, a failure or
     * a silence after doesn't count against the run.
     */
    private stopTask(task: BackgroundWork, why: string, byUser = false): Promise<BackgroundStop> {
        // `why`: Cavvy's reason (noteStopped); the user's stop needs none.
        if (!task.id) {
            if (!byUser) this.stopFailed = true;
            return Promise.resolve("not_stoppable");
        }
        const id = task.id;
        if (this.stoppedTaskIds.has(id)) return Promise.resolve("stopped");
        const pending = { task, since: Date.now(), byUser, release: () => notStopped() };
        // Cavvy's own stop decides what an unanswered one does (it ends the run, checkIdle): the user's doesn't take its place.
        const before = this.pendingStops.get(id);
        if (!before || before.byUser) this.pendingStops.set(id, pending);
        const mine = () => this.pendingStops.get(id) === pending;
        /** Claude Code said how it ended before (not held for a stop): there was nothing left to stop. */
        const over = () => this.taskEnds.has(id) && !this.heldEnds.has(id);
        /** The stop didn't go through (refused, or not answered in time): the task's end, if Claude Code said it meanwhile, counts. */
        const notStopped = () => {
            if (mine()) release();
        };
        /** The answer came (it's the same for every stop of the task waiting on it): its pending stop goes, and the end held for it counts. */
        const release = () => {
            this.pendingStops.delete(id);
            const held = this.heldEnds.get(id);
            this.heldEnds.delete(id);
            if (held) this.host.replay(held);
            this.syncBackground();
        };
        const answered = this.askStop(id).then((ok): BackgroundStop => {
            if (ok === undefined) return "stopped";
            // Another stop of it has taken this answer already.
            if (this.stoppedTaskIds.has(id)) return "stopped";
            // Claude Code answers success for a task it no longer runs, and says a task it stops ended "stopped" before
            // it answers. An end it said otherwise while the stop was pending (done, failed), or before the stop was
            // asked: the task ended on its own, and that's how (its report turn is due), whatever the answer.
            const held = this.heldEnds.get(id);
            if (over() || (held && (held.status !== "stopped" || !ok))) {
                release();
                return "ended";
            }
            if (!ok) {
                if (!byUser) this.stopFailed = true;
                release();
                return "failed";
            }
            this.pendingStops.delete(id);
            this.heldEnds.delete(id);
            this.stoppedTaskIds.add(id);
            // A sub-agent stopped (at the overall cap, or by the user): over, without a report.
            if (task.toolUseId) this.endAgent(task.toolUseId, "aborted");
            this.noteStopped([task], byUser ? "user" : "cavvy", why);
            this.syncBackground();
            return "stopped";
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        // Its process gone, the task went with it; unless it said how it ended first (held for this stop): that's how.
        const gone = this.proc.exited.then((): BackgroundStop => {
            const held = mine() ? this.heldEnds.get(id) : undefined;
            if (!held) return "stopped";
            notStopped();
            return held.status === "stopped" ? "stopped" : "ended";
        });
        const late = new Promise<BackgroundStop>(
            (resolve) =>
                (timer = setTimeout(() => {
                    // The user's: the task runs on as far as Cavvy knows, and the run with it (an automatic
                    // stop's timeout ends the run, checkIdle, unless the task said meanwhile how it ended). A
                    // late answer still counts.
                    const held = mine() ? this.heldEnds.get(id) : undefined;
                    if (byUser || held) notStopped();
                    resolve(held && held.status !== "stopped" ? "ended" : "timeout");
                }, backgroundTiming.stopTimeoutMs)),
        );
        return Promise.race([answered, gone, late]).finally(() => {
            clearTimeout(timer);
            // A pending stop holds the run open (checkIdle): once it's settled, whatever else it waited on may be done
            // (a report turn that came meanwhile), with nothing else to look again (no wait polling yet).
            this.recheckIdle();
        });
    }

    /** Each task's stop_task not answered yet, by task id: whether it went through. One request per task at a time. */
    private stopRequests = new Map<string, { request: string; promise: Promise<boolean | undefined>; resolve: (ok: boolean | undefined) => void }>();

    private askStop(id: string): Promise<boolean | undefined> {
        const asked = this.stopRequests.get(id);
        if (asked) return asked.promise;
        const request = requestId();
        const { promise, resolve } = Promise.withResolvers<boolean | undefined>();
        this.controls.set(request, (response) => {
            this.controls.delete(request);
            this.stopRequests.delete(id);
            resolve(response.subtype === "success");
        });
        this.stopRequests.set(id, { request, promise, resolve });
        this.proc.send({ type: "control_request", request_id: request, request: { subtype: "stop_task", task_id: id } });
        return promise;
    }

    private clearWaitStatus() {
        if (this.waitingLabel === undefined) return;
        this.waitingLabel = undefined;
        this.t.sink.emit({ type: "activity" });
    }

    private waitFor(left: BackgroundWork[]) {
        const label = `Waiting for ${left.map((t) => `${t.agent ? "background sub-agent" : t.monitor ? "background monitor" : t.commandTask ? "background command" : "background task"}: ${t.label}`).join("; ")} · Esc to stop ${left.length === 1 ? "it" : "them"}`;
        if (label !== this.waitingLabel) {
            this.waitingLabel = label;
            this.t.sink.emit({ type: "activity", text: label });
        }
        if (this.waitingSince !== undefined) return;
        this.waitingSince = Date.now();
        this.t.sink.emit({ type: "notice", level: "info", message: `Waiting for ${describeBackground(left)} to report back: the turn ends once Claude Code has the results (Esc stops them).` });
        // Messages the user sends meanwhile go to Claude Code now, not after the wait; and the wait has an end.
        this.pollTimer = setInterval(() => {
            void this.idle().then((done) => {
                if (done) this.host.finish();
            });
        }, backgroundTiming.pollMs);
    }

    private stopWaiting() {
        clearInterval(this.pollTimer);
        this.pollTimer = undefined;
        this.waitingSince = undefined;
        this.commandWaitingSince.clear();
        this.commandListedSince.clear();
        this.clearWaitStatus();
    }

    /**
     * Whether Claude Code's turn with a report is due: a background task ended (on its own, not by a stop of ours,
     * and with no stop of it still unsettled) since its last turn started. Derived from what happened, in whatever
     * order: a report a turn took while the task's stop was pending isn't waited for again.
     */
    private reportDue(): boolean {
        for (const [id, turn] of this.endedIn) if (turn === this.turnCount && !this.stoppedTaskIds.has(id) && !this.pendingStops.has(id)) return true;
        return false;
    }

    /** It ended (left the list, or said so): first word only. */
    private markEnded(taskId: string) {
        if (!this.endedIn.has(taskId)) this.endedIn.set(taskId, this.turnCount);
    }

    /** Look again whether the run is over, from outside its loop (a stop settled): end it if so. */
    private recheckIdle() {
        if (this.prompts.active || this.host.finishing() || this.prompts.stopped) return;
        void this.idle().then((done) => {
            if (done) this.host.finish();
        });
    }
}
