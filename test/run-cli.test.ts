// runCli (src/backends/cli.ts): a short CLI command that's cancelled or runs out of time doesn't keep Cavvy waiting.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tempDir } from "./helpers/isolate";

const { runCli, stopTiming } = await import("../src/backends/cli");
const dir = tempDir("run-cli-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const script = (name: string, body: string) => {
    const p = join(dir, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
};

test("cancelled before it starts: not started", async () => {
    const marker = join(dir, "started");
    const bin = script("touch", `touch "${marker}"`);
    const c = new AbortController();
    c.abort();
    await expect(runCli(bin, [], { signal: c.signal })).rejects.toThrow(/Cancelled/);
    await Bun.sleep(100);
    expect(existsSync(marker)).toBe(false);
});

const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

test("one that ignores SIGTERM is killed, and one that left its pipes open isn't waited on; neither reads as a success", async () => {
    const saved = { ...stopTiming };
    Object.assign(stopTiming, { killMs: 200 });
    const pidFile = join(dir, "stubborn.pid");
    const leaverPid = join(dir, "leaver.pid");
    try {
        // Cancelled once it has written and ignores SIGTERM: a first launch can take a few hundred ms on a Mac.
        const stubborn = script("stubborn", `echo partial\ntrap '' TERM\necho $$ > "${pidFile}"\nwhile :; do sleep 0.05; done`);
        const c = new AbortController();
        const run = runCli(stubborn, [], { signal: c.signal });
        for (const until = Date.now() + 10_000; !readFileSync(pidFile, { flag: "a+", encoding: "utf8" }).endsWith("\n") && Date.now() < until; ) await Bun.sleep(10);
        let t = Date.now();
        c.abort();
        const r1 = await run;
        expect(Date.now() - t).toBeLessThan(2000);
        expect(r1.code).not.toBe(0);
        // What it wrote before it was stopped is kept.
        expect(r1.stdout).toContain("partial");
        expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
        // Gone with exit 0, but a process it started still holds its output: given up on once the kill's grace has
        // passed, and not a success (a status check would otherwise read an empty answer as one). The deadline leaves
        // it time to start and exit by itself.
        const leaver = script("leaver", `sleep 30 &\necho $! > "${leaverPid}"\necho started\nexit 0`);
        t = Date.now();
        const r2 = await runCli(leaver, [], { timeoutMs: 1000 });
        expect(Date.now() - t).toBeLessThan(3000);
        expect(r2).toMatchObject({ code: -1, stopped: "timeout" });
        expect(r2.stdout).toContain("started");
        process.kill(Number(readFileSync(leaverPid, "utf8")), "SIGKILL");
    } finally {
        Object.assign(stopTiming, saved);
    }
});

test("one that exited 0 by itself, whose helper keeps its output open a little past the deadline, is its own answer", async () => {
    const saved = { ...stopTiming };
    Object.assign(stopTiming, { killMs: 1500 });
    try {
        // The deadline leaves it time to start and exit by itself; its helper ends after the deadline, within the grace.
        const quick = script("quick", "echo done\n(sleep 1.4) &\nexit 0");
        const r = await runCli(quick, [], { timeoutMs: 1000 });
        expect(r).toEqual({ code: 0, stdout: "done\n", stderr: "" });
        // Stopped by us: it says so.
        const slow = script("slow", "echo begun\nsleep 5");
        const s = await runCli(slow, [], { timeoutMs: 100 });
        expect(s.stopped).toBe("timeout");
        expect(s.code).not.toBe(0);
    } finally {
        Object.assign(stopTiming, saved);
    }
});
