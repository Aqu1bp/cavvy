// What a new chat's shortcuts still ask: the folder's own Git metadata, and Claude Code's own hooks.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { gitArgv, gitEnv } = await import("../src/util/git");
const { trustFolder } = await import("../src/config/trust");
const { enterSessionWorktree } = await import("../src/server/worktrees");
const { ClaudeCodeBackend } = await import("../src/backends/claude-code");
const { getProvider } = await import("../src/providers/registry");
afterAll(() => iso.cleanup());

function git(cwd: string, ...args: string[]) {
    const r = Bun.spawnSync(gitArgv(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args]), { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe", timeout: 5000 });
    if (r.exitCode) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
}
function repo(name: string) {
    const main = join(realpathSync(iso.home), name);
    mkdirSync(join(main, "src"), { recursive: true });
    writeFileSync(join(main, "src", "index.ts"), "export {};\n");
    git(main, "init", "-q", "-b", "main");
    git(main, "add", ".");
    git(main, "commit", "-qm", "initial");
    trustFolder(main);
    return main;
}

test("a new chat's worktree starts at the folder's commit, in the same subfolder", async () => {
    const main = repo("plain\nname");
    const top = await enterSessionWorktree({ cwd: main, like: "top", detached: true });
    expect(top).toMatchObject({ sameFolder: true, baseLabel: "main", base: git(main, "rev-parse", "HEAD") });
    const sub = await enterSessionWorktree({ cwd: join(main, "src"), like: "sub", detached: true });
    expect(sub).toMatchObject({ sameFolder: true, cwd: join(sub.path, "src") });
    git(main, "checkout", "-q", "--detach");
    expect((await enterSessionWorktree({ cwd: main, like: "off", detached: true })).base).toBe(git(main, "rev-parse", "HEAD"));
});

test("a folder whose Git config moves its work tree elsewhere isn't the same folder, so its trust isn't passed on", async () => {
    const main = repo("moved"), other = repo("elsewhere");
    const linked = join(realpathSync(iso.home), "linked");
    git(main, "worktree", "add", "-q", "-b", "linked", linked);
    git(main, "config", "extensions.worktreeConfig", "true");
    git(linked, "config", "--worktree", "core.worktree", other);
    trustFolder(linked);
    expect((await enterSessionWorktree({ cwd: linked, like: "chat", detached: true })).sameFolder).toBe(false);
});

test("two worktree folders swapped by hand: a chat starts from the commit the folder is on, not the one Git lists there", async () => {
    const main = repo("swapped");
    const a = join(realpathSync(iso.home), "swap-a"), b = join(realpathSync(iso.home), "swap-b");
    git(main, "worktree", "add", "-q", "-b", "a", a);
    git(main, "worktree", "add", "-q", "-b", "b", b);
    git(b, "commit", "-q", "--allow-empty", "-m", "only on b");
    const onB = git(b, "rev-parse", "HEAD");
    renameSync(a, a + "-tmp");
    renameSync(b, a);
    renameSync(a + "-tmp", b);
    trustFolder(a);
    expect(readFileSync(join(a, ".git"), "utf8")).toContain("swap-b");
    expect(await enterSessionWorktree({ cwd: a, like: "chat", detached: true })).toMatchObject({ base: onB, baseLabel: "b" });
});

test("Claude Code isn't started ahead of the snapshot where its own settings have hooks for as it starts", () => {
    const claude = new ClaudeCodeBackend(getProvider("claude-code")!);
    const cwd = join(realpathSync(iso.home), "hooks"), file = join(cwd, ".claude", "settings.json");
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    expect(claude.holdsPrompt(cwd)).toBe(true);
    writeFileSync(file, JSON.stringify({ hooks: { PostToolUse: [{ hooks: [] }] } }));
    expect(claude.holdsPrompt(cwd)).toBe(true);
    writeFileSync(file, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "true" }] }] } }));
    expect(claude.holdsPrompt(cwd)).toBe(false);
    writeFileSync(file, JSON.stringify({ hooks: { InstructionsLoaded: [{ hooks: [{ type: "command", command: "true" }] }] } }));
    expect(claude.holdsPrompt(cwd)).toBe(false);
    writeFileSync(file, "{ \"hooks\": { \"SessionStart\": [ // not JSON");
    expect(claude.holdsPrompt(cwd)).toBe(false);
});

test("nor in a worktree of a checkout whose local settings have them", async () => {
    const claude = new ClaudeCodeBackend(getProvider("claude-code")!);
    const main = repo("local hooks");
    const chat = await enterSessionWorktree({ cwd: main, like: "chat", detached: true });
    expect(claude.holdsPrompt(chat.path)).toBe(true);
    mkdirSync(join(main, ".claude"), { recursive: true });
    writeFileSync(join(main, ".claude", "settings.local.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "true" }] }] } }));
    expect(claude.holdsPrompt(chat.path)).toBe(false);
});
