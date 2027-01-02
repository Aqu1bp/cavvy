import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SpeechKit } from "../src/agent/speech-kit";
import { compactSpeech } from "../scripts/compact-speech";

const dir = mkdtempSync(join(realpathSync(tmpdir()), "cavvy-kit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const input = new AbortController().signal;
function fixture() {
    const root = mkdtempSync(join(dir, "model-"));
    const support = join(root, "Support");
    mkdirSync(join(root, "Evidence"));
    mkdirSync(join(support, "helpers"), { recursive: true });
    const index = join(root, "Evidence", "Support.json");
    const helper = join(support, "helpers", "worker");
    writeFileSync(helper, "safe");
    writeFileSync(join(support, "transcribe"), "test");
    const manifest = JSON.stringify({ transcribe: [4, sha("test")], "helpers/worker": [4, sha("safe")] });
    writeFileSync(index, manifest);
    return { root, support, helper, index, kit: new SpeechKit(sha(manifest)) };
}

test("a folder cannot bless its own executable", async () => {
    const { root, kit, index } = fixture();
    await expect(new SpeechKit().verify(root, input)).rejects.toThrow();
    expect((await kit.verify(root, input)).executable).toBe(join(root, "Support", "transcribe"));
    writeFileSync(index, "{}");
    await expect(kit.verify(root, input)).rejects.toThrow();
});

test("cached verification still rejects changes, missing files, additional code and links", async () => {
    for (const change of ["alter", "remove", "add", "symlink"]) {
        const { root, kit, helper, support } = fixture();
        await kit.verify(root, input);
        await kit.verify(root, input);
        if (change === "alter") writeFileSync(helper, "nope");
        if (change === "remove") rmSync(helper);
        if (change === "add") writeFileSync(join(support, "shadow.py"), "print(0)");
        if (change === "symlink") {
            rmSync(helper);
            writeFileSync(join(root, "other"), "safe");
            symlinkSync(join(root, "other"), helper);
        }
        await expect(kit.verify(root, input)).rejects.toThrow();
    }
});

test("an abandoned selection is not ready to run", async () => {
    const { kit, root } = fixture();
    await expect(kit.verify(root, AbortSignal.abort())).rejects.toThrow();
});

test("the editor can check setup after a move or update without authorizing execution", async () => {
    const { root, kit, helper, index } = fixture();
    expect(await kit.matches(root)).toBe(true);
    expect(await kit.matches(undefined)).toBe(false);
    expect(await kit.matches("relative")).toBe(false);
    expect(await new SpeechKit().matches(root)).toBe(false);
    writeFileSync(helper, "oops");
    expect(await kit.matches(root)).toBe(true);
    await expect(kit.verify(root, input)).rejects.toThrow();
    rmSync(index);
    expect(await kit.matches(root)).toBe(false);
    expect(await kit.matches(join(root, "moved"))).toBe(false);
});

test("a bad Compact export leaves no partial file and cannot replace the previous pack", async () => {
    const { root, helper } = fixture();
    const out = join(root, "Compact.cavvyspeech");
    await expect(compactSpeech(helper, helper, out)).rejects.toThrow("Unrecognized speech model");
    expect(existsSync(out)).toBe(false);
    await expect(compactSpeech(join(root, "absent"), helper, out)).rejects.toThrow();
    expect(existsSync(out)).toBe(false);
    writeFileSync(out, "previous");
    await expect(compactSpeech(helper, helper, out)).rejects.toThrow();
    expect(readFileSync(out, "utf8")).toBe("previous");
});
