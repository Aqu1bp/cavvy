// Cost depends on what's on screen, not on how long the session is (docs/performance-plan.md). Each thing the app does
// with a session, done to a session of 3,000 items and to one of 30,000 (scripts/perf-thread.ts), counted rather than
// timed: what it sends the window, what the server reads from disk and keeps in memory. The big one may cost no more
// than the small one, give or take.
//
// test.failing: a target the app doesn't meet yet, with what will meet it. It fails once it's met: make it a test then.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { heapStats } from "bun:jsc";
import { isolate, tempDir } from "./helpers/isolate";
import { numberOfDFGCompiles, memoryUsage } from "bun:jsc";
import { paths } from "./helpers/heap-path";

const iso = isolate();
const { startMockLlm } = await import("../scripts/mock-llm");
const { startServer } = await import("../src/server/server");
const { writeThread } = await import("../scripts/perf-thread");
// The window's own numbers, not copies: a change to them is measured here too. Opened as a window opens one with
// work shown folded (the default: gui/src/state/app.ts opening).
const { OPEN_TURNS, OPEN_BYTES } = await import("../gui/src/state/app");
const { findKeeping } = await import("../src/server/runtime");
const { Session } = await import("../src/agent/session");
const { checkpointing } = await import("../src/agent/session-checkpoint");
const { findSessionAnywhere } = await import("../src/agent/session-list");
const { uiLogFile } = await import("../src/server/history");
const { imageKey, readKept, toolImagesDir } = await import("../src/server/tool-images");
// What Find searches, let go of soon after it was used (as it is a while after: runtime.ts findKeeping).
const keptFor = findKeeping.ms;
findKeeping.ms = 300;

const SMALL = 3_000;
const LARGE = 30_000;
/** The big session's cost may be this much more than the small one's, and this many bytes. */
const RATIO = 1.25;
const SLACK = 64 * 1024;

let srv: Awaited<ReturnType<typeof startServer>>;
let mock: ReturnType<typeof startMockLlm>;
let ws: WebSocket;
let seq = 0;
const replies = new Map<number, (v: { msg: any; bytes: number }) => void>();
let opsBytes = 0;
const call = (method: string, params: unknown) => new Promise<{ msg: any; bytes: number }>((r) => {
    const id = ++seq;
    replies.set(id, r);
    ws.send(JSON.stringify({ id, method, params }));
});
const ok = async (method: string, params: unknown) => {
    const r = await call(method, params);
    if (r.msg.error) throw new Error(`${method}: ${r.msg.error.message}`);
    return r;
};

/** Bytes this process has read from files since it started (Linux), or undefined where that isn't known. */
const readSoFar = () => (existsSync("/proc/self/io") ? Number(/rchar: (\d+)/.exec(readFileSync("/proc/self/io", "utf8"))?.[1]) : undefined);
/** What the server's JavaScript keeps, after full collections: the process's resident size moves with the allocator. */
const heap = () => {
    // One collection can leave what a finalizer let go of for the next.
    for (let i = 0; i < 3; i++) Bun.gc(true);
    return heapStats().heapSize;
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;
/** Once the server has let a closed session go (its turns stored, its files released): engine.ts unload. */
const unloaded = async (id: string) => {
    const closing = (srv.engine as any).closing as Map<string, Promise<void>>;
    while (closing.has(id)) await closing.get(id);
    expect(srv.engine.runtimes.has(id)).toBe(false);
};
/**
 * The heap once it's steady: within 64 KB for a second, at most 8 s. Read at once, the
 * session before was still letting go of what it kept (closed, its turns stored): the next one's baseline was high by
 * that, and what it kept read 4 MB less than nothing.
 */
const settledHeap = async () => {
    let last = heap();
    for (let i = 0, steady = 0; i < 80 && steady < 10; i++) {
        await Bun.sleep(100);
        const now = heap();
        steady = Math.abs(now - last) < 64 * 1024 ? steady + 1 : 0;
        last = now;
    }
    return last;
};
/**
 * The heap once the collector has let `dropped` go: what the server has just let go of can still be reached for a
 * while, and a reading taken then has it in. Measured on Linux with CI's Bun (1.4.4):
 * - A closed session was still there at a reading taken at once, 24 times of 24 before #416, for 0.2 to 0.8 s: words
 *   left on the stack, which the collector takes for pointers, reached it. Read then, what a session kept came to
 *   nothing, whatever its size.
 * - What Find kept was still there after openDone dropped it in some readings: 7.7 MB more for a 30,000-item session
 *   of Cavvy's own models, 11.4 MB for a Claude Code one. Three such samples of five failed the check on CI.
 * - A closed session was still there after 2 s, 5 readings of 10 on CI (#439). In 4 heap snapshots of 4 taken while one
 *   was (locally, in CI's shard), it was reachable from root JITWorkList, the JIT's queue of compiles. A function
 *   reaching its tier-up to the DFG puts the finished ones in place (JSC operationOptimize), and nothing here did.
 *   finishCompiles does, before each look: run when one was late, it went within 50 ms, 5 times of 5; the same looks
 *   without it, 0 of 7.
 * Waited for at most WAIT_GONE_MS, and whether it went is said with the reading (`gone`): a reading with it in says
 * nothing was kept.
 */
const WAIT_GONE_MS = 2000;
/** A new function each time, run until it tiers up: one that has doesn't again, nor one with the same source. */
let compiles = 0;
let lastFn: any;
const finishCompiles = () => (lastFn = new Function(`let s = ${compiles++}; for (let i = 0; i < 200000; i++) s = (s + i) | 0; return s;`))();
const heapWithout = async (dropped: WeakRef<object>, what: string) => {
    const until = performance.now() + WAIT_GONE_MS;
    for (let first = true; ; first = false) {
        finishCompiles();
        Bun.gc(true);
        if (!dropped.deref()) break;
        if (first) waited[what] = (waited[what] ?? 0) + 1;
        if (performance.now() >= until) {
            late[what] = (late[what] ?? 0) + 1;
            const at = performance.now();
            await Bun.sleep(1);
            console.log("LATE tier", numberOfDFGCompiles(lastFn), compiles, JSON.stringify(memoryUsage()));
            console.log("LATE", what, JSON.stringify(paths("Runtime")));
            const tries: Record<string, number | boolean> = {};
            const go = async (name: string, ms: number, f: () => void) => {
                const t = performance.now();
                while (dropped.deref() && performance.now() - t < ms) { f(); Bun.gc(true); await Bun.sleep(10); }
                tries[name] = dropped.deref() ? false : Math.round(performance.now() - t);
                await Bun.sleep(1);
            };
            await go("finishCompiles", 1500, finishCompiles);
            if (dropped.deref()) await go("wait", 3000, () => {});
            if (dropped.deref()) await go("shrink", 1000, () => Bun.shrink());
            console.log("FREED", JSON.stringify(tries), Math.round(performance.now() - at));
            break;
        }
        // Looked at, it's held until this job is over: out to the event loop and back.
        await Bun.sleep(10);
    }
    return { heap: heap(), gone: !dropped.deref() };
};
/** How many readings had to wait, and how many were taken with it still there, for whoever reads the log. */
const waited: Record<string, number> = {};
const late: Record<string, number> = {};

interface Cost { openSent: number; findSent: number; rewindSent?: number; sendSent?: number; readOnSend?: number; readOnOpen?: number; keptAfterOpen: number; keptOpen: number; readOnReopen?: number; keptAfterReopen: number; openMs: number; reopenMs: number }

async function costs(kind: "cli" | "native", items: number): Promise<Cost> {
    const cwd = join(tempDir(`cavvy-perf-size-${kind}-`), "project");
    mkdirSync(cwd, { recursive: true });
    const t = writeThread({ cwd, items, kind, seed: 7 });
    const before = await settledHeap();
    const read0 = readSoFar();
    // As the window opens one (gui/src/state/app.ts: OPEN_TURNS, OPEN_BYTES).
    let at = performance.now();
    const open = await ok("session.open", { id: t.id, last: OPEN_TURNS, budget: OPEN_BYTES, fold: true });
    const openMs = performance.now() - at;
    const read1 = readSoFar();
    const kept = heap() - before;
    expect(open.msg.result.earlier).toBeGreaterThan(0);
    // Find, in the turns the window doesn't have (session.find): a query found once, whatever the session's size.
    const find = await ok("session.find", { id: t.id, query: "Turn 7:", before: open.msg.result.turns[0].id });
    expect(find.msg.result.matches).toHaveLength(1);
    let rewindSent: number | undefined;
    let sendSent: number | undefined;
    let readOnSend: number | undefined;
    if (kind === "native") {
        // Back to before the last prompt.
        const last = open.msg.result.turns.at(-1).pos.index as number;
        const plan = await ok("session.rewindPlan", { id: t.id, index: last });
        opsBytes = 0;
        await ok("session.rewind", { id: t.id, index: last, planId: plan.msg.result.planId, code: false, conversation: true });
        await Bun.sleep(150);
        rewindSent = opsBytes;
        // A prompt, sent and answered (the mock model's reply): from the send to the turn's end.
        const rt = srv.engine.runtimes.get(t.id)!;
        opsBytes = 0;
        const read4 = readSoFar();
        await ok("session.send", { id: t.id, text: "Say hello" });
        for (let i = 0; i < 2000 && rt.idle; i++) await Bun.sleep(5);
        for (let i = 0; i < 2000 && !rt.idle; i++) await Bun.sleep(5);
        const read5 = readSoFar();
        sendSent = opsBytes;
        readOnSend = read4 === undefined || read5 === undefined ? undefined : read5 - read4;
    }
    await ok("session.close", { id: t.id });
    // Opened again (its turns stored as it was let go of: src/server/turn-store.ts), twice: what it keeps is the less
    // of the two (the heap after a collection still moves by a megabyte or so from one open to the next).
    let reopen: { read?: number; kept: number; ms: number } | undefined;
    for (let i = 0; i < 2; i++) {
        const before2 = heap();
        const read2 = readSoFar();
        at = performance.now();
        await ok("session.open", { id: t.id, last: OPEN_TURNS, budget: OPEN_BYTES, fold: true });
        const ms = performance.now() - at;
        const read3 = readSoFar();
        const kept2 = heap() - before2;
        await ok("session.close", { id: t.id });
        reopen ??= { read: read2 === undefined || read3 === undefined ? undefined : read3 - read2, kept: kept2, ms };
        reopen.kept = Math.min(reopen.kept, kept2);
    }
    await unloaded(t.id);
    return {
        openSent: open.bytes, findSent: find.bytes, rewindSent, sendSent, readOnSend, readOnOpen: read0 === undefined || read1 === undefined ? undefined : read1 - read0, keptAfterOpen: kept, keptOpen: 0,
        readOnReopen: reopen!.read, keptAfterReopen: reopen!.kept, openMs, reopenMs: reopen!.ms,
    };
}

/**
 * What the server keeps while a session is open, opened for the first time (its turns built and put in its store
 * after it opens) and searched with Find (what Find kept let go of, as it is findKeeping.ms after): the heap then less
 * the heap once it's closed and let go of. Not less the heap before it opened: the engine still counts some of what
 * earlier sessions let go of until something allocates enough to collect it, and opening does (the heap before read
 * up to 2 MB high, once 53 MB with a JIT compile pending), where closing doesn't (within 0.1 MB from one to the next).
 *
 * Each reading waits for what was just dropped to be collected (heapWithout): what Find kept before the first, the
 * closed session before the second. Undefined where either was still there: with it in, the reading isn't of this.
 */
async function keptOpen(kind: "cli" | "native", items: number): Promise<number | undefined> {
    const cwd = join(tempDir(`cavvy-perf-kept-${kind}-`), "project");
    mkdirSync(cwd, { recursive: true });
    const t = writeThread({ cwd, items, kind, seed: 7 });
    const open = await ok("session.open", { id: t.id, last: OPEN_TURNS, budget: OPEN_BYTES, fold: true });
    // What Find fills, taken before it does: findKeeping.ms after, the session has another in its place.
    const found = new WeakRef((srv.engine.runtimes.get(t.id)!.transcript as unknown as { findCache: object }).findCache);
    const find = await ok("session.find", { id: t.id, query: "Turn 7:", before: open.msg.result.turns[0].id });
    expect(find.msg.result.matches).toHaveLength(1);
    await srv.engine.runtimes.get(t.id)!.transcript.openDone();
    const opened = await heapWithout(found, "what Find kept");
    const session = new WeakRef<object>(srv.engine.runtimes.get(t.id)!);
    await ok("session.close", { id: t.id });
    await unloaded(t.id);
    const closed = await heapWithout(session, "the closed session");
    return opened.gone && closed.gone ? opened.heap - closed.heap : undefined;
}
/**
 * The samples' median, each one that couldn't be taken (keptOpen) counted as `missing`: the least there could be for a
 * small session and the most for a large one, so the check is no easier for them. None where most couldn't be taken,
 * and a check on it fails.
 */
const keptFigure = (xs: number[], missing: number) => (xs.length > KEPT_SAMPLES / 2 ? median([...xs, ...Array<number>(KEPT_SAMPLES - xs.length).fill(missing)]) : NaN);
/** Each session's first open, this many times (a new one each time): the heap after a collection moves by a megabyte or so from one to the next. */
const KEPT_SAMPLES = 20;

const measured: Record<string, { small: Cost; large: Cost }> = {};
const within = (small: number, large: number) => large <= small * RATIO + SLACK;
/**
 * What the server keeps, measured from its heap after a collection, moves by a megabyte or two from one open to the
 * next (once -3.8 MB, on an M5): within this of the small session's, the same. The goal is no more than 10 MB above a
 * short session's (docs/performance-plan.md).
 */
const HEAP_SLACK = 2 * 1024 * 1024;
const keptWithin = (small: number, large: number) => large <= Math.max(small, 0) * RATIO + HEAP_SLACK;

beforeAll(async () => {
    mock = startMockLlm({ delayMs: 1 });
    mkdirSync(iso.home, { recursive: true });
    writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
    writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));
    const TOKEN = "perf-size-token-0123456789";
    srv = await startServer({ token: TOKEN });
    ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { protocols: ["cavvy.v1", `auth.${TOKEN}`] } as any);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    ws.onmessage = (m) => {
        const text = String(m.data);
        const msg = JSON.parse(text);
        if (msg.id) {
            replies.get(msg.id)?.({ msg, bytes: Buffer.byteLength(text) });
            replies.delete(msg.id);
        } else if (msg.event?.type === "session.ops") opsBytes += Buffer.byteLength(text);
    };
    for (const kind of ["cli", "native"] as const) measured[kind] = { small: await costs(kind, SMALL), large: await costs(kind, LARGE) };
    // Small and large in turn, so what the process drifts by over the run falls on both.
    const kept: Record<string, { small: number[]; large: number[] }> = { cli: { small: [], large: [] }, native: { small: [], large: [] } };
    for (let i = 0; i < KEPT_SAMPLES; i++) {
        for (const kind of ["cli", "native"] as const) {
            for (const [size, items] of [["small", SMALL], ["large", LARGE]] as const) {
                const sample = await keptOpen(kind, items);
                if (sample !== undefined) kept[kind]![size].push(sample);
            }
        }
    }
    for (const kind of ["cli", "native"] as const) {
        measured[kind]!.small.keptOpen = keptFigure(kept[kind]!.small, -Infinity);
        measured[kind]!.large.keptOpen = keptFigure(kept[kind]!.large, Infinity);
    }
    console.log(JSON.stringify({ keptOpenSamples: kept, waited, late }));
    console.log("TIER end", numberOfDFGCompiles(lastFn), compiles);
    // What it came to, for whoever reads the log (and the PR that changes it).
    console.log(JSON.stringify(measured));
}, 600_000);

afterAll(async () => {
    // Other test files run in the same process (a CI shard): as it was.
    findKeeping.ms = keptFor;
    ws?.close();
    await srv?.stop();
    mock?.stop();
    iso.cleanup();
});

describe("a session of one of Cavvy's own models", () => {
    test("opening it sends its last turns, whatever came before", () => {
        const { small, large } = measured.native!;
        expect(within(small.openSent, large.openSent)).toBe(true);
    });
    test("a rewind sends its last turns, not all of them", () => {
        const { small, large } = measured.native!;
        expect(within(small.rewindSent!, large.rewindSent!)).toBe(true);
    });
    // The prompt and its answer, whatever came before them (Linux: 13 KB read for 3,000 items and for 100,000).
    test("a send sends its own turn", () => {
        const { small, large } = measured.native!;
        expect(small.sendSent).toBeGreaterThan(0);
        expect(within(small.sendSent!, large.sendSent!)).toBe(true);
    });
    test.skipIf(!existsSync("/proc/self/io"))("a send reads what its turn needs", () => {
        const { small, large } = measured.native!;
        expect(small.readOnSend).toBeDefined();
        expect(within(small.readOnSend!, large.readOnSend!)).toBe(true);
    });
    // Open, its turns beyond the latest in its store (put there a slice at a time after it opens), and what Find
    // searches let go of a while after it's used (runtime.ts findKeeping: 30 MB for 100,000 items).
    test("open, the server keeps what's on screen", () => {
        const { small, large } = measured.native!;
        expect(keptWithin(small.keptOpen, large.keptOpen)).toBe(true);
    });
    // Opened again, its turns come from its store (src/server/turn-store.ts): only the latest are built.
    test("opening it again keeps in the server what's on screen", () => {
        const { small, large } = measured.native!;
        expect(keptWithin(small.keptAfterReopen, large.keptAfterReopen)).toBe(true);
    });
    // Its log from its checkpoint on (agent/session.ts: what reading it came to, kept as it was read).
    // Counted from /proc/self/io: Linux only (CI's).
    test.skipIf(!existsSync("/proc/self/io"))("opening it again reads what's on screen", () => {
        const { small, large } = measured.native!;
        expect(small.readOnReopen).toBeDefined();
        expect(within(small.readOnReopen!, large.readOnReopen!)).toBe(true);
    });
    test("finding in it sends what's found, not every turn", () => {
        const { small, large } = measured.native!;
        expect(within(small.findSent, large.findSent)).toBe(true);
    });
});

describe("a Claude Code session", () => {
    // Whole, the sub-agents of the turns it sends and any still running; the rest counted (agentsMore), and listed
    // as the panel's Finished fold shows them (session.agentList). Every one listed was 232 of the 576 KB it sent.
    test("opening it sends its last turns and their sub-agents, whatever came before", () => {
        const { small, large } = measured.cli!;
        expect(within(small.openSent, large.openSent)).toBe(true);
    });
    // Opened again, its turns and sub-agents come from its store, and its messages (a Claude Code session's aren't
    // compacted here: every reply's text) from its checkpoint's digest of them, read only as they're asked for. Its log
    // was read whole and its history kept: 1 MB read and 2 MB kept at 3,000 items, 4.7 and 6.7 at 30,000.
    test("opening it again keeps in the server what's on screen", () => {
        const { small, large } = measured.cli!;
        expect(keptWithin(small.keptAfterReopen, large.keptAfterReopen)).toBe(true);
    });
    // Counted from /proc/self/io: Linux only (CI's).
    test.skipIf(!existsSync("/proc/self/io"))("opening it again reads what's on screen", () => {
        const { small, large } = measured.cli!;
        expect(small.readOnReopen).toBeDefined();
        expect(within(small.readOnReopen!, large.readOnReopen!)).toBe(true);
    });
    // Opened again from its digest, its messages aren't read: not to see whether a turn was cut off where nothing was
    // left running (imported, src/server/cli-import.ts writes its turns done, never started: they were, at every open),
    // nor for its last prompt's images, which the window asks for as it shows it.
    for (const imported of [false, true]) {
        test(`opening ${imported ? "an imported one" : "one"} again doesn't read its messages`, async () => {
            const cwd = join(tempDir("cavvy-perf-size-reopen-"), "project");
            mkdirSync(cwd, { recursive: true });
            const t = writeThread({ cwd, items: SMALL, kind: "cli", seed: 9 });
            const log = uiLogFile(t.file, t.id);
            if (imported) writeFileSync(log, readFileSync(log, "utf8").split("\n").filter((l) => !l.startsWith('{"t":"turn"') || JSON.parse(l).status !== undefined).join("\n"));
            // A prompt with an image, a turn before the last.
            const image = { type: "image", mediaType: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" } as const;
            const s = Session.load(t.file);
            const imageAt = s.messageCount;
            s.push({ role: "user", content: [{ type: "text", text: "Look at this" }, image], meta: { kind: "prompt" } } as never);
            s.push({ role: "assistant", provider: "mock", model: "m", stopReason: "end_turn", content: [{ type: "text", text: "Seen." }] } as never);
            s.push({ role: "user", content: [{ type: "text", text: "And then?" }], meta: { kind: "prompt" } } as never);
            s.push({ role: "assistant", provider: "mock", model: "m", stopReason: "end_turn", content: [{ type: "text", text: "Done." }] } as never);
            s.release();
            // Read from a checkpoint (one this short has none).
            const was = checkpointing.after;
            checkpointing.after = 1;
            const store = join(dirname(t.file), "turns", `${t.id}.json`);
            try {
                await ok("session.open", { id: t.id, last: OPEN_TURNS, budget: OPEN_BYTES, fold: true });
                // Its turns stored, a slice at a time after it opened, as it's let go of.
                for (let i = 0; i < 500 && !existsSync(store); i++) {
                    await Bun.sleep(10);
                    if (i % 50 === 49) {
                        await ok("session.close", { id: t.id });
                        await ok("session.open", { id: t.id, last: OPEN_TURNS, budget: OPEN_BYTES, fold: true });
                    }
                }
                await ok("session.close", { id: t.id });
            } finally {
                checkpointing.after = was;
            }
            for (let i = 0; i < 200 && !existsSync(store); i++) await Bun.sleep(10);
            expect(existsSync(store)).toBe(true);
            const proto = Session.prototype as unknown as { readMessages(): void };
            const read = proto.readMessages;
            let reads = 0;
            proto.readMessages = function (this: unknown) {
                reads++;

                return read.call(this);
            };
            try {
                const opened = await ok("session.open", { id: t.id, last: OPEN_TURNS, budget: OPEN_BYTES, fold: true });
                if (!imported) {
                    const pos = opened.msg.result.turns.findLast((x: { pos?: { seg: number } }) => x.pos && x.pos.seg >= 0).pos;
                    await ok("session.promptImages", { id: t.id, ...pos });
                }
                await ok("session.close", { id: t.id });
                expect(reads).toBe(0);
                // An earlier prompt's images: read once, and kept from then on.
                for (const time of [1, 2]) {
                    reads = 0;
                    await ok("session.open", { id: t.id, last: OPEN_TURNS, budget: OPEN_BYTES, fold: true });
                    const got = await ok("session.promptImages", { id: t.id, seg: 0, index: imageAt });
                    expect(got.msg.result.images).toEqual([{ mediaType: image.mediaType, data: image.data }]);
                    await ok("session.close", { id: t.id });
                    expect(reads).toBe(time === 1 ? 1 : 0);
                }
            } finally {
                proto.readMessages = read;
            }
        });
    }
    // A prompt's images, kept as it's sent: shown again in a session opened from a digest of its messages, they're
    // read from where they're kept (as an earlier prompt's are above, once read), not from every message.
    test("a prompt's images sent from the window are kept beside the session", async () => {
        const cwd = join(tempDir("cavvy-perf-size-sent-"), "project");
        mkdirSync(cwd, { recursive: true });
        const created = await ok("session.create", { cwd });
        const id = created.msg.result.state.id as string;
        const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
        await ok("session.send", { id, text: "look at this", images: [{ mediaType: "image/png", data: png }] });
        let file: string | undefined;
        for (let i = 0; i < 500 && !(file = findSessionAnywhere(id)); i++) await Bun.sleep(10);
        const key = imageKey({ mediaType: "image/png", data: png })!;
        for (let i = 0; i < 500 && !readKept(toolImagesDir(file!, id), key); i++) await Bun.sleep(10);
        expect(readKept(toolImagesDir(file!, id), key)).toEqual({ mediaType: "image/png", data: png });
        await ok("session.close", { id });
    });
    // A stub of every turn is in it too (its history, read whole the first time, isn't kept): 0.95 MB at 3,000 items,
    // 2.5 at 30,000.
    test("open, the server keeps what's on screen", () => {
        const { small, large } = measured.cli!;
        expect(keptWithin(small.keptOpen, large.keptOpen)).toBe(true);
    });
    test("finding in it sends what's found, not every turn", () => {
        const { small, large } = measured.cli!;
        expect(within(small.findSent, large.findSent)).toBe(true);
    });
});

// A session whose GUI log passes 2 GiB (whole files written, long diffs, sub-agents that run long: the worst the app
// keeps of each) opens with all its steps: the log was read into one string, which can't be that long, and the read's
// failure was taken for an empty log. It writes 2.3 GB and takes a while: set CAVVY_PERF_HUGE=1 to run it. (100,000
// items came to 1.9 GB, under 2 GiB: it passed as failing without ever reaching what it's about.)
(process.env.CAVVY_PERF_HUGE ? test : test.skip)("a session whose log passes 2 GiB opens with its work", async () => {
    const cwd = join(tempDir("cavvy-perf-huge-"), "project");
    mkdirSync(cwd, { recursive: true });
    const t = writeThread({ cwd, items: 120_000, kind: "cli", heavy: true, seed: 3 });
    expect(t.uiBytes).toBeGreaterThan(2 ** 31);
    // As the window opens one (gui/src/state/app.ts: OPEN_TURNS, OPEN_BYTES).
    const open = await ok("session.open", { id: t.id, last: OPEN_TURNS, budget: OPEN_BYTES, fold: true });
    const tools = (open.msg.result.turns as { blocks: { t: string }[] }[]).flatMap((x) => x.blocks).filter((b) => b.t === "tool");
    expect(tools.length).toBeGreaterThan(100);
}, 600_000);
