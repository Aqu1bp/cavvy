// What the running turn shows: the agent's events become its blocks, as text, thinking and tool calls arrive.
import { redactedReport } from "../lsp/diagnostics";
import type { RunningTurn } from "./running-turn";
import type { ToolResult, ToolState } from "../tools/types";
import { retryWords } from "../agent/retry-words";
import type { ToolCategoryId } from "./protocol/common";
import { trimInput, fileDiff } from "../git/diffs";
import { PARTIAL_SCAN, partialInput } from "../tools/partial-input";
import { runsAgent, toolBlockFromCall, resultPatch, isPrompt, type ToolMeta, type UiLog } from "./history";
import { redact } from "../util/redact";
import { assistantText, type ToolCallPart, type ModelInfo } from "../providers/types";
import type { AgentEvent, TurnEndReason } from "../agent/agent";
import { findTurn, findBlock, type SessionView } from "./timeline";
import type { Turn, Block, ToolBlock, PeerBlock, NoticeData } from "./protocol/timeline";
import type { Background } from "./background";
import type { WorktreeClaims } from "./worktree-claims";
import type { Engine } from "./engine";
import type { SessionGoal } from "./session-goal";
import type { SessionOp, SessionState } from "./protocol/session";
import type { TurnRecords } from "./turn-records";
import type { AgentRuns } from "./agent-runs";
import type { Session } from "../agent/session";
import type { SessionSuggestions } from "./session-suggestions";
import type { SessionModel } from "./session-model";
import type { SessionPlans } from "./session-plans";
import type { Transcript } from "./transcript";
import type { Workspace } from "./workspace";

/** What it needs of the runtime. */
interface TurnStreamHost {
    activity(label: string, detail?: string): void;
    backendModel(): boolean;
    readonly background: Pick<Background, "jobOf" | "noteShell" | "syncShells">;
    readonly claims: Pick<WorktreeClaims, "followCwd" | "noteMade">;
    endTurn(reason: TurnEndReason): void;
    readonly engine: Pick<Engine, "cliCommandsReported" | "plans">;
    filesChanged(): number;
    readonly goals: Pick<SessionGoal, "native">;
    readonly idleCompacting: boolean;
    readonly plans: Pick<SessionPlans, "keep">;
    readonly model?: ModelInfo;
    readonly models: Pick<SessionModel, "served" | "windowSeen">;
    notice(text: string, level?: "info" | "warn" | "error", data?: NoticeData): void;
    op(o: SessionOp, sent?: SessionOp): void;
    readonly records: Pick<TurnRecords, "compacted" | "context" | "dropStep" | "dropUnlogged" | "movePrompt" | "notePrompt" | "recordState" | "tokenTotals">;
    readonly running: Pick<RunningTurn, "compacted" | "promptMoved">;
    readonly runs: Pick<AgentRuns, "event" | "report">;
    readonly session: Pick<Session, "accountId" | "cost" | "costUnknown" | "messages">;
    setState(patch: Partial<SessionState>): void;
    readonly suggestions: Pick<SessionSuggestions, "compacted">;
    toolMeta(call: ToolCallPart): ToolMeta;
    readonly toolState: Pick<ToolState, "todos">;
    readonly transcript: Pick<Transcript, "compacted" | "currentSegment" | "keepToolImages" | "newId">;
    readonly turnId?: string;
    readonly ui: Pick<UiLog, "write">;
    readonly view: SessionView;
    worked(at: number): void;
    readonly ws: Pick<Workspace, "cwd">;
}

export class TurnStream {
    constructor(private readonly host: TurnStreamHost) {}

    openText?: string;

    /** SessionState.edits. */
    private edits = 0;

    private continuationText?: { id: string; prefix: string };

    openThinking?: string;

    /** Blocks from the model response being streamed (dropped if it's retried). */
    private responseBlocks: string[] = [];

    /** The turn each of those is in: a message steered in while the response streamed starts a turn of its own (drainedTurn). */
    private responseTurn = new Map<string, string>();

    /** Tool call id -> the turn its block is in. */
    private toolTurn = new Map<string, string>();

    /** The start of each call's arguments while they arrive, to name its file or command before they're all in (partialInput). */
    private argsSoFar = new Map<string, string>();

    /** The call whose start set the activity, and what it set it to: once it ends, its title would no longer be true. */
    private activityCall?: { id: string; label: string };

    /** A reply's text is still arriving. Not openText: a steer closes that block while the reply goes on. */
    private streaming = false;

    get replyStreaming(): boolean {
        return this.streaming;
    }

    /** What `file` does ends no reply, though it files one. */
    replyGoesOn(file: () => void) {
        const { streaming } = this;
        file();
        this.streaming = streaming;
    }

    /** Until a finished reply reads as working again (replyOver). */
    private replyTimer?: ReturnType<typeof setTimeout>;

    /** The turn a call's block is in. */
    turnOf(callId: string): string | undefined {
        return this.toolTurn.get(callId);
    }

    /** `from`'s blocks are now in `to`: what comes for them goes there, and a withdrawn message is found there. */
    moveBlocks(from: string, to: string) {
        for (const m of [this.toolTurn, this.responseTurn]) for (const [k, v] of m) if (v === from) m.set(k, to);
        for (const [k, v] of this.peerBlocks) if (v.turnId === from) this.peerBlocks.set(k, { ...v, turnId: to });
    }

    /** Nothing of a response before this turn's is dropped with it. */
    turnStarted() {
        this.responseBlocks = [];
        this.responseTurn.clear();
    }

    turnEnded() {
        this.argsSoFar.clear();
    }

    dispose() {
        clearTimeout(this.replyTimer);
    }

    /** The turn output goes to: the running one, or a new one without a prompt. */
    currentTurn(): Turn {
        const t = this.host.turnId ? findTurn(this.host.view, this.host.turnId) : undefined;
        if (t) return t;
        const last = this.host.view.turns[this.host.view.turns.length - 1];
        if (last && !last.prompt && !last.archived && !last.imported) return last;
        const turn: Turn = { id: this.host.transcript.newId(), blocks: [], status: "done", startedAt: Date.now() };
        this.host.op({ op: "turn", turn });
        return findTurn(this.host.view, turn.id)!;
    }

    private addBlock(block: Block): string {
        const turn = this.currentTurn();
        this.host.op({ op: "block", turnId: turn.id, block });
        return turn.id;
    }

    patchBlock(blockId: string, patch: Partial<Block>, turnId = this.toolTurn.get(blockId) ?? this.host.turnId) {
        if (turnId) this.host.op({ op: "block.patch", turnId, blockId, patch });
    }

    blockIn(turnId: string | undefined, id: string): Block | undefined {
        const t = turnId ? findTurn(this.host.view, turnId) : undefined;
        return t ? findBlock(t, id) : undefined;
    }

    /**
     * A reply is whole and the run may go on with nothing to show for a long while (Codex says nothing while it
     * writes a call's input): it reads as working again, not as writing, which shows no line. Held back, since
     * a turn's last reply is followed by its end at once, and the line would flash.
     */
    private replyOver() {
        this.streaming = false;
        clearTimeout(this.replyTimer);
        this.replyTimer = setTimeout(() => {
            if (!this.streaming && this.host.view.state.activity?.label === "Writing") this.host.activity("Working");
        }, REPLY_OVER_MS);
    }

    /** Ends the text or thinking block being streamed. */
    closeOpen() {
        if (this.openThinking) {
            const b = this.blockIn(this.host.turnId, this.openThinking);
            if (b?.t === "thinking" && b.startedAt) this.patchBlock(b.id, { durationMs: Date.now() - b.startedAt });
        }
        this.openText = undefined;
        this.openThinking = undefined;
    }

    onEvent(e: AgentEvent) {
        // An idle compaction isn't the user's doing: the session doesn't move up the sidebar for it.
        // Nor is a figure its CLI gives once the turn is over.
        if (!this.host.idleCompacting && e.type !== "compacts_at") this.host.worked(Date.now());
        switch (e.type) {
            case "compacts_at": return this.host.engine.plans.compactAtReported();
            case "activity": return this.onActivity(e);
            case "request_start": return this.onRequestStart(e);
            case "text": return this.onText(e);
            case "thinking": return this.onThinking(e);
            case "tool_call_start": return this.onToolCallStart(e);
            case "tool_call_delta": return this.onToolCallDelta(e);
            case "server_tool": return this.onServerTool(e);
            case "assistant": return this.onAssistant(e);
            case "tool_start": return this.onToolStart(e);
            case "tool_progress": return this.onToolProgress(e);
            case "tool_approved": return this.patchBlock(e.id, { approval: e.reason, sandboxed: e.sandboxed });
            case "tool_end": return this.onToolEnd(e);
            case "notice": return this.onNotice(e);
            case "peer_message": return this.onPeerMessage(e);
            case "peer_withdrawn": return this.onPeerWithdrawn(e);
            case "starts_over":
            case "retry": return this.onRetry(e);
            case "usage": return this.onUsage(e);
            case "compact_start": return this.onCompactStart(e);
            case "compact_end": return this.compacted(e.summary, e.idle, e.kept);
            case "limits": return this.host.engine.plans.limitsReported(e.limits, e.partial, e.full);
            case "subagent": return this.onSubagent(e);
            case "goal": return this.onGoal(e);
            case "cli_commands": return this.host.engine.cliCommandsReported(e.provider, this.host.ws.cwd, e.names);
            case "cwd": return this.host.claims.followCwd(e.cwd);
            case "turn_end": return this.onTurnEnd(e);
        }
    }

    private onActivity(e: Extract<AgentEvent, { type: "activity" }>) {
        if (e.text) this.host.activity(e.text);
        else this.host.setState({ activity: undefined });
    }

    private onRequestStart(e: Extract<AgentEvent, { type: "request_start" }>) {
        this.closeOpen();
        const previous = e.continuation ? this.currentTurn().blocks.findLast((b) => b.t === "text") : undefined;
        const prefix = e.continuation ? assistantText(this.host.session.messages) : "";
        this.continuationText = previous?.t === "text" && prefix && previous.text === prefix ? { id: previous.id, prefix } : undefined;
        this.responseBlocks = [];
        this.responseTurn.clear();
        this.host.activity("Thinking");
        this.host.records.notePrompt();
    }

    private onText(e: Extract<AgentEvent, { type: "text" }>) {
        this.streaming = true;
        if (this.continuationText) {
            this.closeOpen();
            this.openText = this.continuationText.id;
            this.host.op({ op: "append", turnId: this.host.turnId!, blockId: this.openText, field: "text", text: redact(e.text) });
            this.host.activity("Writing");
            return;
        }
        if (!this.openText) {
            this.closeOpen();
            const id = this.host.transcript.newId();
            this.responseTurn.set(id, this.addBlock({ t: "text", id, text: "" }));
            this.openText = id;
            this.responseBlocks.push(id);
            this.host.activity("Writing");
        }
        this.host.op({ op: "append", turnId: this.host.turnId ?? this.currentTurn().id, blockId: this.openText, field: "text", text: redact(e.text) });
    }

    private onThinking(e: Extract<AgentEvent, { type: "thinking" }>) {
        if (!this.openThinking) {
            this.closeOpen();
            const id = this.host.transcript.newId();
            this.responseTurn.set(id, this.addBlock({ t: "thinking", id, text: "", startedAt: Date.now() }));
            this.openThinking = id;
            this.responseBlocks.push(id);
            // Keep the continued answer after its reasoning, visible outside the work fold.
            const answer = this.continuationText && this.blockIn(this.host.turnId, this.continuationText.id);
            if (answer) {
                this.host.op({ op: "block.remove", turnId: this.host.turnId!, blockId: answer.id });
                this.host.op({ op: "block", turnId: this.host.turnId!, block: answer });
            }
            this.host.activity("Thinking");
        }
        this.host.op({ op: "append", turnId: this.host.turnId ?? this.currentTurn().id, blockId: this.openThinking, field: "text", text: redact(e.text) });
    }

    private onToolCallStart(e: Extract<AgentEvent, { type: "tool_call_start" }>) {
        this.closeOpen();
        const meta = this.host.toolMeta({ type: "tool_call", id: e.id, name: e.name, input: {} });
        const turnId = this.addBlock({ t: "tool", id: e.id, name: e.name, title: e.name, category: meta.category, status: "streaming", receiving: 0, ...(runsAgent(e.name) ? { agent: true } : {}) });
        this.toolTurn.set(e.id, turnId);
        this.responseBlocks.push(e.id);
        // Its input is still arriving: "Writing Write" read as a typo.
        this.host.activity(`Preparing ${e.name}`);
    }

    private onToolCallDelta(e: Extract<AgentEvent, { type: "tool_call_delta" }>) {
        const b = this.blockIn(this.toolTurn.get(e.id), e.id);
        if (b?.t !== "tool") return;
        const patch: Partial<ToolBlock> = { receiving: (b.receiving ?? 0) + e.partial.length };
        const so = this.argsSoFar.get(e.id) ?? "";
        if (so.length < PARTIAL_SCAN) {
            const now = so + e.partial;
            this.argsSoFar.set(e.id, now.slice(0, PARTIAL_SCAN));
            // Redacted, as a call's whole input is (trimInput): a secret in a command shows as no more of it than that.
            const input = trimInput(partialInput(now)) ?? {};
            // Said once a field has arrived whole: the row names its file (or command) from then on.
            if (Object.keys(input).length > Object.keys(b.input ?? {}).length) {
                patch.input = input;
                patch.title = this.host.toolMeta({ type: "tool_call", id: e.id, name: b.name, input }).title;
            }
        }
        this.patchBlock(e.id, patch);
    }

    private onServerTool(e: Extract<AgentEvent, { type: "server_tool" }>) {
        this.closeOpen();
        if (e.name === "web_search") {
            const id = this.host.transcript.newId();
            this.addBlock({ t: "tool", id, name: "WebSearch", title: `Web search${e.detail ? `: ${e.detail}` : ""}`, category: "network", status: "ok", summary: "Searched the web" });
        } else if (e.name === "web_search_result") {
            const turn = this.currentTurn();
            const last = [...turn.blocks].reverse().find((b) => b.t === "tool" && b.name === "WebSearch");
            if (last) this.patchBlock(last.id, { output: redact(e.detail).slice(0, 4000) }, turn.id);
        }
    }

    private onAssistant(e: Extract<AgentEvent, { type: "assistant" }>) {
        this.finishResponse(e.message);
        this.replyOver();
    }

    private onToolStart(e: Extract<AgentEvent, { type: "tool_start" }>) {
        this.argsSoFar.delete(e.call.id);
        const turnId = this.toolTurn.get(e.call.id);
        const patch: Partial<ToolBlock> = {
            title: e.title,
            category: e.tool?.category as ToolCategoryId | undefined,
            input: trimInput(e.call.input),
            status: "running",
            startedAt: Date.now(),
            receiving: undefined,
            ...this.host.background.jobOf(e.call),
        };
        if (turnId && this.blockIn(turnId, e.call.id)) this.patchBlock(e.call.id, patch, turnId);
        else {
            const b = toolBlockFromCall(e.call, this.host.toolMeta(e.call));
            this.toolTurn.set(e.call.id, this.addBlock({ ...b, ...patch } as ToolBlock));
        }
        // A sub-agent's call reads as what it's doing, not as Task(…).
        if (runsAgent(e.call.name)) this.host.activity("Agent working", String((e.call.input as { description?: unknown })?.description ?? ""));
        else this.host.activity(e.title);
        this.activityCall = { id: e.call.id, label: this.host.view.state.activity!.label };
    }

    private onToolProgress(e: Extract<AgentEvent, { type: "tool_progress" }>) {
        const turnId = this.toolTurn.get(e.id);
        if (turnId) this.host.op({ op: "append", turnId, blockId: e.id, field: "progress", text: redact(e.text) });
    }

    private onToolEnd(e: Extract<AgentEvent, { type: "tool_end" }>) {
        this.toolEnded(e.call, e.result, e.durationMs, e.title);
        // The model works out its next step: say so, not the call that just ended (as at a turn's start). A
        // call started since has the activity, and says itself.
        if (this.activityCall?.id === e.call.id) {
            if (this.host.view.state.activity?.label === this.activityCall.label) this.host.activity("Thinking");
            this.activityCall = undefined;
        }
    }

    private onNotice(e: Extract<AgentEvent, { type: "notice" }>) {
        // Its CLI compacted by itself, mid-turn: what its agent knew is already suggested went with it (compacted()).
        if (e.data?.compacted) this.host.suggestions.compacted();
        this.host.notice(e.message, e.level, e.data);
    }

    private onPeerMessage(e: Extract<AgentEvent, { type: "peer_message" }>) {
        // Shown where it joined the turn, whole and from whom; taken back if it never reached the model.
        const turn = this.currentTurn();
        this.closeOpen();
        const block: PeerBlock = { t: "peer", id: this.host.transcript.newId(), from: { id: e.from.id, title: redact(e.from.title) }, text: redact(e.text) };
        this.peerBlocks.set(e.key, { turnId: turn.id, blockId: block.id });
        this.host.op({ op: "block", turnId: turn.id, block });
    }

    private onPeerWithdrawn(e: Extract<AgentEvent, { type: "peer_withdrawn" }>) {
        const at = this.peerBlocks.get(e.key);
        this.peerBlocks.delete(e.key);
        if (!at) return;
        this.host.op({ op: "block.remove", turnId: at.turnId, blockId: at.blockId });
        // A reopen mustn't show it joined.
        this.host.records.dropStep(at.turnId, at.blockId);
    }

    private onRetry(e: Extract<AgentEvent, { type: "starts_over" | "retry" }>) {
        // The partial response is thrown away and asked for again, or stays until it is (`keep`).
        const turnId = this.host.turnId;
        if (e.type === "starts_over" || !e.keep) {
            if (this.continuationText) this.patchBlock(this.continuationText.id, { text: this.continuationText.prefix }, turnId);
            if (turnId)
                for (const id of this.responseBlocks) {
                    const from: string = this.responseTurn.get(id) ?? turnId;
                    this.host.op({ op: "block.remove", turnId: from, blockId: id });
                    // Its steps may have been let go already (a steer came after it).
                    this.host.records.dropUnlogged(from, id);
                }
            this.responseBlocks = [];
            this.responseTurn.clear();
            this.openText = this.openThinking = undefined;
        }
        if (e.type === "starts_over") this.host.setState({ activity: undefined });
        else this.host.activity(`Retrying${e.delayMs > 0 ? ` in ${Math.ceil(e.delayMs / 1000)}s` : ""} · Stop to cancel`, `${retryWords(e.reason).slice(0, 160)} (attempt ${e.attempt})`);
    }

    private onUsage(e: Extract<AgentEvent, { type: "usage" }>) {
        this.host.models.served(e.usage.resolvedModel);
        this.host.models.windowSeen();
        this.host.setState({ contextTokens: e.contextTokens, cost: this.host.session.cost, costUnknown: this.host.session.costUnknown, ...this.host.records.tokenTotals() });
        if (e.contextTokens) this.host.records.context(e.contextTokens);
    }

    private onCompactStart(e: Extract<AgentEvent, { type: "compact_start" }>) {
        if (!e.idle) this.host.activity("Compacting conversation");
    }

    private onSubagent(e: Extract<AgentEvent, { type: "subagent" }>) {
        // A sub-agent on an agent CLI reports the same account's limits.
        if (e.event.type === "limits") this.host.engine.plans.limitsReported(e.event.limits, e.event.partial, e.event.full);
        else this.host.runs.event(e.parentId, e.label, e.event);
    }

    private onGoal(e: Extract<AgentEvent, { type: "goal" }>) {
        // Not from a CLI the session has switched away from (its goal paused there as the switch went through).
        if (e.goal && e.goal.provider !== this.host.model?.provider) return;
        this.host.goals.native.reported(e.goal);
    }

    private onTurnEnd(e: Extract<AgentEvent, { type: "turn_end" }>) {
        this.closeOpen();
        this.host.endTurn(e.reason);
    }

    /** The finished model response: its text is the redacted copy the session stored. */
    private finishResponse(msg: { content: { type: string; text?: string }[]; stopReason?: string }) {
        this.closeOpen();
        const turnId = this.host.turnId;
        if (!turnId) return;
        // Redacted as each streamed piece was: an agent CLI's message isn't (a secret variable it printed, say).
        let texts = msg.content.filter((p) => p.type === "text").map((p) => redact(p.text ?? ""));
        if (this.continuationText) {
            this.patchBlock(this.continuationText.id, { text: this.continuationText.prefix + texts.join("") }, turnId);
            texts = [];
            this.continuationText = undefined;
        }
        // Each where it was streamed: the turn before one a message steered in meanwhile started (its words are that turn's).
        const at = (id: string) => this.responseTurn.get(id) ?? turnId;
        let streamed = this.responseBlocks.map((id) => this.blockIn(at(id), id)).filter((b): b is Block => b?.t === "text");
        const cutOffText = msg.stopReason === "max_tokens" && !msg.content.some((p) => p.type === "tool_call");
        if (cutOffText && texts.length) {
            texts = [texts.join("")];
            // Keep an answer that may continue in one Markdown block, after its reasoning.
            const first = streamed[0];
            for (const b of streamed) this.host.op({ op: "block.remove", turnId: at(b.id), blockId: b.id });
            if (first) this.host.op({ op: "block", turnId: at(first.id), block: first });
            streamed = first ? [first] : [];
        }
        streamed.forEach((b, i) => {
            const text = i === streamed.length - 1 ? texts.slice(i).join("") : texts[i];
            if (text === undefined || !text || (!text.trim() && !cutOffText)) this.host.op({ op: "block.remove", turnId: at(b.id), blockId: b.id });
            else if (b.t === "text" && b.text !== text) this.patchBlock(b.id, { text }, at(b.id));
        });
        // Text the provider didn't stream (some send it all at the end).
        if (!streamed.length) for (const t of texts) if (t.trim() || (t && cutOffText)) this.addBlock({ t: "text", id: this.host.transcript.newId(), text: t });
        for (const id of this.responseBlocks) {
            const b = this.blockIn(at(id), id);
            if (b?.t === "thinking" && !b.text.trim()) this.host.op({ op: "block.remove", turnId: at(id), blockId: id });
        }
        this.responseBlocks = [];
        this.responseTurn.clear();
        // Its calls have arrived whole. Those not started yet wait their turn (a call runs after the one before it finishes), or, cut off or declined, never run.
        const notRun = msg.stopReason === "max_tokens" || msg.stopReason === "context_window_exceeded" || msg.stopReason === "refusal";
        for (const part of msg.content) {
            if (part.type !== "tool_call") continue;
            const call = part as unknown as ToolCallPart;
            this.argsSoFar.delete(call.id);
            const at = this.toolTurn.get(call.id);
            const b = this.blockIn(at, call.id);
            if (b?.t !== "tool" || b.status !== "streaming") continue;
            if (notRun) this.patchBlock(call.id, { status: "error", summary: "Not run", receiving: undefined }, at);
            else this.patchBlock(call.id, { status: "queued", title: this.host.toolMeta(call).title, input: trimInput(call.input), receiving: undefined, ...this.host.background.jobOf(call) }, at);
        }
    }

    toolEnded(call: ToolCallPart, result: ToolResult, durationMs: number, title?: string) {
        const turnId = this.toolTurn.get(call.id);
        if (!turnId || !this.blockIn(turnId, call.id)) {
            const b = toolBlockFromCall(call, this.host.toolMeta(call));
            this.toolTurn.set(call.id, this.addBlock(b));
        }
        this.host.plans.keep(call);
        const d = result.display;
        const shown = d?.body !== undefined ? d.body : result.content;
        const patch: Partial<ToolBlock> = { ...resultPatch(redact(shown || (result.isError ? result.content : "")), result.isError, runsAgent(call.name)), durationMs, progress: undefined };
        // What it did was only known at its end (a backend's web search): its title and input say so now.
        if (title) Object.assign(patch, { title, input: trimInput(call.input) });
        if (/^The user declined/.test(result.content)) patch.status = "denied";
        if (d?.summary) patch.summary = d.summary;
        if (result.images?.length) {
            patch.images = result.images.length;
            const keys = this.host.transcript.keepToolImages(result.images);
            if (keys.length) patch.imageKeys = keys;
        }
        // A new file (Write says "Wrote", an Edit with an empty old_string "Created"): no "before" side.
        if (d?.diff) patch.diff = fileDiff(d.diff.path, d.diff.before === "" && /^(Created|Wrote)\b/.test(d.summary ?? "") ? null : d.diff.before, d.diff.after);
        if (d?.diagnostics) patch.diagnostics = redactedReport(d.diagnostics);
        if (d?.answers) patch.answers = d.answers;
        this.patchBlock(call.id, patch, this.toolTurn.get(call.id));
        this.host.background.noteShell(call, d?.summary);
        const b = this.blockIn(this.toolTurn.get(call.id), call.id) as ToolBlock | undefined;
        this.host.claims.noteMade(call, result, durationMs, b);
        this.host.ui.write({ t: "tool", id: call.id, summary: patch.summary, diff: patch.diff, diagnostics: patch.diagnostics, answers: patch.answers, durationMs, approval: b?.approval, sandboxed: b?.sandboxed, images: patch.images, imageKeys: patch.imageKeys, job: b?.job, at: Date.now() });
        if (call.name === "TodoWrite") this.host.setState({ todos: this.host.toolState.todos.map((t) => ({ ...t })) });
        this.host.runs.report(call, result);
        if (patch.diff || b?.category === "edit") this.host.setState({ filesChanged: this.host.filesChanged(), edits: ++this.edits });
        this.host.background.syncShells();
    }

    private compacted(summary: string, idle?: boolean, kept?: boolean) {
        const current = this.host.turnId;
        // What its agent was told is already suggested, and the calls that made its own, went with what was compacted.
        this.host.suggestions.compacted();
        // Claude Code or Codex compacting its own context leaves this session's history as it is.
        if (!this.host.backendModel()) {
            this.host.transcript.compacted();
            this.host.running.compacted();
            // The running turn's prompt went on after the summary (not a reminder the compaction kept): it's there now.
            const moved = kept && current && this.host.session.messages[1] && isPrompt(this.host.session.messages[1]) ? 1 : undefined;
            // Everything before is out of the model's context now (and out of /rewind's reach).
            for (const t of this.host.view.turns) {
                if (t.id === current) {
                    if (moved !== undefined) this.movePrompt(t, moved);
                    else if (t.prompt?.index !== undefined) this.host.op({ op: "turn.patch", turnId: t.id, patch: { prompt: { ...t.prompt, index: undefined } } });
                    continue;
                }
                if (!t.archived) this.host.op({ op: "turn.patch", turnId: t.id, patch: { archived: true, prompt: t.prompt ? { ...t.prompt, index: undefined } : undefined } });
            }
        }
        if (current) this.addBlock({ t: "compact", id: this.host.transcript.newId(), summary: redact(summary), auto: true });
        else {
            // A backend-only marker has no place in the unchanged transcript;
            // giving it this segment's position would intercept earlier search hits.
            const turn: Turn = { id: this.host.transcript.newId(), blocks: [{ t: "compact", id: this.host.transcript.newId(), summary: redact(summary), auto: false, ...(idle ? { idle: true } : {}) }], status: "done", startedAt: Date.now(), ...(!this.host.backendModel() ? { pos: { seg: this.host.transcript.currentSegment, index: -1 } } : {}) };
            this.host.op({ op: "turn", turn });
        }
        this.host.setState({ contextTokens: 0 });
        this.host.records.compacted();
        this.host.records.recordState();
    }

    /**
     * The running turn's prompt, kept by a compaction, is at `index` of the new
     * segment: its turn, the log's record of it, and its attachments are found
     * there, and it can be rewound to as before (replay shows it there, once).
     */
    private movePrompt(t: Turn, index: number) {
        const pos = { seg: this.host.transcript.currentSegment, index };
        this.host.op({ op: "turn.patch", turnId: t.id, patch: { pos, ...(t.prompt?.index !== undefined ? { prompt: { ...t.prompt, index } } : {}) } });
        this.host.running.promptMoved(pos);
        this.host.records.movePrompt(pos);
    }

    /** Where each message from another session that joined a turn is shown (by its key), so it can be taken back. */
    private peerBlocks = new Map<string, { turnId: string; blockId: string }>();
}

/** How long after a reply a run still going reads as "Working" (SessionRuntime.replyOver). */
const REPLY_OVER_MS = 1000;
