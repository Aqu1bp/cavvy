// How heavy a page's pictures may be for a viewer whose connection may be slow (a phone on mobile data): from how long
// the last ones took to get there. Lighter ones are softer while the page moves, and sharp again when it stops.

/** 0: as for a window on this machine. 1 and 2: lighter (page.ts LIGHT). */
export type Weight = 0 | 1 | 2;

/** kbit/s below which pictures get lighter, and how far past it before they're heavier again. */
const BELOW: [Weight, number][] = [[2, 1500], [1, 6000]];
const PAST = 1.4;
/** Each change starts the stream again, which shows: not more often than this. */
const KEEP_MS = 3000;
/** How long what a word there and back took still counts: it's a different one on another network. */
const TRIP_MS = 30_000;

export class Pace {
    private kbps?: number;
    private lastAck = 0;
    /** What a word there and back took at most, as of each picture lately. */
    private trips: { at: number; ms: number }[] = [];
    private changedAt: number;
    /** Until it's known, not the heaviest. */
    weight: Weight = 1;
    /** Pictures it may have on their way at once: a second one only where it would spend most of its time travelling. */
    atOnce = 1;

    constructor(private now: () => number = () => performance.now()) {
        this.changedAt = -KEEP_MS;
    }

    /** A picture of `bytes`, sent at `sentAt`, was acknowledged; a word there and back takes `trip` ms. True when `weight` changed. */
    took(bytes: number, sentAt: number, trip: number): boolean {
        const now = this.now();
        // Its own word waits in line behind the pictures, so it's no longer than the quickest of them took, there and back.
        this.trips = [...this.trips.filter((t) => now - t.at < TRIP_MS), { at: now, ms: Math.min(trip, now - sentAt) }];
        trip = Math.min(...this.trips.map((t) => t.ms));
        // From when it could begin: the one before it is through first.
        const ms = Math.max(1, now - Math.max(sentAt + trip, this.lastAck));
        this.lastAck = now;
        // One too small to tell says nothing, nor does the quickest: all of its time is taken for the way.
        if (bytes < 4000 || now - sentAt <= trip) return false;
        const seen = (bytes * 8) / ms;
        this.kbps = this.kbps === undefined ? seen : this.kbps * 0.6 + seen * 0.4;
        this.atOnce = (bytes * 8) / this.kbps < trip ? 2 : 1;
        const at = (k: number): Weight => BELOW.find(([, kbps]) => k < kbps)?.[0] ?? 0;
        const next = this.weight < at(this.kbps) ? at(this.kbps) : Math.min(this.weight, at(this.kbps / PAST)) as Weight;
        if (next === this.weight || now - this.changedAt < KEEP_MS) return false;
        this.weight = next;
        this.changedAt = now;
        return true;
    }
}
