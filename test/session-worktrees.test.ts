// The diff reader's worktree picker, server side: session.worktrees lists the
// session's repository's worktrees with how far each is ahead of and behind
// the main branch, and session.gitChanges reads another of them only when Git
// lists it.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join, posix, win32 } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { Engine } = await import("../src/server/engine");
const { gitArgv, gitEnv } = await import("../src/util/git");
const { committerTime, sameFolder } = await import("../src/server/session-worktrees");
const { gitChanges, samePath } = await import("../src/server/git-changes");
import type { AgentRun, GitChangesInfo, SessionSnapshot, SessionWorktreeInfo } from "../src/server/protocol";
afterAll(() => iso.cleanup());

function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(gitArgv(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Cavvy Test", "-c", "user.email=test@example.invalid", ...args]), { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
}

function repo(name: string) {
    const path = join(realpathSync(iso.home), name);
    mkdirSync(path);
    git(path, "init", "-b", "main");
    writeFileSync(join(path, "readme.txt"), "hello\n");
    git(path, "add", "-A");
    git(path, "commit", "-m", "Initial commit");
    return path;
}

/** A repository with a session in its main checkout and an agent's worktree that committed once and has an edit on top. */
async function setup(name: string) {
    const main = repo(name);
    const linked = join(realpathSync(iso.home), `${name} agent`);
    git(main, "worktree", "add", "-b", "agent/work", linked);
    writeFileSync(join(linked, "feature.txt"), "one\n");
    git(linked, "add", "-A");
    git(linked, "commit", "-m", "Add feature");
    writeFileSync(join(linked, "readme.txt"), "hello\nmore\n");
    // Something uncommitted in the main checkout too, which another worktree's view must not show.
    writeFileSync(join(main, "scratch.txt"), "main only\n");
    const engine = new Engine({ listModels: async () => [] });
    const client = { subs: new Set<string>(), send: () => {} };
    const snap = (await engine.handle(client, "session.create", { cwd: main })) as SessionSnapshot;
    const call = <T>(method: string, params: Record<string, unknown>) => engine.handle(client, method as any, { id: snap.state.id, ...params }) as Promise<T>;
    return { main, linked, engine, call };
}

describe("session.worktrees", () => {
    test("lists the repository's worktrees with the session's own marked, each one's lead on main and its last commit", async () => {
        const { main, linked, engine, call } = await setup("listing");
        try {
            const list = await call<SessionWorktreeInfo[]>("session.worktrees", {});
            expect(list.map((w) => [w.path, w.current, w.branch])).toEqual([
                [main, true, "main"],
                [linked, false, "agent/work"],
            ]);
            expect(list[0]).toMatchObject({ base: "main", ahead: 0, behind: 0 });
            expect(list[1]).toMatchObject({ base: "main", ahead: 1, behind: 0 });
            expect(Math.abs(list[1]!.committedAt! - Date.now())).toBeLessThan(120_000);
        } finally {
            await engine.stop();
        }
    });

    test("counts the main branch's commits a worktree lacks too: behind it, or ahead and behind at once", async () => {
        const { main, linked, engine, call } = await setup("behind");
        try {
            // A worktree cut where main was, then main moves on twice.
            const stale = join(realpathSync(iso.home), "behind stale");
            git(main, "worktree", "add", "-b", "stale", stale);
            for (const n of ["one", "two"]) {
                writeFileSync(join(main, `${n}.txt`), `${n}\n`);
                git(main, "add", `${n}.txt`);
                git(main, "commit", "-m", `Add ${n}`);
            }
            const list = await call<SessionWorktreeInfo[]>("session.worktrees", {});
            const at = (path: string) => list.find((w) => w.path === path);
            expect(at(main)).toMatchObject({ base: "main", ahead: 0, behind: 0 });
            expect(at(stale)).toMatchObject({ base: "main", ahead: 0, behind: 2 });
            expect(at(linked)).toMatchObject({ base: "main", ahead: 1, behind: 2 });
        } finally {
            await engine.stop();
        }
    });

    test("marks each worktree with the running sub-agents of every loaded session working in it", async () => {
        const { main, linked, engine, call } = await setup("agents");
        const client = { subs: new Set<string>(), send: () => {} };
        try {
            // Another session's sub-agent, working in the linked worktree, and one that finished there.
            const other = (await engine.handle(client, "session.create", { cwd: main })) as SessionSnapshot;
            const runs = (engine.runtimes.get(other.state.id) as any).view.agents as AgentRun[];
            const run = (id: string, status: AgentRun["status"], command: string): AgentRun => ({ id, turnId: "t", description: `Agent ${id}`, agentType: "general-purpose", status, startedAt: 0, toolCount: 1, tokens: 0, blocks: [{ t: "tool", id: `${id}-1`, name: "Bash", title: "Bash", input: { command }, status: "ok" }] });
            runs.push(run("busy", "running", `cd '${linked}' && bun test`), run("over", "done", `cd '${linked}'`), run("home", "waiting", `git -C '${main}' status`));
            const list = await call<SessionWorktreeInfo[]>("session.worktrees", {});
            expect(list.find((w) => w.path === linked)?.agents).toEqual([{ id: "busy", sessionId: other.state.id, description: "Agent busy", waiting: false }]);
            expect(list.find((w) => w.path === main)?.agents).toEqual([{ id: "home", sessionId: other.state.id, description: "Agent home", waiting: true }]);
        } finally {
            await engine.stop();
        }
    });

    test("a commit's committer time is read from its header, not its message", () => {
        const commit = "tree abc\nauthor A <a@x> 100 +0000\ncommitter C <c@x> 1700000000 -0500\n\ncommitter fake <f@x> 5 +0000\n";
        expect(committerTime(commit)).toBe(1_700_000_000_000);
        expect(committerTime("tree abc\n\nno header")).toBeUndefined();
    });
});

describe("who else wrote where a turn worked (Engine.othersIn)", () => {
    const tool = (id: string, name: string, input: Record<string, unknown>, startedAt: number, category?: string) => ({ t: "tool", id, name, title: name, input, status: "ok", startedAt, ...(category ? { category } : {}) });
    const turn = (id: string, blocks: unknown[], startedAt: number, endedAt?: number) => ({ id, blocks, status: endedAt ? "done" : "running", startedAt, ...(endedAt ? { endedAt } : {}) });

    test("another session's calls that could write there since the turn began; not its reads, not earlier ones, not the asker's side chat", async () => {
        const { main, linked, engine } = await setup("others");
        const client = { subs: new Set<string>(), send: () => {} };
        try {
            const self = [...engine.runtimes.values()][0]!;
            const there = (await engine.handle(client, "session.create", { cwd: linked })) as SessionSnapshot;
            const rt = engine.runtimes.get(there.state.id)!;
            const turns = (rt as any).view.turns as unknown[];
            const since = Date.now();
            // Open there and working, but only reading: not counted.
            turns.push(turn("t1", [tool("r1", "Read", { file_path: join(linked, "readme.txt") }, since + 1), tool("r2", "Bash", { command: "git status" }, since + 2), tool("r3", "Grep", { pattern: "x" }, since + 3, "read")], since));
            expect(engine.othersIn(self, [linked], since, [main, linked]).get(linked)).toBeUndefined();
            // A command there that could write, but before the turn began: not counted.
            turns.push(turn("t2", [tool("w0", "Bash", { command: "bun run build" }, since - 10)], since - 20, since - 5));
            expect(engine.othersIn(self, [linked], since, [main, linked]).get(linked)).toBeUndefined();
            // One since: counted, in its own folder (where it runs), not in the main checkout.
            turns.push(turn("t3", [tool("w1", "Bash", { command: "bun run build" }, since + 5)], since + 4));
            expect(engine.othersIn(self, [linked, main], since, [main, linked]).get(linked)?.who).toEqual([{ sessionId: there.state.id, label: "Untitled session" }]);
            expect(engine.othersIn(self, [linked, main], since, [main, linked]).get(main)).toBeUndefined();
            // A long command begun before the turn, still running during it, or ended since it began: counted.
            turns.splice(0, turns.length, turn("t4", [{ ...tool("w2", "Bash", { command: "bun run watch" }, since - 30), status: "running" }], since - 31));
            expect(engine.othersIn(self, [linked], since, [main, linked]).get(linked)?.who.map((o) => o.sessionId)).toEqual([there.state.id]);
            turns.splice(0, turns.length, turn("t5", [{ ...tool("w3", "Bash", { command: "bun run watch" }, since - 30), durationMs: 40 }], since - 31, since + 10));
            expect(engine.othersIn(self, [linked], since, [main, linked]).get(linked)?.who.map((o) => o.sessionId)).toEqual([there.state.id]);
            // One that ended before the turn began: not.
            turns.splice(0, turns.length, turn("t6", [{ ...tool("w4", "Bash", { command: "bun run build" }, since - 30), durationMs: 20 }], since - 31, since - 5));
            expect(engine.othersIn(self, [linked], since, [main, linked]).get(linked)).toBeUndefined();
            turns.splice(0, turns.length, turn("t3", [tool("w1", "Bash", { command: "bun run build" }, since + 5)], since + 4));
            // The asking session's own side chat is its own.
            rt.side = { of: self.id, context: [] } as any;
            expect(engine.othersIn(self, [linked], since, [main, linked]).get(linked)).toBeUndefined();
            rt.side = undefined;
            // The asker itself never counts.
            expect(engine.othersIn(rt, [linked], since, [main, linked]).get(linked)).toBeUndefined();
        } finally {
            await engine.stop();
        }
    });

    test("a sub-agent's file in a worktree nested in the main checkout is that worktree's, not the main checkout's", async () => {
        const { main, engine } = await setup("nested");
        const client = { subs: new Set<string>(), send: () => {} };
        try {
            const nested = join(main, ".claude", "worktrees", "fix");
            git(main, "worktree", "add", "-b", "agent/fix", nested);
            const self = [...engine.runtimes.values()][0]!;
            const elsewhere = (await engine.handle(client, "session.create", { cwd: main })) as SessionSnapshot;
            const since = Date.now();
            const agents = (engine.runtimes.get(elsewhere.state.id) as any).view.agents as AgentRun[];
            const agent = { id: "fixer", turnId: "t", description: "Fix the tests", agentType: "general-purpose", status: "running", startedAt: since, toolCount: 1, tokens: 0, blocks: [tool("e1", "Edit", { file_path: join(nested, "readme.txt"), old_string: "hello", new_string: "hi" }, since + 1)] } as unknown as AgentRun;
            agents.push(agent);
            const who = engine.othersIn(self, [main, nested], since, [main, nested]);
            expect(who.get(main)).toBeUndefined();
            // An edit: its file is theirs, nothing to warn of.
            expect(who.get(nested)).toEqual({ who: [], files: [join(nested, "readme.txt")] });
            // A command there: who ran it.
            (agent as any).blocks = [tool("e3", "Bash", { command: `cd '${nested}' && bun run fix` }, since + 1)];
            expect(engine.othersIn(self, [main, nested], since, [main, nested]).get(nested)?.who).toEqual([{ sessionId: elsewhere.state.id, agentId: "fixer", label: "Fix the tests" }]);
            // Only reading there, it's not counted at all.
            (agent as any).blocks = [tool("e2", "Read", { file_path: join(nested, "readme.txt") }, since + 2)];
            expect(engine.othersIn(self, [main, nested], since, [main, nested]).size).toBe(0);
        } finally {
            await engine.stop();
        }
    });
});

describe("session.gitChanges with a worktree", () => {
    test("reads another worktree's branch and uncommitted changes, not the session's folder", async () => {
        const { linked, engine, call } = await setup("reading");
        try {
            const branch = await call<GitChangesInfo>("session.gitChanges", { scope: "branch", worktree: linked });
            expect(branch.head?.branch).toBe("agent/work");
            expect(branch.base?.ref).toBe("main");
            expect(branch.files.map((f) => f.path).sort()).toEqual(["feature.txt", "readme.txt"]);
            expect(branch.turns).toBeUndefined();
            const uncommitted = await call<GitChangesInfo>("session.gitChanges", { scope: "uncommitted", worktree: linked });
            expect(uncommitted.files.map((f) => f.path)).toEqual(["readme.txt"]);
            // A file of it on its own, as the reader asks for one whose hunks were left out.
            const one = await call<GitChangesInfo>("session.gitChanges", { scope: "branch", worktree: linked, path: "feature.txt" });
            expect(one.files.map((f) => f.path)).toEqual(["feature.txt"]);
            // Its own folder, named as a worktree, is the session's view.
            const own = await call<GitChangesInfo>("session.gitChanges", { scope: "uncommitted" });
            expect(own.files.map((f) => f.path)).toEqual(["scratch.txt"]);
            // No turn recorded: the session's view has nothing to show, and every answer of its folder says so.
            expect(own.sessionShown).toBe(false);
            expect(await call<GitChangesInfo>("session.gitChanges", { scope: "session" })).toMatchObject({ scope: "session", files: [], snapshotAvailable: false, sessionShown: false });
            expect(branch.sessionShown).toBeUndefined();
        } finally {
            await engine.stop();
        }
    });

    test("a turn's place in another worktree reads as that turn: from where it began, only its files", async () => {
        const { linked, engine, call } = await setup("turn place");
        try {
            const id = [...engine.runtimes.keys()][0]!;
            const rt = engine.runtimes.get(id) as any;
            const { TurnSnapshots } = await import("../src/agent/turn-snapshots");
            const snapshots = TurnSnapshots.for(rt.session, rt.ws.cwd)!;
            await snapshots.begin(1, "edit the feature");
            snapshots.reach([join(linked, "feature.txt")], "file");
            writeFileSync(join(linked, "feature.txt"), "one\ntwo\n");
            // Another session there meanwhile.
            writeFileSync(join(linked, "theirs.txt"), "theirs\n");
            await snapshots.end();
            await snapshots.settled();
            const cp = snapshots.list().at(-1)!.id;
            const turn = await call<GitChangesInfo>("session.gitChanges", { scope: "turn", turnId: cp, worktree: linked });
            expect(turn.scope).toBe("turn");
            expect(turn.files.map((f) => [f.path, f.added, f.removed])).toEqual([["feature.txt", 1, 0]]);
            // Edited again later (another turn, another session): the turn's review still shows what it left.
            writeFileSync(join(linked, "feature.txt"), "one\ntwo\nthree\nfour\n");
            const later = await call<GitChangesInfo>("session.gitChanges", { scope: "turn", turnId: cp, worktree: linked });
            expect(later.files.map((f) => [f.path, f.added, f.removed])).toEqual([["feature.txt", 1, 0]]);
            expect(later.files[0]!.hunks.flatMap((h) => h.lines.map((l) => l.text))).not.toContain("three");
            // The turn's file names stay on the server: a place sent out has none (its listed files are redacted rows).
            const own = await call<GitChangesInfo>("session.gitChanges", { scope: "turn", turnId: cp });
            expect(own.places?.map((p) => [p.files, p.paths])).toEqual([[1, undefined]]);
            // Its branch, as before: everything on it.
            const branch = await call<GitChangesInfo>("session.gitChanges", { scope: "branch", worktree: linked });
            expect(branch.files.map((f) => f.path).sort()).toEqual(["feature.txt", "readme.txt", "theirs.txt"]);
            // A turn that didn't work there.
            await expect(call("session.gitChanges", { scope: "turn", turnId: cp + 1, worktree: linked })).rejects.toMatchObject({ code: "not_found" });
        } finally {
            await engine.stop();
        }
    });

    test("refuses any folder git doesn't list as one of the repository's worktrees", async () => {
        const { main, linked, engine, call } = await setup("refusing");
        const other = repo("refusing other repo");
        const inner = join(main, "inner");
        mkdirSync(inner);
        const plain = join(realpathSync(iso.home), "refusing plain");
        mkdirSync(plain);
        try {
            for (const worktree of [other, inner, plain, join(realpathSync(iso.home), "nowhere"), "/", "..", `${linked}/..`]) {
                await expect(call("session.gitChanges", { scope: "uncommitted", worktree })).rejects.toMatchObject({ code: "not_found" });
            }
            for (const worktree of ["", 7, "a\0b"]) {
                await expect(call("session.gitChanges", { scope: "uncommitted", worktree })).rejects.toMatchObject({ code: "invalid" });
            }
            // Turns are the session's own folder's.
            await expect(call("session.gitChanges", { scope: "last-turn", worktree: linked })).rejects.toMatchObject({ code: "invalid" });
            // So is the session's view, made of them.
            // This session there: nothing, where the session changed no files.
            expect(await call("session.gitChanges", { scope: "session", worktree: linked })).toMatchObject({ scope: "session", files: [], added: 0, removed: 0 });
            // A link to a listed worktree reads that worktree, as git records it.
            const link = join(realpathSync(iso.home), "refusing link");
            symlinkSync(linked, link);
            expect((await call<GitChangesInfo>("session.gitChanges", { scope: "uncommitted", worktree: link })).files.map((f) => f.path)).toEqual(["readme.txt"]);
        } finally {
            await engine.stop();
        }
    });

    test("a registered worktree whose folder now leads somewhere else is refused: another repository, or another of its worktrees", async () => {
        const { main, linked, engine, call } = await setup("swapped");
        const other = repo("swapped other repo");
        writeFileSync(join(other, "secret.txt"), "not this repository's\n");
        const second = join(realpathSync(iso.home), "swapped second");
        git(main, "worktree", "add", "-b", "agent/second", second);
        writeFileSync(join(second, "second.txt"), "second\n");
        try {
            // Locked, so git keeps it registered (and never calls it prunable) with its folder gone.
            git(main, "worktree", "lock", linked);
            rmSync(linked, { recursive: true, force: true });
            symlinkSync(other, linked);
            await expect(call("session.gitChanges", { scope: "uncommitted", worktree: linked })).rejects.toMatchObject({ code: "not_found" });
            rmSync(linked);
            symlinkSync(second, linked);
            await expect(call("session.gitChanges", { scope: "uncommitted", worktree: linked })).rejects.toMatchObject({ code: "not_found" });
            // The real one still reads.
            expect((await call<GitChangesInfo>("session.gitChanges", { scope: "uncommitted", worktree: second })).files.map((f) => f.path)).toEqual(["second.txt"]);
        } finally {
            await engine.stop();
        }
    });

    test("a worktree whose Git config moves its work tree elsewhere is refused, from its own config or the repository's", async () => {
        const { main, linked, engine, call } = await setup("moved");
        const other = repo("moved other repo");
        writeFileSync(join(other, "secret.txt"), "not this repository's\n");
        try {
            git(main, "config", "extensions.worktreeConfig", "true");
            git(linked, "config", "--worktree", "core.worktree", other);
            await expect(call("session.gitChanges", { scope: "uncommitted", worktree: linked })).rejects.toMatchObject({ code: "not_found" });
            git(linked, "config", "--worktree", "--unset", "core.worktree");
            git(main, "config", "core.worktree", other);
            await expect(call("session.gitChanges", { scope: "uncommitted", worktree: linked })).rejects.toMatchObject({ code: "not_found" });
            git(main, "config", "--unset", "core.worktree");
            expect((await call<GitChangesInfo>("session.gitChanges", { scope: "uncommitted", worktree: linked })).files.map((f) => f.path)).toEqual(["readme.txt"]);
        } finally {
            await engine.stop();
        }
    });

    test("the main worktree, seen from a linked one, is refused where its own config moves its work tree; inherited GIT_DIR and GIT_WORK_TREE move nothing", async () => {
        const { main, linked, engine } = await setup("main moved");
        const other = repo("main moved other repo");
        writeFileSync(join(other, "secret.txt"), "not this repository's\n");
        const client = { subs: new Set<string>(), send: () => {} };
        const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
        try {
            const snap = (await engine.handle(client, "session.create", { cwd: linked })) as SessionSnapshot;
            const call = <T>(method: string, params: Record<string, unknown>) => engine.handle(client, method as any, { id: snap.state.id, ...params }) as Promise<T>;
            const read = async () => (await call<GitChangesInfo>("session.gitChanges", { scope: "uncommitted", worktree: main })).files.map((f) => f.path);
            expect(await read()).toEqual(["scratch.txt"]);
            // The server's own environment naming another repository changes neither the check nor the read.
            process.env.GIT_DIR = join(other, ".git");
            process.env.GIT_WORK_TREE = other;
            expect(await read()).toEqual(["scratch.txt"]);
            delete process.env.GIT_DIR;
            delete process.env.GIT_WORK_TREE;
            // The main worktree's own config.worktree.
            git(main, "config", "extensions.worktreeConfig", "true");
            git(main, "config", "--worktree", "core.worktree", other);
            await expect(read()).rejects.toMatchObject({ code: "not_found" });
        } finally {
            if (saved.dir === undefined) delete process.env.GIT_DIR;
            else process.env.GIT_DIR = saved.dir;
            if (saved.tree === undefined) delete process.env.GIT_WORK_TREE;
            else process.env.GIT_WORK_TREE = saved.tree;
            await engine.stop();
        }
    });

    test("a pinned read stays in the worktree checked, whatever its config says later", async () => {
        const { main, linked, engine } = await setup("pinned");
        const other = repo("pinned other repo");
        writeFileSync(join(other, "secret.txt"), "not this repository's\n");
        try {
            const gitDir = git(linked, "rev-parse", "--absolute-git-dir");
            // Moved after the check: the read still reads the folder checked, with its own index.
            git(main, "config", "extensions.worktreeConfig", "true");
            git(linked, "config", "--worktree", "core.worktree", other);
            // Unpinned, git follows it into the other repository.
            expect((await gitChanges(linked, { scope: "uncommitted" })).files.map((f) => f.path)).toEqual(["../pinned other repo/secret.txt"]);
            const read = await gitChanges(linked, { scope: "uncommitted" }, undefined, { gitDir });
            expect(read.files.map((f) => f.path)).toEqual(["readme.txt"]);
            expect(read.head?.branch).toBe("agent/work");
        } finally {
            await engine.stop();
        }
    });

    test("a pinned read keeps its pin however git spells the folder: Windows' / and \\ alike, but not another case", () => {
        // Git reports C:/wt for the C:\wt that was checked.
        expect(samePath("C:/Users/me/wt", "C:\\Users\\me\\wt", win32)).toBe(true);
        expect(samePath("C:/Users/me/wt/", "C:\\Users\\me\\.\\wt", win32)).toBe(true);
        expect(samePath("C:/Users/me/wt", "C:\\Users\\me\\wt2", win32)).toBe(false);
        // A name that differs only in case can be another folder (a case-sensitive one): refused, not taken.
        expect(samePath("C:/Users/me/Wt", "C:\\Users\\me\\wt", win32)).toBe(false);
        expect(samePath("/Users/me/wt/", "/Users/me/./wt", posix)).toBe(true);
        expect(samePath("/Users/me/wt", "/Users/me/wt2", posix)).toBe(false);
        // On POSIX a backslash is part of a name, not a separator.
        expect(samePath("/Users/me/wt", "\\Users\\me\\wt", posix)).toBe(false);
    });

    test("the same folder, by its parent's real place and its name, on any platform's separators", () => {
        const home = realpathSync(iso.home);
        mkdirSync(join(home, "same real"));
        symlinkSync(join(home, "same real"), join(home, "same alias"));
        mkdirSync(join(home, "same real", "wt"));
        expect(sameFolder(join(home, "same alias", "wt"), join(home, "same real", "wt"))).toBe(true);
        expect(sameFolder(`${home}/same real/./wt/`, join(home, "same real", "wt"))).toBe(true);
        // A folder that is itself a link isn't the folder it leads to.
        symlinkSync(join(home, "same real", "wt"), join(home, "same real", "wt-link"));
        expect(sameFolder(join(home, "same real", "wt-link"), join(home, "same real", "wt"))).toBe(false);
        expect(sameFolder(undefined, join(home, "same real", "wt"))).toBe(false);
    });

    test("a worktree whose gitdir file names it through a linked folder is still read, as git lists it", async () => {
        const { main, engine, call } = await setup("aliased");
        const home = realpathSync(iso.home);
        mkdirSync(join(home, "aliased real"));
        symlinkSync(join(home, "aliased real"), join(home, "aliased alias"));
        const third = join(home, "aliased real", "third");
        git(main, "worktree", "add", "-b", "agent/third", third);
        writeFileSync(join(third, "third.txt"), "third\n");
        // A relative gitdir through the link: git resolves it physically, so it lists the real folder.
        writeFileSync(join(main, ".git", "worktrees", "third", "gitdir"), "../../../../aliased alias/third/.git\n");
        try {
            expect(git(main, "worktree", "list", "--porcelain")).toContain(`worktree ${third}`);
            expect((await call<GitChangesInfo>("session.gitChanges", { scope: "uncommitted", worktree: third })).files.map((f) => f.path)).toEqual(["third.txt"]);
        } finally {
            await engine.stop();
        }
    });

    test("a worktree whose folder was deleted is refused until it's back", async () => {
        const { linked, engine, call } = await setup("deleted");
        try {
            rmSync(linked, { recursive: true, force: true });
            await expect(call("session.gitChanges", { scope: "branch", worktree: linked })).rejects.toMatchObject({ code: "not_found" });
            const list = await call<SessionWorktreeInfo[]>("session.worktrees", {});
            expect(list.find((w) => w.path === linked)?.exists).toBe(false);
        } finally {
            await engine.stop();
        }
    });
});
