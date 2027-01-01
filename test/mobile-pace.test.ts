// A reply on the phone comes out a few words at a time, not in the pieces it arrives in (mobile/core/src/pace.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createContext, runInContext } from "vm";
import { buildCore } from "../mobile/core/build";

const dir = mkdtempSync(join(tmpdir(), "cavvy-pace-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let seen: string[];
let run: (js: string) => void;
beforeAll(async () => {
    const entry = join(dir, "entry.ts");
    const from = (p: string) => JSON.stringify(join(import.meta.dir, "..", p));
    writeFileSync(entry, `import { fire } from ${from("mobile/core/src/shims.ts")};
import { createRenderEffect, createRoot, createSignal } from "solid-js";
import { pace } from ${from("mobile/core/src/pace.ts")};
globalThis.fire = fire;
globalThis.start = (had) => createRoot(() => {
    const [text, setText] = createSignal(had), [on, setOn] = createSignal(true);
    const paced = pace(text, on);
    createRenderEffect(() => text() && native.said(paced("a", true).text));
    Object.assign(globalThis, { setText, setOn });
});`);
    const script = readFileSync((await buildCore({ entry, outdir: dir, name: "pace.js" })).path, "utf8");
    const own: Record<string, unknown> = { timer: (id: number, ms: number) => setTimeout(() => run(`fire(${id})`), ms), said: (t: string) => seen.push(t) };
    const native = new Proxy(own, { get: (o, k: string) => o[k] ?? (() => {}) });
    const ctx = createContext({ native, boot: { storage: {}, name: "Phone", locale: "en-US" } });
    run = (js) => void runInContext(js, ctx);
    run(script);
}, 30_000);

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
const out = async (whole: string) => {
    for (let i = 0; i < 100 && seen.at(-1) !== whole; i++) await Bun.sleep(20);
    expect(seen.at(-1)).toBe(whole);
};

test("a first piece of many lines comes out over several steps, each at the end of a word", async () => {
    seen = [];
    run(`start("")`);
    await Bun.sleep(0);
    const whole = words(60);
    run(`setText(${JSON.stringify(whole)})`);
    await out(whole);
    const steps = [...new Set(seen)];
    expect(steps.length).toBeGreaterThanOrEqual(4);
    expect(steps[0]!.length).toBeLessThan(whole.length / 2);
    for (const s of steps) expect(whole.slice(s.length)).toMatch(/^(\s|$)/);
});

test("what was there as the session opened shows at once", () => {
    seen = [];
    run(`start(${JSON.stringify(words(60))})`);
    expect(seen).toEqual([words(60)]);
});
