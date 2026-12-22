// Home's @ (fs.mentions) before any session opens in the folder: the real RPC dispatch, no socket.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const cwd = tempDir("home-mentions-");
const { Engine } = await import("../src/server/engine");
afterAll(() => {
    iso.cleanup();
    rmSync(cwd, { recursive: true, force: true });
});

test("Home's @ lists a folder's files with no session there, and opens no workspace for it", async () => {
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "README.md"), "hello\n");
    writeFileSync(join(cwd, "src", "main.ts"), "export {};\n");
    const engine = new Engine({ listModels: async () => [] });
    const client = { subs: new Set<string>(), send: () => {} };
    const found = await engine.handle(client, "fs.mentions", { cwd, query: "main" });
    expect(found).toContain("src/main.ts");
    expect(await engine.handle(client, "fs.mentions", { cwd, query: "READ" })).toContain("README.md");
    // Searching starts nothing there (no settings, MCP servers or trust).
    expect(engine.workspaces.size).toBe(0);
    // A path that isn't a folder lists nothing.
    expect(await engine.handle(client, "fs.mentions", { cwd: join(cwd, "README.md"), query: "" })).toEqual([]);
    expect(await engine.handle(client, "fs.mentions", { cwd: join(cwd, "missing"), query: "" })).toEqual([]);
});

test("a workspace opened in the folder takes Home's index of it", async () => {
    const engine = new Engine({ listModels: async () => [] });
    const client = { subs: new Set<string>(), send: () => {} };
    expect(await engine.handle(client, "fs.mentions", { cwd, query: "main" })).toContain("src/main.ts");
    const home = (engine as unknown as { homeFiles: Map<string, unknown> }).homeFiles;
    const index = home.get(cwd);
    expect(index).toBeDefined();
    const ws = engine.workspaceFor(cwd);
    expect(ws.files as unknown).toBe(index);
    expect(home.has(cwd)).toBe(false);
    expect(await engine.handle(client, "fs.mentions", { cwd, query: "main" })).toContain("src/main.ts");
    await ws.mcp.closeAll();
});

test("a file made after Home listed the folder is there in the workspace's first search", async () => {
    const engine = new Engine({ listModels: async () => [] });
    const client = { subs: new Set<string>(), send: () => {} };
    expect(await engine.handle(client, "fs.mentions", { cwd, query: "main" })).toContain("src/main.ts");
    const ws = engine.workspaceFor(cwd);
    writeFileSync(join(cwd, "src", "newcomer.ts"), "export {};\n");
    expect(await engine.handle(client, "fs.mentions", { cwd, query: "newcomer" })).toContain("src/newcomer.ts");
    await ws.mcp.closeAll();
});

test("Add to chat browses one level at a time and searches across folders", async () => {
    const root = tempDir("chat-folders-");
    mkdirSync(join(root, "src", "ui"), { recursive: true });
    mkdirSync(join(root, "empty folder"));
    writeFileSync(join(root, "src", "ui", "button.ts"), "");
    writeFileSync(join(root, ".hidden"), "");
    for (let i = 0; i < 15; i++) writeFileSync(join(root, `file-${i}`), "");
    const engine = new Engine({ listModels: async () => [] });
    const client = { subs: new Set<string>(), send: () => {} };
    const list = (dir: string) => engine.handle(client, "fs.children", { cwd: root, dir });
    const top = await list("") as string[];
    expect(top).toHaveLength(18);
    expect(top.slice(0, 2)).toEqual(["empty folder/", "src/"]);
    expect(top).toContain(".hidden");
    expect(await list("src/")).toEqual(["src/ui/"]);
    expect(await list("src/ui/")).toEqual(["src/ui/button.ts"]);
    expect(await list("empty folder/")).toEqual([]);
    expect(await engine.handle(client, "fs.mentions", { cwd: root, query: "button" })).toContain("src/ui/button.ts");
    await expect(list("gone/")).rejects.toThrow("open this folder");
    await expect(list("../")).rejects.toThrow("in this project");
    expect(engine.workspaces.size).toBe(0);
});

test("Add to chat follows folder links only within the project", async () => {
    const root = tempDir("chat-links-");
    mkdirSync(join(root, ".hidden"));
    writeFileSync(join(root, ".hidden", "index.ts"), "");
    symlinkSync(join(root, ".hidden"), join(root, "inside"));
    symlinkSync(tempDir("outside-"), join(root, "outside"));
    symlinkSync(join(root, "missing"), join(root, "broken"));
    const engine = new Engine({ listModels: async () => [] });
    const client = { subs: new Set<string>(), send: () => {} };
    const list = (dir: string) => engine.handle(client, "fs.children", { cwd: root, dir });
    expect(await list("")).toEqual(["inside/", ".hidden/"]);
    expect(await list("inside/")).toEqual(["inside/index.ts"]);
    await expect(list("outside/")).rejects.toThrow("in this project");
});
