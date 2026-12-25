// Claude Code's tool calls, their names in Cavvy and the results shown in the conversation.

import { isAbsolute } from "path";
import type { ImagePart } from "../providers/types";
import type { AnsweredQuestion } from "../server/protocol";
import type { ToolDisplay } from "../tools/types";
import { diffLines, diffStats } from "../util/diff";
import { CLAUDE_PREFIX } from "./native-skills";
import { commandTitle } from "./cli";
import { claudeRecord, claudeText, type ClaudeFields } from "./claude-protocol";
import type { TurnEndReason } from "../agent/agent";

export interface PendingTool {
    name: string;
    input: Record<string, unknown>;
    title: string;
    started: number;
    /** What the user answered, when it asked them. */
    answered?: AnsweredQuestion[];
}

/** A call's result when the user declined it ("The user doesn't want to proceed with this tool use. The tool use was rejected …"). */
export const DECLINED = /doesn't want to proceed with this tool use|tool use was rejected/i;

/** What a background sub-agent's Agent call says when it ends without a report. */
export const LAUNCH_END: Record<string, string> = {
    done: "Claude Code passed on no report from this sub-agent.",
    error: "The sub-agent failed.",
    aborted: "The sub-agent was stopped before it reported back.",
};

/** What its question gets where nobody can answer it (a sub-agent, a non-interactive run). */
export const NOBODY_TO_ASK = "Nobody can answer questions here. Go on with your best judgment, and say what you assumed.";

/** A sub-agent that ended this way failed or was stopped: its call's row says so, as its chip does. */
export const endedBadly = (reason: TurnEndReason) => reason !== "done" && reason !== "max_turns";

/** The report a sub-agent handed back, as its Agent call's structured result carries it. */
export function handedBack(m: ClaudeFields): string | undefined {
    const result = claudeRecord(m.tool_use_result);
    return claudeText(claudeRecord(result?.handbackReport)?.text);
}

/** Claude Code's tool name and input as Cavvy's own tool sees them (for rules, titles, previews). */
export function toCavvy(name: string, input: Record<string, unknown>): { name: string; input: Record<string, unknown> } {
    if (name === "Agent") return { name: "Task", input };
    return { name, input };
}

/** A transcript title like Cavvy's own tools use. */
export function titleFor(name: string, input: Record<string, unknown>): string {
    const s = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
    switch (name) {
        case "Bash":
            return commandTitle(s("command"));
        case "Read":
        case "Write":
        case "Edit":
        case "MultiEdit":
            return `${name}(${s("file_path")})`;
        case "NotebookEdit":
            return `NotebookEdit(${s("notebook_path")})`;
        case "Glob":
        case "Grep":
            return `${name}(${s("pattern")}${s("path") ? ` in ${s("path")}` : ""})`;
        case "WebFetch":
            return `WebFetch(${s("url")})`;
        case "WebSearch":
            return `WebSearch(${s("query")})`;
        case "Task":
            return `Task(${s("description") || s("subagent_type")})`;
        case "Skill":
            return `Skill(${(s("skill") || s("name")).replace(CLAUDE_PREFIX, "")})`;
        default:
            return name;
    }
}

/** A result's images as the model saw them (an image file read, a screenshot). */
export function resultImages(content: unknown): ImagePart[] {
    if (!Array.isArray(content)) return [];
    return content.flatMap((item: unknown) => {
        const c = claudeRecord(item);
        const source = claudeRecord(c?.source);
        return c?.type === "image" && source?.type === "base64" && typeof source.data === "string" && typeof source.media_type === "string" ? [{ type: "image" as const, mediaType: source.media_type, data: source.data }] : [];
    });
}

export function resultText(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content
            .map((item: unknown) => {
                const c = claudeRecord(item);
                return c?.type === "text" ? claudeText(c.text) : c?.type === "image" ? "[image]" : "";
            })
            .filter(Boolean)
            .join("\n");
    }

    return content == null ? "" : JSON.stringify(content);
}

function rel(path: string, cwd: string): string {
    return path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path;
}

/**
 * Where Claude Code's session works after a call of its own worktree tools, from the call's structured result: the worktree
 * EnterWorktree switched it into, or the folder ExitWorktree took it back to. Undefined for any other call, or one that
 * changed nothing (ExitWorktree with no worktree entered).
 */
export function claudeWorktreeMove(tool: string, r: unknown): string | undefined {
    if (!r || typeof r !== "object") return undefined;
    const x = r as Record<string, unknown>;
    const path = tool === "EnterWorktree" ? x.worktreePath : tool === "ExitWorktree" ? x.restoredCwd : undefined;
    return typeof path === "string" && isAbsolute(path) ? path : undefined;
}

/** Diffs for Claude Code's file edits, from the structured result it reports. */
export function resultDisplay(p: PendingTool, r: unknown, cwd: string): ToolDisplay | undefined {
    if (!r || typeof r !== "object") return undefined;
    const x = r as Record<string, unknown>;
    const path = typeof x.filePath === "string" ? x.filePath : undefined;
    const original = typeof x.originalFile === "string" ? x.originalFile : null;
    const summary = (before: string, after: string) => {
        const st = diffStats(diffLines(before, after));
        return `Updated with ${st.added} addition${st.added === 1 ? "" : "s"} and ${st.removed} removal${st.removed === 1 ? "" : "s"}`;
    };
    if (p.name === "Write" && path && typeof x.content === "string") {
        if (original === null) {
            const lines = x.content ? x.content.replace(/\n$/, "").split("\n").length : 0;
            return { summary: `Wrote ${lines} line${lines === 1 ? "" : "s"}`, diff: { path: rel(path, cwd), before: "", after: x.content } };
        }
        return { summary: summary(original, x.content), diff: { path: rel(path, cwd), before: original, after: x.content } };
    }

    if (p.name === "Edit" && path && original !== null && typeof x.oldString === "string" && typeof x.newString === "string" && x.oldString) {
        const newString = x.newString;
        const after = x.replaceAll ? original.split(x.oldString).join(newString) : original.replace(x.oldString, () => newString);
        return { summary: summary(original, after), diff: { path: rel(path, cwd), before: original, after } };
    }

    // Reads and searches: a count, like Cavvy's own tools, rather than the contents.
    const file = x.file && typeof x.file === "object" ? (x.file as Record<string, unknown>) : undefined;
    if (p.name === "Read" && typeof file?.numLines === "number") {
        const n = file.numLines;
        const total = typeof file.totalLines === "number" && file.totalLines > n ? ` (of ${file.totalLines})` : "";
        return { summary: `Read ${n} line${n === 1 ? "" : "s"}${total}` };
    }

    if ((p.name === "Glob" || p.name === "Grep") && typeof x.numFiles === "number") {
        const n = typeof x.numMatches === "number" ? x.numMatches : typeof x.numLines === "number" && x.mode === "content" ? x.numLines : x.numFiles;
        const what = n === x.numFiles ? "file" : "match";
        return { summary: `Found ${n} ${what}${n === 1 ? "" : what === "match" ? "es" : "s"}` };
    }

    return undefined;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "2 background sub-agents (Map auth, Check tests)". */
export function describeBackground(list: { agent: boolean; label: string }[]): string {
    const kind = list.length && list.every((x) => x.agent) ? "background sub-agent" : "background task";
    const shown = list.slice(0, 3).map((x) => x.label);
    return `${plural(list.length, kind)}${shown.length ? ` (${shown.join(", ")}${list.length > shown.length ? `, and ${list.length - shown.length} more` : ""})` : ""}`;
}
