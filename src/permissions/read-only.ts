// Which commands only read: what's allowed without asking.

import { readSmallFile } from "../util/files";
import { gitSubcommand, onlySafeAssignments, effectiveArgv } from "./command-words";
import { shellCommands, analyzeCommand, type SimpleCommand } from "./shell-scan";

// A program given by path only counts as a known read-only tool when it lives
// in a system directory; `./cat` could be anything the model just wrote.
export const SYSTEM_BIN = new Set(["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/usr/sbin", "/sbin"]);

const READ_ONLY_PROGRAMS = new Set([
    "ls", "cat", "head", "tail", "wc", "pwd", "echo", "printf", "which", "whereis", "type", "file", "stat", "du", "df",
    "tree", "grep", "egrep", "fgrep", "rg", "ag", "fd", "sort", "uniq", "cut", "tr", "diff", "cmp", "comm", "date", "cal",
    "whoami", "id", "uname", "hostname", "ps", "basename", "dirname", "realpath", "readlink", "jq", "nl", "column",
    "true", "false", "test", "[", "sleep", "cd", "md5", "md5sum", "shasum", "sha256sum", "sha1sum", "base64", "hexdump",
    "xxd", "od", "strings", "uptime", "sw_vers", "arch", "nproc", "lsof", "pgrep", "ping", "dig", "nslookup", "host",
    "man", "tldr", "seq", "expr", "bc", "yes", "printenv",
]);

const GIT_READ_ONLY = new Set([
    "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "check-ignore", "blame", "describe", "shortlog", "reflog",
    "grep", "cat-file", "merge-base", "name-rev", "for-each-ref", "show-ref", "whatchanged", "count-objects", "version",
]);

const ANY_VERSION_FLAG = ["--version", "-V", "--help", "-h"];

export const VERSION_FLAGS = new Set(ANY_VERSION_FLAG);

// Asking a well-known program for its version or help is harmless. Only
// dash forms (`rm help` deletes a file called "help"), and only for tools we
// know: `./deploy.sh --help` would just run the script.
const KNOWN_CLIS = new Set([
    "rustc", "rustup", "java", "javac", "tsc", "eslint", "prettier", "jest", "vitest", "pytest", "ruff", "black", "mypy",
    "gcc", "g++", "clang", "cmake", "bat", "yq", "curl", "wget", "ssh", "openssl", "sqlite3", "psql", "mysql", "php",
    "perl", "lua", "zig", "tar", "zip", "unzip", "gzip", "rsync", "ffmpeg", "bash", "zsh", "sh",
]);

/**
 * The version or help flags that, for that program, aren't: they read a script
 * from stdin and run it (`bash -h <<EOF`, `… | zsh -V`): to the shells they're
 * options (bash's -h remembers command locations), and python's -v is verbose.
 * Checked by running each flag here with stdin left open: these waited for it,
 * and ran a script given there. dash, which is sh on Debian and Ubuntu, takes
 * -V as its vi option (bash only rejects -V, so it's no loss there).
 * And those that run the project's own code before they answer: pytest's help
 * its conftest.py, yarn the release its settings name, prettier's -V (not a
 * flag of its) its config, mvn and rails what the project's folder gives them.
 */
const NOT_VERSION_FLAGS: Record<string, string[]> = {
    bash: ["-h", "-V"], sh: ["-h", "-V"], zsh: ["-h", "-V"], npx: ["-V"], python: ["-v"], python3: ["-v"],
    pytest: ["--help", "-h"], prettier: ["-V"], yarn: ANY_VERSION_FLAG, mvn: ANY_VERSION_FLAG, rails: ANY_VERSION_FLAG,
};

const versionFlag = (base: string, flag: string) => !NOT_VERSION_FLAGS[base]?.includes(flag);

const INTERPRETER_VERSION_FLAGS = new Set(["--version", "-v", "-V", "--help", "-h"]);

export const positional = (args: string[]) => args.filter((a) => !a.startsWith("-") || a === "-");

/** Like positional, with every word after a `--` counted, a dash first or not. */
export const operands = (args: string[]) => {
    const end = args.indexOf("--");
    return end < 0 ? positional(args) : [...positional(args.slice(0, end)), ...args.slice(end + 1)];
};

// sed commands that only print or edit the pattern space. `w`/`W` write
// files, `e` and `s///e` run commands, `r`/`R` read other files.
const SED_ADDR = String.raw`(?:\d+|\$|\/(?:[^\/\\]|\\.)*\/)`;

const SED_CMD = new RegExp(
    String.raw`^\s*(?:${SED_ADDR}(?:\s*,\s*(?:${SED_ADDR}|[+~]\d+))?)?\s*!?\s*(?:[pPl=dDnNgGhHxzq]|s\/(?:[^\/\\]|\\.)*\/(?:[^\/\\]|\\.)*\/[gpiImM0-9]*)?\s*$`,
);

function sedScriptSafe(script: string): boolean {
    return script.split(/[;\n{}]/).every((part) => SED_CMD.test(part));
}

// sed options that only change how it reads and prints. Any other is refused: BSD's -I and GNU's -i edit in
// place, -f reads a script we can't see, and -l takes a value to GNU's and none to BSD's, so what
// follows it could be the script or a file. GNU's also takes any start of a long one (`--in-pl`).
const SED_SHORT = /^[nErsuzH]$/;

const SED_LONG = new Set(["--quiet", "--silent", "--regexp-extended", "--separate", "--unbuffered", "--null-data", "--zero-terminated", "--posix", "--debug", "--sandbox"]);

function sedReadOnly(args: string[]): boolean {
    const scripts: string[] = [];
    let explicit = false;
    for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "--") break;
        if (a.startsWith("--")) {
            if (a === "--expression") {
                scripts.push(args[++i] ?? "");
                explicit = true;
            } else if (a.startsWith("--expression=")) {
                scripts.push(a.slice(13));
                explicit = true;
            } else if (!SED_LONG.has(a) && !/^--line-length=\d+$/.test(a)) return false;
            continue;
        }
        if (!a.startsWith("-") || a === "-") continue;
        // -e takes the script (attached or as the next argument).
        for (let k = 1; k < a.length; k++) {
            const c = a[k]!;
            if (c === "e") {
                const rest = a.slice(k + 1);
                scripts.push(rest || (args[++i] ?? ""));
                explicit = true;
                break;
            }
            if (!SED_SHORT.test(c)) return false;
        }
    }
    if (!explicit) {
        const first = positional(args)[0];
        if (first === undefined) return false;
        scripts.push(first);
    }
    return scripts.every(sedScriptSafe);
}

// Global git options that don't change what runs. `-c`, `--config-env`,
// `--exec-path=<dir>`, `-p` (pager) and friends can all execute commands.
const GIT_SAFE_GLOBAL = new Set(["--no-pager", "-P", "--no-optional-locks", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs"]);

// Print where git keeps its programs or docs and exit, before reading any config
// (checked against git 2.55: `git --exec-path status` prints the path, runs no status).
const GIT_PRINT_PATH = new Set(["--exec-path", "--html-path", "--man-path", "--info-path"]);

/** `--name` or `--name=value` where name is at least `min` letters of `option` (getopt and git take unambiguous abbreviations). */
function longPrefixOf(arg: string, option: string, min: number): boolean {
    if (!arg.startsWith("--")) return false;
    const name = arg.slice(2).split("=")[0]!;
    return name.length >= min && option.startsWith(name);
}

/** `git branch` options that only filter or format the listing. */
const BRANCH_DISPLAY = new Set(["-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--show-current", "-i", "--ignore-case", "--no-color", "--no-column", "--no-abbrev", "--omit-empty"]);

/** Filters that put `git branch` in list mode, with the commit they take (`--merged` and friends default to HEAD). */
const BRANCH_FILTERS = new Set(["--merged", "--no-merged", "--contains", "--no-contains", "--points-at"]);

/**
 * `git branch` that only lists. Its other words are patterns only in list
 * mode (--list, or a filter such as --merged, which takes a commit); without
 * one, `git branch -v name` and `git branch --sort=x name` create `name`.
 */
function gitBranchListsOnly(args: string[]): boolean {
    let list = false;
    let words = 0;
    for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "--") {
            words += args.length - i - 1;
            break;
        }
        if (!a.startsWith("-") || a === "-") {
            words++;
            continue;
        }
        if (BRANCH_DISPLAY.has(a)) continue;
        if (a === "--list" || /^-[arvil]*l[arvil]*$/.test(a)) {
            list = true;
            continue;
        }
        if (/^-[arvi]+$/.test(a)) continue;
        if (BRANCH_FILTERS.has(a)) {
            list = true;
            // The commit: --points-at needs one; the others take the next word unless it's an option.
            if (a === "--points-at" || (args[i + 1] !== undefined && !args[i + 1]!.startsWith("-"))) i++;
            continue;
        }
        const name = a.match(/^--([a-z-]+)=/)?.[1];
        if (name && BRANCH_FILTERS.has(`--${name}`)) {
            list = true;
            continue;
        }
        if (name && ["sort", "format", "color", "column", "abbrev"].includes(name)) continue;
        if (a === "--sort" || a === "--format") {
            i++;
            continue;
        }
        if (a === "--color" || a === "--column") continue;
        return false;
    }
    return list || words === 0;
}

function gitReadOnly(args: string[]): boolean {
    let i = 0;
    while (i < args.length && args[i]!.startsWith("-")) {
        if (args[i] === "-C") i += 2;
        else if (GIT_SAFE_GLOBAL.has(args[i]!)) i++;
        else return GIT_PRINT_PATH.has(args[i]!);
    }
    const sub = args[i];
    if (!sub) return false;
    const subArgs = args.slice(i + 1);
    // Options that write files or run programs even on read-only subcommands. git grep takes any
    // unambiguous start of a long option (`--open=sh` is --open-files-in-pager=sh), and -O after
    // other letters or a context count in one word (`-n1Osh`).
    if (subArgs.some((a) => /^--(output|ext-diff|open-files-in-pager)(=|$)/.test(a) || (sub === "grep" && (/^-[a-zA-Z0-9]*O/.test(a) || longPrefixOf(a, "open-files-in-pager", 2))))) return false;
    // Only its reading forms: expire, delete, drop and write change the reflogs. A ref without `show` is refused too,
    // as a new subcommand would look like one.
    if (sub === "help") return !subArgs.some((a) => /^-[a-z]*w/.test(a) || longPrefixOf(a, "web", 1)); // it opens the browser the config names
    if (sub === "reflog") return subArgs[0] === undefined || subArgs[0].startsWith("-") || ["show", "exists", "list"].includes(subArgs[0]);
    if (GIT_READ_ONLY.has(sub)) return true;
    if (sub === "branch") return gitBranchListsOnly(subArgs);
    if (sub === "remote") return subArgs.every((a) => a === "-v" || a === "--verbose") || ((subArgs[0] === "show" || subArgs[0] === "get-url") && subArgs.slice(1).every((a) => !a.startsWith("-") || a === "-n" || a === "--all" || a === "--push"));
    if (sub === "tag") return subArgs.length === 0 || subArgs.every((a) => a === "-l" || a === "--list" || a.startsWith("--sort") || a === "-n");
    if (sub === "stash") return subArgs[0] === "list" || subArgs[0] === "show";
    if (sub === "config") {
        const READ = ["--get", "--get-all", "--get-regexp", "--list", "-l"];
        const OK = [...READ, "--show-origin", "--show-scope", "--global", "--local", "--system", "--name-only", "-z", "--null", "--includes", "--no-includes"];
        return subArgs.some((a) => READ.includes(a)) && subArgs.every((a) => !a.startsWith("-") || OK.includes(a) || a.startsWith("--type=")) && positional(subArgs).length <= 2;
    }
    if (sub === "worktree") return subArgs[0] === "list";
    return false;
}

/**
 * The package managers' commands that only look things up. Any other word is a
 * script of package.json's to pnpm, yarn and bun (`bun ls`, `pnpm explain`), so
 * each has its own. pnpm runs the project's .pnpmfile.cjs for the ones it
 * leaves out here, and yarn the project's own copy of itself for every one.
 */
const PACKAGE_LOOKUPS: Record<string, string[]> = {
    npm: ["ls", "list", "view", "info", "outdated", "why", "explain", "audit"],
    pnpm: ["view", "info"],
    bun: ["list", "info", "outdated", "why", "audit"],
};

/** Is this single command free of side effects? */
export function isReadOnlySimple(argv0: string[]): boolean {
    if (!onlySafeAssignments(argv0)) return false;
    const argv = effectiveArgv(argv0);
    const prog = argv[0];
    if (!prog) return true;
    const slash = prog.lastIndexOf("/");
    if (slash >= 0 && !SYSTEM_BIN.has(prog.slice(0, slash))) return false;
    const base = prog.slice(slash + 1);
    const args = argv.slice(1);
    if (args.length === 1 && VERSION_FLAGS.has(args[0]!) && versionFlag(base, args[0]!) && (READ_ONLY_PROGRAMS.has(base) || TWO_WORD.has(base) || KNOWN_CLIS.has(base))) return true;
    // `printf -v 'a[$(cmd)]' x`: zsh evaluates the subscript.
    if (base === "printf" && args.some((a) => /^-[a-zA-Z]*v/.test(a))) return false;
    // zsh's stat builtin (zmodload zsh/stat) stores into the array -A or -H names: `stat -A 'a[$(cmd)]' f`.
    if (base === "stat" && args.some((a) => /^-[a-zA-Z]*[AH]/.test(a))) return false;
    if (base === "find") return !args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint|fprintf|fls)/.test(a));
    if (base === "sed") return sedReadOnly(args);
    // Long options can be shortened: `sort --o=f` writes f.
    if (base === "sort") return !args.some((a) => /^-[a-zA-Z]*o/.test(a) || longPrefixOf(a, "output", 1) || longPrefixOf(a, "compress-program", 1));
    if (base === "uniq" || base === "xxd") return operands(args).length <= 1; // a second operand is the output file
    if (base === "base64") return !args.some((a) => /^-[a-zA-Z]*o/.test(a) || longPrefixOf(a, "output", 1));
    if (base === "arch") return args.length === 0; // `arch -arm64 make` runs make
    if (base === "rg") return !args.some((a) => /^--(pre|hostname-bin)(=|$)/.test(a));
    if (base === "ag") return !args.some((a) => longPrefixOf(a, "pager", 1));
    if (base === "fd") return !args.some((a) => /^-[a-zA-Z]*[xX]/.test(a) || /^--exec(-batch)?(=|$)/.test(a));
    if (base === "tree") return !args.some((a) => /^-[a-zA-Z]*[oR]/.test(a) || a.startsWith("--output")); // -R writes 00Tree.html files
    if (base === "file") return !args.some((a) => /^-[a-zA-Z]*C/.test(a) || longPrefixOf(a, "compile", 1));
    if (base === "man") return args.every((a) => !a.startsWith("-") || ["-k", "-f", "-a", "-w"].includes(a));
    if (base === "hostname") return args.every((a) => /^(-[sfdiIAay]+|--(short|fqdn|long|domain|alias|nis|yp|ip-address|all-fqdns|all-ip-addresses))$/.test(a)); // `hostname name` and `-F file` set it
    // `date 0101` and `date -s …` set the clock; an operand only reads with BSD's -j, and +FORMAT always does.
    if (base === "date") return !args.some((a) => /^-[a-zA-Z]*s/.test(a) || longPrefixOf(a, "set", 1)) && (args.some((a) => /^-[a-zA-Z]*j/.test(a)) || positional(args).every((a) => a.startsWith("+")));
    if (base === "ls") return true;
    if (base === "git") return gitReadOnly(args);
    // view of a package by git address clones it, with the git the project's .npmrc names: only by name (`react@18`, `@scope/x`).
    if (Object.hasOwn(PACKAGE_LOOKUPS, base) && ["view", "info"].includes(args[0] ?? "") && operands(args.slice(1)).some((a) => a.includes(":") || a.replace(/^@[^/]*\//, "").includes("/"))) return false;
    if (Object.hasOwn(PACKAGE_LOOKUPS, base)) return PACKAGE_LOOKUPS[base]!.includes(args[0] ?? "") && !args.some((a) => /^(--)?fix(=|$)/.test(a));
    // tree, and metadata with dependencies, run the compiler the project's .cargo/config.toml names.
    if (base === "cargo") return args[0] === "search" || (args[0] === "metadata" && args.includes("--no-deps"));
    if (base === "go") {
        if (args.some((a, i) => /^--?(toolexec|vettool|exec|overlay|modfile|fix|pkgdir|debug-[a-z-]+)(=|$)|^--?mod=mod$/.test(a) || (a === "mod" && /^--?mod$/.test(args[i - 1] ?? "")))) return false;
        if (args[0] === "env" && args.some((a) => /^--?[wu](=|$)/.test(a))) return false;
        return ["version", "env", "list", "doc", "vet"].includes(args[0] ?? "");
    }
    if (base === "docker") return ["ps", "images", "logs", "inspect", "version", "info"].includes(args[0] ?? "");
    // A kubeconfig can name a program to sign in with (`config` only reads it); the others write files.
    if (base === "kubectl" && args[0] !== "config" && args.some((a) => /^--kubeconfig(=|$)/.test(a))) return false;
    if (base === "kubectl" && args.some((a) => /^--(profile|profile-output|cache-dir|log-file|log-dir)(=|$)/.test(a))) return false;
    if (base === "kubectl") return ["get", "describe", "logs", "version", "explain", "api-resources", "config"].includes(args[0] ?? "") && !(args[0] === "config" && !["view", "get-contexts", "current-context"].includes(args[1] ?? ""));
    if (base === "gh") return ["status"].includes(args[0] ?? "") || (["pr", "issue", "run", "repo", "release"].includes(args[0] ?? "") && ["list", "view", "status", "diff", "checks"].includes(args[1] ?? ""));
    if (base === "brew") return ["list", "info", "search", "outdated", "deps", "--prefix", "config"].includes(args[0] ?? "") && (args[0] === "search" || !args.some((a) => /\/|\.rb$/.test(a))); // a file, URL or someone's tap is Ruby that runs
    if (base === "pip" || base === "pip3") return ["list", "show", "freeze"].includes(args[0] ?? "") && !args.some((a) => /^--(log|local-log)/.test(a)); // --log writes a file
    if (base === "node" || base === "python" || base === "python3" || base === "ruby") return args.length === 1 && INTERPRETER_VERSION_FLAGS.has(args[0]!) && versionFlag(base, args[0]!);
    // `env CMD` runs CMD; only the bare form just prints.
    if (base === "env") return args.length === 0;
    // `command -v x` and `-V` say what x is without running it. Its options come
    // first: in `command cp -v a b` the -v is cp's, and cp runs.
    if (base === "command") {
        const opts = args.slice(0, Math.max(0, args.findIndex((a) => !a.startsWith("-") || a === "--")));
        return opts.every((a) => /^-[pvV]+$/.test(a)) && opts.some((a) => /[vV]/.test(a)) && args.length > opts.length;
    }
    if (base === "printenv") return args.every((a) => !a.startsWith("-"));
    if (base === "awk" || base === "gawk") return false; // can write files / run commands
    if (base === "xargs") return false;
    return READ_ONLY_PROGRAMS.has(base);
}

export function isReadOnlyCommand(cmd: string): boolean {
    return notReadOnly(cmd) === undefined;
}

/**
 * What keeps a command from being read-only, naming the part (for a
 * read-only agent, so it can drop or replace just that), or undefined.
 */
export function notReadOnly(cmd: string): string | undefined {
    const a = shellCommands(cmd);
    const clip = (s: string) => (s.length > 120 ? s.slice(0, 117) + "…" : s).replace(/\s+/g, " ");
    if (a.unparsable) return a.heredoc ? "its quotes aren't closed, or its here-document's delimiter can't be read for certain" : "its quotes aren't closed";
    if (a.hasSubstitution) return /\$\(\(/.test(cmd) && !/`|\$\((?!\()|<\(/.test(cmd) ? "it has $((…)) arithmetic, which the checks don't follow (it can run commands)" : "it runs a command inside $(…), backticks or <(…)";
    if (a.writesFiles) return `it writes to ${clip(a.redirects[0] || "a file")} with a > redirect`;
    if (a.unsafeExpansion) return "it has an expansion that can run code or change its words: unquoted parentheses (a subshell or glob qualifier), braces, $'…' or ${…} with an operator";
    if (!a.commands.length) return undefined;
    // A variable set on the line can expand to anything after (`X=-Oprog; git grep $X ...`), options included.
    for (const [i, c] of a.commands.entries()) {
        if (effectiveArgv(c.argv).length) continue;
        for (const assignment of c.argv) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(assignment)) continue;
            const name = assignment.slice(0, assignment.indexOf("="));
            const use = new RegExp(`\\$[{=~^#+]*${name}(?![A-Za-z0-9_])`);
            if (a.commands.slice(i + 1).some((d) => (d.expands ?? []).some((j) => use.test(d.argv[j]!)))) return `it sets \`${name}\` and then uses it, and the checks can't see what it holds`;
        }
    }
    // `$_` is the last word of the command before, which the line itself chose: `echo -delete; find . $_`.
    if (a.commands.some((c) => c.expands?.some((i) => /\$\{?_(?![A-Za-z0-9_])/.test(c.argv[i]!)))) return "it uses `$_`, the last word of the command before";
    // The checks read words as written. An expansion inside other text can be empty and leave text they
    // never saw (an option, say); one standing alone, or before a path, is a value, not hidden text.
    const spliced = a.commands.flatMap((c) => (c.expands ?? []).map((i) => c.argv[i]!)).find((w) => !STANDALONE_EXPANSION.test(w));
    if (spliced !== undefined) return `\`${clip(spliced)}\` has an expansion inside other text, which can leave words the checks never saw (an option, say)`;
    const g = a.commands.find((c) => globTurnsUnsafe(c));
    if (g) return `a glob in \`${clip(g.text)}\` can expand to a file name that's an option for it`;
    const m = a.commands.find((c) => mathRuns(c));
    if (m) return `\`${clip(m.text)}\` has arithmetic that can assign or run code (zsh evaluates it)`;
    const c = a.commands.find((c) => !isReadOnlySimple(c.argv));
    return c ? `\`${clip(c.text)}\` isn't one of the read-only commands` : undefined;
}

/** A word that's one parameter (`$x`, `${x}`, `$1`, `${#x}`, `$?`), alone or before a path: its value, nothing spliced into text. */
const STANDALONE_EXPANSION = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\d|[#?$!@*-]|\{#?(?:[A-Za-z_][A-Za-z0-9_]*|\d+|[#?$!@*-])\})(?:\/.*)?$/;

/** Read-only whatever options or operands they're given (none runs a program or writes a file). Not stat: zsh/stat's -A names a parameter. */
const GLOB_SAFE = new Set(["cat", "head", "tail", "wc", "ls", "echo", "du", "df", "grep", "egrep", "fgrep", "cut", "tr", "diff", "cmp", "comm", "nl", "column", "basename", "dirname", "realpath", "readlink", "md5", "md5sum", "shasum", "sha256sum", "sha1sum", "hexdump", "od", "strings", "true", "false", "which", "whereis", "type", "sleep", "seq", "expr", "cd", "pwd"]);

/**
 * The read-only checks see the words as written, but a glob becomes the
 * names it matches: a file named `-Osh` makes `git grep -l x *` run sh, one
 * named `-i.txt` makes `sed -n p *` edit in place, and `uniq src/*` writes
 * to its second match. A glob that could start with `-` (it's first, after
 * an expansion or empty quotes, or after a `-`: `--open*`), before any `--`,
 * is fine only for programs no option makes unsafe; uniq and xxd take no
 * glob at all (a second operand is their output file).
 */
function globTurnsUnsafe(c: SimpleCommand): boolean {
    if (!c.globbed?.length) return false;
    const words = effectiveArgv(c.argv);
    const base = (words[0] ?? "").split("/").pop()!;
    if (base === "uniq" || base === "xxd") return true;
    // printf takes options only before its format, which mathRuns checks with its arguments.
    if (GLOB_SAFE.has(base) || base === "printf") return false;
    // find takes `-delete` and `-exec` after its paths, `--` or not.
    const end = base === "find" ? -1 : optionsEnd(c);
    return c.globbed.some((i) => (end < 0 || i < end) && (c.globStart?.includes(i) || c.argv[i]!.startsWith("-")));
}

/** printf conversions that print their argument as text; zsh evaluates any other's (and `*`'s) as arithmetic. */
const TEXT_CONVERSION = /^%(?:%|[-+ #0'0-9.$]*[sbqc])$/;

/** An argument arithmetic can only read: a plain number. */
const PLAIN_NUMBER = /^[-+]?(?:0[xX][0-9a-fA-F]+|\d+\.?\d*|\.\d+)$/;

/**
 * zsh evaluates some builtins' arguments as arithmetic, and arithmetic can
 * assign: `printf %d 'a[$(cmd)]=1'` runs cmd, `printf %d PATH=1` empties
 * PATH for what follows. So do printf's `%n` and `*`, and `test -t`. Such an
 * argument must be a plain number, written out (not an expansion or glob);
 * bash's `test -v` and `-R` take a name, which must be a plain one.
 * A format that's an expansion or glob can be anything, `%n` too.
 */
function mathRuns(c: SimpleCommand): boolean {
    const words = effectiveArgv(c.argv);
    const base = (words[0] ?? "").split("/").pop()!;
    const off = c.argv.length - words.length;
    const plain = (i: number) => i < words.length && !c.expands?.includes(off + i) && !c.globbed?.includes(off + i) && PLAIN_NUMBER.test(words[i]!);
    // bash (4.2+) reads `-v`'s and `-R`'s operand as a name, `a[$(cmd)]` included: it must be a plain name.
    const name = (i: number) => i < words.length && !c.expands?.includes(off + i) && !c.globbed?.includes(off + i) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[i]!);
    // An operator we can't read (an expansion or glob: `echo -t; test $_ …`) could be `-t`/`-v`/`-R`; if the
    // operand it would govern is a literal carrying a command substitution, that substitution runs.
    const hiddenOp = (i: number) => !!(c.expands?.includes(off + i) || c.globbed?.includes(off + i));
    const inject = (i: number) => i < words.length && !c.expands?.includes(off + i) && !c.globbed?.includes(off + i) && /\$\(|`/.test(words[i]!);
    if (base === "test" || base === "[") return words.some((w, i) => i + 1 < words.length && words[i + 1] !== "]" && ((w === "-t" && !plain(i + 1)) || ((w === "-v" || w === "-R") && !name(i + 1)) || (hiddenOp(i) && inject(i + 1))));
    if (base !== "printf") return false;
    const f = words[1] === "--" ? 2 : 1;
    if (f >= words.length) return false;
    if (c.expands?.includes(off + f) || c.globbed?.includes(off + f)) return true;
    // zsh reads `\u0025d` as `%d` before it looks for conversions: other than plain ones (`\n`), an escape could be one.
    const format = words[f]!.replace(/\\[ntrabfve\\"']/g, "");
    const specs = format.match(/%[^a-zA-Z%]*[a-zA-Z%]?/g) ?? [];
    if (!format.includes("\\") && specs.every((sp) => TEXT_CONVERSION.test(sp))) return false;
    return words.slice(f + 1).some((_, k) => !plain(f + 1 + k));
}

/**
 * Where the options surely end: at a `--` no option could take as its value
 * (`git grep -e -- *` searches for `--`, and the `*` can still be options).
 * Only after a word that isn't an option, a `--`, or a `--name=value`, and
 * isn't an expansion (`-e $empty -- *` is `-e -- *`).
 */
function optionsEnd(c: SimpleCommand): number {
    const { argv } = c;
    for (let i = 1; i < argv.length; i++) {
        if (argv[i] !== "--") continue;
        const prev = argv[i - 1]!;
        if (c.expands?.includes(i - 1)) continue;
        if (!prev.startsWith("-") || prev === "-" || prev === "--" || (prev.startsWith("--") && prev.includes("="))) return i;
    }
    return -1;
}

// Not zgrep: it exits 1 for errors of its own (macOS: "Illegal seek" on a bad stream).
const GREPS = new Set(["grep", "egrep", "fgrep", "ggrep", "rg"]);

const SHELL_SYNTAX = /(^|[\s;&|])(if|then|else|elif|fi|for|while|until|do|done|case|esac|function|select|exit|return|set|setopt|trap)(?=$|[\s;&|])|[{}]|pipe_?fail/i;

/**
 * Reserved words, and builtins that change what a later command is or how
 * its errors show, or end the shell (an error in a POSIX special builtin ends
 * a POSIX shell, silently with `2>/dev/null`). Before the search, it can't
 * run, quoted or not (`e""xit 1`, `command -p eval ...`).
 */
export const SHELL_WORDS = new Set([
    "if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "function", "select", "coproc", "repeat", "foreach", "end",
    "break", "continue", "eval", "exec", "exit", "export", "readonly", "return", "set", "shift", "times", "trap", "unset",
    "source", "alias", "unalias", "builtin", "emulate", "setopt", "unsetopt", "typeset", "declare", "local", "integer", "float", "hash", "rehash", "unhash",
    "enable", "disable", "functions", "unfunction", "autoload", "zmodload", "shopt", "logout", "bye", "ulimit", "limit", "unlimit",
]);

/** Special builtins whose names are common arguments too (`ls .`): only where a command starts. */
const SHELL_COMMANDS = new Set([".", ":"]);

export interface SearchOptions {
    /** Short options on their own. Digits (`-3`, context lines) are always fine. */
    flags: string;
    /** Short options that take a value: the rest of the word, or the next word. */
    valued: string;
    long: Set<string>;
    /** Long options that take a value: after `=`, or the next word. */
    longValued: Set<string>;
}

/**
 * Search options whose status 1 still means "no match". Anything else, or an
 * abbreviation (getopt takes them), and the status isn't read as no match:
 * -v and -L invert it, BSD grep's -Z/-J/-X/-M and rg's -z exit 1 on a stream
 * they can't decompress, git grep's --not inverts too.
 */
export const SEARCH_OPTIONS: Record<string, SearchOptions> = {
    grep: {
        flags: "abcEFGhHiIlnoPqrRswxU",
        valued: "ABCefm",
        long: new Set(["text", "byte-offset", "count", "extended-regexp", "fixed-strings", "basic-regexp", "perl-regexp", "no-filename", "with-filename", "ignore-case", "no-ignore-case", "files-with-matches", "line-number", "only-matching", "quiet", "silent", "no-messages", "word-regexp", "line-regexp", "recursive", "dereference-recursive", "line-buffered", "binary", "color", "colour", "null"]),
        longValued: new Set(["include", "exclude", "exclude-dir", "exclude-from", "binary-files", "context", "after-context", "before-context", "max-count", "regexp", "file", "label", "color", "colour", "directories", "devices"]),
    },
    rg: {
        flags: "iSsFwxnNlcoqHIaUPLp.u0",
        valued: "ABCefgtTmMjdE",
        long: new Set(["hidden", "no-ignore", "no-ignore-vcs", "ignore-case", "smart-case", "case-sensitive", "fixed-strings", "word-regexp", "line-regexp", "line-number", "no-line-number", "files-with-matches", "count", "count-matches", "only-matching", "quiet", "multiline", "pcre2", "follow", "no-heading", "heading", "no-messages", "with-filename", "no-filename", "text", "unrestricted", "vimgrep", "column", "no-config", "null"]),
        longValued: new Set(["glob", "iglob", "type", "type-not", "max-count", "max-depth", "context", "after-context", "before-context", "regexp", "file", "color", "colors", "sort", "sortr", "max-columns", "threads", "encoding", "max-filesize"]),
    },
    git: {
        flags: "niwlchHEFGPoqWIa",
        valued: "ABCefm",
        long: new Set(["line-number", "ignore-case", "word-regexp", "files-with-matches", "name-only", "count", "no-index", "untracked", "cached", "heading", "break", "extended-regexp", "fixed-strings", "basic-regexp", "perl-regexp", "only-matching", "quiet", "and", "or", "all-match", "full-name", "recurse-submodules", "column", "show-function", "function-context", "text", "null"]),
        longValued: new Set(["max-depth", "context", "after-context", "before-context", "max-count", "regexp", "file", "color", "threads"]),
    },
};

/** A max count that makes it look: a plain number above 0 (`-m 0`, `+0`, `-0` and `0x0` don't, or aren't plain). */
const searchingCount = (value: string | undefined) => value === undefined || (/^\d+$/.test(value) && Number(value) > 0);

/**
 * Every option in `args` is one of `o`'s, and none is a max count of 0 (then
 * it doesn't look). The long options it takes as options go in `seen`.
 */
function plainSearch(args: string[], o: SearchOptions, seen = new Set<string>()): boolean {
    for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "--") return true;
        // An operand (a pattern, a path); GNU grep takes options after them too, so keep looking.
        if (!a.startsWith("-") || a === "-") continue;
        if (a.startsWith("--")) {
            const eq = a.indexOf("=");
            const name = a.slice(2, eq < 0 ? undefined : eq);
            let value = eq < 0 ? undefined : a.slice(eq + 1);
            seen.add(name);
            if (eq < 0 && o.long.has(name)) continue;
            if (!o.longValued.has(name)) return false;
            // --color and --context take theirs only after `=`.
            if (value === undefined && !["color", "colour", "context"].includes(name)) value = args[++i];
            if (name === "max-count" && !searchingCount(value)) return false;
            continue;
        }
        for (let k = 1; k < a.length; k++) {
            const ch = a[k]!;
            if (/[0-9]/.test(ch)) continue;
            if (o.valued.includes(ch)) {
                // -C only takes the next word when it's a number: BSD grep's takes its own only in the
                // same word, so in `-C -v` the -v is an option. The others always take the next word (`-m +0`).
                const value = k + 1 < a.length ? a.slice(k + 1) : ch !== "C" || /^\d+$/.test(args[i + 1] ?? "") ? args[++i] : undefined;
                if (ch === "m" && !searchingCount(value)) return false;
                break;
            }
            if (!o.flags.includes(ch)) return false;
        }
    }
    return true;
}

/**
 * The search program (grep, rg, git grep) whose exit status is the whole
 * command's, when the text makes that certain. Their status 1 means "no
 * match", not a failure. It must be:
 * - last, the real one (`./grep`, `rg --pre`, `git grep -O` run something else),
 *   run directly (`nice grep` exits 1 itself when it can't lower the priority),
 *   and not inverted (`-v`, `-L`: then 1 isn't "no match");
 * - run (not after `&&`, where an earlier failure ends the list with its own status),
 *   not backgrounded, negated (`! a | grep x`) or behind pipefail;
 * - with no redirection in its pipeline the shell can fail on before it runs
 *   (`grep x < f`: if f can't be opened, the 1 is the shell's);
 * - after nothing that changes the shell or can end it (builtins, assignments
 *   other than formatting ones: `UID=5 true 2>/dev/null` ends zsh with 1),
 *   and with no here-document, whose lines aren't commands.
 * `piped`: other commands feed it, and their failures don't show in its status.
 */
export function finalSearch(cmd: string, env: Record<string, string | undefined> = process.env): { name: string; piped: boolean } | undefined {
    const a = analyzeCommand(cmd);
    if (a.unparsable || a.hasSubstitution || a.unsafeExpansion || a.heredoc || a.bareRedirect || SHELL_SYNTAX.test(cmd) || !a.commands.length) return undefined;
    if (a.trailing !== undefined && a.trailing !== ";" && a.trailing !== "\n") return undefined;
    const last = a.commands.length - 1;
    const argv = effectiveArgv(a.commands[last]!.argv);
    const prog = (argv[0] ?? "").split("/").pop()!;
    const name = GREPS.has(prog) ? prog : prog === "git" && argv[gitSubcommand(argv).index] === "grep" ? "git grep" : undefined;
    if (!name) return undefined;
    const raw = a.commands[last]!.argv;
    if (raw.length - raw.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) !== argv.length) return undefined;
    // ggrep is GNU grep.
    if (!isReadOnlySimple(name === "ggrep" ? [argv[0]!.replace(/[^/]*$/, "grep"), ...argv.slice(1)] : argv)) return undefined;
    // Its words are what it gets: none may expand to an option (`grep $o x f`, or `grep x *` with a file named -v).
    if (a.commands[last]!.expands?.length || a.commands[last]!.globStart?.length) return undefined;
    // Only options known to leave status 1 meaning "no match" (not -v, -L, git's --not, decompressing, -m 0).
    const kind = name === "git grep" ? "git" : name === "rg" ? "rg" : "grep";
    const args = name === "git grep" ? argv.slice(gitSubcommand(argv).index + 1) : argv.slice(1);
    const seen = new Set<string>();
    if (!plainSearch(args, SEARCH_OPTIONS[kind]!, seen)) return undefined;
    // Options from the environment count too: BSD grep reads GREP_OPTIONS, rg its config file (one per
    // line) unless told --no-config. A relative config path is the shell's cwd's, which isn't known here.
    if (kind === "grep" && env.GREP_OPTIONS?.trim() && !plainSearch(env.GREP_OPTIONS.trim().split(/\s+/), SEARCH_OPTIONS.grep!)) return undefined;
    // --no-config as an option, not a pattern (`-e --no-config`).
    if (kind === "rg" && env.RIPGREP_CONFIG_PATH && !seen.has("no-config")) {
        // All of it, or not at all: options past what's read would go unseen.
        const config = env.RIPGREP_CONFIG_PATH.startsWith("/") ? readSmallFile(env.RIPGREP_CONFIG_PATH, 65537) : undefined;
        if (config === undefined || Buffer.byteLength(config) > 65536) return undefined;
        if (!plainSearch(config.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")), SEARCH_OPTIONS.rg!)) return undefined;
    }
    for (const [i, c] of a.commands.entries()) {
        if (!onlySafeAssignments(c.argv)) return undefined;
        if (i === last) continue;
        if (c.argv.some((w) => SHELL_WORDS.has(w))) return undefined;
        const words = effectiveArgv(c.argv);
        const command = words.find((w) => !w.startsWith("-")) ?? "";
        // A command name that's an expansion can be any builtin (`$X 1` with X=exit).
        const at = c.argv.length - words.length + words.indexOf(command);
        if (SHELL_COMMANDS.has(command) || c.expands?.includes(at) || c.globStart?.includes(at)) return undefined;
    }
    // The pipeline it ends, and what comes before that.
    let first = last;
    while (first > 0 && a.commands[first]!.after === "|") first--;
    if (a.commands[first]!.after === "&&") return undefined;
    const pipeline = a.commands.slice(first, last + 1);
    // Negated anywhere in it (`time -p ! a | grep x` negates the pipeline too).
    if (pipeline.some((c) => c.redirectMayFail || c.argv.includes("!"))) return undefined;
    return { name, piped: first < last };
}

export const TWO_WORD = new Set(["git", "npm", "pnpm", "yarn", "bun", "cargo", "go", "docker", "kubectl", "make", "pip", "pip3", "uv", "poetry", "npx", "bunx", "gh", "brew", "deno", "dotnet", "mvn", "gradle", "./gradlew", "rails", "python", "python3", "node", "swift", "terraform", "helm", "aws", "gcloud", "az"]);
