import { afterAll, expect, test } from "bun:test";
import { chmodSync, lstatSync, lutimesSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { acquireWatch, releaseWatch } = await import("../src/agent/folder-watch");
afterAll(() => iso.cleanup());

test("a watch kept on its worker is relied on once it's started, and has what changed once settled", async () => {
    const root = join(realpathSync(iso.home), "watched");
    mkdirSync(join(root, "a/b"), { recursive: true });
    const w = acquireWatch(root);
    try {
        // Not started yet: not relied on, and not taken for failed either.
        expect(w.healthy).toBe(false);
        expect(w.broken).toBe(false);
        await w.ready;
        expect(w.healthy).toBe(true);
        const gen = w.gen;
        // What was before it started isn't told apart: looked at whole.
        expect(w.changedSince(gen - 1)).toBeUndefined();
        writeFileSync(join(root, "a/b/file.txt"), "x");
        // No Git dir to mark in: settling waits a fixed moment, which an event can outlast. What's checked is that a
        // change made as soon as the watch is ready is told at all (on a Mac, before its stream is live, it never is).
        for (let i = 0; i < 40 && !w.changedSince(gen)?.includes("a/b/file.txt"); i++) await w.settle(50);
        expect(w.gen).toBeGreaterThan(gen);
        expect(w.changedSince(gen)).toContain("a/b/file.txt");
        // The same watch for the same folder.
        const again = acquireWatch(root);
        expect(again).toBe(w);
        releaseWatch(again);
    } finally {
        releaseWatch(w);
    }
});

test("in a repository, settling waits for the watch to have seen everything until now, not for a guessed time", async () => {
    const root = join(realpathSync(iso.home), "repo");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    // A marker a stopped process left behind (it ended between writing and removing it).
    writeFileSync(join(root, ".git", "cavvy-watch-sync-1-1-1"), "");
    utimesSync(join(root, ".git", "cavvy-watch-sync-1-1-1"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const w = acquireWatch(root);
    try {
        await w.ready;
        expect(w.healthy).toBe(true);
        expect(readdirSync(join(root, ".git")), "a stale marker is cleared as the watch starts").toEqual([]);
        for (let i = 0; i < 20; i++) {
            const gen = w.gen;
            writeFileSync(join(root, "src", `f${i}.ts`), String(i));
            // No time allowed for the event to come: the sync's own marker, seen after it, is what it waits for.
            await w.settle(0);
            expect(w.changedSince(gen)).toContain(`src/f${i}.ts`);
        }
        expect(w.healthy).toBe(true);
        // The markers are gone again, and none of them was taken for a change.
        expect(readdirSync(join(root, ".git"))).toEqual([]);
        const gen = w.gen;
        await w.settle(0);
        expect(w.gen).toBe(gen);
    } finally {
        releaseWatch(w);
    }
});

test("a link put where a sync's marker would go is never written through, and the sync still completes", async () => {
    // A sandboxed command can write in .git: it mustn't get the server to empty a file outside it.
    const root = join(realpathSync(iso.home), "linked");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    const victim = join(realpathSync(iso.home), "victim.txt");
    writeFileSync(victim, "keep me\n");
    // Every name a marker of this process could have had (process, watch and sync numbers), plus a stale one.
    const planted: string[] = [];
    for (let wid = 1; wid <= 30; wid++) {
        for (let seq = 1; seq <= 60; seq++) planted.push(`cavvy-watch-sync-${process.pid}-${wid}-${seq}`);
        for (let n = 0; n <= 40; n++) planted.push(`cavvy-watch-sync-${process.pid}-${wid}-live-${n}`);
    }
    for (const name of planted) symlinkSync(victim, join(root, ".git", name));
    const old = new Date(Date.now() - 60_000);
    symlinkSync(victim, join(root, ".git", "cavvy-watch-sync-stale"));
    lutimesSync(join(root, ".git", "cavvy-watch-sync-stale"), old, old);
    const w = acquireWatch(root);
    try {
        await w.ready;
        expect(w.healthy).toBe(true);
        for (let i = 0; i < 5; i++) {
            const gen = w.gen;
            writeFileSync(join(root, "src", `f${i}.ts`), String(i));
            await w.settle(0);
            expect(w.changedSince(gen)).toContain(`src/f${i}.ts`);
        }
        expect(w.healthy).toBe(true);
        expect(readFileSync(victim, "utf8")).toBe("keep me\n");
        // The stale link is removed (not what it points at); the others are left as they were.
        expect(readdirSync(join(root, ".git")).sort()).toEqual(planted.sort());
    } finally {
        releaseWatch(w);
    }
});

test("a process's first watch is ready only once it's live: a change made at once is told", async () => {
    // Fresh processes, as the app's first watch after a launch: on a Mac, a change made before a new watch's stream is
    // live is never told, so ready waits for it to be (a marker in a repository, its .git file in a linked worktree, a
    // moment elsewhere).
    const script = (root: string) => `
        const { mkdirSync, writeFileSync } = require("fs");
        const { join } = require("path");
        const { acquireWatch, releaseWatch } = await import(${JSON.stringify(join(import.meta.dir, "../src/agent/folder-watch"))});
        const w = acquireWatch(${JSON.stringify(root)});
        await w.ready;
        const gen = w.gen;
        writeFileSync(join(${JSON.stringify(root)}, "now.txt"), "x");
        let seen = false;
        for (let i = 0; i < 40 && !seen; i++) { await w.settle(50); seen = !!w.changedSince(gen)?.includes("now.txt"); }
        releaseWatch(w);
        console.log(JSON.stringify({ seen }));
        process.exit(0);`;
    for (const kind of ["repo", "plain", "worktree", "repo", "plain", "worktree", "repo", "plain", "worktree"]) {
        const root = join(realpathSync(iso.home), `first-${kind}-${Math.random().toString(36).slice(2)}`);
        mkdirSync(join(root, kind === "repo" ? ".git" : "src"), { recursive: true });
        if (kind === "worktree") writeFileSync(join(root, ".git"), "gitdir: /elsewhere/.git/worktrees/one\n");
        const run = Bun.spawnSync([process.execPath, "-e", script(root)], { timeout: 20_000, stdout: "pipe", stderr: "pipe" });
        expect({ kind, out: run.stdout.toString().trim(), err: run.stderr.toString().slice(0, 300) }).toEqual({ kind, out: JSON.stringify({ seen: true }), err: "" });
    }
}, 120_000);

test("a linked worktree's watch is live without the fixed wait, and leaves its .git file as it was", async () => {
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
        const root = join(realpathSync(iso.home), `linked-${i}`);
        mkdirSync(root);
        const link = join(root, ".git");
        writeFileSync(link, "gitdir: /elsewhere/.git/worktrees/one\n");
        chmodSync(link, 0o640);
        utimesSync(link, new Date(1_700_000_000_123), new Date(1_700_000_000_123));
        const at = performance.now();
        const w = acquireWatch(root);
        await w.ready;
        times.push(performance.now() - at);
        expect(w.healthy).toBe(true);
        const st = lstatSync(link);
        expect({ mode: st.mode & 0o777, mtime: st.mtimeMs, text: readFileSync(link, "utf8") }).toEqual({ mode: 0o640, mtime: 1_700_000_000_123, text: "gitdir: /elsewhere/.git/worktrees/one\n" });
        expect(readdirSync(root)).toEqual([".git"]);
        releaseWatch(w);
    }
    // The fixed wait is 250 ms every time; the quickest of five says whether it's still taken.
    expect(Math.min(...times)).toBeLessThan(200);
});

test("a link put where a worktree's .git file would be isn't followed", async () => {
    const root = join(realpathSync(iso.home), "linked-away");
    const other = join(realpathSync(iso.home), "not-its-own");
    mkdirSync(root);
    writeFileSync(other, "x");
    const before = lstatSync(other).ctimeMs;
    symlinkSync(other, join(root, ".git"));
    await Bun.sleep(5);
    const w = acquireWatch(root);
    await w.ready;
    expect(w.healthy).toBe(true);
    expect(lstatSync(other).ctimeMs).toBe(before);
    releaseWatch(w);
});

test("a folder that can't be watched says so, and is let go of for one started afresh", async () => {
    const w = acquireWatch(join(iso.home, "not-there"));
    await w.ready;
    expect(w.healthy).toBe(false);
    expect(w.broken).toBe(true);
    // Settling doesn't wait for a worker that has nothing to say.
    await w.settle(10);
    const next = acquireWatch(join(iso.home, "not-there"));
    expect(next).not.toBe(w);
    releaseWatch(next);
    releaseWatch(w);
});

test("a Bun whose watch can leave changes out isn't relied on", async () => {
    const { watchTrusted, WATCH_FROM_BUN } = await import("../src/agent/folder-watch");
    expect(watchTrusted(WATCH_FROM_BUN)).toBe(true);
    expect(watchTrusted("1.5.0")).toBe(true);
    expect(watchTrusted("1.3.14")).toBe(false);
    expect(watchTrusted("1.4.3")).toBe(false);
    // The one running the tests (CI's, the packaged app's) is relied on: what's above tests the watch itself.
    expect(watchTrusted()).toBe(true);
});
