// Shared helpers for the protocol probes (#219 PR 0). Standalone: no Cavvy imports, so a probe
// exercises the CLIs exactly as a bare client would. Every frame in and out is logged to a JSONL file:
//   {"t": ms since start, "dir": "in"|"out"|"err"|"note", "frame": <parsed json | string>}
// "in" is what the CLI wrote to us, "out" is what we wrote to it.
import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { dirname } from "node:path";

export const SCRATCH = process.env.PROBE_SCRATCH ?? "/tmp/live-probes-scratch";
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** This machine's name, with or without `.local`; none when it's a generic one. */
const HOST = (() => {
    const h = hostname().replace(/\.local$/i, "");
    return h && h.toLowerCase() !== "localhost" ? new RegExp(`\\b${escapeRe(h)}(\\.local)?\\b`, "gi") : undefined;
})();
/** The login name, wherever else it shows (a display name, a branch). A short one would match ordinary words. */
const USER = (() => {
    try {
        const u = userInfo().username;
        return u.length >= 4 ? new RegExp(`\\b${escapeRe(u)}\\b`, "gi") : undefined;
    } catch {
        return undefined;
    }
})();

/** Exact strings a probe saw at run time (a session id, a temp folder) and the placeholder each becomes. */
const LITERALS: [string, string][] = [];
/** Adds a run-time value to the scrubber, e.g. `scrubAlso(sessionId, "<session-1>")`. Longest first, so a path wins over its parent. */
export function scrubAlso(value: string, placeholder: string) {
    if (!value || LITERALS.some(([v]) => v === value)) return;
    LITERALS.push([value, placeholder]);
    LITERALS.sort((a, b) => b[0].length - a[0].length);
}

/**
 * Scrub anything that looks like an account email, an org, account, user or install id, a session id, or a token before
 * it is written. `sessions`: the session ids seen so far and their placeholders (a log's), so the same session is
 * `<session-1>` throughout and a fixture still links its frames.
 */
export function scrub<T>(v: T, sessions = new Map<string, string>()): T {
    let s = JSON.stringify(v);
    for (const [value, placeholder] of LITERALS) s = s.split(value).join(placeholder);
    s = s
        .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
        .replace(/\b(sk|sess|ghp|gho|xox[a-z])-[A-Za-z0-9_-]{16,}/g, "<token>")
        .replace(/(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})/g, "<jwt>")
        .replace(/("(?:[A-Za-z]*(?:account|org|organization|user|workspace|chatgpt|tenant|installation|device|machine|agent|instance)_?(?:id|uuid))"\s*:\s*)"[^"]*"/gi, '$1"<id>"')
        // Antigravity names a sub-agent it started by an id of its own (send_message's Recipient).
        .replace(/("Recipient"\s*:\s*)"[0-9a-f]{8}-[0-9a-f-]{27}"/g, '$1"<agent-id>"')
        .replace(/("(?:email|name|display_?name)"\s*:\s*)"[^"]*@[^"]*"/gi, '$1"<email>"')
        .replace(/\/Users\/[^/"\s]+/g, "/Users/<user>")
        // Grok names a folder's sessions for its path, URL-encoded.
        .replace(/%2FUsers%2F[^%/"\s]+/gi, "%2FUsers%2F<user>")
        // macOS's per-user temporary folder (a probe's scratch folder from mkdtemp), and Claude Code's name for it.
        .replace(/(?:\/private)?\/var\/folders\/[^/"\s]+\/[^/"\s]+\/T\//g, "/tmp/")
        .replace(/-private-var-folders-[A-Za-z0-9]+-[A-Za-z0-9-]+?-T-/g, "-tmp-")
        // Cavvy's folder for a CLI's sign-in (a probe run from a Cavvy session uses it) is named for the account.
        .replace(/(\/accounts\/[\w-]+\/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "$1<account>")
        // macOS per-user temp folder (/var/folders/xx/<random>/T), which names this machine's user.
        .replace(/(\/private)?\/var\/folders\/[^/"\s]+\/[^/"\s]+\/T\b/g, "/var/folders/<tmp>/T")
        // claude.ai's synced skills and plugins sit in a folder named for the organization and account (<org>_<account>).
        .replace(/\/synced\/[0-9a-f]{8}-[0-9a-f-]{27}_[0-9a-f]{8}-[0-9a-f-]{27}/gi, "/synced/<org>_<account>")
        .replace(/("balance"\s*:\s*)"[^"]*"/g, '$1"<n>"')
        .replace(/("subscription_tier[A-Za-z_]*"\s*:\s*)"[^"]*"/g, '$1"<tier>"')
        // Antigravity's plan, in its initialize answer's _meta ({tier: {name, id, upgradeUri}}).
        .replace(/("tier"\s*:\s*\{\s*"name"\s*:\s*)"[^"]*"(\s*,\s*"id"\s*:\s*)"[^"]*"/g, '$1"<tier>"$2"<tier>"')
        // Grok's addresses for a subagent's run (subagent_spawned and its progress).
        .replace(/("(?:agentAddress|attempt_id|attemptId)"\s*:\s*)"[^"]*"/g, '$1"<id>"')
        // An MCP call's progress token (Antigravity's names the request), also inside a note's quoted frame.
        .replace(/(progressToken\\*"\s*:\s*\\*")[^"\\]+/g, "$1<token>")
        // Opaque, server-issued blobs (Grok's encrypted reasoning signatures).
        .replace(/("signature"\s*:\s*)"[^"]{40,}"/g, '$1"<signature>"');
    // A CLI's session id (its transcript's name, under the account's history): numbered in the order they come, and
    // replaced wherever it shows (a path, a resume argument), not only where it's named one.
    for (const [, id] of s.matchAll(/\\?"session_?id\\?"\s*:\s*\\?"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi)) {
        if (!sessions.has(id!.toLowerCase())) sessions.set(id!.toLowerCase(), `<session-${sessions.size + 1}>`);
    }
    for (const [id, name] of sessions) s = s.replace(new RegExp(id, "gi"), name);
    if (HOST) s = s.replace(HOST, "<host>");
    if (USER) s = s.replace(USER, "<user>");
    return JSON.parse(s);
}

/** Keeps fixtures small: long strings are cut, long arrays keep their first items. The raw frames stay intact in memory. */
export function trim(v: any, depth = 0, limits: TrimLimits = {}): any {
    const str = limits.maxString ?? 500;
    const arr = limits.maxArray ?? 6;
    if (typeof v === "string") return v.length > str ? `${v.slice(0, str)}...[${v.length - str} more chars]` : v;
    if (Array.isArray(v)) return v.length > arr ? [...v.slice(0, Math.min(3, arr)).map((x) => trim(x, depth + 1, limits)), `...[${v.length - Math.min(3, arr)} more items]`] : v.map((x) => trim(x, depth + 1, limits));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trim(x, depth + 1, limits)]));
    return v;
}
export type TrimLimits = { maxString?: number; maxArray?: number };

export class Log {
    private t0 = Date.now();
    /** The session ids it has written, and their placeholders (scrub). */
    private sessions = new Map<string, string>();
    readonly frames: { t: number; dir: string; frame: any }[] = [];
    constructor(
        readonly file: string,
        readonly limits: TrimLimits = {},
    ) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "");
    }
    add(dir: "in" | "out" | "err" | "note", frame: unknown) {
        const e = { t: Date.now() - this.t0, dir, frame };
        this.frames.push(e);
        appendFileSync(this.file, JSON.stringify(trim(scrub(e, this.sessions), 0, this.limits)) + "\n");
        if (process.env.PROBE_VERBOSE) console.error(`[${e.t}] ${dir} ${JSON.stringify(scrub(frame, this.sessions)).slice(0, 220)}`);
    }
    note(text: string, extra?: unknown) {
        this.add("note", extra === undefined ? text : { text, ...(extra as object) });
        console.error(`# ${text}`);
    }
}

/** A child process speaking JSON lines; logs every frame. */
export class JsonProc {
    readonly proc;
    readonly frames: any[] = [];
    private waiters: { test: (f: any) => boolean; resolve: (f: any) => void }[] = [];
    exitCode: number | null = null;
    readonly exited: Promise<number>;
    constructor(readonly log: Log, cmd: string[], opts: { cwd: string; env?: Record<string, string> }) {
        this.proc = Bun.spawn(cmd, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
        this.exited = this.proc.exited.then((c) => ((this.exitCode = c), log.note(`process exited with code ${c}`), c));
        void this.readOut();
        void this.readErr();
    }
    get pid() {
        return this.proc.pid;
    }
    private async readOut() {
        const d = new TextDecoder();
        let buf = "";
        for await (const chunk of this.proc.stdout) {
            buf += d.decode(chunk, { stream: true });
            let i: number;
            while ((i = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, i).trim();
                buf = buf.slice(i + 1);
                if (!line) continue;
                let f: any;
                try {
                    f = JSON.parse(line);
                } catch {
                    this.log.add("in", line);
                    continue;
                }
                this.frames.push(f);
                this.log.add("in", f);
                for (const w of [...this.waiters]) if (w.test(f)) (this.waiters = this.waiters.filter((x) => x !== w), w.resolve(f));
            }
        }
    }
    private async readErr() {
        const d = new TextDecoder();
        for await (const chunk of this.proc.stderr) this.log.add("err", d.decode(chunk));
    }
    send(obj: unknown) {
        this.log.add("out", obj);
        this.proc.stdin.write(JSON.stringify(obj) + "\n");
        this.proc.stdin.flush();
    }
    /** Resolves with the first frame (already seen after index `from`, or future) matching `test`; undefined on timeout. */
    waitFor(test: (f: any) => boolean, timeoutMs: number, from = 0): Promise<any | undefined> {
        const seen = this.frames.slice(from).find(test);
        if (seen) return Promise.resolve(seen);
        return new Promise((resolve) => {
            const w = { test, resolve: (f: any) => (clearTimeout(timer), resolve(f)) };
            const timer = setTimeout(() => ((this.waiters = this.waiters.filter((x) => x !== w)), resolve(undefined)), timeoutMs);
            this.waiters.push(w);
        });
    }
    alive() {
        return this.exitCode === null;
    }
    async kill() {
        if (this.alive()) {
            this.proc.kill();
            await Promise.race([this.exited, sleep(2000)]);
            if (this.alive()) this.proc.kill(9);
        }
    }
}

/** Whether a pid is still running (signal 0). */
export function pidAlive(pid: number) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

export const fixture = (name: string) => `${new URL("../../test/fixtures/protocol/", import.meta.url).pathname}${name}.jsonl`;
