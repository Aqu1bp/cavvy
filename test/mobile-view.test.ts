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
    // Off goes back to this session's level, not the one new sessions have.
    const astra = ["low", "medium", "high", "max", "persistent"];
    (ctx.before as (...a: unknown[]) => void)("new", "high");
    expect(shown(astra, "persistent")[3]).toBe("medium");
    (ctx.before as (...a: unknown[]) => void)("s", "max");
    expect(shown(astra, "persistent")[3]).toBe("max");
});

test("the conversation previews the screen the agent uses this turn, including a session opened mid-turn", async () => {
    const entry = join(dir, "previews.ts");
    const from = (p: string) => JSON.stringify(join(root, p));
    writeFileSync(entry, `import ${from("mobile/core/src/shims.ts")};
import ${from("mobile/core/src/views/live.ts")};
import { openView } from ${from("mobile/core/src/view.ts")};
import { setOpen } from ${from("mobile/core/src/folds.ts")};
import { openSession, rpc, setApp, toasts } from ${from("gui/src/state/app.ts")};
const id = "s";
const tab = { id: 1, title: "Shop", url: "https://example.com", owner: "agent" };
const page = { status: "ready", tabs: [tab], active: 1 };
const device = { status: "ready", device: { udid: "one", kind: "iphone", name: "Phone" }, agentAt: 90 };
const call = (name, startedAt, status = "ok", input) => ({ t: "tool", name, startedAt, status, input });
const turn = { id: "first", startedAt: 100, status: "running", blocks: [call("mcp__cavvy__browser_act", 110)] };
rpc.call = async (name) => name === "session.open" ? { state: { id, busy: true }, turns: [turn] } : name === "browser.state" ? { ...page, tabs: [{ ...tab }] } : { ...device };
setApp({ conn: "open", activeId: id });
globalThis.start = async () => {
    const h = await openSession(id);
    openView("v", "panels", JSON.stringify({ id }));
    Object.assign(globalThis, {
        device: (patch) => rpc.hear({ type: "simulator.state", sessionId: id, state: { ...device, ...patch } }),
        page: (patch, changes) => rpc.hear({ type: "browser.state", sessionId: id, state: { ...page, tabs: [{ ...tab, ...changes }], ...patch } }),
        turn: (patch) => h.set("turns", h.view.turns.length - 1, patch),
        earlier: (turn) => h.set("turns", (ts) => [turn, { ...ts[0], prompt: { text: "", steered: true } }, ...ts.slice(1)]),
        steer: (turn) => h.set("turns", (ts) => [...ts.map((t) => ({ ...t, status: "done" })), turn]),
        tool: (name, status, input) => h.set("turns", 0, "blocks", (bs) => [...bs, call(name, 150, status, input)]),
        hide: (key) => setOpen(id, key, false),
        connection: (s) => setApp("conn", s),
        toasts
    });
};`);
    let panels: any;
    const native = new Proxy({ emit: (_: string, json: string) => { panels = JSON.parse(json); } }, { get: (o, k) => Reflect.get(o, k) ?? (() => {}) });
    const ctx = createContext({ native, boot: { storage: {}, name: "Phone", locale: "en-US" }, console });
    runInContext(readFileSync((await buildCore({ entry, outdir: dir, name: "previews.js" })).path, "utf8"), ctx);
    await runInContext("start()", ctx);
    const preview = (js: string) => { runInContext(js, ctx); return panels.preview; };
    expect(panels.preview).toMatchObject({ kind: "browser", tab: 1, title: "Shop" });
    expect(preview('page({onMac:true})')).toBeUndefined();
    expect(preview('page({}, {owner:"human"})')).toBeUndefined();
    expect(preview('page({}, {failed:"Failed"})')).toBeUndefined();
    expect(preview('page({}, {url:"about:blank"})')).toBeUndefined();
    expect(preview('page({active:2}, {id:2})')).toMatchObject({ tab: 2 });
    expect(preview('tool("SimulatorControl","ok",{action:"list"}); tool("SimulatorAct","denied")').kind).toBe("browser");
    expect(preview('device({agentAt:120})')).toMatchObject({ kind: "simulator", device: "one" });
    expect(preview('device({status:"off",agentAt:125})')).toBeUndefined();
    expect(preview('tool("BrowserNavigate","running")').kind).toBe("browser");
    expect(preview('device({}); tool("mcp__cavvy__simulator_snapshot")').kind).toBe("simulator");
    expect(runInContext("toasts.length", ctx)).toBe(0);
    expect(preview('connection("closed")')).toBeUndefined();
    expect(preview('connection("open")').kind).toBe("simulator");
    expect(preview(`hide("${panels.preview.key}"); device({agentAt:160})`)).toBeUndefined();
    // Dismissed, it stays so when a message is steered in, until the next turn uses a screen.
    expect(preview('steer({id:"more",startedAt:170,status:"running",prompt:{text:"",steered:true},blocks:[]}); device({agentAt:180})')).toBeUndefined();
    expect(preview('earlier({id:"start",startedAt:50,status:"done",blocks:[]})')).toBeUndefined();
    expect(preview('later = Date.now() + 1000; steer({id:"next",startedAt:later,status:"running",blocks:[]})')).toBeUndefined();
    // Not for a page that changes on its own; for one a sub-agent uses, it does.
    expect(preview('page({}, {title:"Newer"})')).toBeUndefined();
    expect(preview('page({agentAt:later + 5})').kind).toBe("browser");
    expect(preview('device({agentAt:later + 10})').kind).toBe("simulator");
    expect(preview('turn({status:"aborted"})')).toBeUndefined();
    expect(preview('turn({status:"done"})')).toBeUndefined();
});

test("the mounted turn views share the steer chain and stop watching when the last closes", async () => {
    const entry = join(dir, "steering.ts");
    writeFileSync(entry, `import { createMemo, createRoot, createSignal } from "solid-js";
import { watchTurns } from ${JSON.stringify(join(root, "mobile/core/src/turns.ts"))};
const [on, steer] = createSignal(false), [status, finish] = createSignal("running");
let passes = 0;
const first = { id: "a", status: "done", blocks: [{ t: "tool", get status() { return status(); } }] };
const last = { id: "b", status: "running", blocks: [], prompt: { get steered() { passes++; return on(); } } };
const [list, replace] = createSignal([first, last]);
const handle = { view: { get turns() { return list(); } } };
const [current, swap] = createSignal(handle);
const views = Array.from({ length: 100 }, (_, i) => createRoot((close) => {
    const read = watchTurns(i < 99 ? current : createMemo((had) => current() ?? had));
    return { read, close };
}));
globalThis.swap = swap;
globalThis.first = views[0].read;
globalThis.restore = () => swap(handle);
globalThis.show = () => views.at(-1).read();
globalThis.closeFirst = () => views.splice(0, 99).forEach((v) => v.close());
globalThis.closeLast = () => views.pop().close();
globalThis.earlier = () => replace([{id:"before",status:"done"}, first, last]);
Object.assign(globalThis, { steer, finish, passes: () => passes });`);
    const ctx = createContext({});
    runInContext(readFileSync((await buildCore({ entry, outdir: dir, name: "steering.js" })).path, "utf8"), ctx);
    expect(ctx.passes()).toBe(1);
    ctx.steer(true);
    expect(ctx.passes()).toBe(2);
    expect(ctx.show().rowsLive()).toBe(true);
    ctx.swap({ view: { turns: [{ id: "replacement", status: "done" }] } });
    expect(ctx.show().positions().get("replacement")).toBe(0);
    expect(ctx.first()).toBe(ctx.show());
    ctx.steer(false);
    expect(ctx.passes()).toBe(2);
    ctx.restore();
    ctx.steer(true);
    expect(ctx.passes()).toBe(4);
    ctx.swap(undefined);
    expect(ctx.first()).toBeUndefined();
    expect(ctx.show().rowsLive()).toBe(true);
    ctx.closeFirst();
    ctx.finish("ok");
    expect(ctx.show().rowsLive()).toBe(false);
    expect(ctx.passes()).toBe(4);
    expect(ctx.show().positions().get("b")).toBe(1);
    ctx.earlier();
    expect(ctx.show().positions().get("b")).toBe(2);
    expect(ctx.passes()).toBe(5);
    ctx.closeLast();
    ctx.steer(false);
    expect(ctx.passes()).toBe(5);
});

test("a failing turn index cannot interrupt an unrelated view's update", async () => {
    const entry = join(dir, "turn-error.ts");
    writeFileSync(entry, `import { batch, createSignal } from "solid-js";
import { openView, view } from ${JSON.stringify(join(root, "mobile/core/src/view.ts"))};
import { watchTurns } from ${JSON.stringify(join(root, "mobile/core/src/turns.ts"))};
const [bad, fail] = createSignal(false), [count, change] = createSignal(1);
const row = { get id() { if (bad()) throw Error("stale turn"); return "ok"; } };
const h = { view: { turns: [row] } };
view("chat", () => {
    const turns = watchTurns(() => h);
    return () => turns().positions().size;
});
view("unrelated", () => count);
openView("a", "chat", "");
openView("b", "unrelated", "");
globalThis.update = () => batch(() => { fail(true); change(2); });
`);
    const said: string[] = [], errors: string[] = [];
    const ctx = createContext({ native: { emit: (id: string, json: string) => said.push(id + json) }, console: { error: (...a: unknown[]) => errors.push(a.join(" ")) } });
    runInContext(readFileSync((await buildCore({ entry, outdir: dir, name: "turn-error.js" })).path, "utf8"), ctx);
    ctx.update();
    expect(said).toEqual(["a1", "b1", "b2"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("stale turn");
});

test("a thought updates the live line without reading earlier turns' steering flags", async () => {
    const entry = join(dir, "thought.ts");
    const from = (p: string) => JSON.stringify(join(root, p));
    writeFileSync(entry, `import ${from("mobile/core/src/shims.ts")};
import ${from("mobile/core/src/views/turn.ts")};
import { openView } from ${from("mobile/core/src/view.ts")};
import { openSession, rpc, setApp } from ${from("gui/src/state/app.ts")};
let reads = 0;
const id = "s";
const turns = Array.from({length: 40}, (_, n) => ({ id: "t" + n, status: "done", blocks: [], prompt: { text: "Done", get steered() { reads++; return false; } } }));
turns.push({ id: "last", status: "running", prompt: { text: "Next" }, blocks: [{ t: "thinking", id: "thinking", text: "First" }] });
rpc.call = async () => ({ state: { id, cwd: "/repo", busy: true, activity: { label: "Thinking" }, interactions: [] }, turns });
setApp({ conn: "open", activeId: id });
globalThis.start = async () => {
    const h = await openSession(id);
    openView("v", "turn", JSON.stringify({ session: id, turn: "last" }));
    globalThis.count = () => reads;
    globalThis.step = () => h.set("turns", 40, "blocks", 0, "text", "First\\nSecond");
};`);
    let detail: string | undefined;
    const native = new Proxy({ emit: (_: string, json: string) => { detail = JSON.parse(json).rows.find((r: any) => r.k === "live")?.detail; } }, { get: (o, k) => Reflect.get(o, k) ?? (() => {}) });
    const ctx = createContext({ native, boot: { storage: {}, name: "Phone", locale: "en-US" }, console });
    runInContext(readFileSync((await buildCore({ entry, outdir: dir, name: "thought.js" })).path, "utf8"), ctx);
    await ctx.start();
    expect(detail).toBe("First");
    const before = ctx.count();
    expect(before).toBeGreaterThan(0);
    ctx.step();
    expect(detail).toBe("Second");
    expect(ctx.count()).toBe(before);
});
