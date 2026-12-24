// A view of the phone's that fails (what it shows went from under it) leaves the others, and what was changing, alone.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createContext, runInContext } from "vm";
import { buildCore } from "../mobile/core/build";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "cavvy-view-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a view that fails stays as it was, and stops nothing else", async () => {
    const entry = join(dir, "entry.ts");
    writeFileSync(entry, `import { batch, createSignal } from ${JSON.stringify(join(root, "gui/node_modules/solid-js/dist/solid.js"))};
import { openView, view } from ${JSON.stringify(join(root, "mobile/core/src/view.ts"))};
const [session, setSession] = createSignal({ title: "Plum" });
const [rows, setRows] = createSignal(2);
view("title", () => () => session().title);
view("rows", () => () => rows());
openView("a", "title", "");
openView("b", "rows", "");
globalThis.gone = () => batch(() => (setSession(undefined), setRows(1)));
globalThis.back = () => setSession({ title: "Plum again" });`);
    const said: [string, unknown][] = [];
    const errors: string[] = [];
    const ctx = createContext({ native: { emit: (id: string, json: string) => said.push([id, JSON.parse(json)]) }, console: { error: (...a: unknown[]) => errors.push(a.join(" ")) } });
    runInContext(readFileSync((await buildCore({ entry, outdir: dir })).path, "utf8"), ctx);
    // The session is deleted and the list changes, in one go.
    runInContext("gone()", ctx);
    expect(said).toEqual([["a", "Plum"], ["b", 2], ["b", 1]]);
    expect(errors.length).toBe(1);
    // The delete was undone.
    runInContext("back()", ctx);
    expect(said.at(-1)).toEqual(["a", "Plum again"]);
});

test("what a view shows is JSON Swift reads, with half a character in it too", async () => {
    const entry = join(dir, "json.ts");
    writeFileSync(entry, `import { toJson } from ${JSON.stringify(join(root, "mobile/core/src/json.ts"))};
globalThis.toJson = toJson;`);
    const ctx = createContext({ native: {}, console });
    runInContext(readFileSync((await buildCore({ entry, outdir: dir, name: "json.js" })).path, "utf8"), ctx);
    const json = (v: unknown) => (ctx.toJson as (v: unknown) => string)(v);
    // Cut within an emoji: its first half, or its second.
    expect(JSON.parse(json({ text: "a \u{1f600}".slice(0, 3) }))).toEqual({ text: "a \ufffd" });
    expect(JSON.parse(json(["\u{1f600}b".slice(1)]))).toEqual(["\ufffdb"]);
    // A whole one, and the words "\\ud83d" typed out, are as they were.
    for (const v of ["\u{1f600}", "\\ud83d", "\\\\ud83d \u{1f600}"]) expect(JSON.parse(json(v))).toBe(v);
    expect(json(undefined)).toBe("null");
});

test("the phone says persistent only on a model that has it", async () => {
    const entry = join(dir, "effort.ts");
    writeFileSync(entry, `import ${JSON.stringify(join(root, "mobile/core/src/shims.ts"))};
import { modelView } from ${JSON.stringify(join(root, "mobile/core/src/views/session.ts"))};
import { setPrefs } from ${JSON.stringify(join(root, "gui/src/state/prefs.ts"))};
globalThis.before = (id, effort) => setPrefs("effortBefore", id, effort);
globalThis.shown = (levels, effort, saved) => { const v = modelView("s", { model: { ref: "codex:m", provider: "codex", name: "M", effortLevels: levels }, effort }, undefined, saved); return JSON.stringify([v.effort ?? null, v.effortName ?? null, v.persistent ?? null, v.step ?? null, v.efforts.some((e) => e.id === "persistent")]); };`);
    const ctx = createContext({ native: new Proxy({}, { get: () => () => {} }), boot: { storage: {}, name: "Phone", locale: "en-US" }, console });
    runInContext(readFileSync((await buildCore({ entry, outdir: dir, name: "effort.js" })).path, "utf8"), ctx);
    const shown = (...a: unknown[]) => JSON.parse((ctx.shown as (...a: unknown[]) => string)(...a));
    expect(shown(["low", "persistent"], "persistent")).toEqual(["persistent", "Persistent", { on: true }, "low", false]);
    expect(shown(["low"], "persistent")).toEqual([null, null, null, null, false]);
    expect(shown(["low"], undefined, "persistent")).toEqual([null, null, null, null, false]);
    expect(shown(["low"], "low", "persistent")).toEqual(["low", "Low", null, "low", false]);
    // Off goes back to this session's level, or the one new sessions had when it began with persistent on.
    const astra = ["low", "medium", "high", "max", "persistent"];
    (ctx.before as (...a: unknown[]) => void)("new", "high");
    expect(shown(astra, "persistent")[3]).toBe("high");
    (ctx.before as (...a: unknown[]) => void)("s", "max");
    expect(shown(astra, "persistent")[3]).toBe("max");
});
