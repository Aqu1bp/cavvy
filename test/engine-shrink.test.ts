// The server hands memory back once no turn has run for a while (Engine.idleNow): once, after the last turn ends or a
// session with one running is let go, and not while any turn runs. And a while after a session closes with none running
// (Engine.closedNow), or after Usage was last read (Engine.readUsage).

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const home = mkdtempSync(join(tmpdir(), "cavvy-shrink-"));
process.env.CAVVY_HOME = home;
const { Engine } = await import("../src/server/engine");
const real = Bun.shrink;
let shrinks = 0;
beforeAll(() => {
    (Bun as { shrink: () => void }).shrink = () => void shrinks++;
});
afterAll(() => {
    (Bun as { shrink: () => void }).shrink = real;
    rmSync(home, { recursive: true, force: true });
});

const IDLE = 40;
const rt = (id: string) => ({ id }) as unknown as Parameters<InstanceType<typeof Engine>["turnRunning"]>[0];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("memory is handed back once no turn has run for a while, not while one runs", async () => {
    const engine = new Engine({ listModels: async () => [], shrinkIdleMs: IDLE });
    const [a, b] = [rt("a"), rt("b")];
    engine.turnRunning(a, true);
    engine.turnRunning(b, true);
    engine.turnRunning(a, false);
    await wait(IDLE * 3);
    // b still runs.
    expect(shrinks).toBe(0);
    engine.turnRunning(b, false);
    await wait(IDLE * 3);
    expect(shrinks).toBe(1);
    // Once for a quiet spell, however long it lasts.
    await wait(IDLE * 3);
    expect(shrinks).toBe(1);
    // A turn starting before the wait is over puts it off.
    engine.turnRunning(a, true);
    engine.turnRunning(a, false);
    await wait(IDLE / 2);
    engine.turnRunning(a, true);
    await wait(IDLE * 3);
    expect(shrinks).toBe(1);
    engine.turnRunning(a, false);
    await wait(IDLE * 3);
    expect(shrinks).toBe(2);
    await engine.stop();
});

test("a stopping server doesn't", async () => {
    const before = shrinks;
    const engine = new Engine({ listModels: async () => [], shrinkIdleMs: IDLE });
    engine.turnRunning(rt("a"), true);
    engine.turnRunning(rt("a"), false);
    await engine.stop();
    await wait(IDLE * 3);
    expect(shrinks).toBe(before);
});

test("a session closing with no turn running hands memory back after a while, once for closes close together", async () => {
    const before = shrinks;
    const engine = new Engine({ listModels: async () => [], shrinkIdleMs: IDLE * 10, shrinkClosedMs: IDLE });
    const closed = () => (engine as unknown as { closedNow(): void }).closedNow();
    closed();
    await wait(IDLE / 2);
    closed();
    await wait(IDLE * 3);
    expect(shrinks).toBe(before + 1);
    await wait(IDLE * 3);
    expect(shrinks).toBe(before + 1);
    // Not while a turn runs.
    engine.turnRunning(rt("a"), true);
    closed();
    await wait(IDLE * 3);
    expect(shrinks).toBe(before + 1);
    // A turn's wait isn't cut short by a close.
    engine.turnRunning(rt("a"), false);
    closed();
    await wait(IDLE * 3);
    expect(shrinks).toBe(before + 1);
    await wait(IDLE * 10);
    expect(shrinks).toBe(before + 2);
    await engine.stop();
});

test("memory is handed back a while after Usage was last read, its records let go", async () => {
    const was = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME };
    process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
    process.env.CODEX_HOME = join(home, "codex");
    const engine = new Engine({ listModels: async () => [], shrinkClosedMs: IDLE, usageKeepMs: IDLE * 4 });
    const read = () => engine.handle({} as never, "usage.summary", { days: 1, alone: true } as never);
    try {
        const before = shrinks;
        await read();
        await wait(IDLE * 2);
        // Read again meanwhile: the wait starts over.
        await read();
        await wait(IDLE * 3);
        expect(shrinks).toBe(before);
        for (let i = 0; shrinks === before && i < 100; i++) await wait(IDLE);
        expect(shrinks).toBe(before + 1);
        // A stopping server leaves it.
        await read();
        await engine.stop();
        await wait(IDLE * 8);
        expect(shrinks).toBe(before + 1);
    } finally {
        for (const [k, v] of [["CLAUDE_CONFIG_DIR", was.claude], ["CODEX_HOME", was.codex]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
        await engine.stop();
    }
});
