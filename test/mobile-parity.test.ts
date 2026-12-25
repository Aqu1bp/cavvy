// The phone runs the window's own code, so what the desktop can ask the phone can too, unless mobile/core/parity.ts
// says why not.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildCore } from "../mobile/core/build";
import { NOT_ON_PHONE } from "../mobile/core/parity";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "cavvy-core-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("every method is asked by the phone or left out on purpose", async () => {
    const methods = [...new Bun.Glob("*.ts").scanSync(join(root, "src/server/protocol"))].flatMap((f) => {
        const source = readFileSync(join(root, "src/server/protocol", f), "utf8");
        return [...source.matchAll(/^export interface \w*Methods \{\n([\s\S]*?)^\}/gm)].flatMap((i) => [...i[1]!.matchAll(/^    "([a-zA-Z.]+)": \{/gm)].map((m) => m[1]!));
    });
    expect(methods.length).toBeGreaterThan(200);
    const core = readFileSync((await buildCore({ outdir: dir })).path, "utf8");
    // A key of the tables that what the server sends is checked against isn't a call.
    const asked = (m: string) => new RegExp(`"${m.replaceAll(".", "\\.")}"(?!\\s*:)`).test(core);
    expect(methods.filter((m) => !asked(m) && !NOT_ON_PHONE[m])).toEqual([]);
    // Nothing listed that's gone, or that the phone has since come to ask.
    expect(Object.keys(NOT_ON_PHONE).filter((m) => !methods.includes(m) || asked(m))).toEqual([]);
}, 30_000);
