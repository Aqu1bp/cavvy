// One terminal on one machine, as the phone keeps it: its emulator, where in the shell's output it is, and how it
// stands. Shells belong to the phone's window key (state/window-key.ts), so one keeps running when the screen is left
// or the connection drops. A terminal left stays here a while, still taking its output in (without drawing or
// acknowledging it): coming back to it asks only for what came since. As the desktop's (TerminalScreen.tsx), the
// shell's output is acknowledged once the emulator has taken it, so a fast shell can't flood a phone on mobile data.

import { isTerminalReply } from "@shared/terminal-reply";
import type { ServerEvent } from "@shared/protocol";
import type { Machine } from "../../state/machine";
import { RpcError } from "../../state/machine";
import { Store } from "../../state/store";
import { inputChunks, newTerminal, type Terminal } from "./emulator";

/**
 * - opening: its shell is being opened or attached;
 * - open: attached here, and running;
 * - away: the connection dropped; it comes back with it;
 * - ended: its shell exited (`code`);
 * - gone: the machine no longer has it (stopped while the phone was away, or the machine restarted);
 * - moved: attached on another connection of this phone;
 * - failed: it couldn't be opened (`message`).
 */
export type TermPhase = "opening" | "open" | "away" | "ended" | "gone" | "moved" | "failed";

export interface TermStatus {
    phase: TermPhase;
    code?: number;
    message?: string;
    /** Its folder, once the machine has said. */
    cwd?: string;
    /** The project script it was opened to run, which names it. */
    script?: string;
}

/** How a terminal starts: a new shell in a folder (a project script typed into it, `script`), or one that runs. */
export type TermStart = { kind: "new"; cwd: string; script?: string; login?: { provider: string; accountId: string } } | { kind: "attach" };

const ACK_AT = 65_536;
const ACK_MS = 30;

export class TermConn {
    readonly status = new Store<TermStatus>({ phase: "opening" });
    term?: Terminal;
    /** Where in its shell's output the emulator is (the last terminal.data's `pos`). */
    private pos?: number;
    /** Taken in, not yet acknowledged. */
    private drawn = 0;
    private acking?: ReturnType<typeof setTimeout>;
    /** Output from before a drop or a restart isn't acknowledged: the machine no longer counts it. */
    private epoch = 0;
    /** Writes that replay what was printed before (an attach): the emulator's answers to them aren't sent. */
    private replaying = 0;
    private attaching = false;
    /** The connection it's attached on (counted by Machine.onOpen), or -1. */
    private attachedOn = -1;
    private connection = 0;
    private shown = 0;
    private drawers = new Set<() => void>();
    /** Some of its shell's output has come. */
    get hasOutput(): boolean {
        return this.pos !== undefined;
    }
    /** A screen is drawing it. */
    get watched(): boolean {
        return this.drawers.size > 0;
    }
    private early: string[] | undefined;
    private start?: TermStart;
    private offs: (() => void)[] = [];
    private sentSize = "";
    lastUsed = Date.now();

    constructor(
        readonly machine: Machine,
        public id: string,
    ) {
        this.offs.push(machine.on((e) => this.event(e)));
        this.offs.push(
            machine.status.subscribe(() => {
                if (machine.status.get().phase === "open") return;
                this.forgetDrawn();
                if (this.status.get().phase === "open" || this.status.get().phase === "opening") this.setPhase("away");
            }),
        );
        this.offs.push(
            machine.onOpen(() => {
                this.connection++;
                if (this.shown && this.start) void this.connect();
            }),
        );
    }

    /** The emulator, made at the size first drawn. */
    ensure(cols: number, rows: number): Terminal {
        if (this.term) return this.term;
        const t = newTerminal(cols, rows);
        // What the emulator sends by itself: its answers to the shell's questions (cursor position, device attributes).
        t.onData((data) => {
            if (this.replaying && isTerminalReply(data)) return;
            this.send(data);
        });
        this.term = t;
        this.redraw();
        return t;
    }

    /** The screen shows it: output is acknowledged, and it's attached if it isn't. */
    show(start: TermStart): () => void {
        this.shown++;
        this.lastUsed = Date.now();
        this.start ??= start;
        if (this.machine.open && this.attachedOn !== this.connection) void this.connect();
        return () => {
            this.shown--;
            this.lastUsed = Date.now();
            this.forgetDrawn();
        };
    }

    /** Draw again after output, or a scroll: `fn` runs once the emulator has taken it in. */
    onDraw(fn: () => void): () => void {
        this.drawers.add(fn);
        return () => this.drawers.delete(fn);
    }

    redraw() {
        for (const fn of this.drawers) fn();
    }

    private setPhase(phase: TermPhase, more: Partial<TermStatus> = {}) {
        this.status.set((s) => ({ cwd: s.cwd, script: s.script, ...more, phase }));
    }

    /** Opens its shell, or attaches to it (again): the first time it's shown, and after the connection comes back. */
    private async connect() {
        const start = this.start;
        const t = this.term;
        if (!start || !t || this.attaching) return;
        const phase = this.status.get().phase;
        if (phase === "ended" || phase === "gone" || phase === "moved" || phase === "failed") return;
        const conn = this.connection;
        this.attaching = true;
        this.early = [];
        this.setPhase("opening");
        try {
            if (start.kind === "new" && this.pos === undefined && this.attachedOn < 0) {
                // `login`: an account's sign-in, which the machine runs in the new shell (as the desktop's Accounts do).
                const shell = { id: this.id, cwd: start.cwd, cols: t.cols, rows: t.rows, ...(start.login ? { login: start.login } : {}) };
                const r: { cwd: string; script?: { name: string } } = start.script
                    ? await this.machine.call("scripts.run", { ...shell, script: start.script })
                    : await this.machine.call("terminal.open", shell);
                this.attachedOn = conn;
                this.sentSize = `${shell.cols}x${shell.rows}`;
                // Opened: a restart, a reconnect or a reload attaches to it from now on.
                this.start = { kind: "attach" };
                this.setPhase("open", { cwd: r.cwd, ...(r.script ? { script: r.script.name } : {}) });
                this.flushEarly();
                // Resized while it opened.
                this.resize(t.cols, t.rows);
                // Only after what was typed meanwhile: a Ctrl+C there cancels the script before it's typed.
                if (start.script) void this.machine.call("terminal.arm", { id: this.id }).catch(() => undefined);
            } else {
                this.replaying++;
                const info = await this.machine.call("terminal.attach", { id: this.id, ...(this.pos === undefined ? {} : { have: this.pos }) }).finally(() => {
                    // The replay came ahead of the answer; its writes finish in order before this one's callback.
                    t.write("", () => this.replaying--);
                });
                this.attachedOn = conn;
                if (info.exitCode !== undefined) {
                    this.early = undefined;
                    this.setPhase("ended", { code: info.exitCode, cwd: info.cwd, ...(info.script ? { script: info.script.name } : {}) });
                    return;
                }
                this.setPhase("open", { cwd: info.cwd, ...(info.script ? { script: info.script.name } : {}) });
                this.flushEarly();
                // A new size, or the same: the machine nudges a full-screen program to draw itself again.
                this.sentSize = "";
                this.resize(t.cols, t.rows);
            }
        } catch (e) {
            this.early = undefined;
            if (e instanceof RpcError && e.code === "disconnected") {
                // It may have opened: the connection coming back finds out.
                if (start.kind === "new") this.start = { kind: "attach" };
                this.setPhase("away");
                return;
            }
            if (e instanceof RpcError && e.code === "terminal_not_open") return this.setPhase("gone");
            this.setPhase("failed", { message: (e as Error).message });
        } finally {
            this.attaching = false;
        }
    }

    private flushEarly() {
        const typed = this.early?.join("") ?? "";
        this.early = undefined;
        if (typed) this.send(typed);
    }

    private event(e: ServerEvent) {
        if (e.type === "terminal.data" && e.id === this.id) {
            const t = this.term;
            if (!t) return;
            const at = this.epoch;
            this.pos = e.pos;
            const replay = this.attaching || !!e.reset;
            if (replay) this.replaying++;
            // All the output kept, again: what the screen showed is replaced (cancel, then RIS), in order with what's queued.
            t.write(e.reset ? `\x18\x1bc${e.data}` : e.data, () => {
                if (replay) this.replaying--;
                this.redraw();
                if (at !== this.epoch || !this.shown) return;
                this.drawn += e.data.length;
                if (this.drawn >= ACK_AT) this.ack();
                else this.acking ??= setTimeout(() => this.ack(), ACK_MS);
            });
            return;
        }
        if (e.type === "terminal.exit" && e.id === this.id) {
            this.early = undefined;
            this.setPhase("ended", { code: e.exitCode });
            return;
        }
        if (e.type === "terminal.moved" && e.id === this.id) {
            this.attachedOn = -1;
            this.forgetDrawn();
            this.setPhase("moved");
        }
    }

    private ack() {
        clearTimeout(this.acking);
        this.acking = undefined;
        const chars = this.drawn;
        this.drawn = 0;
        if (chars && this.machine.open) void this.machine.call("terminal.ack", { id: this.id, chars }).catch(() => undefined);
    }

    private forgetDrawn() {
        clearTimeout(this.acking);
        this.acking = undefined;
        this.drawn = 0;
        this.epoch++;
    }

    /** What the user typed: to the shell, in order; held while it opens. */
    send(data: string) {
        if (!data) return;
        if (this.early) {
            this.early.push(data);
            return;
        }
        if (this.status.get().phase !== "open" || !this.machine.open) return;
        for (const chunk of inputChunks(data)) {
            void this.machine.call("terminal.write", { id: this.id, data: chunk }).catch((e) => {
                if (e instanceof RpcError && e.code === "terminal_not_open") return;
            });
        }
    }

    /** The screen's size in cells: the emulator's, and the shell's once it's attached. */
    resize(cols: number, rows: number) {
        const t = this.term;
        if (!t) return;
        cols = Math.max(2, Math.min(500, cols));
        rows = Math.max(1, Math.min(300, rows));
        if (t.cols !== cols || t.rows !== rows) {
            t.resize(cols, rows);
            this.redraw();
        }
        const size = `${cols}x${rows}`;
        if (size === this.sentSize || this.status.get().phase !== "open" || !this.machine.open) return;
        this.sentSize = size;
        void this.machine.call("terminal.resize", { id: this.id, cols, rows }).catch(() => undefined);
    }

    /** Shows it here again after it moved: attaches on this connection. */
    takeBack() {
        if (this.status.get().phase !== "moved") return;
        this.start = { kind: "attach" };
        this.setPhase("opening");
        void this.connect();
    }

    /** Stops its shell. */
    async close(): Promise<void> {
        const id = this.id;
        forget(this);
        await this.machine.call("terminal.close", { id }).catch((e) => {
            if (!(e instanceof RpcError && e.code === "terminal_not_open")) throw e;
        });
    }

    dispose() {
        for (const off of this.offs) off();
        this.offs = [];
        clearTimeout(this.acking);
        this.drawers.clear();
        this.term?.dispose();
        this.term = undefined;
    }
}

// ---------------------------------------------------------------------------
// The terminals the phone keeps, across screens.

const kept = new Map<string, TermConn>();
const KEEP = 6;

/** The terminal `id` on `machine`: the one kept, or a new one. */
export function termConn(machine: Machine, id: string): TermConn {
    const k = `${machine.id}|${id}`;
    let c = kept.get(k);
    if (c && c.machine !== machine) {
        // The machine was added again (paired again): its old connection is gone.
        c.dispose();
        kept.delete(k);
        c = undefined;
    }
    if (!c) {
        c = new TermConn(machine, id);
        kept.set(k, c);
        trim();
    }
    return c;
}

function forget(c: TermConn) {
    kept.delete(`${c.machine.id}|${c.id}`);
    c.dispose();
}

function trim() {
    if (kept.size <= KEEP) return;
    const idle = [...kept.values()].filter((c) => !c.watched).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const c of idle.slice(0, kept.size - KEEP)) forget(c);
}

/** A new terminal's id: letters, digits and dashes, as the machine takes them. */
export function newTermId(): string {
    const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
