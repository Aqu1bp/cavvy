// Prompts typed while a turn runs: kept in order, sent into it (steering) or after it, and put back in the prompt to edit.
import { truncate } from "./ansi";
import { getProvider } from "../providers/registry";
import { saveSessionQueue, loadQueue, type FollowUp, type StoredQueued } from "../agent/queue-store";
import { imagesIn, plainText, type Draft, type Editor } from "./editor";
import type { PromptLine } from "./prompt-line";
import { admitEach } from "../agent/admission";
import type { Admitted, Agent } from "../agent/agent";
import type { AccountHold } from "./account-hold";
import type { Session } from "../agent/session";
import type { TuiTranscript } from "./transcript";

/** What it needs of the app. */
interface PromptQueueHost {
    readonly agent?: Pick<Agent, "queueChanged">;
    readonly editor: Editor;
    fillEditor(q: StoredQueued): void;
    readonly line: PromptLine;
    readonly hold: Pick<AccountHold, "heldForAccount" | "restore">;
    joins(d: Draft): boolean;
    notice(msg: string, level?: "info" | "warn" | "error"): void;
    renderLive(): void;
    readonly session: Session;
    readonly transcript: Pick<TuiTranscript, "flushStream" | "md" | "printUser">;
}

export class PromptQueue {
    constructor(private readonly host: PromptQueueHost) {}

    /** Prompts typed while busy, each with the images behind its placeholders, and whether it steers the turn or waits for its end. */
    queued: QueuedDraft[] = [];

    /** When Esc last found a queued slash command it couldn't take back: the next Esc interrupts. */
    takeBackBlockedAt = 0;

    /** What runs when the turn ends: the first message still waiting. */
    nextQueued(): Draft | undefined {
        return this.queued[0];
    }

    allowTakeBack() {
        this.takeBackBlockedAt = 0;
    }

    add(draft: QueuedDraft) {
        this.queued.push(draft);
    }

    /** The first one, out of the queue. */
    next(): QueuedDraft | undefined {
        return this.queued.shift();
    }

    /** Ahead of what's queued. */
    putFirst(drafts: QueuedDraft[]) {
        this.queued.unshift(...drafts);
    }

    /** All of it (or what `which` picks), out of the queue. */
    take(which: (d: QueuedDraft) => boolean = () => true): QueuedDraft[] {
        const taken = this.queued.filter(which);
        this.queued = this.queued.filter((d) => !taken.includes(d));
        return taken;
    }

    /** Shown, and saved beside the transcript so quitting mid-turn doesn't lose it. */
    queueUpdated() {
        this.host.renderLive();
        if (!this.host.session?.persisted) return;
        const store = (d: QueuedDraft, account?: string): StoredQueued => {
            const images = imagesIn(d.text, d.attachments).map((im) => im.part);
            return { text: plainText(d.text), mode: d.mode, ...(images.length ? { attachments: images } : {}), ...(account ? { account } : {}) };
        };
        // Held for an account, saved as held (#410): reopened, they still wait for one.
        const held = this.host.hold.heldForAccount;
        const mine = [...(held?.drafts.map((d) => store(d, held.provider)) ?? []), ...this.queued.map((d) => store(d))];
        const kept = this.keptQueue?.id === this.host.session.meta.id ? this.keptQueue.items : [];
        const warning = saveSessionQueue(this.host.session, [...mine, ...kept]);
        if (warning) this.host.notice(warning, "warn");
    }

    /** A session's saved messages with files the terminal can't attach: kept in its file for the app. */
    private keptQueue?: { id: string; items: StoredQueued[] };

    /**
     * Messages that were waiting when Cavvy last closed on this session (it quit mid-turn) come
     * back into the prompt, images too, as an interrupt would have handed them back.
     */
    restoreSavedQueue() {
        if (!this.host.session.persisted) return;
        const all = loadQueue(this.host.session.path, this.host.session.meta.id);
        // The terminal attaches images only: one with a file (a PDF) stays saved for the app, rather than lose it.
        const fits = all.filter((q) => !q.attachments?.some((a) => a.type !== "image"));
        const kept = all.filter((q) => !fits.includes(q));
        this.keptQueue = { id: this.host.session.meta.id, items: kept };
        // Held for an account (#410): they stay held, each a message of its own, until one is picked (/account).
        const holding = fits.filter((q) => q.account);
        const saved = fits.filter((q) => !q.account);
        if (holding.length) {
            const provider = holding[0]!.account!;
            this.host.hold.restore(provider, holding.map((q) => this.draftOf(q)));
            const cli = getProvider(provider)?.name ?? provider;
            this.host.notice(`${holding.length === 1 ? "A message waits" : `${holding.length} messages wait`} for an account: the ${cli} account this session used was removed. Pick one with /account to send ${holding.length === 1 ? "it" : "them"}.`, "warn");
        }
        if (!saved.length) {
            if (kept.length) this.host.notice(kept.length === 1 ? "A message with a file that was waiting when Cavvy closed is still saved: open this session in the app to send it." : `${kept.length} messages with files that were waiting when Cavvy closed are still saved: open this session in the app to send them.`);
            return;
        }
        const e = this.host.editor;
        const typed = e.text ? e.capture() : undefined;
        e.set("");
        saved.forEach((q, i) => {
            if (i) e.insert("\n");
            this.host.fillEditor(q);
        });
        if (typed) e.restore([typed]);
        this.queueUpdated();
        const back = saved.length === 1 ? "A message that was waiting when Cavvy closed is back in the prompt." : `${saved.length} messages that were waiting when Cavvy closed are back in the prompt.`;
        this.host.notice(kept.length ? `${back} ${kept.length === 1 ? "One with a file is" : `${kept.length} with files are`} still saved: open this session in the app to send ${kept.length === 1 ? "it" : "them"}.` : back);
        this.host.renderLive();
    }

    /** A saved message as a draft of its own (its images attached), made in the editor, which is left as it was. */
    private draftOf(q: StoredQueued): QueuedDraft {
        const e = this.host.editor;
        const typed = e.text ? e.capture() : undefined;
        e.set("");
        this.host.fillEditor(q);
        const draft = e.capture();
        e.set("");
        if (typed) e.restore([typed]);
        return { ...draft, mode: q.mode };
    }

    // ---- /queue: what's waiting, with send now, reorder and remove

    /** The queue as it is now (oldest first), and what each will do. */
    queueEntries(): { draft: QueuedDraft; text: string; steering: boolean; canSteer: boolean }[] {
        return this.queued.map((d) => ({ draft: d, text: plainText(d.text), steering: d.mode === "steer" && this.host.joins(d), canSteer: this.host.joins(d) }));
    }

    /** "Send now": it steers the running turn instead of waiting for its end. False when it's gone, or can't (images, commands). */
    sendQueuedNow(d: QueuedDraft): "sent" | "gone" | "cant" {
        if (!this.queued.includes(d)) return "gone";
        if (!this.host.joins(d)) return "cant";
        d.mode = "steer";
        this.queueUpdated();
        this.host.agent?.queueChanged?.();
        return "sent";
    }

    /** Move it to position `to` (0 runs next). False when it's gone. */
    moveQueued(d: QueuedDraft, to: number): boolean {
        const i = this.queued.indexOf(d);
        if (i < 0) return false;
        this.queued.splice(i, 1);
        this.queued.splice(Math.max(0, Math.min(this.queued.length, to)), 0, d);
        this.queueUpdated();
        return true;
    }

    /** Out of the queue; with `edit`, back into the prompt (ahead of what's typed). False when it's gone. */
    takeOutQueued(d: QueuedDraft, edit: boolean): boolean {
        if (!this.queued.includes(d)) return false;
        this.queued = this.queued.filter((x) => x !== d);
        if (edit) this.host.editor.restore([d]);
        this.queueUpdated();
        return true;
    }

    /**
     * Queued messages that join the running turn: those sent to steer it, if they
     * can (the host takes text only, so a message with images or a slash command
     * gets a turn of its own). Like a message queued for the turn's end, one of
     * those doesn't hold a steer back: steering is joining the turn now.
     */
    drainQueued(admit?: (text: string) => Promise<Admitted>): string[] | Promise<Admitted[]> {
        const steering = () => this.queued.filter((d) => d.mode === "steer" && this.host.joins(d));
        const take = steering();
        if (!take.length) return [];
        return admit ? this.admitQueued(take, admit, steering) : this.steerWith(take);
    }

    /**
     * Their UserPromptSubmit hooks run while they stay queued: an interrupt meanwhile hands them back to the
     * prompt. One a hook blocks comes back now, to change or drop (the hook's warning says why), unless
     * something new has been typed (then it's in history, ↑); the rest go.
     */
    private async admitQueued(take: QueuedDraft[], admit: (text: string) => Promise<Admitted>, steering: () => QueuedDraft[]): Promise<Admitted[]> {
        const asked = await admitEach(take, (d) => admit(plainText(d.text)));
        if (!asked) return [];
        const { admitted } = asked;
        const back = asked.blocked.filter((d) => this.queued.includes(d));
        if (back.length) {
            this.queued = this.queued.filter((d) => !back.includes(d));
            this.queueUpdated();
            if (this.host.editor.isEmpty && this.host.line.mode === "prompt") this.host.editor.restore(back);
            else {
                for (const d of back) this.host.editor.pushHistory(plainText(d.text), d);
                this.host.notice(`What you've typed since stays; the blocked message is in history (↑).`, "warn");
            }
            this.host.renderLive();
        }
        // One taken back meanwhile (Esc) doesn't go.
        const still = steering();
        const go = take.filter((d) => admitted.has(d) && still.includes(d));
        this.steerWith(go);
        // Each with what its own hooks added (two alike are still two).
        return go.map((d) => admitted.get(d)!);
    }

    private steerWith(take: QueuedDraft[]): string[] {
        if (!take.length) return [];
        this.queued = this.queued.filter((d) => !take.includes(d));
        this.queueUpdated();
        // Steered in while the reply streams (Claude Code takes it at once): what's written so far goes above it.
        if (this.host.transcript.md) this.host.transcript.flushStream();
        const q = take.map((d) => plainText(d.text));
        for (const t of q) this.host.transcript.printUser(t);
        return q;
    }

    /**
     * Steered in, but the CLI never took them (AgentHost.unsteered; Esc withdrew them, maybe after the next run
     * started): back in the prompt, after what's typed, as handed over (words only: a message with images never
     * steers here). Returns `ids`, all handed back.
     */
    unsteered(texts: string[], ids: number[] = []): number[] {
        const back = texts.filter((t) => t.trim()).map((text) => ({ text, attachments: new Map() }));
        if (!back.length) return ids;
        const e = this.host.editor;
        const prefix = this.host.line.mark;
        if (e.text && prefix) e.set(prefix + e.text);
        this.host.line.to("prompt");
        // A command being typed would take them as its arguments: they wait in history (↑) instead.
        const command = isCommand(e.value());
        if (command) for (const d of back) e.pushHistory(d.text, d);
        else e.restore(back, true);
        this.host.notice(`Not taken before the stop, so not sent: back ${command ? "in history (↑)" : "in the prompt"}.`, "info");
        this.host.renderLive();
        return ids;
    }

    /**
     * Esc while busy: the latest queued message comes back to the prompt, one per press. A slash
     * command can't share the prompt with other text (it would take that text as its arguments),
     * so with a draft in the way it stays queued and the next Esc interrupts.
     */
    takeBackQueued() {
        const last = this.queued.at(-1)!;
        const e = this.host.editor;
        const prefix = this.host.line.mark;
        const draft = e.text ? prefix + e.text : "";
        // A long paste shows as a placeholder; what it holds decides whether the draft is a command.
        if (draft && (isCommand(plainText(last.text)) || isCommand(prefix + e.value()))) {
            this.takeBackBlockedAt = Date.now();
            this.host.line.say("Clear the prompt to take back the queued command · Esc again to interrupt", 3000);
            return this.host.renderLive();
        }
        this.queued.pop();
        this.queueUpdated();
        const cursor = e.cursor;
        if (draft && prefix) e.set(draft);
        // The queued message's images come back with it, ahead of the draft; the cursor stays where it was in the draft.
        e.restore([last]);
        if (draft) e.cursor = last.text.length + 1 + prefix.length + cursor;
        this.host.line.to("prompt");
        const left = this.queued.length;
        this.host.line.say(`Queued message moved back to the prompt · Esc again ${left ? `for the next (${left} more)` : "to interrupt"}`, 3000);
        this.host.renderLive();
    }

    /**
     * After an interrupt, unsent messages go back to the prompt, ahead of anything being typed,
     * instead of running. A slash command can't share the prompt (it would take the rest as its
     * arguments), so unless it's all there is, it goes to the history (↑) instead.
     */
    returnQueued() {
        if (!this.queued.length) return;
        const prefix = this.host.line.mark;
        const e = this.host.editor;
        if (e.text && prefix) e.set(prefix + e.text);
        // The queue owns its images, so they come back whatever the editor's undo history has dropped.
        const queued = this.queued;
        this.queued = [];
        this.queueUpdated();
        this.host.line.to("prompt");
        // Each draft in full (paste placeholders expanded) decides whether it's a command; the prompt
        // keeps showing what's in it as it was (a long paste stays a placeholder) unless it's one.
        const draft = e.text ? e.capture() : undefined;
        const all = [...queued, ...(draft ? [draft] : [])];
        const commands = all.length > 1 ? all.filter((d) => isCommand(plainText(d.text))) : [];
        if (!commands.length) e.restore(queued);
        else {
            for (const c of commands) e.pushHistory(plainText(c.text), c);
            if (draft && commands.includes(draft)) e.set("");
            e.restore(queued.filter((d) => !commands.includes(d)));
            const names = commands.map((c) => truncate(plainText(c.text).replace(/\s+/g, " "), 40));
            this.host.notice(`Not run: ${names.join(", ")}. ↑ brings ${commands.length === 1 ? "it" : "them"} back.`, "warn");
        }
        this.host.renderLive();
    }
}

/** A message typed while working: the images behind it, and whether it steers the turn or waits for its end. */
export interface QueuedDraft extends Draft {
    mode: FollowUp;
}

export const otherFollowUp = (m: FollowUp): FollowUp => (m === "steer" ? "queue" : "steer");

/** One the running turn can take: not a command (it runs after), and without images (they get a turn of their own). */
export function steers(d: Draft): boolean {
    return !isCommand(plainText(d.text)) && !imagesIn(d.text, d.attachments).length;
}

/** A slash command, as submitting reads it (`//` is plain text). */
export function isCommand(text: string): boolean {
    return text.startsWith("/") && !text.startsWith("//");
}
