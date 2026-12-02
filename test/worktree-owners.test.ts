// A session owns the worktrees it made (worktree-owners.ts): one that appeared while its call ran and that the call
// names. Noted as the call ends, matched the same way from an older session's saved calls when it's opened; the
// header counts an owned worktree's whole branch, and a turn's card lists only owned worktrees.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { startMockLlm } = await import("../scripts/mock-llm");
const { Engine } = await import("../src/server/engine");
const { Session } = await import("../src/agent/session");
const { storedFirst } = await import("../src/server/runtime");
const { madeWorktrees, madeBy, madeByHow, namesWorktree, commonDirOf, lastMoved, worktreeNow, onBranchOfItsOwn, claim, madeBySession } = await import("../src/agent/worktree-owners");
const { gitArgv, gitEnv } = await import("../src/util/git");
import type { SessionSnapshot } from "../src/server/protocol";

const mock = startMockLlm({ delayMs: 0 });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));
// The mock model reads its prompt in lower case: so are the folders its commands name.
const folders = join(realpathSync(tmpdir()), `cavvy-own-${Math.random().toString(36).slice(2)}`);
afterAll(() => {
    mock.stop();
    iso.cleanup();
    rmSync(folders, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(gitArgv(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Cavvy Test", "-c", "user.email=test@example.invalid", ...args]), { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
}

/** A repository on main, in a folder of its own (worktrees go beside it). */
function repo(name: string) {
    const base = join(folders, name);
    const main = join(base, "repo");
    mkdirSync(main, { recursive: true });
    git(main, "init", "-b", "main");
    writeFileSync(join(main, "readme.txt"), "hello\n");
    git(main, "add", "-A");
    git(main, "commit", "-m", "Initial commit");
    return { base, main };
}

async function until(fn: () => boolean, ms = 15_000) {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await Bun.sleep(20);
}

function client(engine: InstanceType<typeof Engine>) {
    const c = { subs: new Set<string>(), send() {} };
    engine.clients.add(c as never);
    return c as never;
}

/** Sends `text` and waits for the turn's end, allowing what it asks to run. */
async function send(engine: InstanceType<typeof Engine>, c: never, rt: any, text: string) {
    const had = rt.session.messages.length;
    await engine.handle(c, "session.send", { id: rt.id, text });
    const end = Date.now() + 15_000;
    while (!(rt.idle && rt.session.messages.length > had + 1) && Date.now() < end) {
        for (const it of rt.view.state.interactions ?? []) if (it.kind === "permission") await engine.handle(c, "session.respond", { id: rt.id, interactionId: it.id, response: { kind: "permission", choice: "yes" } });
        await Bun.sleep(20);
    }
}

/** A session in `cwd` that runs `command` in one turn (the mock model's "justrun"). */
async function runIn(engine: InstanceType<typeof Engine>, cwd: string, command: string, before?: (rt: any) => void) {
    const c = client(engine);
    const snap = (await engine.handle(c, "session.create", { cwd })) as SessionSnapshot;
    const id = snap.state.id;
    const rt = engine.runtimes.get(id)! as any;
    before?.(rt);
    await send(engine, c, rt, `justrun: ${command}`);
    return { id, rt, c };
}

describe("madeWorktrees", () => {
    test("lists a repository's linked worktrees with when git made them and their branch, from any of its folders", async () => {
        const { base, main } = repo("list");
        expect(await madeWorktrees(main)).toEqual([]);
        const before = Date.now();
        git(main, "worktree", "add", "-q", "-b", "feat/a", join(base, "wt-a"));
        const after = Date.now();
        const listed = await madeWorktrees(main);
        expect(listed.map((w) => [w.path, w.branch])).toEqual([[join(base, "wt-a"), "feat/a"]]);
        // To the ms, between the moments around `git worktree add` (a file's time is a little behind the clock).
        expect(listed[0]!.at).toBeGreaterThanOrEqual(before - 50);
        expect(listed[0]!.at).toBeLessThanOrEqual(after);
        // Read again once one is added; the same from a subfolder and from a linked worktree.
        git(main, "worktree", "add", "-q", "-b", "feat/b", join(base, "wt-b"));
        mkdirSync(join(main, "src"));
        expect((await madeWorktrees(join(main, "src"))).map((w) => w.branch).sort()).toEqual(["feat/a", "feat/b"]);
        expect(await commonDirOf(join(base, "wt-a"))).toBe(join(main, ".git"));
        expect((await madeWorktrees(join(base, "wt-a"))).length).toBe(2);
        // When its HEAD last moved: a commit there, after it was made.
        const b = (await madeWorktrees(main)).find((w) => w.branch === "feat/b")!;
        expect(await lastMoved(b)).toBeGreaterThanOrEqual(b.at);
        await Bun.sleep(20);
        const committed = Date.now();
        git(join(base, "wt-b"), "commit", "-q", "--allow-empty", "-m", "work");
        expect(await lastMoved(b)).toBeGreaterThanOrEqual(committed - 50);
        // As it is now, from git's files: its branch, or detached its commit; not once its folder is another repository.
        expect(await worktreeNow(b)).toEqual({ path: join(base, "wt-b"), branch: "feat/b" });
        git(join(base, "wt-b"), "checkout", "-q", "--detach");
        expect(await worktreeNow(b)).toEqual({ path: join(base, "wt-b"), head: git(join(base, "wt-b"), "rev-parse", "HEAD") });
        git(join(base, "wt-b"), "checkout", "-q", "feat/b");
        // The project opened by a linked path: the same worktree.
        symlinkSync(main, join(base, "linked"));
        const viaLink = (await madeWorktrees(join(base, "linked"))).find((w) => w.branch === "feat/b")!;
        expect(viaLink.gitDir).toStartWith(join(base, "linked"));
        expect((await worktreeNow(viaLink))?.branch).toBe("feat/b");
        // One removed is gone from it.
        git(main, "worktree", "remove", join(base, "wt-a"));
        expect((await madeWorktrees(main)).map((w) => w.branch)).toEqual(["feat/b"]);
        // Its folder deleted and another repository made there (git lists it till it's pruned): not that worktree.
        rmSync(join(base, "wt-b"), { recursive: true, force: true });
        mkdirSync(join(base, "wt-b"));
        git(join(base, "wt-b"), "init", "-q");
        expect(await worktreeNow(b)).toBeUndefined();
        // Outside a repository: none.
        expect(await madeWorktrees(realpathSync(iso.home))).toEqual([]);
    });
});

describe("onBranchOfItsOwn", () => {
    test("a branch made with the worktree from the main branch; not one there already, nor one from another branch", async () => {
        const { base, main } = repo("own-branch");
        git(main, "branch", "feat/old");
        git(main, "worktree", "add", "-q", "-b", "feat/side", join(base, "side"));
        git(join(base, "side"), "commit", "-q", "--allow-empty", "-m", "side work");
        // Branches made a while before their worktrees (a reflog's time is to the second).
        await Bun.sleep(3100);
        git(main, "worktree", "add", "-q", "-b", "feat/new", join(base, "new"));
        git(main, "worktree", "add", "-q", join(base, "old"), "feat/old");
        git(main, "worktree", "add", "-q", "-b", "feat/on-side", join(base, "on-side"), "feat/side");
        const made = await madeWorktrees(main);
        const at = (name: string) => made.find((w) => w.path === join(base, name))!;
        expect(await onBranchOfItsOwn(at("new"), "feat/new")).toBe(true);
        // On a branch that was there already: its earlier commits aren't the session's.
        expect(await onBranchOfItsOwn(at("old"), "feat/old")).toBe(false);
        // A new branch, from another's: that one's commits aren't either.
        expect(await onBranchOfItsOwn(at("on-side"), "feat/on-side")).toBe(false);
        // One made since in its worktree, from a commit made there: its own; from another's commit there: not.
        git(join(base, "new"), "commit", "-q", "--allow-empty", "-m", "its work");
        git(join(base, "new"), "checkout", "-q", "-b", "feat/new-2");
        expect(await onBranchOfItsOwn(at("new"), "feat/new-2")).toBe(true);
        git(join(base, "on-side"), "checkout", "-q", "-b", "feat/on-side-2");
        expect(await onBranchOfItsOwn(at("on-side"), "feat/on-side-2")).toBe(false);
    });
});

describe("madeBy", () => {
    const w = { path: "/r/wt-pricing", at: 10_000, branch: "feat/pricing", gitDir: "/r/.git/worktrees/wt-pricing" };
    test("a worktree made while the call ran, that it names by its folder's or its branch's name", () => {
        const call = (text: string, start = 9_000, end = 11_000) => ({ start, end, text: () => text });
        expect(madeBy([w], [call("git worktree add ../wt-pricing -b x")])).toEqual([w]);
        expect(madeBy([w], [call("git worktree add -b feat/pricing ../somewhere")])).toEqual([w]);
        // EnterWorktree's result says where it made it.
        expect(madeBy([w], [call('{}\nCreated worktree at /r/wt-pricing on branch feat/pricing')])).toEqual([w]);
        // Not named: another session's, or a terminal's, made meanwhile.
        expect(madeBy([w], [call("bun test")])).toEqual([]);
        // Named, but made before it began or after it ended (a moment's slack either way).
        expect(madeBy([w], [call("cd ../wt-pricing && git status", 13_000, 20_000)])).toEqual([]);
        expect(madeBy([w], [call("ls ../wt-pricing", 0, 7_000)])).toEqual([]);
        expect(madeBy([w], [call("ls ../wt-pricing", 10_800, 12_000)])).toEqual([w]);
        expect(madeBy([w], [call("ls ../wt-pricing", 11_500, 12_000)])).toEqual([]);
    });

    test("how much a call says it made it: git asked to add it, asked for by name, only printed; a listing made none", () => {
        const other = { path: "/r/wt-other", at: 10_000, branch: "feat/other", gitDir: "/r/.git/worktrees/wt-other" };
        const call = (asked: string, printed = "") => ({ start: 9_000, end: 11_000, text: () => `${asked}\n${printed}`, asked: () => asked });
        const ranks = (asked: string, printed = "") => madeByHow([w, other], [call(asked, printed)]).map((m) => [m.made.path, m.rank]);
        expect(ranks('{"command":"git worktree add -q -b feat/pricing ../wt-pricing main && ls ../wt-other"}')).toEqual([["/r/wt-pricing", 3], ["/r/wt-other", 2]]);
        expect(ranks('{"command":"git worktree add --detach /r/wt-pricing"}')).toEqual([["/r/wt-pricing", 3]]);
        // Its new branch says which, whatever the folder is written as.
        expect(ranks('{"command":"git worktree add -b feat/pricing \\"$DIR\\""}', "Preparing worktree (new branch 'feat/pricing')")).toEqual([["/r/wt-pricing", 3]]);
        // A script made it: only what it printed says where.
        expect(ranks('{"command":"sh mk.sh"}', "made /r/wt-pricing")).toEqual([["/r/wt-pricing", 1]]);
        // Named, not added.
        expect(ranks('{"command":"ls ../wt-pricing"}')).toEqual([["/r/wt-pricing", 2]]);
        // A listing prints one another session is making.
        expect(ranks('{"command":"git worktree list"}', "/r  abc1234 [main]\n/r/wt-pricing  abc1234 [feat/pricing]")).toEqual([]);
    });

    test("the note of who made it goes to the first, but gives way to a call that says more", async () => {
        const dir = join(realpathSync(tmpdir()), `cavvy-claim-${process.pid}-${Date.now()}`);
        mkdirSync(dir, { recursive: true });
        try {
            expect(await claim(dir, "printed", 1)).toBe(true);
            expect(await claim(dir, "printed-too", 1)).toBe(false);
            expect(await madeBySession(dir)).toEqual({ id: "printed", rank: 1 });
            expect(await claim(dir, "named", 2)).toBe(true);
            expect(await claim(dir, "added", 3)).toBe(true);
            expect(await claim(dir, "named", 2)).toBe(false);
            expect(await claim(dir, "added-too", 3)).toBe(false);
            expect(await madeBySession(dir)).toEqual({ id: "added", rank: 3 });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("two sessions note it at once, neither finding a note: the one whose call says more still has it", async () => {
        const dir = join(realpathSync(tmpdir()), `cavvy-claim-race-${process.pid}-${Date.now()}`);
        mkdirSync(dir, { recursive: true });
        try {
            // The one that asked git for it has looked (no note: its read is back before this goes on), and hasn't written
            // yet; the note of the one that only printed its name lands in between.
            const added = claim(dir, "added", 3);
            Bun.sleepSync(100);
            writeFileSync(join(dir, "cavvy-session"), "printed 1\n", { flag: "wx" });
            expect(await added).toBe(true);
            expect(await madeBySession(dir)).toEqual({ id: "added", rank: 3 });
            // The other way round, the weaker one finds it taken and leaves it.
            rmSync(join(dir, "cavvy-session"));
            const printed = claim(dir, "printed", 1);
            Bun.sleepSync(100);
            writeFileSync(join(dir, "cavvy-session"), "added 3\n", { flag: "wx" });
            expect(await printed).toBe(false);
            expect(await madeBySession(dir)).toEqual({ id: "added", rank: 3 });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("a path that ends at its folder, or its branch, not a folder of that name inside another path", () => {
        expect(namesWorktree("cd /r/wt-pricing && ls", w)).toBe(true);
        expect(namesWorktree('"../wt-pricing"', w)).toBe(true);
        expect(namesWorktree("cd /r/wt-pricing/src", { path: "/r/wt-pricing" })).toBe(false);
        // A generic folder name inside another path (a test run naming gui/src/…) isn't the worktree `src`.
        const src = { path: "/u/try/src" };
        expect(namesWorktree("bun test gui/src/lib/picked.test.ts", src)).toBe(false);
        expect(namesWorktree("git worktree add --detach ../try/src", src)).toBe(true);
        expect(namesWorktree("git worktree add --detach /u/other/src", src)).toBe(false);
        // Through a linked folder (/tmp for /private/tmp), and from a variable on.
        expect(namesWorktree("git worktree add /tmp/x", { path: "/private/tmp/x" })).toBe(true);
        expect(namesWorktree("M=$TMPDIR/main-base; git worktree add --detach $M", { path: "/var/t/main-base" })).toBe(true);
        // A variable standing for part of its name; not one that's all of it.
        expect(namesWorktree("for n in dialogs pages; do git worktree add -b r-$n ../remix-settings-$n; done", { path: "/u/remix-settings-pages" })).toBe(true);
        expect(namesWorktree("git worktree add $WT", { path: "/u/anything" })).toBe(false);
        expect(namesWorktree("cd /r/wt-pricing-2", w)).toBe(false);
        expect(namesWorktree("cd /r/old-wt-pricing", w)).toBe(false);
        expect(namesWorktree("git switch feat/pricing-v2", { path: "/r/x", branch: "feat/pricing" })).toBe(false);
        // A branch's name goes on past a slash; a folder's ends there.
        expect(namesWorktree("git switch feat/pricing/v2", { path: "/r/x", branch: "feat/pricing" })).toBe(false);
        expect(namesWorktree("git push origin feat/pricing", { path: "/r/x", branch: "feat/pricing" })).toBe(true);
    });
});

describe("Session.addMade", () => {
    test("is written once and read back; a fork doesn't take the original's", () => {
        const { main } = repo("records");
        const s = Session.create(main);
        s.push({ role: "user", content: [{ type: "text", text: "hi" }] });
        s.addMade("/r/wt", 5);
        s.addMade("/r/wt", 5);
        s.setMadeScanned();
        const again = Session.load(s.path);
        expect(again.made).toEqual([{ path: "/r/wt", at: 5 }]);
        expect(again.madeScanned).toBe(true);
        expect(readFileSync(s.path, "utf-8").split("\n").filter((l) => l.includes('"made"')).length).toBe(1);
        const copy = again.fork({ persist: false });
        expect(copy.made).toEqual([]);
        // Another session's after all: off its record, and still off when it's read back.
        s.addMade("/r/kept", 6);
        s.dropMade("/r/wt", 5);
        expect(s.made).toEqual([{ path: "/r/kept", at: 6 }]);
        const third = Session.load(s.path);
        expect(third.made).toEqual([{ path: "/r/kept", at: 6 }]);
        third.release();
        s.release();
        again.release();
        copy.release();
    });
});

describe("a session's own worktrees", () => {
    test("one its command made is its own: the header names it and counts its branch; another made meanwhile isn't", async () => {
        const { base, main } = repo("live");
        const engine = new Engine();
        try {
            const theirs = join(base, "theirs");
            // Another made by someone else while this session's command runs: not named by it.
            const { rt } = await runIn(engine, main, `sleep 1 && git worktree add -q -b feat/own ${join(base, "own")} && echo ours > ${join(base, "own", "ours.txt")}`, (rt) => {
                const started = setInterval(() => {
                    if (!rt.view.turns.at(-1)?.blocks.some((b: { t: string; status?: string }) => b.t === "tool" && b.status === "running")) return;
                    clearInterval(started);
                    git(main, "worktree", "add", "-q", "-b", "feat/theirs", theirs);
                }, 10);
            });
            expect((await madeWorktrees(main)).map((w) => w.branch).sort()).toEqual(["feat/own", "feat/theirs"]);
            await until(() => rt.session.made.length > 0);
            expect(rt.session.made.map((m: { path: string }) => m.path)).toEqual([join(base, "own")]);
            await until(() => rt.view.state.workedIn !== undefined);
            // Its turn recorded what it did there: that's counted (not its branch whole, `owned`).
            expect(rt.view.state.workedIn).toEqual({ path: join(base, "own"), branch: "feat/own" });
            // One it made detached (to look at a commit): its own, but what's counted there is what it changed.
            const look = join(base, "look");
            await send(engine, client(engine), rt, `justrun: git worktree add -q --detach ${look} && echo seen > ${join(look, "seen.txt")}`);
            await until(() => rt.session.made.length === 2);
            await until(() => rt.view.state.workedIn?.path === look);
            expect(rt.view.state.workedIn).toEqual({ path: look, head: git(look, "rev-parse", "HEAD") });
            // Its folder deleted (git lists it till it's pruned): not one to show.
            rmSync(join(base, "own"), { recursive: true, force: true });
            expect((await rt.owned()).map((o: { path: string }) => o.path)).toEqual([look]);
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("a turn's card lists only the worktrees the session made; a session that made none lists every one it reached", async () => {
        const { base, main } = repo("cards");
        const theirs = join(base, "theirs");
        git(main, "worktree", "add", "-q", "-b", "feat/theirs", theirs);
        // Made a while before: not as one of this session's calls ran.
        await Bun.sleep(1200);
        const engine = new Engine();
        try {
            // It makes one, and writes in another's too (that one was there already: not its).
            const own = join(base, "own");
            const { rt } = await runIn(engine, main, `git worktree add -q -b feat/own ${own} && echo ours > ${join(own, "ours.txt")} && echo also > ${join(theirs, "also.txt")}`);
            await until(() => rt.session.made.length > 0);
            const turn = rt.turnSnapshots().list().at(-1);
            const info = await rt.gitChanges({ scope: "turn", turnId: turn.id });
            expect(info.places.map((p: { branch: string }) => p.branch)).toEqual(["feat/own"]);
            // Removed since: it was its own as the turn ran.
            git(main, "worktree", "remove", "--force", own);
            expect((await rt.gitChanges({ scope: "turn", turnId: turn.id })).places.map((p: { branch: string }) => p.branch)).toEqual(["feat/own"]);

            // One that made none: as before, every worktree it worked in.
            const other = await runIn(engine, main, `echo more > ${join(theirs, "more.txt")}`);
            const t2 = other.rt.turnSnapshots().list().at(-1);
            const info2 = await other.rt.gitChanges({ scope: "turn", turnId: t2.id });
            expect(info2.places.map((p: { branch: string }) => p.branch)).toEqual(["feat/theirs"]);
            expect(other.rt.session.made).toEqual([]);

            // Gone, with no record of it: who made it can't be told any more (an old session's, removed before its
            // calls were read), so the first session's card lists it again, as main did.
            git(main, "worktree", "remove", "--force", theirs);
            expect((await rt.gitChanges({ scope: "turn", turnId: turn.id })).places.map((p: { branch: string }) => p.branch).sort()).toEqual(["feat/own", "feat/theirs"]);
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("a worktree says which session made it: another session's commands and commits there aren't its work", async () => {
        const { base, main } = repo("claims");
        const engine = new Engine();
        try {
            const own = join(base, "own");
            const a = await runIn(engine, main, `git worktree add -q -b feat/own ${own} && echo ours > ${join(own, "ours.txt")}`);
            await until(() => a.rt.session.made.length > 0);
            const entry = (await madeWorktrees(main)).find((w) => w.path === own)!;
            let by: string | undefined;
            const end = Date.now() + 5000;
            while (!(by = (await madeBySession(entry.gitDir))?.id) && Date.now() < end) await Bun.sleep(20);
            expect(by).toBe(a.id);
            // Kept by the first to make it.
            await claim(entry.gitDir, "another-session");
            expect(await madeBySession(entry.gitDir)).toMatchObject({ id: a.id, rank: 3 });

            // Another session (it made no worktree) runs a command there that commits: the worktree's session's work, not its.
            const b = await runIn(engine, main, `cd ${own} && echo more > more.txt && git add . && git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -q -m more`);
            expect(git(own, "log", "--format=%s", "-1")).toBe("more");
            const turn = b.rt.turnSnapshots().list().at(-1);
            expect((await b.rt.gitChanges({ scope: "turn", turnId: turn.id })).places ?? []).toEqual([]);
            expect(b.rt.view.state.workedIn).toBeUndefined();

            // The session that made it: its work there is listed, as before.
            await send(engine, a.c, a.rt, `justrun: echo again > ${join(own, "again.txt")}`);
            const next = a.rt.turnSnapshots().list().at(-1);
            expect((await a.rt.gitChanges({ scope: "turn", turnId: next.id })).places.map((p: { branch: string }) => p.branch)).toEqual(["feat/own"]);
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("a worktree whose session this Cavvy home doesn't have is nobody's; a closed session's is still its", async () => {
        const { base, main } = repo("gone");
        // One made from another Cavvy home (its note names a session there), a while ago.
        const far = join(base, "far");
        git(main, "worktree", "add", "-q", "-b", "feat/far", far);
        writeFileSync(join((await madeWorktrees(main)).find((w) => w.path === far)!.gitDir, "cavvy-session"), "20260101-000000-elsewhere 3 some-other-folder\n");
        await Bun.sleep(1200);
        const engine = new Engine();
        const places = async (rt: any) => ((await rt.gitChanges({ scope: "turn", turnId: rt.turnSnapshots().list().at(-1).id })).places ?? []).map((p: { branch: string }) => p.branch);
        try {
            // What a command does there is listed, as where no session made the worktree.
            const b = await runIn(engine, main, `cd ${far} && echo more > more.txt && git add . && git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -q -m more`);
            expect(await places(b.rt)).toEqual(["feat/far"]);

            // One a session here made, closed since: still that session's (its file is looked for where its note says).
            const own = join(base, "own");
            const a = await runIn(engine, main, `git worktree add -q -b feat/own ${own} && echo ours > ${join(own, "ours.txt")}`);
            const entry = (await madeWorktrees(main)).find((w) => w.path === own)!;
            let by: Awaited<ReturnType<typeof madeBySession>>;
            const end = Date.now() + 5000;
            while (!(by = await madeBySession(entry.gitDir)) && Date.now() < end) await Bun.sleep(20);
            expect(by).toEqual({ id: a.id, rank: 3, keptIn: expect.stringMatching(/^[A-Za-z0-9-]+$/) });
            await engine.handle(a.c, "session.close", { id: a.id });
            await until(() => !engine.runtimes.has(a.id));
            expect(engine.runtimes.has(a.id)).toBe(false);
            await send(engine, b.c, b.rt, `justrun: echo more > ${join(own, "more.txt")}`);
            expect(await places(b.rt)).toEqual([]);

            // Deleted: nobody's from then on, though its note stays.
            await engine.handle(a.c, "session.delete", { id: a.id });
            expect((await madeBySession(entry.gitDir))?.id).toBe(a.id);
            await send(engine, b.c, b.rt, `justrun: echo again > ${join(own, "again.txt")}`);
            expect(await places(b.rt)).toEqual(["feat/own"]);
        } finally {
            await engine.stop();
        }
    }, 40_000);

    test("a session that only listed the worktrees while another made one doesn't take it", async () => {
        const { base, main } = repo("listed");
        const engine = new Engine();
        try {
            const own = join(base, "own");
            const open = async () => {
                const c = client(engine);
                const snap = (await engine.handle(c, "session.create", { cwd: main })) as SessionSnapshot;
                return { c, rt: engine.runtimes.get(snap.state.id)! as any };
            };
            const a = await open(), b = await open();
            // Its listing prints the new worktree's folder, and ends before the call that made it does.
            const listing = send(engine, b.c, b.rt, "justrun: sleep 1; git worktree list");
            await Bun.sleep(300);
            const making = send(engine, a.c, a.rt, `justrun: git worktree add -q -b feat/own ${own} && echo ours > ${join(own, "ours.txt")} && sleep 2`);
            await Promise.all([listing, making]);
            const entry = (await madeWorktrees(main)).find((w) => w.path === own)!;
            let by: Awaited<ReturnType<typeof madeBySession>>;
            const end = Date.now() + 5000;
            while (!((by = await madeBySession(entry.gitDir))?.id === a.rt.id && by.rank === 3) && Date.now() < end) await Bun.sleep(20);
            expect(by).toMatchObject({ id: a.rt.id, rank: 3 });
            await until(() => a.rt.view.state.workedIn?.path === own && b.rt.view.state.workedIn === undefined);
            expect(a.rt.view.state.workedIn).toEqual({ path: own, branch: "feat/own" });
            expect(b.rt.view.state.workedIn).toBeUndefined();
            expect(await b.rt.owned()).toEqual([]);
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("a session from before this was noted, built again from its logs, is matched from its calls' times there", async () => {
        const { base, main } = repo("backfill-logs");
        const own = join(base, "own");
        const engine = new Engine();
        let id: string;
        try {
            const r = await runIn(engine, main, `git worktree add -q -b feat/own ${own} && echo ours > ${join(own, "ours.txt")}`, (rt) => (rt.noteMade = () => undefined));
            id = r.id;
            expect(r.rt.session.made).toEqual([]);
            await engine.handle(r.c, "session.close", { id });
        } finally {
            await engine.stop();
        }
        const again = new Engine();
        try {
            await again.handle(client(again), "session.open", { id: id! });
            const rt = again.runtimes.get(id!)! as any;
            // Its calls as built from the logs: no start of their own.
            expect(rt.store).toBeUndefined();
            expect(rt.view.turns.flatMap((t: any) => t.blocks).find((b: any) => b.t === "tool")?.startedAt).toBeUndefined();
            await until(() => rt.session.madeScanned);
            expect(rt.session.made.map((m: { path: string }) => m.path)).toEqual([own]);
        } finally {
            await again.stop();
        }
    }, 30_000);

    test("a session from before this was noted is matched from its saved calls when it's opened, read from its store", async () => {
        const { base, main } = repo("backfill");
        const own = join(base, "own");
        const engine = new Engine();
        let id: string;
        const was = storedFirst.turns;
        try {
            // An older Cavvy: nothing noted as the call ended.
            const r = await runIn(engine, main, `git worktree add -q -b feat/own ${own} && echo ours > ${join(own, "ours.txt")}`, (rt) => (rt.noteMade = () => undefined));
            id = r.id;
            // Later turns, so the open reads the one that made it from the store only when asked.
            // More turns than are kept built (KEEP_BUILT), so its turns are put in its store as it closes.
            for (let i = 0; i < 30; i++) await send(engine, r.c, r.rt, `hi ${i}`);
            expect(r.rt.session.made).toEqual([]);
            await engine.handle(r.c, "session.close", { id });
        } finally {
            await engine.stop();
        }
        storedFirst.turns = 1;
        const again = new Engine();
        try {
            const c = client(again);
            // As a window opens it: its last turns, the rest read as they're asked for.
            await again.handle(c, "session.open", { id: id!, last: 5 });
            const rt = again.runtimes.get(id!)! as any;
            expect(rt.store?.partial).toBe(true);
            await until(() => rt.session.madeScanned);
            expect(rt.session.made.map((m: { path: string }) => m.path)).toEqual([own]);
            // The window's earlier turns are still read from where they were, as it asks for them.
            const unread = rt.unread.turns;
            expect(unread).toBeGreaterThan(0);
            rt.readStored(unread);
            expect(rt.view.turns.length).toBe(31);
            await until(() => rt.view.state.workedIn !== undefined);
            // Its turn there kept what it changed: that's counted, not its branch whole.
            expect(rt.view.state.workedIn).toEqual({ path: own, branch: "feat/own" });
        } finally {
            storedFirst.turns = was;
            await again.stop();
        }
    }, 40_000);
});
