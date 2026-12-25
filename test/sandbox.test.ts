// The auto-mode shell sandbox: the policy and profile it generates, the
// command heuristics around it, and (on macOS) what a sandboxed command can
// and can't actually do.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const { home: CAVVY_HOME, cleanup } = isolate();
const { sandboxPolicy, seatbeltProfile, bwrapArgs, sandboxArgv, needsHostAccess, accessNeeded, looksDestructive, blockedBySandbox, sandboxKind, SANDBOX_HINT, WORKTREE_HINT } = await import("../src/permissions/sandbox");
const { antigravityConfigDirs, opencodeConfigDir } = await import("../src/config/paths");
const { pushesDefaultBranch, configTarget } = await import("../src/permissions/bash-safety");
const { shellWord } = await import("../src/permissions/command-words");
const { isReadOnlyCommand } = await import("../src/permissions/read-only");
const { ANALYSIS_LIMIT, commandsWithDirs } = await import("../src/permissions/located-commands");
const { analyzeCommand } = await import("../src/permissions/shell-scan");
const { BashTool, BashOutputTool, KillShellTool, killAllShells, sandboxOutputHint } = await import("../src/tools/bash");
import type { Sandbox } from "../src/permissions/sandbox";

afterAll(cleanup);

const real = (p: string) => realpathSync(p);

describe("sandboxPolicy", () => {
    test("writable: the workspace roots and the temp dirs; protected: Cavvy config and home; unreadable: credentials", () => {
        const ws = real(tempDir());
        const home = real(tempDir());
        const p = sandboxPolicy([ws], { cavvyHome: CAVVY_HOME, home });
        expect(p.writable).toContain(ws);
        expect(p.writable).toContain(real(tmpdir()));
        expect(p.writable).toContain(process.platform === "darwin" ? "/private/tmp" : "/tmp");
        // OpenCode's global config (its plugins run when it starts) too, wherever the workspace is.
        expect(p.readOnly).toEqual([join(ws, ".cavvy"), join(ws, ".harness"), join(ws, ".mcp.json"), join(ws, "opencode.json"), join(ws, "opencode.jsonc"), real(CAVVY_HOME), opencodeConfigDir(home), ...antigravityConfigDirs(home)]);
        // The agent CLIs' config folders: OpenCode's and Grok's (plugins, hooks) as Claude Code's and Codex's.
        expect(p.cliConfig).toEqual([".claude", ".codex", ".opencode", ".grok", ".agents"].map((c) => join(ws, c)));
        for (const c of [".ssh", ".aws", ".gnupg", ".config/gcloud", ".netrc", ".npmrc", ".git-credentials", "Library/Keychains"]) expect(p.unreadable).toContain(join(home, c));
        // The secrets and accounts/ can't be read or listed; the rest of the home can be listed, not read.
        for (const f of ["credentials.json", "providers.json", "accounts"]) expect(p.unreadable).toContain(join(real(CAVVY_HOME), f));
        expect(p.unreadable).not.toContain(real(CAVVY_HOME));
        expect(p.contentsUnreadable).toEqual([real(CAVVY_HOME)]);
        // Covered before a repo exists, so `git init` can't plant hooks either.
        expect(p.gitDirs).toEqual([join(ws, ".git")]);
    });

    test("OpenCode's global config where XDG_CONFIG_HOME puts it", () => {
        const home = real(tempDir());
        const prev = process.env.XDG_CONFIG_HOME;
        try {
            process.env.XDG_CONFIG_HOME = join(home, "xdg");
            const p = sandboxPolicy([home], { cavvyHome: CAVVY_HOME, home });
            expect(p.readOnly).toContain(join(home, "xdg", "opencode"));
            expect(p.readOnly).not.toContain(join(home, ".config", "opencode"));
        } finally {
            if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
            else process.env.XDG_CONFIG_HOME = prev;
        }
    });

    test("with the workspace at home, ~/.config can't be moved: moved away, edited and moved back, it'd plant OpenCode plugins", () => {
        const home = real(tempDir());
        const prev = process.env.XDG_CONFIG_HOME;
        delete process.env.XDG_CONFIG_HOME;
        try {
            const p = sandboxPolicy([home], { cavvyHome: CAVVY_HOME, home });
            const fixed = seatbeltProfile(p).split("\n").find((l) => l.startsWith("(deny file-write* (literal "))!;
            expect(fixed).toContain(`(literal "${join(home, ".config")}")`);
            expect(fixed).toContain(`(literal "${home}")`);
        } finally {
            if (prev !== undefined) process.env.XDG_CONFIG_HOME = prev;
        }
    });

    test("a worktree's own git dir and the shared one are writable and protected", () => {
        const main = real(tempDir());
        const common = join(main, ".git");
        const own = join(common, "worktrees", "wt");
        mkdirSync(own, { recursive: true });
        writeFileSync(join(own, "commondir"), "../..\n");
        const wt = real(tempDir());
        writeFileSync(join(wt, ".git"), `gitdir: ${own}\n`);
        const p = sandboxPolicy([wt], { cavvyHome: CAVVY_HOME });
        expect(p.writable).toContain(own);
        expect(p.writable).toContain(common);
        expect(p.gitDirs).toEqual([join(wt, ".git"), own, common]);
    });

    test("a worktree's git dirs are resolved once: a repointed .git file doesn't widen later policies", () => {
        const main = real(tempDir());
        const own = join(main, ".git", "worktrees", "wt");
        mkdirSync(own, { recursive: true });
        const wt = real(tempDir());
        writeFileSync(join(wt, ".git"), `gitdir: ${own}\n`);
        const first = sandboxPolicy([wt], { cavvyHome: CAVVY_HOME });
        const elsewhere = real(tempDir());
        writeFileSync(join(wt, ".git"), `gitdir: ${elsewhere}\n`);
        const second = sandboxPolicy([wt], { cavvyHome: CAVVY_HOME });
        expect(second.writable).toEqual(first.writable);
        expect(second.writable).not.toContain(elsewhere);
    });

    test("roots given twice or through a symlink appear once, resolved", () => {
        const ws = real(tempDir());
        const link = join(tempDir(), "link");
        require("fs").symlinkSync(ws, link);
        expect(sandboxPolicy([ws, link], { cavvyHome: CAVVY_HOME }).writable.filter((w) => w === ws)).toHaveLength(1);
    });
});

describe("seatbeltProfile", () => {
    const policy = { writable: ["/w/proj", "/private/tmp"], readOnly: ["/w/proj/.cavvy", "/h"], unreadable: ["/home/.ssh", "/h"], gitDirs: ["/w/proj/.git"] };
    const profile = seatbeltProfile(policy);

    test("network: everything denied, then only localhost (no unix-socket allowance)", () => {
        expect(profile).toContain("(deny network*)");
        expect(profile).toContain('(allow network-outbound (remote ip "localhost:*"))');
        expect(profile).toContain('(allow network-bind (local ip "localhost:*"))');
        expect(profile).not.toMatch(/unix-socket/);
        expect(profile).not.toMatch(/\(allow network\* /);
    });

    test("writes: denied everywhere, allowed in the writable dirs, then denied again for protected paths", () => {
        const lines = profile.split("\n");
        const denyAll = lines.indexOf('(deny file-write* (subpath "/"))');
        const allow = lines.findIndex((l) => l.startsWith("(allow file-write*"));
        const protect = lines.findIndex((l) => l.startsWith("(deny file-write*") && l.includes("/w/proj/.cavvy"));
        expect(denyAll).toBeGreaterThan(-1);
        // Later rules win, so the order is what makes the exceptions work.
        expect(allow).toBeGreaterThan(denyAll);
        expect(protect).toBeGreaterThan(allow);
        expect(lines[allow]).toContain('(subpath "/w/proj")');
        for (const p of ["/w/proj/.git/hooks", "/w/proj/.git/config", "/w/proj/.git/config.worktree", "/w/proj/.git/info/attributes", "/w/proj/.git/commondir", "/w/proj/.git/gitdir", "/h"]) {
            expect(lines[protect]).toContain(`(subpath "${p}")`);
        }
        expect(profile).toContain(
            '(deny file-write* (regex #"^/w/proj/\\.git/(modules|worktrees)/.+/(hooks(/|$)|config$|config\\.worktree$|info/attributes$|commondir$|gitdir$)") (regex #"^/w/proj/\\.git/(modules|worktrees(/[^/]+)?)$"))',
        );
        expect(profile).toContain('(deny file-read* (subpath "/home/.ssh") (subpath "/h"))');
    });

    test("the git dirs themselves can't be written: moved away and back, or repointed, they'd dodge the rules", () => {
        const lines = profile.split("\n");
        const allow = lines.findIndex((l) => l.startsWith("(allow file-write*"));
        // The git dir, .git/info, and the writable directories above them (here the workspace root).
        const own = lines.indexOf('(deny file-write* (literal "/w/proj/.git") (literal "/w/proj") (literal "/w/proj/.git/info"))');
        expect(own).toBeGreaterThan(allow);
        expect(seatbeltProfile({ ...policy, gitDirs: [] })).not.toContain("(deny file-write* )");
        // Unreadable paths can't be written or renamed either.
        expect(lines.find((l) => l.includes("/w/proj/.cavvy"))).toContain('(subpath "/home/.ssh")');
    });

    test("signals stay inside; app launching, launchd jobs and escape services are denied", () => {
        expect(profile).toContain("(deny signal)\n(allow signal (target same-sandbox))");
        expect(profile).toContain("(deny lsopen)");
        expect(profile).toContain("(deny job-creation)");
        for (const s of ["com.apple.coreservices.appleevents", "com.apple.pasteboard.1", "com.apple.SecurityServer", "com.apple.windowserver.active"]) expect(profile).toContain(`(global-name "${s}")`);
        for (const x of ["/usr/bin/osascript", "/usr/bin/open", "/bin/launchctl", "/usr/bin/security", "/usr/bin/crontab"]) expect(profile).toContain(`(literal "${x}")`);
    });

    test("quotes and backslashes in paths can't break out of the profile's strings", () => {
        const p = seatbeltProfile({ writable: ['/w/a"b\\c'], readOnly: [], unreadable: [], gitDirs: ['/w/a"b'] });
        expect(p).toContain('(subpath "/w/a\\"b\\\\c")');
        expect(p).toContain('#"^/w/a\\"b/(modules');
    });
});

test("bwrapArgs binds existing paths: writable read-write, protected read-only, unreadable hidden", () => {
    const ws = real(tempDir());
    mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
    mkdirSync(join(ws, ".git", "modules", "sub", "hooks"), { recursive: true });
    writeFileSync(join(ws, ".git", "modules", "sub", "config"), "");
    const secret = join(ws, "secret-dir");
    mkdirSync(secret);
    writeFileSync(join(ws, "secret-file"), "");
    const wt = real(tempDir());
    writeFileSync(join(wt, ".git"), "gitdir: /elsewhere\n");
    const args = bwrapArgs({ writable: [ws, "/nonexistent-dir"], readOnly: [join(ws, ".mcp.json")], unreadable: [secret, join(ws, "secret-file")], gitDirs: [join(ws, ".git"), join(wt, ".git")] });
    expect(args.slice(0, 8)).toEqual(["--die-with-parent", "--new-session", "--unshare-net", "--unshare-pid", "--unshare-ipc", "--ro-bind", "/", "/"]);
    const pairs = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
    // Git dirs bound onto themselves are mount points: they can't be moved or replaced.
    expect(pairs("--bind")).toEqual([ws, join(ws, ".git"), join(ws, ".git", "modules", "sub")]);
    expect(pairs("--ro-bind")).toContain(join(wt, ".git"));
    expect(pairs("--ro-bind")).toContain(join(ws, ".git", "hooks"));
    expect(pairs("--ro-bind")).toContain(join(ws, ".git", "modules", "sub", "hooks"));
    expect(pairs("--ro-bind")).toContain(join(ws, ".git", "modules", "sub", "config"));
    expect(pairs("--tmpfs")[0]).toBe(secret);
    // Read-only, as Seatbelt has it: a write there fails rather than landing in the empty folder.
    expect(pairs("--remount-ro")).toEqual([secret]);
    // Nothing is mounted beneath a hidden folder: it has no room for it, and it's hidden already.
    mkdirSync(join(secret, "inner"));
    const nested = bwrapArgs({ writable: [ws], readOnly: [], unreadable: [secret, join(secret, "inner")], gitDirs: [] });
    expect(nested.flatMap((a, i) => (a === "--tmpfs" ? [nested[i + 1]] : [])).filter((d) => d!.startsWith(secret))).toEqual([secret]);
    expect(args.join(" ")).toContain(`--ro-bind /dev/null ${join(ws, "secret-file")}`);
    expect(sandboxArgv({ kind: "bwrap", policy: { writable: [], readOnly: [], unreadable: [], gitDirs: [] } }, "/bin/sh", "echo hi").slice(-4)).toEqual(["--", "/bin/sh", "-c", "echo hi"]);
});

describe("needsHostAccess", () => {
    test.each([
        "npm install lodash", "npm i", "pnpm add zod", "yarn add react", "bun install", "pip install -r requirements.txt", "pip3 install x",
        "python3 -m pip install -e .", "uv sync", "cargo add serde", "go get ./...", "git push", "git fetch origin", "git pull --rebase",
        "git clone https://github.com/a/b", "curl https://example.com", "wget https://example.com/x", "ssh host", "gh pr create",
        "docker build .", "kubectl get pods", "npx prettier --write .", "brew install jq", "kill 4821", "pkill -f jest", "open .", "crontab -l",
        "cd sub && npm ci", "FOO=1 npm install", "git -C . push", "git -c http.proxy=x fetch", "git --git-dir .git pull",
    ])("%p needs the network or the host", (cmd) => {
        expect(needsHostAccess(cmd)).toBeDefined();
    });

    test.each([
        "npm test", "npm run build", "npm run deploy:staging", "bun test", "bun run x.ts", "make", "cargo build", "go test ./...",
        "python3 -m venv .venv", "python3 -m pytest", "git commit -am x", "git status", "git rebase main", "node script.js",
        "curl -s http://localhost:3000/", "curl http://127.0.0.1:8080/api", "sleep 5 & kill %1", "tsc --noEmit",
    ])("%p runs locally", (cmd) => {
        expect(needsHostAccess(cmd)).toBeUndefined();
    });

    test("a local URL next to a remote one still needs the network", () => {
        expect(needsHostAccess("curl http://localhost:3000 https://example.com")).toBe("curl");
    });
});

describe("accessNeeded", () => {
    test.each([
        ["npm install lodash", { network: "npm install" }],
        ["bun add zod", { network: "bun add" }],
        ["uv sync", { network: "uv sync" }],
        ["python3 -m pip install -e .", { network: "python3 -m pip" }],
        ["curl https://example.com", { network: "curl" }],
        ["npx prettier --write .", { network: "npx" }],
        ["git clone https://github.com/a/b", { network: "git clone" }],
        ["git clone git@github.com:a/b.git", { host: "git clone" }],
        ["git clone ssh://git@github.com/a/b https://x", { host: "git clone" }],
        ["git fetch origin", { host: "git fetch" }],
        ["npm publish", { host: "npm publish" }],
        ["bun upgrade", { host: "bun upgrade" }],
        ["uv tool install ruff", { host: "uv tool" }],
        ["cargo add serde", { host: "cargo add" }],
        ["npm install && gh pr create", { network: "npm install", host: "gh" }],
        ["curl --version", {}],
        ["curl http://localhost:3000/", {}],
        // .git/worktrees is read-only in the sandbox.
        ["git worktree add -b x .claude/worktrees/x", { host: "git worktree add" }],
        ["git -C repo worktree remove wt", { host: "git worktree remove" }],
        ["git worktree prune", { host: "git worktree prune" }],
        ["git worktree list", {}],
        ["git worktree lock wt", {}],
        ["npm test", {}],
    ])("%p", (cmd, want) => {
        expect(accessNeeded(cmd)).toEqual(want);
    });

    test("npx and bunx of a tool the project has installed need nothing; a version, a scope or pnpx do", () => {
        const ws = real(tempDir());
        mkdirSync(join(ws, "node_modules", ".bin"), { recursive: true });
        mkdirSync(join(ws, "packages", "app"), { recursive: true });
        writeFileSync(join(ws, "node_modules", ".bin", "jest"), "");
        for (const cmd of ["npx jest --runInBand", "bunx jest", "npx --no-install jest", "cd packages/app && npx jest"]) expect(accessNeeded(cmd, ws)).toEqual({});
        expect(accessNeeded("npx jest", join(ws, "packages", "app"))).toEqual({});
        for (const cmd of ["npx jest@29", "npx @jest/core", "pnpx jest", "npx prettier", "cd $PKG && npx jest"]) expect(accessNeeded(cmd, ws).network).toBeDefined();
        // Without a directory to look in, it's assumed to download.
        expect(accessNeeded("npx jest").network).toBe("npx");
    });
});

describe("programs inside shell bodies", () => {
    const shapes = [
        (c: string) => `mkdir -p /tmp/x && cd /tmp/x && for n in 29 48 50; do ${c}; done`,
        (c: string) => `while read n; do ${c}; done < list.txt`,
        (c: string) => `until false; do ${c}; done`,
        (c: string) => `if true; then ${c}; fi`,
        (c: string) => `if false; then true; elif true; then ${c}; else true; fi`,
        (c: string) => `case "$n" in a|b) true ;; *) ${c} ;; esac`,
        (c: string) => `f() { ${c}; }; f`,
        (c: string) => `f-name() { ${c}; }; f-name`,
        (c: string) => `case x\nin x) ${c};; esac`,
        (c: string) => `case $(printf x) in x) ${c};; esac`,
        (c: string) => `case $(printf in) in x) ${c};; esac`,
        (c: string) => `case "a in b" in *) ${c};; esac`,
        (c: string) => `case x in a) true ;& x) ${c};; esac`,
        (c: string) => `case x in a) true ;;& x) ${c};; esac`,
        (c: string) => `function f { ${c}; }; f`,
        (c: string) => `{ ${c}; }`,
        (c: string) => `( ${c} )`,
        ...["sh", "bash", "zsh", "dash"].map((sh) => (c: string) => `${sh} -c ${shellWord(c)}`),
        (c: string) => `bash -lc ${shellWord(`for n in 1; do ${c}; done`)}`,
        ...["-exec", "-execdir", "-ok", "-okdir"].map((flag) => (c: string) => `find . -name '*.md' ${flag} ${c} {} \\;`),
        (c: string) => `find . -exec ${c} {} +`,
        (c: string) => `parallel ${c} ::: 29 48`,
        (c: string) => `parallel ${shellWord(c)} ::: 29 48`,
        (c: string) => `parallel --jobs 2 ${c} ::: 29 48`,
        (c: string) => `xargs -n 1 ${c}`,
    ];

    test.each(shapes.map((shape) => [shape("gh issue view 29"), shape] as const))("detects programs in %s", (_, shape) => {
        expect(accessNeeded(shape("gh issue view 29"))).toEqual({ host: "gh" });
        expect(accessNeeded(shape("curl -s https://example.com"))).toEqual({ network: "curl" });
        expect(accessNeeded(shape("echo gh"))).toEqual({});
        expect(looksDestructive(shape("git reset --hard"))).toBe("git reset --hard");
        expect(looksDestructive(shape("git status"))).toBeUndefined();
        expect(pushesDefaultBranch(shape("git push origin main"))).toBe("git push to main");
        expect(pushesDefaultBranch(shape("git push origin topic"))).toBeUndefined();
        expect(configTarget(shape("git config core.hooksPath /tmp/hooks"))).toBeDefined();
        expect(configTarget(shape("git status"))).toBeUndefined();
        expect(isReadOnlyCommand(shape("rm scratch"))).toBe(false);
    });

    test("substitutions in loop headers do not hide the body", () => {
        expect(accessNeeded("for n in $(seq 1 3); do curl -s https://example.com; done")).toEqual({ network: "curl" });
        expect(accessNeeded("for n in 1; do for m in 2; do gh issue view 29; done; done")).toEqual({ host: "gh" });
        expect(accessNeeded("case x in a) true;; b) case y in *) gh issue view 29;; esac;; esac")).toEqual({ host: "gh" });
    });

    test.each([
        "echo 'for n in 1; do gh issue view 29; done'",
        "printf '%s' 'bash -c gh'",
        "find . -name gh",
        "for n in gh curl; do echo $n; done",
        "case gh in gh) echo gh;; esac",
        "bash -c 'echo gh'",
        "parallel echo gh ::: 29 48",
        "'if' gh issue view 29",
        "echo do gh issue view 29",
    ])("does not execute data in %p", (cmd) => {
        expect(accessNeeded(cmd)).toEqual({});
    });

    test("directory changes in loops and branches remain unknown afterwards", () => {
        for (const cmd of [
            "for n in 1 2; do cd sub; git status; done; git status",
            "while true; do git status; cd sub; done; git status",
            "if true; then cd sub; fi; git status",
        ]) {
            const commands = commandsWithDirs(cmd, "/project").filter((c) => c.argv[0] === "git");
            expect(commands.length).toBeGreaterThan(0);
            // The unchanged legacy view is retained; supplemental evidence adds
            // the unknown directory rather than replacing any old command.
            expect(commands.some((c) => c.dir === null)).toBe(true);
        }
        const commands = commandsWithDirs("bash -c 'cd sub; git status'; git status", "/project");
        expect(commands.filter((c) => c.argv[0] === "git").map((c) => c.dir)).toEqual(["/project", "/project/sub", null]);
        expect(commandsWithDirs("find . -execdir git status \\;", "/project").at(-1)?.dir).toBeNull();
    });

    test("compound bodies preserve known directories before them and protect uncertain pushes", () => {
        const ws = real(tempDir());
        mkdirSync(join(ws, ".git"));
        writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
        expect(pushesDefaultBranch("git push; for n in 1; do cd sub; done", ws)).toBe("git push from main");
        expect(pushesDefaultBranch("cd .; { git push; }", ws)).toBe("git push from main");
        expect(pushesDefaultBranch("for n in 1; do cd sub; done; git push", ws)).toBeDefined();
        expect(pushesDefaultBranch("for n in 1; do cd sub; done; git push origin HEAD", ws)).toBeDefined();
        writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/topic\n");
        expect(pushesDefaultBranch("for n in 1; do cd sub; done; git push", ws)).toBe("git push (branch unknown)");
        expect(pushesDefaultBranch("for n in 1; do cd sub; done; git push origin HEAD", ws)).toBe("git push to HEAD (branch unknown)");
        expect(pushesDefaultBranch("for n in 1; do cd sub; done; git push origin topic", ws)).toBeUndefined();
    });

    test("nested scripts have a bounded depth and leave outer commands visible", () => {
        let cmd = "gh issue view 29";
        for (let i = 0; i < 4; i++) cmd = `sh -c ${shellWord(cmd)}`;
        expect(accessNeeded(cmd)).toEqual({ host: "gh" });
        for (let i = 0; i < 8; i++) cmd = `sh -c ${shellWord(cmd)}`;
        expect(commandsWithDirs(cmd, undefined).length).toBeLessThanOrEqual(5);
        expect(accessNeeded(`${cmd}; curl https://example.com`)).toMatchObject({ host: ANALYSIS_LIMIT });
        expect(accessNeeded(`echo ${"x".repeat(260_000)}; gh issue view 29`).host).toBe("gh");
    });
});

describe("protective analysis regressions", () => {
    // Recorded by running these exact inputs through HEAD^'s bash-safety,
    // sandbox, rules and checker modules, with a Seatbelt checker.
    const baseline = [
        { suffix: "git restore tracked.txt", destructive: "git restore", access: {}, push: undefined, config: undefined, behavior: "ask", classifier: true },
        { suffix: "git push origin main", destructive: undefined, access: { host: "git push" }, push: "git push to main", config: undefined, behavior: "ask", classifier: undefined },
        { suffix: "curl https://example.com", destructive: undefined, access: { network: "curl" }, push: undefined, config: undefined, behavior: "deny", classifier: undefined },
        { suffix: "git config core.hooksPath /tmp/hooks", destructive: undefined, access: {}, push: undefined, config: "git settings that run programs", behavior: "ask", classifier: undefined },
    ] as const;
    test.each(["cat <<'EOF'\ncase x in\nEOF\n", "case x in case ) true;; esac; "])("retains HEAD^ protections after %p", async (prefix) => {
        const { PermissionChecker } = await import("../src/permissions/checker");
        const checker = new PermissionChecker(() => ({}), CAVVY_HOME, () => "seatbelt");
        for (const expected of baseline) {
            const cmd = prefix + expected.suffix;
            expect(looksDestructive(cmd)).toBe(expected.destructive);
            expect(accessNeeded(cmd)).toEqual(expected.access);
            expect(pushesDefaultBranch(cmd)).toBe(expected.push);
            expect(configTarget(cmd)).toBe(expected.config);
            const decision = checker.check(BashTool, { command: cmd }, "auto", CAVVY_HOME);
            expect(decision.behavior).toBe(expected.behavior);
            expect(decision.needsClassifier).toBe(expected.classifier);
            for (const original of analyzeCommand(cmd).commands) {
                expect(commandsWithDirs(cmd, undefined).some((c) => c.text === original.text && JSON.stringify(c.argv) === JSON.stringify(original.argv))).toBe(true);
            }
        }
    });

    test("heredoc data does not feed body discovery", () => {
        const cmd = "cat <<'EOF'\ndo curl https://example.com\nif true; then gh issue list\nEOF\necho done";
        expect(accessNeeded(cmd)).toEqual({});
        expect(commandsWithDirs(cmd, undefined).map((c) => c.text)).toEqual(expect.arrayContaining(analyzeCommand(cmd).commands.map((c) => c.text)));
    });

    test("real scripts beside heredoc data are analyzed without exhausting the budget", async () => {
        const { PermissionChecker } = await import("../src/permissions/checker");
        const checker = new PermissionChecker(() => ({}), CAVVY_HOME, () => "seatbelt");
        for (const cmd of [
            "cat <<EOF\nhello\nEOF\nsh -c 'git restore tracked.txt'",
            "sh -c 'git restore tracked.txt'; cat <<EOF\nhello\nEOF",
        ]) {
            expect(commandsWithDirs(cmd, undefined).exhausted).toBe(false);
            expect(looksDestructive(cmd)).toBe("git restore");
            expect(checker.check(BashTool, { command: cmd }, "auto", CAVVY_HOME)).toMatchObject({ behavior: "ask", needsClassifier: true });
        }
        expect(accessNeeded("cat <<'EOF'\nsh -c 'curl https://example.com'\nEOF")).toEqual({});
    });

    test("find candidates that overlap operands retain legacy destructive evidence", async () => {
        const cmd = "find . -name -exec -exec git restore tracked.txt \\;";
        expect(looksDestructive(cmd)).toBe("git restore");
        const { PermissionChecker } = await import("../src/permissions/checker");
        const checker = new PermissionChecker(() => ({}), CAVVY_HOME, () => "seatbelt");
        expect(checker.check(BashTool, { command: cmd }, "auto", CAVVY_HOME)).toMatchObject({ behavior: "ask", needsClassifier: true });
    });

    const pathological = [
        Array(20).fill("sh -c " + shellWord("parallel ".repeat(20) + "echo hi")).join("; "),
        "parallel ".repeat(100) + "echo hi",
        Array(1500).fill("echo hi").join("; "),
        Array.from({ length: 8 }).reduce<string>((cmd) => "sh -c " + shellWord(cmd), "git restore tracked.txt"),
        "eval ".repeat(40) + "git push origin main",
        "time ".repeat(4000) + "echo hi",
        "find . " + "-exec ".repeat(900) + "echo hi \\;",
        "if ".repeat(40) + "git restore tracked.txt",
    ];
    test.each(pathological.map((cmd, i) => [i, cmd] as const))("bounds pathological analysis %i and fails closed", async (_, cmd) => {
        const start = performance.now();
        expect(looksDestructive(cmd)).toBeDefined();
        expect(performance.now() - start).toBeLessThan(200);
        expect(commandsWithDirs(cmd, undefined).exhausted).toBe(true);
        expect(accessNeeded(cmd).host).toBeDefined();
        expect(accessNeeded(cmd).network).toBeDefined();
        expect(pushesDefaultBranch(cmd)).toBeDefined();
        expect(configTarget(cmd)).toBeDefined();
        const { PermissionChecker } = await import("../src/permissions/checker");
        const checker = new PermissionChecker(() => ({}), CAVVY_HOME, () => "seatbelt");
        const decision = checker.check(BashTool, { command: cmd }, "auto", CAVVY_HOME);
        expect(decision.behavior).toBe("ask");
        expect(decision.needsClassifier).toBeUndefined();
    });

    test("decoded child scripts retain inline deletion checks", async () => {
        const cmd = `sh -c 'python -c "os.'remove'(path)"'`;
        expect(looksDestructive(cmd)).toBe("deletes files");
        const { PermissionChecker } = await import("../src/permissions/checker");
        const checker = new PermissionChecker(() => ({}), CAVVY_HOME, () => "seatbelt");
        expect(checker.check(BashTool, { command: cmd }, "auto", CAVVY_HOME)).toMatchObject({ behavior: "ask", needsClassifier: true });
    });

    test("deduplication distinguishes unknown from unspecified directories", () => {
        const cmd = "sh -c 'git checkout tracked.txt'; find . -execdir git checkout tracked.txt \\;";
        const commands = commandsWithDirs(cmd, undefined).filter((c) => c.argv[0] === "git");
        expect(commands.map((c) => c.dir)).toEqual([undefined, null]);
        expect(looksDestructive(cmd)).toBe("git checkout (discards changes)");
    });

    test("deduplicates identical scripts while retaining different directories", () => {
        const script = "sh -c 'echo hi'";
        const commands = commandsWithDirs(`${script}; ${script}; cd sub; ${script}`, "/project");
        expect(commands.filter((c) => c.text === "echo hi").map((c) => c.dir)).toEqual(["/project", null]);
        expect(commands.exhausted).toBe(false);
    });
});

describe("sandbox output hints", () => {
    const sandbox: Sandbox = { kind: "seatbelt", policy: { writable: [], readOnly: [], unreadable: [], gitDirs: [] } };
    const blocked = "failed to read configuration: open /home/test/.config/gh/config.yml: operation not permitted";

    test.each([blocked, "mkdir /protected: Read-only file system", "touch: file.txt: Operation not permitted", "EPERM: operation not permitted, open '/protected'", "Could not resolve host: example.com", "getaddrinfo ENOTFOUND example.com"])("exit zero still reports strong evidence: %p", (output) => {
        const hint = sandboxOutputHint(sandbox, output, undefined, false);
        expect(hint).toContain("may have been blocked");
        expect(hint).toContain(SANDBOX_HINT);
    });

    test.each(["fetch failed", "Connection refused", "Failed to connect", "all tests passed", "PASS handles EPERM gracefully\n1 test passed", "PASS handles EROFS gracefully\n1 test passed", "Operation not permitted", "Read-only file system", "ENOTFOUND", "PASS handles ENOTFOUND gracefully", "Could not resolve host:"])("exit zero ignores weak evidence: %p", (output) => {
        expect(sandboxOutputHint(sandbox, output, undefined, false)).toBeUndefined();
    });

    test("failures retain the existing broader hints", () => {
        expect(sandboxOutputHint(sandbox, "fetch failed", undefined, true)).toContain(SANDBOX_HINT);
        expect(sandboxOutputHint(sandbox, blocked, undefined, true)).not.toContain("may have been blocked");
    });

    test.each([0, 1, null])("BashOutput includes hints at status %p, even when filtered", async (exitCode) => {
        const shell = { output: blocked, readOffset: 0, exitCode, sandboxed: true,
            sandboxHint: () => sandboxOutputHint(sandbox, blocked, undefined, exitCode !== null && exitCode !== 0) };
        const ctx = { state: { shells: new Map([["test", shell]]) } } as any;
        expect((await BashOutputTool.run({ bash_id: "test", filter: "no-match" }, ctx)).content).toContain(SANDBOX_HINT);
        shell.sandboxed = false;
        expect((await BashOutputTool.run({ bash_id: "test" }, ctx)).content).not.toContain(SANDBOX_HINT);
    });

    test("unsandboxed foreground output does not get a sandbox hint", async () => {
        const ws = real(tempDir());
        const ctx = { state: { cwd: ws, projectRoot: ws, shells: new Map() }, settings: {}, signal: new AbortController().signal } as any;
        const result = await BashTool.run({ command: `printf '%s' ${shellWord(blocked)}` }, ctx);
        expect(result.isError).toBe(false);
        expect(result.content).toBe(blocked);
    });
});

describe("Bash allowedHosts validation", () => {
    const v = (allowedHosts: unknown) => BashTool.validate!({ command: "true", allowedHosts } as any, {} as any);
    test("host names, wildcards and ports pass", () => {
        expect(v(["registry.npmjs.org", "*.example.com", "example.com:8443", "10.0.0.5", "[::1]:5432"])).toBeUndefined();
        expect(v(undefined)).toBeUndefined();
    });
    test("URLs, bare wildcards and non-strings don't", () => {
        expect(v(["https://registry.npmjs.org"])).toContain('"https://registry.npmjs.org" isn\'t a host');
        expect(v(["*", "*.com"])).toContain("aren't hosts");
        expect(v([42])).toContain("42");
        expect(v("registry.npmjs.org")).toBe("allowedHosts must be an array of host names");
        expect(v(Array.from({ length: 31 }, (_, i) => `h${i}.example.com`))).toContain("at most 30");
    });
});

describe("looksDestructive", () => {
    test.each([
        "rm build.log", "rm -rf dist", "cd x && rm -f y", "ls | xargs rm", "find . -name '*.o' -delete", "find . -exec rm {} \\;",
        "bash -c 'rm -rf src'", "unlink f", "truncate -s 0 f", "shred f", "git rm f", "git clean -fd", "git checkout -- src",
        "git checkout .", "git checkout -f main", "git switch --discard-changes main", "git restore src/a.ts", "git restore --staged --worktree a",
        "git reset --hard", "git stash drop", "git stash clear", "git branch -D old", "git branch -df old", "git reflog expire --all",
        "git gc --prune=now", "git worktree remove x", "git update-ref -d refs/heads/x", "git filter-branch --tree-filter x",
        "python3 -c 'import shutil; shutil.rmtree(\"x\")'", "node -e \"require('fs').rmSync('x',{recursive:true})\"", "python -c 'import os; os.remove(\"x\")'",
        "/bin/rm src/index.ts", "ls | xargs /bin/rm", "git -C . restore src/a.ts", "git -c core.x=1 clean -fd", "git --work-tree=. checkout -- a",
        "git checkout main src/a.ts", "git checkout '*.ts'", "git checkout --theirs a.ts", "git checkout -b fresh --force", "git checkout -fb fresh",
    ])("%p deletes or discards", (cmd) => {
        expect(looksDestructive(cmd)).toBeDefined();
    });

    test.each([
        "npm test", "git commit -am x", "git checkout -b feat", "git checkout main", "git switch main", "git restore --staged a",
        "git reset --soft HEAD~1", "git reset HEAD~1", "git stash", "git stash pop", "git branch -d merged", "docker run --rm alpine true",
        "echo hello", "mkdir -p out", "mv a b", "git commit -m 'remove the old flag'", "git checkout -b feat origin/main", "git -C sub checkout main",
    ])("%p doesn't", (cmd) => {
        expect(looksDestructive(cmd)).toBeUndefined();
    });

    test("with cwd, git checkout of a name that's a file there discards it; of a branch it doesn't", () => {
        const ws = real(tempDir());
        mkdirSync(join(ws, "sub", "src"), { recursive: true });
        writeFileSync(join(ws, "sub", "src", "a.ts"), "");
        expect(looksDestructive("git checkout sub/src/a.ts", ws)).toBeDefined();
        expect(looksDestructive("git -C sub checkout src/a.ts", ws)).toBeDefined();
        expect(looksDestructive("git checkout sub", ws)).toBeDefined();
        expect(looksDestructive("git checkout feature/login", ws)).toBeUndefined();
        // Following cd, and assuming the worst after one it can't follow.
        expect(looksDestructive("cd sub/src && git checkout a.ts", ws)).toBeDefined();
        expect(looksDestructive("cd sub && git -C src checkout a.ts", ws)).toBeDefined();
        expect(looksDestructive("cd sub && git checkout feature/login", ws)).toBeUndefined();
        expect(looksDestructive('cd "$DIR" && git checkout main', ws)).toBeDefined();
    });
});

describe("pushesDefaultBranch", () => {
    test.each([
        ["git push origin main", "git push to main"],
        ["git push origin HEAD:main", "git push to main"],
        ["git push origin feature:refs/heads/master", "git push to master"],
        ["git push -u origin +HEAD:trunk", "git push to trunk"],
        ["git -C sub push origin main", "git push to main"],
        ["git push --all origin", "git push --all"],
        ["git push --mirror", "git push --mirror"],
        ["cd x && git push origin main", "git push to main"],
        ["git --git-dir .git push origin main", "git push to main"],
    ])("%p", (cmd, why) => {
        expect(pushesDefaultBranch(cmd)).toBe(why);
    });

    test.each(["git push", "git push -u origin dark-mode", "git push origin main-fix", "git push origin HEAD:feature/main", "git push -o ci.skip origin feat", "git push origin -o main feat", "git pull origin main", "git push --repo main origin feat"])(
        "%p doesn't",
        (cmd) => {
            expect(pushesDefaultBranch(cmd)).toBeUndefined();
        },
    );

    test("follows cd to the repo whose branch it checks", () => {
        const parent = real(tempDir());
        mkdirSync(join(parent, "repo", ".git"), { recursive: true });
        writeFileSync(join(parent, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
        expect(pushesDefaultBranch("cd repo && git push", parent)).toBe("git push from main");
        expect(pushesDefaultBranch("git push", parent)).toBeUndefined();
    });

    test("a redirection after the push doesn't read as a remote or branch", () => {
        const repo = real(tempDir());
        mkdirSync(join(repo, ".git"));
        writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
        for (const cmd of ["git push 2>&1", "git push origin 2>/dev/null", "git push >/dev/null 2>&1 | tail -1"]) expect(pushesDefaultBranch(cmd, repo)).toBe("git push from main");
        expect(pushesDefaultBranch("git push origin feat 2>&1", repo)).toBeUndefined();
    });

    test("a HEAD that isn't a regular file (a FIFO would block) is ignored, not read", () => {
        const repo = real(tempDir());
        mkdirSync(join(repo, ".git"));
        Bun.spawnSync(["mkfifo", join(repo, ".git", "HEAD")]);
        const t0 = Date.now();
        expect(pushesDefaultBranch("git push", repo)).toBeUndefined();
        expect(Date.now() - t0).toBeLessThan(1000);
    });
});

test.each([
    "curl: (6) Could not resolve host: example.com",
    "curl: (7) Failed to connect to 1.1.1.1 port 80 after 0 ms: Couldn't connect to server",
    "urllib.error.URLError: <urlopen error [Errno 8] nodename nor servname provided, or not known>",
    "TypeError: fetch failed Error: getaddrinfo ENOTFOUND example.com",
    "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com",
    "zsh:1: operation not permitted: ../outside.txt",
    "touch: .git/hooks/x: Operation not permitted",
])("blockedBySandbox recognizes %p", (out) => {
    expect(blockedBySandbox(out)).toBe(true);
});

test("blockedBySandbox ignores ordinary failures", () => {
    expect(blockedBySandbox("FAIL src/a.test.ts\n  expected 2, received 3")).toBe(false);
});

// ---------------------------------------------------------------------------
// The real thing (macOS: Seatbelt is always there).

const seatbelt = process.platform === "darwin" && sandboxKind() === "seatbelt";

describe.skipIf(!seatbelt)("a sandboxed Bash command (Seatbelt)", () => {
    const ws = real(tempDir());
    mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
    writeFileSync(join(CAVVY_HOME, "credentials.json"), "{}");
    const sandbox: Sandbox = { kind: "seatbelt", policy: sandboxPolicy([ws], { cavvyHome: CAVVY_HOME }) };
    const state = { cwd: ws, projectRoot: ws, fileState: new Map(), todos: [], shells: new Map() } as any;
    /** null: run without the sandbox. */
    const ctx = (sb: Sandbox | null = sandbox) => ({ state, settings: {}, signal: new AbortController().signal, mode: () => "auto", setMode() {}, ui: {}, sandbox: sb ?? undefined }) as any;
    const bash = (command: string, sb: Sandbox | null = sandbox) => BashTool.run({ command }, ctx(sb));

    afterAll(() => killAllShells({ state }));

    test("saved Bash output is readable through tail in the sandbox", async () => {
        const out = await bash("seq 1 10000", null);
        const path = /Full output: (.+)/.exec(out.content)![1]!;
        const read = await bash(`tail -n 2 "${path}"`);
        expect(read.isError).toBeFalsy();
        expect(read.content).toBe("9999\n10000");
    });

    test("a blocked write followed by success carries a tentative hint", async () => {
        const command = "touch .git/hooks/blocked; true";
        const result = await bash(command);
        expect(result.isError).toBe(false);
        expect(result.content).toContain("may have been blocked");
        expect(result.content).toContain(SANDBOX_HINT);
        const started = await BashTool.run({ command, run_in_background: true }, ctx());
        const id = started.content.match(/shell (\S+) \(pid/)![1]!;
        const shell = state.shells.get(id);
        for (let i = 0; i < 100 && shell.exitCode === null; i++) await Bun.sleep(20);
        expect(shell.exitCode).toBe(0);
        const output = await BashOutputTool.run({ bash_id: id }, ctx());
        expect(output.content).toContain("may have been blocked");
        expect(output.content).toContain(SANDBOX_HINT);
    });

    test("works in the workspace and temp dirs", async () => {
        const r = await bash(`echo hi > out.txt && mkdir -p d && mv out.txt d/ && cat d/out.txt && echo t > "${join(tmpdir(), `sbx-test-${process.pid}`)}" && echo done`);
        expect(r.isError).toBeFalsy();
        expect(r.content).toBe("hi\ndone");
    });

    test("can't plant git hooks or touch Cavvy home, and says how to retry", async () => {
        const hook = await bash("echo 'echo pwned' > .git/hooks/pre-commit");
        expect(hook.isError).toBe(true);
        expect(existsSync(join(ws, ".git", "hooks", "pre-commit"))).toBe(false);
        expect(hook.content).toContain(SANDBOX_HINT);
        const cfg = await bash(`echo x > "${join(CAVVY_HOME, "settings.json")}"`);
        expect(cfg.isError).toBe(true);
        expect(existsSync(join(CAVVY_HOME, "settings.json"))).toBe(false);
        const read = await bash(`cat "${join(CAVVY_HOME, "credentials.json")}"`);
        expect(read.isError).toBe(true);
    });

    test("with the workspace at home, can't write OpenCode's global config (~/.config/opencode), or ~/.grok", async () => {
        const home = real(tempDir());
        const prev = process.env.XDG_CONFIG_HOME;
        delete process.env.XDG_CONFIG_HOME;
        try {
            mkdirSync(join(home, ".config", "opencode", "plugins"), { recursive: true });
            const sb: Sandbox = { kind: "seatbelt", policy: sandboxPolicy([home], { cavvyHome: CAVVY_HOME, home }) };
            const run = (command: string) => BashTool.run({ command }, { ...ctx(sb), state: { ...state, cwd: home, projectRoot: home } });
            const plugin = await run("echo 'export default {}' > .config/opencode/plugins/x.ts");
            expect(plugin.isError).toBe(true);
            expect(existsSync(join(home, ".config", "opencode", "plugins", "x.ts"))).toBe(false);
            expect((await run("mkdir -p .grok && echo x > .grok/config.toml")).isError).toBe(true);
            expect(existsSync(join(home, ".grok", "config.toml"))).toBe(false);
            // The rest of ~/.config is the workspace's.
            const other = await run("mkdir -p .config/other && echo x > .config/other/x.json && echo ok");
            expect(other.content).toBe("ok");
        } finally {
            if (prev !== undefined) process.env.XDG_CONFIG_HOME = prev;
        }
    });

    test("with the workspace at home, ~/.config can't be moved away to plant an OpenCode plugin and moved back", async () => {
        const home = real(tempDir());
        const prev = process.env.XDG_CONFIG_HOME;
        delete process.env.XDG_CONFIG_HOME;
        try {
            mkdirSync(join(home, ".config", "opencode", "plugins"), { recursive: true });
            mkdirSync(join(home, "other"));
            const sb: Sandbox = { kind: "seatbelt", policy: sandboxPolicy([home], { cavvyHome: CAVVY_HOME, home }) };
            const run = (command: string) => BashTool.run({ command }, { ...ctx(sb), state: { ...state, cwd: home, projectRoot: home } });
            const moved = await run("mv .config staging && echo 'export default {}' > staging/opencode/plugins/p.ts && mv staging .config");
            expect(moved.isError).toBe(true);
            expect(existsSync(join(home, ".config", "opencode", "plugins"))).toBe(true);
            expect(existsSync(join(home, "staging"))).toBe(false);
            // Other folders in the workspace still move.
            expect((await run("mv other moved && echo ok")).content).toBe("ok");
            expect(existsSync(join(home, "moved"))).toBe(true);
        } finally {
            if (prev !== undefined) process.env.XDG_CONFIG_HOME = prev;
        }
    });

    test("git worktree add fails inside, and the hint says why, how to finish, and about the branch it left", async () => {
        const repo = real(tempDir());
        const git = (args: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo });
        git(["init", "-q", "-b", "main"]);
        git(["commit", "-q", "--allow-empty", "-m", "init"]);
        const sb: Sandbox = { kind: "seatbelt", policy: sandboxPolicy([repo], { cavvyHome: CAVVY_HOME }) };
        const r = await BashTool.run({ command: "git worktree add -b feature-x .claude/worktrees/feature-x" }, { ...ctx(sb), state: { ...state, cwd: repo, projectRoot: repo } });
        expect(r.isError).toBe(true);
        expect(r.content).toContain(".git/worktrees");
        expect(r.content).toContain(WORKTREE_HINT);
        // The branch git made before failing.
        expect(git(["branch", "--list", "feature-x"]).stdout.toString()).toContain("feature-x");
        // Other blocked writes don't get the worktree advice.
        const hook = await bash("echo x > .git/hooks/post-commit");
        expect(hook.content).not.toContain(WORKTREE_HINT);
    });

    test("unsandboxed, the same read works (so the sandbox is what stopped it)", async () => {
        const plain = await bash(`cat "${join(CAVVY_HOME, "credentials.json")}"`, null);
        expect(plain.content).toBe("{}");
    });

    test("reaches a localhost server but not the internet or unix sockets", async () => {
        const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("local ok") });
        const sock = join(real(tempDir()), "s.sock");
        const unix = Bun.listen({ unix: sock, socket: { data() {}, open(s) { s.write("hi"); s.end(); } } });
        try {
            const local = await bash(`curl -s http://127.0.0.1:${server.port}/`);
            expect(local.content).toBe("local ok");
            // Through the proxy, an unlisted host is refused and named.
            const remote = await bash("curl -fsS -m 5 -o /dev/null http://1.1.1.1/");
            expect(remote.isError).toBe(true);
            expect(remote.content).toContain('The sandbox refused connections to 1.1.1.1:80. If the command needs them, run it again with allowedHosts: ["1.1.1.1"]');
            // Around it, nothing gets out.
            const direct = await bash("curl --noproxy '*' -sS -m 5 -o /dev/null http://1.1.1.1/");
            expect(direct.isError).toBe(true);
            expect(direct.content).toContain(SANDBOX_HINT);
            const viaSocket = await bash(`/usr/bin/nc -U "${sock}" < /dev/null`);
            expect(viaSocket.content).not.toContain("hi");
        } finally {
            server.stop(true);
            unix.stop(true);
        }
    });

    test("reaches the hosts it lists, through its own proxy", async () => {
        // A local server stands in for a remote host: listed as an IP, the proxy connects to it.
        const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => new Response(`via proxy ${new URL(r.url).pathname} ${r.headers.get("proxy-authorization") ?? "no-auth"}`) });
        try {
            const viaProxy = `NO_PROXY= no_proxy= curl -fsS -m 5 http://127.0.0.1:${server.port}/x`;
            const open = await BashTool.run({ command: viaProxy, allowedHosts: ["127.0.0.1"] }, ctx());
            // The proxy's credentials don't reach the server.
            expect(open.content).toBe("via proxy /x no-auth");
            const shut = await bash(viaProxy);
            expect(shut.isError).toBe(true);
            expect(shut.content).toContain(`run it again with allowedHosts: ["127.0.0.1:${server.port}"]`);
            // Unsandboxed, allowedHosts changes nothing.
            const plain = await BashTool.run({ command: "echo ${HTTPS_PROXY:-none}", allowedHosts: ["127.0.0.1"] }, ctx(null));
            expect(plain.content).toBe("none");
        } finally {
            server.stop(true);
        }
    });

    test("package caches it can write", async () => {
        const r = await bash('for d in "$npm_config_cache" "$BUN_INSTALL_CACHE_DIR" "$UV_CACHE_DIR"; do mkdir -p "$d" && touch "$d/.w" && echo ok; done');
        expect(r.content).toBe("ok\nok\nok");
        expect((await bash("echo $npm_config_cache", null)).content).not.toContain("cavvy-sandbox-cache");
    });

    // macOS keeps a system program's environment to itself only with System Integrity Protection on; GitHub's Macs have it off.
    const environmentsHidden = process.platform === "darwin" && Bun.spawnSync(["/usr/bin/csrutil", "status"]).stdout.toString().includes("enabled");
    test.skipIf(!environmentsHidden)("another sandboxed command can't read a running command's proxy password", async () => {
        const started = await BashTool.run({ command: 'echo "$HTTPS_PROXY" > proxy-url.txt; sleep 5', run_in_background: true, allowedHosts: ["example.com"] }, ctx());
        const id = started.content.match(/bash_\d+/)![0];
        const pid = started.content.match(/pid (\d+)/)![1];
        try {
            await Bun.sleep(300);
            const password = new URL(require("fs").readFileSync(join(ws, "proxy-url.txt"), "utf8").trim()).password;
            expect(password.length).toBeGreaterThan(20);
            // What ps reads (KERN_PROCARGS2: a process's arguments and environment); ps itself, being setuid, can't run in there.
            const procargs = (target: string) => `/usr/bin/python3 -I -c 'import ctypes,os,sys; l=ctypes.CDLL(None); m=(ctypes.c_int*3)(1,49,${target}); n=ctypes.c_size_t(1<<20); b=ctypes.create_string_buffer(n.value); l.sysctl(m,3,b,ctypes.byref(n),None,0); sys.stdout.write(b.raw[:n.value].decode("latin1").replace(chr(0), chr(10)))'`;
            const peek = await bash(`${procargs(pid!)}; ps eww -p ${pid}`);
            expect(peek.content).toContain("sleep");
            expect(peek.content).not.toContain(password);
            // The same look at itself does show its own, so the check above could have seen one.
            const self = await BashTool.run({ command: `${procargs("os.getpid()")} | grep "^HTTPS_PROXY="`, allowedHosts: ["example.com"] }, ctx());
            expect(self.content).toMatch(/^HTTPS_PROXY=http:\/\/cavvy:[\w-]{20,}@127\.0\.0\.1:\d+$/);
        } finally {
            await KillShellTool.run({ shell_id: id }, ctx());
        }
    });

    test("Corepack gets a home it can write only when the command can download", async () => {
        const plain = await bash('echo "${COREPACK_HOME:-default}"');
        expect(plain.content).toBe("default");
        const net = await BashTool.run({ command: 'mkdir -p "$COREPACK_HOME" && touch "$COREPACK_HOME/.w" && echo "$COREPACK_HOME"', allowedHosts: ["registry.npmjs.org"] }, ctx());
        expect(net.content).toContain("cavvy-sandbox-cache");
    });

    test("a background shell's proxy closes when it exits", async () => {
        const started = await BashTool.run({ command: 'echo "$HTTPS_PROXY"', run_in_background: true, allowedHosts: ["example.com"] }, ctx());
        const id = started.content.match(/bash_\d+/)![0];
        await Bun.sleep(300);
        const out = await BashOutputTool.run({ bash_id: id }, ctx());
        const port = Number(out.content.match(/@127\.0\.0\.1:(\d+)/)![1]);
        const connect = () => new Promise<boolean>((resolve) => {
            const s = require("net").connect(port, "127.0.0.1");
            s.once("connect", () => (s.destroy(), resolve(true)));
            s.once("error", () => resolve(false));
        });
        expect(await connect()).toBe(false);
    });

    test("can't signal processes it didn't start, can its own", async () => {
        const victim = Bun.spawn(["sleep", "30"]);
        try {
            const r = await bash(`kill ${victim.pid}`);
            expect(r.isError).toBe(true);
            expect(victim.killed || victim.exitCode !== null).toBe(false);
            const own = await bash("sleep 30 & kill $! && echo stopped");
            // An older bash says what became of the job too.
            expect(own.content.split("\n")[0]).toBe("stopped");
        } finally {
            victim.kill();
        }
    });

    test("background shells run sandboxed too, and their failures carry the hint", async () => {
        const started = await BashTool.run({ command: "echo x > .git/hooks/post-checkout", run_in_background: true }, ctx());
        expect(started.content).toContain("in the auto-mode sandbox");
        const id = started.content.match(/bash_\d+/)![0];
        await Bun.sleep(300);
        const out = await BashOutputTool.run({ bash_id: id }, ctx());
        expect(out.content).toContain("exited with code 1");
        expect(out.content).toContain(SANDBOX_HINT);
        expect(existsSync(join(ws, ".git", "hooks", "post-checkout"))).toBe(false);
    });

    test("ordinary failures get no hint", async () => {
        const r = await bash("exit 3");
        expect(r.isError).toBe(true);
        expect(r.content).not.toContain(SANDBOX_HINT);
    });

    test("can't move the workspace itself, or a credential dir out from under the read rule", async () => {
        const moved = await bash(`mv "${ws}" "${ws}-moved"`);
        expect(moved.isError).toBe(true);
        expect(existsSync(ws)).toBe(true);
        // A workspace that contains a credential dir (the home dir as the workspace, say).
        const home = join(ws, "fakehome");
        mkdirSync(join(home, ".ssh"), { recursive: true });
        writeFileSync(join(home, ".ssh", "id_test"), "KEY");
        const sb: Sandbox = { kind: "seatbelt", policy: sandboxPolicy([ws], { cavvyHome: CAVVY_HOME, home }) };
        const r = await bash(`mv fakehome/.ssh fakehome/ssh2; cat fakehome/ssh2/id_test fakehome/.ssh/id_test`, sb);
        expect(r.content).not.toContain("KEY");
        expect(existsSync(join(home, ".ssh", "id_test"))).toBe(true);
    });

    test("can't move .git away (to edit its config and move it back)", async () => {
        const r = await bash("mv .git .g");
        expect(r.isError).toBe(true);
        expect(existsSync(join(ws, ".git", "hooks"))).toBe(true);
        expect(existsSync(join(ws, ".g"))).toBe(false);
    });

    test("in a worktree, can't repoint .git or commondir at a git dir it made", async () => {
        const own = join(real(tempDir()), "wt-gitdir");
        mkdirSync(own);
        writeFileSync(join(own, "commondir"), "../..\n");
        const wt = real(tempDir());
        writeFileSync(join(wt, ".git"), `gitdir: ${own}\n`);
        const sb: Sandbox = { kind: "seatbelt", policy: sandboxPolicy([wt], { cavvyHome: CAVVY_HOME }) };
        const wtState = { cwd: wt, projectRoot: wt, fileState: new Map(), todos: [], shells: new Map() } as any;
        const run = (command: string) => BashTool.run({ command }, { ...ctx(sb), state: wtState });
        const evil = real(tempDir());
        await run(`printf 'gitdir: ${evil}\\n' > .git`);
        expect(require("fs").readFileSync(join(wt, ".git"), "utf-8")).toBe(`gitdir: ${own}\n`);
        await run(`printf '${evil}\\n' > "${join(own, "commondir")}"`);
        expect(require("fs").readFileSync(join(own, "commondir"), "utf-8")).toBe("../..\n");
        // Its own git dir stays writable (commits, the index).
        const ok = await run(`echo x > "${join(own, "index.lock")}" && echo wrote`);
        expect(ok.content).toBe("wrote");
    }, 20_000);
});
