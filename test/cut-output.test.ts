// Only the end of a program's error output is kept: a key the cut falls in is left out whole, never shown in part.

import { afterAll, expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";

const { cleanup } = isolate();
const { endOf, keepEnd, redact, registerSecret, unregisterSecret } = await import("../src/util/redact");
const { JsonLinesProcess, cliMessage } = await import("../src/backends/cli");

const KEY = "cut-test-secret-ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const FORMAT = "sk-or-v1-" + "0123456789abcdef".repeat(3);
registerSecret(KEY, "demo");
afterAll(() => {
    unregisterSecret(KEY);
    cleanup();
});
/** No run of 6 characters of the key is in it. */
const none = (text: string, key: string) => {
    for (let i = 0; i + 6 <= key.length; i++) if (text.includes(key.slice(i, i + 6))) throw new Error(`shows ${key.slice(i, i + 6)}`);
};

test("wherever the cut falls: no part of a key, and what's after it is all there", () => {
    for (const key of [KEY, FORMAT]) {
        const text = `${"-".repeat(300)} ${key} the end`;
        for (let max = 1; max <= key.length + 30; max++) {
            const kept = endOf(text, max);
            expect(kept.length).toBeLessThanOrEqual(max);
            none(redact(kept), key);
            if (max >= " the end".length) expect(kept.endsWith(" the end")).toBe(true);
        }
    }
});

test("nothing else is lost to the cut, a line it falls in included", () => {
    expect(endOf("short", 10)).toBe("short");
    expect(endOf("one\ntwo\nthree\n", 9)).toBe("wo\nthree\n".slice(-9));
    expect(endOf(`xError: No conversation found\n${"w\n".repeat(20)}`, 40 + 29)).toStartWith("Error: No conversation found\n");
});

test("a key of several lines, one that repeats into the next piece, and one only a server's settings name", () => {
    const lines = "first-part\nsecond-part";
    const loop = "abcdefghabcdefgh";
    registerSecret(lines, "lines");
    registerSecret(loop, "loop");
    try {
        expect(redact(endOf(`x${lines}${" ".repeat(100)}`, 100 + lines.length))).toBe(`[REDACTED lines]${" ".repeat(100)}`);
        for (let max = 90; max < 130; max++) expect(redact(endOf(`x${lines}${" ".repeat(100)}`, max))).not.toMatch(/part/);
        // In pieces: what's kept between them holds the whole of a key the cut falls in.
        let kept = "";
        for (const piece of ["abcdefgh".repeat(1601), "abcdefgh", " end"]) kept = keepEnd(kept + piece, 4000);
        expect(redact(endOf(kept, 4000))).toBe(" end");
        // `shared` is known everywhere, `own` only from the server's settings, and they overlap.
        const [own, text] = ["old:private-tail", `${loop}-old:private-tail${" ".repeat(50)}`];
        for (let max = 50; max < 85; max++) expect(redact(endOf(text, max, [own]).replaceAll(own, "*"))).not.toMatch(/private|tail/);
    } finally {
        unregisterSecret(lines);
        unregisterSecret(loop);
    }
});

test("what's kept as output comes is bounded", () => {
    let kept = "";
    for (let i = 0; i < 100; i++) kept = keepEnd(`${kept}${"x".repeat(999)}\n`, 4000);
    expect(kept.length).toBeLessThanOrEqual(4000 + 8192);
    expect(endOf(kept, 4000)).toHaveLength(4000);
});

test("a CLI's stderr, in lines, in one long line and in pieces", async () => {
    const run = async (script: string) => {
        const p = new JsonLinesProcess(process.execPath, ["-e", script], { cwd: tempDir(), env: process.env as Record<string, string> });
        await p.exited;
        await p.stderrEnded;
        return p.stderr();
    };
    for (const after of [15_950, 15_965, 15_980]) {
        const line = await run(`process.stderr.write("${"a ".repeat(100)}" + "${KEY}" + " ".repeat(${after}) + "Error: it broke")`);
        none(line, KEY);
        expect(cliMessage(line)).toContain("Error: it broke");
        const pieces = await run(`const w=(s)=>new Promise(r=>process.stderr.write(s,r)); await w("${"a ".repeat(100)}${KEY}"); await Bun.sleep(60); await w(" ".repeat(${after})); await Bun.sleep(60); await w("Error: it broke\\n")`);
        none(pieces, KEY);
        expect(cliMessage(pieces)).toContain("Error: it broke");
    }
    const lines = await run(`for (let i = 0; i < 3000; i++) process.stderr.write("line " + i + " ${KEY}\\n"); process.stderr.write("Error: it broke\\n")`);
    none(lines, KEY);
    expect(lines.length).toBeLessThanOrEqual(16_000);
    expect(lines).toContain("line 2999 [REDACTED demo]\nError: it broke\n");
    expect(lines.trimStart()).toStartWith("line ");
});

test("an MCP server that stops: its error never shows part of a value from its settings", async () => {
    const { McpManager } = await import("../src/mcp/manager");
    const TOKEN = "cut-settings-token-ABCDEFGHIJKLMNOPQRSTUV";
    const errors = await Promise.all(
        [3_950, 3_960, 3_970, 3_980].map(async (after) => {
            const script = `process.stderr.write("x".repeat(500) + " " + process.env.TOKEN + " ".repeat(${after}) + "Error: it broke", () => process.exit(1))`;
            const m = new McpManager(tempDir(), () => ({ mcpServers: { broken: { command: process.execPath, args: ["-e", script], env: { TOKEN } } } }), true);
            await m.load();
            await m.startAll();
            const error = String(m.servers.get("broken")!.error);
            await m.closeAll();
            return error;
        }),
    );
    for (const e of errors) {
        expect(e).toContain("Error: it broke");
        none(e, TOKEN);
    }
});
