// How heavy a page's pictures may be for a viewer whose connection may be slow (a phone on mobile data): from how long
// the last ones took to get there. Lighter ones are softer while the page moves, and sharp again when it stops.

/** 0: as for a window on this machine. 1 and 2: lighter (page.ts LIGHT). */
export type Weight = 0 | 1 | 2;

/** kbit/s below which pictures get lighter, and how far past it before they're heavier again. */
const BELOW: [Weight, number][] = [[2, 1500], [1, 6000]];
const PAST = 1.4;
/** Each change starts the stream again, which shows: not more often than this. */
const KEEP_MS = 3000;
/**
 * The longest a word there and back is taken for. A phone times it with one that waits in line behind the pictures: on
 * a 3G line of 450 ms it said 1 to 2.8 s, and the line was taken for a fast one. A fast line that's really farther (a
 * satellite) is taken for a slow one: softer pictures while the page moves.
 */
const TRIP_MS = 600;

export class Pace {
    /** What a kbit took, averaged: a slow picture counts for the time it cost. Averaged speeds took six pictures, 20 s, to see a line go from Wi-Fi to 3G. */
    private msPerKbit?: number;
    private lastAck = 0;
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
        trip = Math.min(trip, TRIP_MS);
        // From when it could begin: the one before it is through first.
        const ms = Math.max(1, now - Math.max(sentAt + trip, this.lastAck));
        this.lastAck = now;
        // One too small to tell says nothing.
        if (bytes < 4000) return false;
        const seen = (ms * 1000) / (bytes * 8);
        this.msPerKbit = this.msPerKbit === undefined ? seen : this.msPerKbit * 0.6 + seen * 0.4;
        const kbps = 1000 / this.msPerKbit;
        this.atOnce = (bytes * 8) / kbps < trip ? 2 : 1;
        const at = (k: number): Weight => BELOW.find(([, kbps]) => k < kbps)?.[0] ?? 0;
        const next = this.weight < at(kbps) ? at(kbps) : Math.min(this.weight, at(kbps / PAST)) as Weight;
        if (next === this.weight || now - this.changedAt < KEEP_MS) return false;
        this.weight = next;
        this.changedAt = now;
        return true;
    }
}
