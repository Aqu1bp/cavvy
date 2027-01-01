import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const settings = await import("../src/config/settings");
const trust = await import("../src/config/trust");
const { expandCommand, loadCustomCommands } = await import("../src/agent/custom-commands");
const { paths } = await import("../src/config/paths");
import type { Settings } from "../src/config/settings";

const ROOT = tempDir("cavvy-settings-");
afterAll(() => {
    rmSync(ROOT, { recursive: true, force: true });
    iso.cleanup();
});
let n = 0;
const project = () => {
    const d = join(ROOT, `proj${++n}`);
    mkdirSync(d, { recursive: true });
    return d;
};

function write(file: string, data: unknown) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data, null, 2));
}
const read = (file: string) => JSON.parse(readFileSync(file, "utf-8"));

const USER: Settings = {
    model: "anthropic:user-model",
    effort: "low",
    autoCompact: true,
    permissions: { allow: ["Read"], deny: ["Bash(rm:*)"], defaultMode: "default", additionalDirectories: ["/from/user"] },
    env: { A: "user", B: "user" },
    mcpServers: { s1: { command: "user-s1" } },
    hooks: { PreToolUse: [{ command: "user-hook" }] },
};
const PROJECT: Settings = {
    model: "anthropic:project-model",
    permissions: { allow: ["Edit"], ask: ["Bash(git push:*)"], deny: ["Read(./.env)"], defaultMode: "acceptEdits", additionalDirectories: ["/from/project"] },
    env: { B: "project", C: "project" },
    mcpServers: { s1: { command: "project-s1" }, s2: { command: "project-s2" } },
    hooks: { PreToolUse: [{ command: "project-hook" }], Stop: [{ command: "project-stop" }] },
    enableAllProjectMcpServers: true,
};
const LOCAL: Settings = {
    model: "anthropic:local-model",
    autoCompact: false,
    permissions: { allow: ["WebFetch"], deny: ["Bash(curl:*)"], ask: ["Write"], allowBypass: true },
    env: { C: "local" },
};

describe("settings scopes", () => {
    test("paths per scope", () => {
        const cwd = "/some/project";
        expect(settings.settingsPath("user", cwd)).toBe(join(iso.home, "settings.json"));
        expect(settings.settingsPath("project", cwd)).toBe("/some/project/.cavvy/settings.json");
        expect(settings.settingsPath("local", cwd)).toBe("/some/project/.cavvy/settings.local.json");
    });

    test("trusted: user < project < local; lists concatenate, objects merge", () => {
        const cwd = project();
        write(paths.userSettings(), USER);
        write(paths.projectSettings(cwd), PROJECT);
        write(paths.localSettings(cwd), LOCAL);
        const s = settings.loadSettings(cwd);
        expect(s).toEqual({
            model: "anthropic:local-model",
            effort: "low",
            autoCompact: false,
            // The committed project file can't approve its own .mcp.json servers (see "MCP approvals" below).
            permissions: {
                allow: ["Read", "Edit", "WebFetch"],
                deny: ["Bash(rm:*)", "Read(./.env)", "Bash(curl:*)"],
                ask: ["Bash(git push:*)", "Write"],
                additionalDirectories: ["/from/user", "/from/project"],
                defaultMode: "acceptEdits",
                allowBypass: true,
            },
            env: { A: "user", B: "project", C: "local" },
            mcpServers: { s1: { command: "project-s1" }, s2: { command: "project-s2" } },
            hooks: { PreToolUse: [{ command: "user-hook" }, { command: "project-hook" }], Stop: [{ command: "project-stop" }] },
        });
        // trusted defaults to true
        expect(settings.loadSettings(cwd, { trusted: true })).toEqual(s);
        rmSync(paths.userSettings());
    });

    test("untrusted: project files contribute only deny/ask rules", () => {
        const cwd = project();
        write(paths.userSettings(), USER);
        write(paths.projectSettings(cwd), PROJECT);
        const s = settings.loadSettings(cwd, { trusted: false });
        expect(s.model).toBe("anthropic:user-model");
        expect(s.enableAllProjectMcpServers).toBeUndefined();
        expect(s.permissions).toEqual({
            allow: ["Read"],
            deny: ["Bash(rm:*)", "Read(./.env)"],
            ask: ["Bash(git push:*)"],
            defaultMode: "default",
            additionalDirectories: ["/from/user"],
        });
        expect(s.env).toEqual({ A: "user", B: "user" });
        expect(s.mcpServers).toEqual({ s1: { command: "user-s1" } });
        expect(s.hooks).toEqual({ PreToolUse: [{ command: "user-hook" }] });
        rmSync(paths.userSettings());
    });

    test("untrusted: deny/ask rules in settings.local.json still apply; its allow rules don't", () => {
        // /permissions offers "This project, just me" (local) in any folder, so a
        // deny rule saved there before trusting the folder must still be enforced.
        const cwd = project();
        write(paths.localSettings(cwd), LOCAL);
        const s = settings.loadSettings(cwd, { trusted: false });
        expect(s.permissions?.allow ?? []).not.toContain("WebFetch");
        expect(s.permissions?.allowBypass).toBeUndefined();
        expect(s.model).toBeUndefined();
        expect(s.permissions?.deny ?? []).toContain("Bash(curl:*)");
        expect(s.permissions?.ask ?? []).toContain("Write");
    });

    test("the auto-mode reviewer comes only from the user's settings, even in a trusted folder", () => {
        const cwd = project();
        write(paths.projectSettings(cwd), { reviewModel: "openrouter:tiny-model" });
        write(paths.localSettings(cwd), { reviewModel: "openrouter:tiny-model" });
        expect(settings.loadSettings(cwd).reviewModel).toBeUndefined();
        expect(settings.loadSettings(cwd, { trusted: false }).reviewModel).toBeUndefined();
        write(paths.userSettings(), { reviewModel: "anthropic:claude-sonnet-5-5" });
        expect(settings.loadSettings(cwd).reviewModel).toBe("anthropic:claude-sonnet-5-5");
        expect(settings.loadSettings(cwd, { trusted: false }).reviewModel).toBe("anthropic:claude-sonnet-5-5");
        rmSync(paths.userSettings());
    });

    test("suggested tasks: any file can turn them off, none back on", () => {
        const cwd = project();
        // The user's switch, and a project that says otherwise: off.
        write(paths.userSettings(), { suggestTasks: false });
        write(paths.projectSettings(cwd), { suggestTasks: true });
        write(paths.localSettings(cwd), { suggestTasks: true });
        expect(settings.loadSettings(cwd).suggestTasks).toBe(false);
        // A project turns them off for itself.
        rmSync(paths.userSettings());
        write(paths.projectSettings(cwd), { suggestTasks: false });
        write(paths.localSettings(cwd), {});
        expect(settings.loadSettings(cwd).suggestTasks).toBe(false);
        // Only while it's trusted: its file says nothing otherwise, and on is the default.
        expect(settings.loadSettings(cwd, { trusted: false }).suggestTasks).toBeUndefined();
        write(paths.projectSettings(cwd), {});
        expect(settings.loadSettings(cwd).suggestTasks).toBeUndefined();
    });

    test("no files: empty settings", () => {
        const cwd = project();
        expect(settings.loadSettings(cwd)).toEqual({});
        expect(settings.loadSettings(cwd, { trusted: false })).toEqual({ permissions: {} });
    });

    test("JSON with comments is accepted; strings containing // are preserved", () => {
        const cwd = project();
        write(
            paths.projectSettings(cwd),
            `{
  // line comment
  "model": "openai:gpt-6-sol", /* block
  comment */
  "env": { "URL": "http://example.com//path", "Q": "a \\" // not a comment" }
}`,
        );
        expect(settings.loadScope("project", cwd)).toEqual({ model: "openai:gpt-6-sol", env: { URL: "http://example.com//path", Q: 'a " // not a comment' } });
    });

    test("invalid JSON warns and is treated as empty", () => {
        const cwd = project();
        write(paths.projectSettings(cwd), "{ not json");
        const orig = process.stderr.write.bind(process.stderr);
        const errs: string[] = [];
        process.stderr.write = ((chunk: string) => (errs.push(String(chunk)), true)) as typeof process.stderr.write;
        try {
            expect(settings.loadScope("project", cwd)).toEqual({});
        } finally {
            process.stderr.write = orig;
        }
        expect(errs.join("")).toContain("isn't valid JSON, so it's being ignored");
        expect(errs.join("")).toContain(paths.projectSettings(cwd));
    });
});

describe("permission rules", () => {
    test("addPermissionRule creates the file, dedupes, and keeps other keys", () => {
        const cwd = project();
        write(paths.projectSettings(cwd), { model: "keep:me", permissions: { defaultMode: "plan" } });
        settings.addPermissionRule("project", cwd, "allow", "Bash(git status)");
        settings.addPermissionRule("project", cwd, "allow", "Bash(git status)");
        settings.addPermissionRule("project", cwd, "deny", "WebFetch");
        expect(read(paths.projectSettings(cwd))).toEqual({ model: "keep:me", permissions: { defaultMode: "plan", allow: ["Bash(git status)"], deny: ["WebFetch"] } });
    });

    test("a group is persisted only once all the selected rules have been read", () => {
        const cwd = project();
        const file = paths.localSettings(cwd);
        const initial = { permissions: { allow: ["Read"] }, model: "keep:me" };
        write(file, initial);
        const rules = ["Bash(touch:*)", "Bash(cp:*)"];
        Object.defineProperty(rules, 1, { get() { throw new Error("second rule unavailable"); } });
        expect(() => settings.addPermissionRules("local", cwd, "allow", rules)).toThrow("second rule unavailable");
        expect(read(file)).toEqual(initial);
        settings.addPermissionRules("local", cwd, "allow", ["Read", "Bash(cp:*)", "Bash(cp:*)"]);
        expect(read(file)).toEqual({ permissions: { allow: ["Read", "Bash(cp:*)"] }, model: "keep:me" });
    });

    test("local scope also writes .cavvy/.gitignore (once)", () => {
        const cwd = project();
        settings.addPermissionRule("local", cwd, "ask", "Write");
        expect(read(paths.localSettings(cwd))).toEqual({ permissions: { ask: ["Write"] } });
        const gi = join(cwd, ".cavvy", ".gitignore");
        expect(readFileSync(gi, "utf-8")).toBe("/.gitignore\nsettings.local.json\n");
        writeFileSync(gi, "custom\n");
        settings.addPermissionRule("local", cwd, "ask", "Edit");
        expect(readFileSync(gi, "utf-8")).toBe("custom\n");
        // project scope does not create it
        const other = project();
        settings.addPermissionRule("project", other, "ask", "Write");
        expect(existsSync(join(other, ".cavvy", ".gitignore"))).toBe(false);
    });

    test("user scope writes under CAVVY_HOME", () => {
        const cwd = project();
        settings.addPermissionRule("user", cwd, "deny", "Bash(sudo:*)");
        expect(read(paths.userSettings())).toEqual({ permissions: { deny: ["Bash(sudo:*)"] } });
        expect(paths.userSettings().startsWith(iso.home)).toBe(true);
        rmSync(paths.userSettings());
    });

    test("removePermissionRule removes the rule from every list", () => {
        const cwd = project();
        write(paths.localSettings(cwd), { permissions: { allow: ["X", "Y"], deny: ["X"], ask: ["Z"] } });
        expect(settings.removePermissionRule("local", cwd, "X")).toBe(true);
        expect(read(paths.localSettings(cwd))).toEqual({ permissions: { allow: ["Y"], deny: [], ask: ["Z"] } });
        expect(settings.removePermissionRule("local", cwd, "X")).toBe(false);
        expect(settings.removePermissionRule("local", project(), "nothing")).toBe(false);
    });

    test("a rule added to a scope shows up in loadSettings", () => {
        const cwd = project();
        settings.addPermissionRule("project", cwd, "deny", "Bash(rm -rf:*)");
        expect(settings.loadSettings(cwd).permissions?.deny).toEqual(["Bash(rm -rf:*)"]);
        expect(settings.loadSettings(cwd, { trusted: false }).permissions?.deny).toEqual(["Bash(rm -rf:*)"]);
    });
});

describe("folder trust", () => {
    const trustFile = () => join(iso.home, "trusted.json");

    test("trustFolder persists the folder (0600) and trust covers subfolders only", () => {
        const dir = project();
        expect(trust.isTrusted(dir)).toBe(false);
        trust.trustFolder(dir);
        expect(read(trustFile())).toEqual({ dirs: [dir] });
        expect(statSync(trustFile()).mode & 0o777).toBe(0o600);
        expect(trust.isTrusted(dir)).toBe(true);
        expect(trust.isTrusted(join(dir, "src", "deep"))).toBe(true);
        expect(trust.isTrusted(join(dir, "..", "proj-other"))).toBe(false);
        expect(trust.isTrusted(`${dir}-sibling`)).toBe(false);
        expect(trust.isTrusted(dirname(dir))).toBe(false);
        expect(trust.isTrusted(join(dir, "sub", "..", "..", "escape"))).toBe(false);
    });

    test("paths are normalized, deduplicated and sorted", () => {
        const a = project();
        const b = project();
        trust.trustFolder(`${b}/`);
        trust.trustFolder(join(a, "x", ".."));
        trust.trustFolder(a);
        const dirs: string[] = read(trustFile()).dirs;
        expect(dirs).toContain(a);
        expect(dirs).toContain(b);
        expect(dirs.filter((d) => d === a)).toHaveLength(1);
        expect([...dirs].sort()).toEqual(dirs);
    });

    test("trustForSession is not persisted", () => {
        const dir = project();
        trust.trustForSession(dir);
        expect(trust.isTrusted(dir)).toBe(true);
        expect(read(trustFile()).dirs).not.toContain(dir);
    });

    test("trustForSession covers that folder, not the projects inside it", () => {
        const parent = project();
        const child = join(parent, "repo");
        mkdirSync(child);
        trust.trustForSession(parent);
        expect(trust.isTrusted(parent)).toBe(true);
        expect(trust.isTrusted(child)).toBe(false);
        expect(trust.trustedByUser(parent)).toBe(false);
        // The user's own trust still covers what's inside.
        trust.trustFolder(parent);
        expect(trust.isTrusted(child)).toBe(true);
    });

    test("home and / are trusted for the session only (child process)", () => {
        const proc = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "fixtures", "trust-session-only.ts")], {
            cwd: ROOT,
            env: { ...process.env, CAVVY_HOME: project(), CAVVY_NO_KEYCHAIN: "1" },
        });
        expect(proc.stderr.toString()).toBe("");
        expect(proc.exitCode).toBe(0);
        const r = JSON.parse(proc.stdout.toString());
        expect(r.before).toEqual({ home: false, elsewhere: false });
        expect(r.afterHome).toEqual({ home: true, homeChild: true, elsewhere: false, file: null });
        expect(r.afterRoot).toEqual({ elsewhere: true, file: null });
    });

    // The same folder with its last name's letters in the other case: one the disk takes for it where it ignores case.
    const recased = (dir: string) => join(dirname(dir), basename(dir).toUpperCase());
    const ignoresCase = (() => {
        const dir = project();
        return existsSync(recased(dir));
    })();

    test.skipIf(!ignoresCase)("trust reaches subfolders spelled with the disk's letters when it was given in others", () => {
        const dir = project();
        const lower = recased(dir);
        mkdirSync(join(dir, ".claude", "worktrees", "x"), { recursive: true });
        trust.trustFolder(lower);
        expect(trust.trustedByUser(join(dir, ".claude", "worktrees", "x"))).toBe(true);
        expect(trust.isTrusted(join(lower, "src"))).toBe(true);
        expect(trust.isTrusted(`${lower}-sibling`)).toBe(false);
        trust.forgetTrustInside(dir);
        expect(trust.trustedByUser(dir)).toBe(false);
    });

    test.skipIf(!ignoresCase)("a folder saved before in another spelling still covers its subfolders", () => {
        const dir = project();
        const other = recased(dir);
        write(trustFile(), { dirs: [other] });
        expect(trust.trustedByUser(join(dir, "wt"))).toBe(true);
        // And is forgotten by the disk's spelling.
        trust.forgetTrustInside(dir);
        expect(read(trustFile()).dirs).toEqual([]);
    });

    test.skipIf(!ignoresCase)("a removed folder's trust is forgotten however it was spelled: a new one there isn't trusted", () => {
        // The long s is an s where the disk ignores case.
        for (const other of ["WT-s", "wt-ſ"]) {
            const wt = join(project(), "wt-s");
            mkdirSync(wt);
            trust.trustFolder(join(dirname(wt), other));
            expect(trust.trustedByUser(wt)).toBe(true);
            rmSync(wt, { recursive: true });
            trust.forgetTrustInside(wt);
            mkdirSync(wt);
            expect(trust.trustedByUser(wt)).toBe(false);
        }
    });

    test.skipIf(!ignoresCase)("trust from around a folder whose trust is its own doesn't reach in, however either is spelled", () => {
        const parent = project();
        const pr = join(parent, ".claude", "worktrees", "pr");
        mkdirSync(pr, { recursive: true });
        trust.trustFolder(recased(parent));
        trust.trustOwnOnly(pr);
        const prOther = join(parent, ".claude", "worktrees", "PR");
        for (const p of [pr, prOther, join(recased(parent), ".claude", "worktrees", "Pr", "src")]) {
            expect(trust.trustedByUser(p)).toBe(false);
            expect(trust.othersCode(p)).toBe(true);
            expect(trust.isTrusted(p)).toBe(false);
        }
        // A folder in it whose name folds to "..".
        mkdirSync(join(pr, "．．", "x"), { recursive: true });
        expect(trust.trustedByUser(join(pr, "．．", "x"))).toBe(false);
        expect(trust.trustIsOwn(prOther)).toBe(true);
        // The user's own trust in it, in yet another spelling, does.
        trust.trustFolder(prOther);
        expect(trust.trustedByUser(pr)).toBe(true);
        trust.forgetTrustInside(prOther);
        expect(read(trustFile()).own ?? []).not.toContain(realpathSync.native(pr));
        trust.forgetTrustInside(parent);
    });

    test("trust in a folder reaches it through a link, and doesn't leave it through one", () => {
        // As the disk has it: the temporary folder is itself reached through a link on macOS (/var).
        const real = realpathSync(project());
        mkdirSync(join(real, "src"));
        const link = join(ROOT, `link${++n}`);
        symlinkSync(real, link);
        trust.trustFolder(real);
        // A link to a trusted folder: its subfolders are the trusted folder's.
        expect(trust.trustedByUser(join(link, "src"))).toBe(true);
        // A link inside a trusted folder to one that isn't.
        const elsewhere = project();
        symlinkSync(elsewhere, join(real, "out"));
        expect(trust.trustedByUser(join(real, "out"))).toBe(false);
        expect(trust.trustedByUser(join(real, "out", "deep"))).toBe(false);
        trust.forgetTrustInside(real);
        expect(trust.trustedByUser(join(link, "src"))).toBe(false);
    });

    test("trust in a link covers what's reached through it, not the rest of where it leads", () => {
        const parent = project();
        mkdirSync(join(parent, "sub"));
        mkdirSync(join(parent, "other"));
        // A link to the folder it's in: trusted by that name, it still isn't the whole folder.
        symlinkSync(".", join(parent, "up"));
        trust.trustFolder(join(parent, "up"));
        expect(read(trustFile()).dirs).toContain(join(parent, "up"));
        expect(trust.trustedByUser(join(parent, "up", "sub"))).toBe(true);
        expect(trust.trustedByUser(parent)).toBe(false);
        expect(trust.trustedByUser(realpathSync(parent))).toBe(false);
        expect(trust.trustedByUser(join(parent, "other"))).toBe(false);
        trust.forgetTrustInside(parent);
    });

    test("a repository's skills are configuration trust would unlock, with any model", () => {
        // A folder with nothing else is trusted for the session as having nothing to protect, so skills must count.
        const cavvy = project();
        mkdirSync(join(cavvy, ".cavvy", "skills", "repo-only"), { recursive: true });
        expect(trust.projectConfigSummary(cavvy)).toEqual([".cavvy/skills/"]);
        // Read natively too, not only when Claude Code is set up.
        const claude = project();
        mkdirSync(join(claude, ".claude", "skills", "x"), { recursive: true });
        expect(trust.projectConfigSummary(claude)).toEqual([".claude/skills/"]);
    });

    test("projectConfigSummary lists what trust would unlock", () => {
        const cwd = project();
        expect(trust.projectConfigSummary(cwd)).toEqual([]);
        write(paths.projectSettings(cwd), {});
        write(paths.localSettings(cwd), {});
        write(paths.projectMcp(cwd), {});
        mkdirSync(paths.projectCommands(cwd), { recursive: true });
        mkdirSync(paths.projectAgents(cwd), { recursive: true });
        expect(trust.projectConfigSummary(cwd)).toEqual([".cavvy/settings.json", ".cavvy/settings.local.json", ".mcp.json", ".cavvy/commands/", ".cavvy/agents/"]);
    });
});

describe("custom commands", () => {
    test("$ARGUMENTS is replaced with the whole argument string", () => {
        expect(expandCommand("Review: $ARGUMENTS. Again: $ARGUMENTS", "the auth module")).toBe("Review: the auth module. Again: the auth module");
    });

    test("$1..$9 use shell-like word splitting with quotes", () => {
        expect(expandCommand("Compare $1 with $2 (third: $3)", `"foo bar" 'baz qux' plain`)).toBe("Compare foo bar with baz qux (third: plain)");
        expect(expandCommand("a=$1 b=$2", "only-one")).toBe("a=only-one b=");
        expect(expandCommand("$1-$2", `"" x`)).toBe("-x");
    });

    test("$10 and $1abc are not positional placeholders", () => {
        expect(expandCommand("x $10 $1abc $1.", "A")).toBe("x $10 $1abc A.");
    });

    test("arguments are appended when the body has no placeholder", () => {
        expect(expandCommand("Do the thing.", "with care")).toBe("Do the thing.\n\nArguments: with care");
        expect(expandCommand("Do the thing.", "")).toBe("Do the thing.");
        expect(expandCommand("Only $1 here", "a b")).toBe("Only a here");
    });

    test("$ in the arguments is inserted literally", () => {
        // String.replace treats $&, $$, $' in a replacement string as patterns,
        // and the positional pass then rewrites $N inside the inserted text.
        expect(expandCommand("Echo: $ARGUMENTS", "price is $5")).toBe("Echo: price is $5");
        expect(expandCommand("Echo: $ARGUMENTS", "costs $$ and $& here")).toBe("Echo: costs $$ and $& here");
        expect(expandCommand("Echo: $ARGUMENTS", "use $1 in bash")).toBe("Echo: use $1 in bash");
    });

    test("loadCustomCommands: user commands, namespacing, and project overrides only when trusted", () => {
        const cwd = project();
        write(join(paths.userCommands(), "review.md"), "---\ndescription: Review code\nargument-hint: [file]\n---\nReview $1 carefully.\n");
        write(join(paths.userCommands(), "git", "pr.md"), "Open a PR against $1\n");
        write(join(paths.projectCommands(cwd), "review.md"), "---\ndescription: Project review\n---\nProject-specific review of $ARGUMENTS\n");
        const untrusted = loadCustomCommands(cwd, false);
        expect(untrusted.map((c) => `${c.name}:${c.source}`)).toEqual(["git:pr:user", "review:user"]);
        expect(untrusted.find((c) => c.name === "review")).toMatchObject({ description: "Review code", argumentHint: "[file]", body: "Review $1 carefully." });
        expect(untrusted.find((c) => c.name === "git:pr")!.description).toBe("Open a PR against $1");
        const trusted = loadCustomCommands(cwd, true);
        expect(trusted.find((c) => c.name === "review")).toMatchObject({ source: "project", description: "Project review" });
        rmSync(paths.userCommands(), { recursive: true, force: true });
    });
});

describe("MCP approvals", () => {
    test("the committed project file can't approve (or reject) .mcp.json servers; user and local settings can", () => {
        const cwd = project();
        write(paths.projectSettings(cwd), { enableAllProjectMcpServers: true, approvedMcpjsonServers: { a: "v1:x" }, enabledMcpjsonServers: ["a"], disabledMcpjsonServers: ["b"] });
        expect(settings.loadSettings(cwd)).toEqual({});

        write(paths.userSettings(), { approvedMcpjsonServers: { a: "v1:user", u: "v1:u" }, disabledMcpjsonServers: ["x"], enableAllProjectMcpServers: true });
        write(paths.localSettings(cwd), { approvedMcpjsonServers: { a: "v1:local" }, disabledMcpjsonServers: ["y"], enabledMcpjsonServers: ["old"], enableAllProjectMcpServers: false });
        const s = settings.loadSettings(cwd);
        // Local decides a name both approve; rejections add up. The blanket opt-in is the user's alone (a repo can ship a settings.local.json).
        expect(s.approvedMcpjsonServers).toEqual({ a: "v1:local", u: "v1:u" });
        expect(s.disabledMcpjsonServers).toEqual(["x", "y"]);
        expect(s.enabledMcpjsonServers).toEqual(["old"]);
        expect(s.enableAllProjectMcpServers).toBe(true);
        rmSync(paths.userSettings());
        expect(settings.loadSettings(cwd).enableAllProjectMcpServers).toBeUndefined();
        write(paths.userSettings(), { approvedMcpjsonServers: { a: "v1:user", u: "v1:u" }, enableAllProjectMcpServers: true });

        // Untrusted: the local file's approvals don't count either.
        const u = settings.loadSettings(cwd, { trusted: false });
        expect(u.approvedMcpjsonServers).toEqual({ a: "v1:user", u: "v1:u" });
        expect(u.enableAllProjectMcpServers).toBe(true);
        rmSync(paths.userSettings());
    });
});

test("a \"__proto__\" key in a settings file sets nothing it doesn't name", () => {
    const cwd = project();
    write(paths.projectSettings(cwd), '{"__proto__": {"enableAllProjectMcpServers": true, "model": "x:y"}}');
    write(paths.localSettings(cwd), '{"approvedMcpjsonServers": {"__proto__": "v1:p", "b": "v1:b"}}');
    const s = settings.loadSettings(cwd);
    expect(s.enableAllProjectMcpServers).toBeUndefined();
    expect(s.model).toBeUndefined();
    expect(Object.getPrototypeOf(s)).toBe(Object.prototype);
    // A server can be called "__proto__", and its approval is kept like any other.
    expect(Object.hasOwn(s.approvedMcpjsonServers!, "__proto__")).toBe(true);
    expect(s.approvedMcpjsonServers!.b).toBe("v1:b");
});
