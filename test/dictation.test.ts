import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dictation } from "../desktop-electron/src/dictation";
import { insertion } from "../gui/src/lib/dictation";

test("dictation respects whitespace, punctuation and the selection being replaced", () => {
    expect(insertion("look here", 5, 9, " there. ")).toBe("there.");
    expect(insertion("check now", 5, 5, "this")).toBe(" this");
    expect(insertion("test", 0, 0, "a")).toBe("a ");
    expect(insertion("()", 1, 1, "text")).toBe("text");
    expect(insertion("ok", 2, 2, "?")).toBe("?");
});

test("an unconfigured desktop never spawns an inference process on warmup", () => {
    const data = mkdtempSync(join(tmpdir(), "dictation-"));
    try {
        const voice = dictation(data, data);
        expect(voice.installed()).toBe(false);
        expect(voice.warm()).toBe(false);
        expect(() => voice.transcribe(new Uint8Array(2))).toThrow();
    } finally {
        rmSync(data, { recursive: true, force: true });
    }
});

test("the local worker reads successive clips and discards a cancelled response", async () => {
    const data = mkdtempSync(join(tmpdir(), "dictation-"));
    const dir = join(data, "dictation-v1");
    const voice = dictation(data, data);
    try {
        mkdirSync(join(dir, "env/bin"), { recursive: true });
        writeFileSync(join(dir, "installed"), "");
        // A stand-in worker with no model or device dependencies.
        writeFileSync(join(dir, "env/bin/python"), `#!/bin/sh
exec "${process.execPath}" "${join(data, "fake.js")}"
`, { mode: 0o700 });
        writeFileSync(join(data, "fake.js"), `
let input = Buffer.alloc(0);
process.stdin.on("data", chunk => {
    input = Buffer.concat([input, chunk]);
    if (input.length < 4 || input.readUInt32LE(0) + 4 > input.length) return;
    const n = input.readUInt32LE(0);
    const sample = input[4];
    input = input.subarray(4 + n);
    if (sample > 0) console.log(JSON.stringify({ raw: String(n), text: String(sample) }));
});
`);
        expect(voice.warm()).toBe(true);
        for (const n of [0, 3, 3840002]) expect(() => voice.transcribe(new Uint8Array(n))).toThrow();
        expect(await voice.transcribe(Uint8Array.of(4, 0))).toEqual({ raw: "2", text: "4" });
        expect(await voice.transcribe(Uint8Array.of(5, 0, 0, 0))).toEqual({ raw: "4", text: "5" });
        const pending = voice.transcribe(Uint8Array.of(0, 0));
        expect(() => voice.transcribe(Uint8Array.of(1, 0))).toThrow();
        voice.stop();
        await expect(pending).rejects.toThrow("stopped");
        expect(await voice.transcribe(Uint8Array.of(6, 0))).toEqual({ raw: "2", text: "6" });
    } finally {
        voice.dispose();
        rmSync(data, { recursive: true, force: true });
    }
});
