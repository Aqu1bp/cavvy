// The simulator's video for a phone (src/simulator/video.ts), on connections made of a rate and a delay: what's asked of
// the helper, and how long a change on the screen takes to be seen.
import { describe, expect, test } from "bun:test";
import { VideoFeed, type VideoPicture, type VideoViewer } from "../src/simulator/video";

/** The helper and a phone over a connection that carries `kbps` and takes `rtt` there and back. The screen moves while `moving`. */
function world(o: { kbps: number; rtt: number }) {
    let now = 0;
    const due: { at: number; run: () => void }[] = [];
    const later = (ms: number, run: () => void) => due.push({ at: now + ms, run });
    const helper = { on: false, wanted: 0, kbps: 0, side: 0, fps: 0, key: false, moving: false, changed: 0, made: [] as { at: number; bytes: number; side: number; key: boolean }[] };
    const w = { helper, link: { ...o }, away: false, seen: [] as { at: number; made: number; key: boolean }[], bytes: 0 };
    let free = 0;
    const feed = new VideoFeed((c) => {
        if (c.on !== undefined) helper.on = c.on;
        if (c.kbps) helper.kbps = c.kbps;
        if (c.fps) helper.fps = c.fps;
        if (c.side && c.side !== helper.side) {
            helper.side = c.side;
            helper.key = true;
        }
        if (c.fresh) {
            helper.key = true;
            helper.wanted = 0;
        }
        if (c.more) helper.wanted += c.more;
    }, () => now, (ms, fn) => {
        later(ms, fn);
        return () => undefined;
    });
    const phone = (send?: (p: VideoPicture, id: string) => void): VideoViewer & { ids: string[] } => {
        const v = {
            ids: [] as string[],
            side: 1800,
            send: send ?? ((p: VideoPicture, id: string) => {
                const made = now;
                w.bytes += p.data.length;
                free = Math.max(free, now) + (p.data.length * 8) / w.link.kbps;
                later(free - now + w.link.rtt / 2, () => {
                    if (w.away) return;
                    w.seen.push({ at: now, made, key: p.key });
                    later(w.link.rtt / 2, () => feed.ack(v, id));
                });
            }),
        };
        return v;
    };
    const frame = () => {
        if (!helper.on || helper.wanted < 1 || (!helper.moving && !helper.key)) return;
        helper.wanted--;
        // As the encoder does: about its share of the rate, a whole picture several times that.
        const bytes = Math.round(helper.key ? 9000 + helper.side * 6 : Math.max(400, (helper.kbps * 1000) / 8 / helper.fps));
        helper.made.push({ at: now, bytes, side: helper.side, key: helper.key });
        feed.frame({ data: new Uint8Array(bytes), width: 1206, height: 2622, key: helper.key });
        helper.key = false;
    };
    const run = (ms: number) => {
        for (const end = now + ms; now < end; now++) {
            for (const d of due.filter((x) => x.at <= now)) {
                due.splice(due.indexOf(d), 1);
                d.run();
            }
            if (now % Math.round(1000 / (helper.fps || 30)) === 0) frame();
        }
    };
    return { ...w, w, feed, phone, run, now: () => now, later };
}

describe("on a connection", () => {
    for (const [name, link, late, least] of [
        ["3G", { kbps: 400, rtt: 300 }, 900, 200],
        ["a poor signal", { kbps: 1000, rtt: 200 }, 600, 500],
        ["5G", { kbps: 20_000, rtt: 60 }, 200, 3000],
    ] as const) {
        test(`${name}: what's on screen stays recent while it moves, and most of the connection is used`, () => {
            const x = world(link);
            x.feed.watch([x.phone()]);
            x.helper.moving = true;
            x.run(6000);
            const from = x.now();
            const before = x.w.bytes;
            x.run(6000);
            const seen = x.w.seen.filter((s) => s.at > from);
            const ages = seen.map((s) => s.at - s.made).sort((a, b) => a - b);
            expect(ages[Math.floor(ages.length * 0.9)]!).toBeLessThan(late);
            expect(((x.w.bytes - before) * 8) / 6000).toBeGreaterThan(least);
            expect(seen.length).toBeGreaterThan(6 * 10);
        });
    }

    test("one that gets worse is followed down, and back up", () => {
        const x = world({ kbps: 5000, rtt: 80 });
        x.feed.watch([x.phone()]);
        x.helper.moving = true;
        x.run(8000);
        const good = x.helper.kbps;
        x.w.link.kbps = 300;
        x.run(6000);
        expect(x.helper.kbps).toBeLessThan(400);
        const from = x.now();
        x.run(3000);
        expect(Math.max(...x.w.seen.filter((s) => s.at > from).map((s) => s.at - s.made))).toBeLessThan(1500);
        x.w.link.kbps = 5000;
        x.run(12_000);
        expect(x.helper.kbps).toBeGreaterThan(good * 0.6);
    });
});

test("every picture the screen draws where there's room for them, half of them where there isn't", () => {
    const fast = world({ kbps: 20_000, rtt: 60 });
    fast.feed.watch([fast.phone()]);
    fast.helper.moving = true;
    fast.run(8000);
    const from = fast.now();
    fast.run(2000);
    expect(fast.helper.fps).toBe(60);
    expect(fast.w.seen.filter((s) => s.at > from).length).toBeGreaterThan(110);

    const slow = world({ kbps: 1000, rtt: 200 });
    slow.feed.watch([slow.phone()]);
    slow.helper.moving = true;
    slow.run(8000);
    expect(slow.helper.fps).toBe(30);
});

test("a still screen: nothing more is asked for, however long it stands", () => {
    const x = world({ kbps: 1000, rtt: 100 });
    x.feed.watch([x.phone()]);
    x.run(3000);
    const made = x.helper.made.length;
    x.run(10_000);
    expect(x.helper.made.length).toBe(made);
    expect(x.helper.wanted).toBeGreaterThan(0);
});

test("one that stops answering gets no more, and a whole picture when it's back", () => {
    const x = world({ kbps: 2000, rtt: 80 });
    const sent: { key: boolean; id: string }[] = [];
    const v = x.phone((p, id) => sent.push({ key: p.key, id }));
    x.feed.watch([v]);
    x.helper.moving = true;
    x.run(20_000);
    const n = sent.length;
    expect(n).toBeLessThan(15);
    // All of them arrive after all.
    x.feed.ack(v, sent.at(-1)!.id);
    x.run(100);
    expect(sent.length).toBeGreaterThan(n);
});

test("a second phone starts with a whole picture, and one that's gone doesn't hold the other up", () => {
    const x = world({ kbps: 4000, rtt: 60 });
    const a = x.phone();
    x.helper.moving = true;
    x.feed.watch([a]);
    x.run(3000);
    const sent: boolean[] = [];
    const b = x.phone((p) => sent.push(p.key));
    x.feed.watch([a, b]);
    x.run(100);
    expect(sent[0]).toBe(true);
    // b never answers.
    x.run(4000);
    const from = x.now();
    x.run(2000);
    expect(x.w.seen.filter((s) => s.at > from).length).toBeGreaterThan(30);
    x.feed.watch([]);
    expect(x.helper.on).toBe(false);
});
