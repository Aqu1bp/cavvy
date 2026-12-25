// Shell commands that are asked about whatever the rules say: catastrophic ones, ones that reach other people, ones that
// change what runs later. And the allow rules offered for the rest.

import { existsSync, lstatSync, readlinkSync, statSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { commandsWithDirs, ANALYSIS_LIMIT } from "./located-commands";
import { withoutMessages, messageWords } from "./sensitive-paths";
import { analyzeCommand, shellCommands, type CommandAnalysis } from "./shell-scan";
import { positional, isReadOnlyCommand, isReadOnlySimple, TWO_WORD } from "./read-only";
import { runs, runLevels, effectiveArgv, anyCase, gitSubcommand, shellWord, SHELLS } from "./command-words";
import { CASE_FOLDS, spellings, readSmallFile } from "../util/files";
import { homeAliases } from "../config/legacy";
import { antigravityConfigDirs, opencodeConfigDir } from "../config/paths";

/** dangerousReason's reason for a command that names Cavvy's credential store: guarded, but nothing it destroys. */
export const TOUCHES_CREDENTIALS = "touches Cavvy credential store";

/**
 * A third element marks what reaches beyond the machine it runs on: other people's history, a public registry, the
 * macOS keychain. Those are all that's asked about on one of the user's servers (servers/role.ts), which is there
 * to run agents freely and can be rebuilt; the rest is this machine's own to lose. (Reading other saved secrets,
 * a key file or a token, isn't on this list on any machine.)
 */
const DANGEROUS: [RegExp, string, beyond?: true][] = [
    [/\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*\s+|--recursive\s+)*(-[a-zA-Z]*f[a-zA-Z]*\s+)*(--no-preserve-root\s+)?(\/|\/\*|~|~\/|\$HOME|\$\{HOME\}|\/Users\/?|\/home\/?|\.\.?\/?)(\s|$|;|&|\|)/, "recursive delete of a root, home or parent directory"],
    [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, "fork bomb"],
    [/\bmkfs(\.\w+)?\b/, "formats a filesystem"],
    [/\bdd\b[^\n]*\bof=\/dev\/(?!null)/, "writes directly to a device"],
    [/>\s*\/dev\/(sd|disk|nvme|hd)/, "writes directly to a disk device"],
    [/\b(diskutil)\s+(erase|partition|zero|secureErase)/i, "erases a disk"],
    [/\bchmod\s+(-R\s+)?[0-7]*777\s+\/(\s|$)/, "makes the filesystem world-writable"],
    [/\bchown\s+-R\s+\S+\s+\/(\s|$)/, "recursively changes ownership of /"],
    [/\b(shutdown|reboot|halt|poweroff)\b/, "shuts down or reboots the machine"],
    [/\bkill\s+-9\s+-1\b/, "kills every process"],
    [/\b(curl|wget|fetch)\b[^|\n]*\|\s*(sudo\s+)?(\S*\/)?(env\s+)?(ba|z|da|k)?sh\b/, "pipes a downloaded script into a shell"],
    [/\b(curl|wget)\b[^|\n]*\|\s*(sudo\s+)?(\S*\/)?(env\s+)?(python[0-9.]*|node|ruby|perl|php)\b/, "pipes downloaded code into an interpreter"],
    [/\b((ba|z|da|k)?sh|source|\.)\s+(-s\s+)?<\(\s*(curl|wget)\b/, "runs a downloaded script"],
    [/\b((ba|z|da|k)?sh\s+-c|eval)\s+["']?\$\(\s*(curl|wget)\b/, "runs a downloaded script"],
    [/\bsudo\b/, "runs with elevated privileges"],
    [/\bsecurity\s+(find-generic-password|find-internet-password|dump-keychain|export)\b/, "reads secrets from the keychain", true],
    [/\bgit\s+push\b[^\n]*(\s--force\b|\s-f\b|\s--force-with-lease\b|\s\+\S)/, "force-pushes to a remote", true],
    [/\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f)/, "discards uncommitted work"],
    [/\b(crontab\s+-r|launchctl\s+(unload|remove|bootout))\b/, "removes scheduled jobs or system services"],
    [/\b(npm|pnpm|yarn)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b/, "publishes a package", true],
    [/\bhistory\s+-c\b/, "clears shell history"],
];

/** Bodies of $(...), `...`, <(...) and >(...), outermost first (nested ones come from recursing). */
export function substitutionBodies(cmd: string): string[] {
    const out: string[] = [];
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < cmd.length; i++) {
        const c = cmd[i]!;
        if (c === "\\") {
            i++;
            continue;
        }
        if (quote === "'") {
            if (c === "'") quote = null;
            continue;
        }
        if (c === "'" && !quote) {
            quote = "'";
            continue;
        }
        if (c === '"') {
            quote = quote ? null : '"';
            continue;
        }
        if (c === "`") {
            let j = i + 1;
            while (j < cmd.length && cmd[j] !== "`") j += cmd[j] === "\\" ? 2 : 1;
            out.push(cmd.slice(i + 1, j));
            i = j;
            continue;
        }
        if ((c === "$" || c === "<" || c === ">") && cmd[i + 1] === "(") {
            let depth = 0;
            let j = i + 1;
            for (; j < cmd.length; j++) {
                if (cmd[j] === "(") depth++;
                else if (cmd[j] === ")" && --depth === 0) break;
            }
            out.push(cmd.slice(i + 2, j));
            i = j;
        }
    }
    return out;
}

/**
 * `rm -r` of /, a top-level directory, a home directory, or (unless
 * `cwdOk`) the current/parent directory. In every spelling: on a
 * case-insensitive volume `/USERS/ME` is your home.
 */
function criticalTarget(t: string, cwdOk = false): boolean {
    const homes = [homedir(), ...spellings(homedir())];
    return [t, ...spellings(t)].some((s) => criticalSpelling(s, homes, cwdOk));
}

const USERS_DIR = anyCase(/^\/(Users|home)\/[^/]+$/);

function criticalSpelling(t: string, homes: string[], cwdOk: boolean): boolean {
    let p = t.replace(/^\$\{?HOME\}?(?=\/|$)/, "~");
    const home = homes.find((h) => p === h || p.startsWith(h + "/"));
    if (home) p = "~" + p.slice(home.length);
    while (p.length > 1 && /(\/|\/\.|\/\*)$/.test(p)) p = p.replace(/(\/|\/\.|\/\*)$/, "");
    if (p === "" || p === "/" || /^~[^/]*$/.test(p)) return true;
    if (!cwdOk && (p === "." || p === "*" || /^\.\.(\/\.\.)*$/.test(p))) return true;
    return /^\/[^/]+$/.test(p) || USERS_DIR.test(p);
}

/** The argv checks of dangerousReason, for each program the command runs (through env, exec, nohup…), by any name it's found by. */
const HOST_CONTROL = "controls who can connect to this server";

/** More words than this from one, and it isn't worked out (`{a..z}{a..z}{a..z}`). */
const BRACE_WORDS_MAX = 256;

/**
 * What a word with brace lists stands for, as the shell writes it out: `{host,}` is `host` and nothing, `a{b,c}d`
 * is `abd` and `acd`, `{r..t}x` is `rx`, `sx` and `tx`, and several lists multiply. Undefined when that's more
 * words than can be gone through: the caller takes it for the worst it could be.
 */
function braceWords(word: string): string[] | undefined {
    // The first list with nothing nested inside it, each time, until none is left.
    let words = [word];
    for (let pass = 0; pass < 32; pass++) {
        let changed = false;
        const next: string[] = [];
        for (const w of words) {
            const m = /\{([^{}]*)\}/.exec(w);
            const body = m?.[1];
            const range = body === undefined ? null : /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])$/.exec(body);
            let alts: string[] | undefined;
            if (body !== undefined && body.includes(",")) alts = body.split(",");
            else if (range) {
                const [from, to] = [range[1]!, range[2]!];
                const letters = /^[A-Za-z]$/.test(from) && /^[A-Za-z]$/.test(to);
                const [a, b] = letters ? [from.charCodeAt(0), to.charCodeAt(0)] : [Number(from), Number(to)];
                if (letters || (/\d/.test(from) && /\d/.test(to))) {
                    if (Math.abs(b - a) >= BRACE_WORDS_MAX) return undefined;
                    alts = [];
                    for (let i = a; a <= b ? i <= b : i >= b; i += a <= b ? 1 : -1) alts.push(letters ? String.fromCharCode(i) : String(i));
                }
            }
            if (!m || !alts) {
                // Braces that list nothing are themselves; marked so they aren't looked at again.
                next.push(m ? w.slice(0, m.index) + "\u0001" + body + "\u0002" + w.slice(m.index + m[0].length) : w);
                changed ||= Boolean(m);
                continue;
            }
            changed = true;
            for (const alt of alts) next.push(w.slice(0, m.index) + alt + w.slice(m.index + m[0].length));
            if (next.length > BRACE_WORDS_MAX) return undefined;
        }
        words = next;
        if (!changed) break;
    }
    return words.map((w) => w.replace(/\u0001/g, "{").replace(/\u0002/g, "}"));
}

const POSIX_CLASSES: Record<string, (c: string) => boolean> = {
    alpha: (c) => /[A-Za-z]/.test(c),
    lower: (c) => /[a-z]/.test(c),
    upper: (c) => /[A-Z]/.test(c),
    digit: (c) => /[0-9]/.test(c),
    alnum: (c) => /[A-Za-z0-9]/.test(c),
    xdigit: (c) => /[0-9A-Fa-f]/.test(c),
    word: (c) => /\w/.test(c),
    punct: (c) => /[!-/:-@[-`{-~]/.test(c),
    space: (c) => /\s/.test(c),
    blank: (c) => c === " " || c === "\t",
};

/** One place in a pattern: `*` (any run of characters), or a test of the one character there. */
type PatternPart = "*" | ((c: string) => boolean);

/**
 * A path segment as the pattern the shell would match with it, or undefined for one that can't be read as a
 * pattern (a list in parentheses, a class it doesn't know, a `[` that never closes).
 */
function patternParts(segment: string): PatternPart[] | undefined {
    const parts: PatternPart[] = [];
    for (let i = 0; i < segment.length; i++) {
        const c = segment[i]!;
        if (c === "*") {
            // Several in a row are one.
            if (parts.at(-1) !== "*") parts.push("*");
        } else if (c === "?") parts.push(() => true);
        else if (c === "[") {
            // Read as the shell does: an optional `!`, a `]` right after that is itself, then characters, ranges
            // and `[:classes:]` up to the closing `]`.
            let j = i + 1;
            const not = segment[j] === "!" || segment[j] === "^";
            if (not) j++;
            const tests: ((c: string) => boolean)[] = [];
            if (segment[j] === "]") {
                tests.push((x) => x === "]");
                j++;
            }
            for (; j < segment.length && segment[j] !== "]"; j++) {
                if (segment.startsWith("[:", j)) {
                    const close = segment.indexOf(":]", j + 2);
                    const cls = close < 0 ? undefined : POSIX_CLASSES[segment.slice(j + 2, close)];
                    if (!cls) return undefined;
                    tests.push(cls);
                    j = close + 1;
                } else if (segment[j + 1] === "-" && j + 2 < segment.length && segment[j + 2] !== "]") {
                    const [from, to] = [segment[j]!, segment[j + 2]!];
                    tests.push((x) => x >= from && x <= to);
                    j += 2;
                } else {
                    const one = segment[j]!;
                    tests.push((x) => x === one);
                }
            }
            if (j >= segment.length || !tests.length) return undefined;
            parts.push((x) => tests.some((t) => t(x)) !== not);
            i = j;
        } else if ("()|".includes(c)) return undefined;
        // Braces still here list nothing (braceWords wrote the lists out): they're themselves, like any other character.
        else parts.push((x) => x === c);
    }
    return parts;
}

/**
 * Could a path segment be `name`? "is" when it's written out; "matches" when it's a pattern the shell would match
 * `name` with; "maybe" for a pattern that can't be read. Matched a place at a time, so no word can make it slow.
 */
function segmentMatches(segment: string, name: string): "is" | "matches" | "maybe" | "no" {
    if (segment === name) return "is";
    if (!/[*?[(|]/.test(segment)) return "no";
    // A pattern doesn't match a leading dot unless it's written with one.
    if (name.startsWith(".") && !segment.startsWith(".")) return "no";
    const parts = patternParts(segment);
    if (!parts) return "maybe";
    // The places in `name` the pattern so far can have got to.
    let at = new Set([0]);
    for (const part of parts) {
        const next = new Set<number>();
        for (const i of at) {
            if (part === "*") for (let j = i; j <= name.length; j++) next.add(j);
            else if (i < name.length && part(name[i]!)) next.add(i + 1);
        }
        at = next;
        if (!at.size) return "no";
    }
    return at.has(name.length) ? "matches" : "no";
}

/**
 * Does a word name the folder a server keeps its sign-ins in (`.cavvy/server`)? However it's written: with a
 * doubled slash, a `./` or an `x/..` on the way, brace lists, or a pattern in place of one of its two parts. A
 * pattern in both places isn't taken for it: a star, a dot-star and a star with slashes between is how commands
 * say "not in hidden folders", and names nothing in particular.
 */
function namesServerFolder(word: string): boolean {
    const words = braceWords(word);
    // Too many to go through: guarded if it could be naming Cavvy's folder at all.
    if (!words) return /cavvy|harness/.test(word);
    for (const one of words) {
        // As the path it comes to: `a//b`, `a/./b` and `a/x/../b` are all `a/b`.
        const parts: string[] = [];
        for (const part of one.split("/")) {
            if (part === "" || part === ".") continue;
            if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
            else parts.push(part);
        }
        for (let at = 0; at + 1 < parts.length; at++) {
            const home = [segmentMatches(parts[at]!, ".cavvy"), segmentMatches(parts[at]!, ".harness")];
            if (home.every((h) => h === "no")) continue;
            const folder = segmentMatches(parts[at + 1]!, "server");
            // One part behind a pattern (or one that can't be read) counts when the other is written out.
            if (home.includes("is") ? folder !== "no" : folder === "is") return true;
        }
    }
    return false;
}

/** Programs that publish a package when `publish` is what they're told to do, whatever options come before it. */
const PUBLISHERS = ["npm", "pnpm", "yarn", "bun", "cargo", "uv", "poetry", "pdm", "hatch", "flit", "deno", "lerna", "changeset", "vsce", "jsr", "gradle", "gradlew"];
/** Maven's options that take the next word as their value (a profile or a module may be named `deploy`). */
const MVN_VALUED = new Set(["-P", "--activate-profiles", "-pl", "--projects", "-f", "--file", "-s", "--settings", "-gs", "--global-settings", "-T", "--threads", "-rf", "--resume-from", "-l", "--log-file"]);

/**
 * A command that changes what others have, read from its words as the shell would run them: a `git push` that
 * forces (`--force`, `--force-with-lease`, a short option with `f` in it, a `+` refspec), wherever git's own
 * options put the `push`; or a package manager publishing. Asked about on every machine.
 *
 * Publishing is what the program is told to do, not a word among its arguments: `pnpm -r publish` and
 * `yarn workspace web publish` publish; `pnpm --filter web test publish` runs tests named for it.
 */
function reachesBeyond(argv: string[]): string | undefined {
    const prog = argv[0];
    // What a package runner runs (`npx lerna publish`, `bunx changeset@2 publish`): judged as itself.
    if (runs(prog, "npx", "bunx", "pnpx")) {
        const at = argv.findIndex((a, i) => i > 0 && !a.startsWith("-"));
        return at > 0 ? reachesBeyond([argv[at]!.replace(/(?<=.)@[^/]*$/, ""), ...argv.slice(at + 1)]) : undefined;
    }
    if (runs(prog, "git")) {
        const { index } = gitSubcommand(argv);
        if (argv[index] !== "push") return undefined;
        for (let j = index + 1; j < argv.length; j++) {
            const a = argv[j]!;
            if (PUSH_VALUE_OPTS.has(a)) j++;
            else if (/^--force(-with-lease|-if-includes)?(=|$)/.test(a) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) || /^\+./.test(a)) return "force-pushes to a remote";
        }
        return undefined;
    }
    const args = argv.slice(1);
    const cut = args.indexOf("--");
    // Its own words: what follows a `--` is handed on to something else (`npm test -- publish`).
    const own = cut < 0 ? args : args.slice(0, cut);
    // The words that aren't options (cargo's `+toolchain` is one), each with whether it may be the value of the
    // option before it (`--filter web`).
    const words = own.flatMap((a, i) => (a.startsWith("-") || a.startsWith("+") ? [] : [{ a, at: i, value: i > 0 && own[i - 1]!.startsWith("-") && !own[i - 1]!.includes("=") }]));
    if (runs(prog, ...PUBLISHERS)) {
        // What it's told to do: the first word that isn't an option's value. `publish` is never taken for a value.
        const told = words.find((w) => !w.value || w.a === "publish");
        if (!told) return undefined;
        if (told.a === "publish") return "publishes a package";
        const after = words.filter((w) => w.at > told.at);
        // In a workspace, or in each: publishing if that's what follows (`yarn workspace web publish`,
        // `yarn workspaces foreach npm publish`).
        if (["workspace", "workspaces", "foreach"].includes(told.a) && after.some((w) => w.a === "publish")) return "publishes a package";
        // A script named for it.
        if (told.a === "run" && after[0]?.a === "publish") return "publishes a package";
        // What it's asked to run, judged as itself (`npm exec -- lerna publish`, `pnpm dlx changeset publish`).
        if (["exec", "x", "dlx"].includes(told.a)) {
            const rest = args.slice(told.at + 1).filter((a, i) => !(i === 0 && a === "--"));
            const at = rest.findIndex((a) => !a.startsWith("-"));
            return at >= 0 ? reachesBeyond([rest[at]!.replace(/(?<=.)@[^/]*$/, ""), ...rest.slice(at + 1)]) : undefined;
        }
        // Gradle's task of that name, in the root project or one of its own (`:lib:publish`).
        if (runs(prog, "gradle", "gradlew") && words.some((w) => !w.value && /(^|:)publish$/.test(w.a))) return "publishes a package";
        return undefined;
    }
    const told = words.find((w) => !w.value)?.a;
    if (runs(prog, "twine") && told === "upload") return "publishes a package";
    if (runs(prog, "gem") && told === "push") return "publishes a package";
    if (runs(prog, "mvn", "mvnw") && own.some((a, i) => a === "deploy" && !(i > 0 && MVN_VALUED.has(own[i - 1]!)))) return "publishes a package";
    if (runs(prog, "dotnet") && told === "nuget" && own.includes("push")) return "publishes a package";
    return undefined;
}

function dangerousArgv(argv0: string[], depth: number, server: boolean): string | undefined {
    for (const { argv, at } of runLevels(argv0)) {
        // What env -S's string runs: checked as a command line of its own, so the patterns see it too.
        if (at < 0) return depth < 4 ? dangerousReason(argv.map(shellWord).join(" "), depth + 1, false, server) : undefined;
        const prog = argv[0];
        const args = argv.slice(1);
        const dd = args.indexOf("--");
        const opts = dd < 0 ? args : args.slice(0, dd);
        const operands = dd < 0 ? positional(args) : [...positional(args.slice(0, dd)), ...args.slice(dd + 1)];
        // On a server: `cavvy host pair` signs a machine in, and an agent that could run it could connect as one and
        // answer its own prompts (src/servers/host.ts). Read from the words as the shell would run them, so quoting one
        // doesn't hide it; everything under `host` but the commands that only look counts, a word still to be worked
        // out (`$verb`) included.
        // A program still to be worked out (`$c host pair`) counts as Cavvy when what follows is `host`; and `{host,}`
        // is `host` once the shell has expanded it.
        const first = args[0] ?? "";
        const isHost = first === "host" || /[$`]/.test(first) || (/[{}]/.test(first) && (braceWords(first)?.includes("host") ?? true));
        if ((runs(prog, "cavvy", "harness") || (/[$`]/.test(prog ?? "") && first === "host")) && isHost && !["", "status", "check", "version", "-h", "--help"].includes(args[1] ?? "")) {
            return HOST_CONTROL;
        }
        // A force-push or a publish however it's spelled: `git -C repo push "--force"`, `pnpm -r publish`. The patterns
        // above only see the plainest spellings, and on one of the user's servers these are what's left to ask about.
        const beyond = reachesBeyond(argv);
        if (beyond) return beyond;
        // The server's own folder, in the words as the shell has unquoted them (`~/.cavvy/'server'/…`), and behind a
        // pattern that would match it (`~/.cavvy/serve?/…`).
        if (argv.some(namesServerFolder)) return TOUCHES_CREDENTIALS;
        if (!server && runs(prog, "rm") && opts.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive") && operands.some((o) => criticalTarget(o))) {
            return "recursive delete of a root, home or parent directory";
        }
        if (!server && runs(prog, "find") && args.some((a) => a === "-delete" || a === "-exec" || a === "-execdir") && criticalTarget(args[0] ?? ".", true)) {
            return "deletes or runs commands across a root or home directory";
        }
        // Look inside `sh -c '...'` and `eval ...`.
        if (runs(prog, ...SHELLS)) {
            const c = args.findIndex((a) => /^-[a-zA-Z]*c$/.test(a));
            if (c >= 0 && args[c + 1] !== undefined) {
                const r = dangerousReason(args[c + 1]!, 0, false, server);
                if (r) return r;
            }
        }
        if (runs(prog, "eval") && args.length) {
            const r = dangerousReason(args.join(" "), 0, false, server);
            if (r) return r;
        }
    }
    return undefined;
}

/**
 * The command line with each program's name as the volume finds it (`RM`
 * as rm, `/BIN/SH` as /bin/sh) and unquoted (`"sudo"` as sudo), so the
 * patterns above see it; the rest is left as written. One per spelling.
 */
function programsSpelled(cmd: string): string[] {
    const a = analyzeCommand(cmd);
    const out = new Set<string>();
    for (const fold of [...CASE_FOLDS]) {
        const edits: [number, number, string][] = [];
        for (const c of a.commands) {
            for (const { argv, at } of runLevels(c.argv)) {
                const span = at >= 0 ? c.spans[at] : undefined;
                if (span) edits.push([span[0], span[1], fold(argv[0]!)]);
            }
        }
        let t = cmd;
        for (const [from, to, name] of edits.sort((x, y) => y[0] - x[0])) t = t.slice(0, from) + name + t.slice(to);
        if (t !== cmd) out.add(t);
    }
    return [...out];
}

/** Matched in every spelling of the command, like SENSITIVE. */
const CREDENTIAL_STORE = anyCase(/\.(cavvy|harness)\/(credentials|providers)\.json|\.(cavvy|harness)\/server(?=$|[/\s'";|&)<>])/);
const STARTUP_FILE = anyCase(/>\s*~\/\.(bash|zsh)(rc|_profile|env)|>\s*~\/\.profile/);

/** Programs that only read or copy their input, whatever their options: a here-document's data stays data with them (not sort: --compress-program runs one). */
const DATA_READERS = new Set(["cat", "tee", "wc", "head", "tail", "uniq", "cut", "tr", "nl", "grep", "egrep", "fgrep"]);

/** Files whose contents run later: shell startup files, anything in a .git, Cavvy's and agent CLIs' configuration. */
const RUNS_LATER = anyCase(/(^|\/)\.(bash(rc|_profile|_login|_logout|env|_aliases)|zsh(rc|env|_profile)|zprofile|zlogin|zlogout|profile|kshrc|mkshrc|envrc)$|(^|\/)\.git(\/|$)|(^|\/)\.(cavvy|harness|claude|codex|opencode|grok|agents)(\/|$)|(^|\/)(\.mcp\.json|opencode\.jsonc?)$|(^|\/)(crontab|\.config\/(fish|git|nvim|systemd|autostart|opencode)|Library\/LaunchAgents)(\/|$)/);

/**
 * The line with its here-documents' data blanked (lines kept), when that data
 * can only be data: where it ends is certain, the line has nothing the checks
 * don't follow, and each program on it is one of DATA_READERS, by name and
 * run directly (`cat <<EOF | sh` or `bash <<EOF` runs it). Otherwise undefined.
 */
export function withoutHeredocData(cmd: string): string | undefined {
    const a = shellCommands(cmd);
    if (!a.heredoc || !a.heredocBodies || a.unparsable || a.heredocOpen || a.hasSubstitution || a.unsafeExpansion || a.bareRedirect) return undefined;
    if (!a.commands.every((c) => DATA_READERS.has(c.argv[0] ?? "") && !c.expands?.includes(0) && !c.globbed?.includes(0))) return undefined;
    // Data written where something runs it later is code: a shell startup file, a git hook or
    // config, the agents' configuration. Whatever writes it there (`>`, `>>`, `tee -a`, uniq's OUTPUT).
    const targets = [...a.redirects, ...a.commands.filter((c) => c.argv[0] === "tee" || c.argv[0] === "uniq").flatMap((c) => c.argv.slice(1).filter((w) => !w.startsWith("-")))];
    if (targets.some((t) => RUNS_LATER.test(t) || [t, ...spellings(t)].some((s) => RUNS_LATER.test(s)))) return undefined;
    let t = cmd;
    for (const [from, to] of a.heredocBodies) t = t.slice(0, from) + t.slice(from, to).replace(/[^\n]/g, " ") + t.slice(to);
    // Blanking must leave what runs as it was, word for word and place for place.
    const same = (x: CommandAnalysis) => JSON.stringify(x.commands.map((c) => [c.argv, c.spans, c.after ?? ""]));
    const b = shellCommands(t);
    return !b.heredocOpen && !b.unparsable && same(b) === same(a) ? t : undefined;
}

/**
 * Returns a reason if the command matches a known-catastrophic pattern.
 * A here-document's data counts only when something may run it.
 * `server`: on one of the user's servers, where only what reaches beyond the machine counts (DANGEROUS), with
 * Cavvy's own credentials and who may connect to the server.
 */
export function dangerousReason(cmd: string, depth = 0, dataBlanked = false, server = false): string | undefined {
    if (!dataBlanked) {
        const t = withoutHeredocData(cmd);
        if (t !== undefined) return dangerousReason(t, depth, true, server);
    }
    const said = withoutMessages(cmd);
    for (const text of [said, ...programsSpelled(said)]) for (const [re, reason, beyond] of DANGEROUS) if ((beyond || !server) && re.test(text)) return reason;
    const spelled = [said, ...spellings(said)];
    if (spelled.some((t) => CREDENTIAL_STORE.test(t))) return TOUCHES_CREDENTIALS;
    if (!server && spelled.some((t) => STARTUP_FILE.test(t))) return "overwrites a shell startup file";
    if (depth > 4) return undefined;
    const a = analyzeCommand(cmd);
    for (const c of a.commands) {
        const r = dangerousArgv(c.argv, depth, server);
        if (r) return r;
    }
    for (const body of substitutionBodies(cmd)) {
        const r = dangerousReason(body, depth + 1, false, server);
        if (r) return r;
    }
    return undefined;
}

// Paths whose contents configure Cavvy, the agent CLIs it runs, or git:
// permissions, hooks, MCP servers, skills, git hooks/fsmonitor. A shell command
// that isn't read-only and names one asks, like an Edit of the same file would.
// OpenCode's global config (~/.config/opencode, $XDG_CONFIG_HOME/opencode) too; see configTarget for where it is.
const CONFIG_PATH = /(^|[\s'"=:/])(\.cavvy|\.harness|\.codex|\.opencode|\.grok|\.agents|\.mcp\.json|opencode\.jsonc?|\.git|\.config\/opencode|\$\{?XDG_CONFIG_HOME\}?\/opencode)(?=$|[/\s'";|&)>])/i;
// .claude/ too, but see claudeConfigIn.
const CLAUDE_DIR = /(^|[\s'"=:/])\.claude(?=$|[/\s'";|&)>])/gi;
const WORKTREE = /\/worktrees\/([^/\s'"`;|&()<>*?[\]{}$\\]+)(?=$|[/\s'";|&)>])/iy;

/**
 * Could something in the text lead a path back up out of a folder: a `..`, a
 * pattern that could match one (`.*`), or an expansion? A name starts at a
 * separator, `=` or `:`, and runs to the next separator. In one pass, so a
 * long command can't make it slow.
 */
function climbs(text: string): boolean {
    for (const chunk of text.split(/[/\s'"]/)) {
        let dot = false;
        let firstDot = false;
        let boundary = true;
        for (let i = 0; i < chunk.length; i++) {
            const c = chunk[i]!;
            if (c === "`") return true;
            if (c === "$") {
                // Only bare numeric parameters are safe: zsh's $?:h is ".".
                // Conservatively reject modifiers, subscripts and nested forms.
                // Consume the pair so $$? isn't scanned as $? again.
                if (chunk[i - 1] === "\\" || !/[?#$]/.test(chunk[i + 1] ?? "") || /[:[({]/.test(chunk[i + 2] ?? "")) return true;
                firstDot = boundary = false;
                i++;
                continue;
            }
            if ((dot && /[*?[]/.test(c)) || (firstDot && c === ".")) return true;
            firstDot = boundary && c === ".";
            dot ||= firstDot;
            boundary = c === "=" || c === ":";
        }
    }
    return false;
}

/**
 * Does the text name something in a .claude/ folder? Not what's in a Claude
 * Code worktree (.claude/worktrees/<name>/): those are git checkouts, projects
 * of their own (see withoutWorktrees in checker.ts), and `cd
 * .claude/worktrees/x && bun test` isn't about .claude config. Text can't
 * show where a quoted name ends, so one only counts as a worktree when
 * nothing in the command could climb back out (after it, or before it, in a
 * link made to point up: `ln -s ../.. .claude/worktrees/x/up`), and its name
 * isn't like the config's.
 */
function claudeConfigIn(text: string): boolean {
    let climbing: boolean | undefined;
    for (const m of text.matchAll(CLAUDE_DIR)) {
        WORKTREE.lastIndex = m.index + m[0].length;
        const w = WORKTREE.exec(text);
        if (!w || (climbing ??= climbs(text))) return true;
        const name = w[1]!;
        if (name === "." || name === ".." || spellings(name).some((n) => /^(\.(cavvy|harness|claude|codex|opencode|grok|agents|git|mcp\.json)|opencode\.jsonc?)$/.test(n))) return true;
    }
    return false;
}

// `git config` keys that make later read-only git commands run programs.
const GIT_EXEC_CONFIG = /\bgit\b[^|;&\n]*\bconfig\b[^|;&\n]*\b(core\.(fsmonitor|pager|editor|sshcommand|hookspath|askpass)|diff\.[^\s=]*(external|textconv|command)|filter\.|alias\.|credential\.|gpg\.|sequence\.editor|uploadpack\.|merge\.[^\s=]*driver|include\.|includeif\.)/i;

const DEFAULT_BRANCH = /^(refs\/heads\/)?(main|master|trunk)$/;
// `git push` options that take a value as the next word.
const PUSH_VALUE_OPTS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

/**
 * A `git push` that updates the default branch (main/master/trunk) by name,
 * or every branch at once. Auto mode always asks for these: what the
 * developer asked for rarely spells out the destination, and the reviewer
 * can read "push the branch" as covering it.
 */
export function pushesDefaultBranch(cmd: string, cwd?: string): string | undefined {
    const commands = commandsWithDirs(cmd, cwd);
    // The branch an earlier command on the line moved to (`git checkout main && git merge x && git push`): what a
    // later push from the same folder sends when it names no branch, whatever is checked out as this is read.
    let moved: { to: string; dir: string | null | undefined; made: boolean } | undefined;
    for (const { programs, dir } of commands) {
        for (const argv of programs) {
            if (!runs(argv[0], "git")) continue;
            const { index: i, dirs } = gitSubcommand(argv);
            if (argv[i] === "checkout" || argv[i] === "switch") {
                const rest = argv.slice(i + 1);
                const words = rest.filter((a) => !a.startsWith("-"));
                const made = rest.findIndex((a) => /^-[bBcC]$/.test(a) || a === "--create" || a === "--force-create" || a === "--orphan");
                // Somewhere else's checkout (-C), files brought back (`checkout <tree> <paths>`, `--`, -p) and a
                // detached head move this folder's branch nowhere.
                if (dirs.length || rest.includes("--") || rest.some((a) => a === "-p" || a === "--patch" || a === "--detach" || a === "-d")) continue;
                let to: string | undefined;
                if (made >= 0) to = rest[made + 1];
                else if (words.length === 1) to = rest.some((a) => a === "-t" || a === "--track") ? words[0]!.replace(/^[^/]+\//, "") : words[0];
                // Made with the flags that only ever name a branch: that's what a push now sends, whatever it's called.
                if (to) moved = { to, dir, made: made >= 0 };
                continue;
            }
            if (argv[i] !== "push") continue;
            const positional: string[] = [];
            for (let j = i + 1; j < argv.length; j++) {
                const a = argv[j]!;
                if (a === "--all" || a === "--mirror" || a === "--branches") return `git push ${a}`;
                if (PUSH_VALUE_OPTS.has(a)) j++;
                else if (!a.startsWith("-")) positional.push(a);
            }
            // positional[0] is the remote; the rest are refspecs ([+]src[:dst]).
            const specs = positional.slice(1);
            // A single word may be a file brought back, not a branch: one that isn't the default branch's name
            // leaves the branch to what's checked out now, so it only ever adds a reason to ask. A branch that was
            // made on the line is the branch.
            const here = moved && !dirs.length && moved.dir === dir && (moved.made || DEFAULT_BRANCH.test(moved.to)) ? moved.to : undefined;
            const branch = here ?? (typeof dir === "string" ? headBranch(resolve(dir, ...dirs)) : undefined);
            // Without a refspec git pushes the current branch (push.default "simple").
            if (!specs.length && branch && DEFAULT_BRANCH.test(branch)) return `git push from ${branch}`;
            if (!specs.length && dir === null && !here) return "git push (branch unknown)";
            for (const spec of specs) {
                let dst = spec.replace(/^\+/, "").split(":").pop()!;
                if ((dst === "HEAD" || dst === "@") && dir === null && !here) return "git push to HEAD (branch unknown)";
                if ((dst === "HEAD" || dst === "@") && branch) dst = branch;
                if (DEFAULT_BRANCH.test(dst)) return `git push to ${dst.replace(/^refs\/heads\//, "")}`;
            }
        }
    }
    return commands.exhausted ? ANALYSIS_LIMIT : undefined;
}

/** The branch checked out in the repo that contains dir, from its HEAD file (without running git). */
export function headBranch(dir: string): string | undefined {
    for (let d = resolve(dir); ; d = dirname(d)) {
        const dotGit = join(d, ".git");
        if (existsSync(dotGit)) {
            try {
                let gitDir = dotGit;
                if (!statSync(dotGit).isDirectory()) {
                    const m = readSmallFile(dotGit)?.match(/^gitdir:\s*(.+?)\s*$/m);
                    if (!m) return undefined;
                    gitDir = resolve(d, m[1]!);
                }
                const head = join(gitDir, "HEAD");
                // git still follows a HEAD that's a symlink to the branch's ref file.
                if (lstatSync(head).isSymbolicLink()) return readlinkSync(head).match(/(?:^|\/)refs\/heads\/(.+)$/)?.[1];
                return readSmallFile(head)?.match(/^ref:\s*refs\/heads\/(.+?)\s*$/m)?.[1];
            } catch {
                return undefined;
            }
        }
        if (dirname(d) === d) return undefined;
    }
}

export function configTarget(cmd: string, cavvyHome?: string): string | undefined {
    const commands = commandsWithDirs(withoutMessages(cmd), undefined);
    if (commands.exhausted) return ANALYSIS_LIMIT;
    if (isReadOnlyCommand(cmd)) return undefined;
    const a = analyzeCommand(cmd);
    const messages = messageWords(a);
    const unquoted = a.commands.map((c, k) => c.argv.filter((_, i) => !messages[k]!.includes(i)).join(" ")).join(" ; ");
    // In every spelling (on a case-insensitive volume `.CAVVY/` is `.cavvy/`), and by the link at Harness's old place.
    const homes = cavvyHome ? [cavvyHome, ...homeAliases(cavvyHome)].flatMap(spellings) : [];
    // OpenCode's global config by its path, where XDG_CONFIG_HOME puts it, and Antigravity's.
    const opencode = [opencodeConfigDir(), ...antigravityConfigDirs()].flatMap(spellings);
    const bodies = commands.flatMap((c) => c.programs.map((argv) => argv.join(" ")));
    for (const text of [withoutMessages(cmd), unquoted, ...bodies].flatMap(spellings)) {
        if (CONFIG_PATH.test(text) || claudeConfigIn(text)) return "cavvy or git configuration";
        if (GIT_EXEC_CONFIG.test(text)) return "git settings that run programs";
        if (homes.some((h) => text.includes(h))) return "cavvy configuration";
        if (opencode.some((h) => text.includes(h))) return "cavvy or git configuration";
    }
    return undefined;
}

/** Suggest prefix rules for each simple command (`npm run test:*`). */
export function suggestBashRules(cmd: string): string[] {
    const a = shellCommands(cmd);
    // Rules come from what runs, never a here-document's data. When where its data ends isn't certain, none.
    if (a.heredoc && (a.unparsable || a.heredocOpen)) return [];
    const out: string[] = [];
    for (const c of a.commands) {
        const argv = effectiveArgv(c.argv);
        if (!argv.length || isReadOnlySimple(argv)) continue;
        const prog = argv[0]!;
        let n = TWO_WORD.has(prog) ? 2 : 1;
        if (["npm", "pnpm", "yarn", "bun"].includes(prog) && argv[1] === "run") n = 3;
        if ((prog === "python" || prog === "python3") && argv[1] === "-m") n = 3;
        const words = argv.slice(0, n).filter((w, i) => i === 0 || !w.startsWith("-") || (n === 3 && i === 1 && w === "-m"));
        const rule = `Bash(${words.join(" ")}:*)`;
        if (!out.includes(rule)) out.push(rule);
    }
    return out.slice(0, 3);
}
