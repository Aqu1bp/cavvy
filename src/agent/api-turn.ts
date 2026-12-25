// One turn on an API model: asked, its calls run and their results sent back, until it's done, stopped or can't go on.
import { assistantText, modelRef, textOf, toolCallsOf, type AssistantMessage, type Message, type ToolCallPart, type ToolResultPart, type UserContent, type AttachedPart, type ChatRequest, type ModelInfo } from "../providers/types";
import { hasImages } from "../providers/images";
import { redact } from "../util/redact";
import type { AgentHooks } from "./agent-hooks";
import type { TurnEndReason, AgentEvent, AgentOptions, SteerTransaction } from "./agent";
import { estimateTokens } from "./compact";
import { STEERING } from "./history-digest";
import { isAbort, isContextOverflow, isImageRejection } from "./request-errors";
import { joinSteered, reminder, type PeerNote } from "./turn-notes";
import type { ToolCalls } from "./tool-calls";
import type { ContextUse } from "./context-use";
import type { NoticeData } from "../server/protocol/timeline";
import type { Session } from "./session";
import type { SubAgents } from "./sub-agents";
import type { Wake } from "./wakes";

/** After the results of tools a turn was stopped in. */
const TOOL_INTERRUPT = "[Request interrupted by user for tool use]";

/** What it needs of the agent. */
export interface ApiTurnHost {
    callModel(signal: AbortSignal, extra?: Partial<ChatRequest>, messages?: Message[]): Promise<AssistantMessage>;
    readonly calls: Pick<ToolCalls, "executeTools" | "lateDiagnostics">;
    checkpoint(prompt: string, snapshotOnly?: boolean, record?: (checkpoint: number | undefined) => void): Promise<number | undefined>;
    readonly context: Pick<ContextUse, "autoCompactBlocked" | "compact" | "noteCache" | "recordUsage" | "shouldAutoCompact">;
    readonly cutOff: boolean;
    drainSteering(signal: AbortSignal, record?: () => void, live?: () => boolean, defer?: boolean, id?: number): Promise<{ texts: string[]; context: string[]; attachments: AttachedPart[]; transaction?: SteerTransaction }>;
    emit(e: AgentEvent): void;
    endNotice(level: "warn" | "error", message: string, data?: NoticeData): void;
    readonly hooks: Pick<AgentHooks, "hookStop" | "run" | "settings" | "stoppedByHook" | "takeToolContext" | "tellWithResults">;
    interrupted(_duringTools: boolean): TurnEndReason;
    forgetRefusal(): void;
    imagesStayOut(): void;
    lastAssistantText(): string;
    leaveImagesOut(model: string, messages: Message[]): void;
    readonly model: ModelInfo;
    readonly o: Pick<AgentOptions, "isSubagent" | "maxTurns" | "subagent">;
    readonly sentAt: number;
    readonly session: Session;
    readonly subagents: Pick<SubAgents, "delegations" | "noteRunningTasks" | "takeTaskResults">;
    takeWakes(save: boolean): { text: string; wakes: Wake[]; peers?: PeerNote[] } | undefined;
}

/** What a step leaves to do: ask the model again, or how the turn ended. */
type Next = "again" | TurnEndReason;

export class ApiTurn {
    private readonly settings: ReturnType<AgentHooks["settings"]>;
    private readonly maxTurns: number;
    private rounds = 0;
    private maxTokenStrikes = 0;
    private maxTokenContinuations = 0;
    private pauses = 0;
    private stopHookRounds = 0;
    private imagesRejected = false;
    /** Compactions since the model last answered: the first keeps a message waiting for that answer out of the summary; after two, this turn stops compacting. */
    private compactions = 0;
    /** A compaction didn't shrink the history: compacting again won't help until the model has added to it. */
    private unshrinkable = false;
    /** The model has said or done something this turn. */
    private answered = false;

    constructor(private readonly host: ApiTurnHost, private readonly signal: AbortSignal) {
        this.settings = host.hooks.settings();
        this.maxTurns = host.o.maxTurns ?? Infinity;
    }

    async run(): Promise<TurnEndReason> {
        while (true) {
            if (this.signal.aborted) return this.host.interrupted(false);
            if (++this.rounds > this.maxTurns) {
                this.host.endNotice("warn", `Stopped after ${this.maxTurns} model turn${this.maxTurns === 1 ? "" : "s"} (max turns).`);
                return this.end("max_turns");
            }
            const next = await this.round();
            if (next !== "again") return next;
        }
    }

    private end(reason: TurnEndReason): TurnEndReason {
        this.host.emit({ type: "turn_end", reason });
        return reason;
    }

    /** One request and what comes of its answer. */
    private async round(): Promise<Next> {
        if (await this.stoppedMakingRoom()) return this.host.interrupted(false);
        let msg: AssistantMessage;
        try {
            msg = await this.host.callModel(this.signal);
        } catch (e) {
            return this.requestFailed(e);
        }
        // A provider that returns (rather than throws) after an abort hands
        // back a cut-off response; drop it like any other partial response.
        if (this.signal.aborted) return this.host.interrupted(false);
        msg = this.take(msg);

        const calls = toolCallsOf(msg);
        if (calls.length || textOf(msg).trim()) this.answered = true;
        if (msg.stopReason === "context_window_exceeded") return this.outOfContext(calls);
        if (msg.stopReason === "pause_turn" && !calls.length && this.pauses++ < 5) return "again";
        if (calls.length && (msg.stopReason === "max_tokens" || msg.stopReason === "refusal")) return this.refuseCalls(calls, msg.stopReason);
        if (!calls.length) return this.finished(msg);
        this.maxTokenStrikes = 0;
        return this.runCalls(calls);
    }

    /** Compacts before a request when the context is nearly full. True when the user stopped it. */
    private async stoppedMakingRoom(): Promise<boolean> {
        // A PreCompact hook that refused once this turn isn't asked again on every request.
        if (this.host.context.autoCompactBlocked || this.unshrinkable || this.compactions || !this.host.context.shouldAutoCompact()) return false;
        try {
            await this.compact();
        } catch (e) {
            // Stopped while compacting: an interrupt like any other, not an unexpected error.
            if (isAbort(e, this.signal)) return true;
            this.host.emit({ type: "notice", level: "warn", message: `Auto-compact failed: ${(e as Error).message}` });
        }
        return false;
    }

    /** Compacts in this turn: true when that shrank the history, or kept a message the next one can fold in. */
    private async compact(): Promise<boolean> {
        const { session } = this.host;
        // The history alone, estimated the same way on both sides: the system prompt and tools don't change.
        const before = estimateTokens(session.messages);
        if (!(await this.host.context.compact({ auto: true, signal: this.signal, continuing: true, keepLast: this.compactions === 0 }))) return false;
        this.compactions++;
        if (estimateTokens(session.messages) < before) return true;
        // A message kept after the summary may be what's too big.
        const last = session.lastMessage;
        if (last?.role === "user" && last.meta?.kind !== "summary") return true;
        this.unshrinkable = true;
        return false;
    }

    /**
     * Compacts because the context is full, as often as the model answers in between, and once more straight after a
     * compaction (which folds in the message the first kept); never again after one that didn't shrink the history.
     * Undefined when that doesn't help.
     */
    private async compactAndRetry(message: string): Promise<Next | undefined> {
        if (this.unshrinkable || this.compactions >= 2) return undefined;
        this.host.emit({ type: "notice", level: "warn", message });
        try {
            if (await this.compact()) return "again";
        } catch (e) {
            if (isAbort(e, this.signal)) return this.host.interrupted(false);
        }
        return undefined;
    }

    private async requestFailed(e: unknown): Promise<Next> {
        const { host } = this;
        if (isAbort(e, this.signal)) return host.interrupted(false);
        const next = isContextOverflow(e) ? await this.compactAndRetry("The conversation exceeded the model's context window; compacting and retrying.") : undefined;
        if (next) return next;
        // Refused for its images: once, they're left out and it's sent again. Answered, they stay out for this model (every later turn would be refused too).
        const model = modelRef(host.model);
        const carrying = isImageRejection(e) && !this.imagesRejected ? host.session.messages.filter((m) => hasImages(m) && !(m.role === "user" && m.meta?.imagesRefused?.includes(model))) : [];
        if (carrying.length) {
            this.imagesRejected = true;
            host.leaveImagesOut(model, carrying);
            host.emit({ type: "notice", level: "warn", message: `The provider refused the conversation's images (${redact((e as Error).message)}); sending it again without them.` });
            return "again";
        }
        host.forgetRefusal();
        host.endNotice("error", redact((e as Error).message || String(e)));
        return this.end("error");
    }

    /** An answer, kept and shown. Returns the redacted copy: it's what gets shown and what tools run with. */
    private take(answer: AssistantMessage): AssistantMessage {
        const { host } = this;
        if (answer.stopReason !== "context_window_exceeded") {
            this.compactions = 0;
            this.unshrinkable = false;
        }
        // Answered without the images it refused: they stay out for this model.
        host.imagesStayOut();
        const msg = host.session.push(answer);
        host.emit({ type: "assistant", message: msg, answer: assistantText(host.session.messages) });
        if (msg.usage) {
            host.context.recordUsage(msg.usage);
            host.context.noteCache(msg.usage, host.sentAt);
        }
        return msg;
    }

    /** Answers calls that aren't run: the transcript needs a result for each. */
    private closeCalls(calls: ToolCallPart[], why: string) {
        this.host.session.push({
            role: "user",
            content: calls.map((c) => ({ type: "tool_result", toolCallId: c.id, toolName: c.name, content: why, isError: true })),
            meta: { kind: "tool_results" },
        });
    }

    private async outOfContext(calls: ToolCallPart[]): Promise<Next> {
        // A context-limited tool call may be incomplete. Close it without running it,
        // so both the compaction request and a later user turn have a valid transcript.
        if (calls.length) this.closeCalls(calls, "The model reached its context window, so this possibly incomplete tool call was not run.");
        const next = await this.compactAndRetry("The conversation reached the model's context window; compacting and retrying.");
        if (next) return next;
        this.host.endNotice("error", "The model reached its context window. Compact the conversation or start a new session to continue.");
        return this.end("error");
    }

    /** Inputs may be truncated (max_tokens) or the turn was declined: never run them. */
    private refuseCalls(calls: ToolCallPart[], stopped: "max_tokens" | "refusal"): Next {
        const { host } = this;
        this.closeCalls(calls, stopped === "max_tokens"
            ? "Your response hit the output token limit, so this tool call may be incomplete and was not run. Retry it in smaller pieces (for large files, write a skeleton first and add the rest with Edit)."
            : "This tool call was not run because the response was declined.");
        if (stopped === "refusal") {
            host.endNotice("warn", "The model declined to continue this request.");
            return this.end("done");
        }
        if (++this.maxTokenStrikes >= 3) {
            host.endNotice("error", "The model kept hitting the output token limit. Try raising maxOutputTokens or asking for smaller steps.");
            return this.end("error");
        }
        host.emit({ type: "notice", level: "warn", message: "Response hit the output token limit; asking the model to retry in smaller steps." });
        return "again";
    }

    /** It answered without a call: the turn is over, unless something came for it meanwhile or a hook keeps it going. */
    private async finished(msg: AssistantMessage): Promise<Next> {
        const { host } = this;
        if (msg.stopReason === "max_tokens" && this.maxTokenContinuations < 3) {
            this.maxTokenContinuations++;
            // Keep the partial response intact, including provider reasoning state.
            // A user reminder permits continuation without an assistant prefill.
            host.session.push({
                role: "user",
                content: [reminder("Your response hit the output token limit. Continue from where you stopped without repeating what you already wrote. If you have not answered yet, continue with your answer.")],
                meta: { kind: "continuation" },
            });
            return "again";
        }
        if (msg.stopReason === "max_tokens") host.endNotice("warn", "Response was cut off at the output token limit.");
        else if (msg.stopReason === "refusal") host.endNotice("warn", "The model declined this request.");
        // Nothing at all came back this turn: say so rather than end it blank.
        else if (!this.answered && !textOf(msg).trim()) host.endNotice("warn", `${host.model.name ?? host.model.id} sent back an empty response${msg.stopReason === "end_turn" ? "" : ` (stop reason: ${msg.stopReason})`}. Try again, or another model.`);

        const next = (await this.takeNews()) ?? (await this.keptGoing());
        if (next) return next;
        host.subagents.noteRunningTasks();
        return this.end("done");
    }

    /** What came while the model was answering: the user's messages, then events. */
    private async takeNews(): Promise<Next | undefined> {
        const { host } = this;
        // Messages typed while the model was answering: deliver them now.
        host.subagents.delegations?.messagesRead();
        const steer = await host.drainSteering(this.signal);
        const queued = steer.texts;
        // Stopped while their hooks ran: they stay queued.
        if (this.signal.aborted && !queued.length) return host.interrupted(false);
        if (queued.length) {
            await host.checkpoint(joinSteered(queued, "\n"), false, (checkpoint) => {
                host.session.push({ role: "user", content: [{ type: "text", text: joinSteered(queued, "\n\n") }, ...steer.attachments, ...steer.context.map(reminder)], meta: { kind: "prompt", display: joinSteered(queued, "\n"), checkpoint } });
            });
            return host.cutOff ? "aborted" : "again";
        }
        // Events (a watched PR, a monitor) that came in during the last request: answer them in this turn.
        const woke = host.takeWakes(true);
        if (!woke) return undefined;
        host.session.push({ role: "user", content: [reminder(woke.text)], meta: { kind: "reminder", ...(woke.peers ? { peers: woke.peers } : {}) } });
        host.session.reportsStored();
        return "again";
    }

    /** Stop hooks (SubagentStop, for a sub-agent): one can ask for more, three times. */
    private async keptGoing(): Promise<Next | undefined> {
        const { host } = this;
        const stopEvent = host.o.isSubagent ? "SubagentStop" : "Stop";
        if (!this.settings.hooks?.[stopEvent]?.length || this.stopHookRounds >= 3) return undefined;
        const sub = host.o.subagent;
        const last = host.lastAssistantText();
        const h = await host.hooks.run(stopEvent, { ...(sub ? { description: sub.description } : {}), stop_hook_active: this.stopHookRounds > 0, last_assistant_message: last, last_message: last }, this.signal);
        if (host.hooks.hookStop) return host.hooks.stoppedByHook();
        if (!h?.blocked) return undefined;
        this.stopHookRounds++;
        host.session.push({ role: "user", content: [reminder(`A ${stopEvent} hook asked you to keep going:\n${h.blocked}`)], meta: { kind: "reminder" } });
        return "again";
    }

    /** PostToolBatch hooks: why one stops the turn, if one does. */
    private async batchBlocked(calls: ToolCallPart[], results: ToolResultPart[]): Promise<string | undefined> {
        if (this.signal.aborted || !this.settings.hooks?.PostToolBatch?.length) return undefined;
        const tool_calls = calls.map((c) => {
            const r = results.find((x) => x.toolCallId === c.id);
            return { tool_name: c.name, tool_input: c.input, tool_use_id: c.id, tool_response: r ? { content: r.content.slice(0, 20_000), is_error: Boolean(r.isError) } : undefined };
        });
        const h = await this.host.hooks.run("PostToolBatch", { tool_calls }, this.signal);
        if (h?.additionalContext) this.host.hooks.tellWithResults(`Context from a PostToolBatch hook:\n${h.additionalContext}`);
        return h?.blocked;
    }

    /** Runs its calls and stores their results, with what else goes to the model with them. */
    private async runCalls(calls: ToolCallPart[]): Promise<Next> {
        const { host, signal } = this;
        const { results, denied } = await host.calls.executeTools(calls, signal);
        const batchBlocked = await this.batchBlocked(calls, results);
        const extra: UserContent[] = [...host.hooks.takeToolContext().map(reminder), ...host.subagents.takeTaskResults()];
        const late = host.calls.lateDiagnostics();
        if (late) extra.push(late);
        let recorded = false;
        /** Messages from other sessions that joined with these results: kept with them, so the transcript shows them again. */
        let joined: PeerNote[] | undefined;
        const record = (checkpoint?: number) => {
            host.session.push({ role: "user", content: [...results, ...extra], meta: { kind: "tool_results", ...(checkpoint !== undefined ? { checkpoint } : {}), ...(joined ? { peers: joined } : {}) } });
            host.session.reportsStored();
            recorded = true;
        };
        if (!signal.aborted) {
            // Not into a round that ends the turn (the user denied a call, a hook stopped it or blocked the batch): the wake
            // would go unanswered, shown as taken. It waits for the next turn instead. Taken before the steer: its line
            // goes with these results, in the turn before the steer's (where a reopened session puts it).
            const woke = denied || host.hooks.hookStop || batchBlocked ? undefined : host.takeWakes(true);
            host.subagents.delegations?.messagesRead();
            const steer = await host.drainSteering(signal);
            const queued = steer.texts;
            if (queued.length) extra.push({ type: "text", text: `${STEERING}${joinSteered(queued, "\n\n")}` }, ...steer.attachments, ...steer.context.map(reminder));
            if (woke) {
                extra.push(reminder(woke.text));
                joined = woke.peers;
            }
            // Steering's checkpoint records the results: everything to go with them is in by then.
            if (queued.length) await host.checkpoint(joinSteered(queued, "\n"), true, record);
        }
        if (host.cutOff) return "aborted";
        // Steering saved the completed results before its capture: an interrupt is a new message.
        if (signal.aborted && recorded) return host.interrupted(false);
        if (signal.aborted) extra.push({ type: "text", text: TOOL_INTERRUPT });
        if (!recorded) record();
        if (signal.aborted) return this.end("aborted");
        if (host.hooks.hookStop) return host.hooks.stoppedByHook();
        if (batchBlocked) {
            host.endNotice("warn", `Stopped by a PostToolBatch hook: ${batchBlocked}`);
            return this.end("blocked");
        }
        return denied ? this.end("denied") : "again";
    }
}
