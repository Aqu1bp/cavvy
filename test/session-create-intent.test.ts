// session.create deciding what a client would otherwise decide itself (SessionCreateParams, feature
// "session.create.intent"): `worktree: "auto"` (Home's default rule), `effort` checked against the model, and the first
// message sent with it, an unknown /command refused before anything is made. Without them, as before (own-worktree.test.ts).

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isolate } from "./helpers/isolate";
import type { HelloResult, SessionSnapshot } from "../src/server/protocol";

const iso = isolate();
const { startMockLlm } = await import("../scripts/mock-llm");
const { Engine } = await import("../src/server/engine");
const { getProvider } = await import("../src/providers/registry");
const { gitArgv, gitEnv } = await import("../src/util/git");

const mock = startMockLlm({ delayMs: 0 });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
const SETTINGS = { model: "mock:mock-opus", smallModel: "mock:mock-haiku" };
writeFileSync(join(iso.home, "settings.json"), JSON.stringify(SETTINGS));
const folders = join(realpathSync(tmpdir()), `cavvy-iso-${Math.random().toString(36).slice(2)}`);
afterAll(() => {
    mock.stop();
    iso.cleanup();
    rmSync(folders, { recursive: true, force: true });
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(gitArgv(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Cavvy Test", "-c", "user.email=test@example.invalid", ...args]), { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
}

function repo(name: string, o: { commit?: boolean } = {}) {
    const main = join(folders, name);
    mkdirSync(main, { recursive: true });
    git(main, "init", "-b", "main");
    writeFileSync(join(main, "readme.txt"), "hello\n");
    if (o.commit !== false) {
        git(main, "add", "-A");
        git(main, "commit", "-m", "Initial commit");
    }
    return main;
}

function plainFolder(name: string) {
    const dir = join(folders, name);
    mkdirSync(dir, { recursive: true });
    return dir;
}

function client(engine: InstanceType<typeof Engine>) {
    const c = { subs: new Set<string>(), sent: [] as any[], send(m: unknown) { c.sent.push(m); } };
    engine.clients.add(c as never);
    return c;
}

async function until(fn: () => boolean, ms = 15_000) {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await Bun.sleep(20);
}

/** The mock provider listed with `mock-opus` taking only low and high effort. */
const listModels = async () => [{ provider: getProvider("mock")!, status: "ok" as const, models: [{ provider: "mock", id: "mock-opus", name: "Mock Opus", effortLevels: ["low" as const, "high" as const] }, { provider: "mock", id: "mock-haiku", name: "Mock Haiku" }] }];

const worktreesOf = (main: string) => (existsSync(join(main, ".claude", "worktrees")) ? readdirSync(join(main, ".claude", "worktrees")) : []);
const savedSessions = () => (existsSync(join(iso.home, "projects")) ? readdirSync(join(iso.home, "projects"), { recursive: true }).filter((f) => String(f).endsWith(".jsonl")) : []);

describe("hello", () => {
    test("says the server takes session.create's intent", async () => {
        const engine = new Engine({ listModels });
        try {
            const hello = (await engine.handle(client(engine) as never, "hello", {})) as HelloResult;
            expect(hello.features).toContain("session.create.intent");
        } finally {
            await engine.stop();
        }
    });
});

describe('session.create worktree: "auto"', () => {
    test("a Git repository: a worktree of its own, named from the first message", async () => {
        const main = repo("auto-git");
        const engine = new Engine({ listModels });
        try {
            const snap = (await engine.handle(client(engine) as never, "session.create", { cwd: main, worktree: "auto", text: "Please fix the header count for worktrees" })) as SessionSnapshot;
            const path = join(main, ".claude", "worktrees", "fix-header-count-worktrees");
            expect(snap.state.cwd).toBe(path);
            expect(git(path, "branch", "--show-current")).toBe("");
            expect((engine.runtimes.get(snap.state.id) as any).session.meta.from).toBe(main);
            // Without a message: a made-up name, still its own.
            const bare = (await engine.handle(client(engine) as never, "session.create", { cwd: main, worktree: "auto" })) as SessionSnapshot;
            expect(bare.state.cwd).toStartWith(join(main, ".claude", "worktrees") + "/");
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("a folder that isn't in a repository: the folder itself", async () => {
        const dir = plainFolder("auto-plain");
        const engine = new Engine({ listModels });
        try {
            const snap = (await engine.handle(client(engine) as never, "session.create", { cwd: dir, worktree: "auto" })) as SessionSnapshot;
            expect(snap.state.cwd).toBe(dir);
            expect((engine.runtimes.get(snap.state.id) as any).session.meta.from).toBeUndefined();
        } finally {
            await engine.stop();
        }
    });

    test("a repository with no commit yet: the folder itself, where { about } is refused as before", async () => {
        const main = repo("auto-unborn", { commit: false });
        const engine = new Engine({ listModels });
        try {
            const snap = (await engine.handle(client(engine) as never, "session.create", { cwd: main, worktree: "auto", text: "start the project" })) as SessionSnapshot;
            expect(snap.state.cwd).toBe(main);
            expect(worktreesOf(main)).toEqual([]);
            const err = await engine.handle(client(engine) as never, "session.create", { cwd: main, worktree: { about: "start the project" } }).catch((e) => e);
            expect(err.code).toBe("worktree_failed");
        } finally {
            await engine.stop();
        }
    });

    test("anything else is refused as before, now naming auto too", async () => {
        const engine = new Engine({ listModels });
        try {
            const err = await engine.handle(client(engine) as never, "session.create", { cwd: plainFolder("auto-bad"), worktree: "yes" }).catch((e) => e);
            expect(err).toMatchObject({ code: "invalid", message: 'worktree must be an object or "auto"' });
            expect(engine.runtimes.size).toBe(0);
        } finally {
            await engine.stop();
        }
    });
});

describe("session.create effort", () => {
    test("one its model takes is set; another, or no level, is refused before anything is made", async () => {
        const main = repo("effort");
        const engine = new Engine({ listModels });
        try {
            const c = client(engine) as never;
            const snap = (await engine.handle(c, "session.create", { cwd: main, effort: "high" })) as SessionSnapshot;
            expect(snap.state.effort).toBe("high");
            expect(snap.state.model?.ref).toBe("mock:mock-opus");
            const n = engine.runtimes.size;
            // The default model (mock-opus) takes low and high only.
            await expect(engine.handle(c, "session.create", { cwd: main, worktree: "auto", text: "tune it", effort: "max" })).rejects.toMatchObject({ code: "effort_unavailable" });
            await expect(engine.handle(c, "session.create", { cwd: main, effort: "huge" })).rejects.toMatchObject({ code: "effort_unavailable" });
            // Another model asked for: its efforts count; one this machine lacks is refused.
            const haiku = (await engine.handle(c, "session.create", { cwd: main, model: "mock:mock-haiku", effort: "max" })) as SessionSnapshot;
            expect(haiku.state).toMatchObject({ model: { ref: "mock:mock-haiku" }, effort: "max" });
            await expect(engine.handle(c, "session.create", { cwd: main, model: "nobody:x", effort: "low" })).rejects.toMatchObject({ code: "model_unavailable" });
            expect(engine.runtimes.size).toBe(n + 1);
            expect(worktreesOf(main)).toEqual([]);
        } finally {
            await engine.stop();
        }
    });
});

describe("session.create with a first message", () => {
    test("sent with it, images too: in the snapshot, and the model gets it", async () => {
        const dir = plainFolder("first");
        const engine = new Engine({ listModels });
        try {
            const c = client(engine);
            const before = mock.requests.length;
            const snap = (await engine.handle(c as never, "session.create", { cwd: dir, text: "describe this picture", images: [{ mediaType: "image/png", data: PNG }] })) as SessionSnapshot;
            expect(snap.turns).toHaveLength(1);
            expect(snap.turns[0]!.prompt?.text).toBe("describe this picture");
            const rt = engine.runtimes.get(snap.state.id)!;
            await until(() => rt.idle && rt.session.messageCount > 1);
            const asked = mock.requests.slice(before).find((r) => r.kind === "turn");
            expect(asked).toMatchObject({ images: 1 });
            expect(asked!.prompt).toContain("describe this picture");
            // Watched: what follows comes to the window, after what the snapshot had.
            expect(c.subs.has(snap.state.id)).toBe(true);
            const seqs = c.sent.filter((m) => m.type === "session.ops" && m.sessionId === snap.state.id).map((m) => m.seq);
            expect(seqs.length).toBeGreaterThan(0);
            expect(Math.min(...seqs)).toBeGreaterThan(snap.seq);
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("an unknown /command is refused before anything is made, with Home's error; literal sends it", async () => {
        const main = repo("unknown");
        const engine = new Engine({ listModels });
        try {
            const c = client(engine) as never;
            const saved = savedSessions().length;
            const err = await engine.handle(c, "session.create", { cwd: main, worktree: "auto", text: "/frobnicate the header" }).catch((e) => e);
            expect(err).toMatchObject({ code: "unknown_command", message: "Unknown command /frobnicate" });
            // As Home's check says (commands.list) for the same folder.
            await expect(engine.handle(c, "commands.list", { cwd: main, command: "frobnicate" })).rejects.toMatchObject({ code: "unknown_command", message: err.message });
            expect(engine.runtimes.size).toBe(0);
            expect(worktreesOf(main)).toEqual([]);
            expect(savedSessions().length).toBe(saved);
            // A command there is goes ahead (/review is the server's own).
            const known = (await engine.handle(c, "session.create", { cwd: main, text: "/review" })) as SessionSnapshot;
            expect(known.state.id).toBeTruthy();
            // Sent as a message.
            const literal = (await engine.handle(c, "session.create", { cwd: main, text: "/frobnicate the header", literal: true })) as SessionSnapshot;
            expect(literal.turns[0]!.prompt?.text).toBe("/frobnicate the header");
        } finally {
            await engine.stop();
        }
    }, 30_000);

    test("refused once made: the session goes, its worktree with it, and the error is the reply", async () => {
        const main = repo("refused");
        const engine = new Engine({ listModels });
        try {
            const c = client(engine);
            const saved = savedSessions().length;
            // Worktrees kept until asked about: one a failed request made still goes.
            writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ ...SETTINGS, worktree: { cleanup: "ask" } }));
            // A command there is, that takes no attachments: only the session's send can say so.
            const err = await engine.handle(c as never, "session.create", { cwd: main, worktree: "auto", text: "/compact", images: [{ mediaType: "image/png", data: PNG }] }).catch((e) => e);
            expect(err.code).toBe("no_attachments");
            expect(engine.runtimes.size).toBe(0);
            await until(() => worktreesOf(main).length === 0);
            expect(worktreesOf(main)).toEqual([]);
            expect(savedSessions().length).toBe(saved);
            expect(c.subs.size).toBe(0);
        } finally {
            writeFileSync(join(iso.home, "settings.json"), JSON.stringify(SETTINGS));
            await engine.stop();
        }
    }, 30_000);
});
