// A session's own prompt (src/agent/system-prompt.ts firstSystemPrompt): built once, for its first turn on a model Cavvy prompts itself.
import { afterAll, expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";
import type { ModelInfo } from "../src/providers/types";

const iso = isolate();
afterAll(() => iso.cleanup());
const { firstSystemPrompt } = await import("../src/agent/system-prompt");
const model = { provider: "mock", id: "m", name: "M" } as ModelInfo;

function starting() {
    const server = { status: "connecting" };
    const mcp = { servers: new Map([["docs", server]]), instructions: () => (server.status === "connected" ? "Read the docs server first." : "") };
    return { server, mcp: mcp as never };
}

test("a server that connects in time is in it, and the wait is said", async () => {
    const { server, mcp } = starting();
    let said = 0;
    setTimeout(() => (server.status = "connected"), 150);
    const system = await firstSystemPrompt({ cwd: tempDir(), model, mcp, signal: new AbortController().signal, waiting: () => void said++ });
    expect(system).toContain("Read the docs server first.");
    expect(said).toBe(1);
});

test("stopped while a server starts, there's none to keep: the next turn builds it whole", async () => {
    const { mcp } = starting();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const began = Date.now();
    expect(await firstSystemPrompt({ cwd: tempDir(), model, mcp, signal: ac.signal, waiting() {} })).toBeUndefined();
    expect(Date.now() - began).toBeLessThan(2000);
});
