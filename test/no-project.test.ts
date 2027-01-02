// Sessions without a project (docs/starting-sessions.md): each in a new folder of its own in the chats root, which is
// shown as "No project", never as a folder of that name, never trusted or suggested, and never worked in itself.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { basename, dirname, join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { startMockLlm } = await import("../scripts/mock-llm");
const { chatsRoot } = await import("../src/config/paths");
const { datedChatName, listedUnder, makeChatFolder, projectNameOf } = await import("../src/config/chats");
const { trustedByUser, isTrusted, projectConfigSummary } = await import("../src/config/trust");
const { Engine } = await import("../src/server/engine");
const { suggestionChoices, suggestionSource } = await import("../src/agent/suggest-start");
const { OWN_WORKTREE_NOTE } = await import("../src/server/runtime");
const { purgeTrash } = await import("../src/server/session-delete");
const { gitArgv, gitEnv } = await import("../src/util/git");
import type { CliSessionsList, ProjectInfo, SessionSnapshot, SessionSummary, TrashedSessionSummary } from "../src/server/protocol";

const mock = startMockLlm({ delayMs: 0 });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));

const DAY = 24 * 60 * 60 * 1000;
const root = `${iso.home}-chats`;
const engines: InstanceType<typeof Engine>[] = [];

function start() {
    const engine = new Engine({ unloadAfterMs: 50 });
    engines.push(engine);
    const c = { subs: new Set<string>(), send() {} };
    engine.clients.add(c as never);
    const call = <T>(method: string, params: unknown = {}) => engine.handle(c as never, method as never, params as never) as Promise<T>;
    const create = async (about?: string, more: Record<string, unknown> = {}) => (await call<SessionSnapshot>("session.create", { cwd: root, ...(about === undefined ? {} : { worktree: { about } }), ...more })).state;
    const say = async (id: string, text: string) => {
        await call("session.send", { id, text });
        const rt = engine.runtimes.get(id)!;
        await until(() => rt.idle && rt.session.messages.length >= 2);
        expect(rt.session.messages.length).toBeGreaterThanOrEqual(2);
    };
    return { engine, call, create, say };
}

async function until(fn: () => boolean, ms = 15_000) {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await Bun.sleep(20);
}

function git(cwd: string, ...args: string[]) {
    const r = Bun.spawnSync(gitArgv(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Cavvy Test", "-c", "user.email=test@example.invalid", ...args]), { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
}

const stopAll = async () => {
    for (const e of engines.splice(0)) await e.stop();
};
beforeEach(async () => {
    await stopAll();
    rmSync(root, { recursive: true, force: true });
    for (const f of ["projects", "trash", "gui.json", "trusted.json"]) rmSync(join(iso.home, f), { recursive: true, force: true });
});
afterAll(async () => {
    await stopAll();
    mock.stop();
    iso.cleanup();
    expect(existsSync(root)).toBe(false);
});

describe("the chats root", () => {
    test("is beside the Cavvy home when that's set, else ~/cavvy-chats", () => {
        expect(chatsRoot()).toBe(root);
        const { CAVVY_HOME, HARNESS_HOME } = process.env;
        try {
            delete process.env.CAVVY_HOME;
            process.env.HARNESS_HOME = "/x/old/";
            expect(chatsRoot()).toBe("/x/old-chats");
            delete process.env.HARNESS_HOME;
            expect(chatsRoot()).toBe(join(homedir(), "cavvy-chats"));
        } finally {
            process.env.CAVVY_HOME = CAVVY_HOME;
            if (HARNESS_HOME === undefined) delete process.env.HARNESS_HOME;
            else process.env.HARNESS_HOME = HARNESS_HOME;
        }
    });

    test("projects.none makes it, for the user only, and says it's no project", async () => {
        const { call } = start();
        const info = await call<ProjectInfo>("projects.none");
        expect(info).toMatchObject({ path: root, name: "No project", none: true, exists: true, git: false, needsTrust: [], askTrust: false, project: root });
        expect(info.startMode).toBeDefined();
        expect(statSync(root).mode & 0o777).toBe(0o700);
        expect(await call<ProjectInfo>("projects.none")).toEqual(info);
    });

    test("says why it can't be made", async () => {
        const { call, create } = start();
        writeFileSync(root, "in the way");
        await expect(call("projects.none")).rejects.toMatchObject({ code: "folder_failed", message: expect.stringContaining("something that isn't a folder is in the way") });
        await expect(create("sort my photos")).rejects.toMatchObject({ code: "folder_failed" });
        expect(readFileSync(root, "utf-8")).toBe("in the way");
    });

    test("is the same one by another path, and isn't the repository around it", async () => {
        const outer = tempDir("cavvy-outer-");
        const before = process.env.CAVVY_HOME;
        const { call } = start();
        try {
            git(outer, "init", "-b", "main");
            writeFileSync(join(outer, "a.txt"), "a\n");
            // It imports from outside it, which a folder in it would be asked about: not one that was just made.
            const notes = join(tempDir("cavvy-notes-"), "notes.md");
            writeFileSync(notes, "notes\n");
            writeFileSync(join(outer, "CLAUDE.md"), `@${notes}\n`);
            git(outer, "add", "-A");
            git(outer, "commit", "-m", "first");
            mkdirSync(join(outer, "home"));
            process.env.CAVVY_HOME = join(outer, "home");
            writeFileSync(join(outer, "home", "settings.json"), readFileSync(join(iso.home, "settings.json")));
            writeFileSync(join(outer, "home", "providers.json"), readFileSync(join(iso.home, "providers.json")));
            const at = join(outer, "home-chats");
            await call("projects.none");
            const link = join(outer, "link");
            symlinkSync(at, link);
            for (const path of [at, `${at}/`, link, join(realpathSync(outer), "home-chats")]) {
                const info = await call<ProjectInfo>("projects.inspect", { path, home: true });
                expect(info).toMatchObject({ path: at, name: "No project", none: true, git: false, needsTrust: [], askTrust: false, project: at });
                for (const k of ["branch", "ownWorktree", "worktreeFrom"] as const) expect(info[k]).toBeUndefined();
            }
            // Nothing makes a worktree of the repository around it.
            const { state } = await call<SessionSnapshot>("session.create", { cwd: link, worktree: { about: "sort my photos", from: "refs/heads/main" } });
            expect(state.cwd).toBe(join(at, "sort-photos"));
            expect(state.from).toBe(at);
            expect(projectConfigSummary(state.cwd)).not.toEqual([]);
            await expect(call("runs.start", { path: at, models: ["mock:mock-opus", "mock:mock-haiku"], text: "hi" })).rejects.toMatchObject({ code: "not_git" });
            await expect(call("projects.createWorktree", { path: at, branch: "x" })).rejects.toMatchObject({ code: "not_git" });
            expect(git(outer, "worktree", "list").split("\n")).toHaveLength(1);
            // Nor does a message being typed there (session.ready), which makes no folder before it's sent either.
            const folders = readdirSync(at);
            await call("session.ready", { cwd: at });
            await call("session.ready", { cwd: link });
            expect((engines[0] as unknown as { readied?: unknown }).readied).toBeUndefined();
            expect(readdirSync(at)).toEqual(folders);
            expect(git(outer, "worktree", "list").split("\n")).toHaveLength(1);
            // Nor does an agent there starting another session.
            const engine = engines[0]!;
            const next = await engine.peerHost().create(state.cwd, { mode: "default", accounts: {}, startedBy: state.id, ownWorktree: { about: "rename them" } });
            expect(next.ws.cwd).toBe(state.cwd);
            expect(git(outer, "worktree", "list").split("\n")).toHaveLength(1);
        } finally {
            await stopAll();
            process.env.CAVVY_HOME = before;
        }
    });

    test("can't be trusted, and a session's folder is trusted for the run only", async () => {
        const { call, create } = start();
        await call("projects.none");
        mkdirSync(join(root, ".cavvy"));
        writeFileSync(join(root, ".cavvy", "settings.json"), JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }));
        const info = await call<ProjectInfo>("projects.trust", { path: root, trust: true });
        expect(info).toMatchObject({ none: true, needsTrust: [], askTrust: false });
        // What's in it says nothing of a session started there.
        expect(info.startMode).toBe("default");
        expect(trustedByUser(root)).toBe(false);
        const s = await create("sort my photos");
        expect(isTrusted(s.cwd)).toBe(true);
        expect(trustedByUser(s.cwd)).toBe(false);
        expect(existsSync(join(iso.home, "trusted.json"))).toBe(false);
        expect(engines[0]!.workspaces.has(root)).toBe(false);
    });
});

describe("a session without a project", () => {
    test("gets a new empty folder named from its message, listed under No project, and is told nothing of worktrees", async () => {
        const { engine, call, create, say } = start();
        const s = await create("Please sort the photos by date");
        expect(s.cwd).toBe(join(root, "sort-photos-date"));
        expect(readdirSync(s.cwd)).toEqual([]);
        expect(s).toMatchObject({ from: root, projectName: "No project" });
        const rt = engine.runtimes.get(s.id)!;
        expect(rt.session.meta).toMatchObject({ from: root, onBranch: true });
        expect(rt.session.made).toEqual([]);
        await say(s.id, "Please sort the photos by date");
        // What the model is sent, whole: its own folder, and no word of a worktree of its own or a branch to make.
        const told = mock.requests.filter((r) => r.kind === "turn").at(-1)!.body;
        expect(told).toContain(s.cwd);
        expect(rt.agent!.systemPrompt()).not.toContain(OWN_WORKTREE_NOTE);
        expect(told).not.toContain(JSON.stringify(OWN_WORKTREE_NOTE).slice(1, -1));
        const row = (await call<SessionSummary[]>("sessions.list")).find((x) => x.id === s.id)!;
        expect(row).toMatchObject({ from: root, projectName: "No project", cwd: s.cwd });
        // And from its file, once it's closed.
        await call("session.close", { id: s.id });
        await until(() => !engine.runtimes.has(s.id));
        expect((await call<SessionSummary[]>("sessions.list")).find((x) => x.id === s.id)).toMatchObject({ from: root, projectName: "No project", live: false });
        expect(existsSync(s.cwd)).toBe(true);
    });

    test("is named by the date when the message says nothing, or none is given", async () => {
        const { create } = start();
        const day = datedChatName();
        expect(day).toMatch(/^chat-\d{4}-\d\d-\d\d$/);
        expect(datedChatName(new Date(2027, 0, 31))).toBe("chat-2027-01-31");
        expect(basename((await create("can you help?")).cwd)).toBe(day);
        expect(basename((await create()).cwd)).toBe(`${day}-2`);
    });

    test("two at once, and one whose name is taken, get folders of their own", async () => {
        const { create } = start();
        mkdirSync(join(root, "sort-photos"), { recursive: true });
        writeFileSync(join(root, "sort-photos", "mine.txt"), "mine");
        writeFileSync(join(root, "sort-photos-2"), "a file");
        symlinkSync(join(root, "nowhere"), join(root, "sort-photos-3"));
        const made = await Promise.all([create("sort my photos"), create("sort my photos"), create("sort my photos")]);
        expect(made.map((s) => basename(s.cwd)).sort()).toEqual(["sort-photos-4", "sort-photos-5", "sort-photos-6"]);
        expect(readdirSync(join(root, "sort-photos"))).toEqual(["mine.txt"]);
        // An empty folder that was there isn't taken either.
        mkdirSync(join(root, "plan-trip"));
        expect(basename((await create("plan my trip")).cwd)).toBe("plan-trip-2");
    });

    test("never gets the path of a session whose folder the user removed, saved or in the trash", async () => {
        const { engine, call, create, say } = start();
        const a = await create("sort my photos");
        await say(a.id, "sort my photos");
        await call("session.close", { id: a.id });
        await until(() => !engine.runtimes.has(a.id));
        rmSync(a.cwd, { recursive: true });
        expect(basename((await create("sort my photos")).cwd)).toBe("sort-photos-2");
        await call("session.delete", { id: a.id });
        expect(basename((await create("sort my photos")).cwd)).toBe("sort-photos-3");
    });

    test("is made again with the root gone, and leaves no folder when it can't start", async () => {
        const { engine, create } = start();
        expect(existsSync(root)).toBe(false);
        await create("first thing");
        const workspaceFor = engine.workspaceFor.bind(engine);
        engine.workspaceFor = () => {
            throw new Error("no luck");
        };
        await expect(create("second thing")).rejects.toThrow("no luck");
        engine.workspaceFor = workspaceFor;
        expect(readdirSync(root)).toEqual(["first-thing"]);
        // One that failed once it was made is closed, and its folder goes too.
        const { Runtime } = await import("../src/server/runtime");
        const setModel = Runtime.prototype.setModel;
        Runtime.prototype.setModel = async () => {
            throw new Error("no model");
        };
        try {
            await expect(create("third thing", { model: "mock:mock-haiku" })).rejects.toThrow("no model");
        } finally {
            Runtime.prototype.setModel = setModel;
        }
        expect(readdirSync(root)).toEqual(["first-thing"]);
        expect(engine.runtimes.size).toBe(1);
    });

    test("other ways to start one in the root get a folder too, or are refused", async () => {
        const { engine, call } = start();
        await call("projects.none");
        const host = engine.peerHost();
        const peer = await host.create(root, { mode: "default", accounts: {}, startedBy: "x" });
        const own = await host.create(root, { mode: "default", accounts: {}, startedBy: "x", ownWorktree: { about: "rename my files" } });
        expect(dirname(peer.ws.cwd)).toBe(root);
        expect(own.ws.cwd).toBe(join(root, "rename-files"));
        expect(host.defaultModeIn(root)).toBe("default");
        const task = { title: "Tidy up", prompt: "tidy up", model: "mock:mock-opus", cwd: root, origin: { session: "s1", key: "s1#1", title: "Before" } };
        await expect(call("tasks.start", { ...task, worktree: true })).rejects.toMatchObject({ code: "not_git" });
        const started = await call<{ sessionId: string; cwd: string }>("tasks.start", task);
        expect(dirname(started.cwd)).toBe(root);
        expect(engine.runtimes.get(started.sessionId)!.ws.cwd).toBe(started.cwd);
        await expect(call("cliSessions.import", { cwd: root, source: "claude-code", id: "0b0c0d0e-0000-4000-8000-000000000000" })).rejects.toMatchObject({ code: "not_found" });
        expect((await call<CliSessionsList>("cliSessions.list", { cwd: root })).sessions).toEqual([]);
        expect([...engine.runtimes.values()].some((rt) => rt.ws.cwd === root)).toBe(false);
        expect(engine.workspaces.has(root)).toBe(false);
    });

    test("a task suggested in one starts without a project too, in a folder of its own unless one is picked", async () => {
        const { engine, call, create, say } = start();
        const from = await create("sort my photos");
        await say(from.id, "suggestdemo twice");
        // A repository by now: its task still gets no worktree of it.
        git(from.cwd, "init", "-b", "main");
        const rt = engine.runtimes.get(from.id)!;
        const [first, second] = rt.view.state.suggestions!;
        const choices = (source: ReturnType<typeof suggestionSource>, picked = {}) => suggestionChoices({ from: source, models: [], picked });
        // By the open session, and by what the Suggested page reads of it, open or not.
        const page = engine.suggestionCard(from.id, first!.id).from;
        const at = { cwd: root, none: true, worktree: false };
        expect(page).toMatchObject({ cwd: root, git: false, none: true });
        for (const source of [suggestionSource({ ...rt.view.state, branch: "main" }), suggestionSource(undefined, page), suggestionSource(rt.view.state, page)]) expect(choices(source)).toMatchObject(at);
        const task = (s: typeof first, { cwd, worktree }: { cwd: string; worktree: boolean }) => call<{ sessionId: string; cwd: string }>("tasks.start", { title: s!.title, prompt: "rename my files", model: "mock:mock-opus", cwd, worktree, origin: { session: from.id, key: `${from.id}#${s!.id}`, title: "Photos" } });
        const started = await task(first, choices(page));
        // Named from its first message, as any other.
        expect(started.cwd).toBe(join(root, "rename-files"));
        expect(engine.runtimes.get(started.sessionId)!.view.state).toMatchObject({ cwd: started.cwd, from: root, projectName: "No project" });
        // That session's own folder, picked: the user's choice.
        expect((await task(second, choices(page, { cwd: from.cwd }))).cwd).toBe(from.cwd);
    });

    test("one in a repository made in its folder is still listed under No project", () => {
        expect(projectNameOf(join(root, "a"))).toBe("No project");
        expect(projectNameOf(join(root, "a", ".claude", "worktrees", "b"), join(root, "a"))).toBe("No project");
        expect(listedUnder(join(root, "a"))).toBe(root);
        expect(projectNameOf(join(root, "a", "b"))).toBe("b");
        expect(projectNameOf(`${root}-other`)).toBe(basename(`${root}-other`));
        expect(projectNameOf("/work/app/.claude/worktrees/x", "/work/app")).toBe("app");
    });
});

describe("what lists folders", () => {
    test("recents have No project once, never a session's own folder", async () => {
        const { call, create, say } = start();
        const a = await create("sort my photos");
        const b = await create("plan my trip");
        await say(a.id, "sort my photos");
        await call("projects.remember", { path: b.cwd });
        const recent = await call<ProjectInfo[]>("projects.recent");
        expect(recent.map((p) => [p.path, p.name, p.none])).toEqual([[root, "No project", true]]);
        // After a restart too, from the store and the sessions' files.
        await stopAll();
        expect((await start().call<ProjectInfo[]>("projects.recent")).map((p) => p.path)).toEqual([root]);
    });

    test("nothing in it is suggested as a project", async () => {
        const { listCliProjects } = await import("../src/server/cli-sessions");
        const { call } = start();
        const other = tempDir("cavvy-other-");
        const store = join(process.env.CLAUDE_CONFIG_DIR!, "projects");
        mkdirSync(join(root, "sort-photos"), { recursive: true });
        for (const [i, cwd] of [root, join(root, "sort-photos"), other].entries()) {
            mkdirSync(join(store, `p${i}`), { recursive: true });
            writeFileSync(join(store, `p${i}`, `0b0c0d0e-0000-4000-8000-00000000000${i}.jsonl`), JSON.stringify({ type: "user", cwd, sessionId: `s${i}`, timestamp: "2027-01-01T00:00:00Z", message: { role: "user", content: "hi" } }) + "\n");
        }
        expect(listCliProjects({ temp: [], skip: [iso.home, root] }).map((p) => p.path)).toEqual([other]);
        expect((await call<{ path: string }[]>("projects.suggested")).map((p) => p.path).filter((p) => p.startsWith(root))).toEqual([]);
    });

    test("Home's @ offers nothing there, and still does elsewhere", async () => {
        const { engine, call, create } = start();
        const s = await create("sort my photos");
        writeFileSync(join(s.cwd, "photo.txt"), "x");
        expect(await call<string[]>("fs.mentions", { cwd: root, query: "photo" })).toEqual([]);
        expect(await call<string[]>("fs.children", { cwd: root, dir: "" })).toEqual([]);
        expect(await call<string[]>("fs.mentions", { cwd: s.cwd, query: "photo" })).toContain("photo.txt");
        expect(engine.workspaces.has(root)).toBe(false);
    });
});

describe("its folder, once the session is gone for good", () => {
    async function deleted(files: Record<string, string> = {}) {
        const s = start();
        const at = await s.create("sort my photos");
        await s.say(at.id, "sort my photos");
        for (const [f, text] of Object.entries(files)) writeFileSync(join(at.cwd, f), text);
        await s.call("session.delete", { id: at.id });
        return { ...s, id: at.id, cwd: at.cwd };
    }

    test("goes when it's empty, and not before; restored, the session works there", async () => {
        const { call, say, id, cwd } = await deleted();
        expect((await call<TrashedSessionSummary[]>("sessions.trash"))[0]).toMatchObject({ id, projectName: "No project" });
        purgeTrash({ now: Date.now() + 6 * DAY });
        expect(existsSync(cwd)).toBe(true);
        await call("session.restore", { id });
        const back = await call<SessionSnapshot>("session.open", { id });
        expect(back.state).toMatchObject({ cwd, from: root, projectName: "No project" });
        await say(id, "and by name");
        await call("session.delete", { id });
        expect(purgeTrash({ now: Date.now() + 8 * DAY })).toEqual([id]);
        expect(existsSync(cwd)).toBe(false);
        expect(existsSync(root)).toBe(true);
    });

    test("stays with a file in it, hidden ones too", async () => {
        const { id, cwd } = await deleted({ ".notes": "keep" });
        expect(purgeTrash({ now: Date.now() + 8 * DAY })).toEqual([id]);
        expect(readdirSync(cwd)).toEqual([".notes"]);
    });

    test("stays while another session has it: open, saved or in the trash", async () => {
        const { engine, call, id, cwd } = await deleted();
        const host = engine.peerHost();
        const other = await host.create(cwd, { mode: "default", accounts: {}, startedBy: "x" });
        expect(other.ws.cwd).toBe(cwd);
        expect(purgeTrash({ now: Date.now() + 8 * DAY, live: (p) => [...engine.runtimes.values()].some((rt) => rt.ws.cwd === p) })).toEqual([id]);
        expect(existsSync(cwd)).toBe(true);
        await call("session.open", { id: other.id });
        await call("session.send", { id: other.id, text: "hello" });
        await until(() => other.idle && other.session.messages.length >= 2);
        await call("session.delete", { id: other.id });
        expect(existsSync(cwd)).toBe(true);
        purgeTrash({ now: Date.now() + 8 * DAY });
        expect(existsSync(cwd)).toBe(false);
    });

    test("goes at once for one never saved, with nothing to restore", async () => {
        const { engine, call, create } = start();
        const a = await create("sort my photos");
        await call("session.delete", { id: a.id });
        expect(existsSync(a.cwd)).toBe(false);
        const b = await create("plan my trip");
        await call("session.close", { id: b.id });
        await until(() => !existsSync(b.cwd));
        expect(existsSync(b.cwd)).toBe(false);
        expect(engine.workspaces.has(b.cwd)).toBe(false);
        // Made something: kept.
        const c = await create("write a note");
        writeFileSync(join(c.cwd, "note.txt"), "x");
        await call("session.delete", { id: c.id });
        expect(readdirSync(c.cwd)).toEqual(["note.txt"]);
    });

    test("only a folder directly in the root is ever removed", async () => {
        const { removeChatFolder } = await import("../src/server/session-delete");
        const none = () => false;
        const outside = tempDir("cavvy-empty-");
        mkdirSync(join(root, "a", "b"), { recursive: true });
        symlinkSync(outside, join(root, "link"));
        for (const p of [outside, root, join(root, "a"), join(root, "a", "b"), join(root, "link")]) expect(removeChatFolder(p, none)).toBe(false);
        expect(existsSync(outside) && existsSync(join(root, "a", "b"))).toBe(true);
        expect(makeChatFolder("a", none)).toBe(join(root, "a-2"));
        expect(removeChatFolder(join(root, "a-2"), none)).toBe(true);
    });
});

test("a folder that can't be written to says so", async () => {
    if (process.getuid?.() === 0) return;
    const { call, create } = start();
    await call("projects.none");
    chmodSync(root, 0o500);
    try {
        await expect(create("sort my photos")).rejects.toMatchObject({ code: "folder_failed", message: expect.stringContaining("permission denied") });
    } finally {
        chmodSync(root, 0o700);
    }
    expect(readdirSync(root)).toEqual([]);
    expect(await call<SessionSummary[]>("sessions.list")).toEqual([]);
});
