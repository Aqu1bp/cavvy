// What changed in a session on its way to the windows showing it: gathered for a moment, sent as numbered batches, the latest kept for a window that missed them.

import type { SessionOp, SessionResumed } from "./protocol";
import { coalesce, lastProgress } from "./timeline";

/**
 * How much of what was last sent each session keeps for a window whose connection dropped (OpSender.resume), about: past
 * this, a snapshot is as small (a window opens with 64 KB of turns: gui/src/state/app.ts OPEN_BYTES).
 */
const RESUME_BYTES = 64 * 1024;
/** How soon a change goes out to the GUI: a tool's start or end, a question, a status. */
const FLUSH_MS = 24;

/** Words in a session no window has on screen: the session and its row go on as they are, and this wakes the window less. */
const HIDDEN_FLUSH_MS = 500;

/**
 * How soon an op must be out: text can wait a little (more where no window shows it), anything else hardly, and what
 * the person waits for (a question for them, a turn starting or ending, one stopped by Esc) not at all, going with what
 * else the same task sends.
 */
export function opDelay(o: SessionOp, shown: () => boolean): number {
    if ((o.op === "state" && ("interactions" in o.patch || "status" in o.patch)) || (o.op === "turn.patch" && "status" in o.patch) || o.op === "turn") return 0;
    if (o.op === "append" || o.op === "agent.append") return shown() ? FLUSH_MS : HIDDEN_FLUSH_MS;
    return FLUSH_MS;
}

export interface OpSenderHost {
    /** Whether a window has this session on screen. */
    shown(): boolean;
    /** A session being closed sends nothing more. */
    closed(): boolean;
    /** Before each batch: the steps log is brought up to what's shown (while the session is being closed too). */
    beforeSend(): void;
    send(seq: number, ops: SessionOp[]): void;
}

export class OpSender {
    constructor(private readonly host: OpSenderHost) {}

    /** The last batch's number. */
    batch = 0;
    /** This runtime's own, so a window's numbers (batch) are known to be its: a session read in again starts over. */
    readonly epoch = crypto.randomUUID().slice(0, 8);
    /** The latest batches sent, up to RESUME_BYTES of them (about), for a window that missed them (resume). */
    private sentLately: { seq: number; ops: SessionOp[]; bytes: number }[] = [];
    private sentLatelyBytes = 0;
    private outbox: SessionOp[] = [];
    private flushTimer?: ReturnType<typeof setTimeout>;
    /** When the waiting ops go out (performance.now()): the soonest any of them needs to. */
    private flushDue = 0;

    /**
     * What a window that had this session open up to `seq` (from this runtime: `epoch`) missed since, if it's all still
     * here: the ops after it, and where they come to. Undefined when it isn't (too much, a session read in again):
     * it's sent a snapshot then.
     */
    resume(epoch: string, seq: number): SessionResumed | undefined {
        this.flush();
        if (epoch !== this.epoch || !Number.isInteger(seq) || seq < 0 || seq > this.batch) return undefined;
        if (seq === this.batch) return { resumed: true, seq, ops: [] };
        const at = this.sentLately.findIndex((b) => b.seq === seq + 1);
        if (at < 0) return undefined;
        return { resumed: true, seq: this.batch, ops: this.sentLately.slice(at).flatMap((b) => b.ops) };
    }

    push(o: SessionOp) {
        this.outbox.push(o);
        const delay = opDelay(o, () => this.host.shown());
        const due = performance.now() + delay;
        if (this.flushTimer && this.flushDue <= due) return;
        clearTimeout(this.flushTimer);
        this.flushDue = due;
        this.flushTimer = setTimeout(() => this.flush(), delay);
    }

    flush() {
        if (this.flushTimer) clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
        this.host.beforeSend();
        if (!this.outbox.length || this.host.closed()) return;
        const ops = coalesce(this.outbox).map(lastProgress);
        this.outbox = [];
        this.batch++;
        this.host.send(this.batch, ops);
        // Kept a while for a window whose connection dropped (resume): text by its length, without writing it out.
        let bytes = 0;
        for (const o of ops) bytes += o.op === "append" || o.op === "agent.append" ? o.text.length + 80 : JSON.stringify(o).length;
        this.sentLately.push({ seq: this.batch, ops, bytes });
        this.sentLatelyBytes += bytes;
        while (this.sentLatelyBytes > RESUME_BYTES && this.sentLately.length) this.sentLatelyBytes -= this.sentLately.shift()!.bytes;
    }
}
