// Messages and capabilities shared by Claude Code's live sessions and per-turn processes.

import type { ImagePart, PdfPart } from "../providers/types";

/** How long each turn waits for approved MCP servers and delegation before sending the prompt (changeable for tests). */
export const attachTiming = { timeoutMs: 30_000 };

/** Why it retries (api_retry): the server's status and word, or none when no answer came (its error is then "unknown"). */
export function claudeRetryReason(m: ClaudeFields): string {
    const word = typeof m.error === "string" ? m.error : claudeText(claudeRecord(m.error)?.message);
    const status = typeof m.error_status === "number" ? m.error_status : claudeText(m.error_status);
    if (!status && (!word || word === "unknown")) return "connection error";
    return [status, word].filter(Boolean).join(" ");
}

/** Claude Code 2.1.325 names the missing conversation in its error, before accepting a prompt.
 * An extension or a missing file can also say "session ... not found". Keep the id in those cases. */
export function claudeSessionGone(id: string | undefined, error: string): boolean {
    return Boolean(id && [...error.matchAll(/(?:no conversation found with session id|session not found):\s*([^\s;,]+)/gi)].some((m) => m[1] === id));
}

export const STREAM_ARGS = ["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose"];

/** Noninteractive fast mode via --settings was added in 2.1.205. */
export function claudeFastModeVersion(version: unknown): boolean {
    return claudeVersionAtLeast(version, 205);
}

/** `--thinking-display` came in 2.1.94: an earlier CLI refuses to start with it. */
export function claudeThinkingSummaryVersion(version: unknown): boolean {
    return claudeVersionAtLeast(version, 94);
}

export function claudeVersionAtLeast(version: unknown, minPatch: number): boolean {
    if (typeof version !== "string") return false;
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
    if (!m) return false;
    const [major, minor, patch] = m.slice(1).map(Number) as [number, number, number];
    return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= minPatch)));
}

let requestSeq = 0;
export const requestId = () => `cavvy-${Date.now().toString(36)}-${(++requestSeq).toString(36)}`;

/**
 * The prompt as text blocks: what Cavvy put before the user's words (BackendTurn.preamble) in one of its own, then
 * theirs, last. Claude Code reads only the last text block as what the user typed (a /command; the blocks before it
 * go along as they are), and the message stays the user's: it isn't marked synthetic for Cavvy's catch-up.
 */
export function textBlocks(prompt: string, preamble?: string): Record<string, unknown>[] {
    const split = splitPreamble(prompt, preamble);
    return [...(split.preamble ? [{ type: "text", text: split.preamble }] : []), { type: "text", text: split.text }];
}

/** The prompt's preamble (BackendTurn.preamble) and the user's words after it, apart; all of it as theirs if it has none. */
export function splitPreamble(prompt: string, preamble?: string): { preamble?: string; text: string } {
    const own = preamble && prompt.startsWith(preamble) ? prompt.slice(preamble.length) : undefined;
    if (!own?.trim() || !preamble!.trim()) return { text: prompt };
    return { preamble: preamble!.trimEnd(), text: own };
}

/** A prompt's images and PDFs as Claude Code takes them, after its text. */
export function mediaBlocks(images: readonly ImagePart[], documents: readonly PdfPart[]): Record<string, unknown>[] {
    return [
        ...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mediaType, data: i.data } })),
        ...documents.map((d) => ({ type: "document", source: { type: "base64", media_type: "application/pdf", data: d.data } })),
    ];
}

/** Control requests sent to Claude Code, waiting for its answer. */
export type ClaudeControls = Map<string, (response: ClaudeFields) => void>;

/** The live path's waits (changeable for tests). */
export const liveTiming = {
    /** Startup includes loading the user's settings, extensions and a resumed conversation. */
    initializeMs: 30_000,
    /** For the carrier to be queued by Claude Code before it's asked for at once. */
    carrierQueuedMs: 3000,
    /** For a control request's answer. */
    controlMs: 10_000,
    /** For the answer to withdrawing a steering message on Esc, which waits for it. */
    withdrawMs: 2000,
    /** After a background task's notification, for the turn that reports it; then the session counts as quiet again. */
    wakeDueMs: 15_000,
    /** A background shell or monitor that leaves Claude Code's list without a word on how it ended: ended after this. */
    unlistedMs: 3000,
    /** How often a turn's /goal is looked at in its transcript: on screen, and while the session isn't. */
    goalPollMs: 400,
    goalHiddenPollMs: 5000,
    /** A session's process with nothing running or in the background: stopped after this (resumed at the next turn). */
    idleMs: 15 * 60_000,
    /** A stopped background task: confirmed by Claude Code's notification within this, or the stop timed out. */
    stopConfirmMs: 5000,
};

// Read only the fields a handler needs. In particular a result ends the turn even if
// its usage, prompt ids or subtype are missing or new to us.
export type ClaudeFields = Record<string, unknown>;

export function claudeRecord(value: unknown): ClaudeFields | undefined {
    return value && typeof value === "object" && !Array.isArray(value) ? value as ClaudeFields : undefined;
}

export function claudeText(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

export function claudeNumber(value: unknown, fallback = 0): number {
    const n = typeof value === "string" && value.trim() ? Number(value) : value;
    return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

/**
 * Whose message it is: a sub-agent's (the call it was started with), or null for the main agent's own. Undefined when
 * the parent can't be read: then it's nobody's we know, and never the reply's.
 */
export function claudeParent(m: ClaudeFields): string | null | undefined {
    const parent = m.parent_tool_use_id;
    if (parent == null || parent === "") return null;
    return claudeText(parent);
}

export function claudeIds(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
}

export interface ClaudeResponse {
    request_id: string;
    subtype?: string;
    error?: string;
    response?: ClaudeFields;
}

export type ClaudeControl = (request: ClaudeFields, timeoutMs?: number) => Promise<ClaudeResponse | undefined>;

export function claudeResponse(value: unknown): ClaudeResponse | undefined {
    const r = claudeRecord(value);
    if (!r) return undefined;
    return { request_id: claudeText(r.request_id) ?? "", subtype: claudeText(r.subtype), error: claudeText(r.error), response: claudeRecord(r.response) };
}

export type ClaudePermission = ClaudeFields & { subtype: "can_use_tool"; tool_name: string; tool_use_id: string; input: ClaudeFields };
export type ClaudeHook = { subtype: "hook_callback"; callback_id: string; input: ClaudeFields };

function nonempty(value: unknown): value is string {
    return typeof value === "string" && Boolean(value.trim());
}

/** A request needs an address for the answer, and the actual input we would be approving. */
export function claudeRequest(m: ClaudeFields): ClaudePermission | ClaudeHook | undefined {
    const r = claudeRecord(m.request);
    if (!nonempty(m.request_id) || !r) return undefined;
    const input = claudeRecord(r.input);
    if (!input) return undefined;
    if (r.subtype === "hook_callback" && nonempty(r.callback_id)) {
        if (input.tool_name != null && !nonempty(input.tool_name)) return undefined;
        if (input.tool_input != null && !claudeRecord(input.tool_input)) return undefined;
        return { subtype: r.subtype, callback_id: r.callback_id, input };
    }
    if (r.subtype !== "can_use_tool" || !nonempty(r.tool_name) || !nonempty(r.tool_use_id)) return undefined;
    if (r.agent_id != null && !nonempty(r.agent_id)) return undefined;
    if (r.decision_reason_type != null && typeof r.decision_reason_type !== "string") return undefined;
    if (r.decision_reason_code != null && typeof r.decision_reason_code !== "string") return undefined;
    if (r.tool_name === "Bash" && !nonempty(input.command)) return undefined;
    if (["Read", "Edit", "Write", "MultiEdit"].includes(r.tool_name) && !nonempty(input.file_path)) return undefined;
    if (r.tool_name === "ExitPlanMode" && input.plan != null && typeof input.plan !== "string") return undefined;
    return { ...r, subtype: r.subtype, tool_name: r.tool_name, tool_use_id: r.tool_use_id, input };
}

/** Never approve only the readable part of a question list. */
export function claudeQuestions(value: unknown) {
    if (!Array.isArray(value) || !value.length) return undefined;
    const questions = [];
    for (const item of value) {
        const q = claudeRecord(item);
        // With no choices it's answered in the user's own words.
        if (!q || !nonempty(q.question) || (q.options != null && !Array.isArray(q.options))) return undefined;
        const options = [];
        for (const option of q.options ?? []) {
            const o = claudeRecord(option);
            if (!o || !nonempty(o.label)) return undefined;
            options.push({ label: o.label, description: claudeText(o.description) });
        }
        questions.push({ question: q.question, header: claudeText(q.header), options, multiSelect: q.multiSelect === true, attach: true });
    }
    return questions;
}

export type ClaudeBlock = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: ClaudeFields };

export function claudeBlocks(content: unknown): ClaudeBlock[] {
    const blocks: ClaudeBlock[] = [];
    if (!Array.isArray(content)) return blocks;
    for (const item of content) {
        const b = claudeRecord(item);
        if (b?.type === "text" && typeof b.text === "string") blocks.push({ type: b.type, text: b.text });
        // With an input that can't be read it's still a call, and its result still comes.
        if (b?.type === "tool_use" && nonempty(b.id) && nonempty(b.name)) blocks.push({ type: b.type, id: b.id, name: b.name, input: claudeRecord(b.input) ?? {} });
    }
    return blocks;
}

export interface ClaudeResult {
    tool_use_id: string;
    content: unknown;
    is_error: boolean;
}

export function claudeResults(m: ClaudeFields): ClaudeResult[] {
    const blocks: ClaudeResult[] = [];
    const content = claudeRecord(m.message)?.content;
    if (!Array.isArray(content)) return [];
    for (const item of content) {
        const b = claudeRecord(item);
        if (b?.type !== "tool_result" || !nonempty(b.tool_use_id)) continue;
        blocks.push({ tool_use_id: b.tool_use_id, content: b.content, is_error: Boolean(b.is_error) });
    }
    return blocks;
}
