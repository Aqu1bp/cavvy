// Forks and rewinds checked against the conversation the user saw.
import { shownSuggestions } from "../agent/suggestions";
import type { Agent } from "../agent/agent";
import { backendsIn, FileHistory, promptNotes, resetToolState, rewindTargets, untrackedChangesNote } from "../agent/checkpoints";
import { canonical, displayPath } from "../util/files";
import { canUndoRestore, changedBy, dropUndo, lastUndo, planFileRestore, restoreFiles, undoRestore, type FileRestorePlan } from "../agent/rewind-files";
import { beforeFork, forkCut, isForkTarget } from "../agent/fork";
import type { Session } from "../agent/session";
import { MODE_INFO, type PermissionMode } from "../permissions/modes";
import type { ToolState } from "../tools/types";
import type { AttachedPart, Message } from "../providers/types";
import { toWire } from "./attachments";
import { RpcError } from "../util/rpc-error";
import { TurnSnapshots } from "../agent/turn-snapshots";
import type { RewindPlanInfo, RewindResult, RewindTargetInfo, SessionState, Turn } from "./protocol";

/** Files a rewind lists, at most (the rest are counted). */
const REWIND_LISTED = 300;

interface SessionRewindHost {
    session: Session;
    cwd: string;
    trusted(): boolean;
    turns(): readonly Turn[];
    runStart(): number | undefined;
    busy(): boolean;
    mode(): PermissionMode;
    agent(): Pick<Agent, "rewind" | "addReminder" | "noteModeChange"> | undefined;
    toolState: ToolState;
    refresh(): void;
    clearCache(): void;
    newId(): string;
    recordState(): void;
    checkCommitting(): void;
    filesChanged(): number;
    contextRewound(): number;
    setState(patch: Partial<SessionState>): void;
    rebuild(): void;
    flush(): void;
    suggestionsKept(): void;
    sessionChanged(force?: boolean): void;
}

export class SessionRewind {
    constructor(private readonly host: SessionRewindHost) {}

    /** Reserve it while a rewind puts files back (or an Undo does): no turn starts meanwhile. */
    private restoring = false;
    /** The rewind last shown: restoring does what it showed, or nothing if the conversation moved on. */
    private rewindShown?: { id: string; index: number; message: Message; count: number; plan: FileRestorePlan };

    get busy() {
        return this.restoring;
    }

    get shown() {
        return Boolean(this.rewindShown);
    }

    /** Whether the Rewind dialog offers to undo the last file restore. */
    canUndo(): boolean {
        return !!lastUndo(this.snapshots());
    }

    /** Once the turn just answered is recorded (its closing snapshot ends a moment after the reply): what rewindTargets counts has it. */
    async settled(): Promise<void> {
        await this.snapshots()?.settledSoon();
    }

    targets(): RewindTargetInfo[] {
        const history = FileHistory.for(this.host.session);
        const snapshots = this.snapshots();
        // When each was sent, from its turn: the same prompt sent twice is told apart by it.
        const sent = new Map<number, number>();
        for (const turn of this.host.turns()) if (turn.prompt?.index !== undefined && turn.startedAt) sent.set(turn.prompt.index, turn.startedAt);
        return rewindTargets(this.host.session.messages)
            .reverse()
            .map((t) => {
                const { tracked, whole, files } = changedBy(snapshots, history, t.checkpoint);
                const at = sent.get(t.index);
                return { index: t.index, text: t.text, tracked, files, ...(whole ? { whole } : {}), ...(t.backends.length ? { backends: t.backends } : {}), ...(this.beforeFork(t.index) ? { forked: true } : {}), ...(at ? { at } : {}) };
            });
    }

    /** The turn snapshots a rewind restores files from: only in a trusted folder, where they're recorded (they read the repository). */
    private snapshots(): TurnSnapshots | undefined {
        return this.host.trusted() ? TurnSnapshots.for(this.host.session, this.host.cwd) : undefined;
    }

    /** A prompt this session was forked with: the files changed before the fork are in the original's history, not here. */
    private beforeFork(index: number): boolean {
        return beforeFork(this.host.session.meta, this.host.session.messages[index], index);
    }

    // -----------------------------------------------------------------------
    // Forking

    /** Whether the turn `id` is built here already (the window's, and those read since): forkPoint needs only it. */
    hasTurn(id: string): boolean {
        return this.host.turns().some((t) => t.id === id);
    }

    /**
     * Where a fork from the turn of the prompt at `index` ends (session.fork),
     * checked against what the window showed: that turn (by id, which is new
     * once a rewind rebuilds the timeline) with this prompt and its text.
     */
    forkPoint(index: unknown, text: string, turnId: string): number {
        this.canFork(index, text, turnId);
        return Math.min(forkCut(this.host.session.messages, index as number), this.host.runStart() ?? Infinity);
    }

    /**
     * Whether a fork can be made there (forkPoint), throwing why not. `soon` (a fork shown before it's made): its
     * messages not read for it where they aren't (35 ms, a Claude Code session of 100,000 items); making the fork
     * checks that again, and fails as it would here.
     */
    canFork(index: unknown, text: string, turnId: string, soon = false) {
        if (typeof index !== "number" || !Number.isInteger(index)) throw new RpcError("index must be an integer");
        const digest = soon ? this.host.session.historyDigest : undefined;
        if (!(digest && index < digest.from) && !isForkTarget(this.host.session.messageAt(index))) throw new RpcError("That isn't one of this conversation's prompts (one from before a compaction can't be forked from).");
        const start = this.host.runStart();
        if (start !== undefined && index >= start) throw new RpcError("That turn is still running. Fork from it once it's done, or interrupt it first.", "busy");
        const shown = this.host.turns().find((t) => t.id === turnId);
        const shownIndex = shown?.imported ? shown.pos?.index : shown?.prompt?.index;
        if (!shown || shown.archived || shownIndex !== index || shown.prompt?.text !== text) throw new RpcError("The conversation changed since this was shown; nothing was forked.", "stale");
    }

    /** Notes that were pending at a fork's cut: they went out with the prompt there (as a rewind to it would queue them again). */
    notesAt(cut: number): string[] {
        const next = this.host.session.messages[cut];
        return next?.role === "user" ? promptNotes(next) : [];
    }

    /** Just forked: the notes pending at the cut go with the first prompt here, and so does the mode it has now. */
    forkedFrom(notes: string[]) {
        // A fork must keep its selected mode on reopen even with the default effort.
        this.host.recordState();
        const agent = this.host.agent();
        if (!agent) return;
        for (const n of notes) agent.addReminder(n);
        if (this.host.mode() === "plan") agent.noteModeChange("default", "plan");
        else agent.addReminder(`The permission mode is "${MODE_INFO[this.host.mode()].label}": ${MODE_INFO[this.host.mode()].description}`);
    }

    private target(index: number) {
        const t = rewindTargets(this.host.session.messages).find((x) => x.index === index);
        if (!t) throw new Error("That prompt can't be rewound to (it may have been compacted).");
        return t;
    }

    async plan(index: number, alongside: string[] = []): Promise<RewindPlanInfo> {
        const t = this.target(index);
        const message = this.host.session.messages[index]!, count = this.host.session.messageCount;
        const plan = await planFileRestore({ snapshots: this.snapshots(), history: FileHistory.for(this.host.session), checkpoint: t.checkpoint, alongside });
        const root = canonical(this.host.cwd);
        const rel = (p: string) => displayPath(p, root);
        const planId = this.host.newId();
        // The conversation moved on while the files were read: what was planned is for another conversation.
        if (this.host.session.messages[index] !== message || this.host.session.messageCount !== count) throw new Error("The conversation changed meanwhile. Open Rewind again.");
        this.rewindShown = { id: planId, index, message, count, plan };
        const backends = backendsIn(this.host.session.messages, index);
        return {
            index,
            planId,
            ...(this.beforeFork(index) ? { forked: true } : {}),
            ...(backends.length ? { backends } : {}),
            tracked: plan.whole || t.checkpoint !== undefined && !!FileHistory.for(this.host.session),
            ...(plan.whole ? { whole: true } : {}),
            ...(plan.refused ? { refused: plan.refused } : {}),
            // A long list cut, outside changes first: they're the ones to look at.
            restore: [...plan.items].sort((a, b) => Number(Boolean(b.outside && !b.undoable)) - Number(Boolean(a.outside && !a.undoable))).slice(0, REWIND_LISTED).map((i) => ({ path: rel(i.path), action: i.action, outside: Boolean(i.outside && !i.undoable) })),
            ...(plan.items.length > REWIND_LISTED ? { more: plan.items.length - REWIND_LISTED } : {}),
            skipped: plan.skipped.map((i) => ({ path: rel(i.path), reason: i.reason })),
        };
    }

    /**
     * Restore what plan showed (`planId`), as the terminal's /rewind does:
     * a file changed since then is left alone (it fails, with the reason), and
     * nothing happens if the conversation moved on.
     */
    async rewind(index: number, planId: string, code: boolean, conversation: boolean, alongside: string[] = []): Promise<RewindResult> {
        this.host.checkCommitting();
        if (this.host.busy()) throw new Error("Wait for the current response to finish, or interrupt it first.");
        const t = this.target(index);
        const shown = this.rewindShown;
        // A turn since (one running when it was shown, say) may have changed files the plan doesn't know about.
        if (!shown || shown.id !== planId || shown.index !== index || this.host.session.messages[index] !== shown.message || this.host.session.messageCount !== shown.count) {
            throw new Error("The conversation changed since this was shown; nothing was rewound. Open Rewind again.");
        }
        this.rewindShown = undefined;
        // What the prompt carried goes back to the box with its text: a pasted text exists nowhere else.
        const attached = shown.message.role === "user" ? shown.message.content.filter((p): p is AttachedPart => p.type === "image" || p.type === "file") : [];
        const plan = shown.plan;
        const backends = backendsIn(this.host.session.messages, index);
        const root = canonical(this.host.cwd);
        const rel = (p: string) => displayPath(p, root);
        let restored: string[] = [];
        let failed: { path: string; error: string }[] = [];
        let undo: string | undefined;
        let rewindConversation = conversation;
        if (code && plan.items.length) {
            this.restoring = true;
            let r: Awaited<ReturnType<typeof restoreFiles>>;
            try {
                r = await restoreFiles(plan, { alongside });
            } finally {
                this.restoring = false;
            }
            restored = r.done.map(rel);
            failed = r.failed.map((f) => ({ path: rel(f.path), error: f.error }));
            undo = r.undo;
            if (!undo && r.done.length) dropUndo(FileHistory.for(this.host.session)?.dir);
            this.forgetReads(r.done);
            if (conversation && failed.length) rewindConversation = false;
            if (!rewindConversation && r.done.length) this.host.agent()?.addReminder(`The user restored these files to how they were before an earlier prompt (/rewind), undoing the changes made to them since. Read them again before editing them:\n${restored.map((p) => `- ${p}`).join("\n")}`);
        }
        if (rewindConversation) {
            // The turns from this prompt on leave the review pane's list with the conversation (checkpoints are increasing times).
            const from = this.host.session.messages.slice(index).flatMap((m) => (m.role === "user" && m.meta?.checkpoint !== undefined ? [m.meta.checkpoint] : []))[0];
            if (from !== undefined) {
                this.snapshots()?.rewound(from);
                // Where the session's latest work is may be a turn that's gone now.
                this.host.refresh();
            }
            const agent = this.host.agent();
            if (agent) agent.rewind(index);
            else {
                this.host.session.rewind(index);
                resetToolState(this.host.toolState, this.host.session.messages);
                this.host.clearCache();
            }
            const kept = [...(code ? [] : plan.items), ...plan.skipped];
            if (kept.length) this.host.agent()?.addReminder(`The user rewound the conversation to an earlier point (/rewind), but these files weren't restored and still have changes made after that point:\n${kept.map((it) => `- ${rel(it.path)}`).join("\n")}`);
            // What a backend changed wasn't tracked: what wasn't restored is still there.
            if (backends.length && !(code && plan.whole)) this.host.agent()?.addReminder(untrackedChangesNote(backends, restored));
            this.host.rebuild();
        }
        // Only a conversation rewound has less in it: files restored alone leave the context as it was.
        this.host.setState({ filesChanged: this.host.filesChanged(), todos: this.host.toolState.todos.map((x) => ({ ...x })), ...(rewindConversation ? { contextTokens: this.host.contextRewound() } : {}), suggestions: shownSuggestions(this.host.session.suggestions.values()) });
        this.host.recordState();
        this.host.flush();
        // What the rewind took away isn't suggested any more, for the other sessions in its repository either.
        this.host.suggestionsKept();
        // It had a row (there was a prompt to rewind to): the row hears of it even when nothing is left in it.
        this.host.sessionChanged(true);
        return { restored, failed, text: t.text, ...toWire(attached), ...(undo ? { undo } : {}) };
    }

    /** Read state forgotten for files changed under the model: it must read them again before editing them. */
    private forgetReads(paths: string[]) {
        const changed = new Set(paths);
        for (const p of [...this.host.toolState.fileState.keys()]) if (changed.has(canonical(p))) this.host.toolState.fileState.delete(p);
    }

    /** Put the files a rewind restored (`undo`, its result's; without one, the session's last) back as they were before it. */
    async undo(undo?: string): Promise<{ restored: string[]; failed: { path: string; error: string }[] }> {
        this.host.checkCommitting();
        if (this.host.busy()) throw new Error("Wait for the response to finish, or stop it.");
        const last = !undo;
        if (last) undo = lastUndo(this.snapshots());
        if (!undo || !canUndoRestore(this.snapshots(), undo)) throw new Error(last ? "There's no file restore to undo." : "That restore can't be undone any more.");
        this.restoring = true;
        let r: Awaited<ReturnType<typeof undoRestore>>;
        try {
            r = await undoRestore(this.snapshots(), undo, FileHistory.for(this.host.session));
        } finally {
            this.restoring = false;
        }
        const root = canonical(this.host.cwd);
        const restored = r.done.map((p) => displayPath(p, root));
        this.forgetReads(r.done);
        if (restored.length) this.host.agent()?.addReminder(`The user undid a file restore (/rewind): these files are back as they were before it. Read them again before editing them:\n${restored.map((p) => `- ${p}`).join("\n")}`);
        this.host.setState({ filesChanged: this.host.filesChanged() });
        this.host.sessionChanged();
        return { restored, failed: r.failed.map((f) => ({ path: displayPath(f.path, root), error: f.error })) };
    }
}
