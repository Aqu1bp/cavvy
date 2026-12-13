import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BashTool, childEnv, runShell } from "../src/tools/bash";
import { Terminals, type Owner } from "../src/server/terminals";
import { deniedWithin, matchPath } from "../src/permissions/rules";
import { PermissionChecker } from "../src/permissions/checker";
import { ReadTool, WriteTool } from "../src/tools/file-tools";
import { detectEditors, editorArgv } from "../src/server/editors";

const windows = test.if(process.platform === "win32");

test.if(process.platform === "win32" && process.env.CAVVY_TEST_WINDOWS_PACKAGE === "1")("the packaged server can start, serve the GUI and quit", async () => {
    const server = join(import.meta.dir, "..", "desktop-electron", "out", `Cavvy-win32-${process.arch}`, "resources", "cavvy.exe");
    const home = mkdtempSync(join(tmpdir(), "cavvy desktop "));
    const child = Bun.spawn([server, "serve", "--handshake", "--login-env"], {
        cwd: home, env: { ...process.env, CAVVY_HOME: home, CAVVY_NO_KEYCHAIN: "1" },
        stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
    const timeout = setTimeout(() => child.kill(), 12000);
    try {
        const reader = child.stdout.getReader();
        let line = "";
        while (!line.includes("\n")) {
            const { done, value } = await reader.read();
            if (done) throw new Error("Server exited before the handshake");
            line += new TextDecoder().decode(value);
        }
        const { type, port } = JSON.parse(line.split("\n")[0]!);
        expect(type).toBe("ready");
        const page = await fetch(`http://127.0.0.1:${port}/`);
        expect(page.status).toBe(200);
        expect(await page.text()).toContain("theme-boot.js");
        child.stdin.write("quit\n");
        await child.stdin.flush();
        expect(await child.exited).toBe(0);
    } finally {
        clearTimeout(timeout);
        if (child.exitCode === null) child.kill();
        await child.exited;
        rmSync(home, { recursive: true, force: true });
    }
}, 15000);

test("Windows editor detection passes paths directly to the executable", () => {
    const dir = mkdtempSync(join(tmpdir(), "cavvy editor "));
    try {
        const launcher = join(dir, "Microsoft VS Code", "Code.exe");
        mkdirSync(join(dir, "Microsoft VS Code"));
        writeFileSync(launcher, "");
        writeFileSync(join(dir, "cursor.cmd"), "");
        const editors = detectEditors({ platform: "win32", appDirs: [dir], path: dir });
        expect(editors.map((e) => e.def.id)).toEqual(["vscode"]);
        const path = join(dir, "a & b.ts");
        expect(editorArgv(editors[0]!, { path, line: 8 })).toEqual([launcher, "--goto", "--", path + ":8"]);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

windows("permission modes recognize configuration, sensitive files and deny rules on drive paths", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cavvy rules "));
    try {
        const checker = new PermissionChecker(() => ({ permissions: { deny: ["Read(private/**)"] } }), cwd);
        for (const mode of ["default", "plan", "acceptEdits", "auto", "bypassPermissions"] as const) {
            expect(checker.check(ReadTool, { file_path: join(cwd, "PRIVATE", "a.txt") }, mode, cwd).behavior).toBe("deny");
            expect(checker.check(WriteTool, { file_path: join(cwd, ".git", "config") }, mode, cwd).behavior)
                .toBe(mode === "plan" ? "deny" : mode === "bypassPermissions" ? "allow" : "ask");
        }
        expect(checker.check(ReadTool, { file_path: join(cwd, "src", ".env") }, "default", cwd).behavior).toBe("ask");
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
});

windows("Git Bash keeps a native working directory and the command's exit status", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cavvy shell "));
    try {
        mkdirSync(join(cwd, "a folder"));
        const result = await runShell({ cwd, env: childEnv(), command: "cd 'a folder' && echo here && false", timeoutMs: 5000, signal: new AbortController().signal });
        expect(result.output.trim()).toBe("here");
        // TEMP can name a folder by its 8.3 alias. Git Bash expands it.
        const destination = realpathSync.native(join(cwd, "a folder"));
        expect(result.newCwd).toBe(destination);
        expect(result.exitCode).toBe(1);
        const state = { cwd, projectRoot: cwd, shells: new Map() };
        await BashTool.run({ command: "cd 'a folder'" }, { state, settings: {}, signal: new AbortController().signal } as any);
        expect(state.cwd).toBe(destination);
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
});

windows("a timeout stops the shell and the program holding its output", async () => {
    const result = await runShell({ cwd: tmpdir(), env: childEnv(), command: "sleep 15", timeoutMs: 350, signal: new AbortController().signal });
    expect(result.timedOut).toBe(true);
});

windows("the terminal accepts input, resizes, reconnects and stops", async () => {
    const terminals = new Terminals();
    let output = "";
    const owner: Owner = { window: "test", send(e) { if (e.type === "terminal.data") output += e.data; } };
    try {
        terminals.open(owner, "test", tmpdir(), 80, 24);
        terminals.attach(owner, "test");
        terminals.resize(owner, "test", 90, 30);
        terminals.write(owner, "test", "echo test-$((12+3))\r");
        for (const deadline = Date.now() + 6000; !output.includes("test-15") && Date.now() < deadline;) await Bun.sleep(30);
        expect(output).toContain("test-15");
        terminals.drop(owner);
        output = "";
        terminals.attach(owner, "test");
        expect(output).toContain("test-15");
    } finally {
        await terminals.stop();
    }
}, 10000);

test("permission globs use folder boundaries on native paths", () => {
    const root = tmpdir();
    const folder = join(root, "src", "nested");
    const target = join(folder, "file.txt");
    expect(matchPath("src/*.txt", target, root)).toBe(false);
    expect(matchPath("src/**/*.txt", target, root)).toBe(true);
    expect(matchPath("*.txt", target, root)).toBe(true);
    expect(deniedWithin(["Read(src/**/*.txt)"], folder, root, "read")).toBe("Read(src/**/*.txt)");
});
