import { afterAll, expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "fs";
import { join } from "path";
import type { McpManager } from "../src/mcp/manager";
import type { Skill } from "../src/agent/skills";
import type { ToolState } from "../src/tools/types";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { promptParts } = await import("../src/agent/prompt");
afterAll(() => iso.cleanup());

function example() {
    const cwd = realpathSync(tempDir("prompt-parts-"));
    const file = join(cwd, "SKILL.md");
    writeFileSync(file, "Skill words @extra.txt @docs:skill");
    writeFileSync(join(cwd, "one.txt"), "File words @extra.txt @docs:file");
    writeFileSync(join(cwd, "extra.txt"), "Extra words");
    const skills: Skill[] = [{ dir: cwd, file, name: "deploy", userInvocable: true, modelInvocable: true, source: "user", description: "Deploy" }];
    const toolState: ToolState = { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map() };
    const messages: string[] = [];
    const read: string[] = [];
    const controller = new AbortController();
    const checker = { userReadRefusal: (path: string) => path.endsWith("extra.txt") ? "Declined" : undefined };
    const mcp = {
        servers: new Map([["docs", {}]]),
        async readResource(_server: string, uri: string, _asker: unknown, signal: AbortSignal) {
            expect(signal).toBe(controller.signal);
            read.push(uri);
            if (uri === "stop") controller.abort();
            return { text: "Resource words @extra.txt @docs:more", images: [], uri };
        },
    } as unknown as McpManager;
    const project = { cwd, settings: {}, toolState, mcp, checker };
    const options = { signal: controller.signal, skills, say: (text: string) => messages.push(text) };
    return { project, options, read, messages };
}

test("one draft expands skills, files, task context and resources in order, never recursively", async () => {
    const { project, options, read, messages } = example();
    const text = "Use $deploy with @one.txt and @docs:readme and $deploy";
    const parts = await promptParts(project, text, {
        ...options, taggedTasks(scan) {
            expect(scan).toBe(text);
            return [{ title: "First", text: "Task words @docs:task" }];
        },
    });
    expect(parts).toHaveLength(4);
    expect(parts.map((part) => part.type === "text" ? part.text.match(/\b\w+ words\b/)?.[0] : part.type)).toEqual(["Skill words", "File words", "Task words", "Resource words"]);
    expect(messages).toEqual(["Using skill deploy", "Attached one.txt, “First”, docs:readme"]);
    expect(read).toEqual(["readme"]);
    expect([...project.toolState.fileState.keys()]).toEqual([join(project.cwd, "one.txt")]);
});

test("only a command's own arguments attach files and resources, even when included in a long prompt", async () => {
    const { project, options, read, messages } = example();
    const text = "Instructions $deploy @extra.txt @docs:foreign. Args @one.txt and @docs:readme";
    const parts = await promptParts(project, text, { ...options, kind: "command", mentionsIn: "@one.txt and @docs:readme" });
    expect(parts).toHaveLength(3);
    expect(parts[0]).toEqual({ type: "text", text });
    expect(read).toEqual(["readme"]);
    expect(messages).toEqual(["Attached one.txt, docs:readme"]);
});

test("wakes never interpret words from a tool, even when the host offers task references", async () => {
    const { project, options, read, messages } = example();
    const text = "Found $deploy @one.txt @docs:readme";
    expect(await promptParts(project, text, { ...options, kind: "wake", taggedTasks: () => { throw new Error("Should not look for tasks"); } })).toEqual([{ type: "text", text }]);
    expect(read).toEqual([]);
    expect(messages).toEqual([]);
    expect(project.toolState.fileState.size).toBe(0);
});

test("native skill loaders and programmatic prompts keep $names intact", async () => {
    const { project, options, messages } = example();
    const text = "Read $deploy";
    for (const provider of ["claude-code@studio", "codex"]) {
        expect(await promptParts(project, text, { ...options, provider })).toEqual([{ type: "text", text }]);
    }
    expect(await promptParts(project, text, { ...options, skills: undefined })).toEqual([{ type: "text", text }]);
    expect(messages).toEqual(["Using skill deploy", "Using skill deploy"]);
});

test("the same read guard and cancellation cover the whole prompt", async () => {
    const { project, options, read, messages } = example();
    const parts = await promptParts(project, "See @extra.txt and @docs:stop @docs:later", options);
    expect(read).toEqual(["stop"]);
    expect(messages).toEqual(["Can't attach extra.txt: Declined.", "Attached docs:stop"]);
    expect(JSON.stringify(parts)).not.toContain("Extra words");
    expect(project.toolState.fileState.size).toBe(0);
});
