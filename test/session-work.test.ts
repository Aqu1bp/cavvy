// Where the session's work is and what it changed there (TurnSnapshots.workedIn, sessionIn, the session view): only
// its own turns' files, not other sessions' edits in its folder, and in another worktree the files its turns there changed.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { TurnSnapshots } = await import("../src/agent/turn-snapshots");
const { sessionInPlace } = await import("../src/agent/turn-places");
const { gitChanges } = await import("../src/git/changes");
const { gitArgv, gitEnv } = await import("../src/util/git");
afterAll(() => iso.cleanup());

let next = 0;
const IDENTITY = ["-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Cavvy Test", "-c", "user.email=test@example.invalid"];

function git(cwd: string, args: string[]): string {
    const env = gitEnv();
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    const r = Bun.spawnSync(gitArgv([...IDENTITY, ...args]), { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString();
}

/** As git(), at `date` (its commit's and reflog entry's time). */
function gitAt(cwd: string, args: string[], date: Date) {
    const env = gitEnv();
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    const stamp = date.toISOString();
    const r = Bun.spawnSync(gitArgv([...IDENTITY, ...args]), { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_COMMITTER_DATE: stamp, GIT_AUTHOR_DATE: stamp }, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

function write(dir: string, path: string, body: string) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
}

/** A repository on main, and a worktree on a branch of its own inside its .claude/worktrees with work of its own already. */
function setup() {
    const base = join(realpathSync(iso.home), `work-${next++}`);
    const cwd = join(base, "repo");
    mkdirSync(cwd, { recursive: true });
    git(cwd, ["init", "-q", "-b", "main"]);
    write(cwd, "a.txt", "one\ntwo\n");
    write(cwd, "b.txt", "one\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Initial commit"]);
    const wt = join(cwd, ".claude", "worktrees", "web");
    git(cwd, ["worktree", "add", "-q", "-b", "feat/web", wt]);
    // Earlier work on the branch, before this session: not its.
    write(wt, "old.txt", "before\n");
    git(wt, ["add", "-A"]);
    git(wt, ["commit", "-q", "-m", "Earlier work"]);
    return { cwd, wt, snapshots: new TurnSnapshots(join(base, "history"), cwd) };
}

/** A turn that edits `files` (absolute) to `body`, as its edit tools name them. */
async function turn(s: InstanceType<typeof TurnSnapshots>, id: number, files: string[], body = `turn ${id}\n`) {
    await s.begin(id, `turn ${id}`);
    s.reach(files, "file");
    for (const f of files) writeFileSync(f, body);
    await s.end();
}

test("the session view leaves out what another session's edits wrote in its folder meanwhile, as each turn's card does", async () => {
    const { cwd, snapshots } = setup();
    // Another session in the same folder edits b.txt while this one's turn edits a.txt.
    snapshots.others = (folders) => new Map(folders.map((f) => [f, { who: [{ sessionId: "s2", label: "Pricing" }], files: [join(cwd, "b.txt")] }]));
    await snapshots.begin(1, "fix a");
    snapshots.reach([join(cwd, "a.txt")], "file");
    writeFileSync(join(cwd, "a.txt"), "one\ntwo\nthree\n");
    writeFileSync(join(cwd, "b.txt"), "theirs\n");
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).files.map((f) => f.path)).toEqual(["a.txt"]);
    const session = await snapshots.changes({ scope: "session" });
    expect(session.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect([session.added, session.removed]).toEqual([1, 0]);
    // Its work is in its own folder.
    expect(await snapshots.workedIn()).toBeUndefined();
});

test("work only in another worktree: that's where the session's work is, counted from where its first turn there began, its files only", async () => {
    const { cwd, wt, snapshots } = setup();
    const startHead = git(wt, ["rev-parse", "HEAD"]).trim();
    await turn(snapshots, 1, [join(wt, "web.txt")]);
    expect(await snapshots.workedIn()).toBe(wt);
    // A later turn there, and a file someone else changed there in between: the session's files, from the first turn on.
    write(wt, "other.txt", "not this session's\n");
    await turn(snapshots, 2, [join(wt, "page.txt")]);
    const there = await snapshots.sessionIn((p) => p === wt);
    expect(there).toEqual({ from: startHead, paths: ["web.txt", "page.txt"] });
    const info = sessionInPlace(await gitChanges(wt, { scope: "branch", from: there!.from }), there!.paths);
    expect(info.scope).toBe("session");
    expect(info.files.map((f) => f.path).sort()).toEqual(["page.txt", "web.txt"]);
    // Not the branch's earlier work (old.txt), nor the file the session never touched.
    expect(info.added).toBe(2);
    // A worktree it never worked in has nothing of its.
    expect(await snapshots.sessionIn((p) => p === cwd)).toBeUndefined();
    // A turn that changes nothing leaves it where it was.
    await snapshots.begin(3, "explain");
    await snapshots.end();
    expect(await snapshots.workedIn()).toBe(wt);
    // Back in its own folder: there.
    await turn(snapshots, 4, [join(cwd, "a.txt")]);
    expect(await snapshots.workedIn()).toBeUndefined();
    // The turns that changed files in the worktree, by their number in the session (the review pane's list there):
    // not the one that changed nothing, nor the one in its own folder.
    expect((await snapshots.turnsIn((p) => p === wt)).map((t) => [t.n, t.id, t.prompt])).toEqual([[1, 1, "turn 1"], [2, 2, "turn 2"]]);
    expect(await snapshots.turnsIn((p) => p === join(cwd, "elsewhere"))).toEqual([]);
    // Rewound to before that turn: the worktree again.
    snapshots.rewound(4);
    expect(await snapshots.workedIn()).toBe(wt);
});

test("a session that made worktrees: only those count, its own folder as a turn from #390 on recorded it, else the one last at work", async () => {
    const { cwd, wt, snapshots } = setup();
    const other = join(dirname(cwd), "other");
    git(cwd, ["worktree", "add", "-q", "-b", "feat/other", other]);
    // It worked in another's worktree; it made `wt`, though no turn of its recorded work there (an older record).
    await turn(snapshots, 1, [join(other, "x.txt")]);
    const owned = { has: (p: string) => p === wt, latest: wt };
    expect(await snapshots.workedIn()).toBe(other);
    expect(await snapshots.workedIn(owned)).toBe(wt);
    // A turn recorded before #390 that changed its own folder: its edits there can't be told from others'.
    await turn(snapshots, 2, [join(cwd, "a.txt")]);
    delete snapshots.list().find((t) => t.id === 2)!.start.reflogs;
    expect(await snapshots.workedIn(owned)).toBe(wt);
    // One from #390 on: its own folder.
    await turn(snapshots, 3, [join(cwd, "b.txt")]);
    expect(await snapshots.workedIn(owned)).toBeUndefined();
    // Then work recorded in the one it made: there.
    await turn(snapshots, 4, [join(wt, "web.txt")]);
    expect(await snapshots.workedIn({ has: (p) => p === wt })).toBe(wt);
});

test("a turn that changed its own folder and a worktree: its own folder", async () => {
    const { cwd, wt, snapshots } = setup();
    await turn(snapshots, 1, [join(cwd, "a.txt"), join(wt, "web.txt")]);
    expect(await snapshots.workedIn()).toBeUndefined();
});

test("what a command committed while it ran is to the second it ended in, not another's commit the second after", async () => {
    const { committedWhile } = await import("../src/agent/turn-places");
    const { wt } = setup();
    // Seconds after the setup's own commits, so only these two are near the command's time.
    const t = Math.floor(Date.now() / 1000) * 1000 + 5000;
    write(wt, "mine.ts", "1\n");
    git(wt, ["add", "mine.ts"]);
    gitAt(wt, ["commit", "-q", "-m", "Mine"], new Date(t + 500));
    write(wt, "theirs.ts", "1\n");
    git(wt, ["add", "theirs.ts"]);
    gitAt(wt, ["commit", "-q", "-m", "Theirs"], new Date(t + 1500));
    const gitDir = git(wt, ["rev-parse", "--absolute-git-dir"]).trim();
    const checked = { path: wt, main: false, real: realpathSync(wt), gitDir, branch: "feat/web" };
    // The command ran from t to t + 900 ms: its commit, not the one in the next second.
    expect([...(await committedWhile(checked, [[t, t + 900]], Date.now() + 10_000)).files]).toEqual(["mine.ts"]);
});

test("a turn that merges main into its worktree counts its own commit, not what the merge brought in", async () => {
    const { cwd, wt, snapshots } = setup();
    // Main moves on meanwhile (another session's work).
    write(cwd, "main-only.ts", "export const fromMain = 1;\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Main's work"]);
    await Bun.sleep(1100);
    await snapshots.begin(1, "merge main, then fix");
    snapshots.reach([wt]);
    git(wt, ["merge", "-q", "--no-edit", "main"]);
    write(wt, "fix.ts", "export const fix = 1;\n");
    git(wt, ["add", "fix.ts"]);
    git(wt, ["commit", "-q", "-m", "Its fix"]);
    await snapshots.end();
    const place = (await snapshots.changes({ scope: "turn", turnId: 1 })).places?.[0];
    expect(place?.paths).toEqual(["fix.ts"]);
});

test("a worktree's changes for just some files list them all, however many others changed there", async () => {
    const { wt } = setup();
    const from = git(wt, ["rev-parse", "HEAD"]).trim();
    for (let i = 0; i < 305; i++) write(wt, `f${String(i).padStart(3, "0")}.txt`, "x\n");
    write(wt, "zz-mine.ts", "mine\n");
    const all = await gitChanges(wt, { scope: "branch", from });
    expect(all.files.some((f) => f.path === "zz-mine.ts")).toBe(false);
    const mine = await gitChanges(wt, { scope: "branch", from, only: ["zz-mine.ts"] });
    expect(mine.files.map((f) => f.path)).toEqual(["zz-mine.ts"]);
});

test("a turn that fast-forwards its worktree to main counts its own commit only (no merge commit to leave out)", async () => {
    const { cwd, snapshots } = setup();
    const ff = join(cwd, ".claude", "worktrees", "ff");
    git(cwd, ["worktree", "add", "-q", "-b", "feat/ff", ff]);
    write(cwd, "main-only.ts", "export const fromMain = 1;\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Main's work"]);
    await Bun.sleep(1100);
    await snapshots.begin(1, "catch up with main, then fix");
    snapshots.reach([ff]);
    git(ff, ["merge", "-q", "--ff-only", "main"]);
    write(ff, "fix.ts", "export const fix = 1;\n");
    git(ff, ["add", "fix.ts"]);
    git(ff, ["commit", "-q", "-m", "Its fix"]);
    await snapshots.end();
    const place = (await snapshots.changes({ scope: "turn", turnId: 1 })).places?.find((p) => p.path === ff);
    expect([place?.paths, place?.commits]).toEqual([["fix.ts"], 1]);
});

test("a turn's file in a worktree counts however many other changes sort before it there", async () => {
    const { wt, snapshots } = setup();
    for (let i = 0; i < 305; i++) write(wt, `f${String(i).padStart(3, "0")}.txt`, "x\n");
    await Bun.sleep(1100);
    await snapshots.begin(1, "edit one file");
    snapshots.reach([join(wt, "zz-mine.ts")], "file");
    write(wt, "zz-mine.ts", "mine\n");
    await snapshots.end();
    const place = (await snapshots.changes({ scope: "turn", turnId: 1 })).places?.[0];
    expect(place?.paths).toEqual(["zz-mine.ts"]);
});

test("a turn recorded from #390 on keeps what it recorded in a worktree (a command's uncommitted edit too), less what a merge brought in", async () => {
    const { cwd, wt, snapshots } = setup();
    write(cwd, "main-only.ts", "export const fromMain = 1;\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Main's work"]);
    await Bun.sleep(1100);
    await snapshots.begin(1, "merge main, and edit by a command");
    snapshots.reach([wt]);
    git(wt, ["merge", "-q", "--no-edit", "main"]);
    write(wt, "by-command.ts", "1\n");
    await snapshots.end();
    const turn = snapshots.list()[0]!;
    // As #390's build recorded it: its place has every file written there during it, the merged one too.
    turn.places = [{ path: wt, branch: "feat/web", from: turn.places?.[0]?.from ?? git(wt, ["rev-parse", "HEAD~1"]).trim(), files: 2, paths: ["main-only.ts", "by-command.ts"] }];
    expect(await snapshots.workedIn()).toBe(wt);
    expect((await snapshots.sessionIn((p) => p === wt))?.paths).toEqual(["by-command.ts"]);
});

test("a turn that merges another branch into its own folder: what the merge brought in isn't its, its own edit is", async () => {
    const { cwd, snapshots } = setup();
    git(cwd, ["checkout", "-q", "-b", "other"]);
    write(cwd, "theirs.ts", "export const theirs = 1;\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Their work"]);
    git(cwd, ["checkout", "-q", "main"]);
    await Bun.sleep(1100);
    await snapshots.begin(1, "merge, then edit");
    git(cwd, ["merge", "-q", "--no-edit", "other"]);
    snapshots.reach([join(cwd, "a.txt")], "file");
    writeFileSync(join(cwd, "a.txt"), "one\ntwo\nmine\n");
    await snapshots.end();
    expect((await snapshots.changes({ scope: "session" })).files.map((f) => f.path)).toEqual(["a.txt"]);
});

/** A turn that fast-forwards its own worktree to another branch, then edits a file that came in and one that didn't: what each view lists. */
async function fastForwardTurn(attributes: string) {
    const { cwd } = setup();
    git(cwd, ["checkout", "-q", "-b", "other"]);
    write(cwd, "theirs.ts", "export const theirs = 1;\n");
    write(cwd, "b.txt", "one\ntheirs\n");
    // Checked out with other bytes than the commit has: not the turn's for that.
    write(cwd, ".gitattributes", attributes);
    write(cwd, "w.crlf", "theirs\n");
    git(cwd, ["add", "theirs.ts", "b.txt", ".gitattributes", "w.crlf"]);
    git(cwd, ["commit", "-q", "-m", "Their work"]);
    git(cwd, ["checkout", "-q", "main"]);
    // A new chat's own worktree: on no branch, at an older commit than the one it updates to.
    const own = join(cwd, ".claude", "worktrees", "own");
    git(cwd, ["worktree", "add", "-q", "--detach", own, "main"]);
    const snapshots = new TurnSnapshots(join(dirname(cwd), "history-own"), own);
    await Bun.sleep(1100);
    await snapshots.begin(1, "update to main, then edit");
    git(own, ["merge", "-q", "--ff-only", "other"]);
    snapshots.reach([join(own, "a.txt"), join(own, "b.txt")], "file");
    writeFileSync(join(own, "a.txt"), "one\ntwo\nmine\n");
    // A file that came in, which the turn then changed: its own too.
    writeFileSync(join(own, "b.txt"), "one\ntheirs\nmine\n");
    await snapshots.end();
    const paths = async (scope: "turn" | "session") => (await snapshots.changes({ scope, turnId: 1 })).files.map((f) => f.path);
    return { turn: await paths("turn"), session: await paths("session") };
}

test("a turn that fast-forwards its own folder to main: its card lists its own edits, not what came in", async () => {
    expect(await fastForwardTurn("*.crlf text eol=crlf\n")).toEqual({ turn: ["a.txt", "b.txt"], session: ["a.txt", "b.txt"] });
});

test("the same where Git converts every file's line endings: still its own edits only", async () => {
    expect(await fastForwardTurn("* text=auto\n*.crlf text eol=crlf\n")).toEqual({ turn: ["a.txt", "b.txt"], session: ["a.txt", "b.txt"] });
});

test("a turn that commits a file and then merges in a change to it: still its own", async () => {
    const { cwd, snapshots } = setup();
    git(cwd, ["checkout", "-q", "-b", "other"]);
    write(cwd, "a.txt", "theirs\none\ntwo\n");
    git(cwd, ["commit", "-q", "-am", "Their work"]);
    git(cwd, ["checkout", "-q", "main"]);
    await Bun.sleep(1100);
    await snapshots.begin(1, "commit, then merge");
    snapshots.reach([join(cwd, "a.txt")], "file");
    writeFileSync(join(cwd, "a.txt"), "one\ntwo\nmine\n");
    git(cwd, ["commit", "-q", "-am", "Mine"]);
    git(cwd, ["merge", "-q", "--no-edit", "other"]);
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).files.map((f) => f.path)).toEqual(["a.txt"]);
});

test("a command's uncommitted file counts however many uncommitted files sort before it there (not its)", async () => {
    const { wt, snapshots } = setup();
    for (let i = 0; i < 305; i++) write(wt, `f${String(i).padStart(3, "0")}.txt`, "x\n");
    await Bun.sleep(1100);
    await snapshots.begin(1, "run a command there");
    snapshots.reach([wt]);
    write(wt, "zz-mine.ts", "mine\n");
    await snapshots.end();
    const place = (await snapshots.changes({ scope: "turn", turnId: 1 })).places?.[0];
    expect(place?.paths).toEqual(["zz-mine.ts"]);
});
