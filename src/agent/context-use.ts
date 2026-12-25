// How full the conversation is, what its prompt cache still holds, and when and how it's compacted.
import { sessionStartHooks } from "./session-hooks";
import { isAbort, isContextOverflow, isImageRejection } from "./request-errors";
import { cavvyCompactAt, outputReserve } from "../backends/compact-at";
import { withContext } from "./side-chat";
import { estimateTokens, compactRequestMessage, compactTranscriptText, transcriptCompactRequest, summaryMessage } from "./compact";
import { agentCli } from "../backends/defs";
import { isAgentBackend } from "../backends/types";
import { getProvider } from "../providers/registry";
import { cacheTtl, idleCompactPlan, type IdleCompactPlan, type CacheWindow } from "./idle-compact";
import { modelRef, textOf, type ChatRequest, type Message, type Usage, type AssistantMessage, type ModelInfo, type ProviderClient } from "../providers/types";
import { costOf, promptTokens } from "../providers/pricing";
import type { AgentEvent, AgentOptions, TurnEndReason } from "./agent";
import type { AskedNotes } from "./asked-notes";
import type { BackendRunner } from "./backend-runner";
import type { AgentHooks } from "./agent-hooks";
import type { Session } from "./session";
import type { Tool, ToolState } from "../tools/types";
import type { SubAgents } from "./sub-agents";

/** What it needs of the agent. */
export interface ContextUseHost {
    readonly asked: Pick<AskedNotes, "holdingAsked">;
    readonly backend: Pick<BackendRunner, "compactBackend">;
    readonly client: ProviderClient;
    emit(e: AgentEvent): void;
    readonly hooks: Pick<AgentHooks, "run" | "services">;
    readonly lastEnd?: TurnEndReason;
    readonly model: ModelInfo;
    readonly o: Pick<AgentOptions, "context" | "isSubagent" | "settings">;
    request(messages: Message[], signal: AbortSignal, extra?: Partial<ChatRequest>): ChatRequest;
    readonly running: boolean;
    sendable(messages: Message[]): Promise<Message[]>;
    readonly session: Session;
    readonly state: ToolState;
    noteStop(unanswered: boolean): void;
    readonly subagents: Pick<SubAgents, "delegations">;
    systemPrompt(): string;
    readonly tools: Tool<any>[];
    withRetries(signal: AbortSignal, send: () => Promise<AssistantMessage>): Promise<AssistantMessage>;
}

export class ContextUse {
    constructor(private readonly host: ContextUseHost) {}

    /** A PreCompact hook refused automatic compaction this turn. */
    autoCompactBlocked = false;

    /** Prompt tokens of the most recent request (context usage). */
    contextTokens = 0;

    lastUsageTotal = 0;

    /** The prompt cache of the conversation's last request (idle compaction keeps it from going to waste). */
    cache?: CacheWindow;

    /** An idle compaction was tried on this cache: failed or cancelled, it isn't tried again until the next request. */
    idleTried = false;

    /** A request of the conversation's own went. */
    requested() {
        this.idleTried = false;
    }

    /** What its CLI says is in it now. False: as it was. */
    reported(tokens: number): boolean {
        if (!tokens || tokens === this.contextTokens) return false;
        this.contextTokens = tokens;
        return true;
    }

    /** A CLI's turn is over: what it used, and the cache its last request (`at`) left. */
    turnUsed(usage: Usage, at: number, tokens?: number) {
        if (tokens) this.contextTokens = tokens;
        this.noteCache(usage, at);
        this.lastUsageTotal = this.host.session.messageCount;
    }

    /** Its CLI compacted it. */
    emptied() {
        this.contextTokens = 0;
        this.cacheGone();
    }

    /** Another model's or account's cache: the next request reads the history afresh. */
    cacheGone() {
        this.cache = undefined;
    }

    recordUsage(usage: Usage) {
        const cost = costOf(usage, this.host.model);
        this.host.session.recordUsage(modelRef(this.host.model), usage, cost.usd, cost.unknown);
        this.contextTokens = promptTokens(usage) + usage.outputTokens;
        this.lastUsageTotal = this.host.session.messageCount;
        this.host.emit({ type: "usage", usage, cost, contextTokens: this.contextTokens });
    }

    /**
     * What a response says of the prompt cache: the history it sent is cached
     * from `at` for the provider's TTL (Anthropic's default five minutes, or
     * the hour Claude Code asks for on a subscription).
     */
    noteCache(usage: Usage, at: number) {
        const ttlMs = cacheTtl(usage, getProvider(this.host.model.provider)?.kind === "anthropic", this.cache?.ttlMs);
        this.cache = ttlMs ? { at, ttlMs } : undefined;
    }

    /**
     * When this conversation, left idle, should compact (src/agent/idle-compact.ts),
     * or null: a sub-agent, a turn that didn't finish, delegated tasks still
     * running (their results go with the next message), a context too small or
     * a cache too short-lived for it to pay.
     */
    idleCompactPlan(now = Date.now()): IdleCompactPlan | null {
        if (this.host.o.isSubagent || this.host.running || this.host.lastEnd !== "done") return null;
        if (this.host.subagents.delegations?.running().length) return null;
        if (this.idleTried) return null;
        if (isAgentBackend(this.host.client) && agentCli(this.host.model.provider)?.caps.compact !== "native") return null;
        return idleCompactPlan({ settings: this.host.o.settings(), cache: this.cache, contextTokens: this.contextTokens, now });
    }

    /** Estimated tokens in the next request. */
    estimatedContext(): number {
        const since = this.host.session.messagesSince(this.lastUsageTotal);
        if (!this.contextTokens) return estimateTokens(withContext(this.host.o.context?.(), this.host.session.messages)) + Math.ceil(this.host.systemPrompt().length / 3.5) + this.host.tools.length * 300;
        return this.contextTokens + estimateTokens(since);
    }

    shouldAutoCompact(): boolean {
        const s = this.host.o.settings();
        if (s.autoCompact === false) return false;
        // Keep a cut-off answer verbatim until it finishes; real overflows still compact reactively.
        const last = this.host.session.lastMessage;
        if (last?.role === "user" && last.meta?.kind === "continuation") return false;
        // Agent backends manage their own context.
        if (isAgentBackend(this.host.client)) return false;
        const window = this.host.model.contextWindow;
        if (!window) return false;
        return this.host.session.messageCount > 4 && this.estimatedContext() > cavvyCompactAt(window, this.host.model.maxOutput, s.autoCompactThreshold);
    }

    /** Room for the answer below the window (compact-at.ts). */
    outputReserve(window: number): number {
        return outputReserve(window, this.host.model.maxOutput);
    }

    /**
     * Summarize the history and replace it. Returns false if there was nothing to do.
     * `keepLast`: a user message still waiting for its answer (a turn's prompt, with its
     * attachments) isn't summarized: it stays after the summary as it is.
     */
    compact(opts: { auto: boolean; signal: AbortSignal; instructions?: string; continuing?: boolean; idle?: boolean; keepLast?: boolean }): Promise<boolean> {
        // It replaces the history it started from: what's asked meanwhile is written after it.
        return this.host.asked.holdingAsked(() => this.compactNow(opts));
    }

    private async compactNow(opts: Parameters<ContextUse["compact"]>[0]): Promise<boolean> {
        // Until a request of the conversation's own: usage a cancelled backend compaction reports doesn't count.
        if (opts.idle) this.idleTried = true;
        this.host.noteStop(false);
        if (isAgentBackend(this.host.client)) return this.host.backend.compactBackend(this.host.client, opts);
        let history = this.host.session.messages;
        const last = history.at(-1);
        const kept = opts.keepLast && history.length > 2 && last?.role === "user" && last.meta?.kind !== "continuation" && !last.content.some((p) => p.type === "tool_result") ? last : undefined;
        if (kept) history = history.slice(0, -1);
        if (history.length < 2) return false;
        if (!(await this.preCompact(opts))) return false;
        this.host.emit({ type: "compact_start", auto: opts.auto, ...(opts.idle ? { idle: true } : {}) });
        const req = await this.host.sendable([...history, compactRequestMessage(opts.instructions)]);
        // Each summary request (the transcript fallback's too) is retried like a turn's, and its spend recorded.
        // An idle compaction is worth it only before the cache expires, so it gets one try.
        const send = async (r: ChatRequest) => {
            const res = await (opts.idle ? this.host.client.stream(r, () => {}) : this.host.withRetries(opts.signal, () => this.host.client.stream(r, () => {})));
            opts.signal.throwIfAborted();
            if (res.usage) {
                const cost = costOf(res.usage, this.host.model);
                this.host.session.recordUsage(modelRef(this.host.model), res.usage, cost.usd, cost.unknown);
                this.host.emit({ type: "usage", usage: res.usage, cost, contextTokens: this.contextTokens });
            }
            return res;
        };
        const window = this.host.model.contextWindow;
        // A small window keeps room for the history beside the summary.
        const maxOut = window ? Math.min(16_000, Math.floor(window / 4)) : 16_000;
        let summary = "";
        try {
            // Same system prompt and tools as the session, so the cached prefix is reused.
            // Reserve the output budget for the summary instead of manual thinking.
            const res = await send(this.host.request(req, opts.signal, { maxTokens: maxOut, noThinking: true }));
            summary = res.stopReason === "context_window_exceeded" ? "" : textOf(res);
        } catch (e) {
            if (isAbort(e, opts.signal)) throw e;
            // Refused for its images too: the text transcript below has none.
            if (!isContextOverflow(e) && !isImageRejection(e)) throw e;
        }
        if (!summary.trim()) {
            // Too long even to summarize, or the model only called tools:
            // summarize a condensed text transcript instead, without tools.
            // ~2.5 characters per token leaves room for code and JSON.
            const maxChars = window ? Math.max(2_000, Math.min(400_000, Math.floor((window - maxOut - 2_000) * 2.5))) : 100_000;
            const transcript = compactTranscriptText(history, maxChars);
            if (!transcript.trim()) throw new Error("Nothing in the conversation to summarize");
            const req = this.host.request([transcriptCompactRequest(transcript, opts.instructions)], opts.signal, {
                system: "You summarize conversations between a user and an AI coding assistant so the work can continue in a fresh context.",
                tools: [],
                maxTokens: maxOut,
                noThinking: true,
                lightweight: true,
            });
            const res = await send(req);
            if (res.stopReason === "context_window_exceeded") throw new Error("The conversation still exceeds the model's context window after condensing it");
            summary = textOf(res);
        }
        if (!summary.trim()) throw new Error("The model returned an empty summary");
        // The kept message says what comes next.
        const keep: Message[] = kept ? [summaryMessage(summary, false, this.host.state), kept] : [summaryMessage(summary, Boolean(opts.continuing), this.host.state)];
        this.host.session.compact(summary, keep, opts.idle, Boolean(kept));
        this.contextTokens = 0;
        this.lastUsageTotal = 0;
        this.cache = undefined;
        this.host.state.fileState.clear();
        this.host.emit({ type: "compact_end", summary, ...(opts.idle ? { idle: true } : {}), ...(kept ? { kept: true } : {}) });
        if (!this.host.o.isSubagent) void this.host.hooks.run("PostCompact", { trigger: opts.auto ? "auto" : "manual", compact_summary: summary }).then(() => this.compacted());
        return true;
    }

    /** PreCompact hooks: false when one blocked the compaction (it's then skipped, saying why). */
    async preCompact(opts: { auto: boolean; signal: AbortSignal; instructions?: string }): Promise<boolean> {
        if (this.host.o.isSubagent) return true;
        const h = await this.host.hooks.run("PreCompact", { trigger: opts.auto ? "auto" : "manual", custom_instructions: opts.instructions ?? null }, opts.signal);
        if (!h?.blocked) return true;
        if (opts.auto) this.autoCompactBlocked = true;
        this.host.emit({ type: "notice", level: "warn", message: `Compaction skipped: a PreCompact hook blocked it: ${h.blocked}` });
        return false;
    }

    /** After compaction, as in Claude Code: SessionStart (source compact) and the memory files' InstructionsLoaded; their context goes with the next prompt. */
    compacted(): Promise<void> {
        return sessionStartHooks(this.host.o.settings(), this.host.session, "compact", this.host.state.cwd, (msg, level = "warn") => this.host.emit({ type: "notice", level, message: msg }), this.host.hooks.services(), { model: modelRef(this.host.model) });
    }
}
