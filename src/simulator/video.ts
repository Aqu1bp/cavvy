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
const AT_ONCE = 20;
/** Pictures a second: every one the screen draws from this rate up (kbit/s), half of them below it, where each would be too coarse. */
const FPS = { most: 60, few: 30, from: 2200 };
/** Longer than usual on the way by this much: more is being sent than the connection takes. */
const LATE_MS = 180;
/** Fewer bytes than this say little of how fast it goes. */
const TELLING = 3000;
/** How long what was measured holds. */
const FULL_MS = 5000;
/** Nothing acknowledged for this long: the others don't wait for this one. */
const GONE_MS = 3000;
/** The longest side worth sending at a rate, best first: below it, a sharper picture is a slower one. */
const SIDES: [kbps: number, side: number][] = [[2500, 2622], [900, 1600], [350, 1280], [0, 960]];

/** A size stays this long at least. */
const SIDE_MS = 4000;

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
    sent: Map<string, { at: number; bytes: number }>;
    /** Bytes on their way. */
    flying: number;
    /** The least time a picture took to be acknowledged, lately. */
    base?: number;
    rate: number;
    /** What it carries, in kbit/s, as measured; and what's been measured since. */
    carried: number;
    tally: { bytes: number; ms: number; at: number };
    /** When it was last measured, with as much to carry as it could. */
    fullAt: number;
    /** Bytes it took since the rate was last set. */
    got: number;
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
    private fps = 0;
    private on = false;
    private ids = 0;
    private check?: () => void;

    /** `tell`: a "video" command for the helper. */
    constructor(private tell: (command: { on?: boolean; side?: number; kbps?: number; fps?: number; fresh?: boolean; more?: number }) => void, private now: () => number = () => performance.now(), private later = after) {}

    get size(): number {
        return this.links.size;
    }

    /** Who's watching now. `fresh`: one that's just come (or lost its place), or a helper that's just started. */
    watch(viewers: VideoViewer[], fresh = false) {
        for (const v of [...this.links.keys()]) if (!viewers.includes(v)) this.links.delete(v);
        for (const v of viewers) {
            if (this.links.has(v)) continue;
            this.links.set(v, { viewer: v, sent: new Map(), flying: 0, rate: RATE.start, carried: 0, tally: { bytes: 0, ms: 0, at: this.now() }, fullAt: -Infinity, got: 0, changedAt: this.now(), heardAt: this.now(), lost: true });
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
        this.rate = this.side = this.kept = this.fps = 0;
        this.check?.();
        this.check = undefined;
    }

    private begin() {
        const first = !this.on;
        this.on = true;
        this.granted = 0;
        for (const l of this.links.values()) l.lost = true;
        const { rate, side, fps } = this.wanted();
        this.rate = rate;
        this.side = side;
        this.fps = fps;
        this.tell({ ...(first ? { on: true } : {}), kbps: aim(rate), side, fps, fresh: true });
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
            l.sent.set(id, { at: now, bytes: p.data.length });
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
            if (id === frameId) break;
        }
        const heard = l.heardAt;
        l.heardAt = now;
        const took = Math.max(1, now - s.at);
        l.got += s.bytes;
        // It waited behind the one before, so since that one came the connection was at this one alone: how fast it goes,
        // exactly. Small ones are told together, as are those held up and then heard of at once.
        if (l.base !== undefined && heard >= s.at + l.base) {
            // What's left from a while ago was another connection's, perhaps.
            if (now - l.tally.at > FULL_MS) l.tally = { bytes: 0, ms: 0, at: now };
            l.tally.bytes += s.bytes;
            l.tally.ms += now - heard;
            l.tally.at = now;
        }
        this.learn(l, took, s.bytes, now);
        if (l.lost && !l.sent.size) return this.begin(), true;
        this.settle();
        return true;
    }

    /** What a picture's way there says of the connection. */
    private learn(l: Link, took: number, bytes: number, now: number) {
        // The first is a whole picture, long enough to tell roughly: some of the time was the way there.
        if (l.base === undefined && bytes > TELLING) l.rate = Math.min(RATE.max, Math.max(RATE.min, ((bytes * 8) / took) * 1.5));
        // Drifts up, so a path that got longer (another network) becomes the usual.
        l.base = Math.max(1, Math.min(took, (l.base ?? took) * 1.002 + 0.02));
        // Its own length takes time too: a large one isn't late for that.
        const late = took - (bytes * 8) / (l.carried || l.rate) - l.base;
        if (l.tally.bytes >= TELLING) {
            const kbps = Math.min(RATE.max * 1.5, (l.tally.bytes * 8) / Math.max(5, l.tally.ms));
            l.tally = { bytes: 0, ms: 0, at: now };
            // One that got worse is believed at once, and so is the first in a while.
            l.carried = !l.carried || now - l.fullAt > FULL_MS || (late > LATE_MS && kbps < l.carried) ? kbps : (l.carried + kbps) / 2;
            l.fullAt = now;
        }
        const since = now - l.changedAt;
        // It may carry more than when it was last full, a while ago.
        const most = now - l.fullAt < FULL_MS ? l.carried * 0.95 : RATE.max;
        if (l.rate > most) l.rate = most;
        else if (late > LATE_MS && since > Math.min(took, 400)) l.rate = Math.max(l.carried * 0.6, l.rate * 0.8);
        // More only while what there is gets used: a still screen says nothing of what a moving one would meet.
        else if (late < LATE_MS / 4 && since > 250 && (l.got * 8) / since > l.rate * 0.4) l.rate = Math.min(most, l.rate * 1.15);
        else {
            if (since > 1000) (l.changedAt = now), (l.got = 0);
            return;
        }
        l.got = 0;
        l.rate = Math.min(RATE.max, Math.max(RATE.min, l.rate));
        l.changedAt = now;
    }

    private gone(l: Link, now: number): boolean {
        return l.sent.size > 0 && now - l.heardAt > GONE_MS;
    }

    /** The rate and size for everyone: what the slowest of those still there takes, no larger than any draws it. */
    private wanted(): { rate: number; side: number; fps: number } {
        const now = this.now();
        const here = [...this.links.values()].filter((l) => !this.gone(l, now));
        const rate = Math.round(Math.min(...(here.length ? here : [...this.links.values()]).map((l) => l.rate)));
        const asked = Math.max(...[...this.links.keys()].map((v) => v.side ?? 0)) || SIDES[1]![1];
        // A size is kept until the rate is well past where the next begins: each change sends a whole picture.
        const at = (k: number) => SIDES.find(([kbps]) => k >= kbps)![1];
        const kept = this.kept ? Math.min(Math.max(this.kept, at(rate / 1.3)), at(rate * 1.3)) : at(rate);
        if (kept !== this.kept && (!this.kept || now - this.keptAt > SIDE_MS)) {
            this.kept = kept;
            this.keptAt = now;
        }
        // Kept until it's well below: one that wavers would show.
        const fps = rate >= FPS.from * (this.fps === FPS.most ? 0.7 : 1) ? FPS.most : FPS.few;
        return { rate, side: Math.min(asked, this.kept), fps };
    }
    private kept = 0;
    private keptAt = 0;

    private settle() {
        if (!this.on) return;
        const { rate, side, fps } = this.wanted();
        if (side !== this.side || fps !== this.fps || Math.abs(rate - this.rate) > this.rate * 0.1) {
            this.tell({ kbps: aim(rate), ...(side !== this.side ? { side } : {}), ...(fps !== this.fps ? { fps } : {}) });
            this.rate = rate;
            this.side = side;
            this.fps = fps;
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
            const count = Math.min(AT_ONCE, Math.max(2, Math.ceil(((trip + 60) / 1000) * this.fps)));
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
