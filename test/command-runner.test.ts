// Who runs a /command for a session in a folder on a provider: Cavvy's server, the agent CLI, or nobody. One rule for
// a session's send (Runtime.unknownCommand), session.create's check before anything is made, and Home's check
// (commands.list), so the three can't disagree. Commands only an app runs (/settings) are nobody's here: each app
// handles them before it asks the server.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isolate } from "./helpers/isolate";
import type { CommandInfo, SessionSnapshot } from "../src/server/protocol";

const iso = isolate();
const { startMockLlm } = await import("../scripts/mock-llm");
const { Engine } = await import("../src/server/engine");
const { getProvider, saveAgentConfig } = await import("../src/providers/registry");
const { gitArgv, gitEnv } = await import("../src/util/git");

const mock = startMockLlm({ delayMs: 0 });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
const folders = join(realpathSync(tmpdir()), `cavvy-runner-${Math.random().toString(36).slice(2)}`);
mkdirSync(folders, { recursive: true });
// A SessionStart hook that leaves a line for each session it starts: what a refusal before anything is made never runs.
const started = join(folders, "started.log");
const SETTINGS = { model: "mock:mock-opus", smallModel: "mock:mock-haiku", hooks: { SessionStart: [{ command: `echo started >> '${started}'` }] } };
writeFileSync(join(iso.home, "settings.json"), JSON.stringify(SETTINGS));

// Claude Code, faked: it lists its own commands (/context among them) at init and answers with nothing.
const bin = join(folders, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-claude.ts")}" "$@"\n`);
chmodSync(join(bin, "claude"), 0o755);
saveAgentConfig("claude-code", { path: join(bin, "claude") });
for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
process.env.FAKE_SCENARIO = "silent";

afterAll(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
    mock.stop();
    iso.cleanup();
    rmSync(folders, { recursive: true, force: true });
});

const listModels = async () => [
    { provider: getProvider("mock")!, status: "ok" as const, models: [{ provider: "mock", id: "mock-opus", name: "Mock Opus" }, { provider: "mock", id: "mock-haiku", name: "Mock Haiku" }] },
    { provider: getProvider("claude-code")!, status: "ok" as const, models: [{ provider: "claude-code", id: "default", name: "Claude Code" }] },
];

let n = 0;
function folder() {
    const dir = join(folders, `p${++n}`);
    mkdirSync(dir, { recursive: true });
    return dir;
}

function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(gitArgv(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Cavvy Test", "-c", "user.email=test@example.invalid", ...args]), { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
}

/** A repository with a commit, and a worktree of it inside it (where Home's own worktrees go). */
function repo() {
    const main = folder();
    git(main, "init", "-b", "main");
    writeFileSync(join(main, "readme.txt"), "hello\n");
    git(main, "add", "-A");
    git(main, "commit", "-m", "Initial commit");
    const worktree = join(main, ".claude", "worktrees", "wt");
    git(main, "worktree", "add", "--detach", worktree);
    return { main, worktree };
}

/** `dir` by another path: a link to it, as /tmp is to /private/tmp on macOS. */
function linkTo(dir: string) {
    const link = join(folders, `link${++n}`);
    symlinkSync(dir, link);
    return link;
}

function client(engine: InstanceType<typeof Engine>) {
    const c = { subs: new Set<string>(), sent: [] as any[], send(m: unknown) { c.sent.push(m); } };
    engine.clients.add(c as never);
    return c as never;
}

async function until(fn: () => boolean, ms = 15_000) {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await Bun.sleep(20);
}

const savedSessions = () => (existsSync(join(iso.home, "projects")) ? readdirSync(join(iso.home, "projects"), { recursive: true }).filter((f) => String(f).endsWith(".jsonl")) : []);
const starts = () => (existsSync(started) ? readFileSync(started, "utf-8").split("\n").filter(Boolean).length : 0);
const unknown = (name: string) => ({ code: "unknown_command", message: `Unknown command /${name}` });

describe("commands only an app runs", () => {
    test("/settings as create's first message is refused before anything is made, as Home's check refuses it", async () => {
        const dir = folder();
        const engine = new Engine({ listModels });
        try {
            const c = client(engine);
            const saved = savedSessions().length;
            const before = starts();
            await expect(engine.handle(c, "session.create", { cwd: dir, text: "/settings" })).rejects.toMatchObject(unknown("settings"));
            await expect(engine.handle(c, "commands.list", { cwd: dir, command: "settings" })).rejects.toMatchObject(unknown("settings"));
            expect(engine.runtimes.size).toBe(0);
            expect(savedSessions().length).toBe(saved);
            await until(() => false, 300);
            expect(starts()).toBe(before);
            // A session made runs the hook (the probe works).
            const made = (await engine.handle(c, "session.create", { cwd: dir })) as SessionSnapshot;
            await until(() => starts() > before);
            expect(starts()).toBe(before + 1);
            // The session's send says the same.
            await expect(engine.handle(c, "session.send", { id: made.state.id, text: "/settings" })).rejects.toMatchObject(unknown("settings"));
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("the menus still list them, and the server's own still pass", async () => {
        const dir = folder();
        const engine = new Engine({ listModels });
        try {
            const c = client(engine);
            const names = ((await engine.handle(c, "commands.list", { cwd: dir })) as CommandInfo[]).map((x) => x.name);
            expect(names).toEqual(expect.arrayContaining(["settings", "theme", "model", "new", "export", "context", "cost", "compact", "review", "btw", "goal"]));
            for (const name of ["compact", "init", "review", "loop", "schedules", "goal", "trust", "btw"]) await expect(engine.handle(c, "commands.list", { cwd: dir, command: name })).resolves.toBeArray();
            for (const name of ["settings", "theme", "model", "mode", "new", "export", "context", "cost", "rewind", "fork", "mcp", "tasks", "rename", "plugin"]) await expect(engine.handle(c, "commands.list", { cwd: dir, command: name })).rejects.toMatchObject(unknown(name));
        } finally {
            await engine.stop();
        }
    });

    test("/context on Claude Code is Claude Code's own: create sends it", async () => {
        const dir = folder();
        const engine = new Engine({ listModels });
        try {
            const c = client(engine);
            // Before Claude Code has listed its commands for the folder: it resolves them itself, but for an app's
            // own it hasn't.
            await expect(engine.handle(c, "commands.list", { cwd: dir, provider: "claude-code", command: "context" })).resolves.toBeArray();
            const before = starts();
            await expect(engine.handle(c, "session.create", { cwd: dir, model: "claude-code:default", text: "/settings" })).rejects.toMatchObject(unknown("settings"));
            expect(starts()).toBe(before);
            const first = (await engine.handle(c, "session.create", { cwd: dir, model: "claude-code:default", text: "/context" })) as SessionSnapshot;
            expect(first.turns[0]!.prompt?.text).toBe("/context");
            const rt = engine.runtimes.get(first.state.id)!;
            await until(() => engine.cliCommands("claude-code", dir) !== undefined && rt.idle);
            expect(engine.cliCommands("claude-code", dir)?.has("context")).toBe(true);
            // Once it has: /context is on its list, /settings isn't.
            await expect(engine.handle(c, "commands.list", { cwd: dir, provider: "claude-code", command: "context" })).resolves.toBeArray();
            const again = (await engine.handle(c, "session.create", { cwd: dir, model: "claude-code:default", text: "/context" })) as SessionSnapshot;
            expect(again.turns[0]!.prompt?.text).toBe("/context");
            await expect(engine.handle(c, "session.create", { cwd: dir, model: "claude-code:default", text: "/settings" })).rejects.toMatchObject(unknown("settings"));
            await expect(engine.handle(c, "session.send", { id: first.state.id, text: "/settings" })).rejects.toMatchObject(unknown("settings"));
        } finally {
            await engine.stop();
        }
    }, 60_000);
});

describe("a folder by another path", () => {
    test("Home's check finds what Claude Code listed for the folder however it's named", async () => {
        const real = folder();
        const link = linkTo(real);
        const engine = new Engine({ listModels });
        try {
            const c = client(engine);
            // Listed for the folder as Claude Code works in it (its real path).
            engine.cliCommandsReported("claude-code", real, ["code-review"]);
            await expect(engine.handle(c, "commands.list", { cwd: link, provider: "claude-code", command: "frobnicate" })).rejects.toMatchObject(unknown("frobnicate"));
            await expect(engine.handle(c, "commands.list", { cwd: link, provider: "claude-code", command: "code-review" })).resolves.toBeArray();
            expect(((await engine.handle(c, "commands.list", { cwd: link, provider: "claude-code" })) as CommandInfo[]).map((x) => x.name)).toContain("code-review");
            // And the other way round.
            const real2 = folder();
            const link2 = linkTo(real2);
            engine.cliCommandsReported("claude-code", link2, ["simplify"]);
            await expect(engine.handle(c, "commands.list", { cwd: real2, provider: "claude-code", command: "frobnicate" })).rejects.toMatchObject(unknown("frobnicate"));
            await expect(engine.handle(c, "commands.list", { cwd: real2, provider: "claude-code", command: "simplify" })).resolves.toBeArray();
        } finally {
            await engine.stop();
        }
    });

    test("create refuses an unknown command there before anything is made; a session there refuses it too", async () => {
        const real = folder();
        const link = linkTo(real);
        const engine = new Engine({ listModels });
        try {
            const c = client(engine);
            engine.cliCommandsReported("claude-code", real, ["code-review", "context"]);
            const saved = savedSessions().length;
            const before = starts();
            await expect(engine.handle(c, "session.create", { cwd: link, model: "claude-code:default", text: "/frobnicate" })).rejects.toMatchObject(unknown("frobnicate"));
            expect(engine.runtimes.size).toBe(0);
            expect(savedSessions().length).toBe(saved);
            await until(() => false, 300);
            expect(starts()).toBe(before);
            // One made there by the link: its send looks in the same list.
            const made = (await engine.handle(c, "session.create", { cwd: link, model: "claude-code:default" })) as SessionSnapshot;
            await expect(engine.handle(c, "session.send", { id: made.state.id, text: "/frobnicate" })).rejects.toMatchObject(unknown("frobnicate"));
            expect(await engine.handle(c, "session.send", { id: made.state.id, text: "/code-review" })).toEqual({ queued: false });
        } finally {
            await engine.stop();
        }
    }, 30_000);
});

describe("worktrees of one repository", () => {
    test("a folder with no list of its own uses one Claude Code gave for another worktree of the repository", async () => {
        const { main, worktree } = repo();
        const engine = new Engine({ listModels });
        try {
            const c = client(engine);
            // Before any of the repository's folders has a list: Claude Code resolves them.
            await expect(engine.handle(c, "commands.list", { cwd: main, provider: "claude-code", command: "frobnicate" })).resolves.toBeArray();
            // Listed only for the worktree a session from Home worked in.
            engine.cliCommandsReported("claude-code", worktree, ["code-review", "context"]);
            await expect(engine.handle(c, "commands.list", { cwd: main, provider: "claude-code", command: "frobnicate" })).rejects.toMatchObject(unknown("frobnicate"));
            await expect(engine.handle(c, "commands.list", { cwd: main, provider: "claude-code", command: "context" })).resolves.toBeArray();
            await expect(engine.handle(c, "commands.list", { cwd: linkTo(main), provider: "claude-code", command: "frobnicate" })).rejects.toMatchObject(unknown("frobnicate"));
            const saved = savedSessions().length;
            for (const worktreeChoice of [undefined, "auto"]) {
                await expect(engine.handle(c, "session.create", { cwd: main, model: "claude-code:default", text: "/frobnicate the header", ...(worktreeChoice ? { worktree: worktreeChoice } : {}) })).rejects.toMatchObject(unknown("frobnicate"));
            }
            expect(engine.runtimes.size).toBe(0);
            expect(savedSessions().length).toBe(saved);
            const made = (await engine.handle(c, "session.create", { cwd: main, model: "claude-code:default", text: "/context" })) as SessionSnapshot;
            expect(made.turns[0]!.prompt?.text).toBe("/context");
            // Not a subfolder of it, nor another repository: those keep the allowance.
            mkdirSync(join(main, "sub"));
            await expect(engine.handle(c, "commands.list", { cwd: join(main, "sub"), provider: "claude-code", command: "frobnicate" })).resolves.toBeArray();
            await expect(engine.handle(c, "commands.list", { cwd: repo().main, provider: "claude-code", command: "frobnicate" })).resolves.toBeArray();
        } finally {
            await engine.stop();
        }
    }, 60_000);

    test("one with Claude Code commands of its own (.claude/commands) has them beside another worktree's list, and how a command runs goes by its own", async () => {
        const { main, worktree } = repo();
        const engine = new Engine({ listModels });
        try {
            const c = client(engine);
            engine.cliCommandsReported("claude-code", worktree, ["code-review"]);
            mkdirSync(join(main, ".claude", "commands"), { recursive: true });
            writeFileSync(join(main, ".claude", "commands", "ship.md"), "Ship it.\n");
            const menu = (await engine.handle(c, "commands.list", { cwd: main, provider: "claude-code", command: "ship" })) as CommandInfo[];
            expect(menu.map((x) => x.name)).toEqual(expect.arrayContaining(["ship", "code-review"]));
            // A typo is still one there.
            await expect(engine.handle(c, "commands.list", { cwd: main, provider: "claude-code", command: "frobnicate" })).rejects.toMatchObject(unknown("frobnicate"));
            // An app's name is the folder's command only where it has one: another worktree's /settings isn't this one's.
            engine.cliCommandsReported("claude-code", worktree, ["code-review", "settings"]);
            await expect(engine.handle(c, "commands.list", { cwd: main, provider: "claude-code", command: "settings" })).rejects.toMatchObject(unknown("settings"));
            writeFileSync(join(main, ".claude", "commands", "settings.md"), "Mine.\n");
            await expect(engine.handle(c, "commands.list", { cwd: main, provider: "claude-code", command: "settings" })).resolves.toBeArray();
            // Before any list at all, too.
            const fresh = repo();
            mkdirSync(join(fresh.main, ".claude", "commands"), { recursive: true });
            writeFileSync(join(fresh.main, ".claude", "commands", "settings.md"), "Mine.\n");
            await expect(engine.handle(c, "commands.list", { cwd: fresh.main, provider: "claude-code", command: "settings" })).resolves.toBeArray();
            await expect(engine.handle(c, "commands.list", { cwd: fresh.worktree, provider: "claude-code", command: "settings" })).rejects.toMatchObject(unknown("settings"));
            rmSync(join(main, ".claude"), { recursive: true });
            await expect(engine.handle(c, "commands.list", { cwd: main, provider: "claude-code", command: "ship" })).rejects.toMatchObject(unknown("ship"));
            // A session there runs commands by what its CLI lists there, none yet.
            expect(engine.cliCommands("claude-code", main)).toBeUndefined();
        } finally {
            await engine.stop();
        }
    });

    test("a folder's own list comes first; the other way round too", async () => {
        const { main, worktree } = repo();
        const engine = new Engine({ listModels });
        try {
            const c = client(engine);
            engine.cliCommandsReported("claude-code", main, ["only-main"]);
            await expect(engine.handle(c, "commands.list", { cwd: worktree, provider: "claude-code", command: "only-main" })).resolves.toBeArray();
            await expect(engine.handle(c, "commands.list", { cwd: worktree, provider: "claude-code", command: "frobnicate" })).rejects.toMatchObject(unknown("frobnicate"));
            engine.cliCommandsReported("claude-code", worktree, ["only-worktree"]);
            await expect(engine.handle(c, "commands.list", { cwd: main, provider: "claude-code", command: "only-worktree" })).rejects.toMatchObject(unknown("only-worktree"));
            await expect(engine.handle(c, "commands.list", { cwd: main, provider: "claude-code", command: "only-main" })).resolves.toBeArray();
            await expect(engine.handle(c, "commands.list", { cwd: worktree, provider: "claude-code", command: "only-main" })).rejects.toMatchObject(unknown("only-main"));
        } finally {
            await engine.stop();
        }
    });
});
