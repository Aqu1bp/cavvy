// Messages that join a running turn: taken out of the queue for it, their turns, and back again when it never took them.
import { admitEach } from "../agent/admission";
import type { RunningTurn } from "./running-turn";
import type { Admitted, Admission, Agent } from "../agent/agent";
import { toolCallsOf, type AttachedPart, type UserContent, type ModelInfo } from "../providers/types";
import type { Turn, NoticeData } from "./protocol/timeline";
import { attachedPrompt } from "./attachments";
import { isCommand, type Queued, type MessageQueue } from "./message-queue";
import { getProvider } from "../providers/registry";
import type { SessionOp } from "./protocol/session";
import type { TurnRecords } from "./turn-records";
import type { Sending } from "./sending";
import type { Session } from "../agent/session";
import type { TurnStream } from "./turn-stream";
import type { Transcript } from "./transcript";
import type { SessionView } from "./timeline";

/** What goes beside a message, from several places. */
const joined = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("\n\n") || undefined;

/** What it needs of the runtime. */
interface SteeredMessagesHost {
    readonly abort?: Pick<AbortController, "signal">;
    activity(label: string, detail?: string): void;
    readonly agent?: Pick<Agent, "model" | "queueChanged">;
    attachmentWarnings(attachments: readonly AttachedPart[], say: (text: string, level: "info" | "warn") => void): void;
    changed(): void;
    readonly closed: boolean;
    draft(text: string, attachments: AttachedPart[], after?: boolean): void;
    latestCheckpoint(): number | undefined;
    readonly model?: Pick<ModelInfo, "provider">;
    notice(text: string, level?: "info" | "warn" | "error", data?: NoticeData): void;
    op(o: SessionOp, sent?: SessionOp): void;
    preparePrompt(text: string, opts: { kind?: "prompt" | "command" | "wake"; attachments?: AttachedPart[]; mentionsIn?: string }, signal: AbortSignal, say?: (text: string, level: "info" | "warn") => void): Promise<UserContent[]>;
    readonly queue: Pick<MessageQueue, "items" | "reinsert" | "remove">;
    readonly records: Pick<TurnRecords, "backendTurn" | "end" | "forgetSteps" | "noteBackend" | "resume" | "start" | "syncTurnAll">;
    readonly running: Pick<RunningTurn, "goesBackTo" | "goesOnAs" | "id">;
    readonly sending: Pick<Sending, "afterStop" | "leave" | "leaves">;
    readonly session: Pick<Session, "lastMessage" | "messageCount">;
    snapshotId(): number | undefined;
    readonly stream: Pick<TurnStream, "closeOpen" | "moveBlocks" | "replyGoesOn" | "replyStreaming">;
    taggedTasks(text: string, steered?: boolean): { title: string; text: string; }[];
    readonly transcript: Pick<Transcript, "currentSegment" | "newId">;
    readonly view: Pick<SessionView, "agents" | "state" | "turns">;
    waits(q: Queued): string | undefined;
    worked(at: number): void;
}

export class SteeredMessages {
    constructor(private readonly host: SteeredMessagesHost) {}

    /**
     * The turn each steer of the run started and the messages it was, by the agent's id for it (drainQueued): one the
     * CLI never took comes back (unsteered) before the run is over (a backend decides first). Let go with the run.
     */
    private steeredTurns = new Map<number, { turnId: string; messages: Queued[] }>();

    runEnded() {
        this.steeredTurns.clear();
    }

    /** `id`: what the agent knows the steer they make by (AgentHost.unsteered). */
    drainQueued(record?: () => void, admit?: (text: string, attachments?: readonly AttachedPart[]) => Promise<Admitted>, id?: number): (string | Admitted)[] | Promise<Admitted[]> {
        // Messages to steer with; queued ones, held ones, commands, and those with images or files where the turn can't take them wait for their own turn.
        const steering = () => this.host.queue.items.filter((q) => q.mode === "steer" && !q.held && !q.sending && !this.host.waits(q));
        // An API model's request takes them all at once, attachments too.
        const provider = this.host.agent?.model.provider ?? this.host.model?.provider ?? "";
        if (getProvider(provider)?.kind !== "agent") {
            const take = steering();
            if (!take.length) return [];
            return admit ? this.admitQueued(take, admit, steering, record, id) : this.steerWith(take, record, id);
        }
        // An agent CLI's, in the queue's order: those with only words as they always have, up to one with attachments,
        // which goes alone once they've gone. Nothing passes one on its way (Queued.sending).
        const inOrder = () => {
            const out: Queued[] = [];
            for (const q of this.host.queue.items) {
                if (q.sending) break;
                if (q.mode !== "steer" || q.held || this.host.waits(q)) continue;
                if (q.attachments?.length) return out.length ? out : [q];
                out.push(q);
            }
            return out;
        };
        const take = inOrder();
        if (!take.length) return [];
        if (take[0]!.attachments?.length) return this.steerAttached(take[0]!, record, admit, id);
        return admit ? this.admitQueued(take, admit, inOrder, record, id) : this.steerWith(take, record, id);
    }

    /**
     * One with attachments steers alone, and only once what runs the turn has it (Admitted.transaction): until
     * then it stays in the queue (on disk too), marked as on its way so no other drain takes it. Taken out of the
     * queue and recorded when it's accepted; left there, attachments and all, if it's refused (Codex refused its
     * turn/steer, or the turn ended or stopped first), to go as a prompt of its own after the run (or back to the
     * composer, after an interrupt). Its hooks run first, as the others' do.
     */
    private async steerAttached(q: Queued, record?: () => void, admit?: (text: string, attachments?: readonly AttachedPart[]) => Promise<Admitted>, id?: number): Promise<Admitted[]> {
        q.sending = true;
        // Its hooks run once: a second try (refused the first time) goes on what they said then.
        const a: Admitted = q.admitted ? { text: q.text, admission: "go", ...q.admitted } : admit ? await admit(q.text, q.attachments) : { text: q.text, admission: "go" };
        if (admit && a.admission === "go") q.admitted = a.context ? { context: a.context } : {};
        if (a.admission !== "go" || !this.host.queue.items.includes(q) || q.held) {
            q.sending = undefined;
            // One a hook blocked goes back to the composer, to change or drop (the hook's warning says why).
            if (a.admission === "blocked" && this.host.queue.items.includes(q)) {
                this.host.queue.remove([q]);
                this.host.draft(q.text, q.attachments ?? []);
            }
            return [];
        }
        const tasks = this.host.taggedTasks(q.text, true).map((t) => t.text);
        let open = true;
        const transaction = {
            accepted: () => {
                if (!open) return false;
                open = false;
                q.sending = undefined;
                // The session is being let go of: it stays queued (on disk), to go once it's reopened.
                if (this.host.closed) return false;
                this.steerWith([q], record, id);
                // What waited behind it can go now.
                if (this.host.queue.items.some((x) => x.mode === "steer" && !x.held && !this.host.waits(x))) queueMicrotask(() => this.host.agent?.queueChanged());
                return true;
            },
            refused: () => {
                open = false;
                q.sending = undefined;
            },
        };
        return [{ ...a, context: joined(a.context, ...tasks), attachments: q.attachments, transaction }];
    }

    /**
     * Their UserPromptSubmit hooks run while they stay in the queue (on disk too): an interrupt meanwhile hands
     * them back to the composer. One a hook blocks goes back to the composer now, to change or drop (the hook's
     * warning says why); the rest go.
     */
    private async admitQueued(take: Queued[], admit: (text: string, attachments?: readonly AttachedPart[]) => Promise<Admitted>, steering: () => Queued[], record?: () => void, id?: number): Promise<Admitted[]> {
        // With what's attached: its hooks read a long paste as what the user wrote, as a prompt's do.
        const asked = await admitEach(take, (q) => admit(q.text, q.attachments));
        if (!asked) return [];
        const { admitted } = asked;
        const back = asked.blocked.filter((q) => this.host.queue.items.includes(q));
        if (back.length) {
            this.host.queue.remove(back);
            this.host.draft(back.map((q) => q.text).join("\n\n"), back.flatMap((q) => q.attachments ?? []));
        }
        // One the user took out or held meanwhile doesn't go.
        const still = steering();
        const go = take.filter((q) => admitted.has(q) && still.includes(q));
        // Each with what its own hooks added (two alike are still two), and what's attached to it.
        return this.steerWith(go, record, id).map((d, i) => {
            const a = admitted.get(go[i]!)!;
            return typeof d === "string" ? a : { ...a, ...d, context: joined(a.context, d.context) };
        });
    }

    /** Taken out of the queue to steer with: each one's text, or with what's attached, the text and that (its hooks ran already, or there are none). */
    private steerWith(take: Queued[], record?: () => void, id?: number): (string | Admitted)[] {
        if (!take.length) return [];
        this.host.queue.remove(take);
        const attachments = take.flatMap((q) => q.attachments ?? []);
        // What the agent CLI said before them goes first, so their prompt's place in the session is where it lands.
        // An ACP one files its reply so far as a whole one to do that: the reply itself goes on.
        if (record) this.host.stream.replyGoesOn(record);
        const turn = this.drainedTurn(take.map((q) => q.text).filter((t) => t.trim()).join("\n\n"), attachments);
        if (id !== undefined) this.steeredTurns.set(id, { turnId: turn.id, messages: take });
        // Prepared as a sent prompt's are: the user hears what the model may not take (said in their turn).
        this.host.attachmentWarnings(attachments, (text, level) => this.host.notice(text, level));
        const tagged = take.map((q) => this.host.taggedTasks(q.text, true));
        if (tagged.some((t) => t.length)) this.host.notice(`Attached ${tagged.flat().map((t) => `“${t.title}”`).join(", ")}`, "info");
        // An agent CLI's turn: one with attachments that waited for these (it goes alone, after them) can go next.
        if (getProvider(this.host.agent?.model.provider ?? this.host.model?.provider ?? "")?.kind === "agent" && this.host.queue.items.some((q) => q.attachments?.length && q.mode === "steer" && !q.held && !q.sending && !this.host.waits(q))) queueMicrotask(() => this.host.agent?.queueChanged());
        return take.map((q, i) => {
            const context = tagged[i]!.map((t) => t.text).join("\n\n");
            return q.attachments?.length || context ? { text: q.text, admission: "go" as const, ...(q.attachments?.length ? { attachments: q.attachments } : {}), ...(context ? { context } : {}) } : q.text;
        });
    }

    /**
     * The agent CLI is between its turns, waiting only on its background work (Claude Code's): nothing is
     * mid-step, so the first queued message goes now as a prompt of its own, whatever its mode, with what's
     * attached. Commands and `!commands` wait: the server runs them (a custom command expands, /compact
     * compacts), and only once the run is over. Held ones wait for the user.
     */
    async drainWaiting(steps: { record(): void; admit(parts: UserContent[], display: string): Promise<Admission> }): Promise<{ parts: UserContent[]; display: string } | undefined> {
        const q = this.host.queue.items.find((x) => !x.held && !x.sending && !isCommand(x));
        if (!q) return undefined;
        // It stays in the queue (on disk too) while it's prepared and its hooks run: an interrupt meanwhile
        // hands it back to the composer as it is, attachments and place included.
        const signal = this.host.abort?.signal ?? new AbortController().signal;
        // Prepared as a sent prompt is (startTurn); what it uses and attaches is said in its turn, once it has one.
        const said: [string, "info" | "warn"][] = [];
        const parts = await this.host.preparePrompt(q.text, { attachments: q.attachments }, signal, (text, level) => void said.push([text, level]));
        const admitted = signal.aborted ? "stopped" : await steps.admit(parts, q.text);
        if (admitted === "stopped" || signal.aborted) return undefined;
        // The user took it out or held it meanwhile: it doesn't go, and the next one is tried, through its own hooks.
        if (q.held || !this.host.queue.items.includes(q)) return this.drainWaiting(steps);
        this.host.queue.remove([q]);
        // A hook blocked it (the hook's warning says so): the turn that's waiting stays the one its output goes to.
        if (admitted === "blocked") return undefined;
        // What the CLI said before it goes first, so the prompt's place in the session is where it lands.
        steps.record();
        const turn = this.drainedTurn(q.text, q.attachments, true);
        const images = parts.filter((p): p is AttachedPart => p.type === "image");
        if (images.length) this.host.op({ op: "turn.patch", turnId: turn.id, patch: { prompt: { ...turn.prompt!, ...attachedPrompt(images) } } });
        for (const [text, level] of said) this.host.notice(text, level);
        return { parts, display: q.text };
    }

    /**
     * Drained messages start a turn in the UI: the open one ends, and this one shows `text` as its prompt,
     * with what's attached. `own`: a prompt of its own whatever came before it (never with tool results).
     */
    private drainedTurn(text: string, attachments?: AttachedPart[], own = false): Turn {
        // After tool calls they ride along with the results; otherwise they're a prompt of their own.
        const last = this.host.session.lastMessage;
        const steering = !own && last?.role === "assistant" && toolCallsOf(last).length > 0;
        this.host.stream.closeOpen();
        const prev = this.host.running.id;
        if (prev) {
            const end = Date.now();
            this.host.op({ op: "turn.patch", turnId: prev, patch: { status: "done", endedAt: end, snapshotId: this.host.snapshotId() } });
            this.host.records.end(end, "done");
            this.host.records.syncTurnAll(prev);
            this.host.records.forgetSteps(prev);
        }
        const latest = this.host.latestCheckpoint();
        const turn: Turn = { id: this.host.transcript.newId(), prompt: { text, ...attachedPrompt(attachments), ...(steering ? {} : { index: this.host.session.messageCount }), ...(own ? {} : { steered: true }) }, blocks: [], status: "running", startedAt: Date.now(), pos: { seg: this.host.transcript.currentSegment, index: this.host.session.messageCount } };
        this.host.op({ op: "turn", turn });
        if (prev && this.host.records.backendTurn(prev)) this.host.records.noteBackend(turn.id);
        // After a finished answer it's a turn of its own: the one before can be forked now. (Claude Code and Codex take
        // it in the middle of theirs, before its answer is recorded: that one's still running.)
        this.host.running.goesOnAs(turn.id, latest, !steering && last?.role === "assistant" ? this.host.session.messageCount : undefined);
        // Nothing is being written in the new turn: a reply's "Writing" would leave it blank.
        if (!this.host.stream.replyStreaming && this.host.view.state.activity?.label === "Writing") this.host.activity("Working");
        // Where it starts: its own prompt, or the tool results it rides along with.
        this.host.records.start(this.host.session.messageCount, turn.startedAt!);
        this.host.worked(turn.startedAt!);
        this.host.changed();
        return turn;
    }

    /**
     * Messages steered in that the agent CLI never took (AgentHost.unsteered; Esc withdrew them): their turns go, what
     * streamed under them back to the turn before (which ends as they did), and they go back to the composer, as
     * sent, after what's typed there; or to their place in the queue, when the CLI sends what waits after a stop (afterStop).
     * Those it hands back, by id: only those whose turns it still has.
     */
    unsteered(steers: { id: number; texts: string[]; attachments: AttachedPart[] }[]): number[] {
        if (this.host.closed) return [];
        const back = new Set<number>();
        const again: Queued[] = [];
        const waits = this.host.sending.afterStop(this.host.abort?.signal) !== undefined;
        for (const { id } of [...steers].reverse()) {
            const steered = this.steeredTurns.get(id);
            this.steeredTurns.delete(id);
            const at = this.host.view.turns.findIndex((t) => t.id === steered?.turnId);
            const turn = this.host.view.turns[at];
            const prev = this.host.view.turns.slice(0, Math.max(at, 0)).findLast((t) => !this.host.sending.leaves(t.id));
            if (!turn) continue;
            back.add(id);
            again.push(...steered!.messages);
            if (prev) {
                for (const b of [...turn.blocks]) {
                    if (waits) this.host.op({ op: "block.remove", turnId: turn.id, blockId: b.id });
                    this.host.op({ op: "block", turnId: prev.id, block: b });
                }
                this.host.stream.moveBlocks(turn.id, prev.id);
                for (const a of this.host.view.agents) if (a.turnId === turn.id) this.host.op({ op: "agent.patch", id: a.id, patch: { turnId: prev.id } });
                this.host.op({ op: "turn.patch", turnId: prev.id, patch: { status: turn.status, endedAt: turn.endedAt } });
            }
            // It stays in sight until the message it goes on as takes its place, or it's back in the message box (runQueued).
            if (waits) this.host.sending.leave(turn.id);
            else this.host.op({ op: "turn.remove", turnId: turn.id });
            const rec = prev?.pos && prev.startedAt !== undefined ? { seg: prev.pos.seg, index: prev.pos.index, at: prev.startedAt } : undefined;
            if (this.host.running.id === turn.id) {
                this.host.running.goesBackTo(prev?.id);
                this.host.records.resume(rec);
            }
        }
        const given = steers.filter((s) => back.has(s.id));
        if (given.length && waits) {
            this.host.queue.reinsert(again);
        } else if (given.length) this.host.draft(given.flatMap((s) => s.texts).filter((t) => t.trim()).join("\n\n"), given.flatMap((s) => s.attachments), true);
        return given.map((s) => s.id);
    }
}
