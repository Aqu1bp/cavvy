// A worktree Cavvy made for a session shares its main checkout's local settings: "Always allow" rules and MCP approvals.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { gitArgv, gitEnv } = await import("../src/util/git");
const { paths } = await import("../src/config/paths");
const { localFolderOf } = await import("../src/config/shared-local");
const { loadSettings, updateSettings } = await import("../src/config/settings");
const { mcpFingerprint } = await import("../src/mcp/approval");
const { projectConfigSummary, trustFolder } = await import("../src/config/trust");
const { createWorktree, enterSessionWorktree } = await import("../src/server/worktrees");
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

test("a session's worktree keeps its rules in the main checkout's file, in the same subfolder, and has the main checkout's", async () => {
    const main = repo("rules");
    const wt = (await enterSessionWorktree({ cwd: main, name: "chat" })).path;
    expect(localFolderOf(wt)).toBe(main);
    expect(localFolderOf(join(wt, "src"))).toBe(join(main, "src"));
    expect(paths.localSettings(wt)).toBe(join(main, ".cavvy", "settings.local.json"));
    // Saved from the worktree: in the main checkout's file, and there for both.
    updateSettings("local", wt, (s) => void (s.permissions = { allow: ["Bash(ls)"] }));
    expect(JSON.parse(readFileSync(join(main, ".cavvy", "settings.local.json"), "utf8")).permissions.allow).toEqual(["Bash(ls)"]);
    trustFolder(wt);
    for (const at of [main, wt]) expect(loadSettings(at, { trusted: true }).permissions?.allow).toContain("Bash(ls)");
});

test("an MCP server approved in the main checkout is approved in its session worktrees while its entry is the same", async () => {
    const main = repo("mcp");
    const wt = (await enterSessionWorktree({ cwd: main, name: "chat" })).path;
    const server = { command: "node", args: ["server.js"] };
    expect(mcpFingerprint(server, wt)).toBe(mcpFingerprint(server, main));
    // Its working folder: the same place in each.
    expect(mcpFingerprint({ ...server, cwd: "src" }, wt)).toBe(mcpFingerprint({ ...server, cwd: "src" }, main));
    expect(mcpFingerprint({ ...server, cwd: "src" }, wt, join(wt, "src"))).toBe(mcpFingerprint({ ...server, cwd: "src" }, main, join(main, "src")));
    expect(mcpFingerprint({ ...server, args: ["other.js"] }, wt)).not.toBe(mcpFingerprint(server, main));
});

test("other worktrees, and a folder that only looks like one, keep their own", async () => {
    const main = repo("others");
    // New worktree…: no marker, it can be made from any commit.
    const other = (await createWorktree({ path: main, branch: "feature", folder: "feature" })).path;
    expect(localFolderOf(other)).toBe(other);
    expect(paths.localSettings(other)).toBe(join(other, ".cavvy", "settings.local.json"));
    expect(mcpFingerprint({ command: "node" }, other)).not.toBe(mcpFingerprint({ command: "node" }, main));
    // A folder in .claude/worktrees whose .git file names a session worktree's entry: Git's entry points elsewhere.
    const chat = (await enterSessionWorktree({ cwd: main, name: "chat" })).path;
    const fake = join(main, ".claude", "worktrees", "fake");
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, ".git"), readFileSync(join(chat, ".git")));
    expect(localFolderOf(fake)).toBe(fake);
    // Not in a repository's .claude/worktrees at all.
    expect(localFolderOf(join(main, "src"))).toBe(join(main, "src"));
});

test("a session worktree asks for trust over the main checkout's file only while the main checkout isn't trusted", async () => {
    const main = repo("trust");
    const wt = (await enterSessionWorktree({ cwd: main, name: "chat" })).path;
    expect(projectConfigSummary(wt)).toEqual([]);
    updateSettings("local", main, (s) => void (s.permissions = { allow: ["Bash(ls)"] }));
    // Trusted (repo() trusts it): what's in it is the user's.
    expect(projectConfigSummary(wt)).toEqual([]);
    const untrusted = join(realpathSync(iso.home), "untrusted");
    mkdirSync(untrusted);
    writeFileSync(join(untrusted, "a.txt"), "a\n");
    git(untrusted, "init", "-q", "-b", "main");
    git(untrusted, "add", ".");
    git(untrusted, "commit", "-qm", "initial");
    mkdirSync(join(untrusted, ".cavvy"));
    writeFileSync(join(untrusted, ".cavvy", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(*)"] } }));
    const inner = (await enterSessionWorktree({ cwd: untrusted, name: "chat" })).path;
    expect(projectConfigSummary(inner)).toEqual([".cavvy/settings.local.json"]);
});
