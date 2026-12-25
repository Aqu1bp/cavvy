// Messages waiting for this session, in the order the user put them.
import { slashCommand } from "../agent/custom-commands";
import { baseCli } from "../backends/defs";
import { loadQueue, saveSessionQueue, type FollowUp } from "../agent/queue-store";
import { removedAccount, removedAccountNote } from "../providers/accounts";
import { getProvider } from "../providers/registry";
import type { AttachedPart } from "../providers/types";
import { RpcError } from "../util/rpc-error";
import { attachedLabel } from "./attachments";
import type { QueuedMode, SessionState } from "./protocol";

export interface Queued {
    id: number;
    text: string;
    attachments?: AttachedPart[];
    /** Sent as a message even though it starts with a /word. */
    literal?: boolean;
    /** Join the running turn at its next step, or wait for it to end. */
    mode: FollowUp;
    /** Restored after a restart: it waits for the user (Send now) rather than run on its own. */
    held?: boolean;
    /** With attachments, on its way into the running turn: it stays queued until that has it (steerAttached). */
    sending?: boolean;
    /** Its UserPromptSubmit hooks went ("go"), with what they added: not run again, should it go as a prompt of its own. */
    admitted?: { context?: string };
    /** Held because the account this session used for this CLI (its provider id) was removed: picking one sends it (#410). */
    account?: string;
    /** Steered in, but not taken before the stop (unsteered): still shown in the conversation till the turn has stopped, not in the queue. */
    steer?: boolean;
}

/** A slash command or `!command`, as dispatch reads it: the server runs it, so it isn't sent as a prompt. */
export function isCommand(q: Queued): boolean {
    if (q.literal) return false;
    return (q.text.trim().startsWith("!") && !q.attachments?.length) || slashCommand(q.text) !== undefined;
}

interface QueueHost {
    session: { path: string; meta: { id: string }; persisted: boolean; accountId(provider: string): string };
    provider(): string | undefined;
    waits(q: Queued): string | undefined;
    setState(patch: Pick<SessionState, "queued" | "queueIds" | "queuedAttached" | "queuedModes" | "queuedWhy" | "accountNeeded">): void;
    warn(message: string): void;
}

export class MessageQueue {
    private queued: Queued[] = [];
    private queueSeq = 0;

    constructor(private readonly host: QueueHost) {}

    get items(): readonly Queued[] {
        return this.queued;
    }

    // Messages that were waiting when the server stopped: back in the queue, held until the user sends them (those
    // held for an account, until one is picked: #410).
    restore(state: Partial<SessionState>) {
        const { session } = this.host;
        this.queued = loadQueue(session.path, session.meta.id).map((q) => ({ ...q, id: ++this.queueSeq, held: true }));
        if (this.queued.length) Object.assign(state, this.queueState());
    }

    add(message: Omit<Queued, "id">): Queued {
        const q = { id: ++this.queueSeq, ...message };
        this.queued.push(q);
        this.queueUpdated();
        return q;
    }

    holdForAccount(provider: string, q?: Omit<Queued, "id" | "mode">, sent?: Queued) {
        if (sent) Object.assign(sent, { held: true, account: provider });
        if (q) this.queued.push({ ...q, id: ++this.queueSeq, mode: "queue" });
        // Held since a restart, they wait for the user as they did; the rest wait for the account.
        for (const x of this.queued) if (!x.held || x.account) Object.assign(x, { held: true, account: provider });
        this.queueUpdated();
    }

    changeAccount(held: Queued[], provider: string) {
        for (const q of held) q.account = provider;
        if (held.length) this.queueUpdated();
    }

    release(held: Queued[]) {
        for (const q of held) {
            q.held = undefined;
            q.account = undefined;
        }
        this.queueUpdated();
    }

    sendNow(q: Queued, steer: boolean) {
        q.held = undefined;
        if (steer) q.mode = "steer";
        this.queueUpdated();
    }

    remove(messages: readonly Queued[]) {
        this.queued = this.queued.filter((q) => !messages.includes(q));
        this.queueUpdated();
    }

    clear() {
        const had = this.queued.length;
        this.queued = [];
        if (had) this.queueUpdated();
    }

    reinsert(again: Queued[]) {
        // They go (or come back) with what else waits, in the order they were sent, once the turn has stopped.
        for (const q of again) {
            q.steer = true;
            const next = this.queued.findIndex((x) => x.id > q.id);
            this.queued.splice(next < 0 ? this.queued.length : next, 0, q);
        }
        this.queueUpdated();
    }

    afterStop(together: boolean) {
        // The run is over: nothing is on its way into it any more, nor still shown in it.
        // What was to join it waits its turn like the rest, a prompt of its own: its hooks see it as it's sent then, @mentions and all.
        for (const q of this.queued) {
            q.sending = q.steer = q.admitted = undefined;
            q.mode = "queue";
        }
        if (together) this.joinQueued();
    }

    /** The messages next in the queue that go to the model, up to a command, as one message. */
    private joinQueued() {
        const first = this.queued.filter((q) => !q.held);
        const end = first.findIndex(isCommand);
        const join = end < 0 ? first : first.slice(0, end);
        if (join.length < 2) return;
        const attachments = join.flatMap((q) => q.attachments ?? []);
        const one: Queued = { id: join[0]!.id, text: join.map((q) => q.text).filter((t) => t.trim()).join("\n\n"), attachments: attachments.length ? attachments : undefined, literal: true, mode: "queue" };
        this.queued = this.queued.flatMap((q) => (q === join[0] ? [one] : join.includes(q) ? [] : [q]));
        this.queueUpdated();
    }

    /** Move a queued message to position `to` (0 is next). False when it isn't in the queue any more. */
    moveQueued(queueId: number, to: number): boolean {
        const i = this.queued.findIndex((q) => q.id === queueId);
        if (i < 0) return false;
        const [q] = this.queued.splice(i, 1);
        this.queued.splice(Math.max(0, Math.min(this.queued.length, Math.trunc(to))), 0, q!);
        this.queueUpdated();
        return true;
    }

    /** Out of the queue, by its id (a message the queue has moved past isn't there any more). */
    dequeue(queueId: number): Queued | undefined {
        const i = this.queued.findIndex((q) => q.id === queueId);
        if (i < 0) return undefined;
        // On its way into the turn: whether it goes is the CLI's to say, in a moment (taken out then, or left here).
        if (this.queued[i]!.sending) throw new RpcError("This message is going into the running turn right now. Edit or remove it once it has gone in, or comes back.", "sending");
        const [q] = this.queued.splice(i, 1);
        this.queueUpdated();
        return q;
    }

    /** Why a message held for an account waits (Queued.account), for the queue's row. */
    private heldWhy(q: Queued): string {
        const provider = q.account!;
        const name = getProvider(provider)?.name ?? provider;
        const id = removedAccount(provider, this.host.session.accountId(provider));
        return id ? removedAccountNote(name, id) : `Held when this session's ${name} account was removed. Send it now, edit it or remove it.`;
    }

    /** What runs when the turn ends: the first message that isn't held. */
    nextQueued(): Queued | undefined {
        return this.queued.find((q) => !q.held && !q.sending);
    }

    private queueState() {
        // One that goes on after a stop is still shown in the conversation (leaving).
        const queued = this.queued.filter((q) => !q.steer);
        return {
            queued: queued.map((q) => q.text),
            queueIds: queued.map((q) => q.id),
            queuedAttached: queued.map((q) => attachedLabel(q.attachments)),
            queuedModes: queued.map((q): QueuedMode => (q.held ? "held" : this.host.waits(q) ? "turn" : q.mode)),
            queuedWhy: queued.map((q) => (q.account ? this.heldWhy(q) : (this.host.waits(q) ?? ""))),
            // Messages wait for an account for the session's CLI (#410): the GUI asks for one.
            // Until one is picked: the account may be back (added again under its id), and picking it sends them.
            accountNeeded: this.queued.find((q) => q.account && q.account === baseCli(this.host.provider()))?.account,
        };
    }

    /** Shown, and saved beside the transcript so a restart doesn't lose it. */
    private queueUpdated() {
        this.host.setState(this.queueState());
        if (!this.host.session.persisted) return;
        const warning = saveSessionQueue(this.host.session, this.queued.map(({ text, mode, attachments, literal, account }) => ({ text, mode, attachments, literal, ...(account ? { account } : {}) })));
        if (warning) this.host.warn(warning);
    }
}
