// The turn that's running: which it is, and where what it says is in the session.
import type { AttachedPart } from "../providers/types";

/** A message's place: the segment (a compaction starts another) and its index there. */
interface Place {
    seg: number;
    index: number;
}

export class RunningTurn {
    private current?: string;
    private start?: number;
    private pending?: Place & { attachments?: AttachedPart[] };
    private floor?: number;
    /** The turns it went on from, as they were, for a message taken back: the last is the one before. */
    private before: { id?: string; start?: number; floor?: number }[] = [];

    get id(): string | undefined {
        return this.current;
    }

    /** Where its messages start (its prompt, and what was sent meanwhile, from here on). */
    get from(): number | undefined {
        return this.start;
    }

    /** Its prompt, with what's attached, shown before its message is in the session (the system prompt may still be built). */
    get prompt(): (Place & { attachments?: AttachedPart[] }) | undefined {
        return this.pending;
    }

    /** The checkpoint made for it: `latest`, unless that's still an earlier turn's. */
    checkpoint(latest: number | undefined): number | undefined {
        return latest !== this.floor ? latest : undefined;
    }

    /** `latest`: the last checkpoint before it. */
    begin(id: string, prompt: Place, latest: number | undefined) {
        this.current = id;
        this.start = prompt.index;
        this.pending = prompt;
        this.floor = latest;
        this.before = [];
    }

    /** One the user runs themselves (`!command`), of which nothing is in the session. */
    beginShell(id: string) {
        this.current = id;
    }

    /** A message joined the run and started a turn of its own; `from`: it can be told apart from the one before. */
    goesOnAs(id: string, latest: number | undefined, from?: number) {
        this.before.push({ id: this.current, start: this.start, floor: this.floor });
        this.current = id;
        this.floor = latest;
        if (from !== undefined) this.start = from;
    }

    /** The message was taken back: the one before it (or none) is the one running. */
    goesBackTo(id: string | undefined) {
        this.current = id;
        const at = this.before.findLastIndex((t) => t.id === id);
        if (at < 0) return;
        const was = this.before[at]!;
        this.before.length = at;
        this.start = was.start;
        this.floor = was.floor;
    }

    promptHas(attachments: AttachedPart[]) {
        if (this.pending) this.pending = { ...this.pending, attachments };
    }

    promptMoved(to: Place) {
        if (this.pending) this.pending = { ...this.pending, ...to };
    }

    /** The history before is a summary now. */
    compacted() {
        if (this.start !== undefined) this.start = 0;
        for (const t of this.before) if (t.start !== undefined) t.start = 0;
    }

    /** All it said is in the session. */
    recorded() {
        this.start = undefined;
        this.pending = undefined;
    }

    over() {
        this.current = undefined;
        this.before = [];
    }
}
