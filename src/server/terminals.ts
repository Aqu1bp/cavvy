// User-operated shells, isolated from agent sessions. Each belongs to the
// window that opened it, and outlives that window's connection for a while
// (GRACE): a reload, or a connection that drops and comes back, finds it
// still running and attaches to it again, with its recent output.
import { statSync } from "fs";
import { basename, resolve, isAbsolute } from "path";
import { userInfo } from "os";
import { gitBash, NEED_GIT_BASH } from "../util/windows-shell";
import { childEnv } from "../util/env";
import { RpcError } from "./rpc-error";
import { disarmGuard, parentGuard } from "../util/parent-guard";
import { isTerminalReply } from "./terminal-reply";
export { isTerminalReply } from "./terminal-reply";
import type { ServerEvent, TerminalInfo, TerminalLogin, TerminalScript } from "./protocol";

/** A window's connection: where output goes while it's attached. */
export interface Owner {
    send(event: ServerEvent): void;
    /**
     * The window's secret key (it keeps it across reloads). Its terminals belong
     * to the key, not to this connection: they wait for a later connection with
     * the key when this one goes. Without one, the connection is the window, and
     * its terminals stop with it.
     */
    window?: string;
}
interface Shell {
    /** The window it belongs to: its key, or the connection that opened it when that has none. */
    window: string | Owner;
    /** Where its output goes: the window's connection, while attached. */
    sink?: Owner;
    cwd: string;
    /** The project script it was opened to run: the tab is named after it. */
    script?: TerminalScript;
    login?: TerminalLogin;
    /** Login output is live-only: discard decoder fragments across attachments too. */
    forgetOutput?: () => void;
    process: ReturnType<typeof Bun.spawn>;
    terminal: Bun.Terminal;
    guard?: ReturnType<typeof parentGuard>;
    size: { cols: number; rows: number };
    timer?: ReturnType<typeof setTimeout>;
    /** Recent output (SCROLLBACK), from a clean cut, for a window that attaches. */
    out: string;
    outState: EscapeState;
    discard: boolean;
    /** Characters of output so far: `out` ends there. */
    total: number;
    /** Where the output sent to the window ends. */
    sent: number;
    /** Sent, and not yet drawn by the window (it acks what it has drawn). */
    unacked: number;
    /** Output is held back until the window catches up. */
    holding: boolean;
    /** A full-screen program is showing (the alternate screen), and `tail` is where an escape for it may have begun. */
    alt: boolean;
    tail: string;
    /** It exited; kept, with its output, until the window closes it (or, gone, doesn't come back in time). */
    exitCode?: number;
    /** While no window is attached: when it's stopped. */
    expires?: ReturnType<typeof setTimeout>;
    /** Input given at open, until it's typed or cancelled. */
    typist?: Typist;
    /** What the window typed before the shell's first output, held until then (see HOLD_MS); undefined once passed on. */
    held?: string;
    heldTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Flow control. A shell can't be paused (XOFF would leave its output stopped
 * for good if the program turned flow control off meanwhile), so output the
 * window hasn't caught up with is held back, keeping only its latest part,
 * as a terminal's scrollback would.
 */
const MAX_UNACKED = 1_000_000;
const RESUME_BELOW = 250_000;
const KEEP = 250_000;

/**
 * Output kept for a window that attaches (after a reload, say): about 12,000
 * full 80-column lines. Trimmed a quarter at a time, so a terminal keeps at
 * most 1.25 times this (plus one read), and there are 48 terminals at most.
 */
const SCROLLBACK = 1_000_000;
/** How long a window that went away has to come back before its terminals are stopped. */
const GRACE_MS = 10 * 60_000;
/**
 * Input typed before the shell's first output waits for it (for at most HOLD_MS): a Ctrl+C
 * reaching a shell that hasn't yet set up its signals stops it, and the window sends what
 * was typed while the terminal opened as soon as it has.
 */
const HOLD_MS = 500;
/** How long a shell's last output has, once it exits, to arrive before its exit is reported without the rest. */
const DRAIN_MS = 1000;
/** Entering or leaving the alternate screen (vim, htop, less). */
const ALT_SCREEN = /\x1b\[\?(?:1049|1047|47)([hl])/g;

/**
 * Input given at open is typed once the shell is reading a command. Typed
 * while its rc files still run, it's echoed twice, or read by something in
 * them. zsh's line editor says when it starts reading: it turns bracketed
 * paste on (READING), so for zsh nothing else counts. Other shells (bash 3.2
 * never sends it) are taken as reading when either that arrives or their
 * output has paused for TYPE_QUIET.
 */
const READING = "\x1b[?2004h";
const SAYS_WHEN_READING = new Set(["zsh"]);
const TYPE_QUIET_MS = 150;
const TYPE_BY_MS = 3000;

type After = (ms: number, fn: () => void) => () => void;
const after: After = (ms, fn) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
};

/**
 * When input given at open is typed: only once the window has armed it (after
 * sending what the user typed while the shell was opening, so a Ctrl+C there
 * cancels it first) and the shell is reading; or, once armed, after TYPE_BY at
 * the latest. Never if cancelled (the user typed first) or never armed.
 * Reading, once seen, stays seen: later output doesn't undo it.
 */
export class Typist {
    private ready = false;
    private armed = false;
    private done = false;
    /** The end of the output so far: READING can arrive split across two reads. */
    private tail = "";
    private quiet?: () => void;
    private by?: () => void;

    constructor(private input: string, private waitsForReading: boolean, private write: (text: string) => void, private timers: After = after) {}

    /** The shell's output. */
    output(text: string) {
        if (this.done || this.ready) return;
        const seen = this.tail + text;
        this.tail = seen.slice(-(READING.length - 1));
        this.quiet?.();
        this.quiet = undefined;
        if (seen.includes(READING)) this.reading();
        else if (!this.waitsForReading) this.quiet = this.timers(TYPE_QUIET_MS, () => this.reading());
    }

    arm() {
        if (this.done || this.armed) return;
        this.armed = true;
        this.by = this.timers(TYPE_BY_MS, () => this.type());
        if (this.ready) this.type();
    }

    cancel() {
        this.done = true;
        this.quiet?.();
        this.by?.();
    }

    get pending() {
        return !this.done;
    }

    private reading() {
        this.ready = true;
        if (this.armed) this.type();
    }

    private type() {
        if (this.done) return;
        this.cancel();
        this.write(this.input);
    }
}

/** The terminal the shell was started from (an outer tmux, an editor's or another app's) isn't this one. */
const OUTER_TERMINAL = /^(TMUX|TMUX_PANE|STY|TERM_PROGRAM|TERM_PROGRAM_VERSION|TERM_SESSION_ID|COLUMNS|LINES|WINDOWID|ITERM_.*|LC_TERMINAL|LC_TERMINAL_VERSION|VSCODE_.*|KITTY_.*|WEZTERM_.*|ALACRITTY_.*|GHOSTTY_.*|WT_SESSION|WT_PROFILE_ID|KONSOLE_.*|INSIDE_EMACS|ZED_TERM)$/;

export function terminalSize(cols: unknown, rows: unknown): { cols: number; rows: number } {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || Number(cols) < 2 || Number(cols) > 500 || Number(rows) < 1 || Number(rows) > 300) throw new RpcError("Invalid terminal size", "invalid");
    return { cols: Number(cols), rows: Number(rows) };
}

/** The environment of a shell the user runs: theirs, not the one Cavvy gives agent tools. */
export function terminalEnv(inheritSelectors = true): Record<string, string> {
    const env = childEnv({ TERM: "xterm-256color", COLORTERM: "truecolor" });
    for (const k of Object.keys(env)) if (OUTER_TERMINAL.test(k)) delete env[k];
    // Agent tools get these; a user's interactive shell keeps its own pagers and prompts.
    for (const k of ["PAGER", "GIT_PAGER", "GIT_TERMINAL_PROMPT"]) {
        const own = process.env[k];
        if (own === undefined) delete env[k];
        else env[k] = own;
    }
    if (inheritSelectors) {
        for (const key of ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CODEX_HOME"]) {
            if (process.env[key] !== undefined) env[key] = process.env[key]!;
        }
    }
    delete env.CAVVY;
    env.TERM_PROGRAM = "Cavvy";
    return env;
}

/** Parser state at a buffer boundary; control strings can span reads and contain newlines. */
export type EscapeState = "ground" | "escape" | "csi" | "osc" | "string";
export function advanceEscape(state: EscapeState, char: string): EscapeState {
    if (char === "\x18" || char === "\x1a" || char === "\x9c") return "ground";
    // Like xterm, ESC ends a control string and starts an escape. A following
    // backslash completes ST; any other character belongs to the new escape.
    if (char === "\x1b") return "escape";
    if (state === "osc") return char === "\x07" ? "ground" : "osc";
    if (state === "string") return "string";
    if (char === "\x9b") return "csi";
    if (char === "\x9d") return "osc";
    if ("\x90\x98\x9e\x9f".includes(char)) return "string";
    if (state === "escape") {
        if (char === "[") return "csi";
        if (char === "]") return "osc";
        if ("PX^_".includes(char)) return "string";
        return char >= "0" && char <= "~" ? "ground" : "escape";
    }
    if (state === "csi") return char >= "@" && char <= "~" ? "ground" : "csi";
    return "ground";
}

/** What can take the parser out of "ground": ESC and the C1 introducers. Everything else leaves it there. */
const LEAVES_GROUND = /[\x1b\x90\x98\x9b\x9d\x9e\x9f]/g;
/** Where the next character that can leave "ground" is, at or after `from` and before `until` (`until` if none). */
function nextLeaving(text: string, from: number, until: number) {
    // Searched in the part asked about only: a regex runs on to the end of the string, here the whole scrollback.
    LEAVES_GROUND.lastIndex = 0;
    const found = LEAVES_GROUND.exec(text.substring(from, until))?.index;
    return found === undefined ? until : from + found;
}
const lowSurrogate = (text: string, at: number) => {
    const c = text.charCodeAt(at);
    return c >= 0xdc00 && c <= 0xdfff;
};

/**
 * Prefer a line boundary, but never cut inside ANSI controls or a surrogate pair. Plain text is passed over a run at
 * a time (it can't change the parser's state), not a character at a time: in a flood this ran over the whole
 * scrollback for each read, and kept the server from everything else (a request took 11-89 ms; measured).
 */
export function cleanCut(text: string, from: number, state: EscapeState = "ground") {
    if (from === 0 && state === "ground") return { at: 0, state };
    const line = text.indexOf("\n", from);
    // Continuing a discarded string only needs its end, not the next text line.
    const target = from > 0 && line !== -1 && line - from < 4096 ? line + 1 : from;
    let at = 0;
    while (at < text.length) {
        if (state === "ground") {
            if (at >= target) {
                if (!lowSurrogate(text, at)) return { at, state };
                at++;
                continue;
            }
            const next = nextLeaving(text, at, Math.min(target, text.length));
            if (next >= target) {
                at = target;
                continue;
            }
            if (next >= text.length) break;
            at = next;
        }
        state = advanceEscape(state, text[at]!);
        at++;
    }
    return { at: text.length, state };
}

/** The last place in `text` at or before `limit` where `cleanCut` could cut (`state`: the parser's at the start of `text`), or -1. */
export function cleanCutBefore(text: string, limit: number, state: EscapeState = "ground") {
    let last = -1;
    const end = Math.min(limit, text.length);
    let at = 0;
    while (at <= end) {
        if (state === "ground") {
            // Every place from here to the next character that can leave "ground" is one, but a pair's second half.
            const next = nextLeaving(text, at, end);
            let p = next;
            while (p >= at && p < text.length && lowSurrogate(text, p)) p--;
            if (p >= at) last = p;
            if (next >= end) break;
            at = next;
        }
        if (at >= text.length) break;
        state = advanceEscape(state, text[at]!);
        at++;
    }
    return last;
}

/** Descendants, deepest first, from ps's numeric-only process table. */
export function terminalDescendants(table: string, root: number): number[] {
    const rows = table.trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
    const found = new Set([root]);
    const descendants: number[] = [];
    for (let at = 0; at <= descendants.length; at++) {
        const parent = at === 0 ? root : descendants[at - 1]!;
        for (const [pid, ppid] of rows) if (Number.isSafeInteger(pid) && pid! > 0 && ppid === parent && !found.has(pid!)) {
            found.add(pid!);
            descendants.push(pid!);
        }
    }
    return descendants.reverse();
}

async function childProcesses(pid: number): Promise<number[]> {
    try {
        const ps = Bun.spawn(["/bin/ps", "-axo", "pid=,ppid="], { stdout: "pipe", stderr: "ignore", timeout: 500, killSignal: "SIGKILL" });
        const table = await new Response(ps.stdout).text();
        return await ps.exited === 0 ? terminalDescendants(table, pid) : [];
    } catch { return []; } // Restricted sandboxes can deny process enumeration.
}

const notOpen = () => new RpcError("That terminal is not open in this window", "terminal_not_open");
const windowOf = (owner: Owner): string | Owner => owner.window ?? owner;

export class Terminals {
    /** Cwds of user shells, including disconnected windows, for account safety. */
    projectRoots(): string[] { return [...this.shells.values(), ...this.stoppingShells].map((shell) => shell.cwd); }

    /** Is an account's sign-in still running: attached, in a window that went away, or closing until its process exits? */
    signingIn(provider: string, accountId: string): boolean {
        return [...this.shells.values(), ...this.stoppingShells].some((s) => s.login?.provider === provider && s.login.accountId === accountId && !s.login.server && s.exitCode === undefined);
    }

    private shells = new Map<string, Shell>();
    private stopping = new Set<Promise<void>>();
    private stoppingShells = new Set<Shell>();

    /** `graceMs`: how long a window's terminals wait for it to come back (tests shorten it). */
    constructor(private o: { graceMs?: number } = {}) {}

    /**
     * `owner` is the window's live connection (callers check), which drop()s it when it goes.
     * `input` is typed into the new shell, as if by hand, once it's armed and reading a command (see Typist).
     * `script` / `login` name the tab for a window that comes back to it.
     * `command` is server-built login argv/env, used only at spawn; its output is live-only.
     */
    open(owner: Owner, id: string, cwd: string, cols: unknown, rows: unknown, opts: { input?: string; script?: TerminalScript; login?: TerminalLogin; command?: { argv: string[]; env: Record<string, string> }; onExit?: () => void } = {}) {
        const size = terminalSize(cols, rows);
        if (!/^[a-zA-Z0-9-]{1,80}$/.test(id) || this.shells.has(id)) throw new RpcError("Invalid or duplicate terminal id", "invalid");
        // Detached ones, and ones that exited, count until they're closed or expire.
        const window = windowOf(owner);
        if (this.shells.size >= 48 || [...this.shells.values()].filter((s) => s.window === window).length >= 12) throw new RpcError("Close a terminal before opening another (12 per window, across projects)", "limit");
        cwd = resolve(cwd);
        let isDir = false;
        try { isDir = statSync(cwd).isDirectory(); } catch {}
        if (!isDir) throw new RpcError("Terminal folder does not exist", "invalid");
        const windows = process.platform === "win32";
        let shell = windows ? gitBash() : process.env.SHELL;
        if (windows && !shell && !opts.command) throw new RpcError(NEED_GIT_BASH, "unsupported");
        if (!windows && (!shell || !isAbsolute(shell))) shell = userInfo().shell || "/bin/sh";
        let decoder = new TextDecoder();
        let pending = "";
        let entry: Shell | undefined;
        // Not into a shell that has since closed or exited.
        const typist = opts.input === undefined ? undefined : new Typist(opts.input, SAYS_WHEN_READING.has(basename(shell ?? "")), (text) => {
            if (entry && this.shells.get(id) === entry && entry.exitCode === undefined) entry.terminal.write(text);
        });
        const flush = () => {
            if (!entry) return;
            if (entry.timer) clearTimeout(entry.timer);
            entry.timer = undefined;
            if (!pending) return;
            this.record(entry, pending);
            pending = "";
            if (!entry.holding) this.sendRest(id, entry);
        };
        // The end of the PTY's output: every process holding it has gone, and all it wrote has been read.
        let ended!: () => void;
        const end = new Promise<void>((done) => { ended = done; });
        const ptyOptions: Bun.TerminalOptions = { ...size, name: "xterm-256color", exit: () => ended(), data: (_t, bytes) => {
            if (entry?.held !== undefined) this.release(id, entry);
            const text = decoder.decode(bytes, { stream: true });
            // Login URLs, codes and echoed input must never enter replay/flow-control history.
            // Slow or absent viewers lose output; attaching never reruns the login command.
            if (opts.command) {
                if (entry) {
                    entry.total += text.length;
                    if (entry.sink && entry.unacked < MAX_UNACKED) this.send(id, entry, text);
                    else entry.sent = entry.total;
                }
                return;
            }
            pending += text;
            typist?.output(text);
            if (pending.length >= 32_768) flush();
            else if (entry && !entry.timer) entry.timer = setTimeout(flush, 16);
        } };
        // Bun creates the PTY here, rather than taking a Bun.Terminal made beforehand, so that it
        // makes it the shell's controlling terminal (setsid, then TIOCSCTTY): it does that only for
        // a PTY it creates in spawn. Without one, Ctrl+C (SIGINT) and resizes (SIGWINCH) reach no
        // process, and shells that need one for job control (dash, zsh) go without.
        // (On a failed spawn, Bun closes the PTY it made.)
        // Git's login profile normally changes to HOME. Keep the project as the starting folder.
        const env = opts.command ? { ...terminalEnv(false), ...opts.command.env } : terminalEnv();
        if (windows && !opts.command) env.CHERE_INVOKING = "1";
        const proc = Bun.spawn(opts.command?.argv ?? [shell!, "-il"], { cwd, env, terminal: ptyOptions, detached: !windows });
        const terminal = proc.terminal!;
        let guard: Shell["guard"];
        try { if (!windows) guard = parentGuard(proc.pid, "terminal-parent-guard"); }
        catch (e) { terminal.close(); proc.kill("SIGKILL"); throw e; }
        const shellEntry: Shell = { window, sink: owner, cwd, script: opts.script, login: opts.login ? { ...opts.login } : undefined, forgetOutput: opts.command ? () => { decoder = new TextDecoder(); } : undefined, process: proc, terminal, guard, size, out: "", outState: "ground", discard: false, total: 0, sent: 0, unacked: 0, holding: false, alt: false, tail: "", typist };
        entry = shellEntry;
        this.shells.set(id, shellEntry);
        shellEntry.held = "";
        shellEntry.heldTimer = setTimeout(() => this.release(id, shellEntry), HOLD_MS);
        void proc.exited.then(async (exitCode) => {
            opts.onExit?.();
            // What it wrote just before exiting can still be on its way from the PTY: wait for the
            // end of the output, but only briefly, as a background job it left can keep the PTY open.
            await Promise.race([end, Bun.sleep(DRAIN_MS)]);
            if (this.shells.get(id) !== shellEntry) return;
            if (!opts.command) pending += decoder.decode();
            flush();
            typist?.cancel();
            terminal.close();
            shellEntry.exitCode = exitCode;
            if (guard) {
                const cleanup = disarmGuard(guard).finally(() => this.stopping.delete(cleanup));
                this.stopping.add(cleanup);
            }
            // Nothing follows: what was held back goes now (at most KEEP of it), past the limit if need be.
            // With no window attached, it waits for one.
            this.sendRest(id, shellEntry, true);
            shellEntry.sink?.send({ type: "terminal.exit", id, exitCode });
        });
        return { id, cwd };
    }

    private record(s: Shell, text: string) {
        const seen = s.tail + text;
        let last: RegExpMatchArray | undefined;
        for (last of seen.matchAll(ALT_SCREEN));
        if (last) s.alt = last[1] === "h";
        s.tail = seen.slice(-7);
        s.out += text;
        s.total += text.length;
        // Once an oversized control string was cut, keep only its parser state
        // until it ends. Do not accumulate (or repeatedly rescan) its payload.
        if (s.outState !== "ground" || s.out.length > SCROLLBACK * 1.25) {
            const cut = cleanCut(s.out, Math.max(0, s.out.length - SCROLLBACK), s.outState);
            s.out = s.out.slice(cut.at);
            s.outState = cut.state;
        }
    }

    /**
     * What the window hasn't been sent yet: its latest part only (KEEP), if it's fallen far behind.
     * Never past MAX_UNACKED undrawn, unless `final`: what doesn't fit waits (`holding`) for the window's
     * acks. A skip is sent whole or not at all; the rest of a plain send is cut where the limit falls.
     */
    private sendRest(id: string, s: Shell, final = false) {
        if (!s.sink || s.sent === s.total) return;
        const start = s.total - s.out.length;
        let from = s.sent;
        let note = "";
        let discard = s.discard;
        const skipped = s.total - from > KEEP || (from < start && !s.discard);
        if (skipped || s.discard) {
            const cut = cleanCut(s.out, Math.max(0, (skipped ? s.out.length - KEEP : from - start)), s.outState);
            from = start + cut.at;
            discard = cut.state !== "ground";
            if (skipped) note = `\r\n\x1b[0m[${(from - s.sent).toLocaleString("en-US")} characters of output skipped while the terminal caught up]\r\n`;
        }
        let end = s.total;
        const room = MAX_UNACKED - s.unacked;
        if (!final && note.length + end - from > room) {
            // Cut at a clean place, as a replay is: not inside an escape or a surrogate pair.
            const at = skipped ? -1 : cleanCutBefore(s.out, from - start + room, s.outState);
            if (at <= from - start) {
                s.holding = true;
                return;
            }
            end = start + at;
        }
        s.discard = discard;
        this.send(id, s, note + s.out.slice(from - start, end - start), skipped, end);
        // The window's acks send the rest.
        if (end < s.total) s.holding = true;
    }

    /** `end`: where in the output the window now is, which it gives back when it attaches again. */
    private send(id: string, s: Shell, data: string, reset = false, end = s.total) {
        s.sent = end;
        s.unacked += data.length;
        s.sink!.send({ type: "terminal.data", id, data, pos: end, ...(reset ? { reset: true } : {}) });
    }

    /** Attached to this connection, and running. */
    private attached(owner: Owner, id: string) {
        const s = this.shells.get(id);
        if (!s || s.sink !== owner || s.window !== windowOf(owner) || s.exitCode !== undefined) throw notOpen();
        return s;
    }

    write(owner: Owner, id: string, data: string) {
        const s = this.attached(owner, id);
        if (typeof data !== "string" || data.length > 65_536) throw new RpcError("Terminal input is too large", "invalid");
        // Ctrl+C, a key, a paste, before the shell is ready: the user has taken over, so the command isn't typed.
        // (Not on the terminal's own replies to the shell's queries.)
        if (s.typist?.pending && !isTerminalReply(data)) s.typist.cancel();
        if (s.held === undefined) s.terminal.write(data);
        else if (s.held.length + data.length > 1_000_000) throw new RpcError("Terminal input is too large", "invalid");
        else s.held += data;
    }

    /** The shell has started (or had HOLD_MS to): what was typed before then goes to it now. */
    private release(id: string, s: Shell) {
        if (s.held === undefined) return;
        clearTimeout(s.heldTimer);
        const text = s.held;
        s.held = undefined;
        if (text && this.shells.get(id) === s && s.exitCode === undefined) s.terminal.write(text);
    }

    /** The window has sent what was typed while the shell opened: input given at open may now be typed. */
    arm(owner: Owner, id: string) {
        this.attached(owner, id).typist?.arm();
    }

    /** The window has drawn this much of a terminal's output. */
    ack(owner: Owner, id: string, chars: unknown) {
        if (!Number.isSafeInteger(chars) || Number(chars) < 0) throw new RpcError("Invalid terminal ack", "invalid");
        const s = this.shells.get(id);
        // One that has just closed, or is now another connection's: nothing more to send here.
        if (!s || s.sink !== owner) return;
        s.unacked = Math.max(0, s.unacked - Number(chars));
        if (s.holding && s.unacked < RESUME_BELOW) {
            s.holding = false;
            this.sendRest(id, s);
        }
    }

    resize(owner: Owner, id: string, cols: unknown, rows: unknown) {
        const s = this.attached(owner, id);
        s.size = terminalSize(cols, rows);
        s.terminal.resize(s.size.cols, s.size.rows);
    }

    /** The window's terminals, attached or not, running or exited (and nobody else's). */
    list(owner: Owner): TerminalInfo[] {
        const window = windowOf(owner);
        return [...this.shells].filter(([, s]) => s.window === window).map(([id, s]) => this.info(id, s));
    }

    /**
     * The window takes one of its terminals (again), on this connection: after a
     * reload, a reconnect, or from a copy of the window (which then loses it).
     * It's sent the output it lacks first: what follows `have` (how much it has
     * drawn), or, without that or if it's no longer kept, all that's kept, after
     * a reset. Input given at open is never typed now: the window that would have
     * armed it, holding back what was typed meanwhile, isn't this one.
     */
    attach(owner: Owner, id: string, have?: unknown): TerminalInfo {
        if (have != null && (!Number.isSafeInteger(have) || Number(have) < 0)) throw new RpcError("Invalid terminal position", "invalid");
        const s = this.shells.get(id);
        if (!s || s.window !== windowOf(owner)) throw notOpen();
        if (s.expires) clearTimeout(s.expires);
        s.expires = undefined;
        s.typist?.cancel();
        if (s.sink && s.sink !== owner) s.sink.send({ type: "terminal.moved", id });
        s.sink = owner;
        s.unacked = 0;
        s.holding = false;
        if (s.forgetOutput) {
            s.forgetOutput();
            // Clear the client screen even on reconnect with a valid position. No old login output is replayed.
            this.send(id, s, "", true);
            return this.info(id, s);
        }
        const start = s.total - s.out.length;
        // A prior reset may have discarded an unfinished control string: that
        // offset describes a ground-state screen, not the original parser state.
        const fits = !s.discard && have != null && Number(have) >= start && Number(have) <= s.total;
        const cut = fits ? undefined : cleanCut(s.out, 0, s.outState);
        s.discard = cut !== undefined && cut.state !== "ground";
        s.sent = fits ? Number(have) : start + cut!.at;
        if (s.sent < s.total || !fits) this.send(id, s, s.out.slice(s.sent - start), !fits);
        // A full-screen program draws itself again only when the size changes: the same size again doesn't tell it.
        if (s.exitCode === undefined && s.alt) {
            s.terminal.resize(s.size.cols, s.size.rows > 1 ? s.size.rows - 1 : 2);
            s.terminal.resize(s.size.cols, s.size.rows);
        }
        return this.info(id, s);
    }

    private info(id: string, s: Shell): TerminalInfo {
        return { id, cwd: s.cwd, ...(s.script ? { script: { ...s.script } } : {}), ...(s.login ? { login: { ...s.login } } : {}), ...(s.exitCode !== undefined ? { exitCode: s.exitCode } : {}) };
    }

    /** Stops it; the connection attached to it, or its window's when none is (its tab closed while away). */
    close(owner: Owner, id: string) {
        const s = this.shells.get(id);
        if (!s || s.window !== windowOf(owner) || (s.sink && s.sink !== owner)) throw notOpen();
        this.kill(id, s);
    }

    private kill(id: string, s: Shell) {
        this.shells.delete(id);
        s.sink = undefined;
        if (s.timer) clearTimeout(s.timer);
        if (s.expires) clearTimeout(s.expires);
        clearTimeout(s.heldTimer);
        s.held = undefined;
        s.typist?.cancel();
        if (s.exitCode !== undefined) return;
        this.stoppingShells.add(s);
        const cleanup = this.terminate(s).finally(() => {
            this.stopping.delete(cleanup);
            this.stoppingShells.delete(s);
        });
        this.stopping.add(cleanup);
    }

    private async terminate(s: Shell) {
        if (!s.guard) {
            // Closing the Windows pseudoconsole disconnects its attached processes.
            s.terminal.close();
            if (s.process.exitCode === null) s.process.kill();
            await s.process.exited;
            return;
        }
        const signalPid = (pid: number, sig: NodeJS.Signals) => { try { process.kill(pid, sig); } catch {} };
        const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
        // Job-control shells use a different group for each job. Capture their
        // descendants before the shell exits and reparents them, and keep the
        // shell alive briefly to reap children that ignore the first signal.
        const children = await childProcesses(s.process.pid);
        for (const pid of children) signalPid(pid, "SIGHUP");
        const survivors = new Set(children);
        const deadline = Date.now() + 1000;
        while (survivors.size) {
            // Never signal a PID again once it has exited: it can be reused.
            for (const pid of survivors) if (!alive(pid)) survivors.delete(pid);
            if (!survivors.size || Date.now() >= deadline) break;
            await Bun.sleep(20);
        }
        for (const pid of survivors) signalPid(pid, "SIGKILL");
        if (children.length) await Bun.sleep(20);
        // PTY hangup and the shell's group also work when ps is unavailable.
        s.terminal.close();
        signalPid(-s.process.pid, "SIGHUP");
        await Promise.race([s.process.exited, Bun.sleep(1000)]);
        if (s.process.exitCode === null) signalPid(-s.process.pid, "SIGKILL");
        await s.process.exited;
        await disarmGuard(s.guard);
    }

    /**
     * A connection went away. Its window's terminals keep running (and keep
     * their output) for GRACE, for the window to attach to again, and are
     * stopped then. A connection without a window key was the window: nothing
     * can come back for them, so they stop now.
     */
    drop(owner: Owner) {
        for (const [id, s] of this.shells) {
            // Since attached to another connection (a reloaded window's, say): not this one's to let go of.
            if (s.sink !== owner) continue;
            if (!owner.window) {
                this.kill(id, s);
                continue;
            }
            s.sink = undefined;
            s.forgetOutput?.();
            s.unacked = 0;
            s.holding = false;
            s.typist?.cancel();
            s.expires = setTimeout(() => { if (this.shells.get(id) === s) this.kill(id, s); }, this.o.graceMs ?? GRACE_MS);
            s.expires.unref?.();
        }
    }

    stop() {
        for (const [id, s] of this.shells) this.kill(id, s);
        return Promise.all([...this.stopping]).then(() => undefined);
    }
}
