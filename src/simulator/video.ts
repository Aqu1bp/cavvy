// A simulator's screen as video, for someone watching across a network: how much of it is sent, and how good it is.
//
// Each picture builds on the one before (helper.swift "Video"), so none sent can be skipped. What's on its way is kept
// small instead: the helper makes the next picture only when there's room for it, from the screen as it is then. Room,
// and how good the pictures are, follow what the connection to each viewer turns out to carry: how fast what was sent
// is acknowledged, and how much longer than usual that takes, which is the time spent waiting in line.

/** One picture. `key`: it needs none before it; `sets` is then what a decoder begins with (base64). */
export interface VideoPicture {
    data: Uint8Array;
    /** The screen's size in device pixels: the picture may be smaller. */
    width: number;
    height: number;
    key: boolean;
    sets?: string[];
}

/** Who watches: where their pictures go, and the longest side they're drawn at, in device pixels. */
export interface VideoViewer {
    send(picture: VideoPicture, frameId: string): void;
    side?: number;
}

/** kbit/s. */
const RATE = { start: 1000, min: 120, max: 8000 };
/** Pictures on their way at once, at most. */
const AT_ONCE = 12;
/** Longer than usual on the way by this much: more is being sent than the connection takes. */
const LATE_MS = 180;
/** Nothing acknowledged for this long: the others don't wait for this one. */
const GONE_MS = 3000;
/** The longest side worth sending at a rate, best first: below it, a sharper picture is a slower one. */
const SIDES: [kbps: number, side: number][] = [[2500, 2622], [900, 1600], [350, 1280], [0, 960]];

/** What the encoder is told to keep to: a screen that changes all at once costs it several times its share. */
const aim = (rate: number) => Math.round(rate * 0.8);

/** Runs `fn` later, and returns how to call it off. */
const after = (ms: number, fn: () => void): (() => void) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return () => clearTimeout(t);
};

interface Link {
    viewer: VideoViewer;
    sent: Map<string, { at: number; bytes: number; acked: number; since: number }>;
    /** Bytes acknowledged so far, and on their way. */
    acked: number;
    flying: number;
    /** The least time a picture took to be acknowledged, lately. */
    base?: number;
    rate: number;
    /** What it has been seen to carry, in kbit/s: at least this. */
    carried: number;
    changedAt: number;
    heardAt: number;
    /** It needs a picture that stands on its own before any other. */
    lost: boolean;
}

export class VideoFeed {
    private links = new Map<VideoViewer, Link>();
    /** Pictures the helper may still make that it was told of. */
    private granted = 0;
    private rate = 0;
    private side = 0;
    private on = false;
    private ids = 0;
    private check?: () => void;

    /** `tell`: a "video" command for the helper. */
    constructor(private tell: (command: { on?: boolean; side?: number; kbps?: number; fresh?: boolean; more?: number }) => void, private now: () => number = () => performance.now(), private later = after) {}

    get size(): number {
        return this.links.size;
    }

    /** Who's watching now. `fresh`: one that's just come (or lost its place), or a helper that's just started. */
    watch(viewers: VideoViewer[], fresh = false) {
        for (const v of [...this.links.keys()]) if (!viewers.includes(v)) this.links.delete(v);
        for (const v of viewers) {
            if (this.links.has(v)) continue;
            this.links.set(v, { viewer: v, sent: new Map(), acked: 0, flying: 0, rate: RATE.start, carried: 0, changedAt: this.now(), heardAt: this.now(), lost: true });
            fresh = true;
        }
        if (!this.links.size) {
            if (this.on) this.tell({ on: false });
            this.stop();
            return;
        }
        if (fresh) this.begin();
        else this.settle();
    }

    /** The helper went: the next one is told everything again. */
    stop() {
        this.on = false;
        this.granted = 0;
        this.rate = this.side = this.kept = 0;
        this.check?.();
        this.check = undefined;
    }

    private begin() {
        const first = !this.on;
        this.on = true;
        this.granted = 0;
        for (const l of this.links.values()) l.lost = true;
        const { rate, side } = this.wanted();
        this.rate = rate;
        this.side = side;
        this.tell({ ...(first ? { on: true } : {}), kbps: aim(rate), side, fresh: true });
        this.room();
    }

    /** A picture the helper made. */
    frame(p: VideoPicture) {
        this.granted = Math.max(0, this.granted - 1);
        const now = this.now();
        for (const l of this.links.values()) {
            // One that stopped answering gets no more: it starts again once it has.
            if (this.gone(l, now)) l.lost = true;
            else if (p.key) l.lost = false;
            // Nor one that builds on what it never got.
            if (l.lost) continue;
            const id = `v${(this.ids = (this.ids + 1) % 1e9)}`;
            if (!l.sent.size) l.heardAt = now;
            l.sent.set(id, { at: now, bytes: p.data.length, acked: l.acked, since: l.sent.size ? l.heardAt : now });
            l.flying += p.data.length;
            l.viewer.send(p, id);
        }
        this.room();
    }

    /** `viewer` has it. False when it isn't one of these. */
    ack(viewer: VideoViewer, frameId: string): boolean {
        const l = this.links.get(viewer);
        const s = l?.sent.get(frameId);
        if (!l || !s) return false;
        const now = this.now();
        // In order, so what was sent before it has come too.
        for (const [id, x] of l.sent) {
            l.sent.delete(id);
            l.flying -= x.bytes;
            l.acked += x.bytes;
            if (id === frameId) break;
        }
        l.heardAt = now;
        const took = Math.max(1, now - s.at);
        // Since the last word before it went: several heard of at once, after a hold-up, came no faster than that.
        this.learn(l, took, ((l.acked - s.acked) * 8) / Math.max(1, now - s.since), s.bytes, now);
        if (l.lost && !l.sent.size) return this.begin(), true;
        this.settle();
        return true;
    }

    /** What a picture's way there says of the connection: `kbps` got through while it was on it. */
    private learn(l: Link, took: number, kbps: number, bytes: number, now: number) {
        l.carried = Math.max(kbps, l.carried * 0.99);
        // The first is a whole picture, long enough to tell roughly.
        if (l.base === undefined && bytes > 4000) l.rate = Math.min(RATE.max, Math.max(RATE.min, kbps * 1.5));
        // Drifts up, so a path that got longer (another network) becomes the usual.
        l.base = Math.max(1, Math.min(took, (l.base ?? took) * 1.002 + 0.02));
        // Its own length takes time too: a large one isn't late for that.
        const late = took - (bytes * 8) / Math.max(l.carried, l.rate) - l.base;
        const since = now - l.changedAt;
        if (late > LATE_MS) {
            if (since < Math.min(took, 400)) return;
            // There was a line, so what got through is all it carries: no more than that, whatever it did before.
            l.rate = Math.max(RATE.min, Math.min(l.rate * 0.7, kbps * 0.9));
            l.carried = Math.min(l.carried, Math.max(kbps, l.rate));
            l.changedAt = now;
        } else if (late > LATE_MS / 4 && l.rate > l.carried) {
            // More than it has been seen to carry, and a line forming.
            l.rate = Math.max(RATE.min, l.carried * 0.85);
            l.changedAt = now;
        } else if (late < LATE_MS / 4 && since > 250) {
            // It has room to spare: a step up, and straight to what it was seen to carry.
            l.rate = Math.min(RATE.max, Math.max(l.rate, Math.min(l.rate * 1.15, Math.max(RATE.start, l.carried * 1.2)), l.carried * 0.7));
            l.changedAt = now;
        }
    }

    private gone(l: Link, now: number): boolean {
        return l.sent.size > 0 && now - l.heardAt > GONE_MS;
    }

    /** The rate and size for everyone: what the slowest of those still there takes, no larger than any draws it. */
    private wanted(): { rate: number; side: number } {
        const now = this.now();
        const here = [...this.links.values()].filter((l) => !this.gone(l, now));
        const rate = Math.round(Math.min(...(here.length ? here : [...this.links.values()]).map((l) => l.rate)));
        const asked = Math.max(...[...this.links.keys()].map((v) => v.side ?? 0)) || SIDES[1]![1];
        // A size is kept until the rate is well past where the next begins: each change sends a whole picture.
        const at = (k: number) => SIDES.find(([kbps]) => k >= kbps)![1];
        this.kept = this.kept ? Math.min(Math.max(this.kept, at(rate / 1.3)), at(rate * 1.3)) : at(rate);
        return { rate, side: Math.min(asked, this.kept) };
    }
    private kept = 0;

    private settle() {
        if (!this.on) return;
        const { rate, side } = this.wanted();
        if (side !== this.side || Math.abs(rate - this.rate) > this.rate * 0.1) {
            this.tell({ kbps: aim(rate), ...(side !== this.side ? { side } : {}) });
            this.rate = rate;
            this.side = side;
        }
        this.room();
    }

    /** Lets the helper make as many more as everyone still there has room for. */
    private room() {
        if (!this.on) return;
        const now = this.now();
        let more = AT_ONCE;
        let waiting = false;
        let here = 0;
        for (const l of this.links.values()) {
            if (this.gone(l, now)) continue;
            here++;
            if (l.sent.size) waiting = true;
            const trip = l.base ?? 100;
            const count = Math.min(AT_ONCE, Math.max(2, Math.ceil(((trip + 60) / 1000) * 30)));
            // As much as the way there holds, and a little in line so it's never empty.
            const bytes = Math.max(6000, (l.rate * (trip + 120)) / 8);
            more = Math.min(more, l.flying >= bytes ? 0 : count - l.sent.size - this.granted);
        }
        // Nobody there: nothing is made until one answers.
        if (here && more > 0) {
            this.granted += more;
            this.tell({ more });
        }
        // One that stops answering would hold the others up for good: looked at again when it's been long enough.
        if (waiting && this.links.size > 1 && !this.check) {
            this.check = this.later(GONE_MS + 100, () => {
                this.check = undefined;
                this.settle();
            });
        }
    }
}
