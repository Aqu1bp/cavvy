// Reading what Codex reports (commands, file changes, sub-agents, reviews, token counts) and wording it for the chat.

import { existsSync, readFileSync } from "fs";
import { isAbsolute, join, resolve } from "path";
import { tmpdir } from "os";
import { isInside, canonical, expandPath } from "../util/files";
import { analyzeCommand } from "../permissions/shell-scan";

export interface OpenItem {
    name: string;
    input: Record<string, unknown>;
    title: string;
    started: number;
    changes?: FileChange[];
    /** The sub-agent of Codex's whose item it is (none: the main thread's). */
    sub?: SubAgent;
    /** An MCP tool call's server and tool. */
    mcp?: { server: string; tool: string };
    /** Codex is asking about it (an MCP call's approval): another of its questions isn't about this one. */
    asking?: boolean;
    /** A command's process (unified exec): one still running when its turn ends goes on in the background. */
    processId?: string;
}

export interface FileChange {
    path: string;
    kind: string;
    diff: string;
    /** A rename's destination. */
    movePath?: string;
}

/**
 * What a thread said last: the answer of its latest turn that said anything
 * (the messages Codex marks as the answer), or, when its model doesn't mark
 * them, that turn's last message. The working narration around it isn't part of it.
 */
export interface Answer {
    turn?: string;
    parts: string[];
    last: string;
}

export function noteMessage(a: Answer, turn: string | undefined, phase: unknown, text: string) {
    if (a.turn !== turn) {
        a.turn = turn;
        a.parts = [];
    }
    a.last = text;
    if (phase === "final_answer" || phase === "partial_answer") a.parts.push(text);
}

/** What a turn said and did: its messages, its answer, its actions. */
export interface TurnOutput {
    texts: string[];
    actions: string[];
    answer: Answer;
}

export const answerOf = (a: Answer): string => (a.parts.length ? a.parts.join("\n\n") : a.last);

/** A sub-agent Codex started itself (spawn_agent): its thread's events show under the call that started it. */
export interface SubAgent {
    /** The spawn call it shows under. */
    call: string;
    label: string;
    /** A sub-agent's own sub-agent: its tool calls show under the same call, but it isn't the one that reports. */
    nested: boolean;
    /** Its turn now. */
    turnId?: string;
    /** That turn, once it's being stopped for the mode (stopStaleSubs). */
    stopping?: string;
    answer: Answer;
}

/** Shells Codex wraps commands in. The model can name another one (`./bash`), which could be anything. */
const WRAPPER_SHELL = /^\/(?:bin|usr\/bin|usr\/local\/bin|opt\/homebrew\/bin)\/(?:ba|z)?sh$/;

/**
 * The command a commandExecution runs, out of its shell wrapper: what rules, the read-only
 * check and the prompt see. Not Codex's parsed commandActions, which can
 * leave parts out (a leading cd). Codex shows the wrapper shell-quoted
 * (`/bin/zsh -lc "rg -g '"'!x'"'"`), so it's split as a shell would; one
 * that would expand anything, or isn't one of Codex's shells, is left whole.
 */
function innerCommand(x: any): string {
    const cmd = String(x?.command ?? "");
    const a = analyzeCommand(cmd);
    const argv = a.commands.length === 1 && !a.hasSubstitution && !a.unsafeExpansion && !a.unparsable && !a.redirects.length ? a.commands[0]!.argv : [];
    return argv.length === 3 && WRAPPER_SHELL.test(argv[0]!) && /^-l?c$/.test(argv[1]!) ? argv[2]! : cmd;
}

/**
 * The command as rules, checks and the prompt see it. One the model runs in
 * another folder (Codex takes a workdir) goes behind a cd to it.
 */
/** Is `dir` (resolved) in the session's folder or one of the added ones (`~/…` and relative ones as the checker reads them)? */
export function insideWorkspace(dir: string, cwd: string, additionalDirectories: string[]): boolean {
    return [cwd, ...additionalDirectories].some((r) => isInside(dir, canonical(expandPath(r, cwd))));
}

export function shownCommand(x: any, cwd: string): { command: string; dir: string; elsewhere: boolean } {
    const inner = innerCommand(x);
    // The folder it runs in as the volume has it: through a symlink (`keys -> ~/.ssh`), the checker must see where it leads.
    const dir = canonical(typeof x?.cwd === "string" && x.cwd ? resolve(cwd, x.cwd) : cwd);
    const elsewhere = dir !== canonical(resolve(cwd));
    return { command: elsewhere ? `cd '${dir.replace(/'/g, `'\\''`)}' && ${inner}` : inner, dir, elsewhere };
}

export function fileChanges(item: any): FileChange[] {
    const changes: any[] = Array.isArray(item?.changes) ? item.changes : [];
    return changes.map((c) => ({
        path: String(c?.path ?? ""),
        kind: String(c?.kind?.type ?? "update"),
        diff: String(c?.diff ?? ""),
        movePath: typeof c?.kind?.move_path === "string" && c.kind.move_path ? c.kind.move_path : undefined,
    }));
}

/** Every path a change writes: sources, and renames' destinations. */
export function writtenPaths(changes: FileChange[]): string[] {
    return [...new Set(changes.flatMap((c) => (c.movePath ? [c.path, c.movePath] : [c.path])))];
}

/** The before/after of one file in a Codex patch, for the approval prompt's diff. */
export function changePreview(c: { path: string; kind: string; diff: string }, cwd: string): { summary?: string; diff?: { path: string; before: string; after: string }; body?: string } {
    const abs = isAbsolute(c.path) ? c.path : join(cwd, c.path);
    const rel = abs.startsWith(cwd + "/") ? abs.slice(cwd.length + 1) : abs;
    let before = "";
    try {
        if (existsSync(abs)) before = readFileSync(abs, "utf-8");
    } catch {
        // unreadable: show the patch as text
    }
    if (c.kind === "add") return { diff: { path: rel, before: "", after: c.diff } };
    if (c.kind === "delete") return { summary: "Deletes the file", diff: { path: rel, before, after: "" } };
    const after = applyHunks(before, c.diff);
    return after === undefined ? { body: c.diff } : { diff: { path: rel, before, after } };
}

/** Apply unified-diff hunks to a text; undefined if they don't fit it. */
export function applyHunks(text: string, diff: string): string | undefined {
    const src = text.split("\n");
    const out: string[] = [];
    let pos = 0;
    const lines = diff.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    for (let i = 0; i < lines.length; i++) {
        const h = lines[i]!.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/);
        if (!h) continue;
        const start = Math.max(0, Number(h[1]) - 1);
        if (start < pos) return undefined;
        out.push(...src.slice(pos, start));
        pos = start;
        for (i++; i < lines.length && !lines[i]!.startsWith("@@"); i++) {
            const l = lines[i]!;
            const op = l[0];
            const body = l.slice(1);
            if (op === "\\") continue;
            if (op === "+") out.push(body);
            else if (op === " " || op === "-") {
                if (src[pos] !== body) return undefined;
                if (op === " ") out.push(body);
                pos++;
            } else return undefined;
        }
        i--;
    }
    out.push(...src.slice(pos));
    return out.join("\n");
}

/** What a web search looked for (or the page it opened), as far as the item says yet. */
export function webQuery(item: any): string {
    const a = item?.action ?? {};
    const queries = Array.isArray(a.queries) ? a.queries.filter((q: unknown) => typeof q === "string" && q) : [];
    const str = (x: unknown) => (typeof x === "string" ? x : "");
    return str(item?.query) || str(a.query) || queries.join(", ") || (str(a.pattern) && str(a.url) ? `${a.pattern} in ${a.url}` : str(a.url));
}

export function mcpText(result: any): string {
    const content: any[] = Array.isArray(result?.content) ? result.content : [];
    const text = content.map((c) => (c?.type === "text" ? String(c.text ?? "") : c?.type ? `[${c.type}]` : "")).filter(Boolean).join("\n");
    return text || (result?.structuredContent ? JSON.stringify(result.structuredContent) : "(no output)");
}

/** Codex's sub-agent tools that set one going (again) other than a spawn. */
export const RUNS_SUBAGENT = new Set(["sendInput", "resumeAgent", "sendMessage", "followupTask"]);

/** Codex's sub-agent tools other than spawning one, in a few words. */
export const COLLAB_TITLES: Record<string, string> = {
    wait: "Wait for sub-agents",
    sendInput: "Message a sub-agent",
    sendMessage: "Message a sub-agent",
    followupTask: "Message a sub-agent",
    resumeAgent: "Resume a sub-agent",
    interruptAgent: "Interrupt a sub-agent",
    closeAgent: "Close a sub-agent",
    listAgents: "List sub-agents",
};

/** A sub-agent's label: the first line of what it was asked, short. */
export function subAgentLabel(prompt: string): string {
    const first = prompt.trim().split("\n")[0]!.trim();
    if (!first) return "Codex sub-agent";
    return first.length > 60 ? `${first.slice(0, 59)}…` : first;
}

/** The guardianWarning Codex sends with each of its reviewer's verdicts (the reason last), and with a yes. */
export const REVIEW_VERDICT = /^Automatic approval review [\w ]+ \(risk: [^)]*\): ([\s\S]+)$/;

export const APPROVED_VERDICT = /^Automatic approval review approved \(risk: /;

export const verdictKey = (threadId: unknown, reason: string) => `${typeof threadId === "string" ? threadId : ""}\0${reason}`;

/** What Codex's reviewer looked at, in a few words. */
export function reviewedAction(a: any): string {
    const clip = (x: string) => (x.length > 160 ? `${x.slice(0, 160)}…` : x);
    switch (a?.type) {
        case "command":
            return `\`${clip(String(a.command ?? ""))}\``;
        case "execve":
            return `\`${clip([a.program, ...(Array.isArray(a.argv) ? a.argv.slice(1) : [])].join(" "))}\``;
        case "writeStdin":
            return "input to a running command";
        case "applyPatch":
            return "a file change";
        case "networkAccess":
            return a.host ? `network access to ${String(a.host)}` : "network access";
        case "mcpToolCall":
            return a.server && a.toolName ? `${String(a.server)}'s ${String(a.toolName)} tool` : "an MCP tool call";
        case "requestPermissions":
            return "a request for more permissions";
        default:
            return "an action";
    }
}

/** The folders a permissions request asks Codex's sandbox to open, for reading and writing. */
export function requestedPaths(permissions: any, roots: string[]): { read: string[]; write: string[]; network: boolean; unknown: string[] } {
    const fs = permissions?.fileSystem ?? {};
    const list = (x: unknown) => (Array.isArray(x) ? x.filter((p): p is string => typeof p === "string") : []);
    const read = list(fs.read);
    const write = list(fs.write);
    const unknown: string[] = [];
    for (const e of Array.isArray(fs.entries) ? fs.entries : []) {
        if (e?.access !== "write" && e?.access !== "read") continue; // "deny" only takes access away
        const folders = entryFolders(e.path, roots);
        if (!folders) unknown.push(describeEntry(e.path));
        else (e.access === "write" ? write : read).push(...folders);
    }
    const network = permissions?.network?.enabled === true;
    // Something it asks for that isn't any of these: it can't be checked, so it's refused.
    if (!read.length && !write.length && !network && !unknown.length && Object.values(permissions ?? {}).some((v) => v !== null && v !== undefined)) unknown.push(JSON.stringify(permissions));
    return { read, write, network, unknown };
}

/**
 * The folders one sandbox entry covers: a path; a glob's folder up to its
 * first wildcard; or a special path Cavvy knows. Undefined for one it
 * can't map to folders (Codex's "minimal" system paths, or kinds it doesn't
 * know), which then can't be checked against the rules.
 */
function entryFolders(path: any, roots: string[]): string[] | undefined {
    if (path?.type === "path" && typeof path.path === "string") return [path.path];
    if (path?.type === "glob_pattern" && typeof path.pattern === "string") {
        const segs = path.pattern.split("/");
        const first = segs.findIndex((s: string) => /[*?[{]/.test(s));
        return [(first < 0 ? segs : segs.slice(0, first)).join("/") || "/"];
    }
    if (path?.type === "special") {
        const v = path.value ?? {};
        // As Codex resolves it: an absolute subpath replaces the root, a relative one goes under it.
        const sub = (r: string) => (typeof v.subpath !== "string" || !v.subpath ? r : isAbsolute(v.subpath) ? resolve(v.subpath) : join(r, v.subpath));
        // Codex takes one under the project's folders only. Under another, what it would open isn't known.
        if (v.subpath != null && v.kind !== "project_roots") return undefined;
        switch (v.kind) {
            case "root":
                return ["/"];
            case "tmpdir":
                return [tmpdir()];
            case "slash_tmp":
                return ["/tmp"];
            case "project_roots":
                return [...new Set(roots.map(sub))];
        }
    }
    return undefined;
}

function describeEntry(path: any): string {
    if (path?.type === "special") return `the special path "${String(path.value?.kind ?? "?")}"${typeof path.value?.path === "string" ? ` (${path.value.path})` : ""}`;
    return JSON.stringify(path);
}

export const TOKEN_FIELDS = ["totalTokens", "inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens"] as const;

export type Tokens = Record<(typeof TOKEN_FIELDS)[number], number>;

/** Codex's token breakdown (TokenUsageBreakdown), or undefined when it isn't one. */
export function tokens(x: any): Tokens | undefined {
    if (!x || typeof x !== "object" || typeof x.inputTokens !== "number") return undefined;
    return Object.fromEntries(TOKEN_FIELDS.map((k) => [k, Number.isFinite(x[k]) ? Number(x[k]) : 0])) as Tokens;
}

/** What was spent between two totals; undefined if any went down (they aren't a thread's totals then). */
export function minus(a: Tokens, b: Tokens): Tokens | undefined {
    const d = Object.fromEntries(TOKEN_FIELDS.map((k) => [k, a[k] - b[k]])) as Tokens;
    return TOKEN_FIELDS.every((k) => d[k] >= 0) ? d : undefined;
}

/** What a warning of its says; nothing for how it reaches its server once the connection was lost: the retry says what matters. */
export function codexWarning(p: any): string {
    const msg = String(p.message ?? p.summary ?? "").trim();
    return msg.startsWith("Falling back from WebSockets") ? "" : msg;
}

/** Which attempt an error it retries comes before: "Reconnecting... 2/5", said for a lost connection and a busy server alike. */
export function codexAttempt(error: any): number | undefined {
    const n = String(error?.message ?? "").match(/\b(\d+)\/\d+$/)?.[1];
    return n ? Number(n) : undefined;
}

/** Why it retries, in its details: "stream disconnected before completion: <why>", or "unexpected status 503 …: <why>, url: …". */
export function codexRetryReason(error: any): string {
    const said = String(error?.additionalDetails || error?.message || "Codex is retrying");
    return said.replace(/^(stream disconnected before completion: |unexpected status (?=\d))/, "").replace(/, url: \S+| \d+\/\d+$/, "");
}
