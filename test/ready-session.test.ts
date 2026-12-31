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
    const engine = new Engine(o) as any, sent: any[] = [];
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
