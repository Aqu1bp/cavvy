// A project from a Git URL (projects.clone). docs/starting-sessions.md, "From a Git URL", says what the user sees and
// what must never happen. Git clones into a hidden folder of this file's own beside where the project goes, and the
// clone is moved to its name only once it's whole.

import { randomBytes } from "crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "fs";
import { readdir, rm } from "fs/promises";
import { homedir, hostname, tmpdir } from "os";
import { delimiter, dirname, isAbsolute, join, parse, resolve } from "path";
import { isChatsRoot } from "../config/chats";
import { noPromptGit } from "../config/desktop-install";
import { cavvyHome, chatsRoot } from "../config/paths";
import { forgetTrustInside, trustOwnOnly } from "../config/trust";
import { isInside, noRoom, tildePath } from "../util/files";
import { cwdGitEnv, gitArgv, gitAsync, mainOfWorktree, startGitGroup } from "../util/git";
import { guardedFolder } from "./cli-sessions";
import { cleanGitText } from "./git-publish";
import { RpcError } from "./rpc-error";

// ---------------------------------------------------------------------------
// What's typed or pasted

export interface CloneSource {
    /** What git is given. It can hold a password: not for showing. */
    url: string;
    /** The folder it goes in. */
    name: string;
}

interface Source extends CloneSource {
    scheme: "https" | "http" | "ssh";
    /** Lower case, without a port. */
    host: string;
    port: string;
    /** The repository at that host, without slashes around it or `.git`. */
    path: string;
    /** The URL has a password in it. */
    password: boolean;
}

/** Sites whose addresses are taken without https:// before them. A repository there is always in an owner's (or group's) folder. */
const KNOWN_HOSTS = ["github.com", "gitlab.com", "bitbucket.org"];
const HOST = /^[a-z0-9]([\w.-]*\w)?$/i;
/** Controls, and characters that hide or reorder what's around them. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** The repository a URL (or what people write for one) names; undefined when it isn't one Cavvy gives to git. */
export function cloneSource(text: string): CloneSource | undefined {
    const s = parseSource(text);
    return s && { url: s.url, name: s.name };
}

function parseSource(text: string): Source | undefined {
    if (text.length > 4096) return undefined;
    const given = text.trim().replace(/^(?:\$\s+)?git\s+clone\s+/, "").replace(/^(["'])(.*)\1$/, "$2");
    // `::` is how git is told to run a program for a transport (ext::). Options start with a dash.
    if (!given || given.startsWith("-") || given.includes("::") || given.includes("\\") || /\s/.test(given) || UNSEEN.test(given)) return undefined;
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(given)?.[1]?.toLowerCase();
    if (scheme === "https" || scheme === "http" || scheme === "ssh") return fromUrl(scheme, given);
    if (scheme) return undefined;
    const scp = /^(\w[\w.+-]*)@([^\s@:/]+):(.+)$/.exec(given);
    if (scp) {
        const [, , host, path] = scp as unknown as [string, string, string, string];
        return HOST.test(host) && !path.startsWith("-") ? source({ url: given, scheme: "ssh", host, port: "", path, password: false }) : undefined;
    }
    const [first, ...rest] = given.split("/") as [string, ...string[]];
    const host = first.toLowerCase().replace(/^www\./, "");
    if (KNOWN_HOSTS.includes(host)) return fromUrl("https", withGit(`https://${host}/${rest.join("/")}`));
    return /^\w[\w-]*\/[\w.-]+\/?$/.test(given) ? fromUrl("https", withGit(`https://github.com/${given}`)) : undefined;
}

/** As the sites write a repository's URL; an address with a query or a fragment is a page's, and is left. */
const withGit = (url: string) => (/[?#]/.test(url) || /\.git\/*$/.test(url) ? url : `${url.replace(/\/+$/, "")}.git`);

function fromUrl(scheme: Source["scheme"], given: string): Source | undefined {
    let u: URL;
    let user: string;
    try {
        u = new URL(given);
        user = decodeURIComponent(u.username);
        if (UNSEEN.test(decodeURIComponent(u.password))) return undefined;
    } catch {
        return undefined;
    }
    if (!HOST.test(u.hostname) || user.startsWith("-") || UNSEEN.test(user)) return undefined;
    // ssh is given the user as it's written, and has no use for a password.
    if (scheme === "ssh" && (u.password || (u.username && !/^\w[\w.+-]*$/.test(u.username)))) return undefined;
    // What follows a repository's path is a page's.
    u.search = "";
    u.hash = "";
    let host = u.hostname.toLowerCase();
    if (scheme !== "ssh" && host === "www.github.com") u.hostname = host = "github.com";
    const parts = u.pathname.split("/").filter(Boolean);
    if (KNOWN_HOSTS.includes(host) && parts.length < 2) return undefined;
    // A repository on GitHub is always owner/name: the rest is a page in it (/tree/main, /pull/12, /issues).
    if (scheme !== "ssh" && host === "github.com" && parts.length > 2) u.pathname = `/${parts[0]}/${parts[1]!.replace(/\.git$/, "")}.git`;
    else u.pathname = u.pathname.replace(/\/+$/, "");
    return source({ url: u.href, scheme, host, port: u.port, path: u.pathname, password: Boolean(u.password) });
}

function source(o: Omit<Source, "name">): Source | undefined {
    let path: string;
    try {
        path = o.scheme === "ssh" && !o.url.includes("://") ? o.path : decodeURIComponent(o.path);
    } catch {
        return undefined;
    }
    path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
    const parts = path.split("/");
    const name = parts.at(-1)!;
    const plain = name && name !== "." && name !== ".." && !name.startsWith("-") && !/^\.git$/i.test(name) && !/[\\:]/.test(name) && Buffer.byteLength(name) <= 200;
    if (!plain || parts.some((p) => p === ".." || p.startsWith("-")) || UNSEEN.test(path)) return undefined;
    return { ...o, host: o.host.toLowerCase(), path, name };
}

/** Two URLs of one repository: the same host and path, whatever the scheme, the user and `.git`. */
export function sameRepositoryUrl(a: string, b: string): boolean {
    const x = parseSource(a), y = parseSource(b);
    if (!x || !y || x.host !== y.host) return false;
    // A port says which server only where both speak the same protocol (ssh on 2222 and https are one Git host).
    if (x.scheme === y.scheme && x.port !== y.port) return false;
    // GitHub's names are the same in any letter case.
    return x.host === "github.com" ? x.path.toLowerCase() === y.path.toLowerCase() : x.path === y.path;
}

// ---------------------------------------------------------------------------
// Where it goes

export interface UsedFolder {
    path: string;
    /** Cavvy has looked in it since it started, so macOS has nothing more to ask the user about it. */
    seen: boolean;
}

const isDir = (p: string) => {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
};

/** The folder the project used last is in, for the first of `used` (newest first) where a project could go beside it; undefined when there's none. */
export function besideLastUsed(used: readonly UsedFolder[], o: { home?: string; temp?: string[] } = {}): string | undefined {
    const home = resolve(o.home ?? homedir());
    const apart = [cavvyHome(), chatsRoot(), ...(o.temp ?? [tmpdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"])].map((p) => resolve(p));
    for (const { path, seen } of used) {
        const at = resolve(path);
        // By its name first: a worktree that's gone still says whose it was.
        const made = at.indexOf("/.claude/worktrees/");
        const named = made > 0 ? at.slice(0, made) : at;
        if (apart.some((p) => isInside(named, p))) continue;
        // One macOS guards that hasn't been looked at isn't now: the user would be asked about their Desktop for a suggestion.
        const unseen = !seen && guardedFolder(named) !== undefined;
        if (!unseen && !isDir(named)) continue;
        const project = unseen ? named : mainOfWorktree(named) ?? named;
        const parent = dirname(project);
        if (parent === project || parent === parse(parent).root || parent === dirname(home) || apart.some((p) => isInside(parent, p))) continue;
        return parent;
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// Cloning

/** For tests. `stalledSeconds`: how long nothing may arrive before git gives up. */
export const cloneTiming = { stalledSeconds: 60, killGraceMs: 1000, stepMs: 200 };
const AT_ONCE = 4;
/** The hidden folder a clone is made in, until it's moved to its name: this file's own, by its name and the owner file in it. */
const TEMP = /^\.cavvy-clone-[0-9a-f]{16}$/;
const OWNER = "cavvy-clone.json";
/** Those of the clones running in this process. */
const live = new Set<string>();

export interface CloneStep {
    step: string;
    percent?: number;
}

/** What a line of git's --progress says, in plain words; undefined for any other line. */
export function cloneStep(line: string): CloneStep | undefined {
    const m = /^(?:remote: )?(Enumerating|Counting|Compressing|Receiving|Resolving|Updating|Filtering) (?:objects|deltas|files|content): +(?:(\d{1,3})%)?/.exec(line);
    if (!m) return undefined;
    const step = { Receiving: "Receiving", Resolving: "Unpacking", Updating: "Checking out", Filtering: "Downloading files" }[m[1]!] ?? "Preparing";
    return { step, ...(m[2] ? { percent: Math.min(100, Number(m[2])) } : {}) };
}

interface Job {
    id: string;
    target?: string;
    abort: AbortController;
    done: Promise<unknown>;
}

interface CloneRequest {
    id: string;
    url: string;
    parent?: string;
    /** Another name for its folder: the `copy` look() gave. */
    name?: string;
    used: () => readonly UsedFolder[];
    onStep: (step: CloneStep) => void;
}

const failed = (message: string) => new RpcError(message, "clone_failed");
const cancelled = () => new RpcError("Cancelled.", "cancelled");

export class GitClones {
    private jobs = new Map<string, Job>();
    private stopped = false;
    /** Folders a clone was asked for in, so macOS has asked the user about them by now. */
    private looked = new Set<string>();

    constructor(private o: { home?: string; temp?: string[]; /** Apple's developer tools are there (macOS). */ developerTools?: () => Promise<boolean>; /** The folder macOS asks about before a path in it is looked at. */ guarded?: typeof guardedFolder } = {}) {}

    private get projects(): string {
        return join(this.o.home ?? homedir(), "Projects");
    }

    /** Where `url` would go. Looks at nothing there yet. */
    target(url: string, parent: string | undefined, used: () => readonly UsedFolder[], name?: string): { name: string; parent: string; path: string } {
        const at = parseSource(url);
        if (!at) throw new RpcError("That isn't a Git URL.", "bad_url");
        if (name !== undefined && !(name.startsWith(`${at.name}-`) && /^[1-9]\d{0,3}$/.test(name.slice(at.name.length + 1)))) throw new RpcError("name isn't one for that repository", "invalid");
        const into = parent === undefined ? besideLastUsed(used(), this.o) ?? this.projects : this.chosen(parent);
        return { name: name ?? at.name, parent: into, path: join(into, name ?? at.name) };
    }

    /**
     * Where `url` would go, and when that repository is there already, a free name for another (`copy`). Said only of a
     * folder the user picked or Cavvy has been in: macOS would ask about their Desktop for a URL just typed.
     */
    async look(url: string, parent: string | undefined, used: () => readonly UsedFolder[]): Promise<{ name: string; parent: string; path: string; copy?: string }> {
        const at = this.target(url, parent, used);
        const guarded = this.o.guarded ?? guardedFolder, guard = guarded(at.path);
        if (parent === undefined && guard !== undefined && !this.looked.has(at.parent) && !used().some((u) => u.seen && guarded(u.path) === guard)) return at;
        const there = await checkFree(at.path, parseSource(url)!).then(() => undefined, (e) => (e instanceof RpcError ? e.code : undefined));
        if (there !== "cloned") return at;
        const cloning = new Set([...this.jobs.values()].map((j) => j.target));
        for (let n = 2; n <= 999; n++) {
            const path = join(at.parent, `${at.name}-${n}`);
            if (!cloning.has(path.toLowerCase()) && !lstatSync(path, { throwIfNoEntry: false })) return { ...at, copy: `${at.name}-${n}` };
        }
        return at;
    }

    private chosen(parent: string): string {
        const p = parent === "~" || parent.startsWith("~/") ? join(this.o.home ?? homedir(), parent.slice(1)) : parent;
        if (!isAbsolute(p)) throw new RpcError("parent must be a full path", "invalid");
        return resolve(p);
    }

    /** Clones `url` and gives the new folder's path. It goes on whoever asked is gone or not; cancel() and stop() end it. */
    async clone(r: CloneRequest): Promise<string> {
        if (!r.id || this.jobs.has(r.id)) throw new RpcError("id must be new", "invalid");
        if (this.stopped) throw cancelled();
        const at = parseSource(r.url);
        const { parent, path } = this.target(r.url, r.parent, r.used, r.name);
        if (this.jobs.size >= AT_ONCE) throw failed("Too many clones are running. Wait for one to finish.");
        const key = path.toLowerCase();
        if ([...this.jobs.values()].some((j) => j.target === key)) throw failed(`${tildePath(path)} is being cloned already.`);
        const job: Job = { id: r.id, target: key, abort: new AbortController(), done: Promise.resolve() };
        this.jobs.set(r.id, job);
        const running = this.run(at!, parent, path, job.abort.signal, r.onStep).catch((e) => {
            throw job.abort.signal.aborted ? cancelled() : explained(e);
        });
        job.done = running.catch(() => undefined).finally(() => this.jobs.delete(r.id));
        try {
            return await running;
        } finally {
            await job.done;
        }
    }

    /** Ends that clone; resolves once nothing of it is left. */
    async cancel(id: string): Promise<void> {
        const job = this.jobs.get(id);
        job?.abort.abort();
        await job?.done;
    }

    async stop(): Promise<void> {
        this.stopped = true;
        await Promise.all([...this.jobs.keys()].map((id) => this.cancel(id)));
    }

    private async run(source: Source, parent: string, path: string, signal: AbortSignal, onStep: (step: CloneStep) => void): Promise<string> {
        if (isChatsRoot(parent)) throw failed("Sessions without a project go there. Choose another place.");
        if (isInside(parent, cavvyHome())) throw failed("Cavvy keeps its own files there. Choose another place.");
        const env = cloneEnv();
        const git = await this.gitProgram(env);
        this.looked.add(parent);
        await checkFree(path, source, signal);
        if (signal.aborted) throw cancelled();
        let madeParent = false;
        if (!isDir(parent)) {
            if (existsSync(parent)) throw failed(`${tildePath(parent)} isn't a folder. Choose another place.`);
            if (parent !== this.projects) throw failed(`${tildePath(parent)} isn't there. Choose another place.`);
            mkdirSync(parent);
            madeParent = true;
        }
        const temp = join(parent, `.cavvy-clone-${randomBytes(8).toString("hex")}`);
        const steps = throttled(onStep);
        let done = false;
        try {
            mkdirSync(temp, { mode: 0o700 });
            live.add(temp);
            writeFileSync(join(temp, OWNER), JSON.stringify({ pid: process.pid, host: hostname() }));
            void removeLeftovers(parent);
            steps.say({ step: "Connecting" });
            const made = join(temp, "repo");
            await fetchClone({ git, env, source, temp, made, path, signal, say: steps.say });
            if (signal.aborted) throw cancelled();
            await moveInto(made, path, () => checkFree(path, source, signal));
            done = true;
            return path;
        } finally {
            steps.end();
            await remove(temp);
            live.delete(temp);
            if (madeParent && !done) {
                try {
                    // Only when it's empty.
                    rmdirSync(parent);
                } catch {
                    // Something else is in it by now.
                }
            }
        }
    }

    private async gitProgram(env: Record<string, string>): Promise<string> {
        const git = Bun.which("git", { PATH: env.PATH ?? "", cwd: "/" });
        // Without Apple's developer tools, /usr/bin/git is a stand-in that opens a dialog to install them.
        if (!git || (process.platform === "darwin" && git === "/usr/bin/git" && !(await (this.o.developerTools ?? developerTools)()))) throw failed("Git isn't installed.");
        return git;
    }
}

/** Asked of xcode-select, which opens no dialog. */
async function developerTools(): Promise<boolean> {
    try {
        const r = await call(["/usr/bin/xcode-select", "-p"], cloneEnv(), {});
        return r.code === 0 && existsSync(r.out.trim());
    } catch {
        return false;
    }
}

/** Refuses a path where anything is, the same repository ("cloned") told from the rest ("exists"). */
async function checkFree(path: string, source: Source, signal?: AbortSignal): Promise<void> {
    try {
        lstatSync(path);
    } catch (e) {
        // A place that isn't there or can't be read is said when the parent is looked at.
        if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return;
        throw e;
    }
    // Its own .git named, so a repository around it isn't asked instead. Nothing in its config can run a program here.
    const urls = existsSync(join(path, ".git")) ? await gitAsync("/", [`--git-dir=${join(path, ".git")}`, "config", "--local", "-z", "--get-regexp", "^remote\\..*\\.url$"], { signal }) : undefined;
    const remotes = new Map((urls ?? "").split("\0").filter(Boolean).map((l) => [l.slice(0, l.indexOf("\n")), l.slice(l.indexOf("\n") + 1)]));
    // The user's Git may call it something other than origin (clone.defaultRemoteName).
    const origin = remotes.get("remote.origin.url") ?? (remotes.size === 1 ? [...remotes.values()][0] : undefined);
    if (origin && sameRepositoryUrl(origin, source.url)) throw new RpcError(`Already cloned in ${tildePath(path)}.`, "cloned", path);
    throw new RpcError(`${tildePath(path)} already exists. Choose another place.`, "exists", path);
}

/**
 * The whole clone, to its name. mkdir fails on anything that's there, a link or an empty folder too, and the rename then
 * replaces only the empty folder just made: nothing of anyone else's can be.
 */
async function moveInto(made: string, path: string, taken: () => Promise<void>): Promise<void> {
    try {
        mkdirSync(path);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") await taken();
        throw e;
    }
    try {
        // Trust given to a folder that was here once isn't this one's, nor is that of the folder around it. Before
        // anything is in it: a clone is never there and trusted.
        forgetTrustInside(path);
        trustOwnOnly(path);
        renameSync(made, path);
    } catch (e) {
        try {
            rmdirSync(path);
            forgetTrustInside(path);
        } catch {
            // Something was put in it meanwhile: it isn't ours to remove.
        }
        throw e;
    }
}

/** What clones cut off by a crash left in `parent`: folders with this file's name and its owner file, whose process is gone from this machine. */
async function removeLeftovers(parent: string): Promise<void> {
    try {
        for (const name of await readdir(parent)) {
            const dir = join(parent, name);
            if (TEMP.test(name) && !live.has(dir) && abandoned(dir)) await remove(dir);
        }
    } catch {
        // For the next clone.
    }
}

function abandoned(dir: string): boolean {
    try {
        const owner = join(dir, OWNER);
        const d = lstatSync(dir), f = lstatSync(owner);
        if (!d.isDirectory() || !f.isFile() || f.size > 1024 || d.uid !== process.getuid?.()) return false;
        const { pid, host } = JSON.parse(readFileSync(owner, "utf8")) as { pid?: unknown; host?: unknown };
        // On a shared disk it can be another machine's, still running there.
        if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1 || host !== hostname()) return false;
        if (pid === process.pid) return true;
        try {
            process.kill(pid, 0);
            return false;
        } catch (e) {
            return (e as NodeJS.ErrnoException).code === "ESRCH";
        }
    } catch {
        return false;
    }
}

/** A process that was just killed can still be writing: tried again for a moment. */
async function remove(dir: string): Promise<void> {
    for (let i = 0; i < 10; i++) {
        try {
            return await rm(dir, { recursive: true, force: true });
        } catch {
            await Bun.sleep(50 * (i + 1));
        }
    }
}

/** The latest step, at most one each `stepMs`. */
function throttled(onStep: (step: CloneStep) => void) {
    let last = -Infinity;
    let said = "";
    let next: CloneStep | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    const flush = () => {
        timer = undefined;
        const key = JSON.stringify(next);
        if (!next || key === said) return;
        last = performance.now();
        said = key;
        onStep(next);
    };
    return {
        say(step: CloneStep) {
            if (ended) return;
            next = step;
            timer ??= setTimeout(flush, Math.max(0, last + cloneTiming.stepMs - performance.now()));
        },
        end() {
            ended = true;
            clearTimeout(timer);
        },
    };
}

// ---------------------------------------------------------------------------
// Git

function cloneEnv(): Record<string, string> {
    const env = cwdGitEnv();
    delete env.GIT_CONFIG;
    delete env.LANGUAGE;
    if (env.PATH !== undefined) env.PATH = env.PATH.split(delimiter).filter((d) => isAbsolute(d)).join(delimiter);
    // Its messages are told apart by their words (explained).
    return { ...env, LC_ALL: "C", GIT_ALLOW_PROTOCOL: "https:http:ssh", GH_PROMPT_DISABLED: "1" };
}

/** Runs in no repository ("/"), in a process group of its own, which goes with it. */
async function call(argv: string[], env: Record<string, string>, o: { signal?: AbortSignal; line?: (line: string) => boolean }): Promise<{ code: number; out: string; err: string }> {
    if (o.signal?.aborted) throw cancelled();
    const { proc, over } = startGitGroup(() => Bun.spawn(argv, { cwd: "/", env, detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
    const kill = (s: "SIGTERM" | "SIGKILL") => {
        try {
            process.kill(-proc.pid, s);
        } catch {
            // The group is gone already.
        }
    };
    let grace: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
        kill("SIGTERM");
        grace = setTimeout(() => kill("SIGKILL"), cloneTiming.killGraceMs);
    };
    o.signal?.addEventListener("abort", stop, { once: true });
    const err = { text: "", rest: "" };
    const readers = [proc.stdout.getReader(), proc.stderr.getReader()] as const;
    let out = "";
    const read = async (reader: (typeof readers)[number], take: (text: string) => void) => {
        const decoder = new TextDecoder();
        for (let c = await reader.read(); !c.done; c = await reader.read()) take(decoder.decode(c.value, { stream: true }));
    };
    const keep = (line: string) => {
        if (!o.line?.(line) && line.trim()) err.text = `${err.text}${line}\n`.slice(-16_000);
    };
    const reading = Promise.all([
        read(readers[0], (t) => void (out = (out + t).slice(0, 256_000))),
        read(readers[1], (t) => {
            const lines = (err.rest + t).split(/[\r\n]/);
            err.rest = lines.pop()!.slice(-4000);
            for (const l of lines) keep(l);
        }),
    ]).catch(() => undefined);
    try {
        const code = await proc.exited;
        if (code !== 0 || o.signal?.aborted) kill("SIGKILL");
        // A helper that stays in the background (ssh's shared connection) can hold the output open for hours.
        await Promise.race([reading, Bun.sleep(1000)]);
        keep(err.rest);
        if (o.signal?.aborted) throw cancelled();
        return { code, out, err: err.text };
    } finally {
        clearTimeout(grace);
        o.signal?.removeEventListener("abort", stop);
        for (const r of readers) void r.cancel().catch(() => undefined);
        over();
    }
}

/**
 * What of the user's own Git settings has to be known beforehand, as a clone in `temp` will have them (an includeIf for the
 * folder it's in counts, so git is shown a repository there).
 */
async function userSettings(git: string, env: Record<string, string>, temp: string, signal: AbortSignal): Promise<[key: string, value: string][]> {
    const probe = join(temp, "probe.git");
    for (const d of ["objects", "refs"]) mkdirSync(join(probe, d), { recursive: true });
    writeFileSync(join(probe, "HEAD"), "ref: refs/heads/main\n");
    const r = await call([git, `--git-dir=${probe}`, "config", "--includes", "-z", "--get-regexp", "^(core\\.sshcommand|http\\.lowspeed(limit|time)|filter\\..*\\.(smudge|process))$"], env, { signal });
    return r.out.split("\0").filter(Boolean).map((l) => {
        const at = l.indexOf("\n");
        return at < 0 ? [l, ""] : [l.slice(0, at), l.slice(at + 1)];
    });
}

interface Cloning {
    git: string;
    env: Record<string, string>;
    source: Source;
    temp: string;
    /** Where git puts it, in `temp`; `path` is where it goes after. */
    made: string;
    path: string;
    signal: AbortSignal;
    say: (step: CloneStep) => void;
}

/** A program named by a path from the folder git is in: in a clone, one of the repository's own files. */
const fromRepository = (command: string) => /^\s*["']?(?![/~])[^\s"']*\/|(?:^|[\s"'=])\.\.?\//.test(command);

async function fetchClone(c: Cloning): Promise<void> {
    const own = await userSettings(c.git, c.env, c.temp, c.signal);
    const ssh = own.findLast(([k]) => k === "core.sshcommand")?.[1];
    Object.assign(c.env, noPromptGit(c.env, ssh));
    const env = c.env;
    // Cavvy's own ssh command also notices a host that has gone, as http's low speed does.
    if (env.GIT_SSH_COMMAND && !process.env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND += ` -o ServerAliveInterval=15 -o ServerAliveCountMax=${Math.max(1, Math.round(cloneTiming.stalledSeconds / 15))}`;
    const settings = ["core.hooksPath=/dev/null", "protocol.ext.allow=never", "submodule.recurse=false"];
    if (!own.some(([k]) => k.startsWith("http.lowspeed"))) settings.push("http.lowSpeedLimit=1", `http.lowSpeedTime=${cloneTiming.stalledSeconds}`);
    for (const [key, value] of own) {
        if (key.startsWith("filter.") && fromRepository(value)) settings.push(`${key}=`, `${key.replace(/\.[^.]*$/, "")}.required=false`);
    }
    const attempt = (more: string[] = []) => call(
        // -c before the command is for this run alone; after `clone` it would be written to the new repository.
        [c.git, ...gitArgv([...settings, ...more].flatMap((s) => ["-c", s])).slice(1), "clone", "--progress", "--no-recurse-submodules", "--", c.source.url, c.made],
        env,
        {
            signal: c.signal,
            line: (line) => {
                const step = cloneStep(line);
                if (step) c.say(step);
                return Boolean(step);
            },
        },
    );
    let r = await attempt();
    if (r.code === 0) return;
    let signedOut = false;
    if (c.source.scheme === "https" && c.source.host === "github.com" && !c.source.password && problemOf(r.err) === "access") {
        // The user's own helpers had no way in. `gh` may: asked alone, as git offers what one helper gave to all the
        // others to keep, which would put gh's token in the user's keychain.
        const gh = Bun.which("gh", { PATH: env.PATH ?? "", cwd: "/" });
        if (gh) {
            for (const key of ["GH_TOKEN", "GITHUB_TOKEN"]) if (process.env[key]) env[key] = process.env[key]!;
            delete env.GH_HOST;
            delete env.GH_REPO;
            signedOut = (await call([gh, "auth", "status", "--hostname", "github.com"], env, { signal: c.signal })).code !== 0;
            if (!signedOut) {
                await remove(c.made);
                const helper = "credential.https://github.com.helper";
                r = await attempt([`${helper}=`, `${helper}=!'${gh.replaceAll("'", "'\\''")}' auth git-credential`]);
                if (r.code === 0) return;
            }
        }
    }
    throw refusal(r.err, c, signedOut);
}

type Problem = "room" | "key" | "host_key" | "stalled" | "offline" | "lost" | "access" | "other";

/** What went wrong, from what git and ssh say (in English: LC_ALL=C). */
function problemOf(err: string): Problem {
    if (/No space left on device|Disk quota exceeded/i.test(err)) return "room";
    if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No .*host key is known for/i.test(err)) return "host_key";
    if (/Permission denied \(|Too many authentication failures/i.test(err)) return "key";
    if (/Operation too slow|Timeout, server .* not responding/i.test(err)) return "stalled";
    if (/Could not resolve (host|proxy)|Failed to connect|Couldn't connect|Connection (refused|timed out|reset)|(Operation|Connection) timed out|Network is unreachable|No route to host/i.test(err)) return "offline";
    if (/early EOF|RPC failed|unexpected disconnect|hung up unexpectedly|Connection closed|Empty reply from server/i.test(err)) return "lost";
    if (/repository .*not found|could not read (Username|Password)|Authentication failed|returned error: (401|403|404)\b|info\/refs not valid|project you were looking for|does not appear to be a git repository|Could not read from remote repository/i.test(err)) return "access";
    return "other";
}

/** A refusal for people. Only the last kind has words of git's in it. */
function refusal(err: string, c: Cloning, signedOut: boolean): RpcError {
    const { host } = c.source;
    switch (problemOf(err)) {
        case "room":
            return failed("There isn't enough room on the disk.");
        case "key":
            return new RpcError(`${host} didn't accept an SSH key from here. The https URL may work.`, "ssh");
        case "host_key":
            return new RpcError(`SSH doesn't know ${host}, or its key has changed. The https URL may work.`, "ssh");
        case "stalled":
            return failed(`${host} stopped sending. Try again.`);
        case "offline":
            return failed(`Couldn't reach ${host}.`);
        case "lost":
            return failed(`The connection to ${host} was lost. Try again.`);
        case "access":
            return signedOut
                ? new RpcError("Couldn't get that repository. If it's private, run `gh auth login` in a terminal.", "sign_in")
                : new RpcError("Couldn't get that repository. Check the URL, and that you have access.", "no_access");
        case "other": {
            const line = err.split("\n").map((l) => /^(?:fatal|error): (.+)$/.exec(l)?.[1]).find(Boolean) ?? "";
            const said = cleanGitText(line.replaceAll(c.made, tildePath(c.path)), 300).trim().replace(/[.:]+$/, "");
            return failed(said ? `Couldn't clone it: ${said}.` : "Couldn't clone it.");
        }
    }
}

/** Anything that isn't a refusal already: a folder that can't be written, a program that can't start. */
function explained(e: unknown): RpcError {
    if (e instanceof RpcError) return e;
    const code = (e as NodeJS.ErrnoException).code;
    const full = noRoom(e);
    if (full) return failed("There isn't enough room on the disk.");
    if (code === "EACCES" || code === "EPERM") return failed("Cavvy can't write there. Choose another place.");
    if (code === "EROFS") return failed("That disk is read-only. Choose another place.");
    return failed(`Couldn't clone it: ${cleanGitText((e as Error)?.message ?? String(e), 300)}`);
}
