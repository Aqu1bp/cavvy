import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readdirSync, realpathSync, rmdirSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import type { TurnCapture } from "../src/agent/turn-record";
import type { PathState } from "../src/agent/index-scan";

const iso = isolate();
afterAll(() => iso.cleanup());
const { git, stillListed } = await import("../src/git/changes");
const { AT } = await import("../src/agent/index-scan");
const { narrowedEdits } = await import("../src/agent/snapshot-capture");
const { SnapshotStore } = await import("../src/agent/snapshot-store");
const { pathMap, SnapshotRepository } = await import("../src/agent/snapshot-paths");
const { classifyReflogMoves, transportBaseline } = await import("../src/agent/turn-baseline");

async function run(root: string, ...args: string[]) {
    const r = await git(root, ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
        privateEnv: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    if (r.code) throw new Error(r.err);
    return r.out.toString().trim();
}

async function repository() {
    const root = realpathSync(tempDir());
    await run(root, "init", "-q", "-b", "main", "--object-format=sha1");
    writeFileSync(join(root, "file"), "first\n");
    await run(root, "add", "file");
    await run(root, "commit", "-qm", "First");
    return root;
}

test("narrowed edits preserve the previous capture for fallback and honor dirty paths even when stat says clean", () => {
    const clean = { mode: "100644", oid: "1".repeat(40) };
    const state = (path: string): PathState => ({ path, tracked: true, kind: AT.file, stamp: [], clean });
    const base = {
        differs: new Map([["dirty", state("dirty")]]),
        gone: new Set(["back"]),
        skipped: pathMap({ constructor: "unreadable", other: "too big" }),
        skippedStamps: pathMap({ constructor: "before", other: "still" }),
    };
    const result: TurnCapture = { durationMs: 0, skipped: pathMap(), notes: [], incomplete: false };
    const edits = narrowedEdits(base, [state("dirty"), state("back"), state("constructor"), state("moved")], new Set(["moved"]), new Set(), result, new Set(["dirty"]));
    expect(edits.now.map((f) => f.path)).toEqual(["dirty"]);
    expect(edits.restore).toEqual(["back", "constructor", "moved"].map((path) => ({ path, ...clean })));
    expect(edits.gone.size).toBe(0);
    expect(result.skipped).toEqual({ other: "too big" });
    expect(result.skippedStamps).toEqual({ other: "still" });
    expect(base.gone.has("back")).toBe(true);
    expect(base.differs.get("dirty")?.clean).toEqual(clean);
    expect(base.skipped["constructor"]).toBe("unreadable");
    expect(base.skippedStamps["constructor"]).toBe("before");
});

test("a failed loose object rename leaves no temporary file and releases its storage reservation", async () => {
    const root = await repository();
    const store = new SnapshotStore(join(iso.home, "history"), new SnapshotRepository(root), { maxStoreBytes: 32 });
    store.ensure();
    await store.measureStore(() => {});
    const bytes = Buffer.from("small payload");
    const oid = await store.store(bytes);
    const folder = join(store.storage, "objects", oid.slice(0, 2));
    const blocked = join(folder, oid.slice(2));
    mkdirSync(blocked, { recursive: true });
    await expect(store.writeOut()).rejects.toThrow();
    expect(store.has(oid)).toBe(false);
    expect(readdirSync(folder)).toEqual([oid.slice(2)]);
    rmdirSync(blocked);
    await store.writeOut();
    expect(readdirSync(folder)).toEqual([]);
    expect(await store.store(bytes)).toBe(oid);
    await store.writeOut();
    try {
        expect(await store.blob(oid)).toEqual(bytes);
    } finally {
        store.closeReader();
    }
});

test("a saved ambiguous reset applies only to its turn and does not reread the working tree", async () => {
    const root = await repository();
    const to = await run(root, "rev-parse", "HEAD");
    writeFileSync(join(root, "file"), "second\n");
    await run(root, "commit", "-qam", "Second");
    const from = await run(root, "rev-parse", "HEAD");
    const { moves } = await classifyReflogMoves(root, [{ from, to, time: 0, rangeIndex: 2, msg: "reset: moving to HEAD~1" }], Date.now() + 10_000);
    expect(moves).toHaveLength(1);
    const key = `${from}:${to}`;
    const unexpected = async (): Promise<never> => { throw new Error("Unexpected file lookup"); };
    const result = await transportBaseline({
        root, algo: "sha1", moves, deadline: Date.now() + 10_000,
        resetDecisions: new Map([[`1:${key}`, "apply"], [`2:${key}`, "ambiguous"]]),
        getStart: unexpected, getEnd: unexpected, storedAsIs: unexpected, readEnv: {},
    });
    expect(result.ambiguousReset).toBe(true);
    expect(result.resets).toEqual({ [key]: "ambiguous" });
    expect(result.applied).toEqual([]);
    expect(result.baseline.size).toBe(0);
});

test("conflicts take priority over staging notes, even in the branch view", () => {
    const was = { mode: "100644", oid: "1".repeat(40) };
    const staged = { mode: "100755", oid: "2".repeat(40), tag: "H" };
    expect(stillListed("branch", was, { ...staged, tag: "M" })).toBe("Unmerged: the conflict isn't marked resolved.");
    expect(stillListed("branch", was, staged)).toBeUndefined();
    expect(stillListed("uncommitted", was, staged)).toBe("Staged changes the file itself no longer has.");
    expect(stillListed("uncommitted", was, undefined)).toBe("Staged for deletion, though the file is still here.");
});
