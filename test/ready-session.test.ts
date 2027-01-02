// A message being typed on Home has its session made ahead (session.ready): the one it's sent to if nothing about it
// changed, and gone with its worktree if it's never sent.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { startMockLlm } = await import("../scripts/mock-llm");
const { Engine } = await import("../src/server/engine");
const { trustFolder } = await import("../src/config/trust");
const { gitArgv, gitEnv } = await import("../src/util/git");
import type { SessionSnapshot, SessionSummary } from "../src/server/protocol";

const mock = startMockLlm({ delayMs: 0 });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
const settings = (more: object = {}) => writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku", ...more }));
settings();
afterAll(() => {
    mock.stop();
    iso.cleanup();
});

function git(cwd: string, ...args: string[]): string {
    const r = Bun.spawnSync(gitArgv(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args]), { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
    if (r.exitCode) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
}
function repo(name: string) {
    const main = join(realpathSync(iso.home), "work", name);
    mkdirSync(main, { recursive: true });
    git(main, "init", "-q", "-b", "main");
    writeFileSync(join(main, "readme.txt"), "hello\n");
    git(main, "add", "-A");
    git(main, "commit", "-qm", "initial");
    trustFolder(main);
    return main;
}
const made = (main: string) => (existsSync(join(main, ".claude", "worktrees")) ? readdirSync(join(main, ".claude", "worktrees")) : []);
async function until(fn: () => boolean, ms = 10_000) {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await Bun.sleep(20);
    return fn();
}
async function withEngine(run: (e: any, ask: (m: string, p: object) => Promise<any>, sent: any[]) => Promise<void>, o: object = {}) {
    // Whatever this machine's memory is like as it runs.
    const engine = new Engine({ memoryShort: () => false, ...o }) as any, sent: any[] = [];
    const c = { subs: new Set<string>(), send: (m: unknown) => sent.push(m) };
    engine.clients.add(c);
    try {
        await run(engine, (m, p) => engine.handle(c, m, p), sent);
    } finally {
        await engine.stop();
    }
}
const create = (cwd: string, more: object = {}) => ({ cwd, worktree: { about: "Fix the header" }, ...more });

test("typing makes one session, however often it's said; the message sent gets it", () =>
    withEngine(async (engine, ask) => {
        const main = repo("taken");
        for (let i = 0; i < 3; i++) await ask("session.ready", { cwd: main });
        expect(await until(() => engine.runtimes.size === 1)).toBe(true);
        const [ahead] = [...engine.runtimes.values()];
        expect(made(main)).toHaveLength(1);
        // Nobody hears of it: not the sidebar, not other agents.
        expect((await ask("sessions.list", {})) as SessionSummary[]).toEqual([]);
        expect(engine.peerHost().live()).toEqual([]);
        expect(engine.peerHost().get(ahead.id)).toBeUndefined();
        expect((await ask("projects.worktrees", { path: main })) as object[]).toHaveLength(1);
        const snap = (await ask("session.create", create(main))) as SessionSnapshot;
        expect(snap.state.id).toBe(ahead.id);
        expect(engine.peerHost().live()).toEqual([ahead]);
        expect(made(main)).toHaveLength(1);
        // The next message has its own.
        expect(((await ask("session.create", create(main))) as SessionSnapshot).state.id).not.toBe(ahead.id);
    }));

test("sent before it's ready, it waits for the one being made", () =>
    withEngine(async (engine, ask) => {
        const main = repo("quick");
        void ask("session.ready", { cwd: main });
        await ask("session.create", create(main));
        expect(engine.runtimes.size).toBe(1);
        expect(made(main)).toHaveLength(1);
    }));

test("never sent: its worktree goes with it", () =>
    withEngine(
        async (engine, ask) => {
            const main = repo("dropped");
            await ask("session.ready", { cwd: main });
            expect(await until(() => made(main).length === 1)).toBe(true);
            expect(await until(() => made(main).length === 0 && engine.runtimes.size === 0)).toBe(true);
            expect(git(main, "worktree", "list").split("\n")).toHaveLength(1);
        },
        { readyKeepMs: 300 },
    ));

test("a commit, a branch, a mode or a setting changed since: the message gets a session of its own, at what's there now", async () => {
    for (const change of ["commit", "branch", "mode", "setting"])
        await withEngine(async (engine, ask) => {
            const main = repo("changed-" + change);
            git(main, "branch", "other");
            await ask("session.ready", { cwd: main });
            await until(() => engine.runtimes.size === 1);
            const old = [...engine.runtimes.keys()][0];
            if (change === "commit") {
                writeFileSync(join(main, "readme.txt"), "newer\n");
                git(main, "commit", "-qam", "newer");
            }
            if (change === "setting") settings({ model: "mock:mock-haiku" });
            const snap = (await ask("session.create", create(main, { ...(change === "mode" ? { mode: "plan" } : {}), worktree: { about: "x", ...(change === "branch" ? { from: "refs/heads/other" } : {}) } }))) as SessionSnapshot;
            settings();
            expect([change, snap.state.id === old]).toEqual([change, false]);
            if (change === "commit") expect(readFileSync(join(snap.state.cwd, "readme.txt"), "utf8")).toBe("newer\n");
            expect(await until(() => made(main).length === 1 && !engine.runtimes.has(old))).toBe(true);
        });
}, 30_000);

test("work found in one is never deleted", () =>
    withEngine(
        async (engine, ask) => {
            const main = repo("work");
            await ask("session.ready", { cwd: main });
            await until(() => made(main).length === 1);
            writeFileSync(join(main, ".claude", "worktrees", made(main)[0]!, "mine.txt"), "keep me");
            expect(await until(() => engine.runtimes.size === 0)).toBe(true);
            await Promise.all([...engine.closing.values()]);
            expect(made(main)).toHaveLength(1);
        },
        { readyKeepMs: 500 },
    ));

test("none is made where the user's hooks run as a session starts", () =>
    withEngine(async (engine, ask) => {
        const main = repo("hooks");
        settings({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "true" }] }] } });
        await ask("session.ready", { cwd: main });
        settings();
        expect(engine.runtimes.size).toBe(0);
        expect(made(main)).toEqual([]);
    }));

test("none is made with memory short", () =>
    withEngine(
        async (engine, ask) => {
            const main = repo("short");
            await ask("session.ready", { cwd: main });
            expect([engine.readied, engine.runtimes.size, made(main)]).toEqual([undefined, 0, []]);
            await ask("session.create", create(main));
            expect(made(main)).toHaveLength(1);
        },
        { memoryShort: () => true },
    ));

test("quitting leaves none behind, and one a crash left goes at the next start", async () => {
    const main = repo("quit");
    await withEngine(async (_engine, ask) => {
        await ask("session.ready", { cwd: main });
        await until(() => made(main).length === 1);
    });
    expect(made(main)).toEqual([]);
    await withEngine(async (engine, ask) => {
        await ask("session.ready", { cwd: main });
        await until(() => made(main).length === 1);
        await engine.readied.rt;
        // As a crash: what it knew of it is lost, not the store.
        engine.readied = undefined;
        engine.runtimes.clear();
    });
    expect(made(main)).toHaveLength(1);
    await withEngine(async (engine) => {
        await engine.start();
        expect(await until(() => made(main).length === 0)).toBe(true);
    });
});

test("a picked branch whose settings differ isn't readied: its hooks don't run before the message is sent", () =>
    withEngine(async (engine, ask) => {
        const main = repo("branch-hooks"), ran = join(iso.home, "hook-ran");
        git(main, "switch", "-qc", "hooked");
        mkdirSync(join(main, ".cavvy"));
        writeFileSync(join(main, ".cavvy", "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `touch '${ran}'` }] }] } }));
        git(main, "add", "-A");
        git(main, "commit", "-qm", "hooks");
        git(main, "switch", "-q", "main");
        await ask("session.ready", { cwd: main, from: "refs/heads/hooked" });
        await engine.readied.rt;
        expect([made(main), engine.runtimes.size, existsSync(ran)]).toEqual([[], 0, false]);
        const snap = (await ask("session.create", create(main, { worktree: { about: "x", from: "refs/heads/hooked" } }))) as SessionSnapshot;
        expect(existsSync(join(snap.state.cwd, ".cavvy", "settings.json"))).toBe(true);
        expect(await until(() => existsSync(ran))).toBe(true);
    }));

test("one moved to another commit meanwhile isn't given to the message", () =>
    withEngine(async (engine, ask) => {
        const main = repo("moved");
        git(main, "commit", "-q", "--allow-empty", "-m", "second");
        await ask("session.ready", { cwd: main });
        const rt = await engine.readied.rt;
        git(rt.ws.cwd, "checkout", "-q", "HEAD~1");
        const snap = (await ask("session.create", create(main))) as SessionSnapshot;
        expect(snap.state.id).not.toBe(rt.id);
        expect(git(snap.state.cwd, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", "HEAD"));
    }));

test("another session's list of worktrees doesn't have it; dropped, it leaves no files", () =>
    withEngine(async (engine, ask) => {
        const main = repo("unlisted");
        const other = (await ask("session.create", { cwd: main })) as SessionSnapshot;
        await ask("session.ready", { cwd: main });
        const rt = await engine.readied.rt;
        await rt.startAhead();
        expect((await ask("session.worktrees", { id: other.state.id })) as object[]).toHaveLength(1);
        const history = join(rt.session.path, "..", "file-history", rt.id);
        await engine.dropReadied();
        await Bun.sleep(300);
        expect([made(main), existsSync(history), engine.workspaces.has(rt.ws.cwd)]).toEqual([[], false, false]);
    }));

test("the folder changed while one is made: only the last one's is kept", () =>
    withEngine(async (engine, ask) => {
        const mains = ["quick-a", "quick-b", "quick-c"].map(repo);
        for (const main of mains) await ask("session.ready", { cwd: main });
        await engine.readied.rt;
        await engine.droppingReadied;
        expect(mains.map((m) => made(m).length)).toEqual([0, 0, 1]);
        expect(engine.runtimes.size).toBe(1);
    }));

test("one a crash left is kept while someone is in it", async () => {
    const main = repo("in-use");
    let cwd = "";
    await withEngine(async (engine, ask) => {
        await ask("session.ready", { cwd: main });
        cwd = (await engine.readied.rt).ws.cwd;
        engine.readied = undefined;
        engine.runtimes.clear();
    });
    // As `cavvy -w` marks itself there from its start, in another process.
    const present = join(git(cwd, "rev-parse", "--absolute-git-dir"), "cavvy-present");
    mkdirSync(present, { recursive: true });
    writeFileSync(join(present, String(process.ppid)), "");
    await withEngine((engine) => engine.dropLeftReadied());
    expect(existsSync(cwd)).toBe(true);
});

test("quitting while one is still being checked out closes the other sessions first, and doesn't wait for it", async () => {
    const main = repo("slow-quit");
    let other: any, took = 0;
    await withEngine(async (engine, ask) => {
        other = engine.runtimes.get(((await ask("session.create", { cwd: main })) as SessionSnapshot).state.id);
        engine.readied = { key: "", from: main, commit: "", begun: true, rt: new Promise(() => {}) };
        const at = performance.now();
        await engine.stop();
        took = performance.now() - at;
        engine.readied = undefined;
        engine.droppingReadied = Promise.resolve();
    });
    expect(other.closed).toBe(true);
    expect(took).toBeLessThan(6000);
}, 20_000);

test("the user's model changed under a folder's own: the message isn't given one made before", () =>
    withEngine(async (engine, ask) => {
        const main = repo("under");
        mkdirSync(join(main, ".cavvy"));
        writeFileSync(join(main, ".cavvy", "settings.json"), JSON.stringify({ model: "mock:mock-opus" }));
        await ask("session.ready", { cwd: main });
        const rt = await engine.readied.rt;
        settings({ model: "mock:mock-haiku" });
        const snap = (await ask("session.create", create(main))) as SessionSnapshot;
        settings();
        expect(snap.state.id).not.toBe(rt.id);
        expect(JSON.stringify(snap.state.model)).toContain("mock-haiku");
    }));

test("a hook set while it waited for the one before it: none is made", () =>
    withEngine(async (engine, ask) => {
        const main = repo("late-hook");
        let go = () => {};
        engine.droppingReadied = new Promise<void>((r) => (go = r));
        await ask("session.ready", { cwd: main });
        settings({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "true" }] }] } });
        go();
        expect(await engine.readied.rt).toBeUndefined();
        settings();
        expect([engine.runtimes.size, made(main)]).toEqual([0, []]);
    }));

test("Claude Code isn't started early where a hook of its own, or of a plugin of its, runs as it starts or ends", async () => {
    const { ClaudeCodeBackend } = await import("../src/backends/claude-code");
    const main = repo("claude-hooks"), was = process.env.CLAUDE_CONFIG_DIR, dir = join(iso.home, "claude-config");
    const started: string[] = [];
    const backend = new ClaudeCodeBackend({ id: "claude-code", name: "Claude Code" } as any) as any;
    Object.defineProperty(backend, "live", { value: { startAhead: async () => void started.push("yes") } });
    const plugin = join(dir, "a-plugin"), put = (file: string, v: unknown) => (mkdirSync(join(file, ".."), { recursive: true }), writeFileSync(file, JSON.stringify(v)));
    const starts = async (settings: object, hooks: object = {}, pluginDirs?: string[]) => {
        put(join(dir, "settings.json"), settings);
        put(join(plugin, "hooks", "hooks.json"), { hooks });
        started.length = 0;
        await backend.startAhead({ cwd: main, pluginDirs });
        return started.length > 0;
    };
    put(join(dir, "plugins", "installed_plugins.json"), { version: 2, plugins: { "a@b": [{ scope: "user", installPath: plugin }] } });
    process.env.CLAUDE_CONFIG_DIR = dir;
    const hook = [{ hooks: [{ type: "command", command: "true" }] }];
    try {
        expect(await starts({})).toBe(true);
        expect(await starts({ hooks: { SessionEnd: hook } })).toBe(false);
        expect(await starts({ hooks: { PostToolUse: hook } })).toBe(true);
        expect(await starts({ enabledPlugins: { "a@b": true } }, { PostToolUse: hook })).toBe(true);
        expect(await starts({ enabledPlugins: { "a@b": true } }, { SessionStart: hook })).toBe(false);
        expect(await starts({ enabledPlugins: { "a@b": false } }, { SessionStart: hook })).toBe(true);
        expect(await starts({ enabledPlugins: { "gone@b": true } })).toBe(false);
        // One Cavvy gives it, its manifest naming the file.
        put(join(iso.home, "given", ".claude-plugin", "plugin.json"), { name: "given", hooks: ["./startup.json"] });
        expect(await starts({}, {}, [join(iso.home, "given")])).toBe(false);
    } finally {
        if (was === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = was;
    }
});
