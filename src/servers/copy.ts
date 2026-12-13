// The one-time copy offered when a server is added: this machine's settings,
// memory, skills and commands, so Cavvy there starts out working the way it
// does here.
//
// Never copied:
//   - keys and sign-ins: nothing from the credential stores, no settings that
//     can hold one (`env`, an MCP server's `env` or `headers`), and no file
//     that reads like it has one in it;
//   - hooks and the status line: they're commands, and would run on the server;
//   - the permission mode: a server decides its own;
//   - permission rules and MCP servers, unless they're of a shape that can't
//     hold a key: a rule of plain words with no options in it; an MCP server
//     that's only a package to run (`npx -y @scope/server`) or a public
//     address with a plain path. A key can sit anywhere in the others, so
//     they aren't searched for one: they stay, and the user is told how many.
//
// Nothing already on the server is replaced: a file that's there is kept.

import { windowsUpload, WINDOWS_COPY } from "./windows";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { basename, join, relative, sep } from "path";
import { cavvyHome, paths } from "../config/paths";
import type { McpServerConfig, Settings } from "../config/settings";
import { accountProtectedPaths } from "../providers/accounts";
import { childEnv } from "../util/env";
import { canonical, isInside } from "../util/files";
import { matchesSecretPattern } from "../util/secret-patterns";
import { hostOf, printable, remoteSh, ssh } from "./ssh";
import { ServerError, type ServerEntry } from "./store";

/** Settings that are a way of working, and can't hold a secret or run a command. */
export const SETTINGS_KEYS = [
    "model",
    "smallModel",
    "reviewModel",
    "effort",
    "fastMode",
    "autoCompact",
    "autoCompactThreshold",
    "idleCompaction",
    "idleCompactionMinTokens",
    "showThinking",
    "suggestTasks",
    "maxOutputTokens",
    "webSearch",
    "bashTimeout",
    "pacedOutput",
    "claudeCode",
    "agentCli",
    "codex",
    "notifications",
    "notifyAfterSeconds",
    "autoSettleDays",
    "followUpBehavior",
    "autoResume",
    "delegation",
    "worktree",
] as const satisfies readonly (keyof Settings)[];

/** A host only this machine, or its own network, can reach. */
export function localHost(host: string): boolean {
    const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    // An address written out in IPv6: loopback, the private and link-local ranges, and any IPv4 address in IPv6
    // clothes (`::ffff:…`), which could be a local one. (A name can start with these letters too, so only here.)
    if (h.includes(":")) return h === "::" || h === "::1" || /^f[cde]/.test(h) || h.startsWith("::ffff:");
    if (/\.(local|localhost|localdomain|internal|lan|home\.arpa)$/.test(h) || h === "localhost" || !h.includes(".")) return true;
    // Loopback, private, link-local, and the range private networks between machines use (100.64/10).
    return /^(0\.|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h);
}

// Telling a name from a key. A key or a token is long, or made of letters and digits at random; a name is short
// parts that each read as a word or a number. What's judged is each run of letters and digits between the dots,
// dashes and underscores. test/servers-unit.test.ts measures it: random tokens of 16 characters or more, in the
// alphabets keys come in, against the names commands and addresses are made of.

/** A number or a date. */
const DIGITS = /^\d{1,8}$/;
/** Small letters, with one group of digits at most: lint, python3, md5sum, sha256sum, k8s, i18n, 7zip. */
const LOWER = /^(?:[a-z]+(?:\d{1,4}[a-z]*)?|\d{1,4}[a-z]+)$/;
/** Capitals, with digits after: README, JSON, HTTP2. */
const UPPER = /^[A-Z]+\d{0,4}$/;
/** Words run together, each after the first starting with a capital: AppIcon, getUserById, JSONSchema, AppIcon1024. */
const CAMEL = /^(?:[a-z]+|[A-Z]{1,5})?(?:[A-Z][a-z]+)+\d{0,4}$/;

function nameLike(run: string): boolean {
    if (DIGITS.test(run) || LOWER.test(run) || UPPER.test(run)) return true;
    if (!CAMEL.test(run)) return false;
    // Letters at random fall into capitalised "words" of a letter or two; a name's words are longer.
    const letters = run.replace(/\d+$/, "");
    const words = (letters.match(/[A-Z][a-z]+/g)?.length ?? 0) + (/^(?:[a-z]+|[A-Z]{2,5}(?=[A-Z][a-z]))/.test(letters) ? 1 : 0);
    return letters.length / words >= 2.75;
}

/**
 * Whether every run of letters and digits in it reads as part of a name. A run of more than 15 doesn't, whatever
 * it's made of. One short run may be odd (MyApp, iOS); a token is odd all through. And a name has a run or two
 * that mix letters with digits (x86_64, arm64-v8a), where a key written in groups has them in most.
 */
function plainRuns(s: string): boolean {
    if ((s.match(/\d/g)?.length ?? 0) > 10) return false;
    let odd = 0;
    let mixed = 0;
    for (const run of s.split(/[._-]+/)) {
        if (!run) continue;
        if (run.length > 15) return false;
        if (/\d/.test(run) && /[A-Za-z]/.test(run) && ++mixed > 2) return false;
        if (nameLike(run)) continue;
        if (run.length > 8 || ++odd > 1) return false;
    }
    return true;
}

/**
 * A word that's plainly a name: letters first, then letters, digits, and
 * dots, dashes or underscores between, each part of it reading as a name
 * does (plainRuns). Not something made up of letters and digits at random,
 * which is what a key or a token in an address looks like.
 */
function plainWord(s: string): boolean {
    return s.length <= 40 && /^[A-Za-z][A-Za-z0-9]*([._-][A-Za-z0-9]+)*$/.test(s) && plainRuns(s);
}

/** A package as a runner takes it: `name`, `@scope/name`, either with `@version`. */
export function packageSpec(s: string): boolean {
    const m = /^(@[a-z0-9][a-z0-9._-]*\/)?([a-z0-9][a-z0-9._-]*)(@[A-Za-z0-9][A-Za-z0-9._-]*)?$/.exec(s);
    return m !== null && plainWord(m[2]!.replace(/^[0-9]+/, "x")) && s.length <= 100;
}

/**
 * Programs that fetch a package and run it, and the word each needs first to do that. Only these: any other program
 * (`node server.js`, `docker run …`) runs what's on this machine, or takes arguments that can't be told from a key.
 */
export const RUNNERS: Record<string, string | undefined> = { npx: undefined, bunx: undefined, uvx: undefined, pnpm: "dlx", yarn: "dlx", pipx: "run" };
/** Options a runner takes that say nothing but how to run: none of them has a value. */
export const RUNNER_FLAGS = new Set(["-y", "--yes", "-q", "--quiet", "--silent"]);

/** A CLI's own sign-in token, told by its format (Claude's, Google's): never synced, in any field, key sync on or off. */
export const CLI_SIGN_IN_TOKEN = /\bsk-ant-oat\d*-[A-Za-z0-9_-]{8,}|\bya29\.[A-Za-z0-9._-]{16,}/i;
/**
 * Those, and anything shaped like a JWT, which may be a sign-in or a key: what stays here while key sync is off.
 * With it on, a JWT the user stored as a key or an MCP server's secret goes like any other: sync reads Cavvy's
 * own key store and settings, never a CLI's sign-in files.
 */
export const SUBSCRIPTION_OAUTH_TOKEN = new RegExp(`${CLI_SIGN_IN_TOKEN.source}|\\beyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}`, "i");

/**
 * An MCP server as it can go to another machine: the entry made again from
 * the parts that can't be holding a key, or undefined when it has to stay.
 * Told by what it IS, not by looking for keys in it (a key can sit anywhere:
 * in an address's path, after a short option, as a password in an address
 * given as an argument, in a field of some other tool's):
 *   - an address that's only a public host and a path, all in plain words; or
 *   - a package runner (`npx`, `uvx`, …), its own flags, and one package.
 * Nothing else of the entry is carried: no environment, headers, folder or
 * secret, and no field this doesn't know. The user is told which servers
 * stayed (CopyPlan.left).
 */
export function portableMcpEntry(c: McpServerConfig): McpServerConfig | undefined {
    if (c.plugin || c.env || c.headers || c.cwd || c.oauth?.clientSecret) return undefined;
    const raw = JSON.stringify(c);
    if (matchesSecretPattern(raw) || SUBSCRIPTION_OAUTH_TOKEN.test(raw)) return undefined;
    const kept: McpServerConfig = {};
    if (typeof c.type === "string" && ["stdio", "http", "streamable-http", "sse", "ws"].includes(c.type)) kept.type = c.type;
    if (c.disabled === true) kept.disabled = true;
    if (c.url) {
        if (c.command || c.args !== undefined || typeof c.url !== "string") return undefined;
        let u: URL;
        try {
            u = new URL(c.url);
        } catch {
            return undefined;
        }
        if (!/^(https?|wss?):$/.test(u.protocol) || u.username || u.password || u.search || u.hash || localHost(u.hostname)) return undefined;
        if (!u.hostname.split(".").every((label) => label.length <= 40 && plainRuns(label))) return undefined;
        if (!u.pathname.split("/").filter(Boolean).every(plainWord)) return undefined;
        // The address as it was judged, not as it was typed: a path written to come out differently (`a/../b`) goes
        // as what it comes to. (A bare host gains a slash that way, which is taken off again.)
        const url = u.pathname === "/" && !c.url.endsWith("/") ? u.href.slice(0, -1) : u.href;
        // Which client to sign in as is a name, not a secret (the secret, when there is one, kept the server here).
        const o = c.oauth;
        const oauth = {
            ...(typeof o?.clientId === "string" && o.clientId.length <= 200 ? { clientId: o.clientId } : {}),
            ...(typeof o?.callbackPort === "number" ? { callbackPort: o.callbackPort } : {}),
            ...(typeof o?.scopes === "string" || (Array.isArray(o?.scopes) && o.scopes.every((x) => typeof x === "string")) ? { scopes: o!.scopes } : {}),
        };
        return { ...kept, url, ...(Object.keys(oauth).length ? { oauth } : {}) };
    }
    if (typeof c.command !== "string" || !Object.hasOwn(RUNNERS, c.command)) return undefined;
    if (!Array.isArray(c.args) || !c.args.every((a) => typeof a === "string")) return undefined;
    const first = RUNNERS[c.command];
    const args = first === undefined ? c.args : c.args[0] === first ? c.args.slice(1) : undefined;
    if (!args?.length || !args.slice(0, -1).every((a) => RUNNER_FLAGS.has(a)) || !packageSpec(args.at(-1)!)) return undefined;
    return { ...kept, command: c.command, args: [...c.args] };
}

/** Whether an MCP server can go as it is (portableMcpEntry). */
export function portableMcpServer(c: McpServerConfig): boolean {
    return portableMcpEntry(c) !== undefined;
}

/**
 * A permission rule that can't be holding a key: a tool's name alone, or a
 * tool with words in plain characters, none of them an option (`-u …`), an
 * assignment (`TOKEN=…`), an address or anything quoted.
 */
export function portableRule(rule: string): boolean {
    if (matchesSecretPattern(rule)) return false;
    const m = /^([A-Za-z][A-Za-z0-9_-]*)(?:\((.*)\))?$/s.exec(rule);
    if (!m) return false;
    const body = m[2];
    if (body === undefined) return true;
    if (!/^[A-Za-z0-9 ._/*:~-]+$/.test(body) || body.includes("://")) return false;
    if (body.split(" ").some((w) => w.startsWith("-"))) return false;
    // An address needs no scheme to carry a token in its path or its name: every piece of every word reads as a name.
    return body.split(/[ /.:*~]+/).every(plainRuns);
}

/** What a copy leaves on this machine because it could hold a key or needs this machine: said, so nothing is missed in silence. */
export interface LeftBehind {
    /** MCP servers, by name. */
    servers: string[];
    rules: number;
}

/** The settings a server gets: what's safe to carry, and nothing else. `left` is filled with what wasn't. */
export function portableSettings(s: Settings, left: LeftBehind = { servers: [], rules: 0 }): Settings {
    const out: Record<string, unknown> = {};
    for (const k of SETTINGS_KEYS) if (s[k] !== undefined) out[k] = s[k];
    const p = s.permissions;
    if (p) {
        // The rules, not the mode: what a server asks about is its own decision.
        const rules: Record<string, string[]> = {};
        for (const k of ["allow", "ask", "deny"] as const) {
            const all = (Array.isArray(p[k]) ? p[k]! : []).filter((r): r is string => typeof r === "string");
            const kept = all.filter(portableRule);
            left.rules += all.length - kept.length;
            if (kept.length) rules[k] = kept;
        }
        if (Object.keys(rules).length) out.permissions = rules;
    }
    const kept: Record<string, McpServerConfig> = {};
    for (const [name, c] of Object.entries(s.mcpServers ?? {})) {
        // Each as portableMcpEntry made it again, not as it was: what that didn't choose to carry doesn't go.
        const entry = c && typeof c === "object" ? portableMcpEntry(c) : undefined;
        if (entry) kept[name] = entry;
        else left.servers.push(name);
    }
    if (Object.keys(kept).length) out.mcpServers = kept;
    // Whatever else reads like a key (a model name wouldn't): that setting stays here.
    for (const k of Object.keys(out)) if (matchesSecretPattern(JSON.stringify(out[k]))) delete out[k];
    return out as Settings;
}

export const MAX_FILE = 1024 * 1024;
export const MAX_TOTAL = 20 * 1024 * 1024;
export const MAX_FILES = 3000;
/** Names that are keys, whatever is in them. */
export const SECRET_NAME = /^(\.env(\..*)?|.*\.(pem|key|p12|pfx|keystore)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.?credentials(\..*)?|\.netrc|\.npmrc|auth\.json)$/i;
export const SKIP_DIR = new Set([".git", "node_modules", ".venv", "__pycache__", ".DS_Store"]);
/**
 * A CLI's own skills, which it keeps level itself on each machine: Claude Code's from the account it's signed in to,
 * and the ones Codex ships with (a server's Codex has its own version's).
 */
const CLI_OWNED = [".claude/skills/synced", ".codex/skills/.system"];
/** That folder, or something in it. */
export const cliOwned = (path: string) => CLI_OWNED.some((p) => path === p || path.startsWith(`${p}/`));

export interface CopyPlan {
    /** A folder laid out as the server's home is. */
    stage: string;
    /** What goes, by kind. */
    counts: { settings: boolean; memory: number; skills: number; commands: number };
    /** What's in the settings here and doesn't go. */
    left: LeftBehind;
    files: number;
    cleanup(): void;
}

function staticProtectedRoots(): string[] {
    const home = homedir();
    const claude = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    const claudeSecure = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR || claude;
    const codex = process.env.CODEX_HOME || join(home, ".codex");
    const xdgConfig = process.env.XDG_CONFIG_HOME || join(home, ".config");
    const xdgData = process.env.XDG_DATA_HOME || join(home, ".local", "share");
    const cavvy = cavvyHome();
    return [
        join(cavvy, "credentials.json"),
        join(cavvy, "mcp-oauth.json"),
        join(cavvy, "accounts"),
        join(cavvy, "server"),
        join(cavvy, "server-keys"),
        join(claude, ".credentials.json"),
        join(claude, ".claude.json"),
        join(claudeSecure, ".credentials.json"),
        join(codex, "auth.json"),
        join(home, ".ssh"),
        join(home, ".gnupg"),
        join(home, ".aws"),
        join(home, ".azure"),
        join(home, ".kube"),
        join(home, ".docker"),
        join(home, ".config", "gcloud"),
        join(xdgConfig, "gcloud"),
        join(home, ".gemini", "antigravity-cli"),
        join(home, ".grok"),
        ...(process.env.GROK_HOME ? [process.env.GROK_HOME] : []),
        join(home, ".local", "share", "opencode"),
        join(xdgData, "opencode"),
        join(home, ".config", "opencode"),
        join(xdgConfig, "opencode"),
        ...(process.env.OPENCODE_CONFIG_DIR ? [process.env.OPENCODE_CONFIG_DIR] : []),
    ];
}

function isStaticProtectedPath(filePath: string): { protected: boolean; canonReal?: string } {
    let real: string;
    try {
        real = realpathSync(filePath);
    } catch {
        return { protected: true };
    }
    // Reject hard-linked sync inputs BEFORE reading any file or config: a hard link has no target path
    // and could alias a credential file nested inside a protected directory.
    try {
        const st = statSync(real);
        if (st.isFile() && st.nlink > 1) return { protected: true };
    } catch {
        return { protected: true };
    }
    if (SECRET_NAME.test(basename(real))) return { protected: true };
    const canonReal = canonical(real);
    if (
        staticProtectedRoots().some((root) => {
            const cr = canonical(root);
            return canonReal === cr || isInside(canonReal, cr);
        })
    ) {
        return { protected: true };
    }
    return { protected: false, canonReal };
}

/**
 * True when `filePath` is hard-linked or resolves (through symlinks) to a secret-named file or inside any
 * protected credential directory/file (CLI auth files, Cavvy credential/account/server stores, SSH/cloud dirs).
 * Must be checked BEFORE opening or reading the file so a symlink or hard link can never read a CLI credential.
 */
export function isProtectedCredentialPath(filePath: string): boolean {
    const check = isStaticProtectedPath(filePath);
    if (check.protected || !check.canonReal) return true;
    // Guard external CLI account folders from providers.json only after verifying providers.json itself is not
    // the file being checked and is not itself hard-linked/symlinked to a protected credential path.
    const providersFile = paths.providers();
    if (canonical(providersFile) === check.canonReal) return false;
    if (existsSync(providersFile) && isStaticProtectedPath(providersFile).protected) return false;
    return accountProtectedPaths().some((root) => {
        const cr = canonical(root);
        return check.canonReal === cr || isInside(check.canonReal!, cr);
    });
}

class Stage {
    files = 0;
    bytes = 0;
    constructor(readonly dir: string) {}

    /** Puts `from` at `to` (relative to the server's home), unless it's too big, a key, or reads like it holds one. */
    file(from: string, to: string): boolean {
        if (this.files >= MAX_FILES || /[\0-\x1f]/.test(to)) return false;
        let size: number;
        try {
            const st = statSync(from);
            if (!st.isFile()) return false;
            size = st.size;
        } catch {
            return false;
        }
        const name = to.split("/").at(-1)!;
        if (size > MAX_FILE || this.bytes + size > MAX_TOTAL || SECRET_NAME.test(name)) return false;
        if (isProtectedCredentialPath(from)) return false;
        let body: Buffer;
        try {
            body = readFileSync(from);
        } catch {
            return false;
        }
        // Text that carries a key (a token pasted into a memory file) stays here.
        if (!body.includes(0) && matchesSecretPattern(body.toString("utf-8"))) return false;
        const dest = join(this.dir, to);
        mkdirSync(join(dest, ".."), { recursive: true });
        // The bytes read, not a copy of the entry: a file linked in from elsewhere (a dotfiles folder) goes as a file.
        writeFileSync(dest, body, { mode: statSync(from).mode & 0o777 });
        this.files++;
        this.bytes += size;
        return true;
    }

    /** A folder's files, at most `depth` deep. A link is followed once, at the top: a skill kept elsewhere. */
    tree(from: string, to: string, depth = 6, top = true): number {
        let n = 0;
        let names: string[];
        try {
            names = readdirSync(from);
        } catch {
            return 0;
        }
        for (const name of names.sort()) {
            if (SKIP_DIR.has(name) || cliOwned(`${to}/${name}`)) continue;
            const path = join(from, name);
            let dir: boolean;
            try {
                const l = lstatSync(path);
                if (l.isSymbolicLink() && !top) continue;
                dir = statSync(path).isDirectory();
            } catch {
                continue;
            }
            if (dir) {
                if (depth > 0) n += this.tree(path, `${to}/${name}`, depth - 1, false);
            } else if (this.file(path, `${to}/${name}`)) n++;
        }
        return n;
    }
}

/**
 * What would be copied from this machine, staged. `settings`: this machine's own settings file, read. `skills: false`:
 * not skills and commands (the desktop app keeps them level on its servers: sync.ts).
 */
export function planCopy(settings: Settings | undefined, o: { skills?: boolean } = {}): CopyPlan {
    const dir = mkdtempSync(join(tmpdir(), "cavvy-copy-"));
    const stage = new Stage(dir);
    const claude = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    const codex = process.env.CODEX_HOME || join(homedir(), ".codex");
    const counts = { settings: false, memory: 0, skills: 0, commands: 0 };

    const left: LeftBehind = { servers: [], rules: 0 };
    const portable = settings ? portableSettings(settings, left) : {};
    if (Object.keys(portable).length) {
        mkdirSync(join(dir, ".cavvy"), { recursive: true });
        writeFileSync(join(dir, ".cavvy", "settings.json"), JSON.stringify(portable, null, 2) + "\n");
        stage.files++;
        counts.settings = true;
    }
    const memory = paths.userMemory();
    if (stage.file(memory, `.cavvy/${relative(cavvyHome(), memory).split(sep).join("/")}`)) counts.memory++;
    if (stage.file(join(claude, "CLAUDE.md"), ".claude/CLAUDE.md")) counts.memory++;
    counts.memory += stage.tree(join(claude, "rules"), ".claude/rules");
    if (stage.file(join(codex, "AGENTS.md"), ".codex/AGENTS.md")) counts.memory++;
    if (stage.file(join(codex, "AGENTS.override.md"), ".codex/AGENTS.override.md")) counts.memory++;

    const skillsIn = (root: string) => {
        try {
            return readdirSync(root).filter((n) => existsSync(join(root, n, "SKILL.md"))).length;
        } catch {
            return 0;
        }
    };
    if (o.skills !== false) {
        stage.tree(join(cavvyHome(), "skills"), ".cavvy/skills");
        stage.tree(join(claude, "skills"), ".claude/skills");
        counts.skills = skillsIn(join(dir, ".cavvy", "skills")) + skillsIn(join(dir, ".claude", "skills"));
        counts.commands = stage.tree(paths.userCommands(), ".cavvy/commands");
    }
    return { stage: dir, counts, left, files: stage.files, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** What a set of copied files is, by kind: the paths are as they sit under the server's home. */
export function countCopied(paths: string[]): CopyPlan["counts"] {
    const skill = /^\.(cavvy|claude)\/skills\/[^/]+\/SKILL\.md$/;
    return {
        settings: paths.includes(".cavvy/settings.json"),
        memory: paths.filter((p) => /^\.cavvy\/[^/]+\.md$|^\.claude\/CLAUDE\.md$|^\.claude\/rules\/|^\.codex\/AGENTS\.md$/.test(p)).length,
        skills: paths.filter((p) => skill.test(p)).length,
        commands: paths.filter((p) => p.startsWith(".cavvy/commands/")).length,
    };
}

/** "settings, memory, 12 skills and 3 commands": what a plan carries, for the line that says so. */
export function describeCopy(c: CopyPlan["counts"]): string {
    const parts = [...(c.settings ? ["settings"] : []), ...(c.memory ? ["memory"] : []), ...(c.skills ? [`${c.skills} skill${c.skills === 1 ? "" : "s"}`] : []), ...(c.commands ? [`${c.commands} command${c.commands === 1 ? "" : "s"}`] : [])];
    if (parts.length <= 1) return parts[0] ?? "";
    return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** "2 MCP servers and 1 rule": what a plan leaves here, for the line that says so. Empty when nothing is. */
export function describeLeft(left: LeftBehind): string {
    const parts = [...(left.servers.length ? [`${left.servers.length} MCP server${left.servers.length === 1 ? "" : "s"}`] : []), ...(left.rules ? [`${left.rules} permission rule${left.rules === 1 ? "" : "s"}`] : [])];
    return parts.join(" and ");
}

/** Unpacks stdin beside the server's home and moves in each file that isn't there yet. */
const RECEIVE = `
set -e
umask 077
t=$(mktemp -d "\${TMPDIR:-/tmp}/cavvy-copy.XXXXXX")
trap 'rm -rf "$t"' EXIT
# A shell that dies of a signal skips that (dash does): ended by one, it leaves the ordinary way.
trap 'exit 1' HUP INT TERM
tar -xzf - -C "$t"
cd "$t"
find . -type f | while IFS= read -r f; do
    dest="$HOME/\${f#./}"
    [ -e "$dest" ] && continue
    mkdir -p "$(dirname "$dest")"
    mv "$f" "$dest"
    echo "copied=\${f#./}"
done
`;

/** Sends a plan's files. Returns the ones the server took, as paths under its home (the rest were there already). */
export async function sendCopy(e: ServerEntry, plan: CopyPlan, signal?: AbortSignal): Promise<string[]> {
    if (!plan.files) return [];
    const tar = Bun.spawn(["tar", "-czf", "-", "-C", plan.stage, "."], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...childEnv(), COPYFILE_DISABLE: "1" } });
    const body = new Uint8Array(await new Response(tar.stdout).arrayBuffer());
    if ((await tar.exited) !== 0) throw new ServerError("Couldn't pack your settings to copy.");
    const options = { timeoutMs: 120_000, signal };
    const archive = join(plan.stage, "copy.tar.gz");
    if (e.windows) writeFileSync(archive, body, { mode: 0o600 });
    const r = await (e.windows ? windowsUpload(e, archive, WINDOWS_COPY, [], options) : ssh(e, remoteSh(RECEIVE), { ...options, stdin: body }));
    if (r.code !== 0) throw new ServerError(`Couldn't copy your settings to ${hostOf(e)}: ${printable(r.stderr.trim().split("\n").at(-1) ?? `exit ${r.code}`)}`);
    return r.stdout
        .split("\n")
        .filter((l) => l.startsWith("copied="))
        .map((l) => l.slice("copied=".length).replace(/\r$/, ""));
}
