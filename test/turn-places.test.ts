import { afterAll, expect, test } from "bun:test";
import { closeSync, constants, existsSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { readFile } from "fs/promises";
import { dirname, join } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { TurnSnapshots } = await import("../src/agent/turn-snapshots");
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

/** A repository on main with a file, and worktrees on branches of their own inside its .claude/worktrees. */
function setup(worktrees: string[] = []) {
    const base = join(realpathSync(iso.home), `places-${next++}`);
    const cwd = join(base, "repo");
    const dir = join(base, "history");
    mkdirSync(cwd, { recursive: true });
    git(cwd, ["init", "-q", "-b", "main"]);
    write(cwd, "a.txt", "one\ntwo\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Initial commit"]);
    const wt = (name: string) => join(cwd, ".claude", "worktrees", name);
    for (const name of worktrees) git(cwd, ["worktree", "add", "-q", "-b", `agent/${name}`, wt(name)]);
    return { base, cwd, dir, wt, snapshots: new TurnSnapshots(dir, cwd) };
}

/** Work in a worktree: an edit, committed, and a new file, not. */
function work(path: string, tag: string) {
    write(path, "a.txt", `one\ntwo\n${tag}\n`);
    git(path, ["commit", "-q", "-am", `Work on ${tag}`]);
    write(path, `${tag}.txt`, "new\nfile\nhere\n");
}

test("a turn that works in a worktree inside the folder lists it as a place: what it changed there since it began, committed or not", async () => {
    const { wt, snapshots } = setup(["home", "idle"]);
    const startHead = git(wt("home"), ["rev-parse", "HEAD"]).trim();
    await snapshots.begin(1, "port the home screen");
    // As a tool call names a file there.
    snapshots.reach([join(wt("home"), "a.txt")]);
    work(wt("home"), "home");
    await snapshots.end();
    const info = await snapshots.changes({ scope: "turn", turnId: 1 });
    expect(info.places?.map((p) => [p.path, p.branch, p.from, p.files, p.added, p.removed, p.commits])).toEqual([[wt("home"), "agent/home", startHead, 2, 4, 0, 1]]);
    expect(info.places![0]!.top).toEqual([
        { path: "home.txt", change: "added", added: 3, removed: 0 },
        { path: "a.txt", change: "modified", added: 1, removed: 0 },
    ]);
    // The worktree's folder is a place of its own now, not contents left out of the session folder's snapshot.
    expect(info.incomplete).toBe(false);
    expect((info.notes ?? []).some((n) => n.includes(".claude/worktrees"))).toBe(false);
    expect(info.files).toEqual([]);
});

test("in a worktree another session made, only the files the turn's own edits named are its: not what commands changed or committed there", async () => {
    const { wt, snapshots } = setup(["theirs", "open"]);
    // As the server says whose each is (worktree-owners.ts claim).
    snapshots.anothers = async (places) => new Set(places.map((p) => p.path).filter((p) => p === wt("theirs")));
    await snapshots.begin(1, "help out there");
    // An edit there and a command (its tests, say), while that session commits work of its own; the same in one nobody made.
    snapshots.reach([join(wt("theirs"), "mine.txt")], "file");
    snapshots.reach([wt("theirs"), wt("open")]);
    write(wt("theirs"), "mine.txt", "one\ntwo\n");
    work(wt("theirs"), "theirs");
    work(wt("open"), "open");
    await snapshots.end();
    const info = await snapshots.changes({ scope: "turn", turnId: 1 });
    const places = Object.fromEntries(info.places!.map((p) => [p.branch, p]));
    expect(Object.keys(places).sort()).toEqual(["agent/open", "agent/theirs"]);
    expect([places["agent/theirs"]!.files, places["agent/theirs"]!.added, places["agent/theirs"]!.commits, places["agent/theirs"]!.paths]).toEqual([1, 2, undefined, ["mine.txt"]]);
    expect([places["agent/open"]!.files, places["agent/open"]!.added, places["agent/open"]!.commits]).toEqual([2, 4, 1]);
    // Only commands there: no place of its, whatever was committed there meanwhile.
    await snapshots.begin(2, "run its tests");
    snapshots.reach([wt("theirs")]);
    write(wt("theirs"), "a.txt", "one\ntwo\ntheirs\nmore\n");
    git(wt("theirs"), ["commit", "-q", "-am", "More of theirs"]);
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 2 })).places).toBeUndefined();
});

test("a worktree inside the folder that was committed with it (git add -A) is still a place of its own, not contents left out", async () => {
    const { cwd, wt, snapshots } = setup(["home"]);
    // As `git add -A` leaves it: the worktree's folder in the index, as a submodule would be.
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Everything"]);
    expect(git(cwd, ["ls-files", "-s", ".claude/worktrees/home"])).toStartWith("160000 ");
    for (const id of [1, 2]) {
        await snapshots.begin(id, "work there");
        snapshots.reach([join(wt("home"), "a.txt")]);
        write(wt("home"), "a.txt", `one\ntwo\n${id}\n`);
        git(wt("home"), ["commit", "-q", "-am", `Work ${id}`]);
        await snapshots.end();
        const info = await snapshots.changes({ scope: "turn", turnId: id });
        expect(info.places?.map((p) => [p.branch, p.files, p.commits])).toEqual([["agent/home", 1, 1]]);
        expect(info.incomplete).toBe(false);
        expect(info.notes ?? []).toEqual([]);
    }
    // A repository of its own there is still said to be left out.
    mkdirSync(join(cwd, "vendor"));
    git(join(cwd, "vendor"), ["init", "-q"]);
    write(cwd, "vendor/inner.txt", "inner\n");
    git(join(cwd, "vendor"), ["add", "-A"]);
    git(join(cwd, "vendor"), ["commit", "-q", "-m", "Inner"]);
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "With a repository inside"]);
    write(cwd, "vendor/inner.txt", "changed\n");
    await snapshots.begin(3, "next");
    await snapshots.end();
    // What's done in it doesn't show from outside: said, but not as something the turn's answer lacks.
    expect(await snapshots.changes({ scope: "turn", turnId: 3 })).toMatchObject({ incomplete: false, notes: ["Not captured: vendor: Submodule or nested repository contents are not captured."] });
});

test("a turn starts in a worktree from what the session's earlier turns left there: committing it later changes nothing", async () => {
    const { wt, snapshots } = setup(["home"]);
    const places = async (id: number) => (await snapshots.changes({ scope: "turn", turnId: id })).places?.map((p) => [p.files, p.added, p.removed, p.commits]);
    await snapshots.begin(1, "write there");
    snapshots.reach([wt("home")]);
    write(wt("home"), "a.txt", "one\ntwo\nthree\n");
    write(wt("home"), "new.txt", "n1\nn2\n");
    await snapshots.end();
    expect(await places(1)).toEqual([[2, 3, 0, undefined]]);
    // Only a commit of it: no line of this turn's, and its review of the worktree is empty.
    await snapshots.begin(2, "commit it");
    snapshots.reach([wt("home")]);
    git(wt("home"), ["add", "-A"]);
    git(wt("home"), ["commit", "-q", "-m", "Commit it"]);
    await snapshots.end();
    expect(await places(2)).toEqual([[0, 0, 0, 1]]);
    const kept = snapshots.list().find((t) => t.id === 2)!.places![0]!;
    expect((await snapshots.placeDiff(kept, 2, wt("home"), {})).files).toEqual([]);
    // A line more, not committed; then another: each turn its own line.
    for (const [id, body] of [[3, "n1\nn2\nn3\n"], [4, "n1\nn2\nn3\nn4\n"]] as const) {
        await snapshots.begin(id, "one more line");
        snapshots.reach([wt("home")]);
        write(wt("home"), "new.txt", body);
        await snapshots.end();
        expect(await places(id)).toEqual([[1, 1, 0, undefined]]);
    }
    // Something else moved it since (a hard reset by hand): what the turns left isn't what's there, so from its commit.
    git(wt("home"), ["reset", "-q", "--hard", "HEAD"]);
    git(wt("home"), ["commit", "-q", "--allow-empty", "-m", "By hand"]);
    git(wt("home"), ["reset", "-q", "--hard", "HEAD~1"]);
    await snapshots.begin(5, "again");
    snapshots.reach([wt("home")]);
    write(wt("home"), "new.txt", "n1\nn2\nagain\n");
    await snapshots.end();
    expect(await places(5)).toEqual([[1, 1, 0, undefined]]);
});

test("in a worktree, between turns: a commit by hand isn't the next turn's, nor the session's; work a turn throws away is that turn's", async () => {
    const places = async (snapshots: { changes: (r: any) => Promise<any> }, id: number) => (await snapshots.changes({ scope: "turn", turnId: id })).places?.map((p: any) => [p.files, p.added, p.removed, p.commits]);
    const session = async (snapshots: any, at: string) => {
        const gitDir = git(at, ["rev-parse", "--absolute-git-dir"]).trim();
        return (await snapshots.sessionInDiff({ real: at, gitDir }, (p: string) => p === at, {})).files.map((f: any) => [f.path, f.added, f.removed]);
    };
    {
        // A line left uncommitted; by hand, another line and a commit of both; then a line of the next turn's.
        const { wt, snapshots } = setup(["home"]);
        await snapshots.begin(1, "a line");
        snapshots.reach([wt("home")]);
        write(wt("home"), "a.txt", "one\ntwo\nT1\n");
        await snapshots.end();
        expect(await places(snapshots, 1)).toEqual([[1, 1, 0, undefined]]);
        write(wt("home"), "a.txt", "hand\none\ntwo\nT1\n");
        git(wt("home"), ["commit", "-q", "-am", "By hand"]);
        await snapshots.begin(2, "another line");
        snapshots.reach([wt("home")]);
        write(wt("home"), "a.txt", "hand\none\ntwo\nT1\nT2\n");
        await snapshots.end();
        expect(await places(snapshots, 2)).toEqual([[1, 1, 0, undefined]]);
        // The session's work there: its two lines.
        expect(await session(snapshots, wt("home"))).toEqual([["a.txt", 2, 0]]);
    }
    {
        // A line left uncommitted; the next turn throws it away (its row says so); the one after starts without it.
        const { wt, snapshots } = setup(["home"]);
        await snapshots.begin(1, "a line");
        snapshots.reach([wt("home")]);
        write(wt("home"), "a.txt", "one\ntwo\nT1\n");
        await snapshots.end();
        await snapshots.begin(2, "throw it away");
        snapshots.reach([wt("home")]);
        git(wt("home"), ["checkout", "-q", "."]);
        await snapshots.end();
        expect(await places(snapshots, 2)).toEqual([[1, 0, 1, undefined]]);
        await snapshots.begin(3, "a line");
        snapshots.reach([wt("home")]);
        write(wt("home"), "a.txt", "one\ntwo\nT3\n");
        await snapshots.end();
        expect(await places(snapshots, 3)).toEqual([[1, 1, 0, undefined]]);
        expect(await session(snapshots, wt("home"))).toEqual([["a.txt", 1, 0]]);
    }
});

test("in a worktree, a later turn's switch takes a commit of the session's out of the folder: the session lists what its turns wrote and marks what the folder hasn't, as in its own folder", async () => {
    const { applyVisiblePlaces } = await import("../src/agent/turn-places");
    // Each file with its counts, and its mark where the folder no longer has it as the session left it.
    const rows = (info: { files: { path: string; added: number; removed: number; since?: string }[] }) => info.files.map((f) => [f.path, f.added, f.removed, ...(f.since ? [f.since] : [])]);
    const away = (at: string) => git(at, ["switch", "-q", "orig"]);
    const add = (name: string) => (at: string) => { write(at, name, `${name}\nn2\nn3\n`); git(at, ["add", "-A"]); git(at, ["commit", "-q", "-m", `Add ${name}`]); };
    const back = (at: string) => git(at, ["checkout", "-q", "--detach", "HEAD~1"]);
    const awayAndBack = (at: string, branch: string) => { away(at); git(at, ["switch", "-q", branch]); };
    // A turn's card as it's drawn: a row for each worktree it lists files in, and one line for what was left out.
    const switched = [[], "Excludes changes from a branch switch."], nothing = [[], undefined];
    // Turn 1 commits a new file on the branch (or does `first`). Then each turn after it (`then`), the session's view at
    // the end (`session`: what turn 1 wrote, marked where a move took it out of the folder), and each of those turns' cards.
    const cases: { name: string; first?: (at: string) => void; then: ((at: string, branch: string) => void)[]; session: (string | number)[][]; cards: (string | number[][] | undefined)[][] }[] = [
        { name: "switched away", then: [away], session: [["new.txt", 3, 0, "gone"]], cards: [switched] },
        { name: "switched away, and another file edited", then: [(at) => { away(at); write(at, "a.txt", "one\ntwo\nthree\n"); }], session: [["a.txt", 1, 0], ["new.txt", 3, 0, "gone"]], cards: [[[[1, 1, 0]], "Excludes changes from a branch switch."]] },
        { name: "detached at the commit it began on", then: [(at) => git(at, ["checkout", "-q", "--detach", "orig"])], session: [["new.txt", 3, 0, "gone"]], cards: [switched] },
        { name: "switched away and back", then: [awayAndBack], session: [["new.txt", 3, 0]], cards: [nothing] },
        { name: "switched away, and back in the turn after", then: [away, (at, branch) => git(at, ["switch", "-q", branch])], session: [["new.txt", 3, 0]], cards: [switched, switched] },
        // Moves that cancel out leave nothing to say, and still hand on what the session left there.
        { name: "switched away and back, then away in the turn after", then: [awayAndBack, away], session: [["new.txt", 3, 0, "gone"]], cards: [nothing, switched] },
        // A file a move leaves in the folder is still the session's for the next move to take: the turn after reads
        // what the session left there no further back than the turn before's move.
        { name: "two commits, then a commit back in each of two turns", first: (at) => { add("x.txt")(at); add("y.txt")(at); }, then: [back, back], session: [["x.txt", 3, 0, "gone"], ["y.txt", 3, 0, "gone"]], cards: [switched, switched] },
        { name: "two commits, a commit back in each of two turns, then back to the branch", first: (at) => { add("x.txt")(at); add("y.txt")(at); }, then: [back, back, (at, branch) => git(at, ["switch", "-q", branch])], session: [["x.txt", 3, 0], ["y.txt", 3, 0]], cards: [switched, switched, switched] },
        { name: "merged there, then switched away in the turn after", then: [(at) => git(at, ["merge", "-q", "-m", "Merge side", "side"]), away], session: [["new.txt", 3, 0, "gone"]], cards: [[[], "Excludes changes from a merge."], switched] },
    ];
    /** A branch where the folder began, and one with a commit more. */
    const branches = (cwd: string) => {
        git(cwd, ["branch", "orig"]);
        git(cwd, ["switch", "-q", "-c", "side"]);
        add("side.txt")(cwd);
        git(cwd, ["switch", "-q", "main"]);
    };
    for (const c of cases) {
        const play = async (snapshots: InstanceType<typeof TurnSnapshots>, at: string, reach: boolean) => {
            const branch = git(at, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
            const turns = [c.first ?? add("new.txt"), ...c.then];
            for (const [i, turn] of turns.entries()) {
                await snapshots.begin(i + 1, c.name);
                if (reach) snapshots.reach([at]);
                turn(at, branch);
                await snapshots.end();
            }
        };
        // The session's own folder says what's right: what its turns wrote, whatever a later turn's move did to the folder.
        const own = setup();
        branches(own.cwd);
        git(own.cwd, ["switch", "-q", "-c", "agent/own"]);
        await play(own.snapshots, own.cwd, false);
        expect([c.name, rows(await own.snapshots.changes({ scope: "session" }))]).toEqual([c.name, c.session]);
        // The same in a worktree.
        const { cwd, dir, wt, snapshots } = setup(["home"]);
        branches(cwd);
        await play(snapshots, wt("home"), true);
        const gitDir = git(wt("home"), ["rev-parse", "--absolute-git-dir"]).trim();
        expect([c.name, rows(await snapshots.sessionInDiff({ real: wt("home"), gitDir }, (p) => p === wt("home"), {}))]).toEqual([c.name, c.session]);
        // Reopened, from what was kept with its turns: the same.
        expect([c.name, rows(await new TurnSnapshots(dir, cwd).sessionInDiff({ real: wt("home"), gitDir }, (p) => p === wt("home"), {}))]).toEqual([c.name, c.session]);
        // Each later turn's card and review there: only what it wrote itself.
        for (const [i, drawn] of c.cards.entries()) {
            const card = applyVisiblePlaces(await snapshots.changes({ scope: "turn", turnId: i + 2 }));
            expect([c.name, [(card.places ?? []).filter((p) => p.files !== 0).map((p) => [p.files, p.added, p.removed]), card.setAside]]).toEqual([c.name, drawn]);
            const kept = snapshots.list().find((t) => t.id === i + 2)!.places?.[0];
            if (kept) expect((await snapshots.placeDiff(kept, i + 2, wt("home"), {})).files.length).toBe(kept.files!);
        }
    }
    {
        // A place kept only for what a turn's moves did to earlier turns' files is no work of the turn's there: it isn't
        // where the session's latest work is, the worktree's menu of turns doesn't list it, and the card is sent nothing
        // of it to draw.
        const { cwd, wt, snapshots } = setup(["home"]);
        branches(cwd);
        const turns: [string, () => void][] = [[wt("home"), () => add("new.txt")(wt("home"))], [cwd, () => write(cwd, "here.txt", "here\n")], [wt("home"), () => awayAndBack(wt("home"), "agent/home")]];
        for (const [i, [at, turn]] of turns.entries()) {
            await snapshots.begin(i + 1, "work");
            snapshots.reach([at]);
            turn();
            await snapshots.end();
        }
        const kept = snapshots.list()[2]!.places ?? [];
        expect(kept.map((p) => [p.files, p.paths, p.setAside, p.notes, Object.keys(p.moved ?? {})])).toEqual([[0, [], undefined, undefined, ["new.txt"]]]);
        expect(await snapshots.workedIn()).toBeUndefined();
        expect((await snapshots.turnsIn((p) => p === wt("home"))).map((t) => t.id)).toEqual([1]);
        const { GitHandles } = await import("../src/git/handles");
        const sent = new GitHandles().shown(applyVisiblePlaces(await snapshots.changes({ scope: "turn", turnId: 3 })), cwd);
        expect([sent.places?.map((p) => [p.files, Object.keys(p).filter((k) => ["moved", "frozen", "paths"].includes(k))]), sent.setAside, sent.notes ?? []]).toEqual([[[0, []]], undefined, []]);
    }
});

test("past the list's cap in a worktree that also fast-forwarded: the turn's row, its review and the session's count the same files", async () => {
    const { cwd, wt, snapshots } = setup(["home"]);
    write(cwd, "main.txt", "from main\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Main moves on"]);
    await snapshots.begin(1, "many files there");
    snapshots.reach([wt("home")]);
    git(wt("home"), ["merge", "-q", "--ff-only", "main"]);
    for (let i = 0; i < 301; i++) write(wt("home"), `f${String(i).padStart(3, "0")}.txt`, `file ${i}\n`);
    await snapshots.end();
    const place = snapshots.list()[0]!.places![0]!;
    expect([place.files, place.paths?.length, Object.keys(place.frozen ?? {}).length, place.setAside]).toEqual([301, 301, 301, "Excludes changes from a merge."]);
    const review = await snapshots.placeDiff(place, 1, wt("home"), {});
    expect([review.files.length, review.more]).toEqual([300, 1]);
    const gitDir = git(wt("home"), ["rev-parse", "--absolute-git-dir"]).trim();
    const session = await snapshots.sessionInDiff({ real: wt("home"), gitDir }, (p) => p === wt("home"), {});
    expect([session.files.length, session.more]).toEqual([300, 1]);
}, 30_000);

test("a worktree's files read to sum a turn up aren't held in memory once the turn is kept", async () => {
    const { placeBaselines } = await import("../src/agent/turn-places");
    const { cwd, wt, snapshots } = setup(["home"]);
    const held = () => snapshots.list().flatMap((t) => t.places ?? []).filter((p) => placeBaselines.has(p)).length;
    const rows = (info: { files: { path: string; added: number; removed: number }[] }) => info.files.map((f) => [f.path, f.added, f.removed]);
    // A turn that fast-forwards there and writes a file; then one that writes to the file the first left, with no move.
    git(cwd, ["commit", "-q", "--allow-empty", "-m", "Main moves on"]);
    await snapshots.begin(1, "fast-forward and write");
    snapshots.reach([wt("home")]);
    git(wt("home"), ["merge", "-q", "--ff-only", "main"]);
    write(wt("home"), "big.txt", "b1\nb2\n");
    await snapshots.end();
    expect(held()).toBe(0);
    await snapshots.begin(2, "write to it again");
    snapshots.reach([wt("home")]);
    write(wt("home"), "big.txt", "b1\nb2\nb3\n");
    await snapshots.end();
    expect(held()).toBe(0);
    // Its views read what was kept, and the next turn starts from what these left.
    const turns = snapshots.list();
    expect(turns.map((t) => Object.keys(t.places?.[0]?.frozen ?? {}))).toEqual([["big.txt"], ["big.txt"]]);
    expect(await Promise.all(turns.map(async (t) => rows(await snapshots.placeDiff(t.places![0]!, t.id, wt("home"), {}))))).toEqual([[["big.txt", 2, 0]], [["big.txt", 1, 0]]]);
    const gitDir = git(wt("home"), ["rev-parse", "--absolute-git-dir"]).trim();
    expect(rows(await snapshots.sessionInDiff({ real: wt("home"), gitDir }, (p) => p === wt("home"), {}))).toEqual([["big.txt", 3, 0]]);
    await snapshots.begin(3, "one more line");
    snapshots.reach([wt("home")]);
    write(wt("home"), "big.txt", "b1\nb2\nb3\nb4\n");
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 3 })).places?.map((p) => [p.files, p.added, p.removed])).toEqual([[1, 1, 0]]);
    expect(held()).toBe(0);
});

/**
 * What turn 1's row for a worktree, its review there (from what it kept, or the files as they are) and the session's
 * say, as they are and reopened from what was kept.
 */
async function saidThere(snapshots: InstanceType<typeof TurnSnapshots>, dir: string, cwd: string, at: string) {
    const gitDir = git(at, ["rev-parse", "--absolute-git-dir"]).trim();
    const out: unknown[] = [];
    for (const s of [snapshots, new TurnSnapshots(dir, cwd)]) {
        const row = (await s.changes({ scope: "turn", turnId: 1 })).places?.map((p) => [p.files, p.setAside, p.notes]);
        const kept = s.list()[0]!.places?.[0];
        const review = kept && (kept.frozen ? await s.placeDiff(kept, 1, at, {}) : await s.placeFallbackDiff(kept, 1, { real: at, gitDir }, {}));
        out.push([row, review?.notes, (await s.sessionInDiff({ real: at, gitDir }, (p) => p === at, {})).notes]);
    }
    return out;
}

test("a turn that ends with a merge unfinished in a worktree says so there: on its row, in its review and in the session's", async () => {
    // What the merge put in the folder can't be told from the turn's work: counted, and said.
    const notes = ["May include changes from an unfinished merge."];
    {
        const { cwd, dir, wt, snapshots } = setup(["home"]);
        write(cwd, "main.txt", "from main\n");
        git(cwd, ["add", "main.txt"]);
        git(cwd, ["commit", "-q", "-m", "Main moves on"]);
        await snapshots.begin(1, "merge, and stop before the commit");
        snapshots.reach([wt("home")]);
        git(wt("home"), ["merge", "-q", "--no-commit", "--no-ff", "main"]);
        await snapshots.end();
        const said = [[[1, undefined, notes]], notes, notes];
        expect(await saidThere(snapshots, dir, cwd, wt("home"))).toEqual([said, said]);
    }
    {
        // Where its files there couldn't be kept (the merge brings the worktree's own folder, committed with the rest):
        // its review and the session's are of the files as they are, and say it too.
        const { cwd, dir, wt, snapshots } = setup(["home"]);
        write(cwd, "main.txt", "from main\n");
        git(cwd, ["add", "-A"]);
        git(cwd, ["commit", "-q", "-m", "Main moves on"]);
        await snapshots.begin(1, "merge, and stop before the commit");
        snapshots.reach([wt("home")]);
        git(wt("home"), ["merge", "-q", "--no-commit", "--no-ff", "main"]);
        await snapshots.end();
        expect(snapshots.list()[0]!.places![0]!.frozen).toBeUndefined();
        const live = ["Turn snapshot was not kept; showing current files."];
        const said = [[[2, undefined, notes]], [...notes, ...live], notes];
        expect(await saidThere(snapshots, dir, cwd, wt("home"))).toEqual([said, said]);
    }
    {
        // A merge the person left unfinished, in the session's folder and in a worktree, and a turn that changes no file
        // in either (it writes one in the worktree again as it was): nothing to say it of.
        const { cwd, wt, snapshots } = setup(["home"]);
        git(cwd, ["switch", "-q", "-c", "side"]);
        write(cwd, "side.txt", "from side\n");
        git(cwd, ["add", "side.txt"]);
        git(cwd, ["commit", "-q", "-m", "Side"]);
        git(cwd, ["switch", "-q", "main"]);
        for (const at of [cwd, wt("home")]) git(at, ["merge", "-q", "--no-commit", "--no-ff", "side"]);
        await snapshots.begin(1, "look around");
        snapshots.reach([wt("home")]);
        write(wt("home"), "a.txt", "one\ntwo\n");
        await snapshots.end();
        const turn = await snapshots.changes({ scope: "turn", turnId: 1 });
        expect([turn.files, turn.notes ?? [], turn.places?.map((p) => [p.files, p.notes])]).toEqual([[], [], undefined]);
    }
});

test("a turn that ends with a rebase stopped on a conflict in a worktree says so there: on its row, in its review and in the session's", async () => {
    const note = "May include changes from an unfinished rebase.";
    const { cwd, dir, wt, snapshots } = setup(["home"]);
    write(wt("home"), "a.txt", "one\ntwo there\n");
    git(wt("home"), ["commit", "-q", "-am", "There, by hand"]);
    write(cwd, "a.txt", "one\ntwo on main\n");
    git(cwd, ["commit", "-q", "-am", "Main moves on"]);
    await snapshots.begin(1, "rebase, and stop at the conflict");
    snapshots.reach([wt("home")]);
    expect(() => git(wt("home"), ["rebase", "main"])).toThrow();
    await snapshots.end();
    expect(git(wt("home"), ["status", "--short"]).trim()).toBe("UU a.txt");
    for (const [row, review, session] of (await saidThere(snapshots, dir, cwd, wt("home"))) as [[number, string | undefined, string[] | undefined][], string[] | undefined, string[] | undefined][]) {
        expect(row.map((r) => r[2]?.includes(note))).toEqual([true]);
        expect([review?.includes(note), session?.includes(note)]).toEqual([true, true]);
    }
});

test("more moves of HEAD in a worktree than a turn's are read: its row there says so, with no file of its own, and so do its review and the session's", async () => {
    const { cwd, dir, wt, snapshots } = setup(["home"]);
    git(cwd, ["branch", "orig"]);
    git(wt("home"), ["commit", "-q", "--allow-empty", "-m", "One more than where it began"]);
    await snapshots.begin(1, "back and forth");
    snapshots.reach([wt("home")]);
    for (let i = 0; i < 33; i++) {
        git(wt("home"), ["checkout", "-q", "--detach", "orig"]);
        git(wt("home"), ["switch", "-q", "agent/home"]);
    }
    await snapshots.end();
    const notes = ["May include merged-in lines: Git couldn't be read."];
    const said = [[[0, undefined, notes]], notes, notes];
    expect(await saidThere(snapshots, dir, cwd, wt("home"))).toEqual([said, said]);
});

test("a worktree inside the folder is found though Git has its path in other letters than the folder's", async () => {
    const { insideRoot } = await import("../src/agent/turn-places");
    const base = join(realpathSync(iso.home), `letters-${next++}`);
    mkdirSync(join(base, "repo", "inner-wt"), { recursive: true });
    mkdirSync(join(base, "Repo"), { recursive: true });
    // As a disk that doesn't tell the letters apart has it: another spelling of the same folder.
    const folds = existsSync(join(base, "REPO"));
    if (!folds) symlinkSync(join(base, "repo"), join(base, "REPO"));
    const at = (path: string) => [...insideRoot([{ path, main: false }], join(base, "repo"))];
    expect(at(join(base, "repo", "inner-wt"))).toEqual(["inner-wt", "inner-wt/"]);
    expect(at(join(base, "REPO", "inner-wt"))).toEqual(["inner-wt", "inner-wt/"]);
    expect(at(join(base, "REPO", "gone"))).toEqual([]);
    if (folds) return;
    // Another folder whose name differs only in its letters (a disk that does tell them apart): not inside.
    mkdirSync(join(base, "Repo", "inner-wt"), { recursive: true });
    expect(at(join(base, "Repo", "inner-wt"))).toEqual([]);
});

test("only what the turn worked in: an untouched worktree isn't listed, one made during the turn is", async () => {
    const { cwd, wt, snapshots } = setup(["idle", "busy"]);
    write(wt("idle"), "before.txt", "dirty before the turn\n");
    await snapshots.begin(1, "fan out");
    snapshots.reach([wt("busy"), wt("fresh")]);
    work(wt("busy"), "busy");
    git(cwd, ["worktree", "add", "-q", "-b", "agent/fresh", wt("fresh")]);
    work(wt("fresh"), "fresh");
    await snapshots.end();
    const info = await snapshots.changes({ scope: "turn", turnId: 1 });
    expect(info.places?.map((p) => p.branch).sort()).toEqual(["agent/busy", "agent/fresh"]);
    // A turn that leaves them alone lists none.
    await snapshots.begin(2, "just talk");
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 2 })).places).toBeUndefined();
});

test("a file edited again in a worktree that was already dirty still counts as worked in", async () => {
    const { wt, snapshots } = setup(["dirty"]);
    write(wt("dirty"), "a.txt", "one\ntwo\nthree\n");
    await snapshots.begin(1, "keep going");
    snapshots.reach([join(wt("dirty"), "a.txt")]);
    await Bun.sleep(5);
    write(wt("dirty"), "a.txt", "one\ntwo\nthree\nfour\n");
    await snapshots.end();
    const info = await snapshots.changes({ scope: "turn", turnId: 1 });
    expect(info.places?.map((p) => [p.branch, p.files, p.added])).toEqual([["agent/dirty", 1, 2]]);
});

for (const packed of [false, true])
    test(`a reached worktree whose branch only moved (no file changed) is worked in, its start not read beforehand (branch ${packed ? "packed" : "loose"} before)`, async () => {
        const { cwd, wt, snapshots } = setup(["moved", "still"]);
        if (packed) git(cwd, ["pack-refs", "--all"]);
        await snapshots.begin(1, "commit nothing new");
        // Its start marks the worktrees as there, without reading their HEADs, branches or indexes.
        expect(Object.values(snapshots.list()[0]!.start.places ?? {})).toEqual(["+", "+"]);
        await Bun.sleep(20);
        snapshots.reach([wt("moved"), wt("still")]);
        git(wt("moved"), ["commit", "-q", "--allow-empty", "-m", "Empty"]);
        await snapshots.end();
        expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places?.map((p) => p.branch)).toEqual(["agent/moved"]);
    });

test("a worktree that changed while the turn ran, but that it never reached, isn't its place: another session works there", async () => {
    const { wt, snapshots } = setup(["ours", "theirs"]);
    await snapshots.begin(1, "trim the copy");
    snapshots.reach([join(wt("ours"), "a.txt")]);
    work(wt("ours"), "ours");
    // Another session, or the user, at work in the other one meanwhile.
    work(wt("theirs"), "theirs");
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places?.map((p) => p.branch)).toEqual(["agent/ours"]);
    // Nothing reached: nothing listed, whatever changed.
    await snapshots.begin(2, "just talk");
    work(wt("theirs"), "more");
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 2 })).places).toBeUndefined();
});

test("a path counts for the deepest worktree holding it: a file in .claude/worktrees is that worktree's, not the main checkout's", async () => {
    const { cwd, dir, wt } = setup(["task", "home"]);
    const snapshots = new TurnSnapshots(dir, wt("task"));
    await snapshots.begin(1, "work in home");
    snapshots.reach([join(wt("home"), "a.txt"), join(wt("task"), "a.txt")]);
    work(wt("home"), "home");
    // The main checkout changed too, but nothing the turn named is in it.
    write(cwd, "a.txt", "one\ntwo\nsomeone else\n");
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places?.map((p) => p.branch)).toEqual(["agent/home"]);
});

test("a worktree outside the folder counts once the turn reached it, and only then", async () => {
    const { base, cwd, snapshots } = setup();
    const outside = join(base, "elsewhere");
    git(cwd, ["worktree", "add", "-q", "-b", "agent/outside", outside]);
    await snapshots.begin(1, "elsewhere, unreached");
    work(outside, "outside");
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places).toBeUndefined();
    await snapshots.begin(2, "elsewhere");
    work(outside, "outside again");
    snapshots.reach([join(outside, "outside again.txt")]);
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 2 })).places?.map((p) => p.branch)).toEqual(["agent/outside"]);
});

test("with more worktrees than are marked as a turn begins, one past them it works in counts too, from where it stood then", async () => {
    const { MAX_PLACES } = await import("../src/agent/turn-places");
    const { cwd, wt, snapshots } = setup();
    // Made a while ago (the reflog says when), and the last one with work of its own since: listed after the marked ones.
    const old = (path: string, args: string[]) => {
        const env = gitEnv();
        for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
        const r = Bun.spawnSync(gitArgv([...IDENTITY, ...args]), { cwd: path, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z" }, stdout: "pipe", stderr: "pipe" });
        if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    const names = Array.from({ length: MAX_PLACES + 2 }, (_, i) => `w${String(i).padStart(2, "0")}`);
    for (const n of names) old(cwd, ["worktree", "add", "-q", "-b", `agent/${n}`, wt(n)]);
    const far = names.at(-1)!;
    write(wt(far), "earlier.txt", "before the session\n");
    old(wt(far), ["add", "-A"]);
    old(wt(far), ["commit", "-q", "-m", "Earlier"]);
    const startHead = git(wt(far), ["rev-parse", "HEAD"]).trim();
    await snapshots.begin(1, "work in the last one, and make another");
    snapshots.reach([join(wt(far), "a.txt"), wt("fresh")]);
    write(wt(far), "a.txt", "one\ntwo\nthree\n");
    git(cwd, ["worktree", "add", "-q", "-b", "agent/fresh", wt("fresh")]);
    work(wt("fresh"), "fresh");
    await snapshots.end();
    const places = (await snapshots.changes({ scope: "turn", turnId: 1 })).places ?? [];
    // The far one: from where its HEAD was as the turn began, only the turn's file (not its earlier commit).
    expect(places.find((p) => p.branch === `agent/${far}`)).toMatchObject({ from: startHead, files: 1, added: 1, removed: 0 });
    // The one made during it: from where it was made.
    expect(places.find((p) => p.branch === "agent/fresh")).toMatchObject({ files: 2 });
    expect(places).toHaveLength(2);
    // The next prompt's capture taken while this turn still runs (and that prompt then held): this turn's is still its own.
    await snapshots.begin(2, "again in the last one");
    snapshots.reach([join(wt(far), "b.txt")], "file");
    write(wt(far), "b.txt", "b\n");
    await snapshots.prepare();
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 2 })).places?.map((p) => [p.branch, p.files])).toEqual([[`agent/${far}`, 1]]);
});

test("a worktree an agent made outside the folder during the turn counts", async () => {
    const { base, cwd, snapshots } = setup();
    const outside = join(base, "made-meanwhile");
    await snapshots.begin(1, "make one beside the checkout");
    git(cwd, ["worktree", "add", "-q", "-b", "agent/beside", outside]);
    work(outside, "beside");
    snapshots.reach([outside]);
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places?.map((p) => p.branch)).toEqual(["agent/beside"]);
});

test("a turn in a linked worktree records edits in the main checkout", async () => {
    const { cwd, wt, dir } = setup(["task"]);
    const snapshots = new TurnSnapshots(dir, wt("task"));
    await snapshots.begin(1, "edit the main checkout too");
    snapshots.reach([join(cwd, "a.txt")]);
    write(cwd, "a.txt", "one\ntwo\nmain edit\n");
    await snapshots.end();
    const info = await snapshots.changes({ scope: "turn", turnId: 1 });
    expect(info.files).toEqual([]);
    expect(info.places?.map((p) => [p.path, p.branch, p.main])).toEqual([[cwd, "main", true]]);
    expect(info.places![0]!.top).toContainEqual({ path: "a.txt", change: "modified", added: 1, removed: 0 });
    await snapshots.begin(2, "leave main untouched");
    write(wt("task"), "a.txt", "one\ntwo\nlinked edit\n");
    write(wt("task"), "new.txt", "new linked file\n");
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 2 })).places).toBeUndefined();
    await snapshots.begin(3, "delete a linked file");
    rmSync(join(wt("task"), "new.txt"));
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 3 })).places).toBeUndefined();
});

test("reading the worktrees inherits no git tracing: no trace file, and the places still read", async () => {
    const { cwd, wt, snapshots } = setup(["home"]);
    const trace = join(cwd, "..", "trace-output.txt");
    const saved = process.env.GIT_TRACE;
    process.env.GIT_TRACE = trace;
    try {
        await snapshots.begin(1, "a traced parent process");
        snapshots.reach([wt("home")]);
        work(wt("home"), "home");
        await snapshots.end();
    } finally {
        if (saved === undefined) delete process.env.GIT_TRACE;
        else process.env.GIT_TRACE = saved;
    }
    expect(await Bun.file(trace).exists()).toBe(false);
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places?.map((p) => p.files)).toEqual([2]);
});

test("at a steering boundary, what the next turn does in a worktree isn't the turn before's", async () => {
    const { wt, snapshots } = setup(["home"]);
    await snapshots.begin(1, "first");
    snapshots.reach([wt("home")]);
    work(wt("home"), "home");
    // The boundary is captured when the steered prompt goes; the turn before is finished only later.
    const boundary = await snapshots.prepare();
    snapshots.reach([wt("home")]);
    write(wt("home"), "next.txt", "the next turn's\n");
    await snapshots.beginWith(2, "steered", boundary);
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places?.map((p) => [p.files, (p.top ?? []).map((f) => f.path).sort()])).toEqual([[2, ["a.txt", "home.txt"]]]);
    // The next turn's start isn't carrying the turn before's places.
    expect(snapshots.list().find((t) => t.id === 2)!.start).not.toHaveProperty("worked");
});

test("a fetch that moves a worktree's upstream isn't work in it", async () => {
    const { base, cwd, wt, snapshots } = setup(["synced"]);
    const remote = join(base, "remote.git");
    git(base, ["init", "-q", "--bare", remote]);
    git(cwd, ["remote", "add", "origin", remote]);
    git(cwd, ["push", "-q", "origin", "agent/synced"]);
    git(wt("synced"), ["branch", "-q", "-u", "origin/agent/synced"]);
    // Someone else pushes to the branch; this turn only fetches.
    const other = join(base, "other");
    git(base, ["clone", "-q", "-b", "agent/synced", remote, other]);
    write(other, "theirs.txt", "theirs\n");
    git(other, ["add", "-A"]);
    git(other, ["commit", "-q", "-m", "Theirs"]);
    git(other, ["push", "-q", "origin", "agent/synced"]);
    await snapshots.begin(1, "fetch");
    git(wt("synced"), ["fetch", "-q", "origin"]);
    expect(git(wt("synced"), ["status", "--porcelain=v2", "--branch"])).toContain("# branch.ab +0 -1");
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places).toBeUndefined();
});

test("a file swapped in by rename, the same size and time, still counts (its inode changed)", async () => {
    const { wt, snapshots } = setup(["swap"]);
    write(wt("swap"), "a.txt", "one\nTWO\n");
    const { mtime } = statSync(join(wt("swap"), "a.txt"));
    await snapshots.begin(1, "save as an editor does");
    snapshots.reach([join(wt("swap"), "a.txt")]);
    write(wt("swap"), "a.tmp", "one\nTW0\n");
    utimesSync(join(wt("swap"), "a.tmp"), mtime, mtime);
    renameSync(join(wt("swap"), "a.tmp"), join(wt("swap"), "a.txt"));
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places?.map((p) => p.branch)).toEqual(["agent/swap"]);
});

test("out of time, a worktree's token is unknown, and a listing git can't give is unknown, not empty", async () => {
    const { wt } = setup(["late"]);
    const { token, listWorktrees, UNKNOWN } = await import("../src/agent/turn-places");
    expect(await token({ path: wt("late"), main: false, real: wt("late"), gitDir: join(wt("late"), ".git") }, Date.now() - 1)).toBe(UNKNOWN);
    const notRepo = join(realpathSync(iso.home), `not-a-repo-${next++}`);
    mkdirSync(notRepo, { recursive: true });
    expect(await listWorktrees(notRepo, Date.now() + 2000)).toBeUndefined();
});

test("shown: a place's branch is redacted, and a file whose name hides a secret gets a handle for its worktree", async () => {
    const { registerSecret, unregisterSecret } = await import("../src/util/redact");
    const { GitHandles } = await import("../src/git/handles");
    const secret = "sk-test-places-0123456789abcdef";
    registerSecret(secret);
    try {
        const { wt } = setup(["leaky"]);
        const handles = new GitHandles();
        const shown = handles.shown({
            repo: true, scope: "turn", files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0,
            places: [{ path: wt("leaky"), branch: `fix/${secret}`, base: "main", files: 1, added: 1, removed: 0, top: [{ path: `notes-${secret}.txt`, change: "added", added: 1, removed: 0 }, { path: "plain.txt", change: "added", added: 0, removed: 0 }] }],
        }, "/elsewhere");
        const place = shown.places![0]!;
        expect(JSON.stringify(place)).not.toContain(secret);
        expect(place.top![0]!.pathToken).toBeString();
        expect(place.top![1]).not.toHaveProperty("pathToken");
        // The handle resolves in the worktree's own folder, as the diff reader lists it there.
        expect(handles.resolve("path", realpathSync(wt("leaky")), place.top![0]!.pathToken)).toBe(`notes-${secret}.txt`);
    } finally {
        unregisterSecret(secret);
    }
});

test("reading a worktree runs none of the repository's programs: a clean filter on its dirty files never runs", async () => {
    const { base, cwd, wt, snapshots } = setup(["filtered"]);
    const marker = join(base, "filter-ran");
    // The repository asks for a filter on .txt files: one that would leave a marker if anything ran it.
    git(cwd, ["config", "filter.mark.clean", `sh -c 'touch "${marker}"; cat'`]);
    git(cwd, ["config", "filter.mark.process", `sh -c 'touch "${marker}"'`]);
    write(wt("filtered"), ".gitattributes", "*.txt filter=mark\n");
    await snapshots.begin(1, "edit a filtered file");
    snapshots.reach([wt("filtered")]);
    write(wt("filtered"), "a.txt", "one\ntwo\nthree\n");
    write(wt("filtered"), "b.txt", "new\n");
    await snapshots.end();
    expect(await Bun.file(marker).exists()).toBe(false);
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places?.map((p) => p.branch)).toEqual(["agent/filtered"]);
});

for (const reach of [false, true]) test(`a worktree's folder swapped for a link to another repository isn't read (${reach ? "reached" : "not reached"})`, async () => {
    const { base, cwd, wt, snapshots } = setup(["swapped"]);
    const other = join(base, "other-repo");
    mkdirSync(other, { recursive: true });
    git(other, ["init", "-q", "-b", "main"]);
    write(other, "private.txt", "someone else's\n");
    git(other, ["add", "-A"]);
    git(other, ["commit", "-q", "-m", "Other"]);
    git(cwd, ["worktree", "lock", wt("swapped")]);
    await snapshots.begin(1, "swap it");
    rmSync(wt("swapped"), { recursive: true, force: true });
    symlinkSync(other, wt("swapped"));
    write(other, "more.txt", "changed\n");
    if (reach) snapshots.reach([join(wt("swapped"), "more.txt")]);
    await snapshots.end();
    const info = await snapshots.changes({ scope: "turn", turnId: 1 });
    expect(JSON.stringify(info.places ?? [])).not.toContain("private.txt");
    expect(JSON.stringify(info.places ?? [])).not.toContain("more.txt");
});

test("a file untracked but kept (git rm --cached) isn't counted twice: the place is counted as the diff reader shows it", async () => {
    const { wt, snapshots } = setup(["untracked"]);
    await snapshots.begin(1, "stop tracking a file");
    snapshots.reach([wt("untracked")]);
    git(wt("untracked"), ["rm", "-q", "--cached", "a.txt"]);
    write(wt("untracked"), "a.txt", "one\ntwo\nthree\n");
    await snapshots.end();
    const place = (await snapshots.changes({ scope: "turn", turnId: 1 })).places?.[0];
    // Worked in (its index changed); the file once, as on disk against main, not a deletion plus an addition.
    expect(place?.branch).toBe("agent/untracked");
    expect(place?.files).toBe(1);
    expect((place?.top ?? []).filter((f) => f.path === "a.txt")).toHaveLength(1);
});

test("a turn's places are kept: reopened, the session shows them as they were", async () => {
    const { cwd, dir, wt, snapshots } = setup(["home"]);
    await snapshots.begin(1, "port the home screen");
    snapshots.reach([wt("home")]);
    work(wt("home"), "home");
    await snapshots.end();
    // Later work on the branch doesn't change what the turn recorded.
    write(wt("home"), "later.txt", "after the turn\n");
    const reopened = new TurnSnapshots(dir, cwd);
    const info = await reopened.changes({ scope: "turn", turnId: 1 });
    expect(info.places?.map((p) => [p.branch, p.files, p.commits])).toEqual([["agent/home", 2, 1]]);
});

test("a tracked file deleted in a reached worktree during the turn counts as work in it", async () => {
    const { wt, snapshots } = setup(["trim"]);
    await snapshots.begin(1, "delete a file");
    snapshots.reach([join(wt("trim"), "a.txt")]);
    rmSync(join(wt("trim"), "a.txt"));
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places?.map((p) => [p.branch, p.files])).toEqual([["agent/trim", 1]]);
});

test("a reached worktree that changed only before the turn began isn't worked in by it", async () => {
    const { wt, snapshots } = setup(["earlier"]);
    write(wt("earlier"), "a.txt", "one\ntwo\nbefore\n");
    write(wt("earlier"), "new.txt", "made before\n");
    await Bun.sleep(20);
    await snapshots.begin(1, "only look");
    snapshots.reach([wt("earlier")]);
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 1 })).places).toBeUndefined();
});

test("a worktree's HEAD read from its files is what git says: on a branch, detached, packed, and with no commits yet", async () => {
    const { headOf } = await import("../src/agent/turn-places");
    const { cwd, wt } = setup(["side"]);
    const said = (dir: string) => {
        let oid = "", ref = "";
        try { oid = git(dir, ["rev-parse", "--verify", "-q", "HEAD"]).trim(); } catch {}
        try { ref = git(dir, ["symbolic-ref", "-q", "HEAD"]).trim(); } catch {}
        return { oid, ref };
    };
    const gitDir = (dir: string) => git(dir, ["rev-parse", "--absolute-git-dir"]).trim();
    expect(await headOf(gitDir(cwd))).toEqual(said(cwd));
    expect(await headOf(gitDir(wt("side")))).toEqual(said(wt("side")));
    git(cwd, ["pack-refs", "--all"]);
    expect(await headOf(gitDir(wt("side")))).toEqual(said(wt("side")));
    git(wt("side"), ["checkout", "-q", "--detach"]);
    expect(await headOf(gitDir(wt("side")))).toEqual(said(wt("side")));
    git(cwd, ["checkout", "-q", "--orphan", "empty"]);
    expect(await headOf(gitDir(cwd))).toEqual(said(cwd));
});

/**
 * A pipe at `path`. With `ms`, its other end is opened from another process that long after (a read here that waits
 * on it may have stopped this one). Disposed: whatever still waits on it is let go of, and it's gone.
 */
function pipeAt(path: string, ms?: number) {
    rmSync(path, { force: true });
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    const release = ms === undefined ? undefined : Bun.spawn(["sh", "-c", `sleep ${ms / 1000}; exec 3<>"$0"`, path]);
    return {
        [Symbol.dispose]: () => {
            release?.kill();
            for (let i = 0; i < 16; i++) try { closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK)); } catch {}
            rmSync(path, { force: true });
        },
    };
}

const within = (work: Promise<unknown>, ms: number) => Promise.race([work.then(() => "done"), Bun.sleep(ms).then(() => "stuck")]);

for (const [what, at] of [["HEAD", (gitDir: string, common: string) => join(gitDir, "HEAD")], ["branch", (_: string, common: string) => join(common, "refs/heads/agent/side")], ["commondir", (gitDir: string) => join(gitDir, "commondir")], ["packed-refs", (_: string, common: string) => join(common, "packed-refs")]] as const) {
    test(`a pipe where a worktree's ${what} file should be: its HEAD isn't read from the files, and other reads aren't held up`, async () => {
        if (process.platform === "win32") return;
        const { headOf, movedSince, token } = await import("../src/agent/turn-places");
        const { cwd, wt } = setup(["side"]);
        const gitDir = git(wt("side"), ["rev-parse", "--absolute-git-dir"]).trim(), common = join(cwd, ".git");
        // Packed: the branch's own file is gone, and packed-refs is read for it.
        if (what === "packed-refs") git(cwd, ["pack-refs", "--all"]);
        using _ = pipeAt(at(gitDir, common));
        const w = { path: wt("side"), main: false, real: wt("side"), gitDir };
        // More than the threads that read files for the whole server.
        expect(await within(Promise.all([1, 2, 3, 4, 5, 6].map(() => headOf(gitDir))), 2000)).toBe("done");
        expect(await headOf(gitDir)).toBeUndefined();
        expect(await within(Promise.all([1, 2, 3, 4, 5, 6].map(() => movedSince(w, 0n))), 2000)).toBe("done");
        // Git's asked instead, within the token's time.
        expect(await within(Promise.all([1, 2, 3, 4, 5, 6].map(() => token(w, Date.now() + 1500))), 4000)).toBe("done");
        expect(await within(readFile(join(cwd, "a.txt")), 2000)).toBe("done");
    }, 30_000);
}

test("a pipe where a linked worktree's .git file should be doesn't stop the server while the worktrees are listed", async () => {
    if (process.platform === "win32") return;
    const { WorktreeList } = await import("../src/agent/turn-places");
    const { cwd, wt } = setup(["side"]);
    using _ = pipeAt(join(wt("side"), ".git"), 3000);
    const started = Date.now();
    const list = await new WorktreeList().get(cwd, Date.now() + 5000);
    expect(list?.map((w) => w.path)).toEqual([cwd, wt("side")]);
    // Waiting on the pipe, nothing else in the server would run until it's let go of.
    expect(Date.now() - started).toBeLessThan(2000);
}, 30_000);

test("a worktree's review keeps a renamed file as a rename, and nothing through a folder swapped for a link", async () => {
    const { wt, snapshots, base } = setup(["home"]);
    write(wt("home"), "lib/a.txt", "tracked\n");
    git(wt("home"), ["add", "-A"]);
    git(wt("home"), ["commit", "-q", "-m", "Lib"]);
    await snapshots.begin(1, "rename it");
    snapshots.reach([wt("home")]);
    git(wt("home"), ["mv", "a.txt", "b.txt"]);
    await snapshots.end();
    const place = snapshots.list().find((t) => t.id === 1)!.places![0]!;
    expect(place.frozen?.["b.txt"]?.f).toBe("a.txt");
    const review = await snapshots.placeDiff(place, 1, wt("home"), {});
    expect(review.files.map((f) => [f.path, f.change, f.from])).toEqual([["b.txt", "renamed", "a.txt"]]);
    // A tracked folder swapped for a link to outside: nothing read through it.
    const outside = join(base, "outside");
    await snapshots.begin(2, "swap a folder");
    snapshots.reach([wt("home")]);
    write(outside, "a.txt", "not the worktree's\n");
    rmSync(join(wt("home"), "lib"), { recursive: true });
    symlinkSync(outside, join(wt("home"), "lib"));
    await snapshots.end();
    const swapped = snapshots.list().find((t) => t.id === 2)!.places![0]!;
    expect(swapped.paths).toContain("lib/a.txt");
    expect(swapped.frozen).toBeUndefined();
});

test("a worktree made by hand before a turn that only ran commands there isn't its place: earlier commits there aren't its", async () => {
    const { base, cwd, snapshots } = setup();
    write(cwd, "b.txt", "b\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "Second"]);
    await snapshots.begin(1, "edit here");
    snapshots.reach([join(cwd, "a.txt")], "file");
    write(cwd, "a.txt", "one\ntwo\nthree\n");
    await snapshots.end();
    // Once the folder's watch has had its say on that edit: the next turn starts from this capture without looking again.
    await Bun.sleep(400);
    await snapshots.prepare();
    // Between turns, by hand: a worktree outside the folder, with two commits of its own.
    const other = join(base, "by-hand");
    git(cwd, ["worktree", "add", "-q", "-b", "theirs", other, "HEAD~1"]);
    git(other, ["reset", "-q", "--hard", "main"]);
    const fifty = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n") + "\n";
    for (const name of ["x.txt", "y.txt"]) {
        write(other, name, fifty);
        git(other, ["add", "-A"]);
        git(other, ["commit", "-q", "-m", `Add ${name}`]);
    }
    await Bun.sleep(1100);
    // A turn that only looks there (git status, git log) and writes a temporary file it removes.
    const look = async (id: number) => {
        await snapshots.begin(id, "look there");
        snapshots.reach([other]);
        git(other, ["status", "--short"]);
        git(other, ["log", "--oneline"]);
        write(other, "tmp.txt", "tmp\n");
        rmSync(join(other, "tmp.txt"));
        await snapshots.end();
    };
    await look(2);
    // Its start, taken again from the last capture, lists the worktree made since.
    expect(Object.keys(snapshots.list().find((t) => t.id === 2)!.start.places ?? {})).toContain(other);
    expect((await snapshots.changes({ scope: "turn", turnId: 2 })).places).toBeUndefined();
    expect(await snapshots.workedIn()).toBeUndefined();
    await look(3);
    expect((await snapshots.changes({ scope: "turn", turnId: 3 })).places).toBeUndefined();
    // A turn whose edit there it commits: its file, from where HEAD was as it began (not the earlier commits).
    await Bun.sleep(400);
    await snapshots.prepare();
    const before4 = git(other, ["rev-parse", "HEAD"]).trim();
    await snapshots.begin(4, "edit there");
    // (A commit in the second the turn began is taken as before it.)
    await Bun.sleep(1100);
    snapshots.reach([join(other, "x.txt")], "file");
    write(other, "x.txt", fifty + "more\n");
    git(other, ["commit", "-q", "-am", "More"]);
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 4 })).places?.map((p) => [p.branch, p.from, p.files, p.added, p.removed])).toEqual([["theirs", before4, 1, 1, 0]]);
    // One the turn makes itself, a second or more after it began: everything on it from where it was made.
    await Bun.sleep(400);
    await snapshots.prepare();
    await snapshots.begin(5, "make one");
    await Bun.sleep(1100);
    const mine = join(base, "made-by-turn");
    snapshots.reach([mine]);
    git(cwd, ["worktree", "add", "-q", "-b", "mine", mine, "main"]);
    write(mine, "z.txt", "z\n");
    git(mine, ["add", "-A"]);
    git(mine, ["commit", "-q", "-m", "Add z"]);
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 5 })).places?.map((p) => [p.branch, p.files, p.commits])).toEqual([["mine", 1, 1]]);
}, 20_000);

test("a turn started from a capture taken before a worktree was made by hand doesn't take that worktree's earlier commits", async () => {
    const { base, cwd, snapshots } = setup();
    await snapshots.begin(1, "first");
    await snapshots.end();
    // The next prompt's capture, taken while it waits to go; meanwhile a worktree is made by hand, with a commit.
    const prepared = await snapshots.prepare();
    const other = join(base, "after-prepare");
    git(cwd, ["worktree", "add", "-q", "-b", "later", other]);
    work(other, "earlier");
    git(other, ["add", "-A"]);
    git(other, ["commit", "-q", "-m", "Earlier"]);
    await Bun.sleep(1100);
    await snapshots.beginWith(2, "look there", prepared);
    snapshots.reach([other]);
    write(other, "tmp.txt", "tmp\n");
    rmSync(join(other, "tmp.txt"));
    await snapshots.end();
    expect((await snapshots.changes({ scope: "turn", turnId: 2 })).places).toBeUndefined();
    expect(await snapshots.workedIn()).toBeUndefined();
});

test("when a worktree was made is its reflog's first entry, the one git worktree add writes with no message", async () => {
    const { madeAt } = await import("../src/agent/turn-places");
    const { base, cwd } = setup();
    const other = join(base, "dated");
    const from = Math.floor(Date.now() / 1000);
    git(cwd, ["worktree", "add", "-q", "-b", "dated", other]);
    work(other, "later");
    const at = await madeAt({ path: other, main: false, real: other, gitDir: join(cwd, ".git", "worktrees", "dated") });
    expect(at).toBeGreaterThanOrEqual(from);
    expect(at).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(await madeAt({ path: other, main: false, real: other, gitDir: join(base, "nowhere") })).toBeUndefined();
});
