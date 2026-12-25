// Which files and folders a tool call reaches, from what the call says.

import { toolPaths, shellWords } from "../git/worktree-agents";
import { homedir } from "os";
import { TurnSnapshots } from "./turn-snapshots";
import { isAbsolute, resolve, join } from "path";
import { DELEGATE_TOOL } from "./delegation";
import { isReadOnly } from "../tools/types";
import { isReadOnlyCommand } from "../permissions/read-only";
import type { AgentEvent } from "./agent";

/** A call that only reads (Read, Grep, a read-only command, as the permission check takes them): it can't have changed a worktree it names. */
export function readsOnly(e: Extract<AgentEvent, { type: "tool_start" }>): boolean {
    const tool = e.tool;
    const input = (e.call.input ?? {}) as Record<string, unknown>;
    try {
        // An agent CLI's calls come by name alone (Claude Code's, Codex's and ACP agents' are shown as Cavvy's tools).
        if (!tool) return CLI_READS.has(e.call.name) || (SHELL_TOOL.test(e.call.name) && typeof input.command === "string" && isReadOnlyCommand(input.command));
        return tool.category === "read" || isReadOnly(tool, input) || (tool.name === "Bash" && isReadOnlyCommand(String(input.command ?? "")));
    } catch {
        return false;
    }
}

/**
 * Where a recorded call (a transcript's tool block) may have written, as a turn's reach counts it (reachFrom): none
 * for one that only reads; an edit's file; anything else's folder (`here`, when known) and the paths it names. For
 * telling who else wrote in a folder while a turn ran (Engine.othersIn).
 */
export function writesOf(call: { id?: string; name: string; input?: Record<string, unknown>; category?: string }, here?: string): { files: string[]; named: string[] } {
    const none = { files: [], named: [] };
    if (call.category === "read" || call.category === "network" || SPAWNS_AGENT.has(call.name) || MOVES.has(call.name)) return none;
    const e: Extract<AgentEvent, { type: "tool_start" }> = { type: "tool_start", call: { type: "tool_call", id: call.id ?? "", name: call.name, input: call.input ?? {} }, title: call.name };
    if (readsOnly(e)) return none;
    const moved = ranIn(e, here);
    here = moved.here;
    const files = editedBy(moved.e, here);
    return files.length ? { files, named: [] } : { files: [], named: [...(here ? [here] : []), ...reachedBy(moved.e, here)] };
}

/** An agent CLI's tools that only read or look things up, by the names its calls are shown with. */
export const CLI_READS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead", "WebFetch", "WebSearch", "BashOutput", "TaskOutput", "TodoWrite", "ToolSearch", "Sleep"]);

/** The calls that start a sub-agent (Cavvy's, Claude Code's). */
export const SPAWNS_AGENT = new Set(["Task", "Agent", DELEGATE_TOOL]);

/**
 * Where a command runs: a shell command that begins by moving (`cd <folder> && …`, as Codex shows one run elsewhere) runs
 * there, the rest of it read from there (the call, without the move).
 */
export function ranIn(e: Extract<AgentEvent, { type: "tool_start" }>, here?: string): { e: Extract<AgentEvent, { type: "tool_start" }>; here?: string } {
    const command = (e.call.input as { command?: unknown } | undefined)?.command;
    if (!SHELL_TOOL.test(e.call.name) || typeof command !== "string") return { e, here };
    const m = /^\s*cd\s+("[^"$`]*"|'[^']*'|[^\s;&|$`'"]+)\s*&&\s*/.exec(command);
    if (!m) return { e, here };
    const dir = m[1]!.replace(/^(["'])(.*)\1$/, "$2");
    const at = isAbsolute(dir) ? dir : here ? resolve(here, dir) : undefined;
    return { e: { ...e, call: { ...e.call, input: { ...(e.call.input as Record<string, unknown>), command: command.slice(m[0].length) } } }, here: at ?? here };
}

/** The calls that only move the agent to another worktree: they write nothing there. */
export const MOVES = new Set(["EnterWorktree", "ExitWorktree"]);

/** The tools that write one file, at the path they name: what they change is that file and nothing else. */
export const FILE_EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/**
 * What a writing call reaches (TurnSnapshots.reach): a file edit, just its file; anything else, the folder it runs in
 * (`here`, when known) and every path it names, since what it changes there can't be told from its input.
 */
export function reachFrom(snapshots: TurnSnapshots, e: Extract<AgentEvent, { type: "tool_start" }>, here?: string) {
    ({ e, here } = ranIn(e, here));
    const files = editedBy(e, here);
    if (files.length) snapshots.reach(files, "file");
    else snapshots.reach([...(here ? [here] : []), ...reachedBy(e, here)]);
}

/** The files a call that writes just them names (FILE_EDITS), absolute or relative to `here`. */
export function editedBy(e: AgentEvent, here?: string): string[] {
    if (e.type !== "tool_start" || !FILE_EDITS.has(e.call.name)) return [];
    const input = (e.call.input ?? {}) as Record<string, unknown>;
    const out: string[] = [];
    // One change of several files (Codex's): all of them.
    const many = e.files ?? [];
    for (const v of [...["file_path", "notebook_path", "filePath", "path"].map((k) => input[k]), ...many]) {
        if (typeof v !== "string" || !v) continue;
        // As the file tools take it: ~/… is the home folder.
        if (v.startsWith("~/")) out.push(join(homedir(), v.slice(2)));
        else if (v.startsWith("~")) continue;
        else if (isAbsolute(v)) out.push(v);
        else if (here) out.push(resolve(here, v));
    }
    return out;
}

/** The paths a tool call names (absolute, or relative to `here` when that's known), a sub-agent's nested ones too; none for one that only reads. */
export function reachedBy(e: AgentEvent, here?: string): string[] {
    if (e.type === "subagent") return reachedBy(e.event);
    if (e.type !== "tool_start" || readsOnly(e)) return [];
    const input = (e.call.input ?? {}) as Record<string, unknown>;
    const out = toolPaths({ name: e.call.name, input }, undefined, here);
    const named = (v: unknown) => {
        if (typeof v === "string" && v && !isAbsolute(v) && !v.startsWith("~") && here) out.push(resolve(here, v));
    };
    // An agent CLI's own tools name theirs their own way too (ACP's filePath, filepath, target_file; OpenCode's parentDir).
    for (const k of ["file_path", "notebook_path", "path", "cwd", "workdir", "filePath", "filepath", "target_file", "parentDir"]) {
        const v = input[k];
        if (typeof v === "string" && isAbsolute(v)) out.push(v);
        else named(v);
    }
    // A command's other paths too (`printf … > /a/worktree/file`, `--out=dir/file`): read or written, its words don't
    // say which, but a turn whose commands only read is left out already (readsOnly).
    if (typeof input.command === "string" && SHELL_TOOL.test(e.call.name)) {
        for (const w of shellWords(input.command)) {
            const p = w.replace(/^(?:[A-Za-z0-9_-]*=|\d*[<>]+[&|]?|&>>?)/, "");
            if (!p.includes("/") || /[$`]/.test(p)) continue;
            if (isAbsolute(p)) out.push(p);
            else named(p);
        }
    }
    return out;
}

/** The tools whose `command` is a shell's (toolPaths). */
export const SHELL_TOOL = /^(Bash|Shell|shell|exec_command)$/;

/** The server of an MCP tool's name (mcp__server__tool). */
export function mcpServerOf(name: string): string | undefined {
    return name.match(/^mcp__(.+?)__/)?.[1];
}
