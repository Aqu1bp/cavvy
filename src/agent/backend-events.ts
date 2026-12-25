// What an agent CLI did, in the words the user, the history and a parent agent are given.

import { matcherFn } from "./hooks";
import type { BackendTurn } from "../backends/types";
import type { Settings } from "../config/settings";
import type { HookEvent } from "../config/hook-config";
import { baseCli } from "../backends/defs";
import type { PermissionMode } from "../permissions/modes";
import type { AgentEvent } from "./agent";
import type { Tool, ToolResult } from "../tools/types";
import type { TodoItem } from "../providers/types";
import { redact } from "../util/redact";

/** The user said no to a call an agent CLI asked about, with what they said, if anything, and what was shown with it. */
export type Declined = (call: string, words?: string, reason?: string) => void;

/** The call they declined, with its command whole: a title can leave it out, or cut it. */
export function declinedCall(name: string, title: string, input: Record<string, unknown>): string {
    const command = typeof input.command === "string" ? input.command : "";
    return !command ? title : name === "Bash" ? `Bash(${command})` : `${title}: ${command}`;
}

/** How much of what a backend did its turn's note keeps in the history, and in a sub-agent's report. */
export const ACTIONS_CHARS = 16_000;

export const REPORT_ACTIONS_CHARS = 2_000;

/**
 * The note after a backend's turn in the history, "[Codex used: Bash(…),
 * Edit(…)]": every action, each on one line and clipped, up to a length.
 * It's how other models, /export and a reopened session know what it did.
 * Another session's agent reads it as counts (peers.ts notedTools).
 */
export function backendActionsNote(name: string, actions: string[], maxChars = ACTIONS_CHARS): string {
    const shown: string[] = [];
    let used = 0;
    for (const a of actions) {
        const one = a.replace(/\s+/g, " ").trim();
        const t = one.length > 200 ? `${one.slice(0, 199)}…` : one;
        if (shown.length && used + t.length + 2 > maxChars) break;
        shown.push(t);
        used += t.length + 2;
    }
    const more = actions.length - shown.length;
    return `[${name} used: ${shown.join(", ")}${more ? `, and ${more} more` : ""}]`;
}

/** How long a stopped task's name in the user's notice can be: one short line. */
export const STOPPED_NAME_CHARS = 60;

/**
 * The user's notice for background tasks a backend's run stopped (BackendResult.backgroundStopped, each
 * "background command: …"): "Stopped 2 background tasks", and each task's name on one short line (its
 * description, or the start of its command). Each name is redacted whole before it's cut: a secret cut
 * short isn't one the redactor knows. The cut is between words, so none is left half shown.
 */
export function stoppedTasksNotice(stopped: string[]): { text: string; details: string[] } {
    const agents = stopped.every((s) => s.startsWith("sub-agent: "));
    const details = stopped.map((s) => {
        const one = redact(s.replace(/^(?:sub-agent|background (?:command|monitor|task)): /, "")).replace(/\s+/g, " ").trim();
        if (one.length <= STOPPED_NAME_CHARS) return one;
        const cut = one.slice(0, STOPPED_NAME_CHARS - 1);
        // Cut inside a word: that word goes (all of it, when the name is one word).
        const whole = one[STOPPED_NAME_CHARS - 1] === " " ? cut : cut.replace(/\S+$/, "");
        return `${whole.trimEnd()}…`;
    });
    return { text: `Stopped ${stopped.length} background ${agents ? "sub-agent" : "task"}${stopped.length === 1 ? "" : "s"}`, details };
}

/** Stands in for a backend tool Cavvy has no tool of its own for (rules still match its name). */
/** A CLI's TodoWrite list as the session's to-dos; undefined when it isn't one. */
export function todoItems(v: unknown): TodoItem[] | undefined {
    if (!Array.isArray(v)) return undefined;
    const out: TodoItem[] = [];
    for (const t of v) {
        if (!t || typeof t.content !== "string" || !["pending", "in_progress", "completed"].includes(t.status)) return undefined;
        out.push({ content: t.content, status: t.status, ...(typeof t.activeForm === "string" ? { activeForm: t.activeForm } : {}) });
    }
    return out;
}

export function backendTool(name: string, title?: string, readOnly = false): Tool<any> {
    return {
        name,
        description: "",
        parameters: { type: "object" },
        category: name.startsWith("mcp__") ? "mcp" : "execute",
        readOnly,
        title: () => title ?? name,
        run: async () => ({ content: "" }),
    };
}

/** A tool's result with every known secret taken out, as the model, hooks and windows see it. */
export function redactResult(r: ToolResult): ToolResult {
    const d = r.display;
    const display = d && { ...d, summary: d.summary && redact(d.summary), body: d.body && redact(d.body), diff: d.diff && { path: d.diff.path, before: redact(d.diff.before), after: redact(d.diff.after) } };
    return { ...r, content: redact(r.content), display };
}

/**
 * A backend's event with its output redacted, as Cavvy's own tools
 * redact theirs (keys in a file the backend read, say): its sub-agents'
 * tool output and what they say too.
 */
export function redactBackendEvent(e: AgentEvent): AgentEvent {
    if (e.type === "activity") return { ...e, text: e.text === undefined ? undefined : redact(e.text) };
    if (e.type === "tool_progress") return { ...e, text: redact(e.text) };
    if (e.type === "tool_end") return { ...e, result: redactResult(e.result) };
    if (e.type === "subagent") return { ...e, event: e.event.type === "text" ? { ...e.event, text: redact(e.event.text) } : redactBackendEvent(e.event) };
    return e;
}

/** How a sub-agent's own sub-agent is named (in its permission prompts, and in the GUI): under the one whose it is. */
export function nestedAgentLabel(parent: string, label: string): string {
    return `${parent} › ${label}`;
}

/** The mode a read-only agent on Claude Code or Codex runs in, under the session's mode. */
export function readOnlyBackendMode(mode: PermissionMode, provider: string): PermissionMode {
    if (mode === "plan") return "plan";
    return mode === "auto" && baseCli(provider) === "codex" ? "auto" : "default";
}

/**
 * The events Claude Code runs Cavvy's hooks for itself, over its control
 * protocol: its tool calls, sub-agents, compactions, worktrees and cd. The
 * Cavvy keeps the rest (prompts, Stop, the session's start and end,
 * permission prompts, notifications, the files it watches), so none runs twice.
 */
export const CLAUDE_CODE_HOOK_EVENTS: HookEvent[] = ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "PermissionDenied", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact", "CwdChanged", "WorktreeCreate", "WorktreeRemove"];

export function backendOwnedHooks(s: Settings): BackendTurn["hooks"] {
    const out: NonNullable<BackendTurn["hooks"]> = {};
    for (const e of CLAUDE_CODE_HOOK_EVENTS) if (s.hooks?.[e]?.length) out[e] = s.hooks[e];
    // SessionStart after Claude Code compacts (its own auto-compaction too): Claude Code runs it, so its context reaches its model.
    const compact = (s.hooks?.SessionStart ?? []).filter((h) => matcherFn(h.matcher)("compact")).map((h) => ({ ...h, matcher: "compact" }));
    if (compact.length) out.SessionStart = compact;
    return Object.keys(out).length ? out : undefined;
}
