// A command's row (Activity.tsx CommandCard): what it says folded (its label, its exit, its tally), and its
// command highlighted when it's opened. Find (find.ts) counts the same words the row shows.

import type { BackgroundTaskInfo, ToolBlock } from "../server/protocol";
import { stripAnsi } from "../util/ansi";
import { commandDescription } from "./tool-words";

/** Lines that run nothing worth naming: blank, a comment, a shell option (`set -e`, `set -euo pipefail`). */
const NOISE = /^(?:#.*|set(?:\s+[-+][a-zA-Z]+(?:\s+[a-z]+)?)+)?$/;

/**
 * A script's commands, one each: past a cd to where it runs ("cd '/repo' && bun test" is "bun test"; a cd on its
 * own line goes too), without the
 * lines that say nothing, a line continued (a trailing backslash, a leading && or |) joined to its command, up to a
 * heredoc, whose body isn't commands.
 */
export function commandParts(command: string): string[] {
    const parts: string[] = [];
    let carry = "";
    for (const raw of command.trim().split("\n")) {
        const line = raw.trim();
        if (line.endsWith("\\")) {
            carry += `${line.slice(0, -1).trimEnd()} `;
            continue;
        }
        const whole = (carry + line).trim();
        carry = "";
        if (NOISE.test(whole)) continue;
        if (parts.length && /^(?:&&|\|\|?)/.test(whole)) parts[parts.length - 1] += ` ${whole}`;
        else parts.push(whole);
        if (/<<-?\s*['"]?\w/.test(whole)) break;
    }
    if (carry.trim()) parts.push(carry.trim());
    // A cd on a line of its own says where the rest runs, not what it does.
    if (parts.length > 1 && /^cd\s+(?:'[^']*'|"[^"]*"|[^\s;&|'"]+)$/.test(parts[0]!)) parts.shift();
    if (parts[0]) parts[0] = /^cd\s+(?:'[^']*'|"[^"]*"|[^\s;&|'"]+)\s*&&\s*(\S.*)$/.exec(parts[0])?.[1] ?? parts[0];
    return parts;
}

/** A command's first step, short: its first command (commandParts) up to a pipe, an &&, an || or a `;` outside quotes. */
export function firstStep(command: string): string | undefined {
    const first = commandParts(command)[0];
    if (!first) return undefined;
    let quote = "";
    for (let i = 0; i < first.length; i++) {
        const c = first[i]!;
        if (quote) {
            if (c === "\\" && quote === '"') i++;
            else if (c === quote) quote = "";
        } else if (c === "\\") i++;
        else if (c === "'" || c === '"') quote = c;
        else if (c === ";" || c === "|" || (c === "&" && first[i + 1] === "&")) return first.slice(0, i).trim() || undefined;
    }
    return first;
}

/** What the live line says of a command under way after its label: nothing when its description is the label, else its first step. */
export function liveCommand(t: ToolBlock): string | undefined {
    return commandDescription(t) ? undefined : firstStep(String(t.input?.command ?? ""));
}

/**
 * What a command's row says folded: what it's for (Claude Code's description), or, with none (Codex), the command
 * itself (commandParts), "; " between its commands: the row cuts it to its width. Its first line alone was often
 * only `set +e` or `pwd`.
 */
export function commandLabel(t: ToolBlock): string | undefined {
    const description = commandDescription(t);
    if (description) return description;
    return commandParts(String(t.input?.command ?? "")).join("; ") || undefined;
}

/** The exit code a failed command's output reports ("Exit code: 1", Codex's "Exit code 1"), the last one said. */
export function exitCode(t: Pick<ToolBlock, "output" | "summary">): number | undefined {
    const text = `${t.summary ?? ""}\n${(t.output ?? "").slice(-4096)}`;
    let code: number | undefined;
    for (const m of text.matchAll(/\bExit code:? (-?\d+)\b/g)) code = Number(m[1]);
    return code;
}

/** A test run's tally ("14 pass") when its output ends with one: said on a command that passed. */
export function passTally(t: Pick<ToolBlock, "output">): string | undefined {
    const lines = stripAnsi(t.output ?? "").split("\n");
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i--) {
        const m = /^\s*(\d+ pass)\b/.exec(lines[i]!);
        if (m) return m[1];
    }
    return undefined;
}

/**
 * The words a command's row says after the command (find counts them): its summary ("Timed out",
 * "(no output)"), "Declined", or nothing. What the row says otherwise isn't repeated: a failure's
 * "Exit code 1" (the row's "Exit 1"), a background start's "Running in background as bash_1" (its tag).
 */
export function commandMeta(t: Pick<ToolBlock, "status" | "summary" | "input">): string | undefined {
    if (t.status === "denied") return "Declined";
    if (t.status === "error" && /^Exit code:? -?\d+$/.test(t.summary ?? "")) return undefined;
    if (t.input?.run_in_background === true && /\bbackground\b/i.test(t.summary ?? "")) return undefined;
    return t.summary || undefined;
}

/**
 * What a finished command printed, as its row shows it opened: cleaned of terminal codes, without trailing
 * blank lines, nor the exit code the tool adds at the end of a failure ("Exit code: 1"), which the row's
 * footer says. A command that succeeded keeps every line, even one that reads like that trailer (the tool
 * only adds it for a nonzero exit, so there it's the command's own output).
 */
export function outputLines(output: string | undefined, failed = false): string[] {
    if (!output) return [];
    const lines = stripAnsi(output).split(/\r\n|\r|\n/);
    const trim = () => {
        while (lines.length && !lines.at(-1)!.trim()) lines.pop();
    };
    trim();
    if (failed && /^Exit code:? -?\d+$/.test(lines.at(-1)?.trim() ?? "")) {
        lines.pop();
        trim();
    }
    return lines;
}

/** A command the server cut short on its way here (inputs over 4,000 characters, src/server/diffs.ts trimInput): not the whole command, so not one to copy. */
export function commandCut(command: string): boolean {
    return /\n… \(\d+ more characters\)$/.test(command);
}

/** How far apart a Cavvy shell's start and its call's start can be and still be the same run (the call returns once the shell is up). */
const SHELL_START_SLACK_MS = 10_000;

/**
 * The background task a command started: the one linked to its call (Claude Code's, Codex's), else, for a
 * Cavvy shell (which isn't linked), the shell its result names ("Started background shell bash_1", "Running in background as bash_1").
 */
export function taskOf(t: Pick<ToolBlock, "id" | "input" | "summary" | "output" | "startedAt" | "durationMs">, tasks: readonly BackgroundTaskInfo[]): BackgroundTaskInfo | undefined {
    const linked = tasks.find((x) => x.toolUseId === t.id);
    if (linked || t.input?.run_in_background !== true) return linked;
    const said = `${t.summary ?? ""}\n${(t.output ?? "").slice(0, 400)}`;
    const id = /\b(?:background shell|in background as) (\S+?)[\s.,]/.exec(`${said} `)?.[1];
    // Shell ids are counted per Cavvy process (bash_1, bash_2, …), so after a restart a new shell can have
    // an old call's id: the shell must also have started while this call ran, or a Stop here would stop it.
    const at = t.startedAt;
    if (!id || at === undefined) return undefined;
    const until = at + (t.durationMs ?? 0) + SHELL_START_SLACK_MS;
    return tasks.find((x) => x.id === id && !x.toolUseId && x.kind === "shell" && x.startedAt >= at - 1000 && x.startedAt <= until);
}
