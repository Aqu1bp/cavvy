// Every command a line can run, bodies and wrapped commands included, with the folder each runs in.

import { statSync } from "fs";
import { resolve } from "path";
import { SHELLS, shellWord, runs, effectiveArgv, runLevels, type CommandBudget } from "./command-words";
import { analyzeCommand, type SimpleCommand } from "./shell-scan";

/**
 * A cd/pushd whose destination is its one operand, spelled out. Not `cd $DIR`,
 * `cd -`, `cd ~x`, `cd pri*`, `pushd +1` (the directory stack), or zsh's
 * `cd old new` (which swaps text in the current path).
 */
export function cdDestination(argv: string[], text: string): string | undefined {
    if (argv[0] !== "cd" && argv[0] !== "pushd") return undefined;
    let i = 1;
    while (/^-[PL]+$/.test(argv[i] ?? "")) i++;
    if (argv[i] === "--") i++;
    const to = argv[i];
    return to !== undefined && argv.length === i + 1 && !/^[-~+]|\$|[*?[]/.test(to) && !/\$/.test(text) ? to : undefined;
}

/** Find case's structural `in`, past a quoted or substituted selector. */
function caseHeader(text: string): { end: number; found: boolean } | undefined {
    const start = /^case[ \t]+/.exec(text)?.[0].length;
    if (start === undefined) return undefined;
    let quote: string | undefined;
    let depth = 0;
    for (let i = start; i < text.length; i++) {
        const ch = text[i]!;
        if (ch === "\\" && quote !== "'") { i++; continue; }
        if (quote) {
            if (ch === quote) quote = undefined;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
        if (ch === "(") depth++;
        else if (ch === ")") depth = Math.max(0, depth - 1);
        else if (!depth && i > start && /[ \t]/.test(text[i - 1]!) && text.slice(i, i + 2) === "in" && (i + 2 === text.length || /[ \t]/.test(text[i + 2]!))) {
            let end = i + 2;
            while (text[end] === " " || text[end] === "\t") end++;
            return { end, found: true };
        }
    }
    return { end: text.length, found: false };
}

/** Bodies are extra evidence for protective checks, never grounds for approving shell syntax. */
function commandBodies(original: SimpleCommand[], budget: CommandBudget): { commands: SimpleCommand[]; compoundAt: number } {
    const commands: SimpleCommand[] = [];
    const cases: ("in" | "pattern" | "body")[] = [];
    let compoundAt = -1;
    for (const c of original) {
        let text = c.text;
        if (/^;;|^;&/.test(c.after ?? "") && cases.length) cases[cases.length - 1] = "pattern";
        for (let n = 0; n < 32; n++) {
            if (--budget.commands < 0) { budget.exhausted = true; return { commands: original, compoundAt: -1 }; }
            const header = cases.at(-1) === "pattern" ? undefined : caseHeader(text);
            if (header) {
                cases.push(header.found ? "pattern" : "in");
                text = text.slice(header.end);
            } else if (/^esac(?:[ \t]|$)/.test(text)) {
                cases.pop();
                text = text.replace(/^esac[ \t]*/, "");
            } else if (cases.at(-1) === "in" && /^in(?:[ \t]|$)/.test(text)) {
                cases[cases.length - 1] = "pattern";
                text = text.replace(/^in[ \t]*/, "");
            } else if (cases.at(-1) === "pattern") {
                // A pattern can contain quoted ')' and alternatives split at '|'.
                const end = text.match(/^(?:'[^']*'|"[^"]*"|\\.|[^)'"\\])*\)/);
                if (!end) { text = ""; break; }
                cases[cases.length - 1] = "body";
                text = text.slice(end[0].length).trimStart();
            } else {
                const prefix = /^(?:(?:if|then|elif|else|while|until|do|done|fi|!)(?:[ \t]+|$)|(?:function[ \t]+[\w.-]+(?:[ \t]*\(\))?|[\w.-]+[ \t]*\(\))[ \t]*|[{}](?:[ \t]+|$)|[()])/.exec(text);
                if (!prefix) {
                    if (/^(for|select)(?:[ \t]|$)/.test(text)) text = "";
                    else break;
                } else text = text.slice(prefix[0].length).trimStart();
            }
            if (compoundAt < 0) compoundAt = commands.length;
            if (n === 31) budget.exhausted = true;
        }
        if (text !== c.text && compoundAt < 0) compoundAt = commands.length;
        if (text) commands.push(...(text === c.text ? [c] : analyzeCommand(text, true).commands.map((body) => ({ ...body, stdinScripts: c.stdinScripts }))));
    }
    return { commands, compoundAt };
}

/** The programs find may execute, including multiple -exec primaries. */
function findCommands(argv: string[], budget: CommandBudget): { argv: string[]; changesDir: boolean }[] {
    const out: { argv: string[]; changesDir: boolean }[] = [];
    for (let i = 1; i < argv.length; i++) {
        if (!/^-(exec|execdir|ok|okdir)$/.test(argv[i]!)) continue;
        // Overlapping candidates can otherwise rebuild quadratic suffixes.
        if (--budget.commands < 0 || out.length >= 64) { budget.exhausted = true; break; }
        const start = i + 1;
        const changesDir = argv[i]!.endsWith("dir");
        let end = start;
        while (end < argv.length && argv[end] !== ";" && !(argv[end] === "+" && argv[end - 1] === "{}")) end++;
        // An earlier -exec may be another primary's operand (`-name -exec`).
        // Retain every candidate, as the legacy destructive check did.
        out.push({ argv: argv.slice(start, end), changesDir });
    }
    return out;
}

/** A shell reading commands from stdin, rather than a -c argument or file. */
function shellReadsStdin(argv: string[]): boolean {
    if (!runs(argv[0], ...SHELLS)) return false;
    let stdin = false;
    let noexec = false;
    for (let i = 1; i < argv.length; i++) {
        const a = argv[i]!;
        if (a === "--help" || a === "--version" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) return false;
        if (a === "--") return !noexec && (stdin || i === argv.length - 1);
        if (a === "-" || !/^[-+]/.test(a)) return !noexec && (stdin || a === "-");
        if (/^[-+][a-zA-Z]*n[a-zA-Z]*$/.test(a)) noexec = a[0] === "-";
        if ((a === "-o" || a === "+o") && argv[i + 1] === "noexec") noexec = a === "-o";
        if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(a)) stdin = true;
        if (["-o", "+o", "-O", "+O", "--rcfile", "--init-file"].includes(a)) i++;
    }
    return !noexec;
}

export const ANALYSIS_LIMIT = "unknown command effects (shell analysis incomplete; needs review)";

type LocatedCommand = { argv: string[]; programs: string[][]; dir: string | null | undefined; text: string };

type LocatedCommands = LocatedCommand[] & { exhausted: boolean };

/**
 * Commands and the directories they may run in, through wrappers, compound
 * bodies and literal shell scripts. null means a directory we can't settle.
 * Keep this protective view separate from the syntax used by allow/read-only
 * checks: seeing a loop's body doesn't make the loop safe to approve.
 * legacyDestructive retains origin/main's destructive-only recursion (including
 * its original cwd and lexer view of data). It must not drive new body discovery
 * or access/config checks: those would turn harmless quoted data into commands.
 */
export function commandsWithDirs(cmd: string, cwd: string | undefined, legacyDestructive = false): LocatedCommands {
    const out: LocatedCommands = Object.assign([], { exhausted: false });
    // Operands and data bytes do not consume this budget. Wrappers, extracted
    // commands and recursive scripts do; this admits hundreds of real commands.
    const budget: CommandBudget = { commands: 4096, maxDepth: 4, exhausted: false };
    const seen = new Map<string, number>();
    const emitted = new Set<string>();
    const visit = (script: string, initial: string | null | undefined, depth: number) => {
        const key = JSON.stringify({ script, dir: initial });
        // A shallower visit has at least as much depth available. Keep directories
        // in the key: the same checkout/push can mean different things after cd.
        if ((seen.get(key) ?? Infinity) <= depth) return;
        // The old destructive recursion stopped at four levels without adding a flag.
        if (legacyDestructive && depth > budget.maxDepth) return;
        if (depth > budget.maxDepth || budget.commands <= 0) {
            budget.exhausted = true;
            return;
        }
        seen.set(key, depth);
        if (legacyDestructive) budget.commands--;
        const analysis = analyzeCommand(script);
        const executable = legacyDestructive ? analysis : analyzeCommand(script, true);
        const body = legacyDestructive ? { commands: analysis.commands, compoundAt: -1 } : commandBodies(executable.commands, budget);
        const uncertain = body.compoundAt >= 0 && body.commands.slice(body.compoundAt).some((c) => /^(cd|pushd)$/.test(effectiveArgv(c.argv)[0] ?? ""));
        const children: [string, string | null | undefined, number][] = [];
        const collect = (commands: SimpleCommand[], supplemental: boolean) => {
            let dir = initial;
            let guardedDir = false;
            for (const [index, c] of commands.entries()) {
                // Within an && chain, reaching the next command proves cd
                // succeeded (an earlier mkdir/clone may create its target).
                // Outside that chain it may have failed, leaving the old cwd.
                if (guardedDir && c.after !== "&&") { dir = null; guardedDir = false; }
                if (supplemental && uncertain && index === body.compoundAt) dir = null;
                if (supplemental && !legacyDestructive && --budget.commands < 0) { budget.exhausted = true; return; }
                const argv = effectiveArgv(c.argv);
                if (argv[0] === "cd" || argv[0] === "pushd") {
                    const to = cdDestination(argv, c.text);
                    if (supplemental && !legacyDestructive && dir === undefined) dir = null;
                    if (dir !== undefined) {
                        dir = dir === null || to === undefined ? null : resolve(dir, to);
                        if (supplemental && !legacyDestructive && dir !== null) {
                            try { if (!statSync(dir).isDirectory()) guardedDir = true; }
                            catch { guardedDir = true; }
                        }
                    }
                    continue;
                }
                const id = JSON.stringify({ text: c.text, argv: c.argv, dir });
                const levels = runLevels(c.argv, depth, supplemental && !legacyDestructive ? budget : undefined);
                const programs = levels.map((l) => l.argv);
                if (!emitted.has(id)) {
                    emitted.add(id);
                    out.push({ argv, programs, dir, text: c.text });
                }
                if (!supplemental) continue;
                for (const [level, args] of programs.entries()) {
                    const childDepth = legacyDestructive ? depth + 1 : levels[level]!.depth! + 1;
                    const childDir = legacyDestructive ? cwd : dir;
                    if (!legacyDestructive && (shellReadsStdin(args) || runs(args[0], "eval") || (runs(args[0], "source", ".") && args[1] === "/dev/stdin"))) {
                        for (const data of c.stdinScripts ?? []) children.push([data, dir, childDepth]);
                    }
                    // Only expand the first parallel template. Recursing through
                    // every overlapping suffix multiplies work without new evidence.
                    if (!legacyDestructive && runs(args[0], "parallel") && programs[level + 1]) {
                        const inner = programs[level + 1]!;
                        const end = inner.findIndex((a) => /^:::+$|^::::$/.test(a));
                        children.push([inner.slice(0, end < 0 ? undefined : end).join(" "), dir, childDepth]);
                        break;
                    }
                    if (runs(args[0], ...SHELLS)) {
                        const at = args.findIndex((a, i) => i > 0 && (legacyDestructive ? /^-[a-zA-Z]*c$/ : /^-[a-zA-Z]*c[a-zA-Z]*$/).test(a));
                        if (at > 0 && args[at + 1] !== undefined) children.push([args[at + 1]!, childDir, childDepth]);
                    }
                    if (runs(args[0], "eval")) children.push([args.slice(1).join(" "), childDir, childDepth]);
                    if (runs(args[0], "find")) for (const inner of findCommands(args, budget)) {
                        children.push([inner.argv.map(shellWord).join(" "), !legacyDestructive && inner.changesDir ? null : childDir, childDepth]);
                    }
                }
            }
        };
        // Preserve the entire legacy view, including directory tracking, before
        // appending extra evidence. Parser state can never delete that view.
        if (!legacyDestructive) collect(analysis.commands, false);
        collect(body.commands, true);
        for (const [inner, dir, childDepth] of children) visit(inner, dir, childDepth);
    };
    visit(cmd, cwd, 0);
    out.exhausted = budget.exhausted;
    return out;
}
