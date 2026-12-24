// Only the end of a program's error output is kept: a key the cut falls in is left out whole, never shown in part.

import { afterAll, expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";

const { cleanup } = isolate();
const { keepEnd, redact, registerSecret, unregisterSecret } = await import("../src/util/redact");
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
            const kept = keepEnd(text, max);
            expect(kept.length).toBeLessThanOrEqual(max);
            none(redact(kept), key);
            if (max >= " the end".length) expect(kept.endsWith(" the end")).toBe(true);
        }
    }
});

test("keeps whole lines, and most of what fits when one line is long", () => {
    expect(keepEnd("short", 10)).toBe("short");
    expect(keepEnd("one\ntwo\nthree\n", 10)).toBe("two\nthree\n");
    expect(keepEnd("one\ntwo\nthree\n", 9)).toBe("three\n");
    // Dropping the long line to its end would lose nearly everything.
    expect(keepEnd(`${"x".repeat(200)}\nend`, 100)).toBe(`${"x".repeat(96)}\nend`);
    expect(keepEnd("x".repeat(200), 100)).toHaveLength(100);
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
    expect(lines).toStartWith("line ");
});
