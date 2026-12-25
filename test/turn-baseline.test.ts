// Table of cases for "this turn's own work" (baseline transport across external Git history transitions).
// Every case asserts that all four surfaces — header chip (session summary), session view, turn card (turn summary),
// and Turn N view — agree on files, +added / −removed counts, diff hunks, and set-aside notes.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { isolate } from "./helpers/isolate";
import { mergeText3, readReflogEntries, setAsideLine } from "../src/agent/turn-baseline";

const iso = isolate();
const { TurnSnapshots } = await import("../src/agent/turn-snapshots");
const { applyVisiblePlaces, turnInPlace } = await import("../src/agent/turn-places");
const { GitHandles } = await import("../src/git/handles");
const { replyLines, blobId } = await import("../src/git/changes");
const { registerSecret } = await import("../src/util/redact");
const { gitArgv, gitEnv } = await import("../src/util/git");
afterAll(() => iso.cleanup());

let seq = 0;
const IDENTITY = ["-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Cavvy Test", "-c", "user.email=test@example.invalid"];

function git(cwd: string, args: string[], ok = true, extraEnv?: Record<string, string>): { code: number; out: string; err: string } {
    const env = gitEnv();
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    const r = Bun.spawnSync(gitArgv([...IDENTITY, ...args]), {
        cwd,
        env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...extraEnv },
        stdout: "pipe",
        stderr: "pipe",
    });
    const out = r.stdout.toString();
    const err = r.stderr.toString();
    if (ok && r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
    return { code: r.exitCode, out, err };
}

function write(dir: string, path: string, body: string) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
}

function setupRepo(files: Record<string, string> = { "a.txt": "line 1\nline 2\nline 3\n", "b.txt": "b1\nb2\n" }) {
    const base = join(realpathSync(iso.home), `baseline-${seq++}`);
    const cwd = join(base, "repo");
    const histDir = join(base, "history");
    mkdirSync(cwd, { recursive: true });
    git(cwd, ["init", "-q", "-b", "main"]);
    for (const [p, body] of Object.entries(files)) write(cwd, p, body);
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Initial"]);
    return { base, cwd, histDir, snapshots: new TurnSnapshots(histDir, cwd) };
}

/** The files a view marks as no longer in the folder as the session left them, each with its mark. */
const marks = (v: { files: { path: string; since?: string }[] }) => Object.fromEntries(v.files.filter((f) => f.since).map((f) => [f.path, f.since]));
const counts = (v: { files: { path: string; added: number; removed: number }[] }) => v.files.map((f) => [f.path, f.added, f.removed]);

type SurfaceSummary = {
    files: [string, number, number][];
    added: number;
    removed: number;
    setAside?: string;
};

/** Checks that all four surfaces (Turn N view, turn card summary, Session view, header chip summary) agree. */
async function expectAllFourAgree(
    snapshots: InstanceType<typeof TurnSnapshots>,
    turnId: number,
    expected: SurfaceSummary,
) {
    const turnFull = await snapshots.changes({ scope: "turn", turnId });
    const turnCard = replyLines(turnFull, { summary: true });
    const sessionFull = await snapshots.changes({ scope: "session" });
    const headerChip = replyLines(sessionFull, { summary: true });

    const summarize = (v: typeof turnFull): SurfaceSummary => ({
        files: v.files.map((f) => [f.path, f.added, f.removed]),
        added: v.added,
        removed: v.removed,
        ...(v.setAside !== undefined ? { setAside: v.setAside } : {}),
    });

    expect(summarize(turnFull)).toEqual(expected);
    expect(summarize(turnCard)).toEqual(expected);
    expect(summarize(sessionFull)).toEqual(expected);
    expect(summarize(headerChip)).toEqual(expected);
    expect(turnCard.turns).toBeUndefined();
    expect(headerChip.turns).toBeUndefined();

    // Every file's hunks match its counts.
    for (const view of [turnFull, sessionFull]) {
        for (const f of view.files) {
            const addLines = f.hunks.flatMap((h) => h.lines).filter((l) => l.t === "add").length;
            const delLines = f.hunks.flatMap((h) => h.lines).filter((l) => l.t === "del").length;
            expect([f.added, f.removed]).toEqual([addLines, delLines]);
        }
    }
    return { turnFull, sessionFull };
}

describe("mergeText3 and setAsideLine", () => {
    test("non-overlapping edits on both sides merge cleanly", () => {
        const base = "1\n2\n3\n4\n5\n";
        const ours = "1\n2-ours\n3\n4\n5\n";
        const theirs = "1\n2\n3\n4-theirs\n5\n";
        expect(mergeText3(base, ours, theirs)).toBe("1\n2-ours\n3\n4-theirs\n5\n");
    });

    test("identical edits on both sides converge cleanly", () => {
        const base = "a\nb\nc\n";
        expect(mergeText3(base, "a\nb2\nc\n", "a\nb2\nc\n")).toBe("a\nb2\nc\n");
        // The same change on both sides and more on one, among lines alike (blank lines): where a diff says the lines
        // were put is one of several places, and not the same one in both. Git merges these to the side with more.
        const text = (lines: string[]) => lines.join("\n") + "\n";
        for (const [b, mine, more] of [
            [["a", "a", "a", "x", "", ""], ["a", "a", "a", "x", "", "", ""], ["a", "x", "", "", ""]],
            [["z", "x", "", "x", "", "", "", "", ""], ["z", "x", "", "x", "", "", "x", "", "", "", "", "", ""], ["z", "x", "", "x", "", "", "x", "", "", "", "", "NEW", "NEW2", "", ""]],
            [["a", "x", "", "x", "", "x", "", "", "", "b", "z", "b"], ["a", "x", "", "x", "a", "x", "", "", "x", "", "", "", "b", "z", "b"], ["a", "x", "", "x", "a", "x", "", "", "x", "", "", "", "b", "NEW", "NEW2", "z", "b"]],
        ] as const) {
            expect(mergeText3(text([...b]), text([...mine]), text([...more]))).toBe(text([...more]));
            expect(mergeText3(text([...b]), text([...more]), text([...mine]))).toBe(text([...more]));
        }
    });

    test("keeping ours over a conflict: theirs' lines beside ours come in line for line, or it says they couldn't be placed", () => {
        const base = "l1\nl2\nl3\nl4\nl5\n";
        const lost: number[] = [];
        // Theirs put as many lines as it took: its lines beside ours' are placed.
        expect(mergeText3(base, "l1\nOURS\nl3\nl4\nl5\n", "l1\nT2\nT3\nT4\nl5\n", { keepOurs: true, onLost: () => lost.push(1) })).toBe("l1\nOURS\nT3\nT4\nl5\n");
        expect(lost).toEqual([]);
        // It put more: they can't be placed, the base's lines stay and it's said.
        expect(mergeText3(base, "l1\nOURS\nl3\nl4\nl5\n", "l1\nT2\nT3\nT4\nT4b\nl5\n", { keepOurs: true, onLost: () => lost.push(1) })).toBe("l1\nOURS\nl3\nl4\nl5\n");
        expect(lost.length).toBeGreaterThan(0);
        // Two of ours under one of theirs.
        expect(mergeText3(base, "l1\nA\nl3\nB\nl5\n", "l1\nT2\nT3\nT4\nl5\n", { keepOurs: true })).toBe("l1\nA\nT3\nB\nl5\n");
        // Both put lines at the same place: ours.
        expect(mergeText3(base, "l1\nours\nl2\nl3\nl4\nl5\n", "l1\ntheirs\nl2\nl3\nl4\nl5\n", { keepOurs: true })).toBe("l1\nours\nl2\nl3\nl4\nl5\n");
    });

    test("overlapping divergent edits return undefined (conflict)", () => {
        const base = "a\nb\nc\n";
        expect(mergeText3(base, "a\nours\nc\n", "a\ntheirs\nc\n")).toBeUndefined();
    });

    test("setAsideLine formats singular, plural, and combined kinds concisely", () => {
        expect(setAsideLine([])).toBeUndefined();
        expect(setAsideLine(["merge"])).toBe("Excludes changes from a merge.");
        expect(setAsideLine(["merge", "merge"])).toBe("Excludes changes from 2 merges.");
        expect(setAsideLine(["merge", "reset"])).toBe("Excludes changes from a merge and a reset.");
        expect(setAsideLine(["pull", "rebase", "checkout"])).toBe("Excludes changes from a pull, a rebase and a branch switch.");
    });
});

describe("table of cases — all four surfaces agree", () => {
    test("1 & 2. uncommitted edit and committed edit both show exact diff", async () => {
        const { cwd, snapshots } = setupRepo();
        await snapshots.begin(1, "uncommitted edit");
        write(cwd, "a.txt", "line 1\nline 2 edited\nline 3\nline 4\nline 5\n");
        await snapshots.end();
        await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 3, 1]], added: 3, removed: 1 });

        const { cwd: cwd2, snapshots: snap2 } = setupRepo();
        await snap2.begin(1, "committed edit");
        write(cwd2, "a.txt", "line 1\nline 2 edited\nline 3\nline 4\nline 5\n");
        git(cwd2, ["commit", "-q", "-am", "Edit a"]);
        await snap2.end();
        await expectAllFourAgree(snap2, 1, { files: [["a.txt", 3, 1]], added: 3, removed: 1 });
    });

    test("3. fast-forward only brings in 20 files, turn edits nothing -> 0 files, discloses merge", async () => {
        const { cwd, snapshots } = setupRepo();
        git(cwd, ["checkout", "-q", "-b", "upstream"]);
        for (let i = 0; i < 20; i++) write(cwd, `u${i}.txt`, `upstream ${i}\n`);
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Upstream batch"]);
        git(cwd, ["checkout", "-q", "main"]);

        await snapshots.begin(1, "fast-forward only");
        git(cwd, ["merge", "-q", "--ff-only", "upstream"]);
        await snapshots.end();

        await expectAllFourAgree(snapshots, 1, { files: [], added: 0, removed: 0, setAside: "Excludes changes from a merge." });
    });

    test("4. real-world shape: fast-forward (incl. file turn edits) + edit 3 files + commit + reset --hard + amend + merge commit -> exact 3 files, +10 -2", async () => {
        const baseLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
        const { base, cwd } = setupRepo({
            "src/agent/turn-snapshots.ts": baseLines,
            "src/server/engine.ts": "e1\ne2\ne3\ne4\ne5\n",
            "src/server/runtime.ts": "r1\nr2\n",
        });

        // Upstream #414 commit: 20 files total, including +76 -12 in turn-snapshots.ts.
        git(cwd, ["checkout", "-q", "-b", "origin-main"]);
        const ffBody =
            Array.from({ length: 18 }, (_, i) => `line ${i + 1}`).join("\n") + "\n" +
            Array.from({ length: 76 }, (_, i) => `from414_${i + 1}`).join("\n") + "\n";
        write(cwd, "src/agent/turn-snapshots.ts", ffBody);
        for (let i = 0; i < 19; i++) write(cwd, `other/f${i}.ts`, `export const x${i} = ${i};\n`);
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "PR 414"]);
        const d343 = git(cwd, ["rev-parse", "HEAD"]).out.trim();

        // Another upstream commit (#415) that will be merged later.
        write(cwd, "gui/unrelated.tsx", "export const u = 1;\nexport const v = 2;\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "PR 415"]);
        const c452 = git(cwd, ["rev-parse", "HEAD"]).out.trim();

        // Start worktree at old main (before #414).
        const wt = join(base, "wt");
        git(cwd, ["worktree", "add", "-q", "-b", "fix/session-mem", wt, "main"]);
        const histDir = join(base, "history-wt");
        const snapshots = new TurnSnapshots(histDir, wt);

        await snapshots.begin(1, "merge main, fix leak, merge main again");
        // 1. Fast-forward to #414 (20 files, +76 -12 in turn-snapshots.ts).
        git(wt, ["merge", "-q", "--ff-only", d343]);
        // 2. Edit 3 files (+3 -0, +5 -2, +2 -0) and commit.
        write(wt, "src/agent/turn-snapshots.ts", ffBody + "fix1\nfix2\nfix3\n");
        write(wt, "src/server/engine.ts", "e1\nnew1\nnew2\nnew3\nnew4\nnew5\ne4\ne5\n");
        write(wt, "src/server/runtime.ts", "r1\nr2\nr3\nr4\n");
        git(wt, ["commit", "-q", "-am", "First attempt"]);
        // 3. reset --hard back to #414, re-apply, commit, then amend.
        git(wt, ["reset", "-q", "--hard", d343]);
        write(wt, "src/agent/turn-snapshots.ts", ffBody + "fix1\nfix2\nfix3\n");
        write(wt, "src/server/engine.ts", "e1\nnew1\nnew2\nnew3\nnew4\nnew5\ne4\ne5\n");
        write(wt, "src/server/runtime.ts", "r1\nr2\nr3\nr4\n");
        git(wt, ["commit", "-q", "-am", "Second attempt"]);
        git(wt, ["commit", "-q", "--amend", "-m", "Final commit"]);
        // 4. Merge #415 (merge commit).
        git(wt, ["merge", "-q", "--no-edit", c452]);
        await snapshots.end();

        await expectAllFourAgree(snapshots, 1, {
            files: [
                ["src/agent/turn-snapshots.ts", 3, 0],
                ["src/server/engine.ts", 5, 2],
                ["src/server/runtime.ts", 2, 0],
            ],
            added: 10,
            removed: 2,
            setAside: "Excludes changes from 2 merges.",
        });

        // Also test as a #390-#414 saved record (no start.reflog / end.reflog, only start.reflogs): still exact 3 files, +10 -2!
        const t = snapshots.list()[0]!;
        delete t.start.reflog;
        delete t.end!.reflog;
        const reopened = new TurnSnapshots(histDir, wt);
        // Simulate saved journal without reflog fields.
        write(histDir, "turn-snapshots.jsonl", JSON.stringify(t) + "\n");
        const oldBuild = new TurnSnapshots(histDir, wt);
        await expectAllFourAgree(oldBuild, 1, {
            files: [
                ["src/agent/turn-snapshots.ts", 3, 0],
                ["src/server/engine.ts", 5, 2],
                ["src/server/runtime.ts", 2, 0],
            ],
            added: 10,
            removed: 2,
            setAside: "Excludes changes from 2 merges.",
        });
        void reopened;
    });

    test("5 & 6. merge commit (no overlap) and file brought in then edited (uncommitted & committed)", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n", "b.txt": "b1\nb2\n" });
        git(cwd, ["checkout", "-q", "-b", "other"]);
        write(cwd, "theirs.ts", "export const t = 1;\n".repeat(10));
        write(cwd, "b.txt", "b1\nb2\nb3\nb4\nb5\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Other"]);
        git(cwd, ["checkout", "-q", "main"]);

        await snapshots.begin(1, "merge and edit brought-in file uncommitted");
        git(cwd, ["merge", "-q", "--no-edit", "--no-ff", "other"]);
        write(cwd, "a.txt", "a1\na2\na3\na4\n");
        write(cwd, "b.txt", "b1\nb2\nb3\nb4\nb5\nb-mine\n");
        await snapshots.end();

        await expectAllFourAgree(snapshots, 1, {
            files: [["a.txt", 2, 0], ["b.txt", 1, 0]],
            added: 3,
            removed: 0,
            setAside: "Excludes changes from a merge.",
        });
    });

    test("7. edited then brought in (non-overlapping lines in same file) -> only turn's lines counted", async () => {
        const init = "top1\ntop2\nmid1\nmid2\nmid3\nbot1\nbot2\n";
        const { cwd, snapshots } = setupRepo({ "shared.txt": init });
        git(cwd, ["checkout", "-q", "-b", "other"]);
        write(cwd, "shared.txt", "theirs1\ntheirs2\ntheirs3\ntheirs4\ntop1\ntop2\nmid1\nmid2\nmid3\nbot1\nbot2\n");
        git(cwd, ["commit", "-q", "-am", "Other top"]);
        git(cwd, ["checkout", "-q", "main"]);

        await snapshots.begin(1, "edit bottom, commit, then merge top");
        write(cwd, "shared.txt", init + "mine1\n");
        git(cwd, ["commit", "-q", "-am", "Mine bottom"]);
        git(cwd, ["merge", "-q", "--no-edit", "other"]);
        await snapshots.end();

        const { turnFull } = await expectAllFourAgree(snapshots, 1, {
            files: [["shared.txt", 1, 0]],
            added: 1,
            removed: 0,
            setAside: "Excludes changes from a merge.",
        });
        expect(turnFull.files[0]!.hunks.flatMap((h) => h.lines).filter((l) => l.t === "add").map((l) => l.text)).toEqual(["mine1"]);
    });

    test("8. edited on both sides (conflict resolved by turn) -> shows turn's resolution against merged branch", async () => {
        const { cwd, snapshots } = setupRepo({ "shared.txt": "header\noriginal\nfooter\n" });
        git(cwd, ["checkout", "-q", "-b", "other"]);
        write(cwd, "shared.txt", "header\ntheirs\nfooter\n");
        git(cwd, ["commit", "-q", "-am", "Other edit"]);
        git(cwd, ["checkout", "-q", "main"]);

        await snapshots.begin(1, "edit, commit, merge conflict, resolve");
        write(cwd, "shared.txt", "header\nours\nfooter\n");
        git(cwd, ["commit", "-q", "-am", "Our edit"]);
        const merge = git(cwd, ["merge", "other"], false);
        expect(merge.code).not.toBe(0);
        write(cwd, "shared.txt", "header\nours + theirs\nfooter\n");
        git(cwd, ["add", "shared.txt"]);
        git(cwd, ["commit", "-q", "--no-edit"]);
        await snapshots.end();

        const { turnFull } = await expectAllFourAgree(snapshots, 1, {
            files: [["shared.txt", 1, 1]],
            added: 1,
            removed: 1,
            setAside: "Excludes changes from a merge.",
        });
        const diffTexts = turnFull.files[0]!.hunks.flatMap((h) => h.lines).filter((l) => l.t !== "ctx").map((l) => `${l.t}:${l.text}`);
        expect(diffTexts).toEqual(["del:theirs", "add:ours + theirs"]);
    });

    test("9. pull (--ff-only, merge, --rebase) then edit pulled file -> only turn's edit counted", async () => {
        const { base, cwd: remote } = setupRepo({ "p.txt": "p1\np2\n" });
        const clone = join(base, "clone");
        git(base, ["clone", "-q", remote, clone]);

        // Remote advances.
        write(remote, "p.txt", "p1\np2\nr1\nr2\nr3\n");
        write(remote, "remote-only.txt", "r\n");
        git(remote, ["add", "-A"]);
        git(remote, ["commit", "-q", "-m", "Remote 1"]);

        const snapshots = new TurnSnapshots(join(base, "hist-pull"), clone);
        await snapshots.begin(1, "pull --ff-only and edit");
        git(clone, ["pull", "-q", "--ff-only"]);
        write(clone, "p.txt", "p1\np2\nr1\nr2\nr3\nmine\n");
        await snapshots.end();
        await expectAllFourAgree(snapshots, 1, {
            files: [["p.txt", 1, 0]],
            added: 1,
            removed: 0,
            setAside: "Excludes changes from a pull.",
        });

        // Pull --rebase with a local commit.
        git(clone, ["commit", "-q", "-am", "Local 1"]);
        write(remote, "remote-2.txt", "r2\n");
        git(remote, ["add", "-A"]);
        git(remote, ["commit", "-q", "-m", "Remote 2"]);

        await snapshots.begin(2, "commit then pull --rebase");
        write(clone, "mine2.txt", "m1\nm2\n");
        git(clone, ["add", "mine2.txt"]);
        git(clone, ["commit", "-q", "-m", "Local 2"]);
        git(clone, ["pull", "-q", "--rebase"]);
        await snapshots.end();
        const t2 = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(t2.files.map((f) => [f.path, f.added, f.removed])).toEqual([["mine2.txt", 2, 0]]);
        expect(t2.setAside).toBe("Excludes changes from a pull.");
    });

    test("10. rebase onto main (with pre-turn commit + turn commit) and aborted rebase", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\na3\na4\n" });
        // Branch with a pre-turn commit.
        git(cwd, ["checkout", "-q", "-b", "feat"]);
        write(cwd, "pre.txt", "pre-turn\n");
        git(cwd, ["add", "pre.txt"]);
        git(cwd, ["commit", "-q", "-m", "Pre-turn"]);
        // Main advances with unrelated file and non-overlapping edit to a.txt.
        git(cwd, ["checkout", "-q", "main"]);
        write(cwd, "main-only.txt", "m1\nm2\nm3\n");
        write(cwd, "a.txt", "main-top\na1\na2\na3\na4\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Main work"]);
        git(cwd, ["checkout", "-q", "feat"]);

        await snapshots.begin(1, "commit own work, then rebase onto main");
        write(cwd, "a.txt", "a1\na2\na3\na4\nmy-bottom\n");
        write(cwd, "mine.txt", "m\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "My commit"]);
        git(cwd, ["rebase", "-q", "main"]);
        await snapshots.end();

        await expectAllFourAgree(snapshots, 1, {
            files: [["a.txt", 1, 0], ["mine.txt", 1, 0]],
            added: 2,
            removed: 0,
            setAside: "Excludes changes from a rebase.",
        });

        // Aborted rebase leaves baseline untouched and sets nothing aside.
        const { cwd: cwd2, snapshots: snap2 } = setupRepo({ "c.txt": "orig\n" });
        git(cwd2, ["checkout", "-q", "-b", "feat"]);
        write(cwd2, "c.txt", "feat\n");
        git(cwd2, ["commit", "-q", "-am", "Feat"]);
        git(cwd2, ["checkout", "-q", "main"]);
        write(cwd2, "c.txt", "main\n");
        git(cwd2, ["commit", "-q", "-am", "Main"]);
        git(cwd2, ["checkout", "-q", "feat"]);

        await snap2.begin(1, "try rebase, abort, edit x.txt");
        git(cwd2, ["rebase", "main"], false);
        git(cwd2, ["rebase", "--abort"]);
        write(cwd2, "x.txt", "x\n");
        await snap2.end();
        await expectAllFourAgree(snap2, 1, { files: [["x.txt", 1, 0]], added: 1, removed: 0 });
    });

    test("11. reset: --hard origin/main + edit, --soft HEAD~1 + edit, --hard HEAD~1 of pre-turn commit", async () => {
        // 11a: reset --hard to external branch + edit a file from it.
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n" });
        git(cwd, ["checkout", "-q", "-b", "upstream"]);
        write(cwd, "a.txt", "a1\nu1\nu2\nu3\n");
        write(cwd, "u.txt", "u\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Upstream"]);
        git(cwd, ["checkout", "-q", "main"]);

        await snapshots.begin(1, "reset --hard upstream then edit a.txt");
        git(cwd, ["reset", "-q", "--hard", "upstream"]);
        write(cwd, "a.txt", "a1\nu1\nu2\nu3\nmine\n");
        await snapshots.end();
        await expectAllFourAgree(snapshots, 1, {
            files: [["a.txt", 1, 0]],
            added: 1,
            removed: 0,
            setAside: "Excludes changes from a reset.",
        });

        // 11b: reset --soft HEAD~1 (pre-turn commit touched old.txt) + edit a.txt -> old.txt NOT falsely added!
        const { cwd: cwd2, snapshots: snap2 } = setupRepo({ "a.txt": "a1\n" });
        write(cwd2, "old.txt", "pre-turn 1\npre-turn 2\n");
        git(cwd2, ["add", "old.txt"]);
        git(cwd2, ["commit", "-q", "-m", "Pre-turn commit"]);

        await snap2.begin(1, "soft reset and edit a.txt");
        git(cwd2, ["reset", "-q", "--soft", "HEAD~1"]);
        write(cwd2, "a.txt", "a1\na2\n");
        git(cwd2, ["add", "-A"]);
        git(cwd2, ["commit", "-q", "-m", "Squashed"]);
        await snap2.end();
        await expectAllFourAgree(snap2, 1, { files: [["a.txt", 1, 0]], added: 1, removed: 0 });

        // 11c: reset --hard HEAD~1 rolling back pre-turn commit only -> 0 files, discloses reset.
        const { cwd: cwd3, snapshots: snap3 } = setupRepo({ "a.txt": "a1\n" });
        write(cwd3, "old.txt", "pre-turn\n");
        git(cwd3, ["add", "old.txt"]);
        git(cwd3, ["commit", "-q", "-m", "Pre-turn commit"]);

        await snap3.begin(1, "hard reset pre-turn commit");
        git(cwd3, ["reset", "-q", "--hard", "HEAD~1"]);
        await snap3.end();
        await expectAllFourAgree(snap3, 1, { files: [], added: 0, removed: 0, setAside: "Excludes changes from a reset." });
    });

    test("12. checkout of another branch vs checkout of a single file", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n" });
        git(cwd, ["checkout", "-q", "-b", "other"]);
        for (let i = 0; i < 5; i++) write(cwd, `other${i}.txt`, `o${i}\n`);
        write(cwd, "a.txt", "other-a\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Other branch"]);
        git(cwd, ["checkout", "-q", "main"]);

        // Switch branch + edit x.txt -> only x.txt shown, discloses branch switch.
        await snapshots.begin(1, "switch to other and edit");
        git(cwd, ["switch", "-q", "other"]);
        write(cwd, "x.txt", "x1\nx2\n");
        await snapshots.end();
        await expectAllFourAgree(snapshots, 1, {
            files: [["x.txt", 2, 0]],
            added: 2,
            removed: 0,
            setAside: "Excludes changes from a branch switch.",
        });

        // Single-file checkout (`git checkout main -- a.txt`) IS an explicit edit of a.txt.
        const { cwd: cwd2, snapshots: snap2 } = setupRepo({ "a.txt": "main-a\n" });
        git(cwd2, ["checkout", "-q", "-b", "other"]);
        write(cwd2, "a.txt", "other-a\n");
        git(cwd2, ["commit", "-q", "-am", "Other a"]);
        git(cwd2, ["checkout", "-q", "main"]);

        await snap2.begin(1, "checkout single file from other");
        git(cwd2, ["checkout", "other", "--", "a.txt"]);
        await snap2.end();
        await expectAllFourAgree(snap2, 1, { files: [["a.txt", 1, 1]], added: 1, removed: 1 });
    });

    test("13. another session editing the same folder (notOurs) is excluded everywhere", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "b.txt": "b1\n" });
        snapshots.others = (folders) => new Map(folders.map((f) => [f, { who: [{ sessionId: "s2", label: "Other" }], files: [join(cwd, "b.txt")] }]));
        await snapshots.begin(1, "edit a while s2 edits b");
        snapshots.reach([join(cwd, "a.txt")], "file");
        write(cwd, "a.txt", "a1\na2\n");
        write(cwd, "b.txt", "theirs\n");
        await snapshots.end();
        await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 0]], added: 1, removed: 0 });
    });

    test("14. worktree made or entered mid-turn with fast-forward + edit of brought-in file -> exact counts in card, Turn N, and session", async () => {
        const { base, cwd, snapshots } = setupRepo({ "shared.txt": "s1\ns2\n" });
        const wt = join(cwd, ".claude", "worktrees", "feature");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/x", wt]);
        // Main advances by +10 lines in shared.txt and adds main.txt.
        write(cwd, "shared.txt", "s1\ns2\n" + Array.from({ length: 10 }, (_, i) => `m${i}`).join("\n") + "\n");
        write(cwd, "main.txt", "from main\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Main update"]);

        await snapshots.begin(1, "ff-merge in worktree then edit shared.txt");
        snapshots.reach([wt]);
        git(wt, ["merge", "-q", "--ff-only", "main"]);
        write(wt, "shared.txt", "s1\ns2\n" + Array.from({ length: 10 }, (_, i) => `m${i}`).join("\n") + "\nmy1\nmy2\n");
        git(wt, ["commit", "-q", "-am", "My edit in wt"]);
        await snapshots.end();

        const turnInfo = await snapshots.changes({ scope: "turn", turnId: 1 });
        const place = turnInfo.places?.find((p) => p.path === wt)!;
        expect(place).toBeDefined();
        expect([place.files, place.added, place.removed]).toEqual([1, 2, 0]);
        expect(place.paths).toEqual(["shared.txt"]);
        expect(place.setAside).toBe("Excludes changes from a merge.");

        // Turn N view in that worktree (`placeDiff` from `place.frozen`): exact +2 -0.
        const wtTurnDiff = await snapshots.placeDiff(place, 1, realpathSync(wt), {});
        expect(wtTurnDiff.files.map((f) => [f.path, f.added, f.removed])).toEqual([["shared.txt", 2, 0]]);
        expect(wtTurnDiff.setAside).toBe("Excludes changes from a merge.");

        // Session view / header chip in that worktree (`sessionInDiff`): exact +2 -0.
        const wtGitDir = git(wt, ["rev-parse", "--absolute-git-dir"]).out.trim();
        const wtSessionDiff = await snapshots.sessionInDiff({ real: realpathSync(wt), gitDir: wtGitDir }, (p) => p === wt, {});
        expect(wtSessionDiff.files.map((f) => [f.path, f.added, f.removed])).toEqual([["shared.txt", 2, 0]]);
        expect(wtSessionDiff.setAside).toBe("Excludes changes from a merge.");
        void base;
    });

    test("15 & 16. multi-turn session (edit in T1, merge touching same file + edit in T2; rewound turn)", async () => {
        const init = "top1\ntop2\nmid1\nmid2\nbot1\n";
        const { cwd, snapshots } = setupRepo({ "shared.txt": init, "b.txt": "b1\n" });
        git(cwd, ["checkout", "-q", "-b", "other"]);
        write(cwd, "shared.txt", "t1\nt2\nt3\nt4\nt5\ntop1\ntop2\nmid1\nmid2\nbot1\n");
        write(cwd, "other.txt", "o\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Other"]);
        git(cwd, ["checkout", "-q", "main"]);

        // Turn 1: edit bottom of shared.txt (+2) and commit.
        await snapshots.begin(1, "edit shared");
        write(cwd, "shared.txt", init + "mine1\nmine2\n");
        git(cwd, ["commit", "-q", "-am", "Turn 1"]);
        await snapshots.end();

        // Turn 2: merge other (adds +5 at top of shared.txt + other.txt), edit b.txt (+3).
        await snapshots.begin(2, "merge other and edit b");
        git(cwd, ["merge", "-q", "--no-edit", "other"]);
        write(cwd, "b.txt", "b1\nb2\nb3\nb4\n");
        await snapshots.end();

        const t1 = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect(t1.files.map((f) => [f.path, f.added, f.removed])).toEqual([["shared.txt", 2, 0]]);

        const t2 = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(t2.files.map((f) => [f.path, f.added, f.removed])).toEqual([["b.txt", 3, 0]]);
        expect(t2.setAside).toBe("Excludes changes from a merge.");

        const sess = await snapshots.changes({ scope: "session" });
        expect(sess.files.map((f) => [f.path, f.added, f.removed])).toEqual([["b.txt", 3, 0], ["shared.txt", 2, 0]]);
        expect([sess.added, sess.removed]).toEqual([5, 0]);
        expect(sess.setAside).toBe("Excludes changes from a merge.");

        // Rewind Turn 2: session reverts to Turn 1 only.
        snapshots.rewound(2);
        const afterRewind = await snapshots.changes({ scope: "session" });
        expect(afterRewind.files.map((f) => [f.path, f.added, f.removed])).toEqual([["shared.txt", 2, 0]]);
        expect(afterRewind.setAside).toBeUndefined();
    });

    test("17. pre-#390 record (no reflog/reflogs) keeps raw diff as-is", async () => {
        const { cwd, histDir, snapshots } = setupRepo({ "a.txt": "a1\n" });
        git(cwd, ["checkout", "-q", "-b", "other"]);
        write(cwd, "theirs.txt", "t\n");
        git(cwd, ["add", "theirs.txt"]);
        git(cwd, ["commit", "-q", "-m", "Theirs"]);
        git(cwd, ["checkout", "-q", "main"]);

        await snapshots.begin(1, "pre-390 merge");
        git(cwd, ["merge", "-q", "--ff-only", "other"]);
        await snapshots.end();

        const t = snapshots.list()[0]!;
        delete t.start.reflog;
        delete t.start.reflogs;
        delete t.end!.reflog;
        // Nor the answer a turn keeps since then.
        delete t.moved;
        delete t.own;
        write(histDir, "turn-snapshots.jsonl", JSON.stringify(t) + "\n");
        const old = new TurnSnapshots(histDir, cwd);
        await expectAllFourAgree(old, 1, { files: [["theirs.txt", 1, 0]], added: 1, removed: 0 });
    });

    test("18. EOL-converted file brought in by fast-forward then edited shows only edited line (+1 -0)", async () => {
        const { cwd, snapshots } = setupRepo({ ".gitattributes": "*.crlf text eol=crlf\n", "w.crlf": "l1\nl2\nl3\n" });
        git(cwd, ["checkout", "-q", "-b", "other"]);
        write(cwd, "w.crlf", "l1\nl2\nl3\nfrom-other-1\nfrom-other-2\n");
        write(cwd, "untouched.crlf", "u1\nu2\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Other CRLF"]);
        git(cwd, ["checkout", "-q", "main"]);

        await snapshots.begin(1, "ff CRLF files then edit one line");
        git(cwd, ["merge", "-q", "--ff-only", "other"]);
        write(cwd, "w.crlf", "l1\r\nl2\r\nl3\r\nfrom-other-1\r\nfrom-other-2\r\nmine\r\n");
        await snapshots.end();

        await expectAllFourAgree(snapshots, 1, {
            files: [["w.crlf", 1, 0]],
            added: 1,
            removed: 0,
            setAside: "Excludes changes from a merge.",
        });
    });

    test("19. file brought in by fast-forward then reverted back to start value still shows as turn's revert", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "v1\n" });
        git(cwd, ["checkout", "-q", "-b", "other"]);
        write(cwd, "a.txt", "v2\n");
        git(cwd, ["commit", "-q", "-am", "v2"]);
        git(cwd, ["checkout", "-q", "main"]);

        await snapshots.begin(1, "ff to v2 then revert back to v1");
        git(cwd, ["merge", "-q", "--ff-only", "other"]);
        write(cwd, "a.txt", "v1\n");
        await snapshots.end();

        await expectAllFourAgree(snapshots, 1, {
            files: [["a.txt", 1, 1]],
            added: 1,
            removed: 1,
            setAside: "Excludes changes from a merge.",
        });
    });

    test("20. the same line changed before the turn, by the turn and by what comes in: its resolution, against what was there", async () => {
        const { cwd, snapshots } = setupRepo({ "c.txt": "header\nbase\nfooter\n" });
        // Branch `other` edits line 2 to `incoming`.
        git(cwd, ["checkout", "-q", "-b", "other"]);
        write(cwd, "c.txt", "header\nincoming\nfooter\n");
        git(cwd, ["commit", "-q", "-am", "Incoming"]);
        // Branch `main` already has a pre-turn commit editing line 2 to `pre-turn`.
        git(cwd, ["checkout", "-q", "main"]);
        write(cwd, "c.txt", "header\npre-turn\nfooter\n");
        git(cwd, ["commit", "-q", "-am", "Pre-turn"]);

        // Turn edits line 2 to `turn-edit`, commits, merges `other` with conflict, resolves to `all-three`.
        await snapshots.begin(1, "edit same line, commit, merge conflict, resolve");
        write(cwd, "c.txt", "header\nturn-edit\nfooter\n");
        git(cwd, ["commit", "-q", "-am", "Turn edit"]);
        git(cwd, ["merge", "other"], false);
        write(cwd, "c.txt", "header\nall-three\nfooter\n");
        git(cwd, ["add", "c.txt"]);
        git(cwd, ["commit", "-q", "--no-edit"]);
        await snapshots.end();

        // The merge it concluded by hand brought in only that line, which the turn settled itself: nothing was left
        // out, and nothing of what came in is shown as its own.
        const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["c.txt", 1, 1]], added: 1, removed: 1 });
        expect(turnFull.notes ?? []).toEqual([]);
        expect(sessionFull.notes ?? []).toEqual([]);
    });

    test("21. hard reset to ancestor followed by editing its only affected file excludes the rollback", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "line1\nline2\nline3\nline4\n" });
        write(cwd, "a.txt", "changed1\nchanged2\nline3\nline4\n");
        git(cwd, ["commit", "-q", "-am", "Change a.txt"]);

        // Turn hard-resets to HEAD~1 (restoring line1/line2), then edits line4 (+1 -0).
        await snapshots.begin(1, "hard reset then edit only affected file");
        git(cwd, ["reset", "--hard", "-q", "HEAD~1"]);
        write(cwd, "a.txt", "line1\nline2\nline3\nline4\nmine\n");
        await snapshots.end();

        await expectAllFourAgree(snapshots, 1, {
            files: [["a.txt", 1, 0]],
            added: 1,
            removed: 0,
            setAside: "Excludes changes from a reset.",
        });
    });

    test("22. fast-forward to an existing conflict-resolved merge commit whose first parent is old HEAD excludes its resolution", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "top\nmid\nbot\n" });
        // Side branch edits mid -> side.
        git(cwd, ["checkout", "-q", "-b", "side"]);
        write(cwd, "a.txt", "top\nside\nbot\n");
        git(cwd, ["commit", "-q", "-am", "Side edit"]);
        // Main edits mid -> main-edit (this will be our turn's starting HEAD = P1 of the upstream merge).
        git(cwd, ["checkout", "-q", "main"]);
        write(cwd, "a.txt", "top\nmain-edit\nbot\n");
        git(cwd, ["commit", "-q", "-am", "Main edit"]);
        // Upstream branch starts from main and creates a conflict-resolved merge commit M with P1 = main, P2 = side.
        git(cwd, ["checkout", "-q", "-b", "upstream"]);
        git(cwd, ["merge", "side"], false);
        write(cwd, "a.txt", "top\nupstream-resolved\nbot\n");
        git(cwd, ["add", "a.txt"]);
        git(cwd, ["commit", "-q", "--no-edit"]);
        git(cwd, ["checkout", "-q", "main"]);

        // Turn merely fast-forwards main onto upstream (M, whose first parent is old HEAD).
        await snapshots.begin(1, "ff to existing merge commit");
        git(cwd, ["merge", "-q", "--ff-only", "upstream"]);
        await snapshots.end();

        await expectAllFourAgree(snapshots, 1, {
            files: [],
            added: 0,
            removed: 0,
            setAside: "Excludes changes from a merge.",
        });
    });

    test("23. what a pull brings in between turns isn't the session's, in a file a turn changed too", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "top\nmid\nbot\n", "b.txt": "b0\n" });
        git(cwd, ["checkout", "-q", "-b", "other"]);
        write(cwd, "a.txt", "from-between\ntop\nmid\nbot\n");
        write(cwd, "between-only.txt", "not ours\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Other"]);
        git(cwd, ["checkout", "-q", "main"]);

        // Turn 1 edits bottom of a.txt (+1) and commits.
        await snapshots.begin(1, "edit a");
        write(cwd, "a.txt", "top\nmid\nbot\nturn1\n");
        git(cwd, ["commit", "-q", "-am", "Turn 1"]);
        await snapshots.end();

        // Between Turn 1 and Turn 2: user merges `other` in a terminal (adds `from-between` to a.txt and creates between-only.txt).
        git(cwd, ["merge", "-q", "--no-edit", "other"]);

        // Turn 2 edits b.txt (+1).
        await snapshots.begin(2, "edit b");
        write(cwd, "b.txt", "b0\nturn2\n");
        await snapshots.end();

        const sess = await snapshots.changes({ scope: "session" });
        // The session's view is its turns' work: a.txt's line from the merge isn't in it, nor between-only.txt.
        expect(sess.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0], ["b.txt", 1, 0]]);
        expect(sess.setAside).toBeUndefined();
        expect(sess.notes ?? []).toEqual([]);
        expect([sess.added, sess.removed]).toEqual([2, 0]);
        // Each turn's card says the same, so the session is their sum.
        const cards = await Promise.all([1, 2].map((turnId) => snapshots.changes({ scope: "turn", turnId })));
        expect(cards.map((c) => c.files.map((f) => [f.path, f.added, f.removed]))).toEqual([[["a.txt", 1, 0]], [["b.txt", 1, 0]]]);
    });

    test("44. between turns, by hand: an edit beside the session's lines, one on them, a deletion, and a later turn's edit of the same file", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "l1\nl2\nl3\nl4\nl5\nl6\n", "gone.txt": "g1\ng2\n", "c.txt": "c1\nc2\nc3\n" });

        // Turn 1: a line at the end of a.txt, a change to c.txt's middle line, a line in gone.txt.
        await snapshots.begin(1, "edit");
        write(cwd, "a.txt", "l1\nl2\nl3\nl4\nl5\nl6\nturn1\n");
        write(cwd, "c.txt", "c1\nturn1\nc3\n");
        write(cwd, "gone.txt", "g1\ng2\nturn1\n");
        await snapshots.end();

        // By hand, not committed: a line at the top of a.txt, the session's own line in c.txt rewritten, gone.txt deleted.
        write(cwd, "a.txt", "hand\nl1\nl2\nl3\nl4\nl5\nl6\nturn1\n");
        write(cwd, "c.txt", "c1\nhand\nc3\n");
        rmSync(join(cwd, "gone.txt"));

        // Turn 2: another line at the end of a.txt.
        await snapshots.begin(2, "edit again");
        write(cwd, "a.txt", "hand\nl1\nl2\nl3\nl4\nl5\nl6\nturn1\nturn2\n");
        await snapshots.end();

        const t2 = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(t2.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
        const sess = await snapshots.changes({ scope: "session" });
        // a.txt: the two turns' lines as one change, not the hand's (a line away from theirs). c.txt: the line the
        // session changed, as it wrote it, and marked: the folder has another. gone.txt: the line it wrote, and marked:
        // the folder has no such file.
        expect([counts(sess), marks(sess)]).toEqual([[["a.txt", 2, 0], ["c.txt", 1, 1], ["gone.txt", 1, 0]], { "c.txt": "changed", "gone.txt": "gone" }]);
        expect(sess.files.map((f) => f.pieces)).toEqual([undefined, undefined, undefined]);
        const a = await snapshots.changes({ scope: "session", path: "a.txt" });
        expect(JSON.stringify(a.files[0])).not.toContain("hand");
        expect(JSON.stringify(sess.files[1])).not.toContain("hand");
        expect(sess.setAside).toBeUndefined();
    });

    test("45. what wasn't committed before the turn and comes along over a switch or a hard reset isn't the turn's", async () => {
        const F = "f1\nf2\nf3\nf4\nf5\n";
        const cases: [string, (cwd: string) => void, [string, number, number][], string][] = [
            ["stash, switch, pop", (cwd) => { git(cwd, ["stash", "-q"]); git(cwd, ["switch", "-q", "other"]); git(cwd, ["stash", "pop", "-q"]); }, [], "Excludes changes from a branch switch."],
            ["switch --merge", (cwd) => { git(cwd, ["switch", "-q", "--merge", "other"]); }, [], "Excludes changes from a branch switch."],
            ["stash, hard reset, pop", (cwd) => { git(cwd, ["stash", "-q"]); git(cwd, ["reset", "-q", "--hard", "other"]); git(cwd, ["stash", "pop", "-q"]); }, [], "Excludes changes from a reset."],
            ["stash, switch, pop, a line of its own", (cwd) => { git(cwd, ["stash", "-q"]); git(cwd, ["switch", "-q", "other"]); git(cwd, ["stash", "pop", "-q"]); write(cwd, "f.txt", "PRE\n" + F + "other\nMINE\n"); }, [["f.txt", 1, 0]], "Excludes changes from a branch switch."],
            // Thrown away by the turn: that is its doing.
            ["hard reset over it", (cwd) => { git(cwd, ["reset", "-q", "--hard", "other"]); }, [["f.txt", 0, 1]], "Excludes changes from a reset."],
        ];
        for (const [name, during, files, setAside] of cases) {
            const { cwd, snapshots } = setupRepo({ "f.txt": F, "g.txt": "g\n" });
            git(cwd, ["switch", "-q", "-c", "other"]);
            write(cwd, "f.txt", F + "other\n");
            git(cwd, ["commit", "-q", "-am", "Other"]);
            git(cwd, ["switch", "-q", "main"]);
            write(cwd, "f.txt", "PRE\n" + F);
            await snapshots.begin(1, name);
            during(cwd);
            await snapshots.end();
            await expectAllFourAgree(snapshots, 1, { files, added: files.reduce((n, f) => n + f[1], 0), removed: files.reduce((n, f) => n + f[2], 0), setAside });
        }
    });

    test("46. its own commit under a merge it made is still its work after a switch away and back", async () => {
        const F = "f1\nf2\nf3\n";
        const { cwd, snapshots } = setupRepo({ "f.txt": F });
        git(cwd, ["switch", "-q", "-c", "side"]);
        write(cwd, "s.txt", "s\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Side"]);
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["branch", "other"]);

        await snapshots.begin(1, "commit, merge side, look at main");
        git(cwd, ["switch", "-q", "other"]);
        write(cwd, "f.txt", F + "MINE\n");
        git(cwd, ["commit", "-q", "-am", "Mine on other"]);
        git(cwd, ["merge", "-q", "--no-ff", "--no-edit", "side"]);
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["switch", "-q", "other"]);
        await snapshots.end();
        await expectAllFourAgree(snapshots, 1, { files: [["f.txt", 1, 0]], added: 1, removed: 0, setAside: "Excludes changes from a merge." });
    });

    test("47. a conflict settled by hand: the lines that came in beside the settled one aren't the turn's", async () => {
        const L = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n";
        const { cwd, snapshots } = setupRepo({ "a.txt": L });
        git(cwd, ["switch", "-q", "-c", "side"]);
        write(cwd, "a.txt", "l1\nSIDE2\nS3\nS4\nS5\nl6\nl7\nl8\n");
        git(cwd, ["commit", "-q", "-am", "Side"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "a.txt", "l1\nMAIN2\nl3\nl4\nl5\nl6\nl7\nl8\n");
        git(cwd, ["commit", "-q", "-am", "Main"]);

        await snapshots.begin(1, "merge side");
        expect(git(cwd, ["merge", "--no-edit", "side"], false).code).not.toBe(0);
        write(cwd, "a.txt", "l1\nMAIN2+SIDE2\nS3\nS4\nS5\nl6\nl7\nl8\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "--no-edit"]);
        await snapshots.end();
        const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 1]], added: 1, removed: 1, setAside: "Excludes changes from a merge." });
        expect(turnFull.notes ?? []).toEqual([]);
    });

    test("24. another worktree: Turn 1 commits a file, Turn 2 only fast-forwards it (retains boundary and excludes incoming lines)", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "l1\nl2\nl3\n" });
        const wt = join(cwd, ".claude", "worktrees", "wt-ff2");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-ff2", wt]);

        // Turn 1 commits a 1-line edit to a.txt in wt.
        await snapshots.begin(1, "edit a in wt");
        snapshots.reach([wt]);
        write(wt, "a.txt", "l1\nl2\nl3\nwt-turn1\n");
        git(wt, ["commit", "-q", "-am", "WT Turn 1"]);
        await snapshots.end();

        // Upstream branch builds on WT Turn 1 and adds 3 more lines to a.txt + extra.txt.
        git(cwd, ["checkout", "-q", "-b", "upstream-wt", "feat/wt-ff2"]);
        write(cwd, "a.txt", "up1\nup2\nup3\nl1\nl2\nl3\nwt-turn1\n");
        write(cwd, "extra.txt", "x\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Upstream on wt"]);
        git(cwd, ["checkout", "-q", "main"]);

        // Turn 2 ONLY fast-forwards wt onto upstream-wt (no own edits).
        await snapshots.begin(2, "ff wt only");
        snapshots.reach([wt]);
        git(wt, ["merge", "-q", "--ff-only", "upstream-wt"]);
        await snapshots.end();

        // Turn 2 retains its merge-only place disclosure and exposes setAside after visible-places aggregation.
        const t2 = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(t2.places?.find((p) => p.path === wt)?.setAside).toBe("Excludes changes from a merge.");
        expect(applyVisiblePlaces(t2).setAside).toBe("Excludes changes from a merge.");

        // Session view in wt shows ONLY Turn 1's +1 -0 on a.txt (not the +3 from Turn 2's fast-forward).
        const wtGitDir = git(wt, ["rev-parse", "--absolute-git-dir"]).out.trim();
        const sess = await snapshots.sessionInDiff({ real: realpathSync(wt), gitDir: wtGitDir }, (p) => p === wt, {});
        expect(sess.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
        expect([sess.added, sess.removed]).toEqual([1, 0]);
        expect(sess.setAside).toBe("Excludes changes from a merge.");
    });

    test("25. another worktree with eol=crlf: frozen placeDiff with whitespace shown matches card count (+1 -0)", async () => {
        const { cwd, snapshots } = setupRepo({ ".gitattributes": "*.crlf text eol=crlf\n", "w.crlf": "l1\nl2\nl3\n" });
        const wt = join(cwd, ".claude", "worktrees", "wt-crlf");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-crlf", wt]);
        write(cwd, "w.crlf", "l1\nl2\nl3\nfrom-main\n");
        git(cwd, ["commit", "-q", "-am", "Main crlf"]);

        await snapshots.begin(1, "ff crlf in wt and edit 1 line");
        snapshots.reach([wt]);
        git(wt, ["merge", "-q", "--ff-only", "main"]);
        write(wt, "w.crlf", "l1\r\nl2\r\nl3\r\nfrom-main\r\nmine\r\n");
        await snapshots.end();

        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        const place = turn.places?.find((p) => p.path === wt);
        expect(place).toBeDefined();
        expect([place!.files, place!.added, place!.removed]).toEqual([1, 1, 0]);
        expect(place!.setAside).toBe("Excludes changes from a merge.");
        expect(applyVisiblePlaces(turn).setAside).toBe("Excludes changes from a merge.");

        // Frozen Turn N diff with whitespace shown (`ignoreWhitespace: false`) must agree (+1 -0, not every line replaced).
        const frozen = await snapshots.placeDiff(place!, 1, realpathSync(wt), { ignoreWhitespace: false });
        expect(frozen.files.map((f) => [f.path, f.added, f.removed])).toEqual([["w.crlf", 1, 0]]);
        expect([frozen.added, frozen.removed]).toEqual([1, 0]);
    });

    test("26. multi-turn reset + restore: Turn 1 hard-resets a pre-session line, Turn 2 restores it -> session keeps Turn 2's restore", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "l1\nl2\n" });
        write(cwd, "a.txt", "l1\nl2\npre-session\n");
        git(cwd, ["commit", "-q", "-am", "Pre-session line"]);

        // Turn 1 hard-resets away the pre-session line.
        await snapshots.begin(1, "hard reset away pre-session");
        git(cwd, ["reset", "--hard", "-q", "HEAD~1"]);
        await snapshots.end();

        // Turn 2 restores that exact line.
        await snapshots.begin(2, "restore the line");
        write(cwd, "a.txt", "l1\nl2\npre-session\n");
        await snapshots.end();

        const t1 = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect(t1.files).toEqual([]);
        expect(t1.setAside).toBe("Excludes changes from a reset.");

        const t2 = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(t2.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);

        // Session checks Turn 1's reset against Turn 1's closing tree (not Turn 2's), so Turn 2's restore stays visible.
        const sess = await snapshots.changes({ scope: "session" });
        expect(sess.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
        expect(sess.setAside).toBe("Excludes changes from a reset.");
    });

    test("27. another worktree: merge-only session returns setAside, and what a merge between turns brings into a touched file is not the session's", async () => {
        // (a) Every turn in wt is merge-only -> sessionInDiff still returns setAside.
        const { cwd, snapshots } = setupRepo({ "a.txt": "top\nmid\nbot\n", "b.txt": "b0\n" });
        const wtOnly = join(cwd, ".claude", "worktrees", "wt-merge-only");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-merge-only", wtOnly]);
        write(cwd, "main-new.txt", "m\n");
        git(cwd, ["add", "main-new.txt"]);
        git(cwd, ["commit", "-q", "-m", "Main commit"]);

        await snapshots.begin(1, "merge only in wt");
        snapshots.reach([wtOnly]);
        git(wtOnly, ["merge", "-q", "--ff-only", "main"]);
        await snapshots.end();

        const wtOnlyGitDir = git(wtOnly, ["rev-parse", "--absolute-git-dir"]).out.trim();
        const mergeOnlySess = await snapshots.sessionInDiff({ real: realpathSync(wtOnly), gitDir: wtOnlyGitDir }, (p) => p === wtOnly, {});
        expect(mergeOnlySess.files).toEqual([]);
        expect(mergeOnlySess.setAside).toBe("Excludes changes from a merge.");

        // (b) Turn 1 edits a.txt in wt2, between turns a merge updates a.txt in wt2, Turn 2 edits b.txt in wt2.
        const wt2 = join(cwd, ".claude", "worktrees", "wt-between");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-between", wt2]);
        git(cwd, ["checkout", "-q", "-b", "other-wt", "feat/wt-between"]);
        write(cwd, "a.txt", "between-line\ntop\nmid\nbot\n");
        git(cwd, ["commit", "-q", "-am", "Other wt"]);
        git(cwd, ["checkout", "-q", "main"]);

        await snapshots.begin(2, "turn 1 in wt2");
        snapshots.reach([wt2]);
        write(wt2, "a.txt", "top\nmid\nbot\nturn1-line\n");
        git(wt2, ["commit", "-q", "-am", "WT2 turn 1"]);
        await snapshots.end();

        // Between turns: merge other-wt into wt2 (outside any turn).
        git(wt2, ["merge", "-q", "--no-edit", "other-wt"]);

        await snapshots.begin(3, "turn 2 in wt2");
        snapshots.reach([wt2]);
        write(wt2, "b.txt", "b0\nturn2-line\n");
        await snapshots.end();

        const wt2GitDir = git(wt2, ["rev-parse", "--absolute-git-dir"]).out.trim();
        const sess2 = await snapshots.sessionInDiff({ real: realpathSync(wt2), gitDir: wt2GitDir }, (p) => p === wt2, {});
        expect(sess2.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0], ["b.txt", 1, 0]]);
    });

    test("28. another worktree: unrelated fast-forward does not drop an uncommitted edit to a filtered file", async () => {
        const { cwd, snapshots } = setupRepo({ ".gitattributes": "*.dat filter=lfs\n", "a.dat": "initial\n", "other.txt": "o1\n" });
        const wt = join(cwd, ".claude", "worktrees", "wt-filt");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-filt", wt]);
        write(cwd, "other.txt", "o1\no2\n");
        git(cwd, ["commit", "-q", "-am", "Other only"]);

        await snapshots.begin(1, "ff other.txt and edit a.dat uncommitted");
        snapshots.reach([wt]);
        git(wt, ["merge", "-q", "--ff-only", "main"]);
        write(wt, "a.dat", "initial\nmy-edit\n");
        await snapshots.end();

        const place = (await snapshots.changes({ scope: "turn", turnId: 1 })).places?.find((p) => p.path === wt);
        expect(place?.paths).toEqual(["a.dat"]);
        expect(place?.files).toBe(1);
        // S15: filter-safe note with no fake pointer-vs-smudged-bytes diff counts, and unfrozen fallback.
        expect([place?.added, place?.removed]).toEqual([0, 0]);
        expect(place?.frozen).toBeUndefined();
    });

    test("29. another worktree: oversized (>10 MB) file is never frozen as a false deletion", async () => {
        const { cwd, snapshots } = setupRepo({ "big.bin": "small\n", "other.txt": "o1\n" });
        const wt = join(cwd, ".claude", "worktrees", "wt-big");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-big", wt]);
        write(cwd, "other.txt", "o1\no2\n");
        git(cwd, ["commit", "-q", "-am", "Other only"]);

        await snapshots.begin(1, "ff other and write >10MB file");
        snapshots.reach([wt]);
        git(wt, ["merge", "-q", "--ff-only", "main"]);
        writeFileSync(join(wt, "big.bin"), Buffer.alloc(10 * 1024 * 1024 + 64, 0x41));
        await snapshots.end();

        const turn = snapshots.list().find((t) => t.id === 1)!;
        const place = turn.places?.find((p) => p.path === wt);
        expect(place).toBeDefined();
        // Freeze must decline rather than persisting `big.bin` without `n` (which would look like a deletion).
        expect(place!.frozen).toBeUndefined();
        expect(place!.top?.find((f) => f.path === "big.bin")?.change).not.toBe("deleted");
    });

    test("30. applyVisiblePlaces omits hidden worktree disclosures/notes and worktree ambiguous-reset warning reaches placeDiff", async () => {
        const { cwd, snapshots } = setupRepo({ "one.txt": "v1\n" });
        const wt = join(cwd, ".claude", "worktrees", "wt-ambig");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-ambig", wt]);
        write(wt, "one.txt", "v2\n");
        git(wt, ["commit", "-q", "-am", "v2"]);

        // Ambiguous reset in wt: 1-line file v1->v2, reset to HEAD~1, rewrite line to v3 (equal edit distance).
        await snapshots.begin(1, "ambiguous reset in wt");
        snapshots.reach([wt]);
        git(wt, ["reset", "--hard", "-q", "HEAD~1"]);
        write(wt, "one.txt", "v3\n");
        await snapshots.end();

        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        const place = turn.places?.find((p) => p.path === wt);
        expect(place?.notes).toContain("May include changes from a reset.");

        // Frozen Turn N diff in wt preserves the warning.
        const frozen = await snapshots.placeDiff(place!, 1, realpathSync(wt), {});
        expect(frozen.notes).toContain("May include changes from a reset.");

        // Ownership filtering drops a hidden worktree's disclosure and notes instead of leaking them into the card.
        const hidden = applyVisiblePlaces(turn, () => false);
        expect(hidden.places).toEqual([]);
        expect(hidden.setAside).toBeUndefined();
        expect(hidden.notes ?? []).not.toContain("May include changes from a reset.");

        const visible = applyVisiblePlaces(turn, () => true);
        expect(visible.notes).toContain("May include changes from a reset.");
    });

    test("31. linked worktree multi-turn reset + restore reuses Turn 1's recorded reset decision", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "l1\nl2\n", "b.txt": "b1\n" });
        const wt = join(cwd, ".claude", "worktrees", "wt-reset2");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-reset2", wt]);
        write(wt, "a.txt", "l1\nl2\npre-session\n");
        git(wt, ["commit", "-q", "-am", "Pre-session in wt"]);

        // Turn 1 hard-resets away pre-session line in a.txt and edits b.txt (+1).
        await snapshots.begin(1, "hard reset and edit b in wt");
        snapshots.reach([wt]);
        git(wt, ["reset", "--hard", "-q", "HEAD~1"]);
        write(wt, "b.txt", "b1\nb2\n");
        git(wt, ["commit", "-q", "-am", "Edit b"]);
        await snapshots.end();

        // Turn 2 restores pre-session line in a.txt (+1).
        await snapshots.begin(2, "restore a in wt");
        snapshots.reach([wt]);
        write(wt, "a.txt", "l1\nl2\npre-session\n");
        await snapshots.end();

        const wtGitDir = git(wt, ["rev-parse", "--absolute-git-dir"]).out.trim();
        const sess = await snapshots.sessionInDiff({ real: realpathSync(wt), gitDir: wtGitDir }, (p) => p === wt, {});
        expect(sess.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0], ["b.txt", 1, 0]]);
        expect([sess.added, sess.removed]).toEqual([2, 0]);
        expect(sess.setAside).toBe("Excludes changes from a reset.");
    });

    test("32. soft reset to a commit without an oversized (>10 MB) file is not misclassified as a hard reset", async () => {
        const { cwd, snapshots } = setupRepo({ "keep.txt": "k1\n" });
        const wt = join(cwd, ".claude", "worktrees", "wt-soft-big");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-soft-big", wt]);
        // Pre-turn commit adds big.bin (>10 MB).
        writeFileSync(join(wt, "big.bin"), Buffer.alloc(10 * 1024 * 1024 + 64, 0x42));
        git(wt, ["add", "big.bin"]);
        git(wt, ["commit", "-q", "-m", "Add big file"]);

        // Turn runs soft reset to HEAD~1 (which lacks big.bin, while big.bin stays on disk) and edits keep.txt.
        await snapshots.begin(1, "soft reset with big file on disk");
        snapshots.reach([wt]);
        git(wt, ["reset", "--soft", "-q", "HEAD~1"]);
        write(wt, "keep.txt", "k1\nk2\n");
        await snapshots.end();

        const place = (await snapshots.changes({ scope: "turn", turnId: 1 })).places?.find((p) => p.path === wt);
        // Must NOT treat the soft reset as a hard reset (setAside must be undefined; ambiguousReset warning disclosed).
        expect(place?.setAside).toBeUndefined();
        expect(place?.notes).toContain("May include changes from a reset.");
    });

    test("33. unfrozen turnInPlace preserves place.notes/setAside, and GitHandles.shown redacts place.notes and strips server marks", () => {
        const secret = "sk-test-place-note-0123456789abcdef";
        registerSecret(secret);
        const place = {
            path: "/tmp/wt",
            branch: "feat/x",
            from: "a".repeat(40),
            paths: ["a.ts"],
            setAside: "Excludes changes from a merge.",
            notes: [`May include merged-in lines in ${secret}.ts.`],
            startMark: { gitDir: "/tmp/.git", size: 10 },
            endMark: { gitDir: "/tmp/.git", size: 20 },
            resets: { [`${"a".repeat(40)}:${"b".repeat(40)}`]: "apply" as const },
        };
        const baseInfo = { repo: true, scope: "branch" as const, files: [{ path: "a.ts", status: "modified" as const, change: "modified" as const, added: 1, removed: 0, hunks: [] }], added: 1, removed: 0, tracked: true, bases: [], more: 0 };
        const fallback = turnInPlace(baseInfo, place, 1);
        expect(fallback.setAside).toBe("Excludes changes from a merge.");
        expect(fallback.notes).toContain(`May include merged-in lines in ${secret}.ts.`);
        expect(fallback.notes).toContain("Turn snapshot was not kept; showing current files.");

        const shown = new GitHandles().shown({ ...baseInfo, scope: "turn", turnId: 1, places: [place] }, "/tmp/wt");
        const shownPlace = shown.places![0]!;
        expect(JSON.stringify(shownPlace)).not.toContain(secret);
        expect(shownPlace.notes?.[0]).toContain("May include merged-in lines in");
        expect("startMark" in shownPlace).toBe(false);
        expect("endMark" in shownPlace).toBe(false);
        expect("resets" in shownPlace).toBe(false);
    });

    test("34. readReflogEntries honors endMark without startMark, skipped oversized file in main folder isn't hard-reset, ambiguous reset replays warning in sessionInDiff, chmod+x filtered file stays filter-safe, and unfrozen placeFallbackDiff transports baseline", async () => {
        // (a) S4: endMark honored independently when startMark is missing.
        const { cwd, snapshots } = setupRepo({ "a.txt": "a0\n", "other.txt": "o0\n", ".gitattributes": "*.dat filter=lfs\n", "f.dat": "f0\n" });
        const gitDir = git(cwd, ["rev-parse", "--absolute-git-dir"]).out.trim();
        write(cwd, "a.txt", "a1\n");
        git(cwd, ["commit", "-q", "-am", "C1"]);
        const markAfterC1 = { gitDir, size: Bun.file(join(gitDir, "logs", "HEAD")).size };
        write(cwd, "a.txt", "a2\n");
        git(cwd, ["commit", "-q", "-am", "C2"]);
        const beforeC2 = await readReflogEntries(gitDir, { end: markAfterC1, spans: [[Date.now() - 60_000, Date.now() + 60_000]] });
        expect(beforeC2.some((e) => e.msg.includes("C1"))).toBe(true);
        expect(beforeC2.some((e) => e.msg.includes("C2"))).toBe(false);

        // (b) S10: main folder soft reset when oversized file is skipped in closing capture isn't misclassified as hard reset.
        const { cwd: bigCwd, snapshots: bigSnaps } = setupRepo({ "k.txt": "k1\n" });
        writeFileSync(join(bigCwd, "big.bin"), Buffer.alloc(10 * 1024 * 1024 + 64, 0x43));
        git(bigCwd, ["add", "big.bin"]);
        git(bigCwd, ["commit", "-q", "-m", "Add big"]);
        await bigSnaps.begin(1, "mixed reset with skipped big file");
        git(bigCwd, ["reset", "--mixed", "-q", "HEAD~1"]);
        write(bigCwd, "k.txt", "k1\nk2\n");
        await bigSnaps.end();
        const bigTurn = await bigSnaps.changes({ scope: "turn", turnId: 1 });
        expect(bigTurn.setAside).toBeUndefined();
        expect(bigTurn.notes).toContain("May include changes from a reset.");

        // (c) S13: ambiguous reset warning replays into linked-worktree sessionInDiff.
        const wtAmb = join(cwd, ".claude", "worktrees", "wt-amb-replay");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-amb-replay", wtAmb]);
        write(wtAmb, "a.txt", "v2\n");
        git(wtAmb, ["commit", "-q", "-am", "v2"]);
        await snapshots.begin(1, "ambiguous reset in wt");
        snapshots.reach([wtAmb]);
        git(wtAmb, ["reset", "--hard", "-q", "HEAD~1"]);
        write(wtAmb, "a.txt", "v3\n");
        await snapshots.end();
        const wtAmbGitDir = git(wtAmb, ["rev-parse", "--absolute-git-dir"]).out.trim();
        const ambSess = await snapshots.sessionInDiff({ real: realpathSync(wtAmb), gitDir: wtAmbGitDir }, (p) => p === wtAmb, {});
        expect(ambSess.notes).toContain("May include changes from a reset.");

        // (d) S15 & S16: filtered file with chmod +x declines freeze, preserves mode-change filter-safe note,
        // and placeFallbackDiff still transports the fast-forward on other.txt so incoming lines aren't leaked.
        const wtFilt = join(cwd, ".claude", "worktrees", "wt-filt-mode");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-filt-mode", wtFilt]);
        write(cwd, "other.txt", "o0\nfrom-main-1\nfrom-main-2\nfrom-main-3\n");
        git(cwd, ["commit", "-q", "-am", "Main other"]);
        await snapshots.begin(2, "ff other + edit other + chmod+x filtered f.dat");
        snapshots.reach([wtFilt]);
        git(wtFilt, ["merge", "-q", "--ff-only", "main"]);
        write(wtFilt, "other.txt", "o0\nfrom-main-1\nfrom-main-2\nfrom-main-3\nmine\n");
        write(wtFilt, "f.dat", "edited-f\n");
        chmodSync(join(wtFilt, "f.dat"), 0o755);
        await snapshots.end();

        const t2 = snapshots.list().find((t) => t.id === 2)!;
        const p2 = t2.places?.find((p) => p.path === wtFilt);
        expect(p2).toBeDefined();
        expect(p2!.frozen).toBeUndefined();
        const wtFiltGitDir = git(wtFilt, ["rev-parse", "--absolute-git-dir"]).out.trim();
        const fb = await snapshots.placeFallbackDiff(p2!, 2, { real: realpathSync(wtFilt), gitDir: wtFiltGitDir }, {});
        expect(fb.setAside).toBe("Excludes changes from a merge.");
        const otherFile = fb.files.find((f) => f.path === "other.txt");
        expect([otherFile?.added, otherFile?.removed]).toEqual([1, 0]);
        const datFile = fb.files.find((f) => f.path === "f.dat");
        expect(datFile?.hunks).toEqual([]);
        expect(datFile?.note).toContain("100644 → 100755");
    });

    test("35. another worktree: a live diff that can't replay the turn's merges doesn't say it left them out", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a0\n", "other.txt": "o0\n", ".gitattributes": "*.dat filter=lfs\n", "f.dat": "f0\n" });
        const wt = join(cwd, ".claude", "worktrees", "wt-no-reflog");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-no-reflog", wt]);
        write(cwd, "other.txt", "o0\nfrom-main-1\nfrom-main-2\n");
        git(cwd, ["commit", "-q", "-am", "Main other"]);
        await snapshots.begin(1, "ff + edit, with a file that keeps the turn from being frozen");
        snapshots.reach([wt]);
        git(wt, ["merge", "-q", "--ff-only", "main"]);
        write(wt, "other.txt", "o0\nfrom-main-1\nfrom-main-2\nmine\n");
        write(wt, "f.dat", "edited-f\n");
        await snapshots.end();
        const place = snapshots.list().find((t) => t.id === 1)!.places?.find((p) => p.path === wt);
        expect(place?.setAside).toBe("Excludes changes from a merge.");
        expect(place!.frozen).toBeUndefined();
        const gitDir = git(wt, ["rev-parse", "--absolute-git-dir"]).out.trim();
        // Its reflog gone (pruned, or the worktree made again): the merge can no longer be replayed.
        rmSync(join(gitDir, "logs", "HEAD"));
        const live = await snapshots.placeFallbackDiff(place!, 1, { real: realpathSync(wt), gitDir }, {});
        expect(live.setAside).toBeUndefined();
        expect(live.notes).toContain("Live diff may include incoming changes.");
        // What came in is in the count then, as the note says.
        const other = live.files.find((f) => f.path === "other.txt");
        expect([other?.added, other?.removed]).toEqual([3, 0]);
    });

    test("36. another worktree: a filtered file the turn committed and then made executable keeps its new mode", async () => {
        const { cwd, snapshots } = setupRepo({ "other.txt": "o0\n", ".gitattributes": "*.dat filter=lfs\n", "f.dat": "f0\n" });
        const wt = join(cwd, ".claude", "worktrees", "wt-filt-commit-mode");
        git(cwd, ["worktree", "add", "-q", "-b", "feat/wt-filt-commit-mode", wt]);
        write(cwd, "other.txt", "o0\nfrom-main\n");
        git(cwd, ["commit", "-q", "-am", "Main other"]);
        await snapshots.begin(1, "ff, commit a filtered file, chmod +x it");
        snapshots.reach([wt]);
        git(wt, ["merge", "-q", "--ff-only", "main"]);
        write(wt, "f.dat", "committed-f\n");
        git(wt, ["commit", "-q", "-am", "Edit filtered"]);
        chmodSync(join(wt, "f.dat"), 0o755);
        await snapshots.end();
        const place = snapshots.list().find((t) => t.id === 1)!.places?.find((p) => p.path === wt);
        expect(place).toBeDefined();
        expect(place!.frozen?.["f.dat"]?.n?.[0]).toBe("100755");
    });

    test("37. a conflict resolved by the turn, our side committed before it: its resolution is shown, what else came in isn't", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\na3\na4\na5\n" });
        git(cwd, ["switch", "-q", "-c", "side"]);
        write(cwd, "a.txt", "a1\nSIDE\na3\na4\na5\n");
        write(cwd, "side.txt", "s1\ns2\ns3\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Side"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "a.txt", "a1\nMAIN\na3\na4\na5\n");
        git(cwd, ["commit", "-q", "-am", "Main, before the turn"]);

        await snapshots.begin(1, "merge side and settle the conflict");
        expect(git(cwd, ["merge", "--no-edit", "side"], false).code).not.toBe(0);
        write(cwd, "a.txt", "a1\nMAIN+SIDE\na3\na4\na5\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "--no-edit"]);
        await snapshots.end();
        const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 1]], added: 1, removed: 1, setAside: "Excludes changes from a merge." });
        expect(turnFull.files[0]!.hunks.flatMap((h) => h.lines).filter((l) => l.t !== "ctx").map((l) => `${l.t}:${l.text}`).sort()).toEqual(["add:MAIN+SIDE", "del:MAIN"]);
        expect(turnFull.notes ?? []).toEqual([]);
    });

    test("38. a commit made on another branch and left there is listed as committed, and marked: it isn't in the folder", async () => {
        const { cwd, snapshots } = setupRepo({ "b.txt": "b1\nb2\n" });
        git(cwd, ["switch", "-q", "-c", "other"]);
        write(cwd, "o.txt", "o1\no2\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Only on other"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "fix it on other too, then come back");
        git(cwd, ["switch", "-q", "other"]);
        write(cwd, "o.txt", "o1\no2\nfixed\n");
        git(cwd, ["commit", "-q", "-am", "Fix on other"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "b.txt", "b1\nb2\nhere\n");
        await snapshots.end();
        // The folder is on main again: nothing came in, nothing was left out. What it committed on `other` is its work
        // all the same, shown as that commit has it; o.txt was never here.
        const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["b.txt", 1, 0], ["o.txt", 1, 0]], added: 2, removed: 0 });
        expect(turnFull.notes ?? []).toEqual([]);
        expect([marks(turnFull), marks(sessionFull)]).toEqual([{ "o.txt": "gone" }, { "o.txt": "gone" }]);
        expect(turnFull.files[1]!.pieces).toEqual([{ label: "On other", hunks: 1, added: 1, removed: 0 }]);

        // Away and back with nothing done: nothing listed, nothing said.
        await snapshots.begin(2, "look at other");
        git(cwd, ["switch", "-q", "other"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();
        const t2 = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect([t2.files, t2.setAside, t2.notes ?? []]).toEqual([[], undefined, []]);
    });

    test("39. the turn's own commit is kept as its work after switching to another branch and back to it, and what it left on the other is listed apart", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n" });
        await snapshots.begin(1, "commit, branch off, commit again, come back");
        write(cwd, "a.txt", "a1\na2\nfirst\n");
        git(cwd, ["commit", "-q", "-am", "First"]);
        git(cwd, ["switch", "-q", "-c", "try"]);
        write(cwd, "a.txt", "a1\na2\nfirst\nsecond\n");
        git(cwd, ["commit", "-q", "-am", "Second, on try"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();
        // main holds its first commit; the second stayed on `try`: each line once, where it is.
        const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 2, 0]], added: 2, removed: 0 });
        expect(turnFull.files[0]!.pieces).toEqual([{ label: "On try", hunks: 1, added: 1, removed: 0 }, { label: "In the folder", hunks: 1, added: 1, removed: 0 }]);
        expect(turnFull.files[0]!.hunks.flatMap((h) => h.lines).filter((l) => l.t === "add").map((l) => l.text)).toEqual(["second", "first"]);
        // Marked in both views while the folder hasn't the file as `try` has it, though it has it as the turn left it here.
        expect([marks(turnFull), marks(sessionFull), sessionFull.files[0]!.pieces?.map((x) => x.label), sessionFull.files[0]!.between]).toEqual([{ "a.txt": "changed" }, { "a.txt": "changed" }, ["Turn 1, on try", "Turn 1"], undefined]);
        git(cwd, ["switch", "-q", "try"]);
        expect([marks(await snapshots.changes({ scope: "turn", turnId: 1 })), marks(await snapshots.changes({ scope: "session" }))]).toEqual([{}, {}]);
    });

    test("40. a reset whose kind can't be told from the files is said, not guessed", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "l1\nl2\nl3\nl4\nl5\n" });
        write(cwd, "a.txt", "l1\nl2\nl3\nl4\nl5\nl6\nl7\n");
        git(cwd, ["commit", "-q", "-am", "Two more, before the turn"]);
        await snapshots.begin(1, "undo the commit and empty the file");
        git(cwd, ["reset", "-q", "--soft", "HEAD~1"]);
        write(cwd, "a.txt", "");
        await snapshots.end();
        const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 0, 7]], added: 0, removed: 7 });
        expect(turnFull.notes).toEqual(["May include changes from a reset."]);
    });

    test("41. a merge taken out again with git revert: its lines' removal is the turn's, on every surface", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\na3\na4\na5\n", "b.txt": "b1\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "a.txt", "U2\na1\na2\na3\na4\na5\nU1\n");
        write(cwd, "u1.txt", "u1\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Up"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "b.txt", "b1\nmain\n");
        git(cwd, ["commit", "-q", "-am", "Main"]);
        await snapshots.begin(1, "merge, then take it out");
        git(cwd, ["merge", "-q", "--no-ff", "--no-edit", "up"]);
        git(cwd, ["revert", "--no-edit", "-m", "1", "HEAD"]);
        await snapshots.end();
        const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 0, 2], ["u1.txt", 0, 1]], added: 0, removed: 3, setAside: "Excludes changes from a merge." });
        expect(turnFull.incomplete).toBe(false);
    });

    test("42. patches applied with git am are the turn's own commits, as a cherry-pick is", async () => {
        const { cwd, base, snapshots } = setupRepo({ "a.txt": "a1\n" });
        git(cwd, ["switch", "-q", "-c", "side"]);
        write(cwd, "a.txt", "a1\npatched\n");
        git(cwd, ["commit", "-q", "-am", "A patch"]);
        const patch = join(base, "0001.patch");
        writeFileSync(patch, git(cwd, ["format-patch", "-1", "--stdout"]).out);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(1, "apply the patch");
        git(cwd, ["am", "-q", patch]);
        await snapshots.end();
        await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 0]], added: 1, removed: 0 });
    });

    test("43. a finished turn answers the same once git's reflog has been expired", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "a.txt", "a1\na2\nup1\nup2\n");
        write(cwd, "up.txt", "u\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Up"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(1, "fast-forward and add a line");
        git(cwd, ["merge", "-q", "--ff-only", "up"]);
        write(cwd, "a.txt", "a1\na2\nup1\nup2\nmine\n");
        await snapshots.end();
        const expected = { files: [["a.txt", 1, 0]] as [string, number, number][], added: 1, removed: 0, setAside: "Excludes changes from a merge." };
        await expectAllFourAgree(snapshots, 1, expected);
        git(cwd, ["reflog", "expire", "--expire=now", "--all"]);
        await expectAllFourAgree(snapshots, 1, expected);
        // And read again from its record, as after a restart.
        await expectAllFourAgree(new TurnSnapshots(snapshots.dir, cwd), 1, expected);
    });

    test("48. the turn's own commit, made on a branch and then merged or rebased into where the folder ends, is its work", async () => {
        for (const [how, note] of [
            [["merge", "-q", "mine"], undefined],
            [["merge", "-q", "--no-ff", "--no-edit", "mine"], undefined],
            [["rebase", "-q", "mine"], undefined],
        ] as const) {
            const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n" });
            await snapshots.begin(1, "commit on a branch, bring it to main");
            git(cwd, ["checkout", "-q", "-b", "mine"]);
            write(cwd, "a.txt", "a1\na2\nt\n");
            git(cwd, ["commit", "-q", "-am", "t"]);
            git(cwd, ["checkout", "-q", "main"]);
            git(cwd, [...how]);
            await snapshots.end();
            const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 0]], added: 1, removed: 0 });
            expect([how[0], turnFull.setAside]).toEqual([how[0], note]);
            // A later turn that goes away and comes back: still the session's line.
            git(cwd, ["branch", "-q", "elsewhere", "HEAD~1"]);
            await snapshots.begin(2, "look elsewhere");
            git(cwd, ["checkout", "-q", "elsewhere"]);
            git(cwd, ["checkout", "-q", "main"]);
            await snapshots.end();
            const session = await snapshots.changes({ scope: "session" });
            expect(session.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
        }
    });

    test("49. two turns: a commit on a branch in one, merged into main in the next, is the session's; with what the branch had, which isn't", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n" });
        git(cwd, ["switch", "-q", "-c", "feature"]);
        write(cwd, "f.txt", "f1\nf2\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Feature"]);
        await snapshots.begin(1, "commit on feature");
        write(cwd, "f.txt", "f1\nf2\nmine\n");
        git(cwd, ["commit", "-q", "-am", "Mine"]);
        await snapshots.end();
        await snapshots.begin(2, "merge it into main");
        git(cwd, ["checkout", "-q", "main"]);
        git(cwd, ["merge", "-q", "feature"]);
        await snapshots.end();
        const session = await snapshots.changes({ scope: "session" });
        expect(session.files.map((f) => [f.path, f.added, f.removed])).toEqual([["f.txt", 1, 0]]);
    });

    test("50. the session's commit, rebased by hand between turns: its lines are still the session's after a switch away and back", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n", "c.txt": "c1\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "c.txt", "c1\nup\n");
        git(cwd, ["commit", "-q", "-am", "Up"]);
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["branch", "-q", "feature"]);
        await snapshots.begin(1, "commit a line");
        write(cwd, "a.txt", "a1\na2\nt1\n");
        git(cwd, ["commit", "-q", "-am", "t1"]);
        await snapshots.end();
        // By hand: the session's commit, moved onto what came in.
        git(cwd, ["rebase", "-q", "up"]);
        await snapshots.begin(2, "away and back, and a line");
        git(cwd, ["checkout", "-q", "feature"]);
        git(cwd, ["checkout", "-q", "main"]);
        write(cwd, "a.txt", "a1\na2\nt1\nt2\n");
        await snapshots.end();
        const session = await snapshots.changes({ scope: "session" });
        expect(session.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 2, 0]]);
    });

    test("51. the session's commit on a branch it left is listed from then on; merged in, rebased onto, switched or reset to by hand between turns, it's no longer marked", async () => {
        for (const how of [["merge", "-q", "mine"], ["merge", "-q", "--no-ff", "--no-edit", "mine"], ["rebase", "-q", "mine"], ["switch", "-q", "mine"], ["reset", "-q", "--hard", "mine"]]) {
            const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n", "b.txt": "b1\n" });
            await snapshots.begin(1, "commit on a branch, back to main");
            git(cwd, ["checkout", "-q", "-b", "mine"]);
            write(cwd, "a.txt", "a1\na2\nt\n");
            git(cwd, ["commit", "-q", "-am", "t"]);
            git(cwd, ["checkout", "-q", "main"]);
            await snapshots.end();
            const left = await snapshots.changes({ scope: "turn", turnId: 1 });
            expect([counts(left), marks(left)]).toEqual([[["a.txt", 1, 0]], { "a.txt": "changed" }]);
            const before = await snapshots.changes({ scope: "session" });
            expect([counts(before), marks(before)]).toEqual([[["a.txt", 1, 0]], { "a.txt": "changed" }]);
            git(cwd, [...how]);
            await snapshots.begin(2, "another file");
            write(cwd, "b.txt", "b1\nt2\n");
            await snapshots.end();
            const session = await snapshots.changes({ scope: "session" });
            expect([how.join(" "), counts(session), marks(session)]).toEqual([how.join(" "), [["a.txt", 1, 0], ["b.txt", 1, 0]], {}]);
            // The turn's own view too: the folder has its commit again.
            expect(marks(await snapshots.changes({ scope: "turn", turnId: 1 }))).toEqual({});
        }
    });

    test("52. lines uncommitted before the turn, taken out by it before it commits on a branch and leaves: its commit would have carried them away, and is listed without them", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n", "b.txt": "b1\n" });
        write(cwd, "a.txt", "a1\na2\nmine\n");
        await snapshots.begin(1, "take the line out, commit elsewhere, come back");
        git(cwd, ["checkout", "-q", "-b", "side"]);
        write(cwd, "a.txt", "a1\na2\n");
        write(cwd, "b.txt", "b1\nt\n");
        git(cwd, ["commit", "-q", "-am", "t"]);
        git(cwd, ["checkout", "-q", "main"]);
        await snapshots.end();
        // Nothing of its in the folder. On `side`: its line in b.txt, and a.txt without the line the commit would have taken.
        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect(counts(turn)).toEqual([["a.txt", 0, 1], ["b.txt", 1, 0]]);
        expect(turn.files.map((f) => f.pieces?.map((x) => x.label))).toEqual([["On side"], ["On side"]]);
        // a.txt is in the folder as that commit has it; b.txt isn't.
        expect(marks(turn)).toEqual({ "b.txt": "changed" });
    });

    test("53. a commit of some files only: what was uncommitted before the turn in another stays in the folder over a switch, and isn't the turn's", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n", "b.txt": "b1\n" });
        write(cwd, "a.txt", "a1\na2\nmine\n");
        await snapshots.begin(1, "commit one file on a branch, edit the other, come back");
        git(cwd, ["checkout", "-q", "-b", "side"]);
        write(cwd, "b.txt", "b1\nt\n");
        git(cwd, ["add", "b.txt"]);
        git(cwd, ["commit", "-q", "-m", "t"]);
        write(cwd, "a.txt", "a0\na1\na2\nmine\n");
        git(cwd, ["checkout", "-q", "main"]);
        await snapshots.end();
        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect(counts(turn)).toEqual([["a.txt", 1, 0], ["b.txt", 1, 0]]);
        expect(turn.files.map((f) => f.pieces?.map((x) => x.label))).toEqual([undefined, ["On side"]]);
    });

    test("54. a file not committed before the turn, taken by its commit on a branch it leaves, is gone with it: also once the folder is back where it began", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n" });
        git(cwd, ["switch", "-q", "-c", "other"]);
        write(cwd, "o.txt", "o1\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Other"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "mine.txt", "mine\n");
        await snapshots.begin(1, "elsewhere, a commit on a branch, and back");
        git(cwd, ["checkout", "-q", "other"]);
        git(cwd, ["checkout", "-q", "-b", "side"]);
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "t"]);
        git(cwd, ["checkout", "-q", "other"]);
        git(cwd, ["checkout", "-q", "main"]);
        await snapshots.end();
        expect((await snapshots.changes({ scope: "turn", turnId: 1 })).files).toEqual([]);
    });

    test("55. a rebase there and back within the second makes the turn's very commit again: the answer still comes", async () => {
        const when = { GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "u.txt": "u1\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "u.txt", "u1\nu2\n");
        git(cwd, ["commit", "-q", "-am", "Up"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(1, "commit, rebase onto up, and back");
        write(cwd, "a.txt", "a1\nt\n");
        git(cwd, ["commit", "-q", "-am", "t"], true, when);
        const made = git(cwd, ["rev-parse", "HEAD"]).out.trim();
        git(cwd, ["rebase", "-q", "up"], true, when);
        git(cwd, ["rebase", "-q", "--onto", "up~1", "up"], true, when);
        expect(git(cwd, ["rev-parse", "HEAD"]).out.trim()).toBe(made);
        git(cwd, ["checkout", "-q", "up"]);
        await snapshots.end();
        // Its commit is on main, which the folder left.
        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect([counts(turn), turn.files[0]?.pieces?.map((x) => x.label), marks(turn)]).toEqual([[["a.txt", 1, 0]], ["On main"], { "a.txt": "changed" }]);
    });

    test("56. a rebase onto what was merged in already makes the branch's commits again: a line it puts back that way isn't the turn's", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "c.txt": "c1\nc2\nc3\n" });
        // The same change twice: upstream, and in a copy of it on a branch of the person's.
        for (const branch of ["up", "copy"]) {
            git(cwd, ["switch", "-q", "-c", branch, "main"]);
            write(cwd, "c.txt", "c1\nup\nc2\nc3\n");
            git(cwd, ["commit", "-q", "-am", `Line, on ${branch}`]);
        }
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["merge", "-q", "up"]);
        git(cwd, ["merge", "-q", "--no-edit", "copy"]);
        // Upstream takes the line out again.
        git(cwd, ["switch", "-q", "up"]);
        write(cwd, "c.txt", "c1\nc2\nc3\n");
        git(cwd, ["commit", "-q", "-am", "Line out"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(1, "merge up, rebase onto it, add a line");
        git(cwd, ["merge", "-q", "--no-edit", "up"]);
        expect(readFileSync(join(cwd, "c.txt"), "utf-8")).toBe("c1\nc2\nc3\n");
        // The copy is made again on top, and puts the line back.
        git(cwd, ["rebase", "-q", "up"]);
        expect(readFileSync(join(cwd, "c.txt"), "utf-8")).toBe("c1\nup\nc2\nc3\n");
        write(cwd, "a.txt", "a1\nt\n");
        await snapshots.end();
        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
    });

    test("57. the turn's commit takes out a line the branch it's then rebased onto took out too: taken out there, not by the turn", async () => {
        // With another file in its commit, and without: then the rebase drops the commit, which has nothing left.
        for (const alone of [false, true]) {
            const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "c.txt": "c1\nc2\nc3\n" });
            git(cwd, ["switch", "-q", "-c", "up"]);
            write(cwd, "c.txt", "c1\nc3\n");
            git(cwd, ["commit", "-q", "-am", "Up"]);
            git(cwd, ["switch", "-q", "main"]);
            await snapshots.begin(1, "take the line out, commit, rebase onto up");
            write(cwd, "c.txt", "c1\nc3\n");
            if (!alone) write(cwd, "a.txt", "a1\nt\n");
            git(cwd, ["commit", "-q", "-am", "t"]);
            git(cwd, ["rebase", "-q", "up"]);
            await snapshots.end();
            const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
            expect([alone, turn.files.map((f) => [f.path, f.added, f.removed])]).toEqual([alone, alone ? [] : [["a.txt", 1, 0]]]);
        }
    });

    test("58. a line uncommitted before the turn, taken out by it before it commits: still taken out by it after a branch it made and left", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n", "b.txt": "b1\n" });
        write(cwd, "a.txt", "a1\na2\nmine\n");
        await snapshots.begin(1, "take the line out, commit, a commit on a branch, come back");
        write(cwd, "a.txt", "a1\na2\n");
        write(cwd, "b.txt", "b1\nt\n");
        git(cwd, ["commit", "-q", "-am", "t"]);
        git(cwd, ["checkout", "-q", "-b", "side"]);
        write(cwd, "b.txt", "b1\nt\nt2\n");
        git(cwd, ["commit", "-q", "-am", "t2"]);
        git(cwd, ["checkout", "-q", "main"]);
        await snapshots.end();
        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        // And the line it committed on `side`, beside the one main has.
        expect(counts(turn)).toEqual([["a.txt", 0, 1], ["b.txt", 2, 0]]);
        expect(turn.files[1]!.pieces?.map((x) => [x.label, x.added])).toEqual([["On side", 1], ["In the folder", 1]]);
    });

    test("59. a merge of a branch that has a line the folder's branch has too, taken out in the folder and not committed: the merge doesn't put it back", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\na3\n" });
        for (const [branch, body] of [["one", "a1\nsame\na2\na3\n"], ["two", "a1\nsame\na2\na3\nmore\n"]] as const) {
            git(cwd, ["switch", "-q", "-c", branch, "main"]);
            write(cwd, "a.txt", body);
            git(cwd, ["commit", "-q", "-am", `On ${branch}`]);
        }
        git(cwd, ["switch", "-q", "one"]);
        write(cwd, "a.txt", "a1\na2\na3\n");
        await snapshots.begin(1, "merge two, over what's uncommitted");
        git(cwd, ["stash", "-q"]);
        git(cwd, ["merge", "-q", "--no-edit", "two"]);
        git(cwd, ["stash", "pop", "-q"]);
        expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("a1\na2\na3\nmore\n");
        await snapshots.end();
        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect([turn.files.map((f) => [f.path, f.added, f.removed]), turn.setAside]).toEqual([[], "Excludes changes from a merge."]);
    });

    test("60. the session's commit on a branch it left, merged by hand into another branch that the folder's branch is then fast-forwarded to: listed all along, and marked only while the folder hasn't it", async () => {
        // The folder's branch as the other one began, and ahead of it.
        for (const ahead of [false, true]) {
            const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n", "c.txt": "c1\n", "d.txt": "d1\n" });
            git(cwd, ["switch", "-q", "-c", "feature"]);
            write(cwd, "f.txt", "f1\n");
            git(cwd, ["add", "-A"]);
            git(cwd, ["commit", "-q", "-m", "Feature"]);
            git(cwd, ["switch", "-q", "main"]);
            if (ahead) {
                write(cwd, "d.txt", "d1\nd2\n");
                git(cwd, ["commit", "-q", "-am", "More on main"]);
            }
            await snapshots.begin(1, "commit on a branch, back to main");
            git(cwd, ["checkout", "-q", "-b", "mine"]);
            write(cwd, "a.txt", "a1\na2\nt\n");
            git(cwd, ["commit", "-q", "-am", "t"]);
            git(cwd, ["checkout", "-q", "main"]);
            await snapshots.end();
            git(cwd, ["checkout", "-q", "feature"]);
            git(cwd, ["merge", "-q", "--no-edit", "mine"]);
            git(cwd, ["checkout", "-q", "main"]);
            git(cwd, ["merge", "-q", "--ff-only", "feature"]);
            await snapshots.begin(2, "another file");
            write(cwd, "c.txt", "c1\nt2\n");
            await snapshots.end();
            const session = await snapshots.changes({ scope: "session" });
            expect([ahead, counts(session), marks(session)]).toEqual([ahead, [["a.txt", 1, 0], ["c.txt", 1, 0]], {}]);
            // Away from it by hand, and the lines aren't in the folder: listed still, and marked.
            git(cwd, ["checkout", "-q", "--detach", "HEAD~1"]);
            await snapshots.begin(3, "look");
            await snapshots.end();
            const away = await snapshots.changes({ scope: "session" });
            expect([ahead, counts(away), marks(away)]).toEqual([ahead, [["a.txt", 1, 0], ["c.txt", 1, 0]], { "a.txt": "changed" }]);
        }
    });

    test("61. the session's lines merged in by hand, one of them then changed by hand: listed as the session committed them, and marked", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\na3\na4\na5\na6\n", "c.txt": "c1\n" });
        await snapshots.begin(1, "commit on a branch, back to main");
        git(cwd, ["checkout", "-q", "-b", "mine"]);
        write(cwd, "a.txt", "a1\na two (turn)\na3\na4\na5\na6\nt\n");
        git(cwd, ["commit", "-q", "-am", "t"]);
        git(cwd, ["checkout", "-q", "main"]);
        await snapshots.end();
        git(cwd, ["merge", "-q", "mine"]);
        write(cwd, "a.txt", "a1\na two (turn)\na3\na4\na5\na6\nt changed by hand\n");
        git(cwd, ["commit", "-q", "-am", "By hand"]);
        await snapshots.begin(2, "another file");
        write(cwd, "c.txt", "c1\nt2\n");
        await snapshots.end();
        const session = await snapshots.changes({ scope: "session" });
        expect([counts(session), marks(session)]).toEqual([[["a.txt", 2, 1], ["c.txt", 1, 0]], { "a.txt": "changed" }]);
        expect(JSON.stringify(session.files[0])).not.toContain("by hand");
    });

    test("62. a file a turn made, with lines added to it by hand between turns: the session's lines are the turn's only", async () => {
        // Not committed at all; and committed by the turn, the lines by hand in a commit of their own.
        for (const committed of [false, true]) {
            const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "b.txt": "b1\n" });
            await snapshots.begin(1, "a new file");
            write(cwd, "n.txt", "n1\nn2\nn3\n");
            if (committed) {
                git(cwd, ["add", "-A"]);
                git(cwd, ["commit", "-q", "-m", "t1"]);
            }
            await snapshots.end();
            write(cwd, "n.txt", "n1\nn2\nn3\nhand1\nhand2\n");
            if (committed) git(cwd, ["commit", "-q", "-am", "By hand"]);
            await snapshots.begin(2, "another file");
            write(cwd, "b.txt", "b1\nt2\n");
            await snapshots.end();
            const session = await snapshots.changes({ scope: "session" });
            expect([committed, session.files.map((f) => [f.path, f.added, f.removed])]).toEqual([committed, [["b.txt", 1, 0], ["n.txt", 3, 0]]]);
        }
    });

    test("63. the session's commit, then a fast-forward to a commit made on top of it elsewhere that changes the same file: its lines stay the session's", async () => {
        // The file: made by the turn; there before, the turn adding lines at its end and the other commit right after
        // them, or changing its first line. The fast-forward: by hand between turns, or by the next turn.
        for (const [name, before, mine, theirs, counts] of [
            ["made by the turn", undefined, "n1\nn2\nn3\n", "n1\nn2\nn3\nup1\nup2\n", [3, 0]],
            ["lines after its lines", "n1\nn2\n", "n1\nn2\nt1\nt2\n", "n1\nn2\nt1\nt2\nup1\n", [2, 0]],
            ["its first line", "n1\nn2\n", "n1\nn2\nt1\nt2\n", "N1\nn2\nt1\nt2\n", [2, 0]],
        ] as const) {
            for (const byTurn of [false, true]) {
                const { base, cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "b.txt": "b1\n", ...(before ? { "n.txt": before } : {}) });
                await snapshots.begin(1, "commit lines");
                write(cwd, "n.txt", mine);
                git(cwd, ["add", "-A"]);
                git(cwd, ["commit", "-q", "-m", "t1"]);
                await snapshots.end();
                // Elsewhere (another checkout, as after a push): a commit on top of the session's.
                const other = join(base, "other");
                git(cwd, ["worktree", "add", "-q", "-b", "up", other]);
                write(other, "n.txt", theirs);
                git(other, ["commit", "-q", "-am", "Up"]);
                if (!byTurn) git(cwd, ["merge", "-q", "--ff-only", "up"]);
                await snapshots.begin(2, "another file");
                if (byTurn) git(cwd, ["merge", "-q", "--ff-only", "up"]);
                write(cwd, "b.txt", "b1\nt2\n");
                await snapshots.end();
                const session = await snapshots.changes({ scope: "session" });
                expect([name, byTurn, session.files.map((f) => [f.path, f.added, f.removed])]).toEqual([name, byTurn, [["b.txt", 1, 0], ["n.txt", ...counts]]]);
                const turn = await snapshots.changes({ scope: "turn", turnId: 2 });
                expect([name, byTurn, turn.files.map((f) => [f.path, f.added, f.removed])]).toEqual([name, byTurn, [["b.txt", 1, 0]]]);
            }
        }
    });

    test("64. lines put in, changed or taken out by hand between turns among the lines a turn wrote: the session's are the turn's, as it wrote them, and the file is marked", async () => {
        for (const [name, before, mine, theirs, wrote] of [
            // A file the turn made: a line put in its middle, and its first line changed (the person's from then on).
            ["in a file the turn made", undefined, "n1\nn2\nn3\nn4\n", "N1\nn2\nhand1\nn3\nn4\n", [4, 0]],
            // A file that was there: a line between the turn's two, and the line after them changed.
            ["between the turn's lines", "a1\na2\na3\na4\n", "a1\na2\nt1\nt2\na3\na4\n", "a1\na2\nt1\nhand1\nt2\nA3\na4\n", [2, 0]],
            // One of the turn's lines taken out, and two put beside the other.
            ["one of them taken out", "a1\na2\na3\n", "a1\nt1\nt2\na2\na3\n", "a1\nt1\nhand1\nhand2\na2\na3\n", [2, 0]],
            // Lines right after a line the turn changed, taken out.
            ["lines after a changed line taken out", "a1\na2\na3\na4\na5\na6\na7\na8\n", "a1\na2\na3\nT4\na5\na6\na7\na8\n", "a1\na2\na3\nT4\na8\n", [1, 1]],
            // One of two lines the turn changed, changed again by hand or taken out.
            ["a changed line changed again", "a1\na2\na3\na4\n", "a1\nT2\nT3\na4\n", "a1\nT2\nH3\na4\n", [2, 2]],
            ["a changed line taken out", "a1\na2\na3\na4\n", "a1\nT2\nT3\na4\n", "a1\nT2\na4\n", [2, 2]],
        ] as const) {
            for (const committed of [false, true]) {
                const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "b.txt": "b1\n", ...(before ? { "n.txt": before } : {}) });
                await snapshots.begin(1, "lines");
                write(cwd, "n.txt", mine);
                if (committed) {
                    git(cwd, ["add", "-A"]);
                    git(cwd, ["commit", "-q", "-m", "t1"]);
                }
                await snapshots.end();
                write(cwd, "n.txt", theirs);
                if (committed) git(cwd, ["commit", "-q", "-am", "By hand"]);
                await snapshots.begin(2, "another file");
                write(cwd, "b.txt", "b1\nt2\n");
                await snapshots.end();
                const session = await snapshots.changes({ scope: "session" });
                expect(`${name}, ${committed ? "committed" : "not committed"}: ${JSON.stringify(counts(session))} ${JSON.stringify(marks(session))}`).toBe(`${name}, ${committed ? "committed" : "not committed"}: ${JSON.stringify([["b.txt", 1, 0], ["n.txt", ...wrote]])} {"n.txt":"changed"}`);
                // What it draws is the turn's own change, none of the person's.
                expect(JSON.stringify(session.files[1])).not.toMatch(/hand|N1|A3|H3/);
            }
        }
    });

    test("65. another branch rebased by hand onto the session's, then a turn commits aside and comes back: what a merge brought stays set aside", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "f.txt": "f1\nf2\nf3\n" });
        // Elsewhere: lines in f.txt, and on a branch one commit further, a change to a.txt.
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "f.txt", "f1\nup1\nup2\nup3\nf2\nf3\n");
        git(cwd, ["commit", "-q", "-am", "Up"]);
        git(cwd, ["switch", "-q", "-c", "other"]);
        write(cwd, "a.txt", "a1\nother1\n");
        git(cwd, ["commit", "-q", "-am", "Other"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "commit, and merge what's upstream");
        write(cwd, "c.txt", "c1\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "t1"]);
        git(cwd, ["merge", "-q", "--no-edit", "--no-ff", "up"]);
        git(cwd, ["switch", "-q", "-c", "feat"]);
        await snapshots.end();

        git(cwd, ["switch", "-q", "other"]);
        git(cwd, ["rebase", "-q", "feat"]);

        await snapshots.begin(2, "a line on a branch aside");
        git(cwd, ["switch", "-q", "-c", "aside"]);
        write(cwd, "f.txt", "f1\nup1\nup2\nup3\nf2\nt2\nf3\n");
        git(cwd, ["commit", "-q", "-am", "t2"]);
        git(cwd, ["switch", "-q", "-"]);
        await snapshots.end();

        // The folder has upstream's lines and the session's file; the second turn's line is on its branch, and listed as there.
        const session = await snapshots.changes({ scope: "session" });
        expect([counts(session), marks(session)]).toEqual([[["c.txt", 1, 0], ["f.txt", 1, 0]], { "f.txt": "changed" }]);
        const turn = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect([counts(turn), turn.files[0]?.pieces?.map((x) => x.label), marks(turn)]).toEqual([[["f.txt", 1, 0]], ["On aside"], { "f.txt": "changed" }]);
    });

    test("66. upstream's commit rebased by hand onto the session's, then merged again with more: Git merges the two, and nothing of it is the session's", async () => {
        const { base, cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "f.txt": "f1\nf2\nf3\nf4\nf5\nf6\nf7\nf8\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "f.txt", "f1\nf2\nb1\nb2\nb3\nf3\nf4\nf5\nf6\nf7\nf8\n");
        git(cwd, ["commit", "-q", "-am", "Up 1"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "a commit aside, then onto upstream");
        git(cwd, ["switch", "-q", "-c", "feat"]);
        write(cwd, "c.txt", "c1\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "t1"]);
        git(cwd, ["switch", "-q", "-"]);
        git(cwd, ["rebase", "-q", "up"]);
        await snapshots.end();

        // By hand: upstream's commit onto the session's. Elsewhere: upstream changes a line further down.
        git(cwd, ["rebase", "-q", "feat"]);
        const other = join(base, "other");
        git(cwd, ["worktree", "add", "-q", other, "up"]);
        write(other, "f.txt", "f1\nf2\nb1\nb2\nb3\nf3\nf4\nf5\nf6\nf7\nF8\n");
        git(other, ["commit", "-q", "-am", "Up 2"]);

        await snapshots.begin(2, "merge upstream");
        git(cwd, ["merge", "-q", "--no-edit", "up"]);
        write(cwd, "a.txt", "a1\nt2\n");
        await snapshots.end();

        expect(readFileSync(join(cwd, "f.txt"), "utf-8")).toBe("f1\nf2\nb1\nb2\nb3\nf3\nf4\nf5\nf6\nf7\nF8\n");
        const session = await snapshots.changes({ scope: "session" });
        expect(session.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0], ["c.txt", 1, 0]]);
        const turn = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
    });

    test("67. Git can't read the repository as the view is worked out: it says what a merge brought in may be counted", async () => {
        // A submodule's entry, which a merge moves: Git reads .gitmodules to compare the two commits, and can't.
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "f.txt": "f1\n" });
        const first = git(cwd, ["rev-parse", "HEAD"]).out.trim();
        git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${first},sub`]);
        git(cwd, ["commit", "-q", "-m", "A submodule"]);
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "f.txt", "f1\nup1\n");
        git(cwd, ["add", "f.txt"]);
        git(cwd, ["update-index", "--cacheinfo", `160000,${git(cwd, ["rev-parse", "HEAD"]).out.trim()},sub`]);
        git(cwd, ["commit", "-q", "-m", "Up"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(1, "commit, merge, and a file Git can't read its settings from");
        write(cwd, "a.txt", "a1\nt1\n");
        git(cwd, ["add", "a.txt"]);
        git(cwd, ["commit", "-q", "-m", "t1"]);
        git(cwd, ["merge", "-q", "--no-edit", "up"]);
        write(cwd, ".gitmodules", "this is no setting\n");
        await snapshots.end();
        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        // The merge's line is listed as the turn's, and the view says it may be.
        expect(turn.files.filter((f) => f.path === "f.txt").map((f) => [f.path, f.added, f.removed])).toEqual([["f.txt", 1, 0]]);
        expect(turn.notes ?? []).toContain("May include merged-in lines: Git couldn't be read.");
    });

    test("68. a submodule never fetched, which a merge moves and a branch switch takes away and brings back: not a file the turn changed", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "f.txt": "f1\n" });
        git(cwd, ["branch", "bare"]);
        const first = git(cwd, ["rev-parse", "HEAD"]).out.trim();
        // The submodule's entry and its folder, empty as Git leaves it without `submodule update`.
        mkdirSync(join(cwd, "sub"));
        git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${first},sub`]);
        git(cwd, ["commit", "-q", "-m", "A submodule"]);
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "f.txt", "f1\nup1\n");
        git(cwd, ["add", "f.txt"]);
        git(cwd, ["update-index", "--cacheinfo", `160000,${git(cwd, ["rev-parse", "HEAD"]).out.trim()},sub`]);
        git(cwd, ["commit", "-q", "-m", "Up"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "commit, merge, away and back");
        write(cwd, "a.txt", "a1\nt1\n");
        git(cwd, ["add", "a.txt"]);
        git(cwd, ["commit", "-q", "-m", "t1"]);
        git(cwd, ["merge", "-q", "--no-edit", "up"]);
        // A branch without the submodule: Git removes its empty folder, and makes it again on the way back.
        git(cwd, ["switch", "-q", "bare"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();

        for (const view of [await snapshots.changes({ scope: "turn", turnId: 1 }), await snapshots.changes({ scope: "session" })]) {
            expect(view.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
            expect([view.incomplete ?? false, (view.notes ?? []).filter((n) => /Not captured/.test(n))]).toEqual([false, []]);
        }
    });

    test("69. a merge that brings a change in at another path (the folder was renamed here): not the turn's there either", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "lib/x.txt": "x1\nx2\nx3\nx4\nx5\nx6\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "lib/x.txt", "x1\nx2\nx3\nup1\nx4\nx5\nx6\n");
        git(cwd, ["commit", "-q", "-am", "Up"]);
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["mv", "lib", "src"]);
        git(cwd, ["commit", "-q", "-m", "Rename the folder"]);

        await snapshots.begin(1, "commit and merge");
        write(cwd, "a.txt", "a1\nt1\n");
        git(cwd, ["commit", "-q", "-am", "t1"]);
        git(cwd, ["merge", "-q", "--no-edit", "up"]);
        await snapshots.end();

        // Git followed the rename: upstream's line is in the file where it is now.
        expect(readFileSync(join(cwd, "src/x.txt"), "utf-8")).toBe("x1\nx2\nx3\nup1\nx4\nx5\nx6\n");
        for (const view of [await snapshots.changes({ scope: "turn", turnId: 1 }), await snapshots.changes({ scope: "session" })]) {
            expect(view.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
            expect(view.setAside).toBe("Excludes changes from a merge.");
        }
    });

    test("70. a line the session took out of a file its pull brought, committed by hand, and a branch then rebased onto it that adds lines right beside: taken out by the session still", async () => {
        const top = "function mock(method) {\n  return {\n    method: method,\n    headers: {\n      host: 'localhost'\n    }\n  }\n}\n";
        const less = top.slice(0, -2);
        const rest = "\nfunction request(path) {\n  route(mock(path))\n}\n\n/**\n * Routes.\n */\n\nfunction route(path) {\n  go(path)\n}\n";
        // The block ends as the function before it does: a line of the block is the line beside the one taken out.
        const more =
            "\n// --- Response\n\nvar Response = Class({\n  send: function(body) {\n    this.body = body\n  },\n  finish: function() {\n    this.finished = true\n  }\n})\n" +
            "\nfunction request(path) {\n  var sent = new Response\n  route(mock(path), sent)\n  return sent\n}\n\nreset = function() {\n  routes = []\n}\n" +
            "\n/**\n * Routes.\n */\n\nfunction route(path) {\n  go(path)\n}\n";
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n" });
        // Upstream: the file. On a branch one commit further: a block after the empty line that follows the line
        // the session takes out, and the function after it changed.
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "m.js", `${top}${rest}`);
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Up"]);
        git(cwd, ["switch", "-q", "-c", "other"]);
        write(cwd, "m.js", `${top}${more}`);
        git(cwd, ["commit", "-q", "-am", "Other"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "pull, and take a line out");
        git(cwd, ["merge", "-q", "--ff-only", "up"]);
        write(cwd, "m.js", `${less}${rest}`);
        await snapshots.end();

        git(cwd, ["commit", "-q", "-am", "By hand"]);
        git(cwd, ["switch", "-q", "other"]);

        await snapshots.begin(2, "rebase the other branch, and come back");
        git(cwd, ["rebase", "-q", "main"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "m.js", `${less}${rest.replace("  go(path)\n", "")}`);
        await snapshots.end();

        // Git moved the branch's commit without a conflict.
        expect(git(cwd, ["show", "other:m.js"]).out).toBe(`${less}${more}`);
        const session = await snapshots.changes({ scope: "session" });
        expect(session.files.map((f) => [f.path, f.added, f.removed])).toEqual([["m.js", 0, 2]]);
        const turn = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["m.js", 0, 1]]);
    });

    test("71. a turn's view and then the session's: both from the answer the turn kept, and Git isn't asked for the merge's base again", async () => {
        const { base, cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "f.txt": "f1\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "f.txt", "f1\nup1\n");
        git(cwd, ["commit", "-q", "-am", "Up"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "commit and merge");
        write(cwd, "a.txt", "a1\nt1\n");
        git(cwd, ["commit", "-q", "-am", "t1"]);
        git(cwd, ["merge", "-q", "--no-edit", "up"]);
        await snapshots.end();
        await snapshots.begin(2, "a line");
        write(cwd, "a.txt", "a1\nt1\nt2\n");
        await snapshots.end();

        // A git that notes each `merge-base` it's asked for.
        const bin = join(base, "bin"), asked = join(base, "asked"), real = Bun.which("git")!;
        mkdirSync(bin);
        writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" merge-base "*) echo asked >> '${asked}' ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
        writeFileSync(asked, "");
        const path = process.env.PATH;
        process.env.PATH = `${bin}:${path}`;
        try {
            const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
            expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
            const session = await snapshots.changes({ scope: "session" });
            expect(session.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 2, 0]]);
        } finally {
            process.env.PATH = path;
        }
        expect(readFileSync(asked, "utf-8")).toBe("");
    });

    const TEN = "h1\nh2\nh3\nh4\nh5\nh6\nh7\nh8\nh9\nh10\n";

    test("72. the session's uncommitted line in a file that a pull by hand renames (stash, pull, stash pop): listed where the turn wrote it, and marked as not in the folder", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "lib/h.py": TEN });
        git(cwd, ["switch", "-q", "-c", "up"]);
        git(cwd, ["mv", "lib", "src"]);
        git(cwd, ["commit", "-q", "-m", "Rename the folder"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "change a line");
        write(cwd, "lib/h.py", TEN.replace("h5\n", "t1\n"));
        await snapshots.end();

        git(cwd, ["stash", "-q"]);
        git(cwd, ["merge", "-q", "--ff-only", "up"]);
        git(cwd, ["stash", "pop", "-q"]);

        await snapshots.begin(2, "a line elsewhere");
        write(cwd, "a.txt", "a1\nt2\n");
        await snapshots.end();

        // Git carried the line over to the file's new name: that happened between turns, and what the turn recorded stays.
        expect(readFileSync(join(cwd, "src/h.py"), "utf-8")).toBe(TEN.replace("h5\n", "t1\n"));
        const session = await snapshots.changes({ scope: "session" });
        expect([counts(session), marks(session)]).toEqual([[["a.txt", 1, 0], ["lib/h.py", 1, 1]], { "lib/h.py": "gone" }]);
        const turn = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
    });

    test("73. a line of the person's, uncommitted, in a file the turn's pull renames, taken over a switch away and back: never the turn's", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "lib/h.py": TEN });
        git(cwd, ["branch", "old"]);
        git(cwd, ["switch", "-q", "-c", "up"]);
        git(cwd, ["mv", "lib", "src"]);
        // Not the very same file under the new name: the two are told to be one by how alike they are.
        write(cwd, "src/h.py", TEN.replace("h9\n", "up9\n"));
        git(cwd, ["commit", "-q", "-am", "Rename the folder"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "lib/h.py", TEN.replace("h2\n", "h2\nmine\n"));

        await snapshots.begin(1, "pull, a line, away and back");
        git(cwd, ["stash", "-q"]);
        git(cwd, ["merge", "-q", "--ff-only", "up"]);
        git(cwd, ["stash", "pop", "-q"]);
        write(cwd, "a.txt", "a1\nt1\n");
        git(cwd, ["stash", "-q"]);
        git(cwd, ["switch", "-q", "old"]);
        git(cwd, ["stash", "pop", "-q"]);
        git(cwd, ["stash", "-q"]);
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["stash", "pop", "-q"]);
        await snapshots.end();

        expect(readFileSync(join(cwd, "src/h.py"), "utf-8")).toBe(TEN.replace("h2\n", "h2\nmine\n").replace("h9\n", "up9\n"));
        for (const view of [await snapshots.changes({ scope: "turn", turnId: 1 }), await snapshots.changes({ scope: "session" })]) {
            expect(view.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
        }
    });

    test("74. the session's commit, and a merge by hand that renames the file it changed: listed where the turn wrote it, and marked as not in the folder", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "lib/h.py": TEN });
        git(cwd, ["switch", "-q", "-c", "up"]);
        git(cwd, ["mv", "lib", "src"]);
        write(cwd, "src/h.py", TEN.replace("h9\n", "up9\n"));
        git(cwd, ["commit", "-q", "-am", "Rename the folder"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "a line, committed on a branch");
        git(cwd, ["switch", "-q", "-c", "feat"]);
        write(cwd, "lib/h.py", TEN.replace("h5\n", "t1\n"));
        git(cwd, ["commit", "-q", "-am", "t1"]);
        await snapshots.end();

        git(cwd, ["merge", "-q", "--no-edit", "up"]);

        await snapshots.begin(2, "a line elsewhere");
        write(cwd, "a.txt", "a1\nt2\n");
        await snapshots.end();

        expect(readFileSync(join(cwd, "src/h.py"), "utf-8")).toBe(TEN.replace("h5\n", "t1\n").replace("h9\n", "up9\n"));
        const session = await snapshots.changes({ scope: "session" });
        expect([counts(session), marks(session)]).toEqual([[["a.txt", 1, 0], ["lib/h.py", 1, 1]], { "lib/h.py": "gone" }]);
        const turn = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
    });

    test("75. the line merge: a line taken out on one side stays out where the other side moved a block past it, or changed thousands of lines", () => {
        // A block moved from above a stretch to below it: the two files can be compared two ways that count the same,
        // one of which takes the stretch's lines out and puts them back.
        const block = Array.from({ length: 5 }, (_, i) => `  block ${i}`);
        const stretch = Array.from({ length: 4 }, (_, i) => `  stretch ${i}`);
        const base = ["top", ...block, "", "head", ...stretch, "end"];
        const theirs = ["top", "head changed", ...stretch, "", "block changed", ...block.slice(1), "end"];
        const less = (lines: string[], line: string) => lines.filter((l) => l !== line);
        const text = (lines: string[]) => `${lines.join("\n")}\n`;
        expect(mergeText3(text(base), text(less(base, "  stretch 1")), text(theirs))).toBe(text(less(theirs, "  stretch 1")));
        expect(mergeText3(text(base), text(theirs), text(less(base, "  stretch 1")))).toBe(text(less(theirs, "  stretch 1")));

        // More changed lines than a shortest comparison is worked out for (a regenerated file): compared between the
        // lines both have once.
        const big = Array.from({ length: 6000 }, (_, i) => `line ${i}`);
        const regenerated = big.map((l, i) => (i < 4000 && i % 2 ? `made ${i}` : l));
        expect(mergeText3(text(big), text(less(big, "line 5000")), text(regenerated))).toBe(text(less(regenerated, "line 5000")));
        expect(mergeText3(text(big), text(less(big, "line 1000")), text(regenerated))).toBe(text(less(regenerated, "line 1000")));
    });

    test("76. the session's commit, and a later turn's merge that renames the file it changed: listed where the first turn wrote it, and not as the later turn's", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "lib/h.py": TEN });
        git(cwd, ["switch", "-q", "-c", "up"]);
        git(cwd, ["mv", "lib", "src"]);
        write(cwd, "src/h.py", TEN.replace("h9\n", "up9\n"));
        git(cwd, ["commit", "-q", "-am", "Rename the folder"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "a line, committed on a branch");
        git(cwd, ["switch", "-q", "-c", "feat"]);
        write(cwd, "lib/h.py", TEN.replace("h5\n", "t1\n"));
        git(cwd, ["commit", "-q", "-am", "t1"]);
        await snapshots.end();

        await snapshots.begin(2, "merge, and a line elsewhere");
        git(cwd, ["merge", "-q", "--no-edit", "up"]);
        write(cwd, "a.txt", "a1\nt2\n");
        await snapshots.end();

        expect(readFileSync(join(cwd, "src/h.py"), "utf-8")).toBe(TEN.replace("h5\n", "t1\n").replace("h9\n", "up9\n"));
        const session = await snapshots.changes({ scope: "session" });
        expect([counts(session), marks(session)]).toEqual([[["a.txt", 1, 0], ["lib/h.py", 1, 1]], { "lib/h.py": "gone" }]);
        const turn = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
    });

    test("77. the line merge: a line found once in each text isn't read as taken out and put back where the lines around it were rewritten", () => {
        const text = (lines: string[]) => `${lines.join("\n")}\n`;
        const head = Array.from({ length: 30 }, (_, i) => `head ${i}`), foot = Array.from({ length: 30 }, (_, i) => `foot ${i}`);
        // (Lines found more than once, as empty lines and closing brackets are.)
        const moved = ["", ")", "", ")"];
        const base = [...head, ...moved, "before", "THE LINE", "after", ...foot];
        // The other side rewrites half the head, and moves four lines from above the line to below it: the shortest
        // script keeps those four, and takes the three they went past out and puts them back.
        const theirs = [...head.map((l, i) => (i % 2 ? `${l} rewritten` : l)), "before", "THE LINE", "after", ...moved, ...foot];
        const less = (lines: string[]) => lines.filter((l) => l !== "THE LINE");
        expect(mergeText3(text(base), text(less(base)), text(theirs))).toBe(text(less(theirs)));
        expect(mergeText3(text(base), text(theirs), text(less(base)))).toBe(text(less(theirs)));
    });

    test("78. a line of the person's, uncommitted, in a file that the branch switched to has under another name, changed: carried there, never the turn's", async () => {
        const page = "!!!\n%html\n  %head\n    %title Upload\n  %body\n    %h1 Upload\n    = body\n    %p Thanks\n";
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "views/layout.haml.html": page, "views/other.html": "<p>other</p>\n" });
        git(cwd, ["switch", "-q", "-c", "other"]);
        git(cwd, ["mv", "views/layout.haml.html", "views/layout.html.haml"]);
        write(cwd, "views/layout.html.haml", page.replace("    %p Thanks\n", "    %p Thank you\n"));
        git(cwd, ["commit", "-q", "-am", "Rename the layout"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "views/layout.haml.html", page.replace("%html\n", "%html\n  -# mine\n"));

        await snapshots.begin(1, "a line, and over to the other branch");
        write(cwd, "a.txt", "a1\nt1\n");
        git(cwd, ["stash", "-q"]);
        git(cwd, ["switch", "-q", "other"]);
        git(cwd, ["stash", "pop", "-q"]);
        await snapshots.end();

        expect(readFileSync(join(cwd, "views/layout.html.haml"), "utf-8")).toBe(page.replace("%html\n", "%html\n  -# mine\n").replace("    %p Thanks\n", "    %p Thank you\n"));
        for (const view of [await snapshots.changes({ scope: "turn", turnId: 1 }), await snapshots.changes({ scope: "session" })]) {
            expect(view.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
        }
    });

    test("79. the session's commit on a branch it left, merged by a later turn into a branch where the file's folder was renamed: listed as the first turn committed it", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "lib/h.py": TEN });
        git(cwd, ["switch", "-q", "-c", "up"]);
        git(cwd, ["mv", "lib", "src"]);
        git(cwd, ["commit", "-q", "-m", "Rename the folder"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "a line, committed on a branch, and back; then what's upstream");
        git(cwd, ["switch", "-q", "-c", "feat"]);
        write(cwd, "lib/h.py", TEN.replace("h5\n", "t1\n"));
        git(cwd, ["commit", "-q", "-am", "t1"]);
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["merge", "-q", "--ff-only", "up"]);
        await snapshots.end();

        await snapshots.begin(2, "merge the branch, and a line elsewhere");
        git(cwd, ["merge", "-q", "--no-edit", "feat"]);
        write(cwd, "a.txt", "a1\nt2\n");
        await snapshots.end();

        expect(readFileSync(join(cwd, "src/h.py"), "utf-8")).toBe(TEN.replace("h5\n", "t1\n"));
        const first = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect([counts(first), first.files[0]?.pieces?.map((x) => x.label), marks(first)]).toEqual([[["lib/h.py", 1, 1]], ["On feat"], { "lib/h.py": "gone" }]);
        const session = await snapshots.changes({ scope: "session" });
        expect([counts(session), marks(session)]).toEqual([[["a.txt", 1, 0], ["lib/h.py", 1, 1]], { "lib/h.py": "gone" }]);
        const turn = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
    });

    test("80. the session's uncommitted line taken by hand to a branch where the file has another name, and committed there: listed where the turn wrote it", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "lib/h.py": TEN });
        git(cwd, ["switch", "-q", "-c", "other"]);
        git(cwd, ["mv", "lib", "src"]);
        write(cwd, "src/h.py", TEN.replace("h9\n", "other9\n"));
        git(cwd, ["commit", "-q", "-am", "Rename the folder"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "change a line");
        write(cwd, "lib/h.py", TEN.replace("h5\n", "t1\n"));
        await snapshots.end();

        git(cwd, ["stash", "-q"]);
        git(cwd, ["switch", "-q", "other"]);
        git(cwd, ["stash", "pop", "-q"]);
        git(cwd, ["commit", "-q", "-am", "By hand"]);

        await snapshots.begin(2, "a line elsewhere");
        write(cwd, "a.txt", "a1\nt2\n");
        await snapshots.end();

        expect(readFileSync(join(cwd, "src/h.py"), "utf-8")).toBe(TEN.replace("h5\n", "t1\n").replace("h9\n", "other9\n"));
        const session = await snapshots.changes({ scope: "session" });
        expect([counts(session), marks(session)]).toEqual([[["a.txt", 1, 0], ["lib/h.py", 1, 1]], { "lib/h.py": "gone" }]);
        const turn = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.txt", 1, 0]]);
    });

    test("81. a merge of a history with no commit in common brings its files in as any merge does; where Git can't say what two commits have in common, it's said", async () => {
        for (const format of ["sha1", "sha256"]) {
            const base = join(realpathSync(iso.home), `baseline-${seq++}`), cwd = join(base, "repo");
            mkdirSync(cwd, { recursive: true });
            git(cwd, ["init", "-q", "-b", "main", `--object-format=${format}`]);
            write(cwd, "a.txt", "a1\na2\n");
            git(cwd, ["add", "-A"]);
            git(cwd, ["commit", "-q", "-m", "Initial"]);
            git(cwd, ["checkout", "-q", "--orphan", "other"]);
            git(cwd, ["rm", "-rfq", "."]);
            write(cwd, "o1.txt", "other 1\nother 1b\n");
            write(cwd, "lib/o2.txt", "other 2\n");
            git(cwd, ["add", "-A"]);
            git(cwd, ["commit", "-q", "-m", "A history of its own"]);
            git(cwd, ["checkout", "-q", "main"]);
            const snapshots = new TurnSnapshots(join(base, "history"), cwd);

            await snapshots.begin(1, "merge the other history, add a line");
            git(cwd, ["merge", "-q", "--no-edit", "--allow-unrelated-histories", "other"]);
            write(cwd, "a.txt", "a1\na2\nmine\n");
            await snapshots.end();
            await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 0]], added: 1, removed: 0, setAside: "Excludes changes from a merge." });
        }

        // A commit of the branch merged is gone from the repository: Git can't say where the two began to differ.
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "up.txt", "u\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Up"]);
        const gone = git(cwd, ["rev-parse", "HEAD"]).out.trim();
        write(cwd, "up.txt", "u\nu2\n");
        git(cwd, ["commit", "-q", "-am", "Up again"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "m.txt", "m\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Main"]);
        await snapshots.begin(1, "merge");
        git(cwd, ["merge", "-q", "--no-edit", "up"]);
        // (Gone as the turn ends, when its changes are worked out and kept: one lost later changes nothing, case 89.)
        rmSync(join(cwd, ".git", "objects", gone.slice(0, 2), gone.slice(2)));
        await snapshots.end();
        // Not kept: worked out again each time it's shown, in case Git can say by then.
        expect(snapshots.list()[0]!.own).toBeUndefined();
        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["up.txt", 2, 0]]);
        expect(turn.notes ?? []).toContain("May include merged-in lines: Git couldn't be read.");
    });

    test("82. a session whose turns moved HEAD more than 64 times between them: each turn's moves are read; a turn with more than that says what came in may be counted", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n" });
        git(cwd, ["switch", "-q", "-c", "side"]);
        write(cwd, "side.txt", "s\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Side"]);
        git(cwd, ["switch", "-q", "-c", "up", "main"]);
        for (const n of [1, 2]) {
            write(cwd, `up${n}.txt`, "u\n");
            git(cwd, ["add", "-A"]);
            git(cwd, ["commit", "-q", "-m", `Up ${n}`]);
        }
        git(cwd, ["switch", "-q", "main"]);
        const awayAndBack = (times: number) => {
            for (let n = 0; n < times; n++) {
                git(cwd, ["switch", "-q", "side"]);
                git(cwd, ["switch", "-q", "main"]);
            }
        };
        const listed = (v: { files: { path: string; added: number; removed: number }[] }) => v.files.map((f) => [f.path, f.added, f.removed]);

        // 64 moves over four turns, then a fifth turn's fast-forward.
        for (const id of [1, 2, 3, 4]) {
            await snapshots.begin(id, "look at the other branch");
            awayAndBack(8);
            await snapshots.end();
        }
        await snapshots.begin(5, "update");
        git(cwd, ["merge", "-q", "--ff-only", "up~1"]);
        await snapshots.end();
        const session = await snapshots.changes({ scope: "session" });
        expect(listed(session)).toEqual([]);
        expect(session.setAside).toBe("Excludes changes from a merge.");
        expect(session.notes ?? []).toEqual([]);

        // 64 moves in one turn, and then a fast-forward: that one isn't read, and the turn and the session say so.
        await snapshots.begin(6, "look at the other branch many times, update");
        awayAndBack(32);
        git(cwd, ["merge", "-q", "--ff-only", "up"]);
        await snapshots.end();
        for (const view of [await snapshots.changes({ scope: "turn", turnId: 6 }), await snapshots.changes({ scope: "session" })]) {
            expect(listed(view)).toEqual([["up2.txt", 1, 0]]);
            expect(view.notes ?? []).toContain("May include merged-in lines: Git couldn't be read.");
        }
        expect(listed(await snapshots.changes({ scope: "turn", turnId: 5 }))).toEqual([]);
    });

    test("83. a reflog larger than is read: what a fast-forward brought in is counted, and the turn says it may be", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "up.txt", "u\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Up"]);
        git(cwd, ["switch", "-q", "main"]);
        // A long history of moves before the turn: lines as Git writes them.
        const log = join(cwd, ".git", "logs", "HEAD"), first = git(cwd, ["rev-parse", "HEAD"]).out.trim();
        const line = `${first} ${first} Cavvy Test <test@example.invalid> 1600000000 +0000\tcheckout: moving from main to main\n`;
        writeFileSync(log, Buffer.concat([Buffer.from(line.repeat(Math.ceil((16 * 1024 * 1024) / line.length))), readFileSync(log)]));

        await snapshots.begin(1, "update");
        git(cwd, ["merge", "-q", "--ff-only", "up"]);
        await snapshots.end();
        for (const view of [await snapshots.changes({ scope: "turn", turnId: 1 }), await snapshots.changes({ scope: "session" })]) {
            expect(view.files.map((f) => [f.path, f.added, f.removed])).toEqual([["up.txt", 1, 0]]);
            expect(view.notes ?? []).toContain("May include merged-in lines: Git couldn't be read.");
        }
    });

    test("84a. a merge stopped on a conflict beside a large file nobody touched is recorded whole", async () => {
        const { cwd, snapshots } = setupRepo({ "shared.txt": "original\n" });
        git(cwd, ["switch", "-q", "-c", "other"]);
        write(cwd, "shared.txt", "theirs\n");
        git(cwd, ["commit", "-q", "-am", "Other"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "shared.txt", "ours\n");
        git(cwd, ["commit", "-q", "-am", "Ours"]);
        write(cwd, "dump.sql", "x".repeat(11 * 1024 * 1024));

        await snapshots.begin(1, "merge, and stop at the conflict");
        expect(git(cwd, ["merge", "other"], false).code).not.toBe(0);
        await snapshots.end();
        for (const scope of ["turn", "session"] as const) {
            const view = await snapshots.changes({ scope, ...(scope === "turn" ? { turnId: 1 } : {}) });
            expect([view.incomplete, view.notes]).toEqual([false, ["shared.txt was left in conflict."]]);
        }
    });

    test("84. a turn that ends with a merge unfinished says which files are in conflict, and counts none of Git's block; what Git merged by itself isn't the turn's", async () => {
        const { cwd, snapshots } = setupRepo({ "shared.txt": "header\noriginal\nfooter\n" });
        git(cwd, ["switch", "-q", "-c", "other"]);
        write(cwd, "shared.txt", "header\ntheirs\nfooter\n");
        write(cwd, "theirs.txt", "t\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Other"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "shared.txt", "header\nours\nfooter\n");
        git(cwd, ["commit", "-q", "-am", "Ours"]);
        const NOTE = "shared.txt was left in conflict.";

        await snapshots.begin(1, "merge, and stop at the conflict");
        expect(git(cwd, ["merge", "other"], false).code).not.toBe(0);
        await snapshots.end();
        // On its card, in Turn 1 and in This session, and read again from its record, as after a restart.
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const turn = await s.changes({ scope: "turn", turnId: 1 });
            // Neither side of the conflict is the turn's: nothing of the block is counted. theirs.txt came in whole, as
            // the merge's commit will have it.
            expect([counts(turn), turn.setAside]).toEqual([[], "Excludes changes from a merge."]);
            for (const view of [turn, replyLines(turn, { summary: true }), await s.changes({ scope: "session" })]) expect((view.notes ?? []).filter((n) => /conflict|unfinished/.test(n))).toEqual([NOTE]);
        }

        // The next turn settles it and commits: its line, from the file as the commit had it (not from Git's block).
        await snapshots.begin(2, "settle the conflict and commit");
        write(cwd, "shared.txt", "header\nours + theirs\nfooter\n");
        git(cwd, ["add", "shared.txt"]);
        git(cwd, ["commit", "-q", "--no-edit"]);
        await snapshots.end();
        const two = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect([counts(two), (two.notes ?? []).filter((n) => /conflict|unfinished/.test(n))]).toEqual([[["shared.txt", 1, 1]], []]);
        const session = await snapshots.changes({ scope: "session" });
        expect(session.files.map((f) => [f.path, f.added, f.removed])).toEqual([["shared.txt", 1, 1]]);
        // Settled: the file is told once over both turns, and what the first said of it no longer holds.
        expect((session.notes ?? []).filter((n) => /conflict|unfinished/.test(n))).toEqual([]);
    });

    test("84b. a merge one turn leaves unfinished and the next gives up: what Git had merged by itself goes out with it, and no turn is said to have taken it out", async () => {
        const { cwd, snapshots } = setupRepo({ "shared.txt": "header\noriginal\nfooter\n", "both.txt": "1\n2\n3\n4\n5\n6\n7\n8\n" });
        git(cwd, ["switch", "-q", "-c", "other"]);
        write(cwd, "shared.txt", "header\ntheirs\nfooter\n");
        write(cwd, "theirs.txt", "t\n");
        write(cwd, "both.txt", "1\n2\n3\n4\n5\n6\n7\n8 theirs\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Other"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "both.txt", "1 ours\n2\n3\n4\n5\n6\n7\n8\n");
        git(cwd, ["commit", "-q", "-am", "Ours, by hand"]);

        await snapshots.begin(1, "a line and a file, committed; then a merge that stops");
        write(cwd, "shared.txt", "header\nours\nfooter\n");
        write(cwd, "mine.txt", "m\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Turn 1"]);
        expect(git(cwd, ["merge", "other"], false).code).not.toBe(0);
        await snapshots.end();
        // Its own line, as its commit has it, and none of the conflict's block; both.txt (merged by Git) and theirs.txt aren't its work.
        const one = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect([counts(one), one.notes ?? []]).toEqual([[["mine.txt", 1, 0], ["shared.txt", 1, 1]], ["shared.txt was left in conflict."]]);

        await snapshots.begin(2, "another line, with the merge as it is");
        write(cwd, "mine.txt", "m\nmore\n");
        await snapshots.end();
        // The merge isn't this turn's: nothing is said of it here.
        const two = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect([counts(two), two.notes ?? []]).toEqual([[["mine.txt", 1, 0]], []]);

        await snapshots.begin(3, "give the merge up");
        git(cwd, ["merge", "--abort"]);
        await snapshots.end();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            // The block goes, which was no turn's (Git keeps the line written since, in a file the merge didn't touch).
            expect(counts(await s.changes({ scope: "turn", turnId: 3 }))).toEqual([]);
            expect(counts(await s.changes({ scope: "session" }))).toEqual([["mine.txt", 2, 0], ["shared.txt", 1, 1]]);
        }
    });

    test("84c. a merge stopped before its commit with nothing to settle (`--no-commit`): what it brought isn't the turn's, and there's nothing to say", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n" });
        git(cwd, ["switch", "-q", "-c", "other"]);
        write(cwd, "theirs.txt", "t\n");
        write(cwd, "a.txt", "a1\na2\ntheirs\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Other"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "merge without committing, then a file of its own");
        git(cwd, ["merge", "-q", "--no-commit", "--no-ff", "other"]);
        write(cwd, "mine.txt", "m\n");
        await snapshots.end();
        const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["mine.txt", 1, 0]], added: 1, removed: 0, setAside: "Excludes changes from a merge." });
        expect(turnFull.notes ?? []).toEqual([]);

        await snapshots.begin(2, "commit the merge");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "--no-edit"]);
        await snapshots.end();
        expect(counts(await snapshots.changes({ scope: "turn", turnId: 2 }))).toEqual([]);
        expect(counts(await snapshots.changes({ scope: "session" }))).toEqual([["mine.txt", 1, 0]]);
    });

    test("85. between two turns that both wrote a file, a change by hand away from their lines: one diff, both turns' lines and none of the other change", async () => {
        const { cwd, snapshots } = setupRepo({ "h.py": TEN, "a.txt": "a1\n" });
        await snapshots.begin(1, "a line near the top");
        write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1\n"));
        await snapshots.end();
        // By hand: a line near the end, and a commit.
        write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1\n").replace("h9\n", "h9\nhand\n"));
        git(cwd, ["commit", "-q", "-am", "By hand"]);
        await snapshots.begin(2, "another line near the top");
        write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1\nt2\n").replace("h9\n", "h9\nhand\n"));
        await snapshots.end();
        const session = await snapshots.changes({ scope: "session" });
        expect([counts(session), marks(session), session.files[0]!.pieces, session.files[0]!.between]).toEqual([[["h.py", 2, 0]], {}, undefined, undefined]);
        expect(session.files[0]!.hunks.flatMap((h) => h.lines).filter((l) => l.t !== "ctx").map((l) => `${l.t} ${l.text}`)).toEqual(["add t1", "add t2"]);
        // The cards add up to it.
        const cards = await Promise.all([1, 2].map((turnId) => snapshots.changes({ scope: "turn", turnId })));
        expect(cards.map(counts)).toEqual([[["h.py", 1, 0]], [["h.py", 1, 0]]]);
    });

    test("86. between two turns that both wrote a file, a change by hand on or beside their lines: each turn's change as recorded, under its turn, and their counts summed", async () => {
        for (const [name, hand] of [
            ["beside its line", TEN.replace("h2\n", "h2\nt1\nhand\n")],
            ["its line changed", TEN.replace("h2\n", "h2\nt1 by hand\n")],
        ] as const) {
            const { cwd, snapshots } = setupRepo({ "h.py": TEN });
            await snapshots.begin(1, "a line");
            write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1\n"));
            await snapshots.end();
            write(cwd, "h.py", hand);
            await snapshots.begin(2, "a line at the end");
            write(cwd, "h.py", `${hand}t2\n`);
            await snapshots.end();
            const { sessionFull } = await expectAllFourAgree(snapshots, 2, { files: [["h.py", 1, 0]], added: 1, removed: 0 }).catch(() => ({ sessionFull: undefined }));
            void sessionFull;
            const session = await snapshots.changes({ scope: "session" });
            expect([name, counts(session), session.files[0]!.between, session.files[0]!.pieces]).toEqual([name, [["h.py", 2, 0]], true, [{ label: "Turn 1", hunks: 1, added: 1, removed: 0 }, { label: "Turn 2", hunks: 1, added: 1, removed: 0 }]]);
            // Its lines: the first turn's as it wrote it, then the second's. Nothing of the person's is drawn as changed.
            expect(session.files[0]!.hunks.flatMap((h) => h.lines).filter((l) => l.t !== "ctx").map((l) => `${l.t} ${l.text}`)).toEqual(["add t1", "add t2"]);
            // The folder has the file as the last turn left it.
            expect(marks(session)).toEqual({});
            // The chip's reply has the same files and counts, without lines.
            const chip = replyLines(session, { summary: true });
            expect([counts(chip), chip.added, chip.removed]).toEqual([[["h.py", 2, 0]], 2, 0]);
            // Asked for by itself (as a file whose lines didn't fit the list is): the same pieces.
            const alone = await snapshots.changes({ scope: "session", path: "h.py" });
            expect(alone.files[0]!.pieces?.map((x) => x.label)).toEqual(["Turn 1", "Turn 2"]);
        }
    });

    test("87. a turn's change undone by hand, in whole or in part, and a later turn writing the file: nothing of the first turn's is dropped", async () => {
        for (const [name, after, since] of [
            // Its two lines, one of them taken out again by hand.
            ["in part", TEN.replace("h2\n", "h2\nt1\n"), undefined],
            // The whole file put back as the last commit has it.
            ["in whole", TEN, undefined],
        ] as const) {
            const { cwd, snapshots } = setupRepo({ "h.py": TEN });
            await snapshots.begin(1, "two lines");
            write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1\n").replace("h8\n", "h8\nt1b\n"));
            await snapshots.end();
            write(cwd, "h.py", after);
            // No later turn wrote it yet: listed as the turn wrote it, and marked.
            const before = await snapshots.changes({ scope: "session" });
            expect([name, counts(before), marks(before)]).toEqual([name, [["h.py", 2, 0]], { "h.py": "changed" }]);
            await snapshots.begin(2, "a line at the end");
            write(cwd, "h.py", `${after}t2\n`);
            await snapshots.end();
            const session = await snapshots.changes({ scope: "session" });
            // Git would merge these cleanly (the same lines gone on both sides), and the first turn's lines with them:
            // they're kept apart instead, and the cards still add up.
            expect([name, counts(session), session.files[0]!.pieces?.map((x) => [x.label, x.added, x.removed]), marks(session)]).toEqual([name, [["h.py", 3, 0]], [["Turn 1", 2, 0], ["Turn 2", 1, 0]], since === undefined ? {} : { "h.py": since }]);
        }
    });

    test("88. a discard of the whole file between turns, with no later turn writing it: listed as written, and marked", async () => {
        const { cwd, snapshots } = setupRepo({ "h.py": TEN, "a.txt": "a1\n", "made.txt": "m\n" });
        await snapshots.begin(1, "a line, a new file, and a file deleted");
        write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1\n"));
        write(cwd, "new.txt", "n1\n");
        rmSync(join(cwd, "made.txt"));
        await snapshots.end();
        git(cwd, ["checkout", "-q", "HEAD", "--", "h.py", "made.txt"]);
        rmSync(join(cwd, "new.txt"));
        await snapshots.begin(2, "elsewhere");
        write(cwd, "a.txt", "a1\nt2\n");
        await snapshots.end();
        const session = await snapshots.changes({ scope: "session" });
        expect(counts(session)).toEqual([["a.txt", 1, 0], ["h.py", 1, 0], ["made.txt", 0, 1], ["new.txt", 1, 0]]);
        // h.py is there, as it was before the turn; made.txt is there again, though the session deleted it; new.txt is gone.
        expect(marks(session)).toEqual({ "h.py": "changed", "made.txt": "changed", "new.txt": "gone" });
    });

    test("89. a turn's answer is kept with it: the same after a restart, with the reflog gone and the repository's commits out of reach", async () => {
        const { cwd, histDir, snapshots } = setupRepo({ "a.txt": "a1\n", "f.txt": "f1\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "f.txt", "f1\nup1\n");
        git(cwd, ["commit", "-q", "-am", "Up"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(1, "a line, and what's upstream");
        write(cwd, "f.txt", "t1\nf1\n");
        git(cwd, ["stash", "-q"]);
        git(cwd, ["merge", "-q", "--ff-only", "up"]);
        git(cwd, ["stash", "pop", "-q"]);
        await snapshots.end();
        const want = { files: [["f.txt", 1, 0]] as [string, number, number][], added: 1, removed: 0, setAside: "Excludes changes from a merge." };
        await expectAllFourAgree(snapshots, 1, want);
        const kept = snapshots.list()[0]!.own!;
        expect(Object.keys(kept.files)).toEqual(["f.txt"]);
        // Its start is a version that never was on disk (upstream's line, without the turn's): in the session's own objects.
        const objects = join(histDir, "turn-snapshots", "objects");
        expect(git(cwd, ["cat-file", "-p", kept.files["f.txt"]!.o![1]], true, { GIT_OBJECT_DIRECTORY: objects }).out).toBe("f1\nup1\n");
        await snapshots.stop();
        // Later: no reflog, and the branch that had upstream's commit gone with its objects.
        rmSync(join(cwd, ".git", "logs"), { recursive: true });
        git(cwd, ["reset", "-q", "--hard", "HEAD~1"]);
        git(cwd, ["branch", "-q", "-D", "up"]);
        git(cwd, ["gc", "-q", "--prune=now"]);
        const reopened = new TurnSnapshots(histDir, cwd);
        expect(reopened.list()[0]!.own).toEqual(kept);
        const turn = await reopened.changes({ scope: "turn", turnId: 1 });
        expect([counts(turn), turn.setAside, turn.incomplete]).toEqual([want.files, want.setAside, false]);
        expect(turn.files[0]!.hunks.flatMap((h) => h.lines).filter((l) => l.t !== "ctx").map((l) => `${l.t} ${l.text}`)).toEqual(["add t1"]);
        const session = await reopened.changes({ scope: "session" });
        expect([counts(session), session.setAside, session.incomplete, marks(session)]).toEqual([want.files, want.setAside, false, { "f.txt": "changed" }]);
        await reopened.stop();
    });

    test("90. a turn recorded before answers were kept is worked out when first shown, and kept from then on", async () => {
        const { cwd, histDir, snapshots } = setupRepo({ "a.txt": "a1\n", "f.txt": "f1\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "f.txt", "f1\nup1\n");
        git(cwd, ["commit", "-q", "-am", "Up"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(1, "a line, and what's upstream");
        write(cwd, "a.txt", "a1\nt1\n");
        git(cwd, ["merge", "-q", "--ff-only", "up"]);
        await snapshots.end();
        await snapshots.stop();
        // As an older Cavvy left it: no answer with the turn.
        const journal = join(histDir, "turn-snapshots.jsonl");
        const record = snapshots.list()[0]!;
        delete record.own;
        writeFileSync(journal, JSON.stringify(record) + "\n");
        const old = new TurnSnapshots(histDir, cwd);
        expect(old.list()[0]!.own).toBeUndefined();
        const session = await old.changes({ scope: "session" });
        expect([counts(session), session.setAside]).toEqual([[["a.txt", 1, 0]], "Excludes changes from a merge."]);
        // Kept now: in the journal, for the next process to read as it is.
        expect(old.list()[0]!.own?.files).toEqual({ "a.txt": expect.anything() });
        await old.stop();
        rmSync(join(cwd, ".git", "logs"), { recursive: true });
        const again = new TurnSnapshots(histDir, cwd);
        expect(again.list()[0]!.own).toEqual(old.list()[0]!.own);
        expect(counts(await again.changes({ scope: "turn", turnId: 1 }))).toEqual([["a.txt", 1, 0]]);
        await again.stop();
    });

    test("91. the session's view asks Git to merge a file's versions once: the answer is kept, across a restart too", async () => {
        const { base, cwd, histDir, snapshots } = setupRepo({ "h.py": TEN });
        await snapshots.begin(1, "a line near the top");
        write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1\n"));
        await snapshots.end();
        write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1\n").replace("h9\n", "h9\nhand\n"));
        await snapshots.begin(2, "another line near the top");
        write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1\nt2\n").replace("h9\n", "h9\nhand\n"));
        await snapshots.end();
        // A git that notes each `merge-file` it's asked for.
        const bin = join(base, "bin"), asked = join(base, "asked"), real = Bun.which("git")!;
        mkdirSync(bin);
        writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" merge-file "*) echo asked >> '${asked}' ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
        writeFileSync(asked, "");
        const path = process.env.PATH;
        process.env.PATH = `${bin}:${path}`;
        try {
            expect(counts(await snapshots.changes({ scope: "session" }))).toEqual([["h.py", 2, 0]]);
            // Once to take the first turn's change out, once to check it goes back in.
            expect(readFileSync(asked, "utf-8").trim().split("\n")).toEqual(["asked", "asked"]);
            expect(counts(await snapshots.changes({ scope: "session", ignoreWhitespace: true }))).toEqual([["h.py", 2, 0]]);
            await snapshots.stop();
            expect(counts(await new TurnSnapshots(histDir, cwd).changes({ scope: "session" }))).toEqual([["h.py", 2, 0]]);
            expect(readFileSync(asked, "utf-8").trim().split("\n")).toEqual(["asked", "asked"]);
        } finally {
            process.env.PATH = path;
        }
    });

    test("92. whitespace hidden or shown: the counts are the same, of every line, in each piece too", async () => {
        const { cwd, snapshots } = setupRepo({ "h.py": TEN });
        await snapshots.begin(1, "a line, and one indented");
        write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1\n").replace("h4\n", "    h4\n"));
        await snapshots.end();
        write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1 by hand\n").replace("h4\n", "    h4\n"));
        await snapshots.begin(2, "a line at the end, and one indented");
        write(cwd, "h.py", TEN.replace("h2\n", "h2\nt1 by hand\n").replace("h4\n", "    h4\n").replace("h7\n", "\th7\n") + "t2\n");
        await snapshots.end();
        const shown = await snapshots.changes({ scope: "session" }), hidden = await snapshots.changes({ scope: "session", ignoreWhitespace: true });
        const pieces = (v: typeof shown) => v.files[0]!.pieces?.map((x) => [x.label, x.added, x.removed]);
        expect([counts(shown), pieces(shown)]).toEqual([[["h.py", 4, 2]], [["Turn 1", 2, 1], ["Turn 2", 2, 1]]]);
        expect([counts(hidden), pieces(hidden)]).toEqual([counts(shown), pieces(shown)]);
        const drawn = (v: typeof shown) => v.files[0]!.hunks.flatMap((h) => h.lines).filter((l) => l.t !== "ctx").map((l) => `${l.t} ${l.text}`);
        expect(drawn(shown)).toEqual(["add t1", "del h4", "add     h4", "del h7", "add \th7", "add t2"]);
        // Hidden: the lines that changed only in whitespace are drawn as unchanged.
        expect(drawn(hidden)).toEqual(["add t1", "add t2"]);
        for (const ignoreWhitespace of [false, true]) {
            const card = await snapshots.changes({ scope: "turn", turnId: 2, ignoreWhitespace });
            expect(counts(card)).toEqual([["h.py", 2, 1]]);
        }
    });

    test("93. a merge left unfinished before the turn began: the turn that settles its conflict lists its own lines, and says nothing of the merge", async () => {
        const { cwd, snapshots } = setupRepo({ "shared.txt": "header\noriginal\nfooter\n" });
        git(cwd, ["switch", "-q", "-c", "other"]);
        write(cwd, "shared.txt", "header\ntheirs\nfooter\n");
        write(cwd, "theirs.txt", "t\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Other"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "shared.txt", "header\nours\nfooter\n");
        git(cwd, ["commit", "-q", "-am", "Ours"]);
        // By hand, a while before the turn.
        expect(git(cwd, ["merge", "other"], false).code).not.toBe(0);
        const before = new Date(Date.now() - 60_000);
        utimesSync(join(cwd, ".git", "MERGE_HEAD"), before, before);
        const conflicted = readFileSync(join(cwd, "shared.txt"), "utf8").split("\n").length - 1;

        await snapshots.begin(1, "settle the conflict, don't commit");
        write(cwd, "shared.txt", "header\nours + theirs\nfooter\n");
        await snapshots.end();
        expect(existsSync(join(cwd, ".git", "MERGE_HEAD"))).toBe(true);
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const turn = await s.changes({ scope: "turn", turnId: 1 });
            // Its one line for the conflict's block: theirs.txt, which the merge brought, isn't the turn's.
            expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["shared.txt", 1, conflicted - 2]]);
            for (const view of [turn, replyLines(turn, { summary: true }), await s.changes({ scope: "session" })]) expect(view.notes ?? []).not.toContain("May include changes from an unfinished merge.");
        }
    });

    test("94. a commit the turn made and reset away from, which a branch still has: listed as on that branch, and marked; one thrown away isn't listed", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n" });
        await snapshots.begin(1, "commit, keep it on a branch, go back");
        write(cwd, "a.txt", "a1\na2\nkept\n");
        git(cwd, ["commit", "-q", "-am", "Kept"]);
        git(cwd, ["branch", "keep"]);
        git(cwd, ["reset", "-q", "--hard", "HEAD~1"]);
        await snapshots.end();
        const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 0]], added: 1, removed: 0 });
        expect([turnFull.files[0]!.pieces, marks(turnFull), marks(sessionFull)]).toEqual([[{ label: "On keep", hunks: 1, added: 1, removed: 0 }], { "a.txt": "changed" }, { "a.txt": "changed" }]);
        // Kept with the turn: the same once the branch is gone.
        git(cwd, ["branch", "-q", "-D", "keep"]);
        expect(counts(await new TurnSnapshots(snapshots.dir, cwd).changes({ scope: "turn", turnId: 1 }))).toEqual([["a.txt", 1, 0]]);

        await snapshots.begin(2, "commit, and throw it away");
        write(cwd, "a.txt", "a1\na2\ngone\n");
        git(cwd, ["commit", "-q", "-am", "Gone"]);
        git(cwd, ["reset", "-q", "--hard", "HEAD~1"]);
        await snapshots.end();
        const second = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect([counts(second), counts(replyLines(second, { summary: true })), counts(await snapshots.changes({ scope: "session" }))]).toEqual([[], [], [["a.txt", 1, 0]]]);
    });

    test("95. two commits of the turn's, the second reset away from and kept on a branch: each line once, where it is", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n", "b.txt": "b1\n" });
        await snapshots.begin(1, "two commits, the second kept aside");
        write(cwd, "a.txt", "a1\na2\nfirst\n");
        git(cwd, ["commit", "-q", "-am", "First"]);
        write(cwd, "a.txt", "a1\na2\nfirst\nsecond\n");
        write(cwd, "b.txt", "b1\nsecond\n");
        git(cwd, ["commit", "-q", "-am", "Second"]);
        git(cwd, ["branch", "keep"]);
        git(cwd, ["reset", "-q", "--hard", "HEAD~1"]);
        await snapshots.end();
        const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 2, 0], ["b.txt", 1, 0]], added: 3, removed: 0 });
        expect(turnFull.files.map((f) => f.pieces?.map((x) => [x.label, x.added, x.removed]))).toEqual([[["On keep", 1, 0], ["In the folder", 1, 0]], [["On keep", 1, 0]]]);
    });

    test("96. a reset away from the turn's commit that keeps its files (--soft), a branch still having the commit: the lines are in the folder, and said once", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n" });
        await snapshots.begin(1, "commit, keep it on a branch, undo the commit only");
        write(cwd, "a.txt", "a1\na2\nkept\n");
        git(cwd, ["commit", "-q", "-am", "Kept"]);
        git(cwd, ["branch", "keep"]);
        git(cwd, ["reset", "-q", "--soft", "HEAD~1"]);
        await snapshots.end();
        const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 0]], added: 1, removed: 0 });
        expect([turnFull.files[0]!.pieces, marks(turnFull), marks(sessionFull)]).toEqual([undefined, {}, {}]);
    });

    test("97. a line the turn committed on one branch and took out again on a new branch it went to: listed as on the first branch; work the new branch keeps whole is said once", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n", "b.txt": "b1\n" });
        await snapshots.begin(1, "commit a line, branch off, take it out again");
        write(cwd, "a.txt", "a1\na2\nkept\n");
        git(cwd, ["commit", "-q", "-am", "On main"]);
        git(cwd, ["switch", "-q", "-c", "feat"]);
        write(cwd, "a.txt", "a1\na2\n");
        git(cwd, ["commit", "-q", "-am", "Taken out"]);
        await snapshots.end();
        // main has the line and the folder hasn't: it's on no other card.
        const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 0]], added: 1, removed: 0 });
        expect([turnFull.files[0]!.pieces, marks(turnFull), marks(sessionFull)]).toEqual([[{ label: "On main", hunks: 1, added: 1, removed: 0 }], { "a.txt": "changed" }, { "a.txt": "changed" }]);

        await snapshots.begin(2, "commit, branch off, add to the same file");
        write(cwd, "b.txt", "b1\nfirst\n");
        git(cwd, ["commit", "-q", "-am", "First"]);
        git(cwd, ["switch", "-q", "-c", "feat2"]);
        write(cwd, "b.txt", "b1\nfirst\nsecond\n");
        git(cwd, ["commit", "-q", "-am", "Second"]);
        await snapshots.end();
        // The branch left has nothing the folder hasn't: one diff, each line once.
        const second = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect([counts(second), second.files[0]!.pieces, counts(replyLines(second, { summary: true }))]).toEqual([[["b.txt", 2, 0]], undefined, [["b.txt", 2, 0]]]);
        expect(counts(await snapshots.changes({ scope: "session" }))).toEqual([["a.txt", 1, 0], ["b.txt", 2, 0]]);
        // Back where the line is, by hand: no longer marked.
        git(cwd, ["switch", "-q", "main"]);
        expect(marks(await new TurnSnapshots(snapshots.dir, cwd).changes({ scope: "turn", turnId: 1 }))).toEqual({});
    });

    test("98. two branches of the turn's left, one on top of the other: a line the upper one took out again is listed as on the lower; one it kept is said once, on the upper", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n", "b.txt": "b1\n" });
        git(cwd, ["branch", "side"]);
        await snapshots.begin(1, "a line on main, taken out on a branch from it, then away from both");
        write(cwd, "a.txt", "a1\na2\nkept\n");
        git(cwd, ["commit", "-q", "-am", "On main"]);
        git(cwd, ["switch", "-q", "-c", "upper"]);
        write(cwd, "a.txt", "a1\na2\n");
        write(cwd, "b.txt", "b1\nupper\n");
        git(cwd, ["commit", "-q", "-am", "Taken out, on upper"]);
        git(cwd, ["switch", "-q", "side"]);
        await snapshots.end();
        const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 0], ["b.txt", 1, 0]], added: 2, removed: 0 });
        expect(turnFull.files.map((f) => f.pieces?.map((x) => x.label))).toEqual([["On main"], ["On upper"]]);

        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["reset", "-q", "--hard", "side"]);
        git(cwd, ["branch", "-q", "-D", "upper"]);
        await snapshots.begin(2, "a line on main, kept on a branch from it, then away from both");
        write(cwd, "a.txt", "a1\na2\nagain\n");
        git(cwd, ["commit", "-q", "-am", "On main again"]);
        git(cwd, ["switch", "-q", "-c", "upper2"]);
        write(cwd, "b.txt", "b1\nupper2\n");
        git(cwd, ["commit", "-q", "-am", "More, on upper2"]);
        git(cwd, ["switch", "-q", "side"]);
        await snapshots.end();
        const second = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect([counts(second), second.files.map((f) => f.pieces?.map((x) => x.label)), counts(replyLines(second, { summary: true }))]).toEqual([[["a.txt", 1, 0], ["b.txt", 1, 0]], [["On upper2"], ["On upper2"]], [["a.txt", 1, 0], ["b.txt", 1, 0]]]);
    });

    test("99. the turn's commit rebased onto what came in, then left by a reset on a new branch: listed as on the first branch with the turn's line only, none of what the rebase brought", async () => {
        const { cwd, snapshots } = setupRepo({ "h.py": TEN });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "h.py", TEN.replace("h2\n", "h2 (up)\n"));
        git(cwd, ["commit", "-q", "-am", "Up"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(1, "commit, rebase, branch off, reset the new branch");
        write(cwd, "h.py", TEN.replace("h9\n", "h9 (turn)\n"));
        git(cwd, ["commit", "-q", "-am", "Turn"]);
        git(cwd, ["rebase", "-q", "up"]);
        git(cwd, ["switch", "-q", "-c", "feat"]);
        git(cwd, ["reset", "-q", "--hard", "up"]);
        await snapshots.end();
        const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["h.py", 1, 1]], added: 1, removed: 1, setAside: "Excludes changes from a rebase." });
        expect(turnFull.files[0]!.pieces?.map((x) => x.label)).toEqual(["On main"]);
        expect(turnFull.files[0]!.hunks.flatMap((h) => h.lines).filter((l) => l.t !== "ctx").map((l) => `${l.t} ${l.text}`)).toEqual(["del h9", "add h9 (turn)"]);
    });

    test("100. a file Git stores with other line endings than the folder has (eol=crlf), committed by a turn and checked out again: not marked while the folder has it as the turn left it, and a later turn's lines join the first's", async () => {
        const { cwd, snapshots } = setupRepo({ ".gitattributes": "*.bat text eol=crlf\n", "x.bat": "one\r\ntwo\r\nthree\r\n", "y.bat": "y1\r\ny2\r\n" });
        await snapshots.begin(1, "a line, committed on a new branch; away and back");
        git(cwd, ["switch", "-q", "-c", "feat"]);
        write(cwd, "x.bat", "one\r\ntwo\r\nturn1\r\nthree\r\n");
        git(cwd, ["commit", "-q", "-am", "Turn 1"]);
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["switch", "-q", "feat"]);
        await snapshots.end();
        const first = await expectAllFourAgree(snapshots, 1, { files: [["x.bat", 1, 0]], added: 1, removed: 0 });
        expect([marks(first.turnFull), marks(first.sessionFull)]).toEqual([{}, {}]);

        await snapshots.begin(2, "another line, not committed");
        write(cwd, "x.bat", "one\r\ntwo\r\nturn1\r\nthree\r\nturn2\r\n");
        await snapshots.end();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const session = await s.changes({ scope: "session" });
            expect([counts(session), marks(session), session.files[0]!.pieces, session.files[0]!.between]).toEqual([[["x.bat", 2, 0]], {}, undefined, undefined]);
        }
        // Changed by hand since: marked.
        write(cwd, "x.bat", "one\r\ntwo\r\nturn1\r\nthree\r\nturn2\r\nhand\r\n");
        expect(marks(await snapshots.changes({ scope: "session" }))).toEqual({ "x.bat": "changed" });
        git(cwd, ["checkout", "-q", "--", "x.bat"]);
        write(cwd, "x.bat", "one\r\ntwo\r\nturn1\r\nthree\r\nturn2\r\n");

        await snapshots.begin(3, "a line in another such file, committed, and the branch left");
        write(cwd, "y.bat", "y1\r\ny2\r\nleft\r\n");
        git(cwd, ["commit", "-q", "-m", "Turn 3", "y.bat"]);
        git(cwd, ["stash", "-q"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();
        const third = await snapshots.changes({ scope: "turn", turnId: 3 });
        expect([third.files.find((f) => f.path === "y.bat")?.pieces?.map((x) => x.label), marks(third)["y.bat"]]).toEqual([["On feat"], "changed"]);
        // Back on the branch by hand: the folder has the commit's file, with the line endings Git gives it.
        git(cwd, ["switch", "-q", "feat"]);
        expect(marks(await snapshots.changes({ scope: "turn", turnId: 3 }))["y.bat"]).toBeUndefined();
    });

    test("101. a submodule a merge moves, made on the turn's own commit, then work committed on a new branch and left: the left work is the turn's line, not the submodule or what the merge brought", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "f.txt": "f1\n" });
        const first = git(cwd, ["rev-parse", "HEAD"]).out.trim();
        mkdirSync(join(cwd, "sub"));
        git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${first},sub`]);
        git(cwd, ["commit", "-q", "-m", "A submodule"]);
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "f.txt", "f1\nup1\n");
        git(cwd, ["add", "f.txt"]);
        git(cwd, ["update-index", "--cacheinfo", `160000,${git(cwd, ["rev-parse", "HEAD"]).out.trim()},sub`]);
        git(cwd, ["commit", "-q", "-m", "Up"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "commit, merge, a new branch, commit there, back");
        git(cwd, ["commit", "-q", "--allow-empty", "-m", "Empty"]);
        git(cwd, ["merge", "-q", "--no-edit", "up"]);
        git(cwd, ["switch", "-q", "-c", "feat"]);
        write(cwd, "a.txt", "a1\nt1\n");
        git(cwd, ["add", "a.txt"]);
        git(cwd, ["commit", "-q", "-m", "t1"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();
        for (const view of [await snapshots.changes({ scope: "turn", turnId: 1 }), await snapshots.changes({ scope: "session" })]) {
            expect([view.files.map((f) => [f.path, f.added, f.removed, f.pieces?.map((x) => x.label.replace(/^Turn 1, on /, "On "))]), view.incomplete ?? false]).toEqual([[["a.txt", 1, 0, ["On feat"]]], false]);
        }
    });

    test("102. a line uncommitted before the turn, which a commit of the turn's took and a later one on another branch took out, that branch then left: the removal is listed as on that branch", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\na3\n" });
        write(cwd, "a.txt", "a1\nby hand\na2\na3\n");
        await snapshots.begin(1, "commit what's there, branch off, take the line out, commit, back");
        git(cwd, ["switch", "-q", "-c", "one"]);
        git(cwd, ["commit", "-q", "-am", "What was there"]);
        git(cwd, ["switch", "-q", "-c", "two"]);
        write(cwd, "a.txt", "a1\na2\na3\n");
        git(cwd, ["commit", "-q", "-am", "Taken out, aside"]);
        git(cwd, ["switch", "-q", "one"]);
        await snapshots.end();
        // The folder has the line still: taking it out is the turn's work, and it is on `two`.
        const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 0, 1]], added: 0, removed: 1 });
        expect([turnFull.files[0]!.pieces, marks(turnFull)]).toEqual([[{ label: "On two", hunks: 1, added: 0, removed: 1 }], { "a.txt": "changed" }]);
    });

    test("103. a rebase the turn starts that stops on a conflict: its commit is listed as on its branch, and the card says the rebase isn't finished; the next turn settles it and is told only that", async () => {
        const ten = (n: string) => Array.from({ length: 10 }, (_, i) => `${n}${i + 1}`).join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "a.txt": ten("a"), "b.txt": ten("b"), "c.txt": ten("c") });
        git(cwd, ["switch", "-q", "-c", "onto"]);
        write(cwd, "a.txt", ten("a").replace("a5\n", "a5 onto\n"));
        write(cwd, "onto-new.txt", "o1\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Onto"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "a.txt", ten("a").replace("a5\n", "a5 by hand\n"));
        git(cwd, ["commit", "-q", "-am", "By hand"]);
        write(cwd, "c.txt", ten("c").replace("c2\n", "c2 later\n"));
        write(cwd, "later-new.txt", "l1\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Later, by hand"]);
        const NOTE = "a.txt was left in conflict.";

        await snapshots.begin(1, "a line, committed on a new branch, then a rebase that stops");
        git(cwd, ["switch", "-q", "-c", "topic"]);
        write(cwd, "b.txt", ten("b") + "turn 1\n");
        git(cwd, ["commit", "-q", "-am", "Turn 1"]);
        expect(git(cwd, ["rebase", "onto"], false).code).not.toBe(0);
        await snapshots.end();
        // The conflict's block in a.txt is no turn's work (both its sides were there before): not counted, and said. The
        // commits not replayed yet (c.txt, later-new.txt, which the folder hasn't for now) aren't the turn's to have taken out.
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const turn = await s.changes({ scope: "turn", turnId: 1 });
            expect([counts(turn), turn.files[0]!.pieces?.map((p) => p.label), marks(turn)]).toEqual([[["b.txt", 1, 0]], ["On topic"], { "b.txt": "changed" }]);
            for (const view of [turn, replyLines(turn, { summary: true }), await s.changes({ scope: "session" })]) expect((view.notes ?? []).filter((n) => /conflict|unfinished/.test(n))).toEqual([NOTE]);
        }

        await snapshots.begin(2, "settle the conflict and go on");
        write(cwd, "a.txt", ten("a").replace("a5\n", "a5 both\n"));
        git(cwd, ["add", "a.txt"]);
        git(cwd, ["rebase", "--continue"], true, { GIT_EDITOR: "true" });
        await snapshots.end();
        expect(git(cwd, ["status", "--short", "--branch"]).out.trim()).toBe("## topic");
        // Its line, from the file as the commit it began on had it. What the rebase went on to replay (the later commit,
        // the first turn's) came in with it.
        const two = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect([counts(two), two.setAside, two.notes ?? []]).toEqual([[["a.txt", 1, 1]], "Excludes changes from a rebase.", []]);
        const session = await snapshots.changes({ scope: "session" });
        expect([counts(session), marks(session)]).toEqual([[["a.txt", 1, 1], ["b.txt", 1, 0]], {}]);
    });

    test("104. a rebase begun by hand and stopped on a conflict, which the turn settles and takes up again: the commits it goes on to replay aren't the turn's", async () => {
        const ten = (n: string) => Array.from({ length: 10 }, (_, i) => `${n}${i + 1}`).join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "a.txt": ten("a"), "c.txt": ten("c") });
        git(cwd, ["switch", "-q", "-c", "onto"]);
        write(cwd, "a.txt", ten("a").replace("a5\n", "a5 onto\n"));
        git(cwd, ["commit", "-q", "-am", "Onto"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "a.txt", ten("a").replace("a5\n", "a5 by hand\n"));
        git(cwd, ["commit", "-q", "-am", "By hand"]);
        for (const n of [1, 2]) {
            write(cwd, "c.txt", ten("c") + "later\n".repeat(n));
            write(cwd, `later-${n}.txt`, "l1\n");
            git(cwd, ["add", "-A"]);
            git(cwd, ["commit", "-q", "-m", `Later ${n}, by hand`]);
        }
        expect(git(cwd, ["rebase", "onto"], false).code).not.toBe(0);

        await snapshots.begin(1, "settle the conflict and go on");
        write(cwd, "a.txt", ten("a").replace("a5\n", "a5 both\n"));
        git(cwd, ["add", "a.txt"]);
        git(cwd, ["rebase", "--continue"], true, { GIT_EDITOR: "true" });
        await snapshots.end();
        expect(git(cwd, ["status", "--short", "--branch"]).out.trim()).toBe("## main");
        // Its one line for the conflict's block, as with a merge it settles.
        await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 5]], added: 1, removed: 5, setAside: "Excludes changes from a rebase." });
    });

    test("105. a file left on two branches is marked while the folder hasn't it as either one has it", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\na3\na4\na5\na6\na7\na8\n", "b.txt": "b1\n" });
        await snapshots.begin(1, "a line on one branch, another on a second, back to main");
        git(cwd, ["switch", "-q", "-c", "one"]);
        write(cwd, "a.txt", "a1\non one\na2\na3\na4\na5\na6\na7\na8\n");
        git(cwd, ["commit", "-q", "-am", "On one"]);
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["switch", "-q", "-c", "two"]);
        write(cwd, "a.txt", "a1\na2\na3\na4\na5\na6\na7\non two\na8\n");
        git(cwd, ["commit", "-q", "-am", "On two"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();
        const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 2, 0]], added: 2, removed: 0 });
        expect([turnFull.files[0]!.pieces?.map((p) => p.label), marks(turnFull)]).toEqual([["On one", "On two"], { "a.txt": "changed" }]);
        // On either of the two, the other's line isn't in the folder: whichever was left last.
        for (const [n, branch] of [[2, "one"], [3, "two"], [4, "one"]] as const) {
            git(cwd, ["switch", "-q", branch]);
            await snapshots.begin(n, "another file");
            write(cwd, "b.txt", `b1\n${n}\n`);
            await snapshots.end();
            for (const view of [await snapshots.changes({ scope: "session" }), await snapshots.changes({ scope: "turn", turnId: 1 })]) expect(marks(view)).toEqual({ "a.txt": "changed" });
            git(cwd, ["checkout", "-q", "--", "b.txt"]);
        }
    });

    test("106. work left on a branch, merged back, then more written in the file by a later turn: its mark doesn't come back while the folder has its lines, and does once they're gone", async () => {
        const core = (lines: string[]) => ["c1", "c2", "c3", ...lines.slice(0, 1), "c4", "c5", "c6", "c7", "c8", "c9", ...lines.slice(1)].join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "core.js": core([]), "b.txt": "b1\n" });
        const said = async () => {
            const [turn, session] = [await snapshots.changes({ scope: "turn", turnId: 1 }), await snapshots.changes({ scope: "session" })];
            return [counts(turn), turn.files[0]?.pieces?.map((p) => p.label), marks(turn), marks(replyLines(turn, { summary: true })), counts(session).find((f) => f[0] === "core.js"), marks(session)];
        };
        await snapshots.begin(1, "a line, committed on a new branch, and back");
        git(cwd, ["switch", "-q", "-c", "left"]);
        write(cwd, "core.js", core(["turn 1"]));
        git(cwd, ["commit", "-q", "-am", "Turn 1"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();
        expect(await said()).toEqual([[["core.js", 1, 0]], ["On left"], { "core.js": "changed" }, { "core.js": "changed" }, ["core.js", 1, 0], { "core.js": "changed" }]);

        await snapshots.begin(2, "merge it");
        git(cwd, ["merge", "-q", "--no-edit", "left"]);
        await snapshots.end();
        expect(await said()).toEqual([[["core.js", 1, 0]], ["On left"], {}, {}, ["core.js", 1, 0], {}]);

        await snapshots.begin(3, "two more lines, far from the first; committed, and the commit amended");
        write(cwd, "core.js", core(["turn 1", "turn 3", "turn 3 too"]));
        git(cwd, ["commit", "-q", "-am", "Turn 3"]);
        git(cwd, ["commit", "-q", "--amend", "--no-edit"]);
        await snapshots.end();
        // The folder has the first turn's line still: nothing to mark, on its card, in Turn 1 or in the session.
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const turn = await s.changes({ scope: "turn", turnId: 1 });
            expect([marks(turn), marks(replyLines(turn, { summary: true })), marks(await s.changes({ scope: "session" }))]).toEqual([{}, {}, {}]);
        }
        expect(await said()).toEqual([[["core.js", 1, 0]], ["On left"], {}, {}, ["core.js", 3, 0], {}]);

        // Taken out by hand: the folder hasn't its work any more.
        write(cwd, "core.js", core(["", "turn 3", "turn 3 too"]).replace("c3\n\n", "c3\n"));
        expect(await said()).toEqual([[["core.js", 1, 0]], ["On left"], { "core.js": "changed" }, { "core.js": "changed" }, ["core.js", 3, 0], { "core.js": "changed" }]);
    });

    test("107. a line left on its branch and, moved by a rebase, on a second: back on the first, the folder has the file as that commit does and nothing is marked", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\na3\na4\na5\na6\na7\na8\n", "b.txt": "b1\n" });
        git(cwd, ["branch", "side"]);
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "a.txt", "a1\na2\na3\na4\na5\na6\na7\na8 up\n");
        git(cwd, ["commit", "-q", "-am", "Up"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "a line on main, moved onto up on a new branch, then away from both");
        write(cwd, "a.txt", "a1\nturn 1\na2\na3\na4\na5\na6\na7\na8\n");
        git(cwd, ["commit", "-q", "-am", "Turn 1"]);
        git(cwd, ["switch", "-q", "-c", "feat"]);
        git(cwd, ["rebase", "-q", "up"]);
        git(cwd, ["switch", "-q", "side"]);
        await snapshots.end();
        const one = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect([counts(one), one.files[0]?.pieces?.map((p) => p.label), marks(one)]).toEqual([[["a.txt", 2, 0]], ["On main", "On feat"], { "a.txt": "changed" }]);

        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(2, "another file, on main again");
        write(cwd, "b.txt", "b1\nb2\n");
        await snapshots.end();
        for (const view of [await snapshots.changes({ scope: "session" }), await snapshots.changes({ scope: "turn", turnId: 1 })]) expect(marks(view)).toEqual({});
    });

    test("108. a file committed with CRLF line endings: a line taken out on a branch the turn left is marked while the folder has it, as one put in is while it hasn't", async () => {
        const crlf = (lines: string[]) => lines.map((l) => `${l}\r\n`).join("");
        const thirty = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
        const { cwd, snapshots } = setupRepo({ "f.py": crlf(thirty), "g.py": crlf(thirty) });
        git(cwd, ["config", "core.autocrlf", "false"]);
        await snapshots.begin(1, "a line out on one branch, a line in on another, back to main");
        git(cwd, ["switch", "-q", "-c", "x"]);
        write(cwd, "f.py", crlf(thirty.filter((l) => l !== "line 18")));
        git(cwd, ["commit", "-q", "-am", "Out"]);
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["switch", "-q", "-c", "y"]);
        write(cwd, "g.py", crlf([...thirty.slice(0, 17), "new", ...thirty.slice(17)]));
        git(cwd, ["commit", "-q", "-am", "In"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();
        const { turnFull } = await expectAllFourAgree(snapshots, 1, { files: [["f.py", 0, 1], ["g.py", 1, 0]], added: 1, removed: 1 });
        expect([turnFull.files.map((f) => f.pieces?.map((p) => p.label)), marks(turnFull)]).toEqual([[["On x"], ["On y"]], { "f.py": "changed", "g.py": "changed" }]);

        // Both merged, and a line more written in each by hand since: the folder has what was left, nothing to mark on the card.
        git(cwd, ["merge", "-q", "--no-edit", "x"]);
        git(cwd, ["merge", "-q", "--no-edit", "y"]);
        for (const f of ["f.py", "g.py"]) write(cwd, f, readFileSync(join(cwd, f), "utf8") + "by hand\r\n");
        expect(marks(await snapshots.changes({ scope: "turn", turnId: 1 }))).toEqual({});
    });

    test("109. a rebase that stops on a commit made by hand, which also adds a file: what Git merged of that commit by itself isn't the turn's, at the stop or once the rebase is finished", async () => {
        const thirty = (n: string) => Array.from({ length: 30 }, (_, i) => `${n}${i + 1}`).join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "a.txt": thirty("a"), "f.txt": thirty("f") });
        git(cwd, ["switch", "-q", "-c", "pick"]);
        write(cwd, "a.txt", thirty("a").replace("a5\n", "a5 pick\n"));
        git(cwd, ["commit", "-q", "-am", "Pick"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "a.txt", thirty("a").replace("a5\n", "a5 by hand\n"));
        write(cwd, "hand-new.txt", "h1\nh2\nh3\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "By hand"]);

        await snapshots.begin(1, "a line, committed on a new branch, then a rebase that stops");
        git(cwd, ["switch", "-q", "-c", "topic"]);
        write(cwd, "f.txt", thirty("f") + "turn 1\n");
        git(cwd, ["commit", "-q", "-am", "Turn 1"]);
        expect(git(cwd, ["rebase", "pick"], false).code).not.toBe(0);
        await snapshots.end();
        expect(git(cwd, ["status", "--short"]).out.trim().split("\n")).toEqual(["UU a.txt", "A  hand-new.txt"]);
        const one = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect([counts(one), one.files[0]!.pieces?.map((p) => p.label), marks(one), one.setAside, one.notes ?? []]).toEqual([[["f.txt", 1, 0]], ["On topic"], { "f.txt": "changed" }, "Excludes changes from a rebase.", ["a.txt was left in conflict."]]);

        await snapshots.begin(2, "settle the conflict and go on");
        write(cwd, "a.txt", thirty("a").replace("a5\n", "a5 both\n"));
        git(cwd, ["add", "a.txt"]);
        git(cwd, ["rebase", "--continue"], true, { GIT_EDITOR: "true" });
        await snapshots.end();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            expect(counts(await s.changes({ scope: "turn", turnId: 2 }))).toEqual([["a.txt", 1, 1]]);
            const session = await s.changes({ scope: "session" });
            expect([counts(session), marks(session)]).toEqual([[["a.txt", 1, 1], ["f.txt", 1, 0]], {}]);
        }
    });

    test("110. a rebase that stops on the turn's own commit: its line is listed as on its branch, none of the conflict's block is counted, and the line is counted once when the rebase is finished", async () => {
        const thirty = (n: string) => Array.from({ length: 30 }, (_, i) => `${n}${i + 1}`).join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "a.txt": thirty("a"), "f.txt": thirty("f"), "g.txt": "g1\n" });
        git(cwd, ["switch", "-q", "-c", "pick"]);
        write(cwd, "a.txt", thirty("a").replace("a3\n", "a3 pick\n"));
        git(cwd, ["commit", "-q", "-am", "Pick"]);
        git(cwd, ["switch", "-q", "-c", "pick2"]);
        write(cwd, "f.txt", thirty("f").replace("f21\n", "f21 pick2\n"));
        git(cwd, ["commit", "-q", "-am", "Pick 2"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "a line, committed on a new branch, moved onto pick");
        git(cwd, ["switch", "-q", "-c", "topic"]);
        write(cwd, "f.txt", thirty("f").replace("f10\n", "f10\nturn 1\n"));
        git(cwd, ["commit", "-q", "-am", "Turn 1"]);
        git(cwd, ["rebase", "-q", "pick"]);
        await snapshots.end();
        expect(counts(await snapshots.changes({ scope: "session" }))).toEqual([["f.txt", 1, 0]]);

        await snapshots.begin(2, "line 21 replaced and a line in another file, two commits; a rebase that stops on the first");
        write(cwd, "f.txt", thirty("f").replace("f10\n", "f10\nturn 1\n").replace("f21\n", "f21 turn 2\n"));
        git(cwd, ["commit", "-q", "-am", "Turn 2"]);
        write(cwd, "g.txt", "g1\nturn 2\n");
        git(cwd, ["commit", "-q", "-am", "Turn 2, more"]);
        expect(git(cwd, ["rebase", "pick2"], false).code).not.toBe(0);
        await snapshots.end();
        // Its line 21 is on its branch, as is the commit after the one it stopped on: the conflict's block isn't counted.
        // (f.txt isn't marked: the folder's file has the line, in the block.)
        const two = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect([counts(two), two.files.map((f) => f.pieces?.map((p) => p.label)), marks(two), two.notes ?? []]).toEqual([[["f.txt", 1, 1], ["g.txt", 1, 0]], [["On topic"], ["On topic"]], { "g.txt": "changed" }, ["f.txt was left in conflict."]]);

        await snapshots.begin(3, "settle it with the turn's line, and go on");
        write(cwd, "f.txt", thirty("f").replace("f10\n", "f10\nturn 1\n").replace("f21\n", "f21 turn 2\n"));
        git(cwd, ["add", "f.txt"]);
        git(cwd, ["rebase", "--continue"], true, { GIT_EDITOR: "true" });
        await snapshots.end();
        expect(git(cwd, ["status", "--short", "--branch"]).out.trim()).toBe("## topic");
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const session = await s.changes({ scope: "session" });
            expect([counts(session), marks(session)]).toEqual([[["f.txt", 2, 1], ["g.txt", 1, 0]], {}]);
        }
    });

    test("111. a conflict that stops one turn and is settled in the next, keeping both sides' lines: This session counts the session's line, not the other side's kept beside it", async () => {
        const ten = (five: string[]) => ["r1", "r2", "r3", "r4", ...five, "r6", "r7", "r8", "r9", "r10"].join("\n") + "\n";
        const NOTE = "r.txt was left in conflict.";
        // The same history as one turn, and as two.
        const play = async (turns: 1 | 2) => {
            const { cwd, snapshots } = setupRepo({ "r.txt": ten(["line 5"]) });
            git(cwd, ["switch", "-q", "-c", "side"]);
            write(cwd, "r.txt", ten(["SIDE 5"]));
            git(cwd, ["commit", "-q", "-am", "Side"]);
            git(cwd, ["switch", "-q", "main"]);
            await snapshots.begin(1, "line 5 replaced, committed; a merge that stops");
            write(cwd, "r.txt", ten(["TURN 5"]));
            git(cwd, ["commit", "-q", "-am", "Turn 1"]);
            expect(git(cwd, ["merge", "side"], false).code).not.toBe(0);
            if (turns === 2) {
                await snapshots.end();
                await snapshots.begin(2, "settle it with both lines");
            }
            write(cwd, "r.txt", ten(["TURN 5", "SIDE 5"]));
            git(cwd, ["add", "-A"]);
            git(cwd, ["commit", "-q", "--no-edit"]);
            await snapshots.end();
            return snapshots;
        };
        const one = await (await play(1)).changes({ scope: "session" });
        const snapshots = await play(2);
        // Each card: the turn's line as its commit has it, and the conflict said; then the line the second put beside it,
        // from the file as that commit had it.
        const [first, second] = [await snapshots.changes({ scope: "turn", turnId: 1 }), await snapshots.changes({ scope: "turn", turnId: 2 })];
        expect([counts(first), first.notes ?? [], counts(second), second.notes ?? []]).toEqual([[["r.txt", 1, 1]], [NOTE], [["r.txt", 1, 0]], []]);
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, snapshots.cwd)]) {
            const session = await s.changes({ scope: "session" });
            expect([counts(session), session.files[0]!.hunks.flatMap((h) => h.lines).filter((l) => l.t !== "ctx").map((l) => l.text), (session.notes ?? []).includes(NOTE)]).toEqual([counts(one), ["TURN 5"], false]);
            expect(counts(replyLines(session, { summary: true }))).toEqual([["r.txt", 1, 0]]);
        }
    });

    test("112. a rebase that drops a merge the session had settled, and stops on the same conflict again: settled the same way in the next turn, the file is as the session left it and nothing more is counted", async () => {
        const ten = (five: string[], tail: string[] = []) => ["r1", "r2", "r3", "r4", ...five, "r6", "r7", "r8", "r9", "r10", ...tail].join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "r.txt": ten(["line 5"]), "e.txt": "e1\n", "p.txt": "p1\n" });
        git(cwd, ["switch", "-q", "-c", "pick"]);
        write(cwd, "p.txt", "p1\npick\n");
        git(cwd, ["commit", "-q", "-am", "Pick"]);
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["switch", "-q", "-c", "side"]);
        write(cwd, "r.txt", ten(["SIDE 5"]));
        git(cwd, ["commit", "-q", "-am", "Side work"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "a line at the end, committed");
        write(cwd, "r.txt", ten(["line 5"], ["turn 1"]));
        git(cwd, ["commit", "-q", "-am", "Turn 1"]);
        await snapshots.end();
        await snapshots.begin(2, "line 5 replaced, committed; side merged, both lines kept");
        write(cwd, "r.txt", ten(["TURN 5"], ["turn 1"]));
        git(cwd, ["commit", "-q", "-am", "Turn 2"]);
        expect(git(cwd, ["merge", "side"], false).code).not.toBe(0);
        write(cwd, "r.txt", ten(["TURN 5", "SIDE 5"], ["turn 1"]));
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "--no-edit"]);
        await snapshots.end();
        const before = counts(await snapshots.changes({ scope: "session" }));
        expect(before).toEqual([["r.txt", 2, 0]]);

        await snapshots.begin(3, "a line elsewhere on a new branch, then a rebase that stops");
        git(cwd, ["switch", "-q", "-c", "topic"]);
        write(cwd, "e.txt", "e1\nturn 3\n");
        git(cwd, ["commit", "-q", "-am", "Turn 3"]);
        expect(git(cwd, ["rebase", "pick"], false).code).not.toBe(0);
        await snapshots.end();
        expect(git(cwd, ["status", "--short"]).out.trim()).toBe("UU r.txt");
        await snapshots.begin(4, "settle it as before, and go on");
        write(cwd, "r.txt", ten(["TURN 5", "SIDE 5"], ["turn 1"]));
        git(cwd, ["add", "r.txt"]);
        git(cwd, ["rebase", "--continue"], true, { GIT_EDITOR: "true" });
        await snapshots.end();
        expect(git(cwd, ["status", "--short", "--branch"]).out.trim()).toBe("## topic");
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const session = await s.changes({ scope: "session" });
            expect([counts(session), marks(session), (session.notes ?? []).filter((n) => /unfinished/.test(n))]).toEqual([[["e.txt", 1, 0], ["r.txt", 2, 0]], {}, []]);
        }
    });

    test("113. a rebase that stops on the turn's own commit, given up or skipped in the next turn: the file it stopped on is told once over both turns", async () => {
        const thirty = (n: string, at: number, text: string) => Array.from({ length: 30 }, (_, i) => (i + 1 === at ? text : `${n}${i + 1}`)).join("\n") + "\n";
        const play = async (how: "--abort" | "--skip") => {
            const { cwd, snapshots } = setupRepo({ "b.txt": thirty("b", 0, ""), "d.txt": thirty("d", 0, "") });
            git(cwd, ["switch", "-q", "-c", "pick2"]);
            write(cwd, "b.txt", thirty("b", 20, "b20 pick2"));
            git(cwd, ["commit", "-q", "-am", "Pick 2"]);
            git(cwd, ["switch", "-q", "main"]);
            await snapshots.begin(1, "two commits on a new branch, then a rebase that stops on the first");
            git(cwd, ["switch", "-q", "-c", "topic"]);
            write(cwd, "b.txt", thirty("b", 20, "b20 own 1"));
            git(cwd, ["commit", "-q", "-am", "Own 1"]);
            write(cwd, "d.txt", thirty("d", 3, "d3 own 2"));
            git(cwd, ["commit", "-q", "-am", "Own 2"]);
            expect(git(cwd, ["rebase", "pick2"], false).code).not.toBe(0);
            await snapshots.end();
            const one = await snapshots.changes({ scope: "turn", turnId: 1 });
            expect([counts(one), one.files.map((f) => f.pieces?.map((p) => p.label)), marks(one), one.notes ?? []]).toEqual([[["b.txt", 1, 1], ["d.txt", 1, 1]], [["On topic"], ["On topic"]], { "d.txt": "changed" }, ["b.txt was left in conflict."]]);
            await snapshots.begin(2, `git rebase ${how}`);
            git(cwd, ["rebase", how], true, { GIT_EDITOR: "true" });
            await snapshots.end();
            expect(git(cwd, ["status", "--short", "--branch"]).out.trim()).toBe("## topic");
            const out: [ReturnType<typeof counts>, ReturnType<typeof marks>, string[], string[]][] = [];
            for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
                const session = await s.changes({ scope: "session" });
                out.push([counts(session), marks(session), (session.notes ?? []).filter((n) => /unfinished/.test(n)), (session.notes ?? []).filter((n) => /^May include/.test(n))]);
            }
            expect(out[1]).toEqual(out[0]!);
            return out[0]!;
        };
        // Given up: both commits are in the folder again, each line once.
        expect(await play("--abort")).toEqual([[["b.txt", 1, 1], ["d.txt", 1, 1]], {}, [], []]);
        // Skipped: the first commit is gone, and the line there is the other side's. A turn that did all of it would
        // be told the same, with the same caution.
        const skipped = await play("--skip");
        expect([skipped[0], skipped[3]]).toEqual([[["b.txt", 1, 1], ["d.txt", 1, 1]], ["May include merged-in lines in b.txt."]]);
    });

    test("114. a merge or rebase stopped in one turn and ended in a later one is said once in This session's line of what was left out, as a turn that did it all is told", async () => {
        const ten = (n: string) => Array.from({ length: 10 }, (_, i) => `${n}${i + 1}`).join("\n") + "\n";
        type How = "merge, settled" | "merge, given up" | "rebase, settled" | "rebase, given up" | "rebase, stopped twice";
        const play = async (how: How, apart: boolean) => {
            const { cwd, snapshots } = setupRepo({ "a.txt": ten("a"), "b.txt": ten("b"), "c.txt": ten("c"), "d.txt": ten("d") });
            // Two commits by hand that the other side's line 5 gets in the way of, and a file only the other side has.
            git(cwd, ["switch", "-q", "-c", "side"]);
            write(cwd, "a.txt", ten("a").replace("a5\n", "a5 side\n"));
            write(cwd, "d.txt", ten("d").replace("d5\n", "d5 side\n"));
            write(cwd, "c.txt", ten("c") + "side\n");
            git(cwd, ["commit", "-q", "-am", "Side"]);
            git(cwd, ["switch", "-q", "main"]);
            write(cwd, "a.txt", ten("a").replace("a5\n", "a5 by hand\n"));
            git(cwd, ["commit", "-q", "-am", "By hand"]);
            write(cwd, "d.txt", ten("d").replace("d5\n", "d5 by hand\n"));
            git(cwd, ["commit", "-q", "-am", "By hand, more"]);
            let turn = 0;
            const next = async () => {
                if (turn && !apart) return;
                if (turn) await snapshots.end();
                await snapshots.begin(++turn, `turn ${turn}`);
            };
            const settle = (file: string, n: string) => {
                write(cwd, file, ten(n).replace(`${n}5\n`, `${n}5 both\n`));
                git(cwd, ["add", file]);
            };
            await next();
            write(cwd, "b.txt", ten("b") + "turn 1\n");
            git(cwd, ["commit", "-q", "-am", "Turn 1"]);
            expect(git(cwd, how.startsWith("merge") ? ["merge", "side"] : ["rebase", "side"], false).code).not.toBe(0);
            await next();
            if (how === "merge, settled") { settle("a.txt", "a"); settle("d.txt", "d"); git(cwd, ["commit", "-q", "--no-edit"]); }
            else if (how === "merge, given up") git(cwd, ["merge", "--abort"]);
            else if (how === "rebase, given up") git(cwd, ["rebase", "--abort"]);
            else {
                settle("a.txt", "a");
                expect(git(cwd, ["rebase", "--continue"], false, { GIT_EDITOR: "true" }).code).not.toBe(0);
                if (how === "rebase, stopped twice") await next();
                settle("d.txt", "d");
                git(cwd, ["rebase", "--continue"], true, { GIT_EDITOR: "true" });
            }
            await snapshots.end();
            expect(git(cwd, ["status", "--short", "--branch"]).out.trim()).toBe("## main");
            const out: [ReturnType<typeof counts>, string | null][] = [];
            for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
                const session = await s.changes({ scope: "session" });
                out.push([counts(session), session.setAside ?? null]);
            }
            expect(out[1]).toEqual(out[0]!);
            return out[0]!;
        };
        const told: Record<string, unknown> = {};
        for (const how of ["merge, settled", "merge, given up", "rebase, settled", "rebase, given up", "rebase, stopped twice"] as How[]) {
            const [one, several] = [await play(how, false), await play(how, true)];
            expect([how, several]).toEqual([how, one]);
            told[how] = one[1];
        }
        expect(told).toEqual({ "merge, settled": "Excludes changes from a merge.", "merge, given up": null, "rebase, settled": "Excludes changes from a rebase.", "rebase, given up": null, "rebase, stopped twice": "Excludes changes from a rebase." });
    });

    test("115. a rebase that stops twice over three turns, the second time on the turn's own commit to a file the other branch changed too: once it's finished that commit is in the folder, and its line is counted once", async () => {
        const thirty = (n: string, at = 0, text = "") => Array.from({ length: 30 }, (_, i) => (i + 1 === at ? text : `${n}${i + 1}`)).join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "cli.py": thirty("c"), "k.txt": thirty("k") });
        git(cwd, ["switch", "-q", "-c", "pick2"]);
        write(cwd, "cli.py", thirty("c", 20, "c20 pick2"));
        git(cwd, ["commit", "-q", "-am", "Pick 2"]);
        git(cwd, ["switch", "-q", "-c", "two"]);
        write(cwd, "k.txt", thirty("k", 5, "k5 two"));
        git(cwd, ["commit", "-q", "-am", "Two"]);
        git(cwd, ["switch", "-q", "main"]);

        await snapshots.begin(1, "two commits on a new branch, then a rebase that stops on the first");
        git(cwd, ["switch", "-q", "-c", "topic"]);
        write(cwd, "cli.py", thirty("c", 20, "c20 own 1"));
        git(cwd, ["commit", "-q", "-am", "Own 1"]);
        write(cwd, "k.txt", thirty("k", 5, "k5 own 2"));
        git(cwd, ["commit", "-q", "-am", "Own 2"]);
        expect(git(cwd, ["rebase", "two"], false).code).not.toBe(0);
        await snapshots.end();
        await snapshots.begin(2, "settle it with the turn's line; it stops again on the second");
        git(cwd, ["checkout", "--theirs", "cli.py"]);
        git(cwd, ["add", "-A"]);
        expect(git(cwd, ["rebase", "--continue"], false, { GIT_EDITOR: "true" }).code).not.toBe(0);
        await snapshots.end();
        expect(git(cwd, ["status", "--short"]).out.trim()).toBe("UU k.txt");
        await snapshots.begin(3, "settle that one too, and go on");
        git(cwd, ["checkout", "--theirs", "k.txt"]);
        git(cwd, ["add", "-A"]);
        git(cwd, ["rebase", "--continue"], true, { GIT_EDITOR: "true" });
        await snapshots.end();
        expect(git(cwd, ["status", "--short", "--branch"]).out.trim()).toBe("## topic");
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const session = await s.changes({ scope: "session" });
            expect([counts(session), session.files.map((f) => f.pieces?.map((x) => x.label)), marks(session), session.notes ?? [], session.setAside]).toEqual([[["cli.py", 1, 1], ["k.txt", 1, 1]], [undefined, undefined], {}, [], "Excludes changes from a rebase."]);
        }
    });

    test("116. a merge that stops in one turn, is settled and staged in the next and committed (or given up) in a third: the file it stopped on is still told once over them", async () => {
        const thirty = (at: number, text: string) => Array.from({ length: 30 }, (_, i) => (i + 1 === at ? text : `r${i + 1}`)).join("\n") + "\n";
        const play = async (turns: 1 | 3, how: "commit" | "abort") => {
            const { cwd, snapshots } = setupRepo({ "r.txt": thirty(0, "") });
            git(cwd, ["switch", "-q", "-c", "side"]);
            write(cwd, "r.txt", thirty(5, "SIDE 5"));
            git(cwd, ["commit", "-q", "-am", "Side"]);
            git(cwd, ["switch", "-q", "main"]);
            let turn = 0;
            const next = async () => {
                if (turn && turns === 1) return;
                if (turn) await snapshots.end();
                await snapshots.begin(++turn, `turn ${turn}`);
            };
            await next();
            write(cwd, "r.txt", thirty(5, "TURN 5"));
            git(cwd, ["commit", "-q", "-am", "Turn 1"]);
            expect(git(cwd, ["merge", "side"], false).code).not.toBe(0);
            await next();
            write(cwd, "r.txt", thirty(5, "TURN 5\nSIDE 5"));
            git(cwd, ["add", "-A"]);
            await next();
            git(cwd, how === "commit" ? ["commit", "-q", "--no-edit"] : ["merge", "--abort"]);
            await snapshots.end();
            const out: [ReturnType<typeof counts>, string[], string | null][] = [];
            for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
                const session = await s.changes({ scope: "session" });
                out.push([counts(session), session.notes ?? [], session.setAside ?? null]);
            }
            expect(out[1]).toEqual(out[0]!);
            return out[0]!;
        };
        expect(await play(3, "commit")).toEqual([[["r.txt", 1, 0]], [], "Excludes changes from a merge."]);
        expect(await play(3, "commit")).toEqual(await play(1, "commit"));
        expect(await play(3, "abort")).toEqual([[["r.txt", 1, 1]], [], null]);
        expect(await play(3, "abort")).toEqual(await play(1, "abort"));
    });

    test("117. a turn asked for as the one before it ends, before that end is recorded: a merge or rebase the one before left stopped is still known to it", async () => {
        const thirty = (at: number, text: string) => Array.from({ length: 30 }, (_, i) => (i + 1 === at ? text : `r${i + 1}`)).join("\n") + "\n";
        const play = async (kind: "merge" | "rebase", waited: boolean) => {
            const { cwd, snapshots } = setupRepo({ "r.txt": thirty(0, "") });
            git(cwd, ["switch", "-q", "-c", "side"]);
            write(cwd, "r.txt", thirty(5, "SIDE 5"));
            git(cwd, ["commit", "-q", "-am", "Side"]);
            git(cwd, ["switch", "-q", "main"]);
            await snapshots.begin(1, "line 5 replaced, committed; it stops");
            write(cwd, "r.txt", thirty(5, "TURN 5"));
            git(cwd, ["commit", "-q", "-am", "Turn 1"]);
            expect(git(cwd, [kind, "side"], false).code).not.toBe(0);
            const ending = snapshots.end();
            if (waited) await ending;
            await snapshots.begin(2, "settle it with both lines");
            await ending;
            write(cwd, "r.txt", thirty(5, "TURN 5\nSIDE 5"));
            git(cwd, ["add", "-A"]);
            git(cwd, kind === "merge" ? ["commit", "-q", "--no-edit"] : ["rebase", "--continue"], true, { GIT_EDITOR: "true" });
            await snapshots.end();
            const out: [ReturnType<typeof counts>, string[], string | null][] = [];
            for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
                const session = await s.changes({ scope: "session" });
                out.push([counts(session), (session.notes ?? []).filter((n) => /unfinished/.test(n)), session.setAside ?? null]);
            }
            expect(out[1]).toEqual(out[0]!);
            return out[0]!;
        };
        for (const kind of ["merge", "rebase"] as const) {
            const asked = await play(kind, false);
            expect([kind, asked[0], asked[1]]).toEqual([kind, [["r.txt", 1, 0]], []]);
            expect([kind, asked]).toEqual([kind, await play(kind, true)]);
        }
    });

    test("118. a turn cut off before its end (its process died) is said once the session is opened again; the one that's running isn't", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "b.txt": "b1\n" });
        await snapshots.begin(1, "a line in a.txt");
        write(cwd, "a.txt", "a1\nturn 1\n");
        await snapshots.end();
        await snapshots.begin(2, "a line in b.txt, and no end");
        write(cwd, "b.txt", "b1\nturn 2\n");
        await snapshots.settled();
        const running = await snapshots.changes({ scope: "session" });
        expect([counts(running), running.notes ?? [], !!running.incomplete]).toEqual([[["a.txt", 1, 0]], [], false]);
        const again = await new TurnSnapshots(snapshots.dir, cwd).changes({ scope: "session" });
        expect([counts(again), again.notes ?? [], !!again.incomplete]).toEqual([[["a.txt", 1, 0]], ["Turn 2 has no complete snapshot: not listed."], true]);
    });

    test("119. a file made executable in a commit the turn left on a branch is marked while the folder's file isn't", async () => {
        const { cwd, snapshots } = setupRepo({ "run.sh": "echo 1\n", "b.txt": "b1\n" });
        await snapshots.begin(1, "chmod +x, committed on a branch, back to main");
        git(cwd, ["switch", "-q", "-c", "topic"]);
        chmodSync(join(cwd, "run.sh"), 0o755);
        git(cwd, ["commit", "-q", "-am", "Executable"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();
        const views = async () => [marks(await snapshots.changes({ scope: "turn", turnId: 1 })), marks(await snapshots.changes({ scope: "session" }))];
        expect(await views()).toEqual([{ "run.sh": "changed" }, { "run.sh": "changed" }]);
        git(cwd, ["switch", "-q", "topic"]);
        expect(await views()).toEqual([{}, {}]);
    });

    test("120. a file as a branch the session left work on has it, and without a line the session wrote in the folder since: marked in This session", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\n" });
        await snapshots.begin(1, "commit, branch off, commit again, come back");
        write(cwd, "a.txt", "a1\na2\nfirst\n");
        git(cwd, ["commit", "-q", "-am", "First"]);
        git(cwd, ["switch", "-q", "-c", "try"]);
        write(cwd, "a.txt", "a1\na2\nfirst\nsecond\n");
        git(cwd, ["commit", "-q", "-am", "Second, on try"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();
        await snapshots.begin(2, "a line more, committed on main");
        write(cwd, "a.txt", "a1\na2\nfirst\nthird\n");
        git(cwd, ["commit", "-q", "-am", "Third"]);
        await snapshots.end();
        // On `try` by hand: its file has the first two lines and not the third.
        git(cwd, ["switch", "-q", "try"]);
        const session = await snapshots.changes({ scope: "session", full: true });
        expect([counts(session), session.files[0]!.pieces?.map((x) => x.label), marks(session), marks(await snapshots.changes({ scope: "turn", turnId: 1 }))]).toEqual([[["a.txt", 3, 0]], ["Turn 1, on try", "Turns 1–2"], { "a.txt": "changed" }, {}]);
    });

    test("121. a file a turn made executable, then changed by hand, then by later turns that leave its lines as they were: This session still lists the change of mode", async () => {
        const thirty = (at: number, text: string) => Array.from({ length: 30 }, (_, i) => (i + 1 === at ? text : `s${i + 1}`)).join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "run.sh": thirty(0, ""), "b.txt": "b1\n" });
        await snapshots.begin(1, "chmod +x");
        chmodSync(join(cwd, "run.sh"), 0o755);
        await snapshots.end();
        write(cwd, "run.sh", thirty(3, "s3 by hand"));
        await snapshots.begin(2, "line 20 replaced");
        write(cwd, "run.sh", thirty(3, "s3 by hand").replace("s20\n", "s20 turn 2\n"));
        await snapshots.end();
        expect(counts(await snapshots.changes({ scope: "session" }))).toEqual([["run.sh", 1, 1]]);
        await snapshots.begin(3, "and put back");
        write(cwd, "run.sh", thirty(3, "s3 by hand"));
        await snapshots.end();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const session = await s.changes({ scope: "session" });
            expect(session.files.map((f) => [f.path, f.added, f.removed, f.note])).toEqual([["run.sh", 0, 0, "Mode changed 100644 → 100755"]]);
        }
    });

    test("122. a join Git couldn't answer in time isn't remembered as one that can't be made", async () => {
        const { snapshots } = setupRepo();
        const ten = (changed: Record<number, string>) => Array.from({ length: 10 }, (_, i) => changed[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";
        const made = new Map<string, Buffer>();
        const version = (text: string) => {
            const buf = Buffer.from(text), oid = blobId(buf, "sha1");
            made.set(oid, buf);
            return { mode: "100644", oid };
        };
        // The later version without the earlier turns' line 2 is the first with line 8 changed.
        const [old, now, other, want] = [version(ten({})), version(ten({ 2: "turn" })), version(ten({ 2: "turn", 8: "by hand" })), version(ten({ 8: "by hand" }))];
        const join = (deadline: number) => (snapshots as any).view.join(old, now, other, deadline, made);
        expect(await join(Date.now() - 1)).toBeUndefined();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, snapshots.cwd)]) expect(await (s as any).view.join(old, now, other, Date.now() + 30_000, made)).toEqual({ old: want });
    });

    test("123. GitHandles.shown redacts the branch a piece is labelled with", () => {
        const secret = "sk-test-piece-label-0123456789abcdef";
        registerSecret(secret);
        const info = { repo: true, scope: "turn" as const, turnId: 1, files: [{ path: "a.ts", status: "modified" as const, change: "modified" as const, added: 1, removed: 0, hunks: [], pieces: [{ label: `On ${secret}`, hunks: 1, added: 1, removed: 0 }] }], added: 1, removed: 0, tracked: true, bases: [], more: 0 };
        const shown = new GitHandles().shown(info, "/tmp/wt");
        expect(JSON.stringify(shown)).not.toContain(secret);
        expect(shown.files[0]!.pieces![0]!.label.startsWith("On ")).toBe(true);
    });

    test("124. the next turn ends a merge or rebase before the stopping turn's end is recorded: what was under way is as that turn's closing capture found it", async () => {
        const thirty = (at: number, text: string) => Array.from({ length: 30 }, (_, i) => (i + 1 === at ? text : `r${i + 1}`)).join("\n") + "\n";
        for (const kind of ["merge", "rebase"] as const) {
            const { cwd, snapshots } = setupRepo({ "r.txt": thirty(0, "") });
            git(cwd, ["switch", "-q", "-c", "side"]);
            write(cwd, "r.txt", thirty(5, "SIDE 5"));
            git(cwd, ["commit", "-q", "-am", "Side"]);
            git(cwd, ["switch", "-q", "main"]);
            await snapshots.begin(1, "line 5 replaced, committed; it stops");
            write(cwd, "r.txt", thirty(5, "TURN 5"));
            git(cwd, ["commit", "-q", "-am", "Turn 1"]);
            expect(git(cwd, [kind, "side"], false).code).not.toBe(0);
            const ending = snapshots.end();
            await snapshots.begin(2, "settle it with both lines");
            // Settled and ended at once, with the first turn's end not recorded yet.
            write(cwd, "r.txt", thirty(5, "TURN 5\nSIDE 5"));
            git(cwd, ["add", "-A"]);
            git(cwd, kind === "merge" ? ["commit", "-q", "--no-edit"] : ["rebase", "--continue"], true, { GIT_EDITOR: "true" });
            await ending;
            await snapshots.end();
            for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
                const [one, session] = [await s.changes({ scope: "turn", turnId: 1 }), await s.changes({ scope: "session" })];
                expect([kind, counts(one), (one.notes ?? []).filter((n) => /conflict|unfinished/.test(n)), counts(session), (session.notes ?? []).filter((n) => /conflict|unfinished/.test(n))]).toEqual([kind, [["r.txt", 1, 1]], ["r.txt was left in conflict."], [["r.txt", 1, 0]], []]);
            }
        }
    });

    test("125. a rewind while a turn's end is being recorded takes that turn away too", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "b.txt": "b1\n" });
        await snapshots.begin(1, "a line");
        write(cwd, "a.txt", "a1\nturn 1\n");
        const ending = snapshots.end();
        await snapshots.begin(2, "another");
        snapshots.rewound(1);
        await ending;
        await snapshots.settled();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) expect(s.shown().map((t) => t.id)).toEqual([]);
    });

    test("126. a link the session left on a branch and made again in the folder, which has it: not marked", async () => {
        const { cwd, snapshots } = setupRepo({ "l.txt": "l1\n", "t.txt": "t1\n" });
        const link = () => {
            rmSync(join(cwd, "l.txt"));
            symlinkSync("t.txt", join(cwd, "l.txt"));
        };
        await snapshots.begin(1, "a link in the file's place, committed on a branch, back to main");
        git(cwd, ["switch", "-q", "-c", "x"]);
        link();
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Link"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();
        write(cwd, "l.txt", "l1\nby hand\n");
        await snapshots.begin(2, "the link again, in the folder");
        link();
        await snapshots.end();
        const session = await snapshots.changes({ scope: "session", full: true });
        expect([session.files.map((f) => [f.path, f.pieces?.length]), marks(session), marks(await snapshots.changes({ scope: "turn", turnId: 1 }))]).toEqual([[["l.txt", 2]], {}, {}]);
    });

    test("127. a view made while Git couldn't say whether two turns' changes join is made again the next time", async () => {
        const thirty = (changed: Record<number, string>) => Array.from({ length: 30 }, (_, i) => changed[i + 1] ?? `f${i + 1}`).join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "f.txt": thirty({}) });
        await snapshots.begin(1, "line 3");
        write(cwd, "f.txt", thirty({ 3: "turn 1" }));
        await snapshots.end();
        write(cwd, "f.txt", thirty({ 3: "turn 1", 15: "by hand" }));
        await snapshots.begin(2, "line 27");
        write(cwd, "f.txt", thirty({ 3: "turn 1", 15: "by hand", 27: "turn 2" }));
        await snapshots.end();
        const asked = (snapshots as any).view.mergeFile;
        (snapshots as any).view.mergeFile = async () => undefined;
        const apart = await snapshots.changes({ scope: "session" });
        (snapshots as any).view.mergeFile = asked;
        const joined = await snapshots.changes({ scope: "session" });
        expect([apart.files[0]!.pieces?.length, joined.files[0]!.pieces?.length, counts(joined)]).toEqual([2, undefined, [["f.txt", 2, 2]]]);
    });

    test("128. a prompt taken while a turn runs, whose CLI ends the merge or rebase while the turn before is still being recorded: what was under way as it began is read before that", async () => {
        const thirty = (at: number, text: string) => Array.from({ length: 30 }, (_, i) => (i + 1 === at ? text : `r${i + 1}`)).join("\n") + "\n";
        for (const kind of ["merge", "rebase"] as const) {
            const { cwd, snapshots } = setupRepo({ "r.txt": thirty(0, "") });
            git(cwd, ["switch", "-q", "-c", "side"]);
            write(cwd, "r.txt", thirty(5, "SIDE 5"));
            git(cwd, ["commit", "-q", "-am", "Side"]);
            git(cwd, ["switch", "-q", "main"]);
            await snapshots.begin(1, "line 5 replaced, committed; it stops");
            write(cwd, "r.txt", thirty(5, "TURN 5"));
            git(cwd, ["commit", "-q", "-am", "Turn 1"]);
            expect(git(cwd, [kind, "side"], false).code).not.toBe(0);
            // The next prompt goes to the CLI as its start is captured; the CLI settles it as the first turn's record is written.
            const start = await snapshots.prepare();
            const record = (snapshots as any).recordEnd.bind(snapshots);
            (snapshots as any).recordEnd = async (turn: unknown) => {
                await record(turn);
                (snapshots as any).recordEnd = record;
                write(cwd, "r.txt", thirty(5, "TURN 5\nSIDE 5"));
                git(cwd, ["add", "-A"]);
                git(cwd, kind === "merge" ? ["commit", "-q", "--no-edit"] : ["rebase", "--continue"], true, { GIT_EDITOR: "true" });
            };
            await snapshots.beginWith(2, "settle it with both lines", start);
            await snapshots.end();
            for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
                const session = await s.changes({ scope: "session" });
                expect([kind, counts(session), (session.notes ?? []).filter((n) => /unfinished/.test(n))]).toEqual([kind, [["r.txt", 1, 0]], []]);
            }
        }
    });

    test("129. a commit left on one branch, amended on a second, with a third made on the amendment: the line is said once for the two, on the upper, whichever second the amendment was made in", async () => {
        const twelve = (changed: Record<number, string>) => Array.from({ length: 12 }, (_, i) => changed[i + 1] ?? `a${i + 1}`).join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "a.txt": twelve({}), "b.txt": "b1\n" });
        // (The branch it's rebased onto changes the file too: the folder's change to it isn't the very one the branches have.)
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "a.txt", twelve({ 11: "a11 up" }));
        git(cwd, ["commit", "-q", "-am", "Up"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(1, "a commit on main, amended on one, another on top on two, back to one and rebased");
        write(cwd, "a.txt", twelve({ 3: "a3\nturn 1" }));
        git(cwd, ["commit", "-q", "-am", "Turn 1"]);
        const first = git(cwd, ["rev-parse", "HEAD"]).out.trim();
        git(cwd, ["switch", "-q", "-c", "one"]);
        // (A commit of its own, as an amendment made a second later is.)
        git(cwd, ["commit", "-q", "--amend", "--no-edit", "--allow-empty"], true, { GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z" });
        expect(git(cwd, ["rev-parse", "HEAD"]).out.trim()).not.toBe(first);
        git(cwd, ["switch", "-q", "-c", "two"]);
        write(cwd, "b.txt", "b1\nturn 1\n");
        git(cwd, ["commit", "-q", "-am", "Turn 1, more"]);
        git(cwd, ["switch", "-q", "one"]);
        git(cwd, ["rebase", "-q", "up"]);
        await snapshots.end();
        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect([counts(turn), turn.files.map((f) => f.pieces?.map((x) => x.label)), marks(turn)]).toEqual([[["a.txt", 2, 0], ["b.txt", 1, 0]], [["On two", "In the folder"], ["On two"]], { "b.txt": "changed" }]);
    });

    test("130. a line uncommitted before the turn, taken out by its commit, then a commit on a branch made elsewhere and back: the removal is in the folder, the line on the branch", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\na3\n", "b.txt": "b1\n" });
        git(cwd, ["branch", "other"]);
        write(cwd, "a.txt", "a1\na2\nby hand\na3\n");
        await snapshots.begin(1, "take the line out, commit, a commit on a branch off other, back");
        write(cwd, "a.txt", "a1\na2\na3\n");
        write(cwd, "b.txt", "b1\nt\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "t"]);
        git(cwd, ["switch", "-q", "other"]);
        git(cwd, ["switch", "-q", "-c", "second"]);
        write(cwd, "a.txt", "a1\na2\na3\nsecond\n");
        git(cwd, ["commit", "-q", "-am", "Second"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.end();
        // Its commit on main would have held the person's line had it written nothing: the folder is without it.
        const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 1], ["b.txt", 1, 0]], added: 2, removed: 1 });
        expect(turnFull.files[0]!.pieces).toEqual([{ label: "On second", hunks: 1, added: 1, removed: 0 }, { label: "In the folder", hunks: 1, added: 0, removed: 1 }]);
        expect(sessionFull.files[0]!.pieces?.map((x) => [x.label, x.added, x.removed])).toEqual([["Turn 1, on second", 1, 0], ["Turn 1", 0, 1]]);
        expect([marks(turnFull), marks(sessionFull)]).toEqual([{ "a.txt": "changed" }, { "a.txt": "changed" }]);
    });

    test("131. the same, with the folder's branch ahead of the one the branch is made from, and the folder left there: the removal is on the folder's branch, the line on the new one, in This session too", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\na3\n", "b.txt": "b1\n" });
        git(cwd, ["branch", "other"]);
        write(cwd, "a.txt", "main\na1\na2\na3\n");
        git(cwd, ["commit", "-q", "-am", "Ahead"]);
        write(cwd, "a.txt", "main\na1\na2\nby hand\na3\n");
        await snapshots.begin(1, "take the line out, commit, a commit on a branch off other, stay on other");
        write(cwd, "a.txt", "main\na1\na2\na3\n");
        write(cwd, "b.txt", "b1\nt\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "t"]);
        git(cwd, ["switch", "-q", "other"]);
        git(cwd, ["switch", "-q", "-c", "second"]);
        write(cwd, "a.txt", "a1\na2\na3\nsecond\n");
        git(cwd, ["commit", "-q", "-am", "Second"]);
        git(cwd, ["switch", "-q", "other"]);
        await snapshots.end();
        // Not one piece on `second` with both: the line was never there to be taken out.
        const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["a.txt", 1, 1], ["b.txt", 1, 0]], added: 2, removed: 1, setAside: "Excludes changes from 2 branch switches." });
        expect(turnFull.files[0]!.pieces).toEqual([{ label: "On main", hunks: 1, added: 0, removed: 1 }, { label: "On second", hunks: 1, added: 1, removed: 0 }]);
        // This session too: a turn's own two are apart by where they are, not drawn as one on the later branch.
        expect(sessionFull.files[0]!.pieces?.map((x) => [x.label, x.added, x.removed])).toEqual([["Turn 1, on main", 0, 1], ["Turn 1, on second", 1, 0]]);
        expect(turnFull.files[1]!.pieces?.map((x) => x.label)).toEqual(["On main"]);
    });

    test("132. a line uncommitted before the turn and taken out by it, in shapes around 130's: where the removal is, and how many pieces", async () => {
        type Shape = { commit?: boolean; away?: "back" | "branch" | "stay"; files: [string, number, number][]; pieces: (string[] | undefined)[]; setAside?: string };
        const shapes: Record<string, Shape> = {
            // Not committed before leaving: the commit on `second` would have taken the line had the turn written nothing (as 52).
            "not committed, a branch off other": { away: "branch", files: [["a.txt", 1, 1], ["b.txt", 1, 0]], pieces: [["On second"], ["On second"]], setAside: "Excludes changes from a branch switch." },
            "taken out only": { files: [["a.txt", 0, 1]], pieces: [undefined] },
            "with a commit of another file": { commit: true, files: [["a.txt", 0, 1], ["b.txt", 1, 0]], pieces: [undefined, undefined] },
            "with a switch away and back": { commit: true, away: "back", files: [["a.txt", 0, 1], ["b.txt", 1, 0]], pieces: [undefined, undefined] },
            "with a branch made, committed on and stayed on": { commit: true, away: "stay", files: [["a.txt", 1, 1], ["b.txt", 1, 0]], pieces: [undefined, undefined] },
        };
        for (const [name, shape] of Object.entries(shapes)) {
            const { cwd, snapshots } = setupRepo({ "a.txt": "a1\na2\na3\n", "b.txt": "b1\n" });
            git(cwd, ["branch", "other"]);
            write(cwd, "a.txt", "a1\na2\nby hand\na3\n");
            await snapshots.begin(1, name);
            write(cwd, "a.txt", "a1\na2\na3\n");
            if (shape.files.length > 1) write(cwd, "b.txt", "b1\nt\n");
            if (shape.commit) {
                git(cwd, ["add", "-A"]);
                git(cwd, ["commit", "-q", "-m", "t"]);
            }
            if (shape.away === "back") {
                git(cwd, ["switch", "-q", "other"]);
                git(cwd, ["switch", "-q", "main"]);
            } else if (shape.away) {
                if (shape.away === "branch") git(cwd, ["switch", "-q", "other"]);
                git(cwd, ["switch", "-q", "-c", "second"]);
                write(cwd, "a.txt", "a1\na2\na3\nsecond\n");
                git(cwd, ["add", "-A"]);
                git(cwd, ["commit", "-q", "-m", "Second"]);
                if (shape.away === "branch") git(cwd, ["switch", "-q", "main"]);
            }
            await snapshots.end();
            const added = shape.files.reduce((n, f) => n + f[1], 0), removed = shape.files.reduce((n, f) => n + f[2], 0);
            const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: shape.files, added, removed, ...(shape.setAside ? { setAside: shape.setAside } : {}) });
            expect([name, turnFull.files.map((f) => f.pieces?.map((x) => x.label))]).toEqual([name, shape.pieces]);
            expect([name, sessionFull.files.map((f) => f.pieces?.length ?? 1)]).toEqual([name, shape.pieces.map((x) => x?.length ?? 1)]);
        }
    });

    // A file Git left in conflict is told, at either end of a turn, as the commit HEAD was on has it: Git's block is no turn's work.
    const conflictNotes = (v: { notes?: string[] }) => (v.notes ?? []).filter((n) => /conflict|unfinished/.test(n));
    const mergeStopped = async () => {
        const ten = (five: string[]) => ["r1", "r2", "r3", "r4", ...five, "r6", "r7", "r8", "r9", "r10"].join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "r.txt": ten(["line 5"]), "o.txt": "o1\n" });
        git(cwd, ["switch", "-q", "-c", "side"]);
        write(cwd, "r.txt", ten(["SIDE 5"]));
        git(cwd, ["commit", "-q", "-am", "Side"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(1, "line 5 replaced, committed; a merge that stops");
        write(cwd, "r.txt", ten(["TURN 5"]));
        git(cwd, ["commit", "-q", "-am", "Turn 1"]);
        expect(git(cwd, ["merge", "side"], false).code).not.toBe(0);
        await snapshots.end();
        return { cwd, snapshots, ten };
    };
    const rebaseStopped = async (quit: boolean) => {
        const thirty = (n: string, at: number, text: string) => Array.from({ length: 30 }, (_, i) => (i + 1 === at ? text : `${n}${i + 1}`)).join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "b.txt": thirty("b", 0, ""), "d.txt": thirty("d", 0, ""), "o.txt": "o1\n" });
        git(cwd, ["switch", "-q", "-c", "pick2"]);
        write(cwd, "b.txt", thirty("b", 20, "b20 pick2"));
        git(cwd, ["commit", "-q", "-am", "Pick 2"]);
        git(cwd, ["switch", "-q", "main"]);
        await snapshots.begin(1, "two commits on a new branch, then a rebase that stops on the first");
        git(cwd, ["switch", "-q", "-c", "topic"]);
        write(cwd, "b.txt", thirty("b", 20, "b20 own 1"));
        git(cwd, ["commit", "-q", "-am", "Own 1"]);
        write(cwd, "d.txt", thirty("d", 3, "d3 own 2"));
        git(cwd, ["commit", "-q", "-am", "Own 2"]);
        expect(git(cwd, ["rebase", "pick2"], false).code).not.toBe(0);
        if (quit) git(cwd, ["rebase", "--quit"]);
        await snapshots.end();
        return { cwd, snapshots };
    };
    const pieces = (v: { files: { pieces?: { label: string }[] }[] }) => v.files.map((f) => f.pieces?.map((p) => p.label));

    test("133. a conflict a turn leaves, a second turn edits without settling, and a third settles: the second isn't told Git's block, and the third is told its line from the file as the commit had it", async () => {
        const { cwd, snapshots, ten } = await mergeStopped();
        await snapshots.begin(2, "a word changed inside the block, and a line elsewhere");
        write(cwd, "r.txt", readFileSync(join(cwd, "r.txt"), "utf8").replace("SIDE 5", "SIDE 5 edited"));
        write(cwd, "o.txt", "o1\nturn 2\n");
        await snapshots.end();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const [one, two, session] = [await s.changes({ scope: "turn", turnId: 1 }), await s.changes({ scope: "turn", turnId: 2 }), await s.changes({ scope: "session" })];
            expect([counts(one), conflictNotes(one), counts(two), conflictNotes(two)]).toEqual([[["r.txt", 1, 1]], ["r.txt was left in conflict."], [["o.txt", 1, 0]], []]);
            // The folder's file isn't as the session left it (Git's block is in it), and the conflict is one still.
            expect([counts(session), marks(session), conflictNotes(session)]).toEqual([[["o.txt", 1, 0], ["r.txt", 1, 1]], { "r.txt": "changed" }, ["r.txt was left in conflict."]]);
        }
        await snapshots.begin(3, "settle it with both lines, and commit");
        write(cwd, "r.txt", ten(["TURN 5", "SIDE 5 edited"]));
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "--no-edit"]);
        await snapshots.end();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const [three, session] = [await s.changes({ scope: "turn", turnId: 3 }), await s.changes({ scope: "session" })];
            expect([counts(three), conflictNotes(three)]).toEqual([[["r.txt", 1, 0]], []]);
            expect([counts(session), marks(session), conflictNotes(session)]).toEqual([[["o.txt", 1, 0], ["r.txt", 2, 1]], {}, []]);
        }
    });

    test("134. a conflict a turn leaves, settled by hand before the next turn: that turn isn't told the settling, and the session no longer says so", async () => {
        const { cwd, snapshots, ten } = await mergeStopped();
        write(cwd, "r.txt", ten(["TURN 5", "BY HAND"]));
        git(cwd, ["add", "-A"]);
        await snapshots.begin(2, "a line elsewhere");
        write(cwd, "o.txt", "o1\nturn 2\n");
        await snapshots.end();
        await snapshots.begin(3, "commit the merge");
        git(cwd, ["commit", "-q", "--no-edit"]);
        await snapshots.end();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const [two, three, session] = [await s.changes({ scope: "turn", turnId: 2 }), await s.changes({ scope: "turn", turnId: 3 }), await s.changes({ scope: "session" })];
            expect([counts(two), counts(three)]).toEqual([[["o.txt", 1, 0]], []]);
            expect([counts(session), marks(session), conflictNotes(session)]).toEqual([[["o.txt", 1, 0], ["r.txt", 1, 1]], { "r.txt": "changed" }, []]);
        }
    });

    test("135. a rebase the turn begins, which stops on a conflict, and quits: its commits are listed as on their branch, Git's block isn't counted, and the card says the file was left in conflict", async () => {
        const { cwd, snapshots } = await rebaseStopped(true);
        expect(git(cwd, ["status", "--short", "--branch"]).out.trim().split("\n")).toEqual(["## HEAD (no branch)", "UU b.txt"]);
        await snapshots.begin(2, "a line elsewhere");
        write(cwd, "o.txt", "o1\nturn 2\n");
        await snapshots.end();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const [one, two, session] = [await s.changes({ scope: "turn", turnId: 1 }), await s.changes({ scope: "turn", turnId: 2 }), await s.changes({ scope: "session" })];
            // (b.txt isn't marked: the folder's file has the turn's line, in the block.)
            expect([counts(one), pieces(one), marks(one), one.notes ?? []]).toEqual([[["b.txt", 1, 1], ["d.txt", 1, 1]], [["On topic"], ["On topic"]], { "d.txt": "changed" }, ["b.txt was left in conflict.", "May include changes from an unfinished rebase."]]);
            expect([counts(two), two.notes ?? []]).toEqual([[["o.txt", 1, 0]], []]);
            expect([counts(session), conflictNotes(session)]).toEqual([[["b.txt", 1, 1], ["d.txt", 1, 1], ["o.txt", 1, 0]], ["b.txt was left in conflict.", "May include changes from an unfinished rebase."]]);
        }
    });

    test("136. a merge or rebase one turn leaves stopped and a later one quits: that turn is told nothing of it, and the session's account stays the first turn's", async () => {
        for (const kind of ["merge", "rebase"] as const) {
            const { cwd, snapshots } = kind === "merge" ? await mergeStopped() : await rebaseStopped(false);
            const file = kind === "merge" ? "r.txt" : "b.txt";
            const before = counts(await snapshots.changes({ scope: "session" }));
            await snapshots.begin(2, `git ${kind} --quit, and a line elsewhere`);
            git(cwd, [kind, "--quit"]);
            write(cwd, "o.txt", "o1\nturn 2\n");
            await snapshots.end();
            expect(git(cwd, ["status", "--short"]).out).toContain(`UU ${file}`);
            await snapshots.begin(3, "another line");
            write(cwd, "o.txt", "o1\nturn 2\nturn 3\n");
            await snapshots.end();
            for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
                const [two, three, session] = [await s.changes({ scope: "turn", turnId: 2 }), await s.changes({ scope: "turn", turnId: 3 }), await s.changes({ scope: "session" })];
                expect([kind, counts(two), two.notes ?? [], counts(three), three.notes ?? []]).toEqual([kind, [["o.txt", 1, 0]], [], [["o.txt", 1, 0]], []]);
                expect([kind, counts(session), conflictNotes(session)]).toEqual([kind, [...before, ["o.txt", 2, 0]].sort(), [`${file} was left in conflict.`]]);
            }
        }
    });

    test("137. a merge left stopped that a later turn quits, with a file Git merged by itself: that file is no turn's", async () => {
        const ten = (five: string) => ["r1", "r2", "r3", "r4", five, "r6", "r7", "r8", "r9", "r10"].join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "r.txt": ten("line 5"), "o.txt": "o1\n" });
        git(cwd, ["switch", "-q", "-c", "side"]);
        write(cwd, "r.txt", ten("SIDE 5"));
        write(cwd, "side.txt", "s1\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Side"]);
        git(cwd, ["switch", "-q", "main"]);
        write(cwd, "r.txt", ten("MAIN 5"));
        git(cwd, ["commit", "-q", "-am", "Main"]);
        await snapshots.begin(1, "a merge that stops");
        expect(git(cwd, ["merge", "side"], false).code).not.toBe(0);
        await snapshots.end();
        await snapshots.begin(2, "git merge --quit");
        git(cwd, ["merge", "--quit"]);
        await snapshots.end();
        expect(git(cwd, ["status", "--short"]).out).toBe("UU r.txt\nA  side.txt\n");
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const [two, session] = [await s.changes({ scope: "turn", turnId: 2 }), await s.changes({ scope: "session" })];
            expect([counts(two), two.notes ?? [], counts(session), conflictNotes(session)]).toEqual([[], [], [], ["r.txt was left in conflict."]]);
        }
    });

    test("138. a rebase that stops, and stops again on the same file in the turn that settled the first: that turn is told its settling, and that the file was left in conflict", async () => {
        const ten = (five: string) => ["r1", "r2", "r3", "r4", five, "r6", "r7", "r8", "r9", "r10"].join("\n") + "\n";
        const { cwd, snapshots } = setupRepo({ "f.txt": ten("base"), "q.txt": "q1\n" });
        git(cwd, ["switch", "-q", "-c", "topic"]);
        for (const [file, body] of [["f.txt", ten("first")], ["q.txt", "q1\nq2\n"], ["f.txt", ten("second")]] as const) {
            write(cwd, file, body);
            git(cwd, ["commit", "-q", "-am", "Topic"]);
        }
        git(cwd, ["switch", "-q", "-c", "upstream", "main"]);
        write(cwd, "f.txt", ten("theirs"));
        git(cwd, ["commit", "-q", "-am", "Upstream"]);
        git(cwd, ["switch", "-q", "topic"]);
        await snapshots.begin(1, "a rebase that stops");
        expect(git(cwd, ["rebase", "upstream"], false).code).not.toBe(0);
        await snapshots.end();
        await snapshots.begin(2, "settle it and go on: it stops again");
        write(cwd, "f.txt", ten("settled"));
        git(cwd, ["add", "f.txt"]);
        expect(git(cwd, ["-c", "core.editor=true", "rebase", "--continue"], false).code).not.toBe(0);
        await snapshots.end();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
            const [one, two, session] = [await s.changes({ scope: "turn", turnId: 1 }), await s.changes({ scope: "turn", turnId: 2 }), await s.changes({ scope: "session" })];
            expect([counts(one), counts(two), two.notes ?? [], counts(session), conflictNotes(session)]).toEqual([[], [["f.txt", 1, 1]], ["f.txt was left in conflict."], [["f.txt", 1, 1]], ["f.txt was left in conflict."]]);
        }
    });

    test("139. a file left in conflict and settled by hand as the folder had it, before the next turn: that turn isn't told the file", async () => {
        const { cwd, snapshots } = setupRepo({ "f.txt": "f1\n", "o.txt": "o1\n" });
        git(cwd, ["switch", "-q", "-c", "side"]);
        write(cwd, "f.txt", "f1 side\n");
        git(cwd, ["commit", "-q", "-am", "Side"]);
        git(cwd, ["switch", "-q", "main"]);
        git(cwd, ["rm", "-q", "f.txt"]);
        git(cwd, ["commit", "-q", "-m", "Main removes it"]);
        await snapshots.begin(1, "a merge that stops");
        expect(git(cwd, ["merge", "side"], false).code).not.toBe(0);
        await snapshots.end();
        // (Removed on one side, changed on the other: Git leaves the changed file, and it is kept as it is.)
        git(cwd, ["add", "f.txt"]);
        git(cwd, ["commit", "-q", "--no-edit"]);
        await snapshots.begin(2, "a line elsewhere");
        write(cwd, "o.txt", "o1\nturn 2\n");
        await snapshots.end();
        for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) expect([counts(await s.changes({ scope: "turn", turnId: 2 })), counts(await s.changes({ scope: "session" }))]).toEqual([[["o.txt", 1, 0]], [["o.txt", 1, 0]]]);
    });

    test("140. a rebase that stops on the turn's own commit: a line that was uncommitted as the turn began isn't the turn's, nor is a change a commit on top took out again", async () => {
        const ten = (two: string, nine: string) => ["r1", two, "r3", "r4", "r5", "r6", "r7", "r8", nine, "r10"].join("\n") + "\n";
        for (const kind of ["by hand", "by hand, after another commit", "taken out", "by hand, taken out"] as const) {
            const { cwd, snapshots } = setupRepo({ "f.txt": ten("r2", "r9"), "o.txt": "o1\n" });
            git(cwd, ["switch", "-q", "-c", "upstream"]);
            write(cwd, "f.txt", ten("r2", "theirs 9"));
            git(cwd, ["commit", "-q", "-am", "Upstream"]);
            git(cwd, ["switch", "-q", "-c", "topic", "main"]);
            const hand = kind.startsWith("by hand") ? "by hand" : "r2";
            write(cwd, "f.txt", ten(hand, "r9"));
            await snapshots.begin(1, "line 9, committed; a rebase that stops");
            if (kind === "by hand, after another commit") {
                write(cwd, "o.txt", "o1\nturn 1\n");
                git(cwd, ["commit", "-q", "-m", "Another", "--", "o.txt"]);
            }
            write(cwd, "f.txt", ten(hand, "mine 9"));
            git(cwd, ["commit", "-q", "-am", "Own"]);
            if (kind.endsWith("taken out")) {
                write(cwd, "f.txt", ten("r2", "r9"));
                git(cwd, ["commit", "-q", "-am", "Back"]);
            }
            expect(git(cwd, ["rebase", "upstream"], false).code).not.toBe(0);
            await snapshots.end();
            for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
                const one = await s.changes({ scope: "turn", turnId: 1 });
                // (Taken out with the line that was there by hand: that line's removal is the turn's.)
                const f = kind === "taken out" ? [] : [["f.txt", 1, 1]];
                expect([kind, counts(one).filter(([p]) => p === "f.txt"), conflictNotes(one)]).toEqual([kind, f, ["f.txt was left in conflict."]]);
                if (f.length) expect([kind, one.files.find((x) => x.path === "f.txt")!.pieces?.map((x) => x.label)]).toEqual([kind, ["On topic"]]);
            }
        }
    });

    test("141. a file left in conflict, a turn cut short, and a restart: the turn that settles it is still told from the file as the commit had it", async () => {
        const { cwd, snapshots } = await mergeStopped();
        await snapshots.begin(2, "cut short");
        const again = new TurnSnapshots(snapshots.dir, cwd);
        await again.begin(3, "keep the turn's side, and commit");
        git(cwd, ["checkout", "--ours", "--", "r.txt"]);
        git(cwd, ["add", "r.txt"]);
        git(cwd, ["commit", "-q", "--no-edit"]);
        await again.end();
        expect([counts(await again.changes({ scope: "turn", turnId: 3 })), counts(await again.changes({ scope: "session" }))]).toEqual([[], [["r.txt", 1, 1]]]);
    });

    test("142. a rebase that makes a commit again as one made earlier in the same second, and so fast-forwards past the next: a line uncommitted as the turn began, in its commit, isn't the turn's", async () => {
        // (Git then writes `rebase: fast-forward`, with no parentheses, between the rebase's picks.)
        const when = { GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "b.txt": "b1\n", "p.txt": "p1\n", "q.txt": "q1\n", "u.txt": "u1\n" });
        git(cwd, ["switch", "-q", "-c", "up"]);
        write(cwd, "u.txt", "u1\nu2\n");
        git(cwd, ["commit", "-q", "-am", "Up"]);
        git(cwd, ["switch", "-q", "-c", "other", "main"]);
        write(cwd, "p.txt", "p1\np2\n");
        git(cwd, ["commit", "-q", "-am", "On other"]);
        git(cwd, ["switch", "-q", "-c", "feat"]);
        write(cwd, "q.txt", "q1\nq2\n");
        git(cwd, ["commit", "-q", "-am", "On feat"]);
        // By hand: the branch moved onto up, which makes "On other" again on it.
        git(cwd, ["rebase", "-q", "up"], true, when);
        git(cwd, ["switch", "-q", "other"]);
        write(cwd, "a.txt", "a1\nby hand\n");
        await snapshots.begin(1, "merge feat, a line, commit all, rebase onto up");
        git(cwd, ["merge", "-q", "--no-edit", "feat"]);
        write(cwd, "b.txt", "b1\nturn\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Turn"]);
        git(cwd, ["rebase", "-q", "up"], true, when);
        await snapshots.end();
        expect(git(cwd, ["reflog", "-3", "--format=%gs"]).out.split("\n")).toContain("rebase: fast-forward");
        expect([counts(await snapshots.changes({ scope: "turn", turnId: 1 })), counts(await snapshots.changes({ scope: "session" }))]).toEqual([[["b.txt", 1, 0]], [["b.txt", 1, 0]]]);
    });

    test("143. `rebase -i` that keeps the person's commit and rewords the turn's, which took a line uncommitted as the turn began: that line isn't the turn's", async () => {
        const { cwd, snapshots } = setupRepo({ "a.txt": "a1\n", "b.txt": "b1\n", "p.txt": "p1\n" });
        write(cwd, "p.txt", "p1\np2\n");
        git(cwd, ["commit", "-q", "-am", "By hand"]);
        write(cwd, "a.txt", "a1\nby hand\n");
        await snapshots.begin(1, "commit all, then reword it");
        write(cwd, "b.txt", "b1\nturn\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Turn"]);
        git(cwd, ["rebase", "-q", "-i", "HEAD~2"], true, { GIT_SEQUENCE_EDITOR: "sed -i.bak '2s/^pick/reword/'", GIT_EDITOR: "sed -i.bak 's/^Turn$/Turn, reworded/'" });
        await snapshots.end();
        expect(git(cwd, ["reflog", "-4", "--format=%gs"]).out.split("\n")).toContain("rebase: fast-forward");
        expect([counts(await snapshots.changes({ scope: "turn", turnId: 1 })), counts(await snapshots.changes({ scope: "session" }))]).toEqual([[["b.txt", 1, 0]], [["b.txt", 1, 0]]]);
    });

    // What a sub-agent of the session's own wrote after its turn ended is the session's work: the next turn begins
    // where that one ended, so its card and This session have it.
    test("144. a sub-agent still running as its turn ends writes a file and commits another before the next turn: both are on that turn's card and in the session; with none running, they're no turn's", async () => {
        for (const running of [true, false]) {
            const { cwd, snapshots } = setupRepo();
            let asked: number | undefined;
            snapshots.backgroundSince = (since) => ((asked = since), running);
            await snapshots.begin(1, "start a sub-agent");
            write(cwd, "b.txt", "b1\nb2\nturn 1\n");
            await snapshots.end();
            const ended = snapshots.list()[0]!.endedAt;
            write(cwd, "a.txt", "line 1\nline 2\nline 3\nlate\n");
            write(cwd, "new.txt", "n1\n");
            git(cwd, ["add", "new.txt"]);
            git(cwd, ["commit", "-q", "-m", "Late", "--", "new.txt"]);
            await snapshots.begin(2, "its report");
            write(cwd, "b.txt", "b1\nb2\nturn 1\nturn 2\n");
            await snapshots.end();
            expect(asked).toBe(ended);
            for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
                const [one, two, session] = [await s.changes({ scope: "turn", turnId: 1 }), await s.changes({ scope: "turn", turnId: 2 }), await s.changes({ scope: "session" })];
                expect([running, counts(one), counts(two), two.notes ?? []]).toEqual([running, [["b.txt", 1, 0]], running ? [["a.txt", 1, 0], ["b.txt", 1, 0], ["new.txt", 1, 0]] : [["b.txt", 1, 0]], []]);
                expect([running, counts(session), marks(session)]).toEqual([running, running ? [["a.txt", 1, 0], ["b.txt", 2, 0], ["new.txt", 1, 0]] : [["b.txt", 2, 0]], {}]);
            }
        }
    });

    test("145. a prompt taken while a turn runs, with a sub-agent running: the turn before ends where this one begins, as ever", async () => {
        const { cwd, snapshots } = setupRepo();
        snapshots.backgroundSince = () => true;
        await snapshots.begin(1, "start a sub-agent");
        write(cwd, "a.txt", "line 1\nline 2\nline 3\nturn 1\n");
        await snapshots.begin(2, "steered in");
        write(cwd, "b.txt", "b1\nb2\nturn 2\n");
        await snapshots.end();
        expect([counts(await snapshots.changes({ scope: "turn", turnId: 1 })), counts(await snapshots.changes({ scope: "turn", turnId: 2 }))]).toEqual([[["a.txt", 1, 0]], [["b.txt", 1, 0]]]);
    });

    test("146. a sub-agent running after a turn that was rewound: the next turn begins from the folder as it is", async () => {
        const { cwd, snapshots } = setupRepo();
        snapshots.backgroundSince = () => true;
        await snapshots.begin(1, "start a sub-agent");
        write(cwd, "a.txt", "line 1\nline 2\nline 3\nturn 1\n");
        await snapshots.end();
        snapshots.rewound(1);
        write(cwd, "a.txt", "line 1\nline 2\nline 3\n");
        write(cwd, "b.txt", "b1\nb2\nbetween\n");
        await snapshots.begin(2, "again");
        write(cwd, "a.txt", "line 1\nline 2\nline 3\nturn 2\n");
        await snapshots.end();
        expect(counts(await snapshots.changes({ scope: "turn", turnId: 2 }))).toEqual([["a.txt", 1, 0]]);
    });

    test("147. a conflict a turn leaves with a sub-agent running, which settles it or gives it up before the next turn: that turn is told the settling from the file as the commit had it, never Git's block", async () => {
        for (const how of ["settled", "given up"] as const) {
            const { cwd, snapshots, ten } = await mergeStopped();
            snapshots.backgroundSince = () => true;
            if (how === "settled") {
                write(cwd, "r.txt", ten(["TURN 5", "SIDE 5"]));
                git(cwd, ["add", "-A"]);
                git(cwd, ["commit", "-q", "--no-edit"]);
            } else git(cwd, ["merge", "--abort"]);
            await snapshots.begin(2, "its report");
            await snapshots.end();
            for (const s of [snapshots, new TurnSnapshots(snapshots.dir, cwd)]) {
                const [two, session] = [await s.changes({ scope: "turn", turnId: 2 }), await s.changes({ scope: "session" })];
                expect([how, counts(two), counts(session), conflictNotes(session)]).toEqual([how, how === "settled" ? [["r.txt", 1, 0]] : [], [["r.txt", 1, how === "settled" ? 0 : 1]], []]);
            }
        }
    });
});

describe("a file a turn moved", () => {
    const lines = (n: number, edit?: number) => Array.from({ length: n }, (_, i) => (i + 1 === edit ? `edited ${i + 1}\n` : `line ${i + 1}\n`)).join("");
    const renames = (v: { files: { path: string; from?: string; change?: string }[] }) => v.files.map((f) => [f.path, f.from ?? null, f.change]);

    test("an exact rename is one renamed file with no lines changed", async () => {
        const { cwd, snapshots } = setupRepo({ "b.txt": lines(3) });
        await snapshots.begin(1, "move b");
        git(cwd, ["mv", "b.txt", "c.txt"]);
        await snapshots.end();
        const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["c.txt", 0, 0]], added: 0, removed: 0 });
        for (const v of [turnFull, sessionFull]) expect(renames(v)).toEqual([["c.txt", "b.txt", "renamed"]]);
        expect(sessionFull.files[0]!.note).toBe("Contents unchanged");
        expect(marks(sessionFull)).toEqual({});
    });

    test("a rename with an edit counts only the edited lines", async () => {
        const { cwd, snapshots } = setupRepo({ "b.txt": lines(10) });
        await snapshots.begin(1, "move and edit b");
        git(cwd, ["mv", "b.txt", "c.txt"]);
        write(cwd, "c.txt", lines(10, 4));
        await snapshots.end();
        const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["c.txt", 1, 1]], added: 1, removed: 1 });
        for (const v of [turnFull, sessionFull]) expect(renames(v)).toEqual([["c.txt", "b.txt", "renamed"]]);
    });

    test("a rename across folders, beside an unrelated deletion and addition", async () => {
        const { cwd, snapshots } = setupRepo({ "src/lib/x.ts": lines(8), "old.txt": "one\ntwo\n" });
        await snapshots.begin(1, "move x");
        mkdirSync(join(cwd, "pkg"), { recursive: true });
        git(cwd, ["mv", "src/lib/x.ts", "pkg/x.ts"]);
        git(cwd, ["rm", "-q", "old.txt"]);
        write(cwd, "fresh.txt", "something\nelse\nentirely\n");
        await snapshots.end();
        const { turnFull, sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["fresh.txt", 3, 0], ["old.txt", 0, 2], ["pkg/x.ts", 0, 0]], added: 3, removed: 2 });
        for (const v of [turnFull, sessionFull]) expect(renames(v)).toEqual([["fresh.txt", null, "added"], ["old.txt", null, "deleted"], ["pkg/x.ts", "src/lib/x.ts", "renamed"]]);
    });

    test("moved in one turn and edited in the next: one renamed file in This session", async () => {
        const { cwd, snapshots } = setupRepo({ "b.txt": lines(10) });
        await snapshots.begin(1, "move b");
        git(cwd, ["mv", "b.txt", "c.txt"]);
        await snapshots.end();
        await snapshots.begin(2, "edit c");
        write(cwd, "c.txt", lines(10, 7));
        await snapshots.end();
        const turn2 = await snapshots.changes({ scope: "turn", turnId: 2 });
        expect([counts(turn2), renames(turn2)]).toEqual([[["c.txt", 1, 1]], [["c.txt", null, "modified"]]]);
        const session = await snapshots.changes({ scope: "session" });
        expect([counts(session), renames(session), session.added, session.removed]).toEqual([[["c.txt", 1, 1]], [["c.txt", "b.txt", "renamed"]], 1, 1]);
        expect(counts(replyLines(session, { summary: true }))).toEqual([["c.txt", 1, 1]]);
        // Moved back by the next turn: nothing.
        await snapshots.begin(3, "move it back");
        git(cwd, ["mv", "c.txt", "b.txt"]);
        write(cwd, "b.txt", lines(10));
        await snapshots.end();
        expect(counts(await snapshots.changes({ scope: "session" }))).toEqual([]);
    });

    test("a deleted file and an unrelated added one with the same contents read as a rename, as Git reads them", async () => {
        const { cwd, snapshots } = setupRepo({ "notes/todo.md": "- ship it\n", "keep.txt": "keep\n" });
        await snapshots.begin(1, "delete todo, add a checklist");
        rmSync(join(cwd, "notes/todo.md"));
        write(cwd, "docs/checklist.md", "- ship it\n");
        await snapshots.end();
        const { sessionFull } = await expectAllFourAgree(snapshots, 1, { files: [["docs/checklist.md", 0, 0]], added: 0, removed: 0 });
        expect(renames(sessionFull)).toEqual([["docs/checklist.md", "notes/todo.md", "renamed"]]);
    });

    test("This session marks a moved file whose old name is back, or whose new one is gone", async () => {
        const { cwd, snapshots } = setupRepo({ "b.txt": lines(3) });
        await snapshots.begin(1, "move b");
        git(cwd, ["mv", "b.txt", "c.txt"]);
        await snapshots.end();
        expect(marks(await snapshots.changes({ scope: "session" }))).toEqual({});
        write(cwd, "b.txt", lines(3));
        expect(marks(await snapshots.changes({ scope: "session" }))).toEqual({ "c.txt": "changed" });
        rmSync(join(cwd, "b.txt"));
        rmSync(join(cwd, "c.txt"));
        expect(marks(await snapshots.changes({ scope: "session" }))).toEqual({ "c.txt": "gone" });
        // The turn's own card marks only work left on a branch.
        expect(marks(await snapshots.changes({ scope: "turn", turnId: 1 }))).toEqual({});
    });

    test("a move to the same name in other letters, or into a folder of its old name, isn't marked", async () => {
        const { cwd, snapshots } = setupRepo({ "File.ts": lines(3), "config": lines(4), "Docs/a.md": lines(5) });
        await snapshots.begin(1, "move both");
        git(cwd, ["mv", "File.ts", "file.ts"]);
        git(cwd, ["mv", "Docs", "docs.tmp"]);
        git(cwd, ["mv", "docs.tmp", "docs"]);
        git(cwd, ["mv", "config", "config.tmp"]);
        mkdirSync(join(cwd, "config"));
        git(cwd, ["mv", "config.tmp", "config/index.txt"]);
        await snapshots.end();
        const session = await snapshots.changes({ scope: "session" });
        expect([renames(session), marks(session)]).toEqual([[["config/index.txt", "config", "renamed"], ["docs/a.md", "Docs/a.md", "renamed"], ["file.ts", "File.ts", "renamed"]], {}]);
    });

    test("a rename whose only edit is whitespace says so with whitespace hidden", async () => {
        const { cwd, snapshots } = setupRepo({ "b.txt": lines(10) });
        await snapshots.begin(1, "move b, reindent a line");
        git(cwd, ["mv", "b.txt", "c.txt"]);
        write(cwd, "c.txt", lines(10).replace("line 4\n", "line 4  \n"));
        await snapshots.end();
        const turn = await snapshots.changes({ scope: "turn", turnId: 1, ignoreWhitespace: true });
        expect(turn.files.map((f) => [f.path, f.from, f.added, f.removed, f.note])).toEqual([["c.txt", "b.txt", 1, 1, "Only whitespace changed"]]);
    });
});
