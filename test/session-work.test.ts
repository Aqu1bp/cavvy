// Where the session's work is and what it changed there (TurnSnapshots.workedIn, sessionIn, the session view): only
// its own turns' files, not other sessions' edits in its folder, and in another worktree the files its turns there changed.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { TurnSnapshots } = await import("../src/agent/turn-snapshots");
const { sessionInPlace } = await import("../src/agent/turn-places");
const { gitChanges } = await import("../src/server/git-changes");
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
    // Rewound to before that turn: the worktree again.
    snapshots.rewound(4);
    expect(await snapshots.workedIn()).toBe(wt);
});

test("a turn that changed its own folder and a worktree: its own folder", async () => {
    const { cwd, wt, snapshots } = setup();
    await turn(snapshots, 1, [join(cwd, "a.txt"), join(wt, "web.txt")]);
    expect(await snapshots.workedIn()).toBeUndefined();
});

test("an old turn (recorded before turns kept whose work was whose) is rebuilt from its calls: its edits, and what its commands committed while they ran", async () => {
    const { cwd, wt, snapshots } = setup();
    const startHead = git(wt, ["rev-parse", "HEAD"]).trim();
    // A turn's work comes seconds after the setup, and its commits after its start (the reflog's times are in seconds).
    await Bun.sleep(1100);
    await snapshots.begin(1, "work in web");
    const editAt = Date.now();
    // Its edit names a file in the worktree; its command there commits another.
    writeFileSync(join(wt, "edited.ts"), "export const edited = 1;\n");
    write(wt, "committed.ts", "export const committed = 1;\n");
    git(wt, ["add", "committed.ts"]);
    gitAt(wt, ["commit", "-q", "-m", "Its own commit"], new Date(Date.now() + 2000));
    // Meanwhile another session edits the shared folder: nothing of this session's calls names it.
    writeFileSync(join(cwd, "a.txt"), "theirs\n");
    await snapshots.end();
    // As an older build left it: no places, nothing marked as others', not attributed.
    const turn = snapshots.list()[0]!;
    // As a build before #390 left it: no places, nothing marked as others', no marks where worktrees stood.
    delete turn.places;
    delete turn.notOurs;
    delete turn.attributed;
    delete turn.start.reflogs;
    const until = Date.now() + 5000;
    snapshots.history = (id) => (id === 1 ? [
        { files: [join(wt, "edited.ts")], named: [], at: editAt, until: editAt },
        { files: [], named: [wt], at: editAt - 1000, until },
    ] : undefined);
    expect(await snapshots.workedIn()).toBe(wt);
    expect(await snapshots.sessionIn((p) => p === wt)).toEqual({ from: startHead, paths: expect.arrayContaining(["edited.ts", "committed.ts"]) });
    // Its own folder: not the other session's edit.
    expect((await snapshots.changes({ scope: "session" })).files.map((f) => f.path)).toEqual([]);
});

test("an old turn with no calls to go by keeps what it recorded", async () => {
    const { cwd, snapshots } = setup();
    await turn(snapshots, 1, [join(cwd, "a.txt")]);
    delete snapshots.list()[0]!.attributed;
    // No history (no server told it): the record as it is.
    expect((await snapshots.changes({ scope: "session" })).files.map((f) => f.path)).toEqual(["a.txt"]);
});

test("where an old turn's CLI worked after each call: into the worktree it entered, back out, and where Claude Code's shell stayed", async () => {
    const { movedTo } = await import("../src/agent/agent");
    const own = "/repo", wts = () => "/repo/.claude/worktrees";
    const home = { here: own, root: own };
    const ok = (name: string, input: Record<string, unknown>, output = "") => ({ name, input, output, status: "ok" });
    const into = (dir: string) => ({ here: dir, root: dir });
    expect(movedTo(ok("EnterWorktree", {}, "Created worktree at /repo/.claude/worktrees/brave-fox on branch worktree-brave-fox"), home, own, wts)).toEqual(into("/repo/.claude/worktrees/brave-fox"));
    expect(movedTo(ok("EnterWorktree", { name: "pricing" }), home, own, wts)).toEqual(into("/repo/.claude/worktrees/pricing"));
    // As Claude Code words it (its quotes aren't the path's), with a space in it, and Cavvy's own, into an existing one by its folder.
    expect(movedTo(ok("EnterWorktree", { name: "wt" }, "Created worktree at “/repo/.claude/worktrees/wt” on branch “worktree-wt”."), home, own, wts)).toEqual(into("/repo/.claude/worktrees/wt"));
    expect(movedTo(ok("EnterWorktree", { name: "wt" }, "Created worktree at “/home/me/my repo/.claude/worktrees/wt” on branch “worktree-wt”."), home, own, wts)).toEqual(into("/home/me/my repo/.claude/worktrees/wt"));
    expect(movedTo(ok("EnterWorktree", { path: "../sibling" }), home, own, wts)).toEqual(into("/sibling"));
    expect(movedTo({ ...ok("EnterWorktree", { name: "x" }), status: "error" }, home, own, wts)).toBeUndefined();
    expect(movedTo(ok("ExitWorktree", {}), into("/repo/.claude/worktrees/x"), own, wts)).toEqual(home);
    // A command that begins by moving: its shell stays there inside the folder it keeps to.
    expect(movedTo(ok("Bash", { command: "cd /repo/.claude/worktrees/gui && git status" }), home, own, wts)).toEqual({ here: "/repo/.claude/worktrees/gui", root: own });
    expect(movedTo(ok("Bash", { command: "cd /repo/.claude/worktrees/gui" }), home, own, wts)).toEqual({ here: "/repo/.claude/worktrees/gui", root: own });
    expect(movedTo(ok("Bash", { command: "cd .claude/worktrees/gui; git status" }), home, own, wts)).toEqual({ here: "/repo/.claude/worktrees/gui", root: own });
    // Outside it, it's back there for the next one: in a worktree it entered, a cd to another worktree doesn't stay.
    const gui = into("/repo/.claude/worktrees/gui");
    expect(movedTo(ok("Bash", { command: "cd ../core && git push" }), gui, own, wts)).toEqual(gui);
    expect(movedTo(ok("Bash", { command: "cd /tmp/elsewhere && ls" }), home, own, wts)).toEqual(home);
    expect(movedTo(ok("Bash", { command: "git commit -qam x" }), home, own, wts)).toBeUndefined();
    // Codex's commands don't keep a shell.
    expect(movedTo(ok("exec_command", { command: "cd /repo/.claude/worktrees/gui && ls" }), home, own, wts)).toBeUndefined();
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
    const checked = { path: wt, real: realpathSync(wt), gitDir, branch: "feat/web" };
    // The command ran from t to t + 900 ms: its commit, not the one in the next second.
    expect([...(await committedWhile(checked, [[t, t + 900]], Date.now() + 10_000)).files]).toEqual(["mine.ts"]);
});

test("an old call saved without its time (a CLI's own transcript) still counts the files it edited", async () => {
    const { cwd, wt, snapshots } = setup();
    await Bun.sleep(1100);
    await snapshots.begin(1, "edit in web");
    writeFileSync(join(wt, "edited.ts"), "1\n");
    await snapshots.end();
    const turn = snapshots.list()[0]!;
    delete turn.places;
    delete turn.attributed;
    delete turn.start.reflogs;
    snapshots.history = (id) => (id === 1 ? [{ files: [join(wt, "edited.ts")], named: [] }] : undefined);
    expect(await snapshots.workedIn()).toBe(wt);
    expect((await snapshots.sessionIn((p) => p === wt))?.paths).toEqual(["edited.ts"]);
    expect(cwd).toBeTruthy();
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

test("an old turn's merge isn't its work; its commit after an earlier turn's edit is, in its own folder too", async () => {
    const { cwd, wt, snapshots } = setup();
    write(cwd, "main-only.ts", "export const fromMain = 1;\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Main's work"]);
    await Bun.sleep(1100);
    // Turn 1: a command edits a file in its own folder (not named by an edit), uncommitted.
    await snapshots.begin(1, "edit by a command");
    const t1 = Date.now();
    writeFileSync(join(cwd, "a.txt"), "one\ntwo\nby a command\n");
    await snapshots.end();
    await Bun.sleep(1100);
    // Turn 2: it commits that file here, and merges main into the worktree there.
    await snapshots.begin(2, "commit, and merge main there");
    const t2 = Date.now();
    git(cwd, ["commit", "-q", "-am", "Its edit"]);
    git(wt, ["merge", "-q", "--no-edit", "main"]);
    await snapshots.end();
    for (const t of snapshots.list()) { delete t.places; delete t.notOurs; delete t.attributed; delete t.start.reflogs; }
    const end = Date.now() + 1000;
    snapshots.history = (id) => (id === 1 ? [{ files: [], named: [cwd], at: t1, until: t1 + 500 }] : id === 2 ? [{ files: [], named: [cwd], at: t2, until: end }, { files: [], named: [wt], at: t2, until: end }] : undefined);
    // Its own folder: the file it edited, then committed.
    expect((await snapshots.changes({ scope: "session" })).files.map((f) => f.path)).toEqual(["a.txt"]);
    // The worktree: nothing of its own (the merge brought main's work).
    expect(await snapshots.sessionIn((p) => p === wt)).toBeUndefined();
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
    const at = Date.now();
    snapshots.reach([wt]);
    git(wt, ["merge", "-q", "--no-edit", "main"]);
    write(wt, "by-command.ts", "1\n");
    await snapshots.end();
    const turn = snapshots.list()[0]!;
    // As #390's build recorded it: its place has every file written there during it, the merged one too.
    turn.places = [{ path: wt, branch: "feat/web", from: turn.places?.[0]?.from ?? git(wt, ["rev-parse", "HEAD~1"]).trim(), files: 2, paths: ["main-only.ts", "by-command.ts"] }];
    delete turn.attributed;
    snapshots.history = (id) => (id === 1 ? [{ files: [], named: [wt], at, until: Date.now() }] : undefined);
    expect(await snapshots.workedIn()).toBe(wt);
    expect((await snapshots.sessionIn((p) => p === wt))?.paths).toEqual(["by-command.ts"]);
});
