// The phone runs the window's own code, so what the desktop can ask the phone can too, unless mobile/core/parity.ts
// says why not.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { runInNewContext } from "node:vm";
import { tmpdir } from "os";
import { join } from "path";
import { buildCore } from "../mobile/core/build";
import { NOT_ON_PHONE } from "../mobile/core/parity";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "cavvy-core-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let bundle: Awaited<ReturnType<typeof buildCore>>;
beforeAll(async () => { bundle = await buildCore({ outdir: dir }); }, 30_000);

test("every method is asked by the phone or left out on purpose", () => {
    const protocol = readFileSync(join(root, "src/server/protocol.ts"), "utf8");
    const methods = [...protocol.slice(protocol.indexOf("export interface Methods {")).matchAll(/^    "([a-zA-Z.]+)": \{/gm)].map((m) => m[1]!);
    expect(methods.length).toBeGreaterThan(200);
    const core = readFileSync(bundle.path, "utf8");
    const asked = (m: string) => core.includes(`"${m}"`);
    expect(methods.filter((m) => !asked(m) && !NOT_ON_PHONE[m])).toEqual([]);
    // Nothing listed that's gone, or that the phone has since come to ask.
    expect(Object.keys(NOT_ON_PHONE).filter((m) => !methods.includes(m) || asked(m))).toEqual([]);
});

test("the phone highlighter builds under the same import rules", async () => {
    const entry = join(root, "mobile/core/src/paint.ts");
    const paint = await buildCore({ entry, outdir: dir, name: "paint.js" });
    expect(paint.bytes).toBeGreaterThan(0);
    const paintCode = runInNewContext(readFileSync(paint.path, "utf8") + "\n;paint", {});
    const runs = (code: string, lang: string) => new Promise<number[][] | null>((resolve) => paintCode(code, lang, (s: string) => resolve(JSON.parse(s))));
    for (const [code, tag, file] of [
        ["const answer = '🌅 & <';", "ts", "src\\answer.CTS"],
        ["FROM alpine", "docker", "server\\Dockerfile"],
        ["echo 'hello'", "bash", ".env.development"],
    ] as const) {
        const byTag = await runs(code, tag);
        expect(byTag?.[0]?.some((n, i) => i % 2 === 1 && n > 0)).toBe(true);
        expect(byTag![0]!.reduce((sum, n, i) => i % 2 === 0 ? sum + n : sum, 0)).toBe(code.length);
        expect(await runs(code, file)).toEqual(byTag);
    }
    expect(await runs("plain", "a.constructor")).toBeNull();
}, 30_000);

test("phone builds reject desktop views, including helpers in the components directory", async () => {
    for (const file of ["components/git-dialogs.ts", "lib/tags.tsx"]) {
        const entry = join(root, "gui/src", file);
        await expect(buildCore({ entry, outdir: dir, name: "rejected.js" })).rejects.toThrow("Phone bundle imports desktop view");
    }
});
