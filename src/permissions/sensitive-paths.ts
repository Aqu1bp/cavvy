// Commands that reach files kept from agents: credentials, keys, .env files, and Cavvy's and the CLIs' own homes.

import { join, resolve } from "path";
import { homedir } from "os";
import { homeAliases } from "../config/legacy";
import { cdDestination, commandsWithDirs } from "./located-commands";
import { canonical, spellings, expandPath, isInside } from "../util/files";
import { accountFolders, accountCredentialFiles } from "../providers/accounts";
import { SHELLS, gitSubcommand, wrapperOf, runs, runLevels, effectiveArgv, programNames, anyCase } from "./command-words";
import { analyzeCommand, type CommandAnalysis, type SimpleCommand } from "./shell-scan";
import { SEARCH_OPTIONS, isReadOnlyCommand, SYSTEM_BIN } from "./read-only";

/** What sensitiveTarget() calls a project's .env file. */
export const ENV_FILE = "a .env file";

/** Search operands and file-valued options, keeping patterns and formatting values out of path checks. */
function accountSearchArgs(program: string, args: string[]) {
    if (program === "find") return { paths: args, files: [], flags: args };
    const listing = program === "ls" || program === "tree";
    const grep = /^(grep|egrep|fgrep)$/.test(program);
    const valued = program === "rg" ? RG_VALUE_SHORT : grep ? SEARCH_OPTIONS.grep!.valued + "dD" : program === "ls" ? "ITw" : program === "tree" ? "LPIo" : program === "fd" ? "eEtdj" : "";
    const longValued = program === "rg" ? RG_VALUE_LONG : grep ? SEARCH_OPTIONS.grep!.longValued : new Set(["glob", "iglob", "include", "exclude", "ignore", "hide", "type", "extension", "max-depth", "threads"]);
    const operands: string[] = [];
    const files: string[] = [];
    const flags: string[] = [];
    let pattern = listing;
    let end = false;
    const value = (name: string, v: string | undefined) => {
        if (/^(rg|grep|egrep|fgrep|ag|ack)$/.test(program) && ["e", "f", "regexp", "file"].includes(name)) pattern = true;
        if (v !== undefined && ["f", "file", "exclude-from", "ignore-file", "pre"].includes(name)) files.push(v);
    };
    for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (end || !a.startsWith("-") || a === "-") { operands.push(a); continue; }
        if (a === "--") { end = true; continue; }
        if (a.startsWith("--")) {
            const eq = a.indexOf("=");
            const name = a.slice(2, eq < 0 ? undefined : eq);
            flags.push("--" + name);
            if (program === "rg" && name === "files") pattern = true;
            if (longValued.has(name)) {
                // grep's optional long values only follow '='.
                const v = eq >= 0 ? a.slice(eq + 1) : grep && ["color", "colour", "context"].includes(name) ? undefined : args[++i];
                value(name, v);
            }
            continue;
        }
        for (let k = 1; k < a.length; k++) {
            const ch = a[k]!;
            flags.push("-" + ch);
            if (valued.includes(ch)) {
                value(ch, k + 1 < a.length ? a.slice(k + 1) : args[++i]);
                break;
            }
        }
    }
    return { paths: operands.slice(pattern ? 0 : 1), files, flags };
}

/** Copying or archiving a directory reads its descendants even without naming them. */
function accountRecursiveRead(program: string, args: string[]): boolean {
    if (["rsync", "ditto", "cpio", "pax", "rclone"].includes(program)) return true;
    if (program === "tar") return args.some((a, i) => /^--(create|append|update)$/.test(a) || (/^-[^-]*[cru]/.test(a)) || (i === 0 && /^[a-zA-Z]+$/.test(a) && /[cru]/.test(a)));
    const flags = program === "cp" ? "rRa" : program === "zip" || program === "scp" ? "r" : "";
    return (!!flags && args.some((a) => a.startsWith("-") && !a.startsWith("--") && [...a.slice(1)].some((c) => flags.includes(c))))
        || (program === "cp" && args.some((a) => ["--recursive", "--archive"].includes(a)));
}

/** Preserve wrapper operands and expose attached file-option values to path checks. */
function accountWrapperPaths(argv: string[]): string[] {
    const paths = [...argv];
    const w = wrapperOf(argv[0]);
    const file = runs(argv[0], "xargs") ? { short: "a", long: "arg-file" }
        : runs(argv[0], "time") ? { short: "o", long: "output" } : undefined;
    if (!w || !file) return paths;
    for (let i = 1; i < argv.length; i++) {
        const a = argv[i]!;
        if (a === "--" || !a.startsWith("-")) break;
        if (a.startsWith("--")) {
            const eq = a.indexOf("=");
            const name = a.slice(2, eq < 0 ? undefined : eq);
            if (w.long?.some((l) => l.startsWith(name))) {
                const value = eq < 0 ? argv[++i] : a.slice(eq + 1);
                if (file.long.startsWith(name) && value !== undefined) paths.push(value);
            }
        } else for (let k = 1; k < a.length; k++) {
            const ch = a[k]!;
            if (w.attached?.includes(ch)) break;
            if (!w.short.includes(ch)) continue;
            const value = k + 1 < a.length ? a.slice(k + 1) : argv[++i];
            if (ch === file.short && value !== undefined) paths.push(value);
            break;
        }
    }
    return paths;
}

/** Copy/archive sources recurse; destinations and archive files only touch their own paths. */
function accountCopyPaths(program: string, args: string[]): { paths: string[]; outputs: string[] } {
    const paths: string[] = [];
    const outputs: string[] = [];
    const operands: number[] = [];
    const rcloneCopy = program === "rclone" && ["copy", "copyto", "sync", "move", "moveto"].includes(args[0] ?? "");
    const copy = ["cp", "rsync", "scp", "ditto"].includes(program) || rcloneCopy;
    const short = program === "cp" ? "tS" : program === "rsync" ? "efBT" : program === "scp" ? "cDFiJloPS"
        : program === "tar" ? "fCbTX" : program === "zip" ? "bntP" : "";
    const flags = program === "cp" ? "abdfHiILlnPpRrsTuvxZ" : program === "rsync" ? "0468aAbcCdDEghHiklKLmnNoOpPqrRsStuUvWxXyz"
        : program === "scp" ? "346ABCOpqRrsTv" : program === "ditto" ? "vVX" : program === "rclone" ? "Pqv"
        : program === "zip" ? "rRqv09jmuFSXy" : "";
    const long = new Set(["exclude", "include", "exclude-from", "include-from", "filter", "files-from", "rsh", "suffix", "target-directory", "file", "directory", "block-size", "temp-dir", "backup-dir", "compress-level", "bwlimit", "max-size", "min-size"]);
    const longFlags = new Set(["recursive", "archive", "verbose", "quiet", "force", "no-clobber", "no-target-directory", "dry-run", "progress", "delete", "checksum", "list-only"]);
    let target = false;
    let end = false;
    let uncertain = false;
    const value = (name: string, v: string | undefined) => {
        if (v === undefined) return;
        if ((program === "cp" && ["t", "target-directory"].includes(name)) || (program === "tar" && ["f", "file"].includes(name))) {
            outputs.push(v);
            if (program === "cp") target = true;
        } else if (!["exclude", "include"].includes(name)) paths.push(v);
    };
    for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (rcloneCopy && i === 0) continue;
        if (!end && a === "--") { end = true; continue; }
        const traditionalTar = !end && program === "tar" && i === 0 && /^[a-zA-Z]+$/.test(a);
        if (!end && a.startsWith("--")) {
            const eq = a.indexOf("=");
            const name = a.slice(2, eq < 0 ? undefined : eq);
            const matches = [...long, ...longFlags].filter((n) => n.startsWith(name));
            const option = long.has(name) || longFlags.has(name) ? name : matches.length === 1 ? matches[0]! : name;
            if (long.has(option)) value(option, eq < 0 ? args[++i] : a.slice(eq + 1));
            else {
                if (!longFlags.has(option)) uncertain = true;
                paths.push(a);
            }
        } else if (!end && ((a.startsWith("-") && a !== "-") || traditionalTar)) {
            paths.push(traditionalTar ? "-" + a : a);
            for (let k = traditionalTar ? 0 : 1; k < a.length; k++) {
                const ch = a[k]!;
                if (!short.includes(ch)) {
                    if (!flags.includes(ch)) uncertain = true;
                    continue;
                }
                value(ch, traditionalTar || k + 1 === a.length ? args[++i] : a.slice(k + 1));
                if (!traditionalTar) break;
            }
        } else {
            operands.push(paths.length);
            paths.push(a);
        }
    }
    // Unknown options may consume a word that looks like a source. Do not then
    // demote the only real source to a destination (e.g. a one-path rsync listing).
    const output = uncertain ? undefined : program === "zip" ? operands[0]
        : copy && !target && !args.includes("--list-only") && operands.length >= 2 ? operands.at(-1) : undefined;
    if (output !== undefined) outputs.push(...paths.splice(output, 1));
    return { paths, outputs };
}

/** A later stage can turn a name-only listing into reads or execution. */
function accountListingConsumer(commands: SimpleCommand[], index: number): boolean {
    for (let i = index + 1; i < commands.length && commands[i]!.after === "|"; i++) {
        const c = commands[i]!;
        const words = analyzeCommand(c.text.replace(/^[\s({]+/, "")).commands[0]?.argv ?? [];
        if (runLevels(words).some(({ argv }) => runs(argv[0], "xargs", "parallel", ...SHELLS))) return true;
        if (words[0] === "while" && words.slice(1).some((w) => w === "read")) return true;
    }
    return false;
}

/** Account directories are private even when a command has an explicit allow rule. Variables count by their values in `env`. */
export function accountTarget(cmd: string, cwd: string, env?: ShellEnv): boolean {
    if (namesAccount(cmd, cwd)) return true;
    if (!env || !/[$~]/.test(cmd)) return false;
    const expanded = withVarsExpanded(cmd, shellVars(cmd, env), cwd);
    return expanded !== cmd && namesAccount(expanded, cwd);
}

function namesAccount(cmd: string, cwd: string): boolean {
    const folders = [...new Set(accountFolders().flatMap((p) => [p, canonical(p)]).flatMap(spellings))];
    const files = accountCredentialFiles().flatMap(spellings);
    if (!folders.length && !files.length) return false;
    const analysis = analyzeCommand(cmd);
    const forms = (p: string, dir: string) => {
        const abs = expandPath(p.replace(/^\$\{?HOME\}?(?=\/|$)/, homedir()), dir);
        return [abs, canonical(abs)].flatMap(spellings);
    };
    const touches = (word: string, dir: string, search = false, contents = false, namesOnly = false) => {
        if (!word || word.startsWith("-")) return false;
        // A static prefix suffices to reject globs without enumerating private files.
        const at = word.search(/[*?\[]/);
        const p = at < 0 ? word : word.slice(0, at).replace(/[^/]*$/, "") || ".";
        return forms(p, dir).some((f) =>
            folders.some((a) => isInside(f, a) || ((search || at >= 0) && isInside(a, f))) ||
            files.some((a) => f === a || ((contents || (at >= 0 && !namesOnly)) && isInside(a, f))));
    };
    let dirs = [cwd];
    for (const [index, c] of analysis.commands.entries()) {
        const levels = runLevels(c.argv);
        const argv = effectiveArgv(levels.at(-1)?.argv ?? c.argv);
        // Wrappers can open files of their own (xargs -a, time -o). Keep their operands.
        const wrappers = levels.flatMap((l, i) => i + 1 < levels.length
            ? accountWrapperPaths(l.argv.slice(0, Math.max(1, l.argv.length - levels[i + 1]!.argv.length)))
            : wrapperOf(l.argv[0]) ? accountWrapperPaths(l.argv) : []);
        const program = programNames(argv[0] ?? "").at(-1)!;
        const search = /^(rg|grep|egrep|fgrep|ag|ack|find|fd|ls|tree)$/.test(program);
        const args = argv.slice(1);
        const parsed = search ? accountSearchArgs(program, args) : undefined;
        const recursive = accountRecursiveRead(program, args);
        const copied = recursive ? accountCopyPaths(program, args) : undefined;
        const operands = parsed?.paths ?? copied?.paths ?? args;
        const direct = [...wrappers, ...(parsed?.files ?? []), ...(copied?.outputs ?? [])];
        const flags = parsed?.flags ?? args;
        // Inspect embedded paths too (python -c 'open("/private/account/auth.json")').
        // Search patterns and option values are not filesystem operands.
        const texts = (parsed || recursive ? [...direct, ...operands] : [c.text, ...argv]).flatMap(spellings);
        if ([...folders, ...files].some((f) => texts.some((t) => t.includes(f)))) return true;
        const executes = program === "find" ? args.some((a) => /^-(exec|execdir|ok|okdir|delete)$/.test(a))
            : program === "fd" ? flags.some((a) => /^-[xX]$|^--exec(?:-batch)?$/.test(a))
            : program === "rg" && flags.includes("--pre");
        // A listing a later stage reads or runs (`ls dir/* | xargs cat`) reads what its patterns match.
        const namesOnly = !executes && !accountListingConsumer(analysis.commands, index) && (/^(ls|tree|find|fd)$/.test(program) || (program === "rg" && flags.includes("--files")));
        if (dirs.some((d) => touches(d, d))) return true;
        // Copies and archives take everything under a folder. A search or listing of a folder that merely holds an
        // account decides as with no accounts (#375): what it names, or a pattern in it can match, counts.
        for (const word of operands) {
            if (dirs.some((d) => touches(word, d, recursive, recursive, namesOnly))) return true;
        }
        for (const word of direct) {
            if (dirs.some((d) => touches(word, d))) return true;
        }
        if (analysis.redirects.some((p) => dirs.some((d) => touches(p, d)))) return true;
        const to = cdDestination(effectiveArgv(c.argv), c.text);
        if (to !== undefined) dirs = [...new Set([...dirs, ...dirs.map((d) => expandPath(to, d))])].slice(0, 32);
    }
    return analysis.redirects.some((p) => dirs.some((d) => touches(p, d)));
}

export const SENSITIVE = ([
    // Any suffix (.env.prodüction too); a template only when that's the whole name, as for Read.
    [/(^|[\s'"=:/<])\.env(?!\.(example|sample|template|dist)(?=$|[\s'";|&)>]))([.*?[][^\s'";|&)>/]*)?(?=$|[\s'";|&)>])/, ENV_FILE],
    [/(^|[\s'"=:/~])\.(ssh|aws|gnupg|azure)(\/|\b)|\.kube\/config|\.docker\/config\.json|\.config\/gcloud/, "a credentials directory"],
    [/\.(netrc|npmrc|pypirc|pgpass|git-credentials)\b/, "a credentials file"],
    [/\bid_(rsa|ed25519|ecdsa|dsa)\b(?!\.pub)/, "an SSH private key"],
    [/Library\/Keychains|\bsecurity\s+(find|dump|export)-/, "the system keychain"],
    [/\.(cavvy|harness)\/(credentials|providers)\.json/, "Cavvy credential store"],
    [/\.codex\/auth\.json|\.claude\/\.credentials\.json|\.config\/gh\/hosts\.yml/, "a CLI's sign-in file"],
    [/(^|[\s'"=:])(~|\$HOME|\$\{HOME\})\/\.(cavvy|harness)\/(accounts|server-keys|server)(?=$|[/\s'";|&)])/, "Cavvy credential store"],
    [/\b(grep|egrep|fgrep|rg|ag|ack)\b[^|;&\n]*\s(~|\$HOME|\$\{HOME\}|\/Users\/[^\s/]+|\/home\/[^\s/]+|\/)\/?(?=$|[\s;|&)])/, "your whole home directory"],
    [/\bkubectl\s+get\s+secrets?\b|\bkubectl\s+config\s+view\b[^|;&\n]*--raw/, "cluster secrets"],
    [/\bgcloud\b[^|;&\n]*\b(print-(access|identity|refresh)-token|config-helper)\b/, "a Google Cloud access token"],
] satisfies [RegExp, string][]).map(([re, what]): [RegExp, string] => [anyCase(re), what]);

/**
 * Cavvy's secret files and folders: what "Cavvy credential store"
 * means. Its other files (session logs, history, caches, settings) aren't secret,
 * so mentioning the home or those doesn't count.
 */
function credentialStore(cavvyHome: string): { files: string[]; folders: string[] } {
    const homes = [cavvyHome, ...homeAliases(cavvyHome)];
    return {
        files: [...homes.flatMap((h) => [join(h, "credentials.json"), join(h, "providers.json")]), ...accountCredentialFiles()],
        folders: [...homes.flatMap((h) => [join(h, "accounts"), join(h, "server"), join(h, "server-keys")]), ...accountFolders()],
    };
}

export function matchSensitive(text: string, cavvyHome?: string): string | undefined {
    // Every spelling counts. The lower-cased one is no wider than the volume, so
    // `.env.ｅxample`, which only the wider fold makes a template, still asks.
    const texts = spellings(text);
    for (const t of texts) for (const [re, what] of SENSITIVE) if (re.test(t)) return what;
    if (cavvyHome) {
        const store = credentialStore(cavvyHome);
        const names = [...store.files, ...store.folders].flatMap((p) => [p, canonical(p)]).flatMap(spellings);
        for (const n of new Set(names)) {
            const esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const re = anyCase(new RegExp(`(^|[\\s'"=:])${esc}(?=$|[/\\s'";|&)])`));
            if (texts.some((t) => re.test(t))) return "Cavvy credential store";
        }
    }
    return undefined;
}

/** What sensitiveTarget would call a single word, for telling which target a command names. */
export function sensitiveWord(word: string, cavvyHome?: string): string | undefined {
    return matchSensitive(" " + word, cavvyHome);
}

/** Cavvy home's other files, as a sensitive target: settings and session logs may hold secrets. */
export const CAVVY_FILES = "Cavvy's settings and session logs";

/** The environment a command's shell starts with: what its variables hold. */
export type ShellEnv = Record<string, string | undefined>;

/** Variables that follow earlier commands on the line, whatever the environment says. */
const MOVING_VARS = new Set(["_", "OLDPWD", "DIRSTACK", "dirstack", "REPLY", "MATCH", "match", "argv", "BASH_REMATCH", "BASH_ARGV"]);

const VAR_REF = /\$(?:\{([^}]*)\}|([A-Za-z_]\w*)|([0-9?#$!*@-]))/g;

/**
 * Looks up a line's variables as its shell would see them: PWD is the folder the
 * command runs in, HOME the environment's or the user's, the rest the environment's.
 * Undefined for one it can't know: not in that environment, set or changed on the line
 * (`X=…`, `read X`, `for X in`, `export X`), anything after `source`, `.`, `eval` or
 * `set`, and the ones that follow earlier commands (`$_`, OLDPWD).
 */
export function shellVars(cmd: string, env: ShellEnv = process.env): (name: string, pwd: string) => string | undefined {
    const refs = new Set([...cmd.matchAll(VAR_REF)].map((m) => m[1] ?? m[2]).filter((n): n is string => !!n && /^[A-Za-z_]\w*$/.test(n)));
    const bare = cmd.replace(VAR_REF, " ");
    const changed = new Set([...refs].filter((n) => new RegExp(`(^|[^\\w])${n}(?!\\w)`).test(bare)));
    const a = analyzeCommand(cmd);
    const any = /(^|[\s;&|({])(source|eval|set|emulate)(?=$|[\s;&|)}])/.test(cmd) || a.commands.some((c) => runs(effectiveArgv(c.argv)[0], ".", "source", "eval", "set"));
    return (name, pwd) => {
        if (any || changed.has(name) || MOVING_VARS.has(name)) return undefined;
        if (name === "PWD") return pwd;
        if (name === "HOME") return env.HOME ?? homedir();
        return env[name];
    };
}

/**
 * A word with its `$NAME`, `${NAME}`, special parameters and leading `~` replaced
 * by what the shell puts there. Undefined when one can't be known (see shellVars,
 * `${…}` with an operator, `~user`). A lone `$` stays: the shell keeps it too.
 */
export function expandWord(word: string, look: (name: string, pwd: string) => string | undefined, pwd: string): string | undefined {
    // `~+` is the folder it runs in; `~-` (OLDPWD) and `~user` can't be known.
    if (/^~\+(\/|$)/.test(word)) word = pwd + word.slice(2);
    if (/^~[^/]/.test(word)) return undefined;
    let ok = true;
    const w = word.replace(/^~(?=\/|$)/, () => look("HOME", pwd) ?? homedir()).replace(VAR_REF, (_m, braced: string | undefined, name: string | undefined) => {
        const n = braced ?? name;
        // $1, $?, $$ and the like: empty or a number in `shell -c`, never a path.
        if (n === undefined || /^([0-9]+|[?#$!*@-])$/.test(n)) return "";
        const v = /^[A-Za-z_]\w*$/.test(n) ? look(n, pwd) : undefined;
        if (v === undefined) ok = false;
        return v ?? "";
    });
    return ok ? w : undefined;
}

/** The text with every variable it can work out replaced by its value; the rest left as written. */
function withVarsExpanded(text: string, look: (name: string, pwd: string) => string | undefined, pwd: string): string {
    return text.replace(/(^|[\s'"=:<>])~(?=\/|$)/g, (_m, b: string) => b + (look("HOME", pwd) ?? homedir())).replace(VAR_REF, (m, braced: string | undefined, name: string | undefined) => {
        const n = braced ?? name;
        return n && /^[A-Za-z_]\w*$/.test(n) ? (look(n, pwd) ?? m) : m;
    });
}

/** Programs that only list or stat what they're given; find only without its actions. */
const LISTS_ONLY = new Set(["ls", "du", "stat", "find", "tree", "test", "[", "cd", "pushd", "pwd"]);

const FIND_ACTIONS = /^-(exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/;

// Options that make a lister read files: names from one (du, find, tree), patterns (du -X, tree --gitfile), comments (tree --info).
const LISTER_READS: Record<string, (w: string) => boolean> = {
    // Long options by any unambiguous prefix, as getopt_long takes them (`--files0` is --files0-from).
    du: (w) => {
        const m = /^--([\w-]+)(=|$)/.exec(w);
        return m ? "files0-from".startsWith(m[1]!) || (m[1]!.length > 7 && "exclude-from".startsWith(m[1]!)) : /^-[a-zA-Z]*X/.test(w);
    },
    find: (w) => w === "-files0-from",
    tree: (w) => /^--(fromfile|fromtabfile|info|infofile|gitfile|gitignore)(=|$)/.test(w),
};

const NO_FILE_WORDS = new Set(["echo", "printf", "export", "unset", "true", "false", ":", "exit", "return", "shift"]);

/** What a command reads in Cavvy home: the paths it names there, and whether it may read more than it shows. */
interface HomeReads {
    paths: string[];
    /** It may read there through what Cavvy can't follow: an expansion, a pattern, a cd, a substitution. */
    unsure: boolean;
}

/**
 * Could the command read files in Cavvy home (not just list them)? Any
 * program but a lister that names a path there, runs there, or reads a listing
 * of it through xargs and the like does. Unsure (an expansion it can't work out,
 * a cd it can't follow) and naming the home counts as yes. Variables are
 * resolved against `env`, the environment the command's shell gets.
 */
export function readsCavvyHome(cmd: string, cwd: string, cavvyHome: string, env?: ShellEnv): boolean {
    return cavvyHomeReads(cmd, cwd, cavvyHome, env) !== undefined;
}

export function cavvyHomeReads(cmd: string, cwd: string, cavvyHome: string, env?: ShellEnv): HomeReads | undefined {
    const homes = [...new Set([cavvyHome, canonical(cavvyHome), ...homeAliases(cavvyHome)].flatMap(spellings))];
    const inHome =(p: string) => [p, canonical(p)].flatMap(spellings).some((f) => homes.some((h) => isInside(f, h)));
    const res = homes.map((h) => anyCase(new RegExp(`(^|[\\s'"=:<>])${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[/\\s'";|&)<>])`)));
    const look = shellVars(cmd, env);
    const named = (text: string, pwd = cwd) => {
        const texts = [text, withVarsExpanded(text, look, pwd)].flatMap(spellings);
        return res.some((re) => texts.some((t) => re.test(t)));
    };
    const unsure: HomeReads = { paths: [], unsure: true };
    const a = analyzeCommand(cmd);
    // Lines it can't follow word by word never run unreviewed outside the sandbox (they aren't read-only), so naming is enough here.
    if (a.unparsable || a.hasSubstitution || a.unsafeExpansion) return named(cmd) || inHome(cwd) ? unsure : undefined;
    const commands = commandsWithDirs(cmd, cwd);
    if (commands.exhausted) return named(cmd) || inHome(cwd) ? unsure : undefined;
    if (named(cmd) && a.commands.some((_, i) => accountListingConsumer(a.commands, i))) return unsure;
    // A lister is the real one only by its bare name, on a line that can't change what it finds (PATH=., hash).
    const plainLine = isReadOnlyCommand(cmd) && a.commands.every((c) => c.argv[0] === effectiveArgv(c.argv)[0] && !runs(c.argv[0], "hash"));
    // Each word as the lister gets it: a variable can hold an option (`$OPT` = `-exec`).
    const listerWord = (raw: string): string | undefined => {
        if (!/[$~]/.test(raw)) return raw;
        const w = expandWord(raw, look, cwd);
        // A value can split into words or be matched as a pattern (`-e*` finding a file named -exec).
        return w === undefined || /[\s*?[{]/.test(w) ? undefined : w;
    };
    const lists = (argv: string[]) =>
        plainLine &&
        LISTS_ONLY.has(argv[0] ?? "") &&
        argv.slice(1).every((raw) => {
            const w = listerWord(raw);
            return w !== undefined && !FIND_ACTIONS.test(w) && !LISTER_READS[argv[0]!]?.(w);
        });
    // Builtins that never open their words (`export PATH=$PATH:./bin`), unless the line could redefine them.
    const definesAny = /\(\s*\)\s*[{(]|(^|[\s;&|])(function|alias)\s/.test(cmd);
    const opensNothing = (argv: string[]) => !definesAny && NO_FILE_WORDS.has(argv[0] ?? "");
    // A cd whose folder it can't work out (`cd $X`) leaves the commands after it anywhere.
    const lostCd = a.commands.some((c) => {
        const argv = effectiveArgv(c.argv);
        if (argv[0] !== "cd" && argv[0] !== "pushd") return false;
        const to = argv.slice(1).find((w) => !/^-[PL]*$/.test(w));
        return to !== undefined && (to === "-" || (/[$~]/.test(to) && expandWord(to, look, cwd) === undefined));
    });
    const out: HomeReads = { paths: [], unsure: false };
    const touches = (word: string, dir: string, expands: boolean) => {
        let w = /^[\w-]*=/.test(word) && !word.startsWith("-") ? word.slice(word.indexOf("=") + 1) : word.replace(/^--?[\w-]+=/, "");
        if (expands || w.startsWith("~")) {
            const e = expandWord(w, look, dir);
            if (e === undefined) return (out.unsure = true);
            w = e;
        }
        if (!w) return false;
        // An unquoted value splits into words, each a path of its own.
        const parts = expands ? [w, ...w.split(/\s+/).filter(Boolean)] : [w];
        let hit = false;
        for (const p of new Set(parts)) {
            if (!/[*?[]/.test(p)) {
                const abs = expandPath(p, dir);
                if (inHome(abs)) (hit = true), out.paths.push(abs);
                continue;
            }
            const found = expandGlob(p, dir).filter(inHome);
            if (found.length || inHome(expandPath(p.slice(0, p.search(/[*?[]/)).replace(/[^/]*$/, "") || ".", dir))) {
                hit = true;
                out.unsure = true;
                out.paths.push(...found);
            }
        }
        return hit;
    };
    // A brace or an unquoted pattern can also turn into an option: `-e{x,}ec`, or `-e*` / `*`
    // matching a file named -exec.
    const makesOptions = (text: string) =>
        analyzeCommand(text).commands.some(
            (c) => c.globbed?.some((i) => c.globStart?.includes(i) || c.argv[i]!.startsWith("-")) || c.spans.some(([from, to]) => /\{[^}]*(,|\.\.)[^}]*\}/.test(text.slice(from, to))),
        );
    let reads = false;
    for (const { programs, dir, text } of commands) {
        if (programs.length && !makesOptions(text) && programs.every((argv) => lists(argv) || opensNothing(argv))) continue;
        if (named(text, dir ?? cwd)) reads = true;
        if (dir === null) {
            if (lostCd || named(cmd)) return unsure;
            continue;
        }
        const expanded = new Set(analyzeCommand(text).commands.flatMap((c) => (c.expands ?? []).map((j) => c.argv[j]!)));
        for (const argv of programs) for (const w of argv) if (touches(w, dir ?? cwd, expanded.has(w))) reads = true;
    }
    for (const r of a.redirects) if (touches(r, cwd, /\$/.test(r))) reads = true;
    if (!reads && !out.unsure) return undefined;
    // Named but not found word by word (`cat x$HOME_DIR/…`): it may be read some other way.
    if (!out.paths.length) out.unsure = true;
    return out;
}

/** Expand a glob word against the filesystem the way bash would (no globstar), capped. */
function expandGlob(word: string, cwd: string): string[] {
    const p = word.replace(/^(~|\$\{?HOME\}?)(?=\/|$)/, homedir()).replace(/\*\*+/g, "*");
    const segs = p.split("/");
    const first = segs.findIndex((x) => /[*?[]/.test(x));
    if (first < 0) return [];
    const base = p.startsWith("/") ? "/" + segs.slice(1, first).join("/") : join(cwd, segs.slice(0, first).join("/"));
    const pattern = segs.slice(first).join("/");
    // Bun's glob never matches dotfiles unless asked; bash does when the pattern starts with a dot.
    const dot = segs.slice(first).some((x) => x.startsWith("."));
    const out: string[] = [];
    try {
        for (const f of new Bun.Glob(pattern).scanSync({ cwd: base, dot, onlyFiles: false, absolute: true })) {
            out.push(f);
            if (out.length >= 500) break;
        }
    } catch {
        // unreadable directory: nothing to expand
    }
    return out;
}

// ripgrep's options that take the next word as their value (ripgrep 15.2's --help).
const RG_VALUE_SHORT = "efEmjgdtTABCMr";

const RG_VALUE_LONG = new Set([
    "regexp", "file", "pre", "pre-glob", "dfa-size-limit", "encoding", "engine", "max-count", "regex-size-limit", "threads", "glob", "iglob",
    "ignore-file", "max-depth", "maxdepth", "max-filesize", "type", "type-not", "type-add", "type-clear", "after-context", "before-context",
    "color", "colors", "context", "context-separator", "field-context-separator", "field-match-separator", "hostname-bin", "hyperlink-format",
    "max-columns", "path-separator", "replace", "sort", "sortr", "generate",
]);

/**
 * Words of a search that only keep files out of it: ripgrep's `!` globs
 * (`-g '!.env*'`, `--glob=!…`, `--iglob …`) and grep's `--exclude=` and
 * `--exclude-dir=`. Naming a .env there isn't reading it. The program must be
 * the real one, spelled exactly (as for the read-only check), and its options
 * are followed one by one, so a `-g` that's another option's value doesn't
 * count (in `rg -e -g '!/.env'` the last word is a path), and nothing after
 * `--` does. Indexes into argv.
 */
function exclusionWords(argv: string[]): number[] {
    const eff = effectiveArgv(argv);
    const off = argv.length - eff.length;
    const word = eff[0] ?? "";
    const slash = word.lastIndexOf("/");
    if (slash >= 0 && !SYSTEM_BIN.has(word.slice(0, slash))) return [];
    const prog = word.slice(slash + 1);
    const out: number[] = [];
    if (prog === "rg") {
        for (let i = 1; i < eff.length; i++) {
            const a = eff[i]!;
            if (a === "--") break;
            if (/^--(glob|iglob)=!/.test(a) || /^-g!/.test(a)) out.push(off + i);
            else if (a.startsWith("--")) {
                if (!a.includes("=") && RG_VALUE_LONG.has(a.slice(2))) {
                    if ((a === "--glob" || a === "--iglob") && eff[i + 1]?.startsWith("!")) out.push(off + i + 1);
                    i++;
                }
            } else if (a.startsWith("-") && a.length > 1) {
                // A cluster: the first letter that takes a value takes the rest of the word, or the next word.
                const k = [...a.slice(1)].findIndex((ch) => RG_VALUE_SHORT.includes(ch));
                if (k >= 0 && k === a.length - 2) {
                    if (a[k + 1] === "g" && eff[i + 1]?.startsWith("!")) out.push(off + i + 1);
                    i++;
                }
            }
        }
    } else if (["grep", "egrep", "fgrep", "ggrep"].includes(prog)) {
        for (let i = 1; i < eff.length; i++) {
            const a = eff[i]!;
            if (a === "--") break;
            if (a.startsWith("--")) {
                const eq = a.indexOf("=");
                const name = a.slice(2, eq < 0 ? undefined : eq);
                if (name === "exclude" || name === "exclude-dir") out.push(off + i + (eq < 0 ? 1 : 0));
                // By any prefix, as getopt_long takes them: `--fil x` is `--file x`.
                if (eq < 0 && name && GREP_VALUE_LONG.some((l) => l.startsWith(name))) i++;
            } else if (a.startsWith("-") && a.length > 1) {
                const k = [...a.slice(1)].findIndex((ch) => GREP_VALUE_SHORT.includes(ch));
                if (k >= 0 && k === a.length - 2) i++;
            }
        }
    }
    return out.filter((i) => i < argv.length);
}

// grep's options that take a value, BSD grep's (macOS) and GNU grep's (with its undocumented -X).
const GREP_VALUE_SHORT = "ABCDdefmX";

const GREP_VALUE_LONG = [
    "after-context", "before-context", "context", "devices", "directories", "regexp", "file", "max-count", "exclude", "exclude-dir",
    "exclude-from", "include", "include-dir", "label", "binary-files", "group-separator",
];

/**
 * The messages of git commit, tag and the like (`-m`, `--message`), by
 * argv index, per simple command: git neither runs nor opens them, so
 * "Fix .claude worktrees" or "Remove the rm calls" in one isn't a path or a
 * command. Only on a line of nothing but git, written out (`git add -A &&
 * git commit -m …`): anything else on it could change what `git` is (a
 * function, alias, PATH, hash, sourced file) or feed it (a substitution, a
 * pipe that could take git's output to a shell), and a redirect, expansion
 * or glob could move the words (`-m >~/.zshrc`, `$X -m .env` with X=-F).
 */
export function messageWords(a: CommandAnalysis): number[][] {
    const none = a.commands.map(() => []);
    if (a.unparsable || a.hasSubstitution || a.unsafeExpansion || a.commands.some((c) => c.after === "|")) return none;
    const plainGit = (c: SimpleCommand) => (c.argv[0] === "git" || c.argv[0] === "/usr/bin/git") && !c.redirectMayFail && !c.expands?.length && !c.globbed?.length;
    if (!a.commands.every(plainGit)) return none;
    return a.commands.map((c) => {
        const argv = c.argv;
        const { index } = gitSubcommand(argv);
        if (!["commit", "tag", "notes", "merge", "revert", "stash"].includes(argv[index] ?? "")) return [];
        const out: number[] = [];
        // Only past options known to take no value: after any other (`-F`, `--fil`, which git
        // takes for --file), the next word may be its value, so the rest stays as it is.
        for (let i = index + 1; i < argv.length && argv[i] !== "--"; i++) {
            const w = argv[i]!;
            if (w === "--message" || /^-[aqvsne]*m$/.test(w)) out.push(++i);
            else if (w.startsWith("--message=") || /^-[aqvsne]*m./.test(w)) out.push(i);
            else if (w.startsWith("-") && !/^-[aqvsne]+$/.test(w) && !GIT_FLAGS.has(w)) break;
        }
        return out.filter((i) => i < c.argv.length);
    });
}

// Options of git commit, tag and the like that take no value.
const GIT_FLAGS = new Set(["--all", "--quiet", "--verbose", "--signoff", "--no-verify", "--amend", "--allow-empty", "--no-edit", "--edit", "--annotate", "--force", "--no-ff", "--ff-only"]);

/** The command line with those messages blanked out, everything else in its place. */
export function withoutMessages(cmd: string): string {
    const a = analyzeCommand(cmd);
    let t = cmd;
    const spans = messageWords(a).flatMap((m, k) => m.map((i) => a.commands[k]!.spans[i]!));
    for (const [from, to] of spans.sort((x, y) => y[0] - x[0])) t = t.slice(0, from) + " ".repeat(to - from) + t.slice(to);
    return t;
}

/**
 * Commands that look at credential files ask first even when read-only.
 * Output is redacted either way; this keeps the model from going fishing.
 * With `cwd`, glob words are expanded so `cat .e*` is caught too. A search's
 * exclusions (`rg -g '!.env*'`) don't count when the command line has
 * nothing the analysis can't follow (expansions, substitutions).
 */
export function sensitiveTarget(cmd: string, opts: { cwd?: string; cavvyHome?: string; env?: ShellEnv } = {}): string | undefined {
    const a = analyzeCommand(cmd);
    const plain = !a.unparsable && !a.hasSubstitution && !a.unsafeExpansion;
    // Words count by position, so not when one can turn into more or fewer (an
    // expansion, a glob: `--exclude dir*/.env`) or isn't the command's (`<.env`).
    // And only when nothing on the line can change what `rg` or `grep` is: the line is read-only
    // (all of notReadOnly's checks: `printf 'x%n' PATH` assigns), each command written out (no `PATH=./bin grep`, `path=./bin;`, `. ./defs.sh`, `hash`).
    const plainLine = isReadOnlyCommand(cmd) && a.commands.every((c) => c.argv[0] === effectiveArgv(c.argv)[0] && !runs(c.argv[0], "hash"));
    const fixed = (c: SimpleCommand) => plain && plainLine && !c.redirectMayFail && !c.expands?.length && !c.globbed?.length;
    const excluded = a.commands.map((c) => new Set(fixed(c) ? exclusionWords(c.argv) : []));
    messageWords(a).forEach((m, k) => m.forEach((i) => excluded[k]!.add(i)));
    // The command line without them: blanked where they were, so the rest keeps its places.
    let text = cmd;
    for (const [from, to] of a.commands.flatMap((c, k) => [...excluded[k]!].map((i) => c.spans[i]!)).sort((x, y) => y[0] - x[0])) text = text.slice(0, from) + " ".repeat(to - from) + text.slice(to);
    const commands = a.commands.map((c, k) => ({ ...c, argv: c.argv.filter((_, i) => !excluded[k]!.has(i)) }));
    // The words as the shell reads them too, so quoting (`cat .e''nv`) doesn't hide a name.
    const unquoted = commands.map((c) => c.argv.join(" ")).join(" ; ");
    // And with the variables it can work out filled in: `cat $CAVVY_HOME/credentials.json`.
    const look = /[$~]/.test(cmd) ? shellVars(cmd, opts.env) : undefined;
    const vars = (t: string) => (look ? matchSensitive(withVarsExpanded(t, look, opts.cwd ?? process.cwd()), opts.cavvyHome) : undefined);
    const direct = matchSensitive(text, opts.cavvyHome) ?? matchSensitive(unquoted, opts.cavvyHome) ?? vars(text) ?? vars(unquoted);
    if (direct || !opts.cwd) return direct;
    // Each pattern in every folder its command might run in (`cd private && cat .e*`). A cd
    // can fail (`cd x || cat .e*`) or run in a pipeline's subshell (`cd x | cat .e*`), so the
    // folders before it count too.
    let dirs: string[] | null = [opts.cwd];
    for (const c of commands) {
        const argv = effectiveArgv(c.argv);
        if (argv[0] === "cd" || argv[0] === "pushd") {
            const to = cdDestination(argv, c.text);
            if (to === undefined) dirs = null;
            else if (dirs) dirs = [...new Set([...dirs, ...dirs.map((d) => resolve(d, to!))])];
            if (dirs && dirs.length > 32) dirs = null;
            continue;
        }
        for (const w of argv) {
            if (!/[*?[]/.test(w)) continue;
            const relative = !/^(\/|~|\$\{?HOME\}?(\/|$))/.test(w);
            if (relative && !dirs) return "files a pattern matches in a folder Cavvy can't work out";
            for (const d of relative ? dirs! : [opts.cwd]) {
                for (const hit of expandGlob(w, d)) {
                    const r = matchSensitive(" " + hit, opts.cavvyHome);
                    if (r) return r;
                }
            }
        }
    }
    return undefined;
}
