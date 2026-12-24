// Running the agent CLIs: finding the binary, starting it with Cavvy's
// child environment (provider keys removed, so the CLI uses its own sign-in),
// and talking newline-delimited JSON over its stdin/stdout.

import { existsSync, statSync } from "fs";
import { basename, delimiter, isAbsolute, join } from "path";
import { homedir } from "os";
import type { Subprocess } from "bun";
import { childEnv } from "../util/env";
import { keepEnd, redact } from "../util/redact";
import { SESSION_VAR } from "../util/session-processes";
import { ProviderError } from "../providers/types";
import { readAgentConfig } from "../providers/registry";
import { agentCli, baseCli } from "./defs";

export interface CliInfo {
    /** Program name on PATH. */
    command: string;
    /** Product name for messages. */
    product: string;
    install: string;
    /**
     * What installs it for the user, in a terminal they watch (Settings → Providers' Install), so that `command` is in
     * ~/.local/bin, where findCli looks. Left out: only `install`'s advice.
     */
    installCommand?: string;
    signIn: string;
    /**
     * Its sign-in where the browser is on another machine than the CLI (a server reached over SSH), when `signIn`
     * needs a browser on its own. Left out: `signIn` works there as it is.
     */
    signInAway?: string;
}

export const CLAUDE_CLI: CliInfo = cliOf("claude-code");

export const CODEX_CLI: CliInfo = cliOf("codex");

function cliOf(id: string): CliInfo {
    const def = agentCli(id);
    if (!def) throw new Error(`No agent CLI ${id}`);
    return def.cli;
}

/**
 * The CLI's path: the one saved with /login (`path`), or the first on PATH, then in ~/.local/bin (where Claude Code's
 * installer puts it, and setup installs it: a Mac app started from the Dock doesn't have it on PATH).
 */
export function findCli(providerId: string, cli: CliInfo): string | undefined {
    // HOME as it is now: Bun's homedir() is fixed at startup, and tests point HOME at an empty folder.
    const home = process.env.HOME || homedir();
    const PATH = [process.env.PATH, join(home, ".local", "bin")].filter(Boolean).join(delimiter);
    const configured = configuredPath(providerId);
    if (configured) {
        const p = configured.startsWith("~/") ? home + configured.slice(1) : configured;
        if (isAbsolute(p)) return existsSync(p) && statSync(p).isFile() ? p : undefined;
        return Bun.which(p, { PATH }) ?? undefined;
    }
    return Bun.which(cli.command, { PATH }) ?? undefined;
}

export function requireCli(providerId: string, cli: CliInfo): string {
    const bin = findCli(providerId, cli);
    if (!bin) {
        const configured = configuredPath(providerId);
        throw new ProviderError(configured ? `${cli.product} isn't at ${configured} (set with /login ${providerId}).` : `${cli.product} isn't installed (no \`${cli.command}\` on PATH). ${cli.install}, sign in with \`${cli.signIn}\`, then try again.`, 401);
    }
    return bin;
}

/** The path saved for this CLI: a named instance's own, else its CLI's. */
function configuredPath(providerId: string): string | undefined {
    return readAgentConfig(providerId)?.path ?? (baseCli(providerId) !== providerId ? readAgentConfig(baseCli(providerId))?.path : undefined);
}

/** Extra arguments saved for this CLI (providers.json), placed before Cavvy's own: a named instance's are its own. */
export function extraArgs(providerId: string): string[] {
    return readAgentConfig(providerId)?.args ?? [];
}

export interface CliResult {
    code: number;
    stdout: string;
    stderr: string;
    /** It didn't finish: stopped out of time or cancelled (runCli), its output perhaps cut short. Not an answer either way. */
    stopped?: "timeout" | "aborted";
}

/**
 * Run a short CLI command (status checks) with arguments only, never a shell. Out of time or cancelled, it's
 * asked to stop, then killed stopTiming.killMs later; that long after, its output is no longer waited for, and
 * what was read comes back. A run it had to stop says so (`stopped`) and never reads as a success (code -1 if it
 * had exited 0): its output may be cut short. One that had already exited by itself, whose output a process it
 * left behind keeps open, gets the same grace for its output to end, and is its own result if it does. One
 * cancelled before it starts isn't started.
 */
export async function runCli(bin: string, args: string[], opts: { cwd?: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string> } = {}): Promise<CliResult> {
    if (opts.signal?.aborted) throw new Error(`Cancelled before ${basename(bin)} started`);
    const proc = Bun.spawn([bin, ...args], { cwd: opts.cwd ?? homedir(), env: { ...childEnv(), ...opts.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const out = collect(proc.stdout), err = collect(proc.stderr);
    let exited = false;
    void proc.exited.then(() => (exited = true), () => (exited = true));
    /** Why we stopped it (it hadn't exited), or, for one that had, why its output stopped being waited for. */
    let stopped: CliResult["stopped"];
    let why: CliResult["stopped"];
    let escalate: ReturnType<typeof setTimeout> | undefined;
    let abandon: ReturnType<typeof setTimeout> | undefined;
    let giveUp!: () => void;
    const gaveUp = new Promise<void>((r) => (giveUp = r));
    const later = () => (abandon ??= setTimeout(giveUp, stopTiming.killMs));
    const end = (reason: NonNullable<CliResult["stopped"]>) => {
        if (why) return;
        why = reason;
        // Gone by itself: only its output is waited for, a little longer.
        if (exited) return void later();
        stopped = reason;
        proc.kill();
        escalate = setTimeout(() => {
            proc.kill("SIGKILL");
            later();
        }, stopTiming.killMs);
    };
    const timer = setTimeout(() => end("timeout"), opts.timeoutMs ?? 20_000);
    const onAbort = () => end("aborted");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
        const read = Promise.all([out.done, err.done, proc.exited]).then(([, , code]) => code);
        const code = await Promise.race([read, gaveUp.then(() => undefined)]);
        if (code === undefined) {
            void Promise.all([out.cancel(), err.cancel()]);
            return { code: -1, stdout: out.text(), stderr: err.text(), stopped: stopped ?? why ?? "timeout" };
        }
        if (!stopped) return { code, stdout: out.text(), stderr: err.text() };
        return { code: code === 0 ? -1 : code, stdout: out.text(), stderr: err.text(), stopped };
    } finally {
        clearTimeout(timer);
        clearTimeout(escalate);
        clearTimeout(abandon);
        opts.signal?.removeEventListener("abort", onAbort);
    }
}

/** A stream read as text as it comes: what's been read so far, at any time; `cancel` stops reading. */
function collect(stream: ReadableStream<Uint8Array>): { done: Promise<void>; text: () => string; cancel: () => Promise<void> } {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const done = (async () => {
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                text += decoder.decode(value, { stream: true });
            }
            text += decoder.decode();
        } catch {
            // Cancelled, or the pipe broke: what was read stands.
        }
    })();
    return { done, text: () => text, cancel: () => reader.cancel().catch(() => undefined) };
}

/** The first meaningful line of a CLI's error output, redacted. */
export function cliMessage(text: string): string {
    const lines = redact(text)
        .split("\n")
        .map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim())
        .filter((l) => l && !/^(WARNING|warning):/.test(l));
    return (lines.find((l) => /error/i.test(l)) ?? lines[0] ?? "").slice(0, 400);
}

/** Identity and plan labels are untrusted CLI output and stay out of persistent state. */
export function cliStatusString(value: unknown): string | undefined {
    return typeof value === "string" ? redact(value).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200) : undefined;
}

const STDERR_TAIL = 16_000;

/** A line of a log a CLI writes to its stderr (Antigravity's, asked to: AcpAgent.stalled). A fatal one (F) says why it ended. */
const LOG_LINE = /^[IWE]\d{4} \d\d:\d\d:\d\d\.\d+ /;

/** How long to wait on a CLI that's asked to stop (changeable for tests). */
export const stopTiming = {
    /** After an interrupt request, before terminating it. */
    interruptMs: 8000,
    /** After SIGTERM, before SIGKILL; and after that, before no longer reading its output. */
    killMs: 2000,
};

/** How long after a write that waited on the pipe its process's exit, if that's why it settled, is reported (JsonLinesProcess.send). */
const EXIT_SEEN_MS = 100;

/** Where stderrByName's own helpers are: the system's, never one found through a PATH, which can name a project's folder. */
const SYSTEM_BIN = "/usr/bin:/bin:/usr/local/bin:/run/current-system/sw/bin";

/**
 * A command that can open its stderr by name (/dev/stderr). On Linux Bun hands it a socket, which nothing can open, so
 * bash puts a pipe there, then becomes the command. Undefined where there's no bash. What passes the pipe on ends once
 * nothing holds it, and isn't marked as something the session left running.
 */
export function stderrByName(bin: string, args: string[], platform: string = process.platform): { bin: string; args: string[] } | undefined {
    if (platform !== "linux") return { bin, args };
    const [bash, cat] = ["bash", "cat"].map((x) => Bun.which(x, { PATH: SYSTEM_BIN }));
    // -p: no BASH_ENV or functions of the user's are run.
    return bash && cat ? { bin: bash, args: ["-pc", `exec "$0" "$@" 2> >(unset ${SESSION_VAR}; exec ${cat} >&2)`, bin, ...args] } : undefined;
}

/** A long-running CLI speaking JSON lines on stdin/stdout. */
export class JsonLinesProcess {
    private proc: Subprocess<"pipe", "pipe", "pipe">;
    private err = "";
    private errPartial = "";
    private closed = false;
    private gone = false;
    private killing = false;
    private reader?: { cancel(): Promise<void> };
    readonly exited: Promise<number>;
    readonly pid: number;
    /** Settles once its stderr has ended (and been read). */
    readonly stderrEnded: Promise<void>;

    constructor(bin: string, args: string[], opts: { cwd: string; env?: Record<string, string> }) {
        this.proc = Bun.spawn([bin, ...args], { cwd: opts.cwd, env: { ...childEnv(), ...opts.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
        this.exited = this.proc.exited;
        this.pid = this.proc.pid;
        void this.exited.then(() => (this.gone = true));
        this.stderrEnded = this.drainStderr();
    }

    /** Each whole line of its stderr, as it comes (AcpAgent.stalled). */
    onStderrLine?: (line: string) => void;

    private async drainStderr() {
        const d = new TextDecoder();
        let partial = "";
        let inLog = false;
        try {
            for await (const chunk of this.proc.stderr) {
                const text = d.decode(chunk, { stream: true });
                const lines = (partial + text).split("\n");
                partial = lines.pop()!;
                for (const l of lines) {
                    if (!inLog && !LOG_LINE.test(l)) this.keep(l);
                    inLog = false;
                    this.onStderrLine?.(l);
                }
                // Told by its start, which a long line that goes on loses.
                inLog ||= LOG_LINE.test(partial);
                partial = keepEnd(partial, STDERR_TAIL);
                this.errPartial = inLog ? "" : partial;
            }
        } catch {
            // the process went away
        }
    }

    /** Keeps a line for stderr(). Cut only once there's twice as much, so a chatty CLI doesn't have it read again for each line. */
    private keep(line: string) {
        this.err += `${line}\n`;
        if (this.err.length > 2 * STDERR_TAIL) this.err = keepEnd(this.err, STDERR_TAIL);
    }

    /** Whether the process has exited: nothing more can be sent to it. */
    get hasExited(): boolean {
        return this.gone;
    }

    /** What the CLI wrote to stderr (the end of it), redacted; its log, if it writes one there, left out. */
    stderr(): string {
        return redact(keepEnd(this.err + this.errPartial, STDERR_TAIL));
    }

    /**
     * Write one line to its stdin. True once all of it is written; false when it couldn't be: closed, or the
     * process went away before taking it all. A line the pipe can't take at once (an image) waits on it: Bun's
     * write hands back a promise, which rejects with EPIPE when the reader is gone, or settles as it exits
     * (with what went so far), a moment before the exit is reported. So a write that waited counts only if the
     * process is still there a moment later (EXIT_SEEN_MS). Calls stay in order: each line is buffered whole
     * when it's called.
     */
    async send(obj: unknown, opts?: { required?: boolean }): Promise<boolean> {
        if (this.closed || this.gone) return false;
        const sink = this.proc.stdin;
        const written = (async () => {
            const w = sink.write(JSON.stringify(obj) + "\n");
            let waited = w instanceof Promise;
            await w;
            for (let i = 0; i < 1000; i++) {
                const f = sink.flush();
                const n = await f;
                if (f instanceof Promise) waited = true;
                else if (!n) break;
            }
            if (!waited) return true;
            return !(await Promise.race([this.exited.then(() => true), Bun.sleep(EXIT_SEEN_MS).then(() => false)]));
        })();
        try {
            // Its exit settles it too, should the pipe's promises never.
            return await Promise.race([written, this.exited.then(() => false)]);
        } catch {
            // A CLI waiting for a prompt or approval can't continue if only its input closed.
            // When Cavvy closed it, the caller in charge of shutdown decides how long to let it finish.
            if (opts?.required && !this.closed && !this.gone) void this.kill();
            return false;
        } finally {
            written.catch(() => {});
        }
    }

    /** Cavvy called end(), so a late write failure is expected. */
    get inputEnded(): boolean {
        return this.closed;
    }

    /** Close stdin: the CLI finishes and exits. */
    end() {
        if (this.closed) return;
        this.closed = true;
        try {
            this.proc.stdin.end();
        } catch {
            // already gone
        }
    }

    /**
     * Each line of stdout that is a JSON object; other lines go with stderr. Ends when stdout does, or after
     * kill(). With `quietAfterExitMs`: also once the process has exited and nothing more comes for that long
     * (a child it started may hold stdout open). Only time spent waiting for output counts, so output already
     * written is all read, however slowly the caller takes it.
     */
    async *messages(o: { quietAfterExitMs?: number } = {}): AsyncGenerator<Record<string, any>> {
        const d = new TextDecoder();
        let buf = "";
        const reader = (this.reader = this.proc.stdout.getReader());
        // One watch for the whole read, not one per chunk (that would hold every chunk until the exit).
        let waitingSince: number | undefined;
        let finished = false;
        let quietTimer: ReturnType<typeof setTimeout> | undefined;
        const quiet = o.quietAfterExitMs;
        if (quiet !== undefined) {
            void this.exited.then(() => {
                const exitedAt = Date.now();
                const check = () => {
                    if (finished) return;
                    const since = waitingSince === undefined ? undefined : Math.max(waitingSince, exitedAt);
                    // Gone, and nothing more for that long while we waited: what's still held open won't be read.
                    if (since !== undefined && Date.now() - since >= quiet) return void reader.cancel().catch(() => {});
                    quietTimer = setTimeout(check, since === undefined ? quiet : quiet - (Date.now() - since)) as ReturnType<typeof setTimeout>;
                };
                check();
            });
        }
        try {
            while (true) {
                let r: Awaited<ReturnType<typeof reader.read>>;
                try {
                    waitingSince = Date.now();
                    r = await reader.read();
                } catch {
                    break;
                } finally {
                    waitingSince = undefined;
                }
                if (r.done) break;
                buf += d.decode(r.value, { stream: true });
                let i: number;
                while ((i = buf.indexOf("\n")) >= 0) {
                    const line = buf.slice(0, i).trim();
                    buf = buf.slice(i + 1);
                    if (!line) continue;
                    let msg: unknown;
                    try {
                        msg = JSON.parse(line);
                    } catch {
                        this.keep(line);
                        continue;
                    }
                    if (msg && typeof msg === "object" && !Array.isArray(msg)) yield msg as Record<string, any>;
                }
            }
        } finally {
            finished = true;
            clearTimeout(quietTimer);
        }
    }

    /** End stdin, give it `graceMs` to exit, then terminate it. */
    async stop(graceMs = 3000): Promise<void> {
        this.end();
        const gone = await Promise.race([this.exited.then(() => true), Bun.sleep(graceMs).then(() => false)]);
        if (!gone) await this.kill();
    }

    /**
     * SIGTERM; SIGKILL if it's still running after a grace period; and if its
     * output still hasn't ended (a child of it holds the pipe), stop reading
     * it, so nothing waiting on it hangs.
     */
    async kill(): Promise<void> {
        this.closed = true;
        if (this.killing) return;
        this.killing = true;
        if (!this.gone) this.proc.kill("SIGTERM");
        const exited = () => Promise.race([this.exited.then(() => true), Bun.sleep(stopTiming.killMs).then(() => false)]);
        if (!(await exited())) this.proc.kill("SIGKILL");
        await exited();
        await this.reader?.cancel().catch(() => {});
    }
}

/** A short, readable title for a shell command. */
export function commandTitle(cmd: string): string {
    const one = cmd.replace(/\s+/g, " ").trim();
    return `Bash(${one.length > 120 ? one.slice(0, 117) + "…" : one})`;
}
