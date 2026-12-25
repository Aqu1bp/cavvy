// The words of one command: what runs behind wrappers and assignments (`env`, `sudo`, `time`), and the names a
// program can go by.

import { spellings, CASE_INSENSITIVE_FS } from "../util/files";

/**
 * Strip leading env assignments (FOO=bar cmd) and wrappers like `time`. For
 * what can approve a command (allow rules, the read-only check), so only the
 * plain forms, spelled exactly: `command -v x` looks x up, it doesn't run it.
 */
export function effectiveArgv(argv: string[]): string[] {
    let i = 0;
    while (i < argv.length) {
        if (ASSIGNMENT.test(argv[i]!) || argv[i] === "time" || argv[i] === "nice") { i++; continue; }
        if (argv[i] === "command" && !/^-/.test(argv[i + 1] ?? "")) { i++; continue; }
        if (argv[i] === "command" && argv[i + 1] === "-p" && !/^-/.test(argv[i + 2] ?? "")) { i += 2; continue; }
        break;
    }
    return argv.slice(i);
}

/**
 * The names a program word can run as: its base name, and on a
 * case-insensitive volume its other spellings too, since the shell finds
 * /bin/rm for `RM` and /bin/sh for `ſh` there (builtins and keywords, which
 * the shell itself matches exactly, aren't found that way, but treating
 * `EVAL` like eval only ever asks more). For checks that protect.
 */
export function programNames(word: string): string[] {
    const base = word.slice(word.lastIndexOf("/") + 1);
    return [...new Set([base, ...spellings(base)])];
}

/** Does the program word run one of these programs, in any spelling the volume finds it by? */
export function runs(word: string | undefined, ...names: string[]): boolean {
    return word !== undefined && programNames(word).some((n) => names.includes(n));
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Programs that run another one named after their own options, which they
 * read up to the first word that isn't one (they all stop there). `short`
 * and `long`: the options that take a value, the rest of a short cluster or
 * else the next word (a long one by any prefix, as getopt_long takes them);
 * `attached`: ones whose value can only be the rest of the cluster (GNU
 * xargs's -e, -i, -l). Options of GNU's, BSD's and sudo's own are all
 * counted: one a program doesn't have makes it fail. `operands`: words
 * before the program (timeout's duration). `split`: env's -S, whose value
 * is more arguments. `query`: options that make it look the program up
 * instead (`command -v`).
 */
interface Wrapper {
    short: string;
    attached?: string;
    long?: string[];
    operands?: number;
    split?: { short: string; long: string };
    query?: string;
}

export const TIMEOUT: Wrapper = { short: "sk", long: ["signal", "kill-after"], operands: 1 };

export const WRAPPERS = new Map<string, Wrapper>([
    ["time", { short: "of", long: ["output", "format"] }],
    ["nice", { short: "n", long: ["adjustment"] }],
    ["nohup", { short: "" }],
    ["command", { short: "", query: "vV" }],
    ["builtin", { short: "" }],
    ["exec", { short: "a" }],
    ["env", { short: "uPCa", long: ["unset", "chdir", "argv0"], split: { short: "S", long: "split-string" } }],
    ["timeout", TIMEOUT],
    ["gtimeout", TIMEOUT],
    ["parallel", { short: "jSaNnLsdI", long: ["jobs", "sshlogin", "arg-file", "max-args", "max-lines", "delimiter", "colsep", "replace", "tagstring", "results", "joblog", "workdir"] }],
    ["xargs", { short: "aEILnsPdJRS", attached: "eil", long: ["arg-file", "delimiter", "max-args", "max-procs", "max-chars", "process-slot-var"] }],
    ["sudo", { short: "aCcDgpRrTtUu", attached: "h", long: ["user", "group", "close-from", "chdir", "chroot", "host", "prompt", "role", "type", "command-timeout", "other-user", "login-class", "auth-type"] }],
    ["doas", { short: "aCu" }],
    ["stdbuf", { short: "ioe", long: ["input", "output", "error"] }],
    ["caffeinate", { short: "tw" }],
]);

export function wrapperOf(word: string | undefined): Wrapper | undefined {
    if (word === undefined) return undefined;
    for (const n of programNames(word)) {
        const w = WRAPPERS.get(n);
        if (w) return w;
    }
    return undefined;
}

const ENV_ESCAPES: Record<string, string> = { f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "#": "#", $: "$", '"': '"', "'": "'", "\\": "\\" };

/**
 * The words env -S makes of its string, as macOS's env(1) describes it
 * (GNU's follows the same rules): spaces and tabs separate, and so do
 * newlines, returns, vertical tabs and form feeds (tried); '…' keeps all
 * but \' and \\; "…" and bare text take the escapes, \_ being a space
 * inside "…" and a separator outside; \c ends the string, as does a word
 * that starts with #. ${NAME} (env's own environment) is left as written.
 * Text env would refuse (an open quote, an unknown escape) is split at
 * whitespace and \_ instead, so it's still looked at.
 */
function envSplit(s: string): string[] {
    const loose = () => s.split(/\s|\\_/).filter(Boolean);
    const words: string[] = [];
    let cur: string | undefined;
    const end = () => {
        if (cur !== undefined) words.push(cur);
        cur = undefined;
    };
    for (let i = 0; i < s.length; i++) {
        const ch = s[i]!;
        if (/[ \t\n\r\v\f]/.test(ch)) end();
        else if (ch === "#" && cur === undefined) break;
        else if (ch === "'" || ch === '"') {
            let w = cur ?? "";
            for (i++; i < s.length && s[i] !== ch; i++) {
                if (s[i] !== "\\") {
                    w += s[i];
                    continue;
                }
                const e = s[i + 1];
                if (ch === "'") w += e === "'" || e === "\\" ? s[++i] : "\\";
                else if (e === "_") (w += " "), i++;
                else if (e !== undefined && ENV_ESCAPES[e] !== undefined) (w += ENV_ESCAPES[e]), i++;
                else return loose();
            }
            if (i >= s.length) return loose();
            cur = w;
        } else if (ch === "\\") {
            const e = s[++i];
            if (e === "_") end();
            else if (e === "c") break;
            else if (e !== undefined && ENV_ESCAPES[e] !== undefined) cur = (cur ?? "") + ENV_ESCAPES[e];
            else return loose();
        } else cur = (cur ?? "") + ch;
    }
    end();
    return words;
}

/**
 * Every program a simple command runs, for the checks that protect (deny and
 * ask rules, catastrophic commands, deletions): the command past its env
 * assignments, then, through each wrapper (`env`, `exec`, `nohup`, `nice -n 5`,
 * `command -p`, `timeout 5`, `xargs -n 1`, `sudo -u x`, in any spelling), the
 * one it runs. `at` is where it starts in argv (-1 for one that env -S's
 * string gave, whose levels come last and start with that env's own).
 */
export function runLevels(argv0: string[], depth = 0, budget?: CommandBudget): { argv: string[]; at: number; depth?: number }[] {
    const out: { argv: string[]; at: number; depth?: number }[] = [];
    let at = 0;
    for (let n = 0; n < 16 && at < argv0.length; n++) {
        while (at < argv0.length && ASSIGNMENT.test(argv0[at]!)) at++;
        if (at >= argv0.length) break;
        if (budget && --budget.commands < 0) { budget.exhausted = true; return out; }
        const argv = argv0.slice(at);
        out.push({ argv, at: depth ? -1 : at, ...(budget ? { depth } : {}) });
        const w = wrapperOf(argv[0]);
        if (!w) return out;
        const env = runs(argv[0], "env");
        let operands = w.operands ?? 0;
        let optsDone = false;
        let script: string | undefined;
        let j = 1;
        for (; j < argv.length && script === undefined; j++) {
            const a = argv[j]!;
            if (!optsDone && a === "--") optsDone = true;
            else if (env && (ASSIGNMENT.test(a) || (!optsDone && a === "-"))) continue;
            else if (!optsDone && a.startsWith("--")) {
                const eq = a.indexOf("=");
                const name = a.slice(2, eq < 0 ? undefined : eq);
                if (w.split?.long.startsWith(name)) script = eq < 0 ? (argv[++j] ?? "") : a.slice(eq + 1);
                else if (eq < 0 && w.long?.some((l) => l.startsWith(name))) j++;
            } else if (!optsDone && a.startsWith("-") && a.length > 1) {
                // A cluster: the first option that takes a value takes the rest of the word, or the next word.
                for (let k = 1; k < a.length; k++) {
                    const ch = a[k]!;
                    if (w.query?.includes(ch)) return out;
                    if (w.attached?.includes(ch)) break;
                    const split = w.split?.short === ch;
                    if (!split && !w.short.includes(ch)) continue;
                    const value = k + 1 < a.length ? a.slice(k + 1) : argv[++j];
                    if (split) script = value ?? "";
                    break;
                }
            } else if (operands > 0) operands--;
            else break;
        }
        if (script !== undefined) {
            // `env -S 'rm -rf' ~` runs `rm -rf ~`: env goes on with the string's words, then the rest.
            if (depth < (budget?.maxDepth ?? 4)) {
                out.push(...runLevels([argv[0]!, ...envSplit(script), ...argv.slice(j)], depth + 1, budget));
            } else if (budget) budget.exhausted = true;
            return out;
        }
        at += j;
    }
    if (budget && at < argv0.length) budget.exhausted = true;
    return out;
}

// Variables that only change formatting. Anything else (GIT_EXTERNAL_DIFF,
// PAGER, LD_PRELOAD, NODE_OPTIONS, ...) can make a harmless command run code.
// COLUMNS and LINES are integers to zsh, which evaluates their value as
// arithmetic: `COLUMNS='PATH=0'` empties PATH, `COLUMNS='a[$(cmd)]'` runs cmd.
// So only a number, written out.
const SAFE_ENV = /^(?:(?:LANG|LANGUAGE|LC_[A-Z]+|TZ|NO_COLOR|FORCE_COLOR|CLICOLOR|CLICOLOR_FORCE|TERM)=|(?:COLUMNS|LINES)=\d*$)/;

/** True when every leading `NAME=value` (including after time/nice/command) is a formatting-only variable. */
export function onlySafeAssignments(argv: string[]): boolean {
    let i = 0;
    while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i]!)) {
        if (!SAFE_ENV.test(argv[i]!)) return false;
        i++;
    }
    const rest = argv.slice(i);
    if (rest[0] === "time" || rest[0] === "nice" || (rest[0] === "command" && !/^-/.test(rest[1] ?? ""))) return onlySafeAssignments(rest.slice(1));
    if (rest[0] === "command" && rest[1] === "-p" && !/^-/.test(rest[2] ?? "")) return onlySafeAssignments(rest.slice(2));
    return true;
}

/**
 * A path pattern for text that `spellings` folded: on a case-insensitive
 * volume `~/.AWS/credentials` and `~/.CAVVY` name the real thing, and the
 * spellings are lower-cased, so the pattern ignores case too.
 */
export function anyCase(re: RegExp): RegExp {
    return CASE_INSENSITIVE_FS && !re.flags.includes("i") ? new RegExp(re.source, re.flags + "i") : re;
}

/** Shells whose `-c` script the checks look inside. */
export const SHELLS = ["sh", "bash", "zsh", "dash", "ksh"];

/** A word as the shell reads it back. */
export function shellWord(w: string): string {
    return /^[\w@%+=:,./~-]+$/.test(w) ? w : "'" + w.replace(/'/g, "'\\''") + "'";
}

// git's own options that take a value as the next word.
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source"]);

/** Where git's subcommand is in argv (argv[0] is git), past git's own options, and the `-C` directories on the way. */
export function gitSubcommand(argv: string[]): { index: number; dirs: string[] } {
    const dirs: string[] = [];
    let i = 1;
    while (i < argv.length && argv[i]!.startsWith("-")) {
        if (argv[i] === "-C") dirs.push(argv[i + 1] ?? "");
        i += GIT_VALUE_OPTS.has(argv[i]!) ? 2 : 1;
    }
    return { index: i, dirs };
}

export interface CommandBudget {
    commands: number;
    maxDepth: number;
    exhausted: boolean;
}
