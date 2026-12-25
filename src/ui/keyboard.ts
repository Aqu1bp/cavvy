// What each key does: chords, the user's bindings, and the fixed keys of the prompt.
import { spawnSync } from "bun";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Completions, Composer } from "./composer";
import { childEnv } from "../util/env";
import { nextMode, type PermissionMode } from "../permissions/modes";
import { theme, wrapLine } from "./ansi";
import { displayPath } from "../util/files";
import { rewindTargets } from "../agent/checkpoints";
import { CHORD_TIMEOUT_MS, strokeId, type Keymap } from "../keybindings/core";
import type { Key } from "./keys";
import { TuiKeybindings, tuiStroke } from "../keybindings/tui";
import type { PromptLine } from "./prompt-line";
import type { Draft, Editor } from "./editor";
import type { TuiGoals } from "./goals";
import type { PromptQueue } from "./queue";
import type { Requests } from "./requests";
import type { Screen } from "./screen";
import type { Session } from "../agent/session";
import type { ToolState } from "../tools/types";

/** What it needs of the app. */
interface KeyboardHost {
    readonly busy: boolean;
    bypassAllowed(): boolean;
    command(text: string, draft?: Draft): Promise<boolean>;
    readonly composer: Pick<Composer, "allowMenu" | "applyCompletion" | "completions" | "hideMenu" | "pickNext" | "pasteClipboardImage" | "pasteInto" | "pendingSubmit">;
    readonly cwd: string;
    readonly editor: Editor;
    exit(code?: number, o?: { signal?: boolean }): Promise<void>;
    readonly line: PromptLine;
    readonly goals: Pick<TuiGoals, "goal">;
    interrupt(): void;
    readonly leaving: boolean;
    readonly mode: PermissionMode;
    notice(msg: string, level?: "info" | "warn" | "error"): void;
    readonly queue: Pick<PromptQueue, "allowTakeBack" | "queued" | "takeBackBlockedAt" | "takeBackQueued">;
    renderLive(): void;
    readonly requests: Pick<Requests, "dialogs">;
    readonly screen: Pick<Screen, "clearScreen" | "print" | "suspend">;
    readonly session: Pick<Session, "messages">;
    setMode(m: PermissionMode, opts?: { fromAgent?: boolean }): boolean;
    toggleTodos(): void;
    submit(opposite?: boolean): Promise<void>;
    readonly toolState: Pick<ToolState, "wakes">;
    toggleVerbose(): void;
    readonly verbose: boolean;
}

export class Keyboard {
    constructor(private readonly host: KeyboardHost) {}

    private ctrlCAt = 0;

    private escAt = 0;

    /** The keybindings file, applied (and reapplied on every save). */
    readonly keys = new TuiKeybindings();

    /** Keys of a chord being typed, handled as usual if it isn't finished. */
    chordHeld: Key[] = [];

    private chordToken = 0;

    onKey(k: Key) {
        const top = this.host.requests.dialogs[this.host.requests.dialogs.length - 1];
        // Exiting: only the worktree question takes keys; nothing new may start in the worktree being checked.
        if (this.host.leaving && !top) {
            if (k.ctrl && k.name === "c") void this.host.exit(0, { signal: true });
            return;
        }
        if (top) {
            if (k.ctrl && k.name === "c" && this.host.busy) {
                // cancel the prompt and the turn
                top.cancel();
                this.host.interrupt();
                return;
            }
            top.onKey(k);
            this.host.renderLive();
            return;
        }
        this.handleEditorKey(k);
        this.host.renderLive();
    }

    private handleEditorKey(k: Key) {
        const e = this.host.editor;
        const n = k.name;
        if (this.host.composer.pendingSubmit && ((k.ctrl && n === "c") || n === "escape")) return this.host.composer.pendingSubmit.cancel();
        // Ctrl+C and Ctrl+D can't be rebound: they always get you out.
        if (k.ctrl && n === "c") {
            this.dropChord();
            if (this.host.busy) return this.host.interrupt();
            if (!e.isEmpty || this.host.line.mode !== "prompt") {
                e.clear();
                this.host.line.to("prompt");
                return;
            }
            if (Date.now() - this.ctrlCAt < 2000) return void this.host.exit(0);
            this.ctrlCAt = Date.now();
            this.host.line.say("Press Ctrl-C again to exit", 2000);
            setTimeout(() => this.host.renderLive(), 2100);
            return;
        }
        if (k.ctrl && n === "d") {
            this.dropChord();
            if (e.isEmpty && !this.host.busy) return void this.host.exit(0);
            return e.del();
        }
        const menu = this.host.composer.completions();
        // Enter on the / and @ menu takes the suggestion, whatever Enter is bound to.
        if (n === "enter" && menu?.items.length && !k.shift && !k.meta && !k.ctrl && !this.chordHeld.length) return this.host.composer.applyCompletion(menu, true);
        const stroke = tuiStroke(k);
        if (!stroke) {
            this.flushChord(menu);
            return this.fixedKey(k, menu);
        }
        const r = this.keys.matcher.match(stroke, menu?.items.length ? ["Autocomplete", "Chat", "Global"] : ["Chat", "Global"]);
        if (r.kind === "pending") {
            // A new chord after one that went nowhere: the old one's keys first.
            if (r.abandoned) for (const h of this.chordHeld.splice(0)) this.replayKey(h, menu);
            this.chordHeld.push(k);
            this.host.line.say(`${r.keys.replace(/ctrl\+enter/g, "ctrl+j")} … (waiting for the next key)`, CHORD_TIMEOUT_MS);
            const token = ++this.chordToken;
            // A chord left unfinished: its keys do what they'd do on their own.
            setTimeout(() => {
                if (token !== this.chordToken || this.keys.matcher.waiting) return;
                // A dialog opened meanwhile: its keys aren't typed into the prompt behind it.
                if (this.host.requests.dialogs.length) return this.dropChord();
                this.flushChord(this.host.composer.completions());
                this.host.renderLive();
            }, CHORD_TIMEOUT_MS + 20);
            return;
        }
        const held = this.chordHeld.splice(0);
        if (held.length) this.host.line.unsay();
        if (r.abandoned) for (const h of held) this.replayKey(h, menu);
        if (r.kind === "action") return this.runKeyAction(r.action, k, this.host.composer.completions());
        // Unbinding takes away an action, not the key's editing meaning (a GUI-only null can't break the prompt).
        return this.fixedKey(k, held.length ? this.host.composer.completions() : menu, r.kind === "none" && r.unbound);
    }

    /** The keys of an unfinished chord, as they'd be on their own. */
    private flushChord(menu: Completions | undefined) {
        const held = this.chordHeld.splice(0);
        this.keys.matcher.reset();
        this.chordToken++;
        if (held.length && this.host.line.hint?.endsWith("(waiting for the next key)")) this.host.line.unsay();
        for (const h of held) this.replayKey(h, menu);
    }

    /**
     * A key of a chord that went nowhere, on its own: its editing meaning, and
     * the steer-or-queue key still sends (as it did before it was bindable), unless unbound.
     */
    private replayKey(k: Key, menu: Completions | undefined) {
        const stroke = tuiStroke(k);
        const contexts = menu?.items.length ? (["Autocomplete", "Chat", "Global"] as const) : (["Chat", "Global"] as const);
        const id = stroke && strokeId(stroke);
        const own = id ? contexts.map((c) => this.keys.keymap.table.get(c)?.get(id)).find((a) => a !== undefined) : undefined;
        if (own === "chat:submitOtherWay") return this.runKeyAction(own, k, menu);
        return this.fixedKey(k, menu, own === null);
    }

    private dropChord() {
        if (!this.chordHeld.length) return;
        this.chordHeld = [];
        this.keys.matcher.reset();
        this.chordToken++;
        this.host.line.unsay();
    }

    /** What a bound action does in the input box. */
    private runKeyAction(action: string, k: Key, menu: Completions | undefined) {
        const e = this.host.editor;
        const items = menu?.items.length ? menu : undefined;
        switch (action) {
            case "autocomplete:accept":
                return items && this.host.composer.applyCompletion(items, false);
            case "autocomplete:dismiss":
                return this.host.composer.hideMenu();
            case "autocomplete:previous":
                return items && this.host.composer.pickNext(items, -1);
            case "autocomplete:next":
                return items && this.host.composer.pickNext(items, 1);
            case "chat:submit":
                // Enter on an open menu takes the suggestion (and runs a command).
                if (items) return this.host.composer.applyCompletion(items, true);
                if (e.text.endsWith("\\") && e.cursor === e.text.length) {
                    e.backspace();
                    return e.insert("\n");
                }
                return void this.host.submit();
            case "chat:newline":
                return e.insert("\n");
            case "chat:submitOtherWay":
                // Only while a turn runs, for a prompt with something in it; otherwise the key is as if unbound.
                if (this.host.busy && this.host.line.mode === "prompt" && e.text.trim()) return void this.host.submit(true);
                return this.fixedKey(k, menu);
            case "chat:cancel":
                return this.escapeKey();
            case "chat:cycleMode":
                return this.cycleMode();
            case "chat:externalEditor":
                return void this.externalEditor();
            case "chat:imagePaste":
                return void this.host.composer.pasteClipboardImage();
            case "chat:undo":
                return e.undo();
            case "chat:stash":
                return this.stash();
            case "history:previous":
                // The arrow moves between the lines of a long prompt first.
                if (k.name === "up" && !k.ctrl && !k.meta && e.up()) return;
                if (e.historyPrev()) this.syncModeFromHistory();
                return;
            case "history:next":
                if (k.name === "down" && !k.ctrl && !k.meta && e.down()) return;
                if (e.historyNext()) this.syncModeFromHistory();
                return;
            case "app:toggleTranscript":
                this.host.toggleVerbose();
                this.host.line.say(`Verbose output ${this.host.verbose ? "on" : "off"}`, 1500);
                return;
            case "app:toggleTodos":
                this.host.toggleTodos();
                return;
            case "app:redraw":
                return this.host.screen.clearScreen();
        }
    }

    /** The stash key: the prompt is put away (with its ! or # mode) on top of the others; with nothing typed, the newest comes back. Nothing else brings one back: not a send. */
    private stash() {
        const e = this.host.editor;
        if (e.isEmpty) return this.takeStash(0);
        const first = !e.stashes.length;
        if (!e.pushStash(this.host.line.mark)) return;
        this.host.line.to("prompt");
        this.host.composer.allowMenu();
        this.host.line.closeHelp();
        if (first) this.host.line.say(`Stashed · ${this.keys.label("chat:stash") ?? "the stash key"} on an empty prompt brings it back`, 3000);
        else this.host.line.unsay();
    }

    /** A stashed prompt back in the box, in the mode it was typed in (`i`: which, newest first). What's in the box is stashed in its place. */
    takeStash(i: number) {
        const tag = this.host.editor.takeStash(i, this.host.line.mark);
        if (tag === undefined) return;
        this.host.line.to(tag === "!" ? "bash" : tag === "#" ? "memory" : "prompt");
        this.host.composer.allowMenu();
        this.host.line.closeHelp();
        this.host.line.unsay();
    }

    private escapeKey() {
        const e = this.host.editor;
        if (this.host.busy) {
            // An Esc meant to cancel a queued follow-up must not kill the running turn.
            if (this.host.queue.queued.length && Date.now() - this.host.queue.takeBackBlockedAt >= 3000) return this.host.queue.takeBackQueued();
            this.host.queue.allowTakeBack();
            return this.host.interrupt();
        }
        if (this.host.goals.goal?.pending()) {
            this.host.toolState.wakes?.pause();
            this.host.goals.goal.pause("Stopped with esc. It continues after your next message, or /goal resume.");
            this.host.notice("Goal paused. Send a message or /goal resume to continue; /goal clear removes it.", "warn");
            return;
        }
        if (this.host.line.helping) return this.host.line.closeHelp();
        const again = this.keys.label("chat:cancel") ?? "esc";
        if (Date.now() - this.escAt < 800) {
            this.escAt = 0;
            this.host.line.unsay();
            if (!e.isEmpty) {
                e.clear();
                this.host.line.to("prompt");
            } else if (this.host.line.mode === "prompt") void this.host.command("/rewind");
            return;
        }
        this.escAt = Date.now();
        const name = again === "escape" ? "Esc" : again;
        if (!e.isEmpty) this.host.line.say(`${name} again to clear`, 800);
        else if (this.host.line.mode === "prompt" && rewindTargets(this.host.session.messages).length) this.host.line.say(`${name} again to rewind`, 800);
    }

    /** Keys that aren't bindings: typing and moving around the input box. */
    private fixedKey(k: Key, menu: Completions | undefined, unbound = false) {
        const e = this.host.editor;
        const n = k.name;
        if (n === "enter" && menu?.items.length && !k.shift && !k.meta && !k.ctrl) return this.host.composer.applyCompletion(menu, true);
        // Any other modified Enter nobody unbound adds a line, in terminals that tell them apart.
        if (n === "enter" && (k.shift || k.meta || k.ctrl)) return unbound ? undefined : e.insert("\n");
        if (n === "paste" && k.paste !== undefined) return this.host.composer.pasteInto(k.paste);
        if (n === "text" && k.text) {
            if (e.isEmpty && this.host.line.mode === "prompt") {
                if (k.text === "!") return this.host.line.to("bash");
                if (k.text === "#") return this.host.line.to("memory");
                if (k.text === "?") return this.host.line.toggleHelp();
            }
            this.host.line.closeHelp();
            return e.insert(k.text);
        }
        if (n === "backspace") {
            if (e.isEmpty && this.host.line.mode !== "prompt") return this.host.line.to("prompt");
            return k.meta || k.ctrl ? e.killWordLeft() : e.backspace();
        }
        if (n === "delete") return k.meta ? e.killWordRight() : e.del();
        if (n === "left" || (k.ctrl && n === "b")) return k.meta || (k.ctrl && n === "left") ? e.wordLeft() : e.left();
        if (n === "right" || (k.ctrl && n === "f")) return k.meta || (k.ctrl && n === "right") ? e.wordRight() : e.right();
        if (k.meta && n === "b") return e.wordLeft();
        if (k.meta && n === "f") return e.wordRight();
        if (k.meta && n === "d") return e.killWordRight();
        if (n === "home" || (k.ctrl && n === "a")) return e.home();
        if (n === "end" || (k.ctrl && n === "e")) return e.end();
        if (k.ctrl && n === "k") return e.killToEnd();
        if (k.ctrl && n === "u") return e.killToStart();
        if (k.ctrl && n === "w") return e.killWordLeft();
        if (k.ctrl && n === "y") return e.yank();
    }

    /** Keybindings problems, shown when the file loads or changes. */
    reportKeybindings(km: Keymap, status: "start" | "applied" | "kept") {
        if (km.issues.length) {
            const errors = km.issues.filter((i) => i.level === "error").length;
            const warnings = km.issues.length - errors;
            const counts = [errors && `${errors} error${errors === 1 ? "" : "s"}`, warnings && `${warnings} warning${warnings === 1 ? "" : "s"}`].filter(Boolean).join(", ");
            const head = `${status === "kept" ? "Keybindings not reloaded, the last good ones stay" : status === "applied" ? "Keybindings reloaded with problems" : "Problems in your keybindings"} (${counts}): ${displayPath(this.keys.path, this.host.cwd)}`;
            const color = errors ? theme.error : theme.warning;
            this.host.screen.print((cols) => [
                ...wrapLine(head, cols - 6).map((l, i) => (i === 0 ? "  ⎿  " : "     ") + color(l)),
                ...km.issues.flatMap((issue) => wrapLine(issue.message, cols - 9).map((l, i) => (i === 0 ? `     ${issue.level === "error" ? theme.error("✘") : theme.warning("!")} ` : "       ") + l)),
            ]);
        } else if (status === "applied") this.host.notice(`Keybindings reloaded${km.customized.size ? ` (${km.customized.size} customized)` : ""}`);
        this.host.renderLive();
    }

    private syncModeFromHistory() {
        const t = this.host.editor.text;
        if (t.startsWith("!")) {
            this.host.line.to("bash");
            this.host.editor.set(t.slice(1));
        } else if (t.startsWith("#")) {
            this.host.line.to("memory");
            this.host.editor.set(t.slice(1));
        } else this.host.line.to("prompt");
    }

    private cycleMode() {
        this.host.setMode(nextMode(this.host.mode, this.host.bypassAllowed()));
    }

    async externalEditor() {
        const editor = process.env.VISUAL || process.env.EDITOR || "vi";
        const dir = mkdtempSync(join(tmpdir(), "cavvy-prompt-"));
        const file = join(dir, "prompt.md");
        const exported = this.host.editor.value();
        const before = this.host.editor.capture();
        writeFileSync(file, exported);
        await this.host.screen.suspend(() => {
            spawnSync(["sh", "-c", `${editor} "$1"`, "sh", file], { stdio: ["inherit", "inherit", "inherit"], env: childEnv() });
        });
        try {
            const saved = readFileSync(file, "utf-8");
            const text = saved.replace(/\n$/, "");
            // Saved unchanged (editors may add a final newline): the draft keeps its attachments and collapsed pastes exactly as they were.
            if (saved !== exported && text !== exported) this.host.editor.setEdited(text, before);
        } catch {
            // ignore
        }
        rmSync(dir, { recursive: true, force: true });
        this.host.renderLive();
    }
}
