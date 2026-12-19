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
const { projectConfigSummary, trustFolder, trustForSession } = await import("../src/config/trust");
const { createWorktree, enterSessionWorktree } = await import("../src/server/worktrees");
const { Engine } = await import("../src/server/engine");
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
    // Declared in the main checkout, run in a worktree: where it runs counts, as it is.
    expect(mcpFingerprint({ ...server, cwd: wt }, main)).not.toBe(mcpFingerprint(server, main));
    // Pinned to a folder in the main checkout: the same approval from the main checkout and its worktrees, as it runs there.
    expect(mcpFingerprint({ ...server, cwd: join(main, "src") }, wt)).toBe(mcpFingerprint({ ...server, cwd: join(main, "src") }, main));
});

test("other worktrees, and a folder that only looks like one, keep their own", async () => {
    // Cavvy's marker planted in another worktree's Git entry (a command could write it) isn't Cavvy's record of it.
    const planted = repo("planted");
    const pr = (await createWorktree({ path: planted, branch: "pr", folder: "pr" })).path;
    writeFileSync(join(planted, ".git", "worktrees", "pr", "cavvy-worktree.json"), JSON.stringify({ name: "pr", branch: "pr", base: "0".repeat(40), createdAt: 0 }));
    expect(localFolderOf(pr)).toBe(pr);
    // A session's worktree removed, and another made at its path: not the one recorded.
    const again = (await enterSessionWorktree({ cwd: planted, name: "again" })).path;
    expect(localFolderOf(again)).toBe(planted);
    git(planted, "worktree", "remove", "--force", again);
    await Bun.sleep(5);
    git(planted, "worktree", "add", "-q", "-b", "other", again);
    expect(localFolderOf(again)).toBe(again);
    // A folder named with a backslash next to a session's worktree: not its subfolder.
    const chat = (await enterSessionWorktree({ cwd: planted, name: "chat" })).path;
    const odd = join(planted, ".claude", "worktrees", "chat\\sub");
    mkdirSync(odd);
    if (process.platform !== "win32") expect(localFolderOf(odd)).toBe(odd);
    expect(localFolderOf(chat)).toBe(planted);
    const main = repo("others");
    // New worktree…: no marker, it can be made from any commit.
    const other = (await createWorktree({ path: main, branch: "feature", folder: "feature" })).path;
    expect(localFolderOf(other)).toBe(other);
    expect(paths.localSettings(other)).toBe(join(other, ".cavvy", "settings.local.json"));
    expect(mcpFingerprint({ command: "node" }, other)).not.toBe(mcpFingerprint({ command: "node" }, main));
    // A folder in .claude/worktrees whose .git file names a session worktree's entry: Git's entry points elsewhere.
    const session = (await enterSessionWorktree({ cwd: main, name: "chat" })).path;
    const fake = join(main, ".claude", "worktrees", "fake");
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, ".git"), readFileSync(join(session, ".git")));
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
    expect(projectConfigSummary(inner)).toEqual(["untrusted/.cavvy/settings.local.json"]);
});

test("a file that turns up later in an untrusted main checkout isn't taken in full in a worktree trusted for having nothing", async () => {
    const main = join(realpathSync(iso.home), "later");
    mkdirSync(main);
    writeFileSync(join(main, "a.txt"), "a\n");
    git(main, "init", "-q", "-b", "main");
    git(main, "add", ".");
    git(main, "commit", "-qm", "initial");
    const wt = (await enterSessionWorktree({ cwd: main, name: "chat" })).path;
    trustForSession(wt);
    // A pull brings one in, say.
    mkdirSync(join(main, ".cavvy"));
    writeFileSync(join(main, ".cavvy", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(*)"], deny: ["Bash(rm:*)"] } }));
    const s = loadSettings(wt, { trusted: true });
    expect(s.permissions?.allow ?? []).not.toContain("Bash(*)");
    expect(s.permissions?.deny).toContain("Bash(rm:*)");
    // The user's own word for the worktree: in full.
    trustFolder(wt);
    expect(loadSettings(wt, { trusted: true }).permissions?.allow).toContain("Bash(*)");
});

test("a rule saved in one folder reaches the others open on the same file", async () => {
    const main = repo("reload");
    const wt = (await enterSessionWorktree({ cwd: main, name: "chat" })).path;
    trustFolder(wt);
    const engine = new Engine({ listModels: async () => [] });
    try {
        const a = engine.workspaceFor(main);
        const b = engine.workspaceFor(wt);
        updateSettings("local", wt, (s) => void (s.permissions = { allow: ["Bash(make)"] }));
        engine.localSettingsChanged(wt);
        for (const w of [a, b]) expect(w.settings.permissions?.allow).toContain("Bash(make)");
    } finally {
        await engine.stop();
    }
});

test("a rule the user saves from a worktree trusted for having nothing counts there, though the main checkout isn't trusted", async () => {
    const main = join(realpathSync(iso.home), "fresh");
    mkdirSync(main);
    writeFileSync(join(main, "a.txt"), "a\n");
    git(main, "init", "-q", "-b", "main");
    git(main, "add", ".");
    git(main, "commit", "-qm", "initial");
    // `cavvy --worktree` in a clean repository: only the worktree is opened, and it has nothing to protect.
    const wt = (await enterSessionWorktree({ cwd: main, name: "chat" })).path;
    trustForSession(wt);
    updateSettings("local", wt, (s) => void (s.permissions = { allow: ["Bash(make)"] }));
    expect(loadSettings(wt, { trusted: true }).permissions?.allow).toContain("Bash(make)");
    // Saved again over what the user's saves wrote: still theirs.
    updateSettings("local", wt, (s) => void s.permissions!.allow!.push("Bash(ls)"));
    expect(loadSettings(wt, { trusted: true }).permissions?.allow).toEqual(["Bash(make)", "Bash(ls)"]);
    // Replaced by something else (a pull, say): not theirs, nor after a save over it.
    const file = join(main, ".cavvy", "settings.local.json");
    writeFileSync(file, JSON.stringify({ permissions: { allow: ["Bash(*)"] } }));
    expect(loadSettings(wt, { trusted: true }).permissions?.allow ?? []).not.toContain("Bash(*)");
    updateSettings("local", wt, (s) => void s.permissions!.allow!.push("Bash(pwd)"));
    expect(loadSettings(wt, { trusted: true }).permissions?.allow ?? []).not.toContain("Bash(*)");
});
