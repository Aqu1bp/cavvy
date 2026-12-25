// Sub-agents in the conversation, including those that outlive the turn that started them.
import { retryWords } from "../agent/retry-words";
import type { Agent, AgentEvent, PermissionRequest, TurnEndReason } from "../agent/agent";
import type { Background } from "./background";
import type { ToolResult } from "../tools/types";
import type { ImagePart, ToolCallPart } from "../providers/types";
import { redact } from "../util/redact";
import { redactedReport } from "../lsp/diagnostics";
import { fileDiff, trimInput } from "../git/diffs";
import { agentFromCall, runsAgent, liveNotice, resultPatch, toolBlockFromCall, withoutActionsNote } from "./history";
import type { WorktreeClaims } from "./worktree-claims";
import type { AgentRun, BackgroundTaskInfo, Block, SessionOp, ToolBlock, ToolCategoryId } from "./protocol";

/** A call whose result is its sub-agent's report: a Task's, or a Skill's that ran (a failed one's says why it didn't). */
function reportsAgent(name: string, isError: boolean | undefined): boolean {
    return name === "Task" || (name === "Skill" && !isError);
}

interface AgentRunsHost {
    agents(): readonly AgentRun[];
    agent(): Pick<Agent, "delegatedTasks" | "stopDelegated"> | undefined;
    model(): string | undefined;
    turnId(): string | undefined;
    toolTurn(id: string): string | undefined;
    blockIn(turnId: string, id: string): Block | undefined;
    op(o: SessionOp): void;
    newId(): string;
    jobOf: Background["jobOf"];
    noteShell: Background["noteShell"];
    noteMade: WorktreeClaims["noteMade"];
    keepToolImages(images: readonly ImagePart[]): string[];
    stoppedByUser(ids: string[]): void;
    backendTurn(id: string): boolean;
    liveOnly(id: string): void;
    syncAgent(id: string, all: boolean): void;
    forgetBlocks(id: string): void;
    syncTurn(id: string, all: boolean): void;
}

export class AgentRuns {
    constructor(private readonly host: AgentRunsHost) {}

    /** Each sub-agent's label (how its permission prompts name it) and its open text block while it writes. */
    private agentLabels = new Map<string, string>();
    private agentText = new Map<string, string>();
    /** How long that block's text was when the sub-agent's response in progress began: a retry takes out what came after. */
    private agentFrom = new Map<string, number>();

    openText(id: string) {
        return this.agentText.get(id);
    }

    report(call: ToolCallPart, result: ToolResult) {
        // A Task's result is its sub-agent's report (a delegated task's comes when it settles), and so is a Skill's
        // that ran as its own agent (Claude Code may say it ended first, with no report) unless it failed or was declined:
        // that result is Claude Code's refusal, not the skill's. One still working (Claude Code's in the background) only
        // says it started: its report comes when it ends.
        const sub = reportsAgent(call.name, result.isError) ? this.host.agents().find((a) => a.id === call.id) : undefined;
        if (sub && sub.status !== "running" && sub.status !== "waiting") this.patch(call.id, { report: redact(withoutActionsNote(result.content)) });
    }

    // What it does shows on its own (an AgentRun): the call's row opens it, so the row carries none of it.
    event(parentId: string, label: string, e: AgentEvent) {
        if (e.type === "subagent") return this.nestedAgentEvent(parentId, e);
        this.trackAgent(parentId, label, e);
    }

    /**
     * What a sub-agent's own sub-agent does (a delegated Codex task's spawn,
     * say): an agent of its own, under its parent, from the call in the
     * parent's activity that started it. Its label (the parent's, then its
     * own) is the one its permission prompts come with.
     */
    private nestedAgentEvent(parentId: string, e: Extract<AgentEvent, { type: "subagent" }>): void {
        if (e.event.type === "subagent") return this.nestedAgentEvent(e.parentId, e.event);
        this.trackAgent(e.parentId, e.label, e.event, parentId);
    }

    // -----------------------------------------------------------------------
    // Sub-agents: the bar above the input and each one's activity

    patch(id: string, patch: Partial<Omit<AgentRun, "id" | "blocks">>) {
        this.host.op({ op: "agent.patch", id, patch });
    }

    /** A sub-agent's run, from its call: in a turn, or (a sub-agent's own) in its parent's activity, on its parent's model unless the call names one. */
    private startAgent(id: string, parent?: string, label?: string): AgentRun | undefined {
        const own = this.host.model();
        if (parent === undefined) {
            const turnId = this.host.toolTurn(id);
            const call = turnId ? this.host.blockIn(turnId, id) : undefined;
            if (!turnId || call?.t !== "tool") return undefined;
            const run = agentFromCall(call, turnId, own);
            // A call that isn't one of the agent tools can still run a sub-agent (Claude Code's Skill, for a skill
            // that runs as its own agent, as /code-review does): its row is then that agent's, its steps a click away.
            if (!call.agent && call.name === "Skill") this.host.op({ op: "block.patch", turnId, blockId: id, patch: { agent: true } });
            // Claude Code's SendMessage resuming a sub-agent an earlier process started (#458): its run is that call's, named as the CLI names the agent, with what it was sent.
            const resumed = call.name === "SendMessage" ? { description: label ? redact(label) : run.description, prompt: typeof call.input?.message === "string" ? call.input.message : run.prompt } : {};
            this.host.op({ op: "agent", agent: { ...run, ...resumed, startedAt: Date.now() } });
        } else {
            const p = this.host.agents().find((x) => x.id === parent);
            const call = p?.blocks.find((b) => b.id === id);
            if (!p || call?.t !== "tool") return undefined;
            const run = agentFromCall(call, p.turnId, own);
            this.host.op({ op: "agent", agent: { ...run, parentId: p.id, model: run.model ?? p.model, startedAt: Date.now() } });
        }
        return this.host.agents().find((x) => x.id === id);
    }

    /** Which delegated task a sub-agent's row is, once it's one: a Task its call waited on is only when a message ends that wait. */
    nameTask(a: AgentRun) {
        if (a.taskId) return;
        const task = this.host.agent()?.delegatedTasks.find((t) => t.callId === a.id);
        if (!task) return;
        const own = a.model ? undefined : this.host.model();
        this.patch(a.id, { taskId: task.id, effort: task.effort, ...(!own || task.model === own ? {} : { model: task.model }) });
    }

    private trackAgent(id: string, label: string, e: AgentEvent, parent?: string) {
        let a = this.host.agents().find((x) => x.id === id);
        if (!a || a.replayed) {
            a = this.startAgent(id, parent, label);
            if (!a) return;
        }
        this.agentLabels.set(id, label);
        this.nameTask(a);
        // A new turn of one that had ended (Codex's, messaged after it answered): it's running again, and its next answer is its report.
        if (e.type === "request_start" && a.endedAt !== undefined && a.status !== "running" && a.status !== "waiting") {
            this.agentText.delete(id);
            this.patch(id, { status: "running", endedAt: undefined, report: undefined, turnAfter: a.blocks.at(-1)?.id ?? a.turnAfter });
        }
        switch (e.type) {
            case "activity":
                this.patch(id, { activity: e.text });
                break;
            case "request_start":
                this.agentFrom.set(id, this.agentSaid(a).length);
            // fallthrough
            case "thinking":
                if (a.activity !== "Thinking" && a.status === "running") this.patch(id, { activity: "Thinking" });
                break;
            case "text": {
                let blockId = this.agentText.get(id);
                if (!blockId) {
                    blockId = this.host.newId();
                    this.agentText.set(id, blockId);
                    this.agentFrom.delete(id);
                    this.host.op({ op: "agent.block", id, block: { t: "text", id: blockId, text: "" } });
                }
                this.host.op({ op: "agent.append", id, blockId, field: "text", text: redact(e.text) });
                if (a.activity !== "Writing") this.patch(id, { activity: "Writing" });
                break;
            }
            case "assistant":
                if (e.answer?.trim()) this.patch(id, { report: e.answer.trim() });
                break;
            case "tool_call_start":
                this.agentText.delete(id);
                this.patch(id, { activity: `Preparing ${e.name}` });
                break;
            case "tool_start": {
                this.agentText.delete(id);
                const block: ToolBlock = { ...toolBlockFromCall(e.call, { title: e.title, category: e.tool?.category as ToolCategoryId | undefined }), startedAt: Date.now(), ...this.host.jobOf(e.call) };
                this.host.op({ op: "agent.block", id, block });
                this.patch(id, { toolCount: a.toolCount + 1, activity: e.title });
                break;
            }
            case "tool_progress":
                this.host.op({ op: "agent.append", id, blockId: e.id, field: "progress", text: redact(e.text) });
                break;
            case "tool_approved":
                this.host.op({ op: "agent.block.patch", id, blockId: e.id, patch: { approval: e.reason, sandboxed: e.sandboxed } });
                break;
            case "tool_end": {
                const d = e.result.display;
                const shown = d?.body !== undefined ? d.body : e.result.content;
                const patch: Partial<ToolBlock> = { ...resultPatch(redact(shown || (e.result.isError ? e.result.content : "")), e.result.isError, runsAgent(e.call.name)), durationMs: e.durationMs, progress: undefined };
                if (e.title) Object.assign(patch, { title: e.title, input: trimInput(e.call.input) });
                if (d?.summary) patch.summary = d.summary;
                if (d?.diff) patch.diff = fileDiff(d.diff.path, d.diff.before === "" && /^(Created|Wrote)\b/.test(d.summary ?? "") ? null : d.diff.before, d.diff.after);
                if (d?.diagnostics) patch.diagnostics = redactedReport(d.diagnostics);
                if (e.result.images?.length) {
                    patch.images = e.result.images.length;
                    const keys = this.host.keepToolImages(e.result.images);
                    if (keys.length) patch.imageKeys = keys;
                }
                this.host.op({ op: "agent.block.patch", id, blockId: e.call.id, patch });
                this.host.noteShell(e.call, d?.summary);
                this.host.noteMade(e.call, e.result, e.durationMs, this.host.agents().find((x) => x.id === id)?.blocks.find((x): x is ToolBlock => x.t === "tool" && x.id === e.call.id));
                // Its own sub-agent's call: the result is that one's report, as a Task's (or a Skill's) in a turn is (one still working only says it started).
                const sub = reportsAgent(e.call.name, e.result.isError) ? this.host.agents().find((x) => x.id === e.call.id && x.parentId === id) : undefined;
                if (sub && sub.status !== "running" && sub.status !== "waiting") this.patch(sub.id, { report: redact(withoutActionsNote(e.result.content)) });
                break;
            }
            case "notice": {
                this.agentText.delete(id);
                const block = liveNotice(this.host.newId(), e.level, e.message, e.data);
                const owner = this.host.agents().find((x) => x.id === id);
                if (!owner || !this.host.backendTurn(owner.turnId)) this.host.liveOnly(block.id);
                this.host.op({ op: "agent.block", id, block });
                break;
            }
            case "starts_over":
            case "retry": {
                const cut = this.agentText.get(id);
                if (cut && (e.type === "starts_over" || !e.keep)) this.host.op({ op: "agent.block.patch", id, blockId: cut, patch: { text: this.agentSaid(a).slice(0, this.agentFrom.get(id) ?? 0) } });
                this.patch(id, { activity: e.type === "retry" ? `Retrying: ${redact(retryWords(e.reason))} (attempt ${e.attempt})` : undefined });
                break;
            }
            case "usage":
                this.patch(id, { tokens: a.tokens + e.usage.inputTokens + e.usage.outputTokens + (e.usage.cacheReadTokens ?? 0) });
                break;
            case "turn_end":
                this.agentEnded(id, e.reason);
                break;
        }
    }

    /** What the sub-agent's text under way says so far. */
    private agentSaid(a: AgentRun): string {
        const id = this.agentText.get(a.id);
        const b = id ? a.blocks.findLast((x) => x.id === id) : undefined;
        return b?.t === "text" ? b.text : "";
    }

    private agentEnded(id: string, reason: TurnEndReason) {
        this.agentText.delete(id);
        this.agentFrom.delete(id);
        const a = this.host.agents().find((x) => x.id === id);
        if (!a) return;
        // Said in its latest turn (not an answer of an earlier one, when this one gave none). Gone from the list: all of it is.
        const from = a.turnAfter ? a.blocks.findIndex((b) => b.id === a.turnAfter) + 1 : 0;
        const said = a.blocks.slice(from).reverse().find((b) => b.t === "text" && b.text.trim());
        const status: AgentRun["status"] = reason === "aborted" ? "stopped" : reason === "done" || reason === "max_turns" ? "done" : "failed";
        // Its last word is its report; one ending again (Claude Code saying so twice) takes the later.
        const report = (a.report === undefined || a.endedAt !== undefined) && said?.t === "text" ? said.text : undefined;
        this.patch(id, { status, endedAt: Date.now(), activity: undefined, ...(report !== undefined ? { report } : {}) });
        this.host.syncAgent(id, true);
        // Its steps are written; what's kept of them to compare against can go.
        this.host.forgetBlocks(id);
        // One that outlived its turn changed that turn's row of it (what it did, its result) since the turn ended.
        if (a.turnId !== this.host.turnId()) this.host.syncTurn(a.turnId, true);
        // A delegated task's result (its report, and why it ended) comes once it settles.
        const task = a.taskId ? this.host.agent()?.delegatedTasks.find((t) => t.id === a.taskId) : undefined;
        if (task)
            void task.settled.then(() => {
                if (!task.result) return;
                this.patch(id, { report: redact(withoutActionsNote(task.result.report)), status: task.status === "cancelled" ? "stopped" : task.status === "failed" ? "failed" : "done" });
                this.host.syncAgent(id, true);
            });
    }

    /** The running sub-agent a permission request comes from: by its tool call, or by the label it asks with. */
    asking(req: PermissionRequest): AgentRun | undefined {
        const live = this.host.agents().filter((a) => a.status === "running" || a.status === "waiting");
        if (req.callId) {
            const byCall = live.find((a) => a.blocks.some((b) => b.id === req.callId));
            if (byCall) return byCall;
        }
        return req.agentLabel ? live.find((a) => this.agentLabels.get(a.id) === req.agentLabel) : undefined;
    }

    /** Stop a delegated task by its sub-agent's id, or every one still running. Task sub-agents stop with the turn. */
    stop(agentId?: string): number {
        const agent = this.host.agent();
        if (!agent) return 0;
        // Only those still running: one that already ended keeps its own outcome.
        const running = agent.delegatedTasks.filter((t) => t.status === "running").map((t) => t.id);
        const taskId = agentId ? this.host.agents().find((x) => x.id === agentId)?.taskId : undefined;
        this.host.stoppedByUser(agentId ? (taskId && running.includes(taskId) ? [taskId] : []) : running);
        if (!agentId) return agent.stopDelegated();
        const a = this.host.agents().find((x) => x.id === agentId);
        if (!a?.taskId) throw new Error(a ? "This sub-agent stops with the turn: interrupt it (Esc) to stop it." : "No such sub-agent.");
        return agent.stopDelegated(a.taskId);
    }

    /**
     * A sub-agent whose background task went with its CLI's process (it exited, or was stopped or restarted) before
     * the CLI said the agent ended: nothing of it runs any more, so its run is over too, stopped (#461 review).
     * Its calls still open never got a result.
     */
    endAgentsGone(tasks: readonly BackgroundTaskInfo[]) {
        for (const t of tasks) {
            if (t.kind !== "agent" || t.status !== "stopped" || !(t.withProcess || t.lost) || !t.toolUseId) continue;
            const a = this.host.agents().find((x) => x.id === t.toolUseId && !x.replayed && (x.status === "running" || x.status === "waiting") && (t.endedAt === undefined || x.startedAt <= t.endedAt));
            if (!a) continue;
            for (const b of a.blocks) if (b.t === "tool" && (b.status === "running" || b.status === "streaming" || b.status === "queued" || b.status === "awaiting")) this.host.op({ op: "agent.block.patch", id: a.id, blockId: b.id, patch: { status: "error", summary: "Stopped with its process", progress: undefined } });
            this.agentEnded(a.id, "aborted");
        }
    }
}
