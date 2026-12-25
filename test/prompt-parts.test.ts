// A prompt as it's sent (src/agent/prompt-parts.ts): what's read when, and what isn't done when its files can't be read.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const { cleanup } = isolate();
const { attachMentions, promptParts } = await import("../src/agent/prompt-parts");
const { loadSkills } = await import("../src/agent/skills");
afterAll(() => cleanup());

const allows = { check: () => ({ behavior: "allow" }) } as any;
const hostIn = (cwd: string, mcp?: unknown) => ({ state: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map() } as never, roots: [cwd], checker: allows, mcp: mcp as any, signal: new AbortController().signal });

test("the app's own mentions aren't taken up when a file named beside them can't be read", async () => {
    const cwd = tempDir();
    const host = hostIn(cwd);
    // Whatever stops the files being read.
    Object.defineProperty(host, "roots", { get: () => { throw new Error("no"); } });
    let asked = 0;
    const own = () => (asked++, { parts: [], attached: [] });
    await expect(attachMentions("@a.txt", host, own)).rejects.toThrow("no");
    expect(asked).toBe(0);
    expect((await attachMentions("@a.txt", hostIn(cwd), own)).parts).toHaveLength(1);
    expect(asked).toBe(1);
});

test("a skill goes as it was when it was named, however long an MCP resource takes", async () => {
    const cwd = tempDir();
    const file = join(process.env.CAVVY_HOME!, "skills", "review", "SKILL.md");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "---\nname: review\ndescription: Reviews\n---\nLOOK CLOSELY\n");
    const skills = loadSkills(cwd, true);
    // Its file goes while the server answers.
    const mcp = { servers: new Map([["srv", {}]]), readResource: async () => (rmSync(file), { uri: "thing", text: "the thing", images: [] }) };
    const parts = await promptParts("$review it @srv:thing", { skills, provider: "anthropic" }, hostIn(cwd, mcp), () => {});
    expect((parts[0] as { text: string }).text).toContain("LOOK CLOSELY");
    expect((parts[1] as { text: string }).text).toContain("the thing");
});
