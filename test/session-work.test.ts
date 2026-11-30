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
    expect(snapshots.workedIn()).toBeUndefined();
});

test("work only in another worktree: that's where the session's work is, counted from where its first turn there began, its files only", async () => {
    const { cwd, wt, snapshots } = setup();
    const startHead = git(wt, ["rev-parse", "HEAD"]).trim();
    await turn(snapshots, 1, [join(wt, "web.txt")]);
    expect(snapshots.workedIn()).toBe(wt);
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
    expect(snapshots.workedIn()).toBe(wt);
    // Back in its own folder: there.
    await turn(snapshots, 4, [join(cwd, "a.txt")]);
    expect(snapshots.workedIn()).toBeUndefined();
    // Rewound to before that turn: the worktree again.
    snapshots.rewound(4);
    expect(snapshots.workedIn()).toBe(wt);
});

test("a turn that changed its own folder and a worktree: its own folder", async () => {
    const { cwd, wt, snapshots } = setup();
    await turn(snapshots, 1, [join(cwd, "a.txt"), join(wt, "web.txt")]);
    expect(snapshots.workedIn()).toBeUndefined();
});
