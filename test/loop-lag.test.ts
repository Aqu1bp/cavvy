import { expect, test } from "bun:test";
import { loopLag } from "../src/server/loop-lag";

const ticks = () => new Promise((r) => setTimeout(r, 60));

// A stall says whether the server was working through it or waiting: what the ramp's slowest moments need to be read.
test("a stall says whether the server was working or waiting through it", async () => {
    loopLag({ reset: true });
    await ticks();
    const busyUntil = performance.now() + 150;
    while (performance.now() < busyUntil);
    await ticks();
    const busy = loopLag().worst[0]!;
    expect(busy.ms).toBeGreaterThan(100);

    loopLag({ reset: true });
    await ticks();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    await ticks();
    const idle = loopLag().worst[0]!;
    expect(idle.ms).toBeGreaterThan(100);
    expect(idle.cpuMs!).toBeLessThan(idle.ms * 0.3);
    expect(idle.waits! + idle.preempted!).toBeGreaterThan(0);
    // Working through it, it used the CPU it got: on a busy machine (other tests running) that's less than half of
    // the stall, but well over what waiting used.
    expect(busy.cpuMs!).toBeGreaterThan(Math.max(10, idle.cpuMs! * 3));
});

// The CPU is the server thread's: another thread of the process working through the stall (here a worker; in a
// server the GC or the JIT) doesn't make the server's stall read as working.
test("another thread working through a stall isn't the server working", async () => {
    const stop = new Int32Array(new SharedArrayBuffer(4));
    const spin = `onmessage = ({ data }) => { postMessage(0); while (Atomics.load(data, 0) === 0); };`;
    const worker = new Worker(URL.createObjectURL(new Blob([spin], { type: "application/javascript" })));
    try {
        await new Promise((r) => {
            worker.onmessage = r;
            worker.postMessage(stop);
        });
        loopLag({ reset: true });
        await ticks();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        await ticks();
        const idle = loopLag().worst[0]!;
        expect(idle.ms).toBeGreaterThan(100);
        expect(idle.cpuMs!).toBeLessThan(idle.ms * 0.3);
    } finally {
        Atomics.store(stop, 0, 1);
        worker.terminate();
    }
});
