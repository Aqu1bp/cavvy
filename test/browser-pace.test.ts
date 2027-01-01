// How heavy a page's pictures are for a phone (src/browser/pace.ts), by what its connection carries.
import { expect, test } from "bun:test";
import { Pace } from "../src/browser/pace";
import { FrameFeed } from "../src/browser/feed";

/** Pictures one after another over a connection, `bytes` by the weight then. */
function run(p: Pace, clock: { now: number }, link: { kbps: number; trip: number }, n: number) {
    for (let i = 0; i < n; i++) {
        const bytes = [250_000, 45_000, 28_000][p.weight]!;
        const at = clock.now;
        clock.now += link.trip + (bytes * 8) / link.kbps;
        p.took(bytes, at, link.trip);
    }
}

test("light on a slow connection, as they are on a fast one however far away it is", () => {
    for (const [link, weight] of [[{ kbps: 400, trip: 300 }, 2], [{ kbps: 3000, trip: 120 }, 1], [{ kbps: 40_000, trip: 250 }, 0], [{ kbps: 100_000, trip: 5 }, 0]] as const) {
        const clock = { now: 0 };
        const p = new Pace(() => clock.now);
        expect(p.weight).toBe(1);
        run(p, clock, link, 30);
        expect(p.weight).toBe(weight);
    }
});

test("still light where a word waits in line behind the pictures, and so seems to take long", () => {
    for (const bytes of [32_000, 120_000]) {
        const clock = { now: 0 };
        const p = new Pace(() => clock.now);
        for (let i = 0; i < 30; i++) {
            const at = clock.now;
            clock.now += 450 + (bytes * 8) / 400;
            p.took(bytes, at, 2800);
        }
        expect(p.weight).toBe(2);
    }
});

test("a connection at a boundary doesn't change it back and forth", () => {
    const clock = { now: 0 };
    const p = new Pace(() => clock.now);
    let changes = 0;
    for (let i = 0; i < 200; i++) {
        const was = p.weight;
        run(p, clock, { kbps: i % 2 ? 1350 : 1700, trip: 100 }, 1);
        if (p.weight !== was) changes++;
    }
    expect(changes).toBeLessThan(2);
});

test("two pictures on their way only where most of the time is the way there", () => {
    const clock = { now: 0 };
    const near = new Pace(() => clock.now), far = new Pace(() => clock.now);
    run(near, clock, { kbps: 400, trip: 100 }, 5);
    run(far, clock, { kbps: 20_000, trip: 200 }, 5);
    expect([near.atOnce, far.atOnce]).toEqual([1, 2]);
    const got: number[] = [];
    const feed = new FrameFeed<number>();
    const key = {};
    feed.add(key, (f) => got.push(f));
    feed.allow(key, 2);
    for (const f of [1, 2, 3]) feed.push(f);
    expect(got).toEqual([1, 2]);
});

test("fewer at once than are on their way: the next waits for those too", () => {
    const got: { f: number; id: string }[] = [];
    const feed = new FrameFeed<number>();
    const key = {};
    feed.add(key, (f, id) => got.push({ f, id }));
    feed.allow(key, 2);
    for (const f of [1, 2, 3]) feed.push(f);
    feed.allow(key, 1);
    feed.ack(key, got[0]!.id);
    expect(got.map((g) => g.f)).toEqual([1, 2]);
    feed.ack(key, got[1]!.id);
    expect(got.map((g) => g.f)).toEqual([1, 2, 3]);
});

test("light within two pictures when a fast connection turns slow, and heavy again when it's back", () => {
    const clock = { now: 0 };
    const p = new Pace(() => clock.now);
    const fast = { kbps: 20_000, trip: 70 };
    run(p, clock, fast, 40);
    expect(p.weight).toBe(0);
    run(p, clock, { kbps: 400, trip: 450 }, 2);
    expect(p.weight).toBe(2);
    const at = clock.now;
    while (p.weight) run(p, clock, fast, 1);
    expect(clock.now - at).toBeLessThan(8000);
});
