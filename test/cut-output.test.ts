// Only the end of a program's error output is kept: a key the cut falls in is left out whole, never shown in part.

import { afterAll, expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";

const { cleanup } = isolate();
const { keepEnd, redactEnd, registerSecret, unregisterSecret } = await import("../src/util/redact");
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
            const shown = redactEnd(text, max);
            none(shown, key);
            expect(shown).toEndWith(" the end".slice(-max));
            if (max < key.length) expect(shown.length).toBeLessThanOrEqual(max);
        }
    }
});

test("nothing else is lost to the cut, a line it falls in included", () => {
    expect(redactEnd("short", 10)).toBe("short");
    expect(redactEnd("one\ntwo\nthree\n", 9)).toBe("o\nthree\n".slice(-9).padStart(9, "w"));
    expect(redactEnd(`xError: No conversation found\n${"w\n".repeat(20)}`, 40 + 29)).toStartWith("Error: No conversation found\n");
    expect(redactEnd("x".repeat(200), 100)).toBe("x".repeat(100));
});

test("a key of several lines, and one that repeats into the next piece", () => {
    const lines = "first-part\nsecond-part";
    const loop = "abcdefghabcdefgh";
    registerSecret(lines, "lines");
    registerSecret(loop, "loop");
    try {
        for (let max = 90; max < 130; max++) expect(redactEnd(`x${lines}${" ".repeat(100)}`, max)).not.toMatch(/part/);
        // In pieces: what's kept between them holds the whole of a key the cut falls in.
        let kept = "";
        for (const piece of ["abcdefgh".repeat(1601), "abcdefgh", " end"]) kept = keepEnd(kept + piece, 4000);
        expect(redactEnd(kept, 4000)).toBe(" end");
    } finally {
        unregisterSecret(lines);
        unregisterSecret(loop);
    }
});

test("values only a server's settings name, short ones and ones that overlap a known key too", () => {
    const text = `${KEY}-old:private-tail 11 end${" ".repeat(50)}`;
    for (let max = 50; max < text.length; max++) expect(redactEnd(text, max, [["-old:private-tail", "env A"], ["11", "env PIN"]])).not.toMatch(/priv|tail|11/);
    const loop = `${"abcdefgh".repeat(3)}${" ".repeat(50)}`;
    for (let max = 50; max < 75; max++) expect(redactEnd(loop, max, [["abcdefghabcdefgh", "env B"]])).not.toMatch(/[a-h]{3}/);
    expect(redactEnd("PIN 11", 100, [["11", "env PIN"]])).toBe("PIN [REDACTED env PIN]");
});

test("what's kept as output comes is bounded", () => {
    let kept = "";
    for (let i = 0; i < 100; i++) kept = keepEnd(`${kept}${"x".repeat(999)}\n`, 4000);
    expect(kept.length).toBeLessThanOrEqual(4000 + 8192);
    expect(redactEnd(kept, 4000)).toHaveLength(4000);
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
    // Only its last lines are quoted: a value of two lines isn't cut between them.
    const two = "cut-first-line\ncut-second-line";
    const m = new McpManager(tempDir(), () => ({ mcpServers: { broken: { command: process.execPath, args: ["-e", `process.stderr.write(process.env.TOKEN + "\\n2\\n3\\n4\\n5", () => process.exit(1))`], env: { TOKEN: two } } } }), true);
    await m.load();
    await m.startAll();
    const error = String(m.servers.get("broken")!.error);
    await m.closeAll();
    expect(error).toEndWith("[REDACTED env TOKEN]\n2\n3\n4\n5");
});
