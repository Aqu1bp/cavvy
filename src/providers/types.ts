// Provider-neutral conversation model.
//
// The transcript is stored in this shape and converted to each wire format on
// every request. Conversion must be deterministic (same input -> same bytes):
// Anthropic binds thinking blocks to the exact conversation prefix, and every
// provider's prompt cache is a prefix match.

import type { Effort, EffortDepth } from "../config/settings";

// Lives here, not in tools/types, so the GUI can import the transcript types
// without pulling the agent's tool code into its typecheck.
export interface TodoItem {
    content: string;
    status: "pending" | "in_progress" | "completed";
    activeForm?: string;
}

export type TextPart = { type: "text"; text: string };
export type ImagePart = { type: "image"; mediaType: string; data: string /* base64 */ };
/**
 * A file the user attached to a prompt. Text is stored redacted and framed
 * only when sent (src/providers/files.ts); a PDF's bytes are stored as they
 * came, since redacting base64 would corrupt it. Anything else (a .docx, a
 * zip, text too long to inline) is saved in the project (`path`), and the
 * model is told where, to open it with its own tools.
 */
export type FilePart =
    /** `from`: text brought back from a side chat (src/agent/side-chat.ts), not a file. */
    | { type: "file"; kind: "text"; name: string; size: number; lines: number; text: string; pasted?: boolean; from?: "side-chat" }
    | { type: "file"; kind: "pdf"; name: string; size: number; mediaType: "application/pdf"; data: string /* base64 */ }
    | { type: "file"; kind: "saved"; name: string; size: number; path: string };

export type ThinkingPart = {
    type: "thinking";
    text: string;
    /** Opaque provider data needed to replay this block (Anthropic signature, redacted data). */
    signature?: string;
    redactedData?: string;
};

export type ToolCallPart = {
    type: "tool_call";
    id: string;
    name: string;
    input: Record<string, unknown>;
    /** Provider-specific fields that must be echoed back (e.g. Gemini thought signatures). */
    extra?: Record<string, unknown>;
};

export type ToolResultPart = {
    type: "tool_result";
    toolCallId: string;
    toolName: string;
    content: string;
    images?: ImagePart[];
    isError?: boolean;
};

export type UserContent = TextPart | ImagePart | FilePart | ToolResultPart;
export type PdfPart = Extract<FilePart, { kind: "pdf" }>;
/** What the user can attach to a prompt besides its text. */
export type AttachedPart = ImagePart | FilePart;
export type AssistantContent = TextPart | ThinkingPart | ToolCallPart;

export interface UserMessage {
    role: "user";
    content: UserContent[];
    /** Cavvy-only bookkeeping, never sent to providers. */
    meta?: {
        kind?: "prompt" | "tool_results" | "interrupt" | "summary" | "command" | "reminder" | "continuation" | "wake";
        display?: string;
        /** A prompt that's a /command its agent CLI runs itself. */
        cliCommand?: true;
        /** The file checkpoint this prompt started (/rewind). */
        checkpoint?: number;
        /** Brought in from a Claude Code or Codex session started elsewhere: shown, never rewound to. */
        imported?: boolean;
        /** Sent while an agent CLI's turn ran, and joined that turn at its next step: shown as steered in. */
        steered?: boolean;
        /** Models (modelRef) that refused a request for this message's images: they're sent it without them. The images stay. */
        imagesRefused?: string[];
        /** State at a compaction boundary, restored before replaying later tool calls. */
        compactedState?: { todos: TodoItem[]; approvedPlan?: string };
        /**
         * A reminder that sends again messages a CLI's turn ended before taking (TurnSink.undelivered, #438): their
         * words as stored. A catch-up that has those messages already leaves it out, or they'd go twice.
         */
        resends?: string[];
        /** A wake that is a message from the agent in another session (src/agent/peers.ts): who sent it. */
        from?: { id: string; title: string };
        /** A wake that is a turn the agent CLI started by itself, to report on its background work (a command, a sub-agent, a monitor). */
        background?: true;
        /** Messages from other sessions' agents that joined the turn here (a reminder, or tool results): who, and what they said. */
        peers?: { from: { id: string; title: string }; text: string }[];
        /** A reminder of what an agent CLI asked the user and what they said (src/agent/asked.ts): which CLI, and its own session, which has it already. */
        asked?: { what: "question" | "plan" | "permission"; provider: string; thread?: string };
        /**
         * Nothing comes after it in its turn: a reminder written as the turn ended (the turn is as the reply left it), or
         * the row of a CLI's own turn the model couldn't take over. Kept last, where a session's list reads it (session.ts).
         */
        ended?: true;
    };
}

export interface AssistantMessage {
    role: "assistant";
    content: AssistantContent[];
    provider: string;
    model: string;
    stopReason?: StopReason;
    usage?: Usage;
    /**
     * Exact wire payload as returned, replayed verbatim when the next request
     * goes to the same wire format. Keyed by wire kind.
     */
    raw?: { anthropic?: unknown[]; openai?: Record<string, unknown>; responses?: unknown[] };
}

export type Message = UserMessage | AssistantMessage;

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "context_window_exceeded" | "refusal" | "stop_sequence" | "pause_turn" | "error" | "aborted" | "other";

export interface Usage {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    /** Portion of cache writes using Anthropic's one-hour TTL. */
    cacheWrite1hTokens?: number;
    reasoningTokens?: number;
    /** Billable Anthropic server web searches ($10 per 1,000 requests). */
    webSearchRequests?: number;
    /** The provider actually served this response at fast speed. */
    fastMode?: boolean;
    /** Provider-reported cost in USD, when available (OpenRouter). */
    cost?: number;
    /** Backend total includes both paid and plan-covered requests; billed share is estimated. */
    costEstimated?: boolean;
    /** The concrete provider:model served by an agent CLI, rather than its requested alias. */
    resolvedModel?: string;
    /** How this spend was covered; retained when sub-agent usage is folded into its parent. */
    billing?: "plan" | "api";
}

export interface ToolSchema {
    name: string;
    description: string;
    parameters: Record<string, unknown>; // JSON Schema (type: object)
}

/**
 * The heading of a system prompt's last section, what it says of its session
 * only (the date, the git status at its start; src/agent/system-prompt.ts).
 */
export const SESSION_CONTEXT_HEADING = "# Session context";

/**
 * A system prompt as the part every session of a project shares and the
 * session's own context after it ("" when there's none, as in prompts frozen
 * before there was a section for it).
 */
export function splitSystemPrompt(system: string): { shared: string; session: string } {
    const at = system.lastIndexOf(`\n\n${SESSION_CONTEXT_HEADING}\n`);
    return at > 0 ? { shared: system.slice(0, at), session: system.slice(at + 2) } : { shared: system, session: "" };
}

export interface ChatRequest {
    model: ModelInfo;
    system: string;
    messages: Message[];
    tools: ToolSchema[];
    maxTokens?: number;
    effort?: EffortDepth;
    fastMode?: boolean;
    showThinking?: boolean;
    signal?: AbortSignal;
    /** Small one-off requests (classifier, titles) skip caching/fallback extras. */
    lightweight?: boolean;
    /** No extended thinking, where the model can turn it off (a quick answer matters more). */
    noThinking?: boolean;
    /**
     * Cache the system prompt (and the tools ahead of it) on its own, up to its
     * session context, so requests whose messages differ share it: every session
     * and sub-agent of a kind in a project sends the same one, as the auto-mode
     * reviewer does on each call (even lightweight).
     */
    cacheSystem?: boolean;
    /** Anthropic server-side web search. */
    webSearch?: boolean;
    /** Stable per-session key for providers with keyed prompt caches (OpenAI). */
    cacheKey?: string;
    /** Claude Code and Codex: the account a one-off goes through (the session's); else the CLI's default. */
    account?: string;
}

export type StreamEvent =
    | { type: "text"; text: string }
    | { type: "thinking"; text: string }
    | { type: "tool_call_start"; id: string; name: string }
    | { type: "tool_call_delta"; id: string; partial: string }
    | { type: "server_tool"; name: string; detail: string }
    | { type: "retry"; attempt: number; delayMs: number; reason: string; /** What it streamed stays while it waits to ask for the response again (`starts_over`). */ keep?: boolean }
    /** The response a retry kept comes again from its start: what streamed of it goes. */
    | { type: "starts_over" }
    /** `resent`: the request was sent again (a feature or reasoning dropped, tool JSON malformed). */
    | { type: "notice"; message: string; resent?: true }
    | { type: "usage"; usage: Usage };

export interface ModelInfo {
    provider: string;
    id: string;
    name?: string;
    /** For an alias ("default"): the model the CLI said it stands for, when it listed its models, on that account (resolvedFor). */
    resolvedModel?: string;
    resolvedFor?: string;
    contextWindow?: number;
    maxOutput?: number;
    /** USD per million tokens. */
    pricing?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
    /** Pricing borrowed from another catalog (OpenRouter), not the provider's own API. */
    pricingEstimated?: boolean;
    supportsTools?: boolean;
    supportsImages?: boolean;
    /** Takes PDFs as document input. Usually decided by `readsPdf` (models.ts) from the provider. */
    supportsPdf?: boolean;
    supportsReasoning?: boolean;
    /** Explicit provider/catalog capability; never inferred from reasoning effort. */
    supportsFastMode?: boolean;
    /** Claude Code: its thinking can come as a summary (`--thinking-display`, 2.1.94 and later), not left empty. */
    summarizesThinking?: boolean;
    /** Provider service tier to request for fast mode (Codex catalog). */
    fastModeTier?: string;
    fastPricing?: ModelInfo["pricing"];
    /** OpenAI fast-service prices above 272k input tokens. */
    fastPricingLong?: ModelInfo["pricing"];
    pricingLong?: ModelInfo["pricing"];
    longContextThreshold?: number;
    /** Effort levels offered by Cavvy, including mapped manual thinking budgets. */
    effortLevels?: Effort[];
    /** The one it runs at when none is asked for, where its listing says (Codex). */
    defaultEffort?: Effort;
    /** Anthropic native output_config.effort support, separate from budget controls. */
    nativeEffortLevels?: EffortDepth[];
    /** Anthropic: adaptive thinking supported. */
    adaptiveThinking?: boolean;
    /** Anthropic: budget-style thinking (older models). */
    budgetThinking?: boolean;
    created?: number;
    deprecated?: boolean;
}

export function modelRef(m: { provider: string; id: string }): string {
    return `${m.provider}:${m.id}`;
}

export function parseModelRef(ref: string): { provider: string; id: string } | undefined {
    const idx = ref.indexOf(":");
    if (idx <= 0) return undefined;
    return { provider: ref.slice(0, idx), id: ref.slice(idx + 1) };
}

export class ProviderError extends Error {
    /** Nothing came back for minutes (sse.ts): retried only a few times. */
    stalled?: boolean;
    constructor(
        message: string,
        public status?: number,
        public retryable = false,
        public retryAfterMs?: number,
        public body?: string,
    ) {
        super(message);
        this.name = "ProviderError";
    }
}

export interface ProviderClient {
    /** This connection can run searches on the provider's servers. */
    readonly supportsWebSearch?: boolean;
    stream(req: ChatRequest, onEvent: (e: StreamEvent) => void): Promise<AssistantMessage>;
    listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
}

export function textOf(msg: Message): string {
    return msg.content
        .filter((p): p is TextPart => p.type === "text")
        .map((p) => p.text)
        .join("");
}

/** Display/export groups; continuation links join assistants without changing their stored wire payloads. */
export function* continuationGroups(messages: readonly Message[]): Generator<Message[]> {
    for (let i = 0; i < messages.length; i++) {
        const first = messages[i]!;
        const group = [first];
        if (first.role === "assistant") {
            while (i + 2 < messages.length) {
                const link = messages[i + 1]!;
                const next = messages[i + 2]!;
                if (link.role !== "user" || link.meta?.kind !== "continuation" || next.role !== "assistant") break;
                group.push(next);
                i += 2;
            }
        }
        yield group;
    }
}

/** The latest answer, joining only messages linked by an output-limit continuation. */
export function assistantText(messages: readonly Message[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (m.role === "user") {
            if ([undefined, "prompt", "command", "wake"].includes(m.meta?.kind)) return "";
            continue;
        }
        let text = textOf(m);
        while (i >= 2) {
            const link = messages[i - 1]!;
            const previous = messages[i - 2]!;
            if (link.role !== "user" || link.meta?.kind !== "continuation" || previous.role !== "assistant") break;
            text = textOf(previous) + text;
            i -= 2;
        }
        return text;
    }
    return "";
}

export function toolCallsOf(msg: AssistantMessage): ToolCallPart[] {
    return msg.content.filter((p): p is ToolCallPart => p.type === "tool_call");
}
