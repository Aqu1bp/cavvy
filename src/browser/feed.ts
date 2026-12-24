// Only so many frames on their way to a viewer at once: one, unless told otherwise. Only a frame's matching
// acknowledgement makes room for the newest waiting frame.
// IDs never repeat, including after an unwatch/re-watch; delayed replies cannot release another subscription.
interface Viewer<F> {
    send(frame: F, frameId: string): void;
    /** By id, when each was sent. */
    outstanding: Map<string, { at: number; frame: F }>;
    /** How many at once, when it isn't the feed's own. */
    atOnce?: number;
    waiting?: F;
}

export class FrameFeed<F> {
    private viewers = new Map<object, Viewer<F>>();

    /**
     * `atOnce`: how many frames may be on their way to a viewer. More than one is for a viewer a network away,
     * where the next would otherwise wait out a round trip for the last one's acknowledgement.
     */
    constructor(private atOnce = 1) {}

    get size(): number { return this.viewers.size; }
    has(key: object): boolean { return this.viewers.has(key); }

    add(key: object, send: (frame: F, frameId: string) => void) {
        const existing = this.viewers.get(key);
        // Resizing is not a new subscription and must not reset backpressure.
        if (existing) existing.send = send;
        else this.viewers.set(key, { send, outstanding: new Map() });
    }

    remove(key: object) { this.viewers.delete(key); }

    push(frame: F) {
        for (const v of this.viewers.values()) {
            if (v.outstanding.size >= (v.atOnce ?? this.atOnce)) v.waiting = frame;
            else this.deliver(v, frame);
        }
    }

    /** The frame it has now, and when it was sent. */
    ack(key: object, frameId: string): { at: number; frame: F } | undefined {
        const v = this.viewers.get(key);
        const sent = v?.outstanding.get(frameId);
        if (!v || !sent) return;
        v.outstanding.delete(frameId);
        // Fewer may be allowed at once than are on their way: it waits for those too.
        if (v.waiting !== undefined && v.outstanding.size < (v.atOnce ?? this.atOnce)) this.deliver(v, v.waiting);
        return sent;
    }

    /** How many frames may be on their way to this viewer. */
    allow(key: object, atOnce: number) {
        const v = this.viewers.get(key);
        if (v) v.atOnce = atOnce;
    }

    clearWaiting() {
        for (const v of this.viewers.values()) v.waiting = undefined;
    }

    private deliver(v: Viewer<F>, frame: F) {
        const id = crypto.randomUUID();
        v.outstanding.set(id, { at: performance.now(), frame });
        v.waiting = undefined;
        v.send(frame, id);
    }
}
