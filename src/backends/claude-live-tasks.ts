// Tasks and sub-agents can keep running after their turn, and report in later turns.

import { realpathSync } from "fs";
import { basename, dirname } from "path";
import type { AgentEvent, TurnEndReason } from "../agent/agent";
import type { ImagePart } from "../providers/types";
import type { ToolDisplay } from "../tools/types";
import { knownSecrets, redact, redactPrefix } from "../util/redact";
import { DECLINED, LAUNCH_END, endedBadly, handedBack, resultDisplay, resultImages, resultText, titleFor, toCavvy, type PendingTool } from "./claude-items";
import type { CliTurn } from "./claude-live";
import { type ClaudeBlock, type ClaudeFields, type ClaudeResult, claudeNumber, claudeParent, claudeRecord, claudeResults, claudeText, liveTiming } from "./claude-protocol";
import { outputTail, taskOutputDir } from "./claude-task-output";
import { liveDebug } from "./live/debug";
import type { BackgroundTaskInfo, CliEventSink } from "./live/types";

/**
 * The end of a background command's output its report has (#430): with the report's first line, within what the session
 * shows and tells the model of a report it can't take over (WAKE_REPORT_CHARS, 4000), which cuts a longer one at its end.
 */
const REPORT_OUTPUT_CHARS = 3000;

/** What a wake reporting this task is called. */
function dueLabel(t: BackgroundTaskInfo, ended: "done" | "failed" | "stopped"): string {
    return `${t.kind === "agent" ? "Background sub-agent" : t.kind === "monitor" ? "Monitor" : "Background command"} ${ended === "failed" ? "failed" : "finished"}: ${t.label}`;
}

/** An end said again otherwise (done, then failed): a revised outcome. A stop's is final, and nothing is revised to one. */
function revises(was: Pick<BackgroundTaskInfo, "status">, now: Pick<BackgroundTaskInfo, "status">): boolean {
    return was.status !== "running" && was.status !== "stopped" && now.status !== "running" && now.status !== "stopped" && now.status !== was.status;
}

function taskKind(type: string, agent: boolean): BackgroundTaskInfo["kind"] {
    if (agent || type === "local_agent") return "agent";
    if (type === "local_bash") return "shell";
    if (type.startsWith("monitor")) return "monitor";
    if (type.includes("workflow")) return "workflow";
    return "other";
}

interface TaskHost {
    readonly cur?: CliTurn;
    readonly cfg: { cwd: string };
    readonly def: { id: string };
    readonly caps: { stopTask: boolean };
    readonly events: CliEventSink;
    readonly sessionId?: string;
    emit(e: AgentEvent): void;
    tool(id: string): PendingTool | undefined;
    endTool(id: string, p: PendingTool, content: string, isError: boolean): void;
}

export class ClaudeLiveTasks {
    /**
     * Claude Code said, as it resumed, what an earlier process left behind (#311). It takes a turn of its own for each
     * report at once, before any prompt's, with no model call (2.1.304: test/fixtures/protocol/claude-311-c2-resume.jsonl,
     * #429). Those turns are hidden (the notice said it), until a turn of ours starts.
     */
    leftBehind = false;
    /** A report Claude Code will start a turn for, said by a task_notification while no turn ran. */
    /** Reports Claude Code said it will start a turn for, oldest first: each wake takes the first. */
    private dues: { label?: string; report?: string; timer: ReturnType<typeof setTimeout>; task: BackgroundTaskInfo }[] = [];
    private agentLabels = new Map<string, string>();
    /** Bash calls' commands, by call: a background one's task says its description, and its command goes with it. */
    private bashCommands = new Map<string, string>();
    private liveAgents = new Set<string>();
    private endedAgents = new Map<string, TurnEndReason>();
    private subTools = new Map<string, PendingTool & { parent: string }>();
    private reports = new Map<string, string>();
    private backgroundAgents = new Set<string>();
    private launched = new Set<string>();
    private closedLaunches = new Map<string, PendingTool & { reason: TurnEndReason; ended: number }>();
    private lastWords = new Map<string, string>();
    private agentTokens = new Map<string, number>();
    private agentTypes = new Map<string, string>();
    /** Background tasks, by Claude Code's task id. */
    private tasks = new Map<string, BackgroundTaskInfo>();
    /** Task ids by the call that launched them. */
    private taskOf = new Map<string, string>();
    /** Each sub-agent's task id, and the Agent call it runs as: the task Claude Code starts when SendMessage resumes it is that one's (#458). */
    private agentOfTask = new Map<string, string>();
    /** A call that resumed a sub-agent (SendMessage), or a call an earlier process started it with, and the call it runs as here. */
    private resumedBy = new Map<string, string>();
    /** Sub-agents this process didn't start, resumed by a SendMessage call they run as here: by task id. */
    private strangers = new Map<string, string>();
    /** Each background command (by task id) and the file Claude Code writes its output to, for its report (#430). */
    private commands = new Map<string, { command?: string; file?: string }>();
    /** Tasks that left Claude Code's list without a word on how they ended. */
    private unlisted = new Map<string, ReturnType<typeof setTimeout>>();
    /**
     * Started to resume a session, and no turn begun yet: a task Claude Code says ended now is one an earlier process
     * left behind (it says so of each as it resumes, before any turn). Never one of this process's own (#311).
     */
    private resuming: boolean;
    /** Background sub-agents the user's Esc stopped with a plain interrupt: their end is theirs. */
    private escStopped = new Set<string>();

    constructor(private readonly host: TaskHost, resumed = false) {
        this.resuming = resumed;
    }

    close() {
        for (const d of this.dues) clearTimeout(d.timer);
        for (const t of this.unlisted.values()) clearTimeout(t);
    }

    init() {
        // A turn begins (each starts with one): from here on, what ends is this process's own.
        this.resuming = false;
    }

    get due(): { label?: string; report?: string } | undefined {
        return this.dues[0];
    }

    takeDue() {
        const due = this.dues.shift();
        if (due) clearTimeout(due.timer);
    }

    escStoppedByUser(id: string) {
        this.escStopped.add(id);
    }

    asker(req: ClaudeFields) {
        const agentType = typeof req.agent_id === "string" ? this.agentTypes.get(req.agent_id) : undefined;
        // Its sub-agent asks (agent_id, its task's id): by its task, as the sub-agent's card names it.
        const asker = typeof req.agent_id === "string" ? (this.agentLabels.get(this.agentOfTask.get(req.agent_id) ?? "") ?? agentType) : undefined;
        // One of a background sub-agent's (its task is running in the background): not the turn's to withdraw.
        const background = typeof req.agent_id === "string" && this.tasks.get(req.agent_id)?.status === "running";
        return { agentType, asker, background };
    }

    runningAgents(): BackgroundTaskInfo[] {
        return [...this.tasks.values()].filter((t) => t.status === "running" && t.kind === "agent");
    }

    private reportTask(task: BackgroundTaskInfo, wakeDue?: boolean) {
        // Stopped by the plain interrupt of the user's Esc: theirs, no news to them.
        if (task.status === "stopped" && this.escStopped.delete(task.id)) task = { ...task, byUser: true };
        else if (task.status !== "running") this.escStopped.delete(task.id);
        const was = this.tasks.get(task.id);
        // One that ended stays ended, unless Claude Code lists it again (an id reused), or says it ended otherwise.
        if (was && was.status !== "running" && task.status !== "running" && !revises(was, task)) return;
        this.tasks.set(task.id, task);
        this.host.events({ t: "task", task, ...(wakeDue === undefined ? {} : { wakeDue }) });
    }

    private taskRunning(id: string, o: { type?: string; label?: string; toolUseId?: string; agent?: boolean }) {
        const was = this.tasks.get(id);
        const running = was?.status === "running" ? was : undefined;
        // A sub-agent's task listed again before its task_started says so (resumed, #458): its Agent call's.
        const toolUseId = o.toolUseId ?? running?.toolUseId ?? this.agentOfTask.get(id);
        const agent = Boolean(o.agent || (toolUseId && this.agentLabels.has(toolUseId)));
        const command = toolUseId ? this.bashCommands.get(toolUseId) : undefined;
        const task: BackgroundTaskInfo = {
            id,
            provider: this.host.def.id,
            kind: running && !o.type && !agent ? running.kind : taskKind(o.type ?? "", agent),
            // Redacted whole, then cut: a secret across the cut would leave a piece of itself unredacted.
            label: redact(o.label || running?.label || (toolUseId ? this.agentLabels.get(toolUseId) : undefined) || "background task").slice(0, 300),
            ...(command ? { command: redact(command).slice(0, 2000) } : {}),
            ...(toolUseId ? { toolUseId } : {}),
            startedAt: running?.startedAt ?? Date.now(),
            status: "running",
            stoppable: this.host.caps.stopTask,
        };
        if (toolUseId) this.taskOf.set(toolUseId, id);
        if (running && JSON.stringify(running) === JSON.stringify(task)) return;
        this.reportTask(task);
    }

    private taskEnded(id: string, status: Exclude<BackgroundTaskInfo["status"], "running">, wakeDue?: boolean) {
        const t = this.tasks.get(id);
        const timer = this.unlisted.get(id);
        if (timer) clearTimeout(timer);
        this.unlisted.delete(id);
        if (!t) return;
        // Said to have ended, then to have ended otherwise (a sub-agent done, then failed after all): so it did (#282).
        if (t.status !== "running") {
            if (revises(t, { status })) this.reportTask({ ...t, status });
            return;
        }
        this.reportTask({ ...t, status, endedAt: Date.now() }, wakeDue);
    }

    /**
     * Claude Code said a background task ended while no turn ran: it starts one with the report, which the
     * session waits for. Several at once each get a turn, one after another (as 2.1.304 runs them).
     */
    private reportDue(task: BackgroundTaskInfo, label: string | undefined, report?: string) {
        const was = this.dues.find((d) => d.task.id === task.id);
        if (was) clearTimeout(was.timer);
        const timer = setTimeout(() => {
            const i = this.dues.findIndex((d) => d.timer === timer);
            if (i < 0) return;
            this.dues.splice(i, 1);
            liveDebug("claude", "wake didn't come", { task: task.id, left: this.dues.length });
            // The session's flag is one for all of them: cleared only once none is due.
            if (!this.dues.length) this.host.events({ t: "task", task: this.tasks.get(task.id) ?? task, wakeDue: false });
        }, liveTiming.wakeDueMs);
        if (was) Object.assign(was, { label, report, timer, task });
        else this.dues.push({ label, report, timer, task });
    }

    /** A report that won't come after all (the notification went to a sub-agent). */
    private dropDue(id: string) {
        const i = this.dues.findIndex((d) => d.task.id === id);
        if (i < 0) return;
        clearTimeout(this.dues[i]!.timer);
        this.dues.splice(i, 1);
        if (!this.dues.length) this.host.events({ t: "task", task: this.tasks.get(id)!, wakeDue: false });
    }

    /** A turn started or ended, which the session takes as the report it waited for: the next one due is still to come. */
    stillDue() {
        const next = this.dues[0];
        if (next) this.host.events({ t: "task", task: this.tasks.get(next.task.id) ?? next.task, wakeDue: true });
    }

    onSystem(m: ClaudeFields) {
        switch (m.subtype) {
            case "background_tasks_changed": {
                if (!Array.isArray(m.tasks)) return;
                const listed = new Set<string>();
                let unread = false;
                for (const item of m.tasks) {
                    const t = claudeRecord(item);
                    const id = claudeText(t?.task_id);
                    if (!t || !id) {
                        unread = true;
                        continue;
                    }
                    listed.add(id);
                    const timer = this.unlisted.get(id);
                    if (timer) clearTimeout(timer);
                    this.unlisted.delete(id);
                    this.taskRunning(id, { type: claudeText(t.task_type) ?? "", label: typeof t.description === "string" ? t.description : "" });
                }
                // One that can't be read may be any of them.
                if (unread) return;
                // One that left the list: its notification usually follows; a shell or monitor without one has ended all the same.
                for (const t of this.tasks.values()) {
                    if (t.status !== "running" || listed.has(t.id) || t.kind === "agent" || this.unlisted.has(t.id)) continue;
                    this.unlisted.set(t.id, setTimeout(() => this.taskEnded(t.id, "done"), liveTiming.unlistedMs));
                }
                return;
            }
            case "task_started": {
                const toolUseId = claudeText(m.tool_use_id) ?? "";
                const taskId = typeof m.task_id === "string" ? m.task_id : undefined;
                if (taskId && typeof m.subagent_type === "string") this.agentTypes.set(taskId, m.subagent_type);
                if (taskId && toolUseId && !this.agentLabels.has(toolUseId) && this.resumedAgent(taskId, toolUseId, m)) return;
                if (taskId && this.agentLabels.has(toolUseId) && !this.agentOfTask.has(taskId)) this.agentOfTask.set(taskId, toolUseId);
                if (m.is_backgrounded === true && this.agentLabels.has(toolUseId)) this.backgroundAgents.add(toolUseId);
                if (taskId && toolUseId) this.taskOf.set(toolUseId, taskId);
                if (taskId && m.is_backgrounded === true) this.taskRunning(taskId, { type: typeof m.task_type === "string" ? m.task_type : undefined, label: typeof m.description === "string" ? m.description : undefined, toolUseId: toolUseId || undefined });
                this.agentStarted(toolUseId);
                return;
            }
            case "task_updated": {
                const id = typeof m.task_id === "string" ? m.task_id : "";
                const patch = claudeRecord(m.patch) ?? {};
                if (!id) return;
                if (patch.is_backgrounded === true) this.taskRunning(id, {});
                if (patch.status === "completed") this.taskEnded(id, "done");
                else if (patch.status === "failed") this.taskEnded(id, "failed");
                else if (patch.status === "killed" || patch.status === "stopped") this.taskEnded(id, "stopped");
                return;
            }
            case "task_progress":
                this.agentUsage(this.agentCall(claudeText(m.tool_use_id) ?? ""), m.usage);
                return;
            case "task_notification":
                return this.onTaskNotification(m);
        }
    }

    private onTaskNotification(m: ClaudeFields) {
        const taskId = typeof m.task_id === "string" ? m.task_id : "";
        const status = typeof m.status === "string" ? m.status : "";
        const summary = typeof m.summary === "string" ? m.summary.trim() : "";
        const known = taskId ? this.tasks.get(taskId) : undefined;
        // Not every notification names the call (one for a stop may not): the task's own does. A resumed sub-agent's
        // names the SendMessage call that resumed it: it's its Agent call's (#458).
        const toolUseId = this.agentCall(claudeText(m.tool_use_id) ?? known?.toolUseId ?? "");
        const ended: Exclude<BackgroundTaskInfo["status"], "running"> = status === "completed" ? "done" : status === "failed" ? "failed" : "stopped";
        // Reported in a turn Claude Code starts by itself, when none runs (not for a stop: none follows that).
        const reports = Boolean(known && !this.host.cur && (status === "completed" || status === "failed") && m.owned_by_subagent !== true);
        if (taskId) this.taskEnded(taskId, ended);
        if (reports && known) {
            // What it reported, for the wake (shown and told if the session can't take it over, #305): a command's output (#430).
            const said = claudeText(claudeRecord(m.handback_report)?.text) ?? (toolUseId ? this.lastWords.get(toolUseId) : undefined) ?? (known.kind === "shell" ? this.commandReport(taskId, m, summary) : undefined) ?? (summary || undefined);
            this.reportDue(known, dueLabel(known, ended), said?.trim() ? redact(said.trim()) : undefined);
            liveDebug("claude", "report due", { task: taskId, due: this.dues.length });
            this.host.events({ t: "task", task: this.tasks.get(taskId)!, wakeDue: true });
        } else if (taskId) this.dropDue(taskId);
        if (taskId) this.commands.delete(taskId);
        if (!this.agentLabels.has(toolUseId)) {
            // One an earlier process left behind (stopped with it), said as the session is resumed. Not a command of this
            // process's that ended (a foreground one stopped by Esc, a sub-agent's that failed): its own row says so (#311).
            // Claude Code then takes a turn of its own for it: this notice is all the user sees of it (#429).
            if (this.resuming && !known && m.owned_by_subagent !== true && (status === "stopped" || status === "failed")) {
                this.leftBehind = true;
                if (summary) this.host.emit({ type: "notice", level: "info", message: `Claude Code: ${summary}.` });
            }
            return;
        }
        const background = this.backgroundAgents.has(toolUseId);
        let report = claudeText(claudeRecord(m.handback_report)?.text);
        // In the background its report goes to the main agent in a turn of its own: what it said last.
        if (report === undefined && background && status === "completed") report = this.lastWords.get(toolUseId) ?? (summary || undefined);
        this.agentStarted(toolUseId);
        this.agentUsage(toolUseId, m.usage);
        this.endAgent(toolUseId, status === "completed" ? "done" : status === "failed" ? "error" : "aborted", report);
    }

    /**
     * A background command's report, as Codex's says it (#430): the command, how it ended, and the end of its output,
     * from the file Claude Code writes it to, in its task-output folder (outputTail). The file the notification (or the
     * call that started it) names must be that one. Undefined when there's no such file to read: the summary stands.
     */
    private commandReport(id: string, m: ClaudeFields, summary: string): string | undefined {
        const known = this.commands.get(id);
        const dir = taskOutputDir(this.host.cfg.cwd, this.host.sessionId);
        const named = (typeof m.output_file === "string" && m.output_file) || known?.file;
        if (!dir || !named || basename(named) !== `${id}.output`) return undefined;
        try {
            if (realpathSync(dirname(named)) !== dir) return undefined;
        } catch {
            return undefined;
        }
        const out = outputTail(dir, id);
        if (out === undefined) return undefined;
        // Each redacted whole, then cut: a secret across the cut would leave a piece of itself unredacted.
        let clean = redact(out.text);
        if (out.partial) {
            // Read from part way, a secret the read starts in isn't recognised: what's left of a known one (all its lines)
            // is within the first of them as long as the longest, and of a known-format key (one line) within the first
            // line. Kept: what the whole read redacts to after the line break past both (a secret across it left out whole).
            const at = out.text.indexOf("\n", Math.max(0, ...knownSecrets().map((s) => s.length)));
            if (at < 0) return undefined;
            clean = clean.slice(redactPrefix(out.text, at + 1).length);
        }
        clean = clean.trimEnd();
        const tail = clean.length > REPORT_OUTPUT_CHARS ? `…${clean.slice(-REPORT_OUTPUT_CHARS)}` : clean;
        const command = known?.command ? redact(known.command).trim() : undefined;
        const what = command ? `\`${command.length > 300 ? `${command.slice(0, 300)}…` : command}\`` : `"${this.tasks.get(id)?.label ?? "background command"}"`;
        const code = /exit code (-?\d+)/.exec(summary)?.[1];
        const ended = m.status === "failed" ? "failed" : "finished";
        return `The background command ${what} ${ended}${code === undefined ? "" : ` with exit code ${code}`}.${tail.trim() ? ` The end of its output:\n${tail}` : " It printed nothing."}`;
    }

    /** A sub-agent's event, or one of the call that launched it. */
    ofBackground(e: AgentEvent): boolean {
        if (e.type === "subagent") return true;
        return (e.type === "tool_start" || e.type === "tool_end") && (this.agentLabels.has(e.call.id) || this.closedLaunches.has(e.call.id));
    }

    onAssistant(m: ClaudeFields, blocks: ClaudeBlock[]): boolean {
        const parent = this.parentOf(m);
        if (parent) {
            const label = this.agentLabels.get(parent) ?? "sub-agent";
            this.agentStarted(parent);
            const over = this.endedAgents.has(parent);
            for (const b of blocks) {
                if (b.type === "text" && b.text.trim()) this.lastWords.set(parent, b.text);
                if (b.type !== "tool_use") continue;
                if (b.name === "SubagentHandback") {
                    const fresh = typeof b.input?.message === "string" && this.report(parent, b.input.message);
                    const was = this.endedAgents.get(parent);
                    if (fresh && over && was !== undefined) this.host.emit({ type: "subagent", parentId: parent, label, event: { type: "turn_end", reason: was } });
                    continue;
                }
                if (over) continue;
                const { name, input } = toCavvy(b.name, b.input);
                const title = titleFor(name, input);
                this.subTools.set(b.id, { name, input, title, started: Date.now(), parent });
                this.host.emit({ type: "subagent", parentId: parent, label, event: { type: "tool_start", call: { type: "tool_call", id: b.id, name, input }, title } });
            }
            return true;
        }
        return false;
    }

    toolStarted(b: Extract<ClaudeBlock, { type: "tool_use" }>, input: ClaudeFields) {
        if (b.name === "Agent" || b.name === "Task") this.agentLabels.set(b.id, claudeText(input.description) ?? claudeText(input.subagent_type) ?? "sub-agent");
        // A skill can run as its own agent (/code-review does): one only if its steps come (task_started, its messages).
        if (b.name === "Skill") this.agentLabels.set(b.id, claudeText(input.skill) ?? "skill");
        if (b.name === "Bash" && typeof b.input?.command === "string") {
            this.bashCommands.set(b.id, b.input.command);
            if (this.bashCommands.size > 100) this.bashCommands.delete(this.bashCommands.keys().next().value!);
        }
    }

    /** Undefined when a background launch keeps the call open or already ended it. */
    toolResult(m: ClaudeFields, b: ClaudeResult, p: PendingTool, content: string, single: boolean): string | undefined {
        const result = claudeRecord(m.tool_use_result);
        if (p.name === "Task") {
            // Its result names the sub-agent (agentId: its task's id), for one whose task_started didn't come.
            const agentId = result?.agentId;
            if (typeof agentId === "string" && agentId && !this.agentOfTask.has(agentId)) this.agentOfTask.set(agentId, b.tool_use_id);
            const background = result?.status === "async_launched";
            if (background) {
                this.backgroundAgents.add(b.tool_use_id);
                this.agentStarted(b.tool_use_id);
                const taskId = this.taskOf.get(b.tool_use_id);
                // Its task (listed with its task id): a sub-agent in the background, by the call that launched it.
                if (taskId) this.taskRunning(taskId, { agent: true, toolUseId: b.tool_use_id });
                const was = this.endedAgents.get(b.tool_use_id);
                if (was === undefined) {
                    // Its call is open while the sub-agent works, and ends with it (with its report, and how long it ran).
                    this.launched.add(b.tool_use_id);
                    return undefined;
                }
                content = this.reports.get(b.tool_use_id) ?? LAUNCH_END[was] ?? content;
                this.closedLaunches.set(b.tool_use_id, { ...p, reason: was, ended: Date.now() });
                this.host.endTool(b.tool_use_id, p, content, endedBadly(was));
                return undefined;
            }
            const report = handedBack(m);
            if (!this.endedAgents.has(b.tool_use_id)) this.endAgent(b.tool_use_id, b.is_error ? "error" : "done", report);
            else if (report) this.report(b.tool_use_id, report, true);
            content = this.reports.get(b.tool_use_id) || content;
        }
        // A skill that ran as its own agent: Claude Code says nothing more of it than its call's result, which ends it,
        // with what it returned; declined while it worked, it was stopped, not failed.
        // Ended already (Claude Code said so first): what it returned is still its report.
        if (p.name === "Skill" && this.liveAgents.has(b.tool_use_id)) this.endAgent(b.tool_use_id, b.is_error ? (DECLINED.test(content) ? "aborted" : "error") : "done", b.is_error ? undefined : content);
        else if (p.name === "Skill" && this.endedAgents.has(b.tool_use_id) && !b.is_error) this.report(b.tool_use_id, content, true);
        // A command now in the background: what it runs, and the file its output goes to (its result says, as 2.1.304's does).
        const bg = single ? result?.backgroundTaskId : undefined;
        if (typeof bg === "string" && bg) {
            this.commands.set(bg, { command: typeof p.input.command === "string" ? p.input.command : undefined, file: /Output is being written to: (\S+?\.output)\b/.exec(content)?.[1] });
            if (this.commands.size > 64) this.commands.delete(this.commands.keys().next().value!);
        }
        return content;
    }

    finishTool(id: string, stopped: boolean): boolean {
        if (this.launched.has(id)) return false;
        if (this.liveAgents.has(id) && !this.backgroundAgents.has(id)) this.endAgent(id, stopped ? "aborted" : "error");
        return true;
    }

    onSubToolResults(m: ClaudeFields) {
        this.agentStarted(this.parentOf(m) ?? "");
        const blocks = claudeResults(m);
        for (const b of blocks) {
            const p = this.subTools.get(b.tool_use_id);
            if (!p) continue;
            const content = (p.name === "Task" && (this.reports.get(b.tool_use_id) || (blocks.length === 1 && handedBack(m)))) || resultText(b.content);
            const structured = blocks.length === 1 && !b.is_error ? resultDisplay(p, m.tool_use_result, this.host.cfg.cwd) : undefined;
            this.endSubTool(b.tool_use_id, p, content, Boolean(b.is_error), structured, resultImages(b.content));
        }
    }

    private endSubTool(id: string, p: PendingTool & { parent: string }, content: string, isError: boolean, display?: ToolDisplay, images?: ImagePart[]) {
        this.subTools.delete(id);
        const label = this.agentLabels.get(p.parent) ?? "sub-agent";
        this.host.emit({ type: "subagent", parentId: p.parent, label, event: { type: "tool_end", call: { type: "tool_call", id, name: p.name, input: p.input }, result: { content, isError, display, ...(images?.length ? { images } : {}) }, durationMs: Date.now() - p.started } });
    }

    private report(parent: string, text: string, replace = false): boolean {
        const had = this.reports.get(parent);
        if (!text.trim() || (had !== undefined && (!replace || had.trim() === text.trim()))) return false;
        this.reports.set(parent, text);
        if (this.liveAgents.has(parent) || this.endedAgents.has(parent)) this.host.emit({ type: "subagent", parentId: parent, label: this.agentLabels.get(parent) ?? "sub-agent", event: { type: "text", text } });
        const p = this.closedLaunches.get(parent);
        if (p) this.relaunchEnd(parent, p, text);
        return true;
    }

    private agentUsage(id: string, u: unknown) {
        const total = claudeNumber(claudeRecord(u)?.total_tokens);
        if (!Number.isFinite(total) || !(this.liveAgents.has(id) || this.endedAgents.has(id))) return;
        const had = this.agentTokens.get(id) ?? 0;
        if (total <= had) return;
        this.agentTokens.set(id, total);
        this.host.emit({ type: "subagent", parentId: id, label: this.agentLabels.get(id) ?? "sub-agent", event: { type: "usage", usage: { inputTokens: total - had, outputTokens: 0 }, cost: { usd: 0, estimated: true, unknown: true }, contextTokens: total } });
    }

    private closeLaunch(id: string, reason: TurnEndReason) {
        const closed = this.closedLaunches.get(id);
        if (closed) {
            if (endedBadly(closed.reason) === endedBadly(reason)) return;
            closed.reason = reason;
            this.relaunchEnd(id, closed, this.reports.get(id) ?? LAUNCH_END[reason] ?? LAUNCH_END.aborted!);
            return;
        }
        const p = this.host.tool(id);
        if (!p || !this.launched.delete(id)) return;
        this.closedLaunches.set(id, { ...p, reason, ended: Date.now() });
        this.host.endTool(id, p, this.reports.get(id) ?? LAUNCH_END[reason] ?? LAUNCH_END.aborted!, endedBadly(reason));
    }

    private relaunchEnd(id: string, p: PendingTool & { reason: TurnEndReason; ended: number }, content: string) {
        this.host.emit({ type: "tool_end", call: { type: "tool_call", id, name: p.name, input: p.input }, result: { content, isError: endedBadly(p.reason) }, durationMs: p.ended - p.started });
    }

    private agentStarted(id: string) {
        if (this.agentLabels.has(id) && !this.endedAgents.has(id)) this.liveAgents.add(id);
    }

    /** The call a sub-agent runs as here, for a call that resumed it (SendMessage) or one an earlier process started it with. */
    private agentCall(id: string): string {
        return this.resumedBy.get(id) ?? id;
    }

    /**
     * The sub-agent a message of a sub-agent's is from: the call it runs as here. Claude Code 2.1.304 tags a resumed
     * one's messages with the Agent call that first started it (parent_tool_use_id) and its task id (agent_id).
     */
    private parentOf(m: ClaudeFields): string | undefined {
        const raw = claudeParent(m);
        if (!raw) return undefined;
        const agentId = typeof m.agent_id === "string" ? m.agent_id : undefined;
        // Started by a call an earlier process made (resumed from the session's transcript): it runs as the SendMessage call here.
        const stranger = agentId ? this.strangers.get(agentId) : undefined;
        if (stranger && raw !== stranger && !this.agentLabels.has(raw) && !this.subTools.has(raw) && !this.resumedBy.has(raw)) this.resumedBy.set(raw, stranger);
        return this.agentCall(raw);
    }

    /**
     * A sub-agent Claude Code starts again: SendMessage to one that had finished (#458). As 2.1.304 says it, its
     * task_started has the task id it ran with before (the agent's id) and the SendMessage call's id, not its Agent
     * call's. It's that sub-agent going on: running again, its steps and report its run's, its task its row's. One this
     * process didn't start (it was resumed from an earlier process's transcript) runs as that SendMessage call. False:
     * not a sub-agent resumed.
     */
    private resumedAgent(taskId: string, callId: string, m: ClaudeFields): boolean {
        let agent = this.agentOfTask.get(taskId);
        if (agent === undefined || !this.agentLabels.has(agent)) {
            if (m.task_type !== "local_agent" || m.owned_by_subagent === true || !this.host.tool(callId)) return false;
            agent = callId;
            this.agentLabels.set(agent, typeof m.description === "string" && m.description.trim() ? m.description : "sub-agent");
            this.agentOfTask.set(taskId, agent);
            this.strangers.set(taskId, agent);
        } else this.resumedBy.set(callId, agent);
        const background = m.is_backgrounded === true;
        if (!this.liveAgents.has(agent)) {
            // What it said, reported and used before is its earlier run's; its launch's row keeps that run's result.
            for (const kept of [this.reports, this.lastWords, this.agentTokens, this.closedLaunches, this.endedAgents]) kept.delete(agent);
            if (background) this.backgroundAgents.add(agent);
            else this.backgroundAgents.delete(agent);
            this.liveAgents.add(agent);
            this.host.emit({ type: "subagent", parentId: agent, label: this.agentLabels.get(agent)!, event: { type: "request_start" } });
        }
        if (background) this.taskRunning(taskId, { type: typeof m.task_type === "string" ? m.task_type : undefined, label: typeof m.description === "string" ? m.description : undefined, toolUseId: agent });
        return true;
    }

    private endAgent(id: string, reason: TurnEndReason, report?: string) {
        const live = this.liveAgents.delete(id);
        const was = this.endedAgents.get(id);
        if (!live && was === undefined) {
            if (report) this.report(id, report, true);
            this.closeLaunch(id, reason);
            return;
        }
        this.endedAgents.set(id, reason);
        const reported = report ? this.report(id, report, true) : false;
        if (!live && !reported && reason === was) return;
        for (const [sub, p] of this.subTools) if (p.parent === id) this.endSubTool(sub, p, reason === "done" ? "Claude Code didn't report a result for this." : "Stopped with the sub-agent.", true);
        this.closeLaunch(id, reason);
        this.host.emit({ type: "subagent", parentId: id, label: this.agentLabels.get(id) ?? "sub-agent", event: { type: "turn_end", reason } });
    }
}
