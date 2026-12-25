// The messages that reach an agent CLI's turn while it works: the user's steers and the events that join it, kept in the
// history as they go in, and taken back or sent again when the turn ends before the CLI reads them.
import { redact } from "../util/redact";
import type { TurnCapture } from "./turn-record";
import type { TurnSnapshots } from "./turn-snapshots";
import { forBackend, readsPdf } from "../providers/files";
import { redactMessage } from "./session-lines";
import { peerKey, joinSteered, reminder, promptTextOf, type PeerNote } from "./turn-notes";
import { liveDebug } from "../backends/live/debug";
import type { Wake } from "./wakes";
import type { BackendResult, SteerMessage, TurnSink } from "../backends/types";
import { textOf, type AttachedPart, type ImagePart, type Message, type PdfPart, type UserContent, type ModelInfo } from "../providers/types";
import type { AgentEvent, AgentOptions, SteerTransaction } from "./agent";
import type { AskedNotes } from "./asked-notes";
import type { AgentHooks } from "./agent-hooks";
import type { Session } from "./session";
import type { ToolState } from "../tools/types";
import type { SubAgents } from "./sub-agents";

/** What it needs of the agent. */
export interface TurnMessagesHost {
    readonly asked: Pick<AskedNotes, "holdingAsked">;
    checkpoint(prompt: string, snapshotOnly?: boolean, record?: (checkpoint: number | undefined) => void): Promise<number | undefined>;
    readonly cutOff: boolean;
    drainSteering(signal: AbortSignal, record?: () => void, live?: () => boolean, defer?: boolean, id?: number): Promise<{ texts: string[]; context: string[]; attachments: AttachedPart[]; transaction?: SteerTransaction }>;
    emit(e: AgentEvent): void;
    readonly hooks: Pick<AgentHooks, "promptHooks">;
    readonly model: ModelInfo;
    readonly o: Pick<AgentOptions, "host" | "isSubagent" | "trusted">;
    onQueued(listener: () => void): () => void;
    readonly session: Pick<Session, "messages" | "push" | "reportsStored" | "withdraw">;
    readonly state: Pick<ToolState, "fileHistory" | "wakes">;
    nextSteerId(): number;
    readonly subagents: Pick<SubAgents, "delegations" | "tasks">;
    takeWakes(save: boolean): { text: string; wakes: Wake[]; peers?: PeerNote[] } | undefined;
    readonly turnSnapshots?: Pick<TurnSnapshots, "beginWith" | "prepare">;
}

type Progress = Parameters<TurnSink["drainQueued"]>[0];
type Live = Parameters<TurnSink["drainQueued"]>[1];

/** A message its turn ended before taking, for the next prompt. */
export interface UndeliveredNote {
    text: string;
    resends: string[];
    images: ImagePart[];
    documents: PdfPart[];
}

/** The turn they go into. */
export interface TurnTaking {
    signal: AbortSignal;
    /** It's over, or another began. */
    over(): boolean;
    /** The agent's run is over, for good. */
    runOver(): boolean;
    /** Keeps what the CLI said so far, before what joins it. */
    record(said: BackendResult): void;
}

export class TurnMessages {
    /** What drainQueued handed over that came from wakes, not the user. */
    private readonly wakeTexts = new Set<string>();
    /** The wakes in each (by its SteerMessage id), and the reminder stored for them: a batch with messages from other sessions the backend never read is taken back. */
    private readonly wokeBy = new Map<number, { wakes: Wake[]; message: Message }>();
    /** The user's messages the CLI has and its model hasn't read yet (TurnSink.steered). */
    private readonly unread = new Set<SteerMessage>();
    /** What drainQueued handed over from the user, to the words they typed (what hooks added follows). */
    private readonly typed = new Map<string, string>();
    /** The user's messages as stored, by their SteerMessage.id (two with the same words are two), with what the host handed over for each. */
    private readonly stored = new Map<number, { id: number; message: Message; texts: string[]; attachments: AttachedPart[] }>();

    /** `notes`: where what its turn ended before taking goes, for the next prompt. */
    constructor(private readonly host: TurnMessagesHost, private readonly turn: TurnTaking, private readonly notes: UndeliveredNote[]) {}

    /** The CLI's way to them. */
    sink(): Pick<TurnSink, "onQueued" | "steered" | "steersRead" | "undelivered" | "fromWake" | "requestOf" | "drainQueued" | "drainWaiting"> {
        return {
            onQueued: (listener) => this.host.onQueued(listener),
            steered: (messages) => this.steered(messages),
            steersRead: (messages) => {
                for (const m of messages) this.unread.delete(m);
                if (!this.unread.size && !this.turn.over()) this.host.subagents.delegations?.messagesRead();
            },
            // Messages with attachments never get here: they go only once the backend has them (SteerMessage.settle).
            undelivered: (messages) => this.undelivered(messages),
            fromWake: (text) => this.wakeTexts.has(text),
            requestOf: (text) => this.typed.get(text),
            // A message taken here goes where the host was told, or is about to be: nothing asked is written in between.
            drainQueued: (progress, live) => this.host.asked.holdingAsked(() => this.drainQueued(progress, live)),
            drainWaiting: (progress, live) => this.host.asked.holdingAsked(() => this.drainWaiting(progress, live)),
        };
    }

    /**
     * The CLI has these. The user's end the calls that wait on a task, so the CLI goes on to its next request, which has them. Not before
     * the CLI has them: Claude Code, given the call's result 15 ms ahead of the message, answered without it. Nor does a
     * call wait that comes before its model has read them (asked for in the response being written as they came).
     */
    private steered(messages: SteerMessage[]) {
        const mine = messages.filter((m) => m.id === undefined || !this.wokeBy.has(m.id));
        // Not once its turn is over: a late answer isn't about what waits by then.
        if (this.host.o.isSubagent || !mine.length || this.turn.over()) return;
        this.host.subagents.tasks().endWaits();
        for (const m of mine) this.unread.add(m);
    }

    /** Its turn ended before taking these. */
    private undelivered(messages: SteerMessage[]) {
        // The user's that were stored go back to them (AgentHost.unsteered), out of the history: never said.
        let mine = this.host.o.host.unsteered ? messages.filter((m) => m.id !== undefined && this.stored.has(m.id)) : [];
        // Not once its run is over: what was stored since (the next prompt) would be after a hole. A backend
        // decides before its run ends (claude-live: withdrawing); one that didn't gets the note.
        if (mine.length && (this.turn.runOver() || this.turn.over())) {
            liveDebug("agent", "steer handed back after its run: sent again in a note instead", { count: mine.length });
            mine = [];
        }
        const back = mine.length ? this.unsteer(mine.map((m) => this.stored.get(m.id!)!)) : new Set<number>();
        for (const id of back) this.stored.delete(id);
        messages = messages.filter((m) => m.id === undefined || !back.has(m.id));
        // A batch with messages from other sessions, or a task's report, it never read: taken out of the history (when nothing was said after
        // it), shown as joined no longer, and back first in line, events and all, for the turn that comes next or one
        // of their own. One that can't be taken out stays, and goes in the note with the next prompt, as events do.
        const withdrawn = new Set<SteerMessage>();
        for (const m of messages) {
            // By its id; by its words where a backend handed it back without one.
            const key = m.id !== undefined && this.wokeBy.has(m.id) ? m.id : [...this.wokeBy].find(([, b]) => textOf(b.message) === m.text)?.[0];
            const batch = key === undefined ? undefined : this.wokeBy.get(key);
            if (!batch?.wakes.some((w) => w.from || w.saved)) continue;
            const i = this.host.session.messages.indexOf(batch.message);
            const said = (x: Message) => x.role === "user" && ["prompt", "command", "wake"].includes(x.meta?.kind ?? "prompt");
            if (i < 0 || this.host.session.messages.some((x, j) => j > i && said(x))) continue;
            this.host.session.withdraw(i);
            for (const w of batch.wakes) if (w.from) this.host.emit({ type: "peer_withdrawn", key: peerKey(w) });
            this.host.state.wakes?.putBack(batch.wakes);
            this.wokeBy.delete(key!);
            withdrawn.add(m);
        }
        messages = messages.filter((m) => !withdrawn.has(m));
        const news = messages.filter((m) => this.wakeTexts.has(m.text)).map((m) => m.text);
        const said = messages.filter((m) => !this.wakeTexts.has(m.text) && m.text).map((m) => m.text);
        // With the words they were stored with: a catch-up that has those leaves the note out (missedPrompt).
        // Their images and PDFs too (a prompt's, kept by the backend): the note has them, and the prompt that carries it sends them.
        const images = messages.filter((m) => !this.wakeTexts.has(m.text)).flatMap((m) => m.images);
        const documents = messages.filter((m) => !this.wakeTexts.has(m.text)).flatMap((m) => m.documents);
        if (said.length || images.length || documents.length) this.notes.push({ text: `The user sent this while you were working, but your turn ended before it reached you:\n${said.join("\n\n") || `(the ${images.length ? "images" : "files"} with this note)`}`, resends: said.map((t) => this.typed.get(t) ?? t), images, documents });
        if (news.length) this.notes.push({ text: `This arrived while you were working, but your turn ended before it reached you:\n${news.join("\n\n")}`, resends: news, images: [], documents: [] });
    }

    /** What the user queued to steer with, and events that came, for the CLI to take in now. */
    private async drainQueued(progress?: Progress, live?: Live): Promise<SteerMessage[]> {
        if (this.host.cutOff) return [];
        // What the backend said before them goes first: the host places their turn after it.
        let recorded = false;
        const record = () => {
            if (recorded || !progress) return;
            recorded = true;
            this.turn.record(progress());
        };
        // Its id before the host hands any over: the host keeps by it what it handed over (AgentHost.unsteered).
        const id = this.host.nextSteerId();
        const steer = await this.host.drainSteering(this.turn.signal, record, live, true, id);
        const queued = steer.texts;
        // Events a watch raised join the running turn as the user's messages do (Codex steers with them at once).
        // Its line is kept with the backend's turn, among the steps the GUI logs (Runtime.syncTurn).
        const woke = this.host.takeWakes(false);
        if (!queued.length && !woke) return [];
        const display = joinSteered(queued, "\n");
        const content: UserContent[] = [{ type: "text", text: joinSteered(queued, "\n\n") }, ...steer.attachments, ...steer.context.map(reminder)];
        /** Its place in the session, after what the backend said before it, as the prompt it is. */
        const store = (id: number) => this.host.checkpoint(display, false, (checkpoint) => void this.stored.set(id, { id, message: this.host.session.push({ role: "user", content, meta: { kind: "prompt", display, checkpoint, steered: true } }), texts: queued, attachments: steer.attachments }));
        const out: SteerMessage[] = [];
        const t = steer.transaction;
        if (queued.length) {
            // As it's stored (redacted), with what hooks add after it, apart, as a prompt sent on its own is
            // (forBackend); its images and PDFs (for a backend that reads them) apart too, the rest of what's
            // attached as text. The stored text, so the request stays a prefix of what the backend gets.
            const sent = redactMessage({ role: "user", content }).content as UserContent[];
            const { text, images, documents } = forBackend(sent, readsPdf(this.host.model));
            const first = sent[0];
            this.typed.set(text, first?.type === "text" ? first.text : joinSteered(queued, "\n\n"));
            if (t) {
                // With attachments: the host's until the backend has it (settle). Then it's recorded, after
                // what the backend said before it; if it never goes, it stays queued, attachments and all.
                let settled = false;
                const settle = async (sentIt: boolean) => {
                    if (settled) return;
                    settled = true;
                    if (!sentIt || this.host.cutOff) return t.refused();
                    await this.host.asked.holdingAsked(async () => {
                        if (!t.accepted()) return;
                        record();
                        await store(id);
                    });
                };
                out.push({ id, text, images, documents, settle });
            } else {
                record();
                await store(id);
                out.push({ id, text, images, documents });
            }
        } else record();
        if (woke) {
            // Not a prompt: no checkpoint, and the auto-mode reviewer doesn't read it as the user's request.
            if (t) record();
            const m = this.host.session.push({ role: "user", content: [reminder(woke.text)], meta: { kind: "reminder", ...(woke.peers ? { peers: woke.peers } : {}) } });
            this.host.session.reportsStored();
            const text = textOf(m);
            this.wakeTexts.add(text);
            const wid = this.host.nextSteerId();
            this.wokeBy.set(wid, { wakes: woke.wakes, message: m });
            out.push({ id: wid, text, images: [], documents: [] });
        }
        if (this.host.cutOff) {
            t?.refused();
            return [];
        }
        return out;
    }

    /** The next message that waited for the turn's end, for a CLI that goes on to it in the same turn. */
    private async drainWaiting(progress?: Progress, live?: Live): ReturnType<NonNullable<TurnSink["drainWaiting"]>> {
        if (this.host.cutOff || !this.host.o.host.drainWaiting) return undefined;
        let context: string | undefined;
        let start: TurnCapture | undefined;
        let taken: { parts: UserContent[]; display: string } | undefined;
        // One its hooks block doesn't go; the next does, in order and through its own hooks.
        for (let blocked = true; blocked && !taken; ) {
            blocked = false;
            taken = await this.host.o.host.drainWaiting({
                record: () => {
                    if (progress) this.turn.record(progress());
                },
                // Its hooks, as for a prompt sent on its own (runInner): one can block it. Then what its
                // start snapshot will be, taken before it goes but used only once it does: a stop
                // meanwhile leaves the open turn's snapshot as it was.
                admit: async (parts) => {
                    const h = await this.host.hooks.promptHooks(promptTextOf(parts), this.turn.signal);
                    context = h.context;
                    if (h.blocked) {
                        blocked = true;
                        return "blocked";
                    }
                    const stopped = () => this.host.cutOff || this.turn.signal.aborted || live?.() === false;
                    if (stopped()) return "stopped";
                    start = !this.host.o.isSubagent && this.host.o.trusted?.() ? await this.host.turnSnapshots?.prepare() : undefined;
                    return stopped() ? "stopped" : "go";
                },
            });
            if (this.host.cutOff || this.turn.signal.aborted) blocked = false;
        }
        if (!taken) return undefined;
        // Stored as a prompt sent then would be, with what a hook adds after it. Nothing is awaited from
        // "go" to here, nor from here to the backend sending it: an interrupt can't fall in between.
        const history = this.host.o.isSubagent ? undefined : this.host.state.fileHistory;
        const checkpoint = history?.begin();
        const content = this.host.session.push({ role: "user", content: [...taken.parts, ...(context ? [reminder(context)] : [])], meta: { kind: "prompt", display: taken.display, checkpoint } }).content;
        // Its turn's snapshot starts from what was captured before it went (above); snapshots run in
        // order, so the turn's end waits for it.
        if (checkpoint !== undefined && start) void this.host.turnSnapshots?.beginWith(checkpoint, redact(taken.display), start).catch(() => undefined);
        const prompt = forBackend(content, readsPdf(this.host.model));
        // The user's own words, for the skills they name ($name), as for a turn's prompt (runBackendTurn).
        const first = content[0]?.type === "text" && prompt.text.startsWith(content[0].text) ? content[0].text : undefined;
        return { ...prompt, ...(first !== undefined ? { request: first, requestAfter: prompt.text.slice(first.length) } : {}) };
    }

    /**
     * The user's messages a backend never took: those the host hands back (AgentHost.unsteered) leave the history,
     * the latest first. Only one with no prompt or steer kept after it (what's after would move under the places the
     * host keeps); the rest go with the next prompt, in a note.
     */
    private unsteer(taken: { id: number; message: Message; texts: string[]; attachments: AttachedPart[] }[]): Set<number> {
        const msgs = this.host.session.messages;
        const at = (t: { message: Message }) => msgs.indexOf(t.message);
        const said = (m: Message) => m.role === "user" && ["prompt", "command", "wake"].includes(m.meta?.kind ?? "prompt");
        /** Out with those going (`going`): nothing said after it stays. */
        const last = (i: number, going: Set<number>) => i >= 0 && !msgs.some((m, j) => j > i && said(m) && !going.has(j));
        const going = new Set<number>();
        const can = [...taken].sort((a, b) => at(b) - at(a)).filter((t) => last(at(t), going) && going.add(at(t)));
        // To the host in the order they were sent.
        const back = new Set(can.length ? this.host.o.host.unsteered!([...can].reverse().map(({ id, texts, attachments }) => ({ id, texts, attachments }))) : []);
        const out = new Set<number>();
        for (const t of can) {
            const i = at(t);
            if (!back.has(t.id) || !last(i, new Set())) continue;
            this.host.session.withdraw(i);
            out.add(t.id);
        }
        return out;
    }
}
