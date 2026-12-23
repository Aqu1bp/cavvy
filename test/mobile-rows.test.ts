// What a turn's work is on the phone: one line for each stretch of it, whose steps open in a panel. Built as the phone's
// core is, as the window's functions it uses are beside components.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createContext, runInContext } from "vm";
import { buildCore } from "../mobile/core/build";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "cavvy-rows-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Row = Record<string, any>;
let of: (calls: object[], how?: { expand?: boolean; flat?: boolean }) => { run: Row[]; steps: Row[]; first: Row };
beforeAll(async () => {
    const entry = join(dir, "entry.ts");
    const from = (p: string) => JSON.stringify(join(root, p));
    writeFileSync(entry, `import ${from("mobile/core/src/shims.ts")};
import { groupBlocks } from ${from("gui/src/components/blocks/Activity.tsx")};
import { setPrefs } from ${from("gui/src/state/prefs.ts")};
import { opened, runRows, workRows } from ${from("mobile/core/src/rows.ts")};
globalThis.rowsOf = (json) => {
    const { calls, expand, flat } = JSON.parse(json);
    setPrefs("expandActivity", Boolean(expand));
    const w = { session: "s", flat }, items = groupBlocks(calls);
    return JSON.stringify({ run: runRows(w, items), steps: workRows(w, items), first: opened(w, calls[0], []) });
};`);
    const script = readFileSync((await buildCore({ entry, outdir: dir, name: "rows.js" })).path, "utf8");
    const nothing = new Proxy({}, { get: () => () => {} });
    const ctx = createContext({ native: nothing, boot: { storage: {}, name: "Phone", locale: "en-US" } });
    runInContext(script, ctx);
    of = (calls, how = {}) => JSON.parse(runInContext(`rowsOf(${JSON.stringify(JSON.stringify({ calls, ...how }))})`, ctx));
}, 30_000);

const call = (id: string, over: object = {}) => ({ t: "tool", id, name: "Bash", input: { command: `echo ${id}`, description: `Say ${id}` }, title: `Bash(echo ${id})`, status: "ok", output: id, startedAt: 1, endedAt: 2, ...over });

test("a stretch of work is one line, and one step alone opens itself", () => {
    const { run } = of([call("a"), call("b")]);
    expect(run).toHaveLength(1);
    expect(run[0]).toMatchObject({ k: "run", id: "run:a", title: "Ran 2 commands" });
    expect(run[0]!.step).toBeUndefined();
    expect(of([call("a")]).run[0]).toMatchObject({ k: "run", title: "Say a", step: ["a"] });
});

test("unfolded, its steps are under it, and one step alone isn't said twice", () => {
    expect(of([call("a"), call("b")], { expand: true }).run.map((r) => r.k)).toEqual(["run", "step", "step"]);
    expect(of([call("a")], { expand: true }).run.map((r) => r.k)).toEqual(["step"]);
});

test("a step in the panel has its command and what it printed", () => {
    const { first, steps } = of([call("a", { status: "error", output: "no such file" }), call("b")], { flat: true });
    expect(JSON.stringify(first)).toContain("echo a");
    expect(JSON.stringify(first)).toContain("no such file");
    expect(steps.map((r) => r.k)).toEqual(["step", "step"]);
});
