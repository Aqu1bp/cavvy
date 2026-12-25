// A new session from Home can start in a worktree of its own (session.create's `worktree`): made as it's created, on no
// branch (its agent makes one, named for the work), in a folder named from its first message, which the session owns
// (worktree-owners.ts) and is listed under the project it was started from.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { startMockLlm } = await import("../scripts/mock-llm");
const { Engine } = await import("../src/server/engine");
const { sessionWorktreeName } = await import("../src/server/runs");
const { enterSessionWorktree, readMarker } = await import("../src/git/worktrees");
const { OWN_WORKTREE_NOTE } = await import("../src/server/runtime");
const { forkSession } = await import("../src/agent/fork");
const { madeWorktrees } = await import("../src/agent/worktree-owners");
const { gitArgv, gitEnv } = await import("../src/util/git");
import type { SessionSnapshot } from "../src/server/protocol";

const mock = startMockLlm({ delayMs: 0 });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));
// The mock model reads its prompt in lower case: so are the folders its commands name.
const folders = join(realpathSync(tmpdir()), `cavvy-iso-${Math.random().toString(36).slice(2)}`);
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

function repo(name: string, files: Record<string, string> = {}) {
    const main = join(folders, name, "repo");
    mkdirSync(main, { recursive: true });
    git(main, "init", "-b", "main");
    writeFileSync(join(main, "readme.txt"), "hello\n");
    for (const [f, text] of Object.entries(files)) writeFileSync(join(main, f), text);
    git(main, "add", "-A");
    git(main, "commit", "-m", "Initial commit");
    return main;
}

function client(engine: InstanceType<typeof Engine>) {
    const c = { subs: new Set<string>(), send() {} };
    engine.clients.add(c as never);
    return c as never;
}

async function until(fn: () => boolean, ms = 15_000) {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await Bun.sleep(20);
}

describe("sessionWorktreeName", () => {
    test("a few telling words of the message; secrets and key-like words left out; none when nothing's left", () => {
        expect(sessionWorktreeName("Can you please fix the login redirect on Safari?")).toBe("fix-login-redirect-safari");
        expect(sessionWorktreeName("What does the readme say about setup?")).toBe("readme-say-about-setup");
        expect(sessionWorktreeName("Rotate sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 in the deploy config")).toBe("rotate-deploy-config");
        expect(sessionWorktreeName("can you help?")).toBeUndefined();
        expect(sessionWorktreeName("¿Qué tal? 日本語")).toBe("que-tal");
        expect(sessionWorktreeName("")).toBeUndefined();
    });
});

describe("session.create with a worktree of its own", () => {
    test("makes one on no branch, named from the message, owned by the session, listed under the folder; its agent names the branch", async () => {
        const main = repo("own");
        const engine = new Engine();
        try {
            const c = client(engine);
            const snap = (await engine.handle(c, "session.create", { cwd: main, worktree: { about: "Please fix the header count for worktrees" } })) as SessionSnapshot;
            const path = join(main, ".claude", "worktrees", "fix-header-count-worktrees");
            expect(snap.state.cwd).toBe(path);
            expect(git(path, "branch", "--show-current")).toBe("");
            expect(git(path, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", "HEAD"));
            expect(git(main, "branch", "--list")).toBe("* main");
            expect(readMarker(path)?.branch).toBeUndefined();
            const rt = engine.runtimes.get(snap.state.id)! as any;
            expect(rt.session.meta.from).toBe(main);
            // Every model it uses is told to make a branch before its first commit.
            expect(rt.agent.systemPrompt()).toEndWith(OWN_WORKTREE_NOTE);
            expect(rt.session.made.map((m: { path: string }) => m.path)).toEqual([path]);
            // Listed under the project, by its name.
            expect(engine.summaryOf(rt)).toMatchObject({ cwd: path, from: main, projectName: basename(main) });
            expect(snap.state.projectName).toBe(basename(main));

            // Taken: the next one gets -2. A message with no telling words: a made-up name.
            const again = (await engine.handle(c, "session.create", { cwd: main, worktree: { about: "Please fix the header count for worktrees" } })) as SessionSnapshot;
            expect(again.state.cwd).toBe(`${path}-2`);
            const none = (await engine.handle(c, "session.create", { cwd: main, worktree: { about: "can you help?" } })) as SessionSnapshot;
            expect(basename(none.state.cwd)).toMatch(/^[a-z]+-[a-z]+$/);

            // Without it, as before: in the folder itself.
            const plain = (await engine.handle(c, "session.create", { cwd: main })) as SessionSnapshot;
            expect(plain.state.cwd).toBe(main);
            expect((engine.runtimes.get(plain.state.id) as any).session.meta.from).toBeUndefined();
            expect((engine.runtimes.get(plain.state.id) as any).agent.systemPrompt()).not.toContain(OWN_WORKTREE_NOTE);
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("in a pull request's worktree: listed under its project, not told to make a branch, kept in a fork; another repository's folder is ignored", async () => {
        const main = repo("pull");
        const other = repo("pull-other");
        const path = join(main, ".claude", "worktrees", "fix-login");
        git(main, "worktree", "add", "-b", "fix-login", path);
        const engine = new Engine();
        try {
            const c = client(engine);
            const snap = (await engine.handle(c, "session.create", { cwd: path, project: main })) as SessionSnapshot;
            const rt = engine.runtimes.get(snap.state.id)! as any;
            expect(snap.state).toMatchObject({ cwd: path, from: main, projectName: basename(main) });
            expect(engine.summaryOf(rt)).toMatchObject({ cwd: path, from: main, projectName: basename(main) });
            expect(rt.agent.systemPrompt()).not.toContain(OWN_WORKTREE_NOTE);
            // The user's branch, not one the session made.
            expect(rt.session.made).toEqual([]);
            rt.session.push({ role: "user", content: [{ type: "text", text: "Fix it" }], meta: { kind: "prompt" } });
            expect(forkSession(rt.session, { cut: 1 }).meta).toMatchObject({ cwd: path, from: main, onBranch: true });

            // From a project that's another worktree of it; and in the main checkout, from a folder inside.
            const second = join(folders, "pull", "second");
            git(main, "worktree", "add", "--detach", second);
            mkdirSync(join(main, "web"));
            for (const [cwd, project] of [[path, second], [main, join(main, "web")]] as const) {
                const s = (await engine.handle(c, "session.create", { cwd, project })) as SessionSnapshot;
                expect(s.state).toMatchObject({ cwd, from: project });
            }

            // Worktrees of a bare repository.
            const bare = join(folders, "pull", "bare.git");
            git(main, "clone", "--bare", main, bare);
            const [one, two] = ["one", "two"].map((n) => join(folders, "pull", n)) as [string, string];
            git(bare, "worktree", "add", "--detach", one);
            git(bare, "worktree", "add", "--detach", two);
            expect(((await engine.handle(c, "session.create", { cwd: two, project: one })) as SessionSnapshot).state.from).toBe(one);

            for (const project of [other, path, join(main, "gone")]) {
                const s = (await engine.handle(c, "session.create", { cwd: path, project })) as SessionSnapshot;
                expect((engine.runtimes.get(s.state.id) as any).session.meta.from).toBeUndefined();
            }
            // In the project's own folder, it's an ordinary session there.
            const plain = (await engine.handle(c, "session.create", { cwd: main, project: main })) as SessionSnapshot;
            expect((engine.runtimes.get(plain.state.id) as any).session.meta.from).toBeUndefined();
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("its own folder isn't another worktree: its branch is counted until a turn has ended, then This session, as anywhere", async () => {
        const main = repo("header");
        // Another's work, on a branch of its own.
        git(main, "checkout", "-q", "-b", "other");
        git(main, "commit", "-q", "--allow-empty", "-m", "other work");
        git(main, "checkout", "-q", "main");
        const engine = new Engine();
        try {
            const c = client(engine);
            const snap = (await engine.handle(c, "session.create", { cwd: main, worktree: { about: "add a todo file" } })) as SessionSnapshot;
            const rt = engine.runtimes.get(snap.state.id)! as any;
            const run = async (command: string) => {
                const had = rt.session.messages.length;
                await engine.handle(c, "session.send", { id: rt.id, text: `justrun: ${command}` });
                const end = Date.now() + 15_000;
                while (!(rt.idle && rt.session.messages.length > had + 1) && Date.now() < end) {
                    for (const it of rt.view.state.interactions ?? []) if (it.kind === "permission") await engine.handle(c, "session.respond", { id: rt.id, interactionId: it.id, response: { kind: "permission", choice: "yes" } });
                    await Bun.sleep(20);
                }
            };
            const commit = (m: string, file: string) => `echo hi > ${file} && git add ${file} && git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm ${m}`;
            const files = async () => (await rt.git.review({ scope: "branch" })).files.map((f: { path: string }) => f.path);
            // Before any turn: its branch stands for its work (SessionState.ownBranch).
            rt.claims.updateWorkedIn();
            await until(() => rt.view.state.ownBranch === true);
            // Committed on no branch: its own.
            await run(commit("todo", "todo.txt"));
            expect(git(snap.state.cwd, "log", "-1", "--format=%s")).toBe("todo");
            // A turn has ended: what its turns wrote is counted from now (This session), not what its branch holds. The
            // Branch view is still there, from the commit the worktree was made at.
            await until(() => rt.view.state.ownBranch === undefined);
            expect((await rt.claims.workedIn()).ownBranch).toBeUndefined();
            expect(rt.view.state.workedIn).toBeUndefined();
            expect(await files()).toEqual(["todo.txt"]);
            expect((await rt.git.review({ scope: "session" })).files.map((f: { path: string }) => f.path)).toEqual(["todo.txt"]);
            // The branch its agent makes from there, and another's commit checked out on no branch: This session still.
            await run("git switch -q -c feat/todo");
            expect(git(snap.state.cwd, "branch", "--show-current")).toBe("feat/todo");
            expect((await rt.claims.workedIn()).ownBranch).toBeUndefined();
            await run("git -c advice.detachedHead=false checkout -q --detach other");
            expect((await rt.claims.workedIn()).ownBranch).toBeUndefined();
            // What the switch brought in isn't the session's. What its first turn wrote still is, as recorded: marked,
            // as the folder no longer has it.
            expect((await rt.git.review({ scope: "session" })).files.map((f: { path: string; since?: string }) => [f.path, f.since])).toEqual([["todo.txt", "gone"]]);
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("the main branch's commits not pushed yet, there when it started, aren't its work; nor do they keep it when archived", async () => {
        const main = repo("ahead");
        const bare = join(folders, "ahead", "origin.git");
        git(main, "init", "-q", "--bare", bare);
        git(main, "remote", "add", "origin", bare);
        git(main, "push", "-q", "origin", "main");
        git(main, "remote", "set-head", "origin", "main");
        // Committed on main, not pushed.
        writeFileSync(join(main, "readme.txt"), "more\n");
        git(main, "commit", "-qam", "more");
        const engine = new Engine();
        try {
            const c = client(engine);
            const snap = (await engine.handle(c, "session.create", { cwd: main, worktree: { about: "add a todo file" } })) as SessionSnapshot;
            const rt = engine.runtimes.get(snap.state.id)! as any;
            const files = async () => (await rt.git.review({ scope: "branch" })).files.map((f: { path: string }) => f.path);
            // Asked at once, whatever the header has worked out by then.
            expect(await files()).toEqual([]);
            rt.claims.updateWorkedIn();
            await until(() => rt.view.state.ownBranch === true);
            writeFileSync(join(snap.state.cwd, "todo.txt"), "hi\n");
            git(snap.state.cwd, "add", "todo.txt");
            git(snap.state.cwd, "commit", "-qm", "todo");
            const todo = git(snap.state.cwd, "rev-parse", "HEAD");
            expect(await rt.git.review({ scope: "branch" })).toMatchObject({ files: [{ path: "todo.txt" }], base: { ref: "origin/main" } });
            // Looked at from a session in the main checkout: the same.
            const there = (await engine.handle(c, "session.create", { cwd: main })) as SessionSnapshot;
            const seen = await (engine.runtimes.get(there.state.id) as any).git.review({ scope: "branch", worktree: snap.state.cwd });
            expect(seen.files.map((f: { path: string }) => f.path)).toEqual(["todo.txt"]);
            // Its own commit, on no branch: kept, saying what to do.
            rt.session.push({ role: "user", content: [{ type: "text", text: "hello" }] });
            const offer = (await engine.handle(c, "session.archiveOffer", { id: rt.id })) as { removable: boolean; reason?: string };
            expect(offer.removable).toBe(false);
            expect(offer.reason).toContain("a commit that isn't on any branch. Create a branch for it first.");
            // Only main's commit (a branch has it): nothing to keep it for.
            git(snap.state.cwd, "checkout", "-q", "--detach", "HEAD~1");
            expect((await engine.handle(c, "session.archiveOffer", { id: rt.id })) as { removable: boolean }).toMatchObject({ removable: true });
            // The main branch moved on since, merged in or rebased onto: its commits aren't the session's either.
            git(snap.state.cwd, "switch", "-q", "-c", "feat/todo", todo);
            writeFileSync(join(main, "again.txt"), "again\n");
            git(main, "add", "again.txt");
            git(main, "commit", "-qm", "again");
            git(snap.state.cwd, "merge", "-q", "--no-edit", "main");
            expect(await files()).toEqual(["todo.txt"]);
            git(snap.state.cwd, "reset", "-q", "--hard", todo);
            git(snap.state.cwd, "rebase", "-q", "main");
            expect(await files()).toEqual(["todo.txt"]);
            expect((await rt.git.review({ scope: "branch" })).base.ref).toBe("main");
            // Merged into the main branch here: nothing it doesn't have, and it's that branch it's compared with.
            git(main, "merge", "-q", "--ff-only", "feat/todo");
            expect(await rt.git.review({ scope: "branch" })).toMatchObject({ files: [], base: { ref: "main" } });
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("recorded as its own after it started (a large repository's slower listing): counted so then, not once a turn ends", async () => {
        const main = repo("late");
        const wt = await enterSessionWorktree({ cwd: main, like: "late", detached: true });
        const engine = new Engine();
        try {
            const rt = (await (engine as any).createSession(wt.cwd, { from: main })) as any;
            // Its first look found nothing it made.
            await Bun.sleep(500);
            expect(rt.view.state.ownBranch).toBeUndefined();
            const made = (await madeWorktrees(wt.path)).find((w: { path: string }) => realpathSync(w.path) === realpathSync(wt.path))!;
            rt.addOwnWorktree(made.path, made.at);
            await until(() => rt.view.state.ownBranch === true, 5000);
            expect(rt.view.state.ownBranch).toBe(true);
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("one made on a branch already there (cavvy --worktree), looked at from another session: that branch's commits count", async () => {
        const main = repo("kept-branch");
        git(main, "branch", "cavvy/feat");
        const side = join(folders, "kept-branch", "side");
        git(main, "worktree", "add", "-q", side, "cavvy/feat");
        writeFileSync(join(side, "feat.txt"), "earlier work\n");
        git(side, "add", "feat.txt");
        git(side, "commit", "-qm", "earlier work");
        git(main, "worktree", "remove", side);
        const wt = await enterSessionWorktree({ cwd: main, name: "feat" });
        expect(readMarker(wt.path)?.ownBranch).toBe(false);
        const engine = new Engine();
        try {
            const c = client(engine);
            const there = (await engine.handle(c, "session.create", { cwd: main })) as SessionSnapshot;
            const seen = await (engine.runtimes.get(there.state.id) as any).git.review({ scope: "branch", worktree: wt.path });
            expect(seen.files.map((f: { path: string }) => f.path)).toEqual(["feat.txt"]);
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("its window gone as it's made (a reload), before anything is sent: the worktree goes with the session", async () => {
        const main = repo("reloaded");
        const engine = new Engine({ unloadAfterMs: 10 });
        try {
            const c = client(engine);
            const snap = (await engine.handle(c, "session.create", { cwd: main, worktree: { about: "count the folders" } })) as SessionSnapshot;
            expect(existsSync(snap.state.cwd)).toBe(true);
            engine.dropClient(c);
            await until(() => !existsSync(snap.state.cwd));
            expect(existsSync(snap.state.cwd)).toBe(false);
            // One that was sent something stays.
            const c2 = client(engine);
            const kept = (await engine.handle(c2, "session.create", { cwd: main, worktree: { about: "count the folders" } })) as SessionSnapshot;
            (engine.runtimes.get(kept.state.id) as any).session.push({ role: "user", content: [{ type: "text", text: "count the folders" }] });
            engine.dropClient(c2);
            await until(() => !engine.runtimes.has(kept.state.id));
            await Bun.sleep(50);
            expect(existsSync(kept.state.cwd)).toBe(true);
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("its window gone with something in it, or a saved session there: the worktree stays", async () => {
        const main = repo("reloaded-kept");
        writeFileSync(join(main, ".git", "info", "exclude"), ".env\n");
        const engine = new Engine({ unloadAfterMs: 10 });
        const made = async () => {
            const c = client(engine);
            const snap = (await engine.handle(c, "session.create", { cwd: main, worktree: { about: "count the folders" } })) as SessionSnapshot;
            return { c, id: snap.state.id, cwd: snap.state.cwd };
        };
        const gone = async (s: { c: never; id: string }) => {
            engine.dropClient(s.c);
            // Closing ends once its worktree's cleanup has.
            await until(() => !engine.runtimes.has(s.id) && !(engine as any).closing.has(s.id));
        };
        try {
            // An ignored file a ! command made (no message for it).
            const ignored = await made();
            writeFileSync(join(ignored.cwd, ".env"), "TOKEN=1\n");
            await gone(ignored);
            expect(existsSync(join(ignored.cwd, ".env"))).toBe(true);
            // Rewound to before its first message: no messages, but saved, so it can be opened again.
            const rewound = await made();
            const s = (engine.runtimes.get(rewound.id) as any).session;
            s.push({ role: "user", content: [{ type: "text", text: "count the folders" }] });
            s.rewind(0);
            await gone(rewound);
            expect(existsSync(rewound.cwd)).toBe(true);
            // Another session saved there, no longer open.
            const orphan = await made();
            const c2 = client(engine);
            const there = (await engine.handle(c2, "session.create", { cwd: orphan.cwd })) as SessionSnapshot;
            (engine.runtimes.get(there.state.id) as any).session.push({ role: "user", content: [{ type: "text", text: "hello" }] });
            await gone({ c: c2, id: there.state.id });
            await gone(orphan);
            expect(existsSync(orphan.cwd)).toBe(true);
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("Git failing to check it out: refused, with what to do", async () => {
        const main = repo("fails");
        mkdirSync(join(main, ".claude", "worktrees"), { recursive: true });
        chmodSync(join(main, ".claude", "worktrees"), 0o555);
        const engine = new Engine();
        try {
            const err = await engine.handle(client(engine), "session.create", { cwd: main, worktree: { about: "fix the login" } }).catch((e) => e);
            expect(err.code).toBe("worktree_failed");
            expect(err.message).toStartWith("Couldn't make a worktree: ");
            expect(engine.runtimes.size).toBe(0);
        } finally {
            chmodSync(join(main, ".claude", "worktrees"), 0o755);
            await engine.stop();
        }
    });

    test("from a branch the user picked, local or the remote's: at its commit, its agent told which; gone: said, and nothing made", async () => {
        const main = repo("picked");
        const commit = (file: string) => (writeFileSync(join(main, file), "x\n"), git(main, "add", "-A"), git(main, "commit", "-m", file), git(main, "rev-parse", "HEAD"));
        git(main, "switch", "-c", "release/2");
        const release = commit("release.txt");
        git(main, "switch", "main");
        const theirs = commit("theirs.txt");
        // A remote's branch of the same name as a local one, at another commit.
        git(main, "update-ref", "refs/remotes/origin/release/2", theirs);
        git(main, "reset", "--hard", "HEAD~1");
        const engine = new Engine();
        const make = (from: unknown, about = "fix the login") => engine.handle(client(engine), "session.create", { cwd: main, worktree: { about, from } }) as Promise<SessionSnapshot>;
        const at = (s: SessionSnapshot) => git(s.state.cwd, "rev-parse", "HEAD");
        try {
            const local = await make("refs/heads/release/2");
            expect(at(local)).toBe(release);
            expect(git(local.state.cwd, "branch", "--show-current")).toBe("");
            const rt = engine.runtimes.get(local.state.id) as any;
            await rt.ready;
            expect(rt.agent.systemPrompt()).toEndWith(`${OWN_WORKTREE_NOTE} The user chose \`release/2\` as the branch it starts from.`);
            expect(at(await make("refs/remotes/origin/release/2"))).toBe(theirs);
            expect(at(await make(undefined))).toBe(git(main, "rev-parse", "main"));
            const before = engine.runtimes.size;
            const folders = readdirSync(join(main, ".claude", "worktrees"));
            const gone = await make("refs/heads/deleted").catch((e) => e);
            expect([gone.code, gone.message]).toEqual(["bad_base", "There's no branch named deleted any more."]);
            for (const from of ["release/2", "HEAD", "refs/tags/v1", "--help", "refs/heads/", "refs/heads/a\nb", "refs/heads/main~1", "refs/heads/main@{1}", "refs/heads/main^", "refs/heads/main..release/2", 5, {}]) expect((await make(from).catch((e) => e)).code).toBe("invalid");
            expect(engine.runtimes.size).toBe(before);
            expect(readdirSync(join(main, ".claude", "worktrees"))).toEqual(folders);
        } finally {
            await engine.stop();
        }
    });

    test("the branch picked has configuration the folder doesn't: trusting the repository is asked first, then it goes ahead", async () => {
        const main = repo("picked-trust");
        git(main, "switch", "-c", "tools");
        writeFileSync(join(main, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
        git(main, "add", "-A");
        git(main, "commit", "-m", "tools");
        git(main, "switch", "main");
        const engine = new Engine();
        const make = () => engine.handle(client(engine), "session.create", { cwd: main, worktree: { about: "fix it", from: "refs/heads/tools" } }) as Promise<SessionSnapshot>;
        try {
            const err = (await make().catch((e) => e)) as any;
            expect([err.code, err.folder, err.message]).toEqual(["needs_trust", main, "tools has configuration (.mcp.json) that can run commands."]);
            expect(readdirSync(join(main, ".claude", "worktrees"))).toEqual([]);
            await engine.trustProject(main, true);
            const snap = await make();
            expect(existsSync(join(snap.state.cwd, ".mcp.json"))).toBe(true);
        } finally {
            await engine.stop();
        }
    });

    test("a worktree trusted on its own doesn't pass its trust to one made from another branch", async () => {
        const main = repo("picked-elsewhere", { ".mcp.json": JSON.stringify({ mcpServers: {} }) });
        git(main, "branch", "other");
        const side = join(folders, "picked-elsewhere", "side");
        git(main, "worktree", "add", "--detach", side);
        const engine = new Engine();
        const make = (from?: string) => engine.handle(client(engine), "session.create", { cwd: side, worktree: { about: "fix it", from } }) as Promise<SessionSnapshot>;
        try {
            await engine.trustProject(side, true);
            // The same files: trusted as that folder is, for this run.
            expect((await make()).state.cwd).toBe(join(main, ".claude", "worktrees", "fix"));
            const err = (await make("refs/heads/other").catch((e) => e)) as any;
            expect([err.code, err.folder]).toEqual(["needs_trust", main]);
        } finally {
            await engine.stop();
        }
    });

    test("a folder that isn't in a repository: the session works in the folder itself, as without it", async () => {
        const plain = join(folders, "plain");
        mkdirSync(plain, { recursive: true });
        const engine = new Engine();
        try {
            const snap = (await engine.handle(client(engine), "session.create", { cwd: plain, worktree: { about: "anything" } })) as SessionSnapshot;
            expect(snap.state.cwd).toBe(plain);
            expect((engine.runtimes.get(snap.state.id) as any).session.meta.from).toBeUndefined();
            // Made a repository since it was looked at: as Git says now.
            const later = join(folders, "later");
            mkdirSync(later, { recursive: true });
            expect(engine.inspectProject(later).git).toBe(false);
            git(later, "init", "-b", "main");
            writeFileSync(join(later, "readme.txt"), "hi\n");
            git(later, "add", "-A");
            git(later, "commit", "-m", "first");
            const own = (await engine.handle(client(engine), "session.create", { cwd: later, worktree: { about: "add docs" } })) as SessionSnapshot;
            expect(own.state.cwd).toBe(join(later, ".claude", "worktrees", "add-docs"));
            // A branch was picked, and Git can't look: not what's in the folder instead.
            const picked = await engine.handle(client(engine), "session.create", { cwd: plain, worktree: { about: "anything", from: "refs/heads/release" } }).catch((e) => e);
            expect([(picked as any).code, (picked as any).message]).toEqual(["worktree_failed", "Couldn't make a worktree: This folder isn't in a Git repository."]);
        } finally {
            await engine.stop();
        }
    });

    test("a repository with no commits yet: nothing to check out, so the folder itself, and no worktree is offered", async () => {
        const main = join(folders, "unborn");
        mkdirSync(join(main, "sub"), { recursive: true });
        git(main, "init", "-b", "main");
        const engine = new Engine();
        const offered = (path: string) => engine.inspectProject(path).ownWorktree;
        try {
            // The worktree's checkout would ask about this setting first: there's no checkout here.
            git(main, "config", "diff.algorithm", "histogram");
            expect(engine.inspectProject(main)).toMatchObject({ git: true, branch: "main" });
            expect([offered(main), offered(join(main, "sub"))]).toEqual([undefined, undefined]);
            const snap = (await engine.handle(client(engine), "session.create", { cwd: main, worktree: { about: "start the app" } })) as SessionSnapshot;
            expect(snap.state.cwd).toBe(main);
            expect(existsSync(join(main, ".claude"))).toBe(false);
            // From the first commit on, as any repository: on another branch with none of its own too, and packed.
            git(main, "commit", "--allow-empty", "-m", "first");
            expect([offered(main), offered(join(main, "sub"))]).toEqual([true, true]);
            git(main, "checkout", "--orphan", "fresh");
            expect(offered(main)).toBe(true);
            git(main, "pack-refs", "--all");
            expect(existsSync(join(main, ".git", "refs", "heads", "main"))).toBe(false);
            expect(offered(main)).toBe(true);
        } finally {
            await engine.stop();
        }
    });

    test("a repository whose commit Git can't read isn't one without commits: refused, never the folder itself unasked", async () => {
        const main = repo("unreadable");
        const oid = git(main, "rev-parse", "HEAD");
        rmSync(join(main, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
        const engine = new Engine();
        try {
            const err = await engine.handle(client(engine), "session.create", { cwd: main, worktree: { about: "fix the login" } }).catch((e) => e);
            expect(err).toMatchObject({ code: "worktree_failed", message: "Couldn't make a worktree: Git found no commit on the current branch to start from." });
            expect(engine.runtimes.size).toBe(0);
        } finally {
            await engine.stop();
        }
    });

    test("a folder whose configuration needs trust is asked about first: no worktree is made", async () => {
        const main = repo("trust", { ".mcp.json": JSON.stringify({ mcpServers: {} }) });
        const engine = new Engine();
        try {
            const err = await engine.handle(client(engine), "session.create", { cwd: main, worktree: { about: "fix it" } }).catch((e) => e);
            expect(err.code).toBe("needs_trust");
            expect(existsSync(join(main, ".claude", "worktrees"))).toBe(false);
        } finally {
            await engine.stop();
        }
    });

    test("projects.inspect says a repository can give a session a worktree of its own", async () => {
        const main = repo("inspect");
        const plain = join(folders, "inspect-plain");
        mkdirSync(plain, { recursive: true });
        const engine = new Engine();
        try {
            expect(engine.inspectProject(main).ownWorktree).toBe(true);
            expect(engine.inspectProject(plain).ownWorktree).toBeUndefined();
        } finally {
            await engine.stop();
        }
    });
});
