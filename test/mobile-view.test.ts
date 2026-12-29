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

test("a thought updates the live line without rereading held turns or the finished calls above it", async () => {
    const entry = join(dir, "thought.ts");
    const from = (p: string) => JSON.stringify(join(root, p));
    writeFileSync(entry, `import ${from("mobile/core/src/shims.ts")};
import ${from("mobile/core/src/views/turn.ts")};
import { openView } from ${from("mobile/core/src/view.ts")};
import { openSession, rpc, setApp } from ${from("gui/src/state/app.ts")};
let reads = 0, files = 0, checks = 0;
const id = "s";
const turns = Array.from({length: 40}, (_, n) => ({ id: "t" + n, status: "done", blocks: [], prompt: { text: "Done", get steered() { reads++; return false; } } }));
const calls = Array.from({length: 200}, (_, n) => ({ t: "tool", id: "file" + n, name: "Read", status: "ok", title: "Read", input: { get file_path() { files++; return n + ".ts"; } } }));
Object.defineProperty(calls[0], "status", { enumerable: true, get() { checks++; return "ok"; } });
turns.push({ id: "last", status: "running", prompt: { text: "Next" }, blocks: [...calls, { t: "thinking", id: "thinking", text: "First" }] });
rpc.call = async () => ({ state: { id, cwd: "/repo", busy: true, activity: { label: "Thinking" }, interactions: [] }, turns });
setApp({ conn: "open", activeId: id });
globalThis.start = async () => {
    const h = await openSession(id);
    openView("v", "turn", JSON.stringify({ session: id, turn: "last" }));
    globalThis.count = () => reads;
    globalThis.files = () => files;
    globalThis.checks = () => checks;
    globalThis.fail = () => h.set("turns", 40, "blocks", 1, "status", "error");
    globalThis.reply = () => {
        h.set("state", "activity", { label: "Writing" });
        h.set("turns", 40, "blocks", calls.length + 1, { t: "text", id: "reply", text: "The answer" });
    };
    globalThis.append = (text) => h.set("turns", 40, "blocks", calls.length + 1, "text", text);
    globalThis.replace = () => h.set("turns", 40, "blocks", calls.map((b, i) => ({ ...b, status: i === 1 ? "denied" : "ok" })));
    globalThis.image = () => h.set("turns", 40, "blocks", 0, "imageKeys", ["preview"]);
    globalThis.step = () => h.set("turns", 40, "blocks", calls.length, "text", "First\\nSecond");
};`);
    let detail: string | undefined;
    let summary: { title: string; failed?: number; denied?: number; images?: { keys: string[] } } | undefined;
    const native = new Proxy({ emit: (_: string, json: string) => {
        const { rows } = JSON.parse(json);
        detail = rows.find((r: any) => r.k === "live")?.detail;
        summary = rows.find((r: any) => r.k === "run");
    } }, { get: (o, k) => Reflect.get(o, k) ?? (() => {}) });
    const ctx = createContext({ native, boot: { storage: {}, name: "Phone", locale: "en-US" }, console });
    runInContext(readFileSync((await buildCore({ entry, outdir: dir, name: "thought.js" })).path, "utf8"), ctx);
    await ctx.start();
    expect(detail).toBe("First");
    expect(summary?.title).toBe("Read 200 files");
    const files = ctx.files(), checks = ctx.checks();
    expect(checks).toBeGreaterThan(0);
    expect(files).toBeGreaterThan(0);
    const before = ctx.count();
    expect(before).toBeGreaterThan(0);
    ctx.step();
    expect(detail).toBe("Second");
    expect(ctx.count()).toBe(before);
    expect(ctx.files()).toBe(files);
    expect(ctx.checks()).toBe(checks);
    expect(summary?.title).toBe("Read 200 files");
    ctx.fail();
    expect(summary?.title).toContain("199 files");
    expect(summary?.failed).toBe(1);
    ctx.reply();
    ctx.append("The answer is");
    const writing = ctx.files();
    ctx.append("The answer is ready");
    expect(ctx.files()).toBe(writing);
    ctx.replace();
    expect(summary?.failed).toBeUndefined();
    expect(summary?.denied).toBe(1);
    ctx.image();
    expect(summary?.images?.keys).toEqual(["preview"]);
});

test("an unreadable tool keeps the last complete turn on screen until it can be drawn again", async () => {
    const entry = join(dir, "broken-tool.ts");
    const from = (p: string) => JSON.stringify(join(root, p));
    writeFileSync(entry, `import ${from("mobile/core/src/shims.ts")};
import ${from("mobile/core/src/views/turn.ts")};
import { batch, createSignal } from ${from("gui/node_modules/solid-js/dist/solid.js")};
import { openView, view } from ${from("mobile/core/src/view.ts")};
import { openSession, rpc, setApp } from ${from("gui/src/state/app.ts")};
const [broken, setBroken] = createSignal(false);
const id = "s";
const calls = ["a", "b"].map(id => ({ t: "tool", id, name: "Read", title: "Read", status: "ok",
    input: { get file_path() { if (broken()) throw Error("unreadable path"); return id; } } }));
const turn = { id: "t", status: "running", blocks: [...calls, { t: "thinking", id: "now", text: "First" }] };
rpc.call = async () => ({ state: { id, cwd: "/p", busy: true, activity: { label: "Thinking" }, interactions: [] }, turns: [turn] });
setApp({ conn: "open", activeId: id });
globalThis.start = async () => {
    const h = await openSession(id);
    view("other", () => () => broken());
    openView("v", "turn", JSON.stringify({ session: id, turn: "t" }));
    openView("other", "other", "");
    globalThis.breakTool = () => batch(() => {
        setBroken(true);
        h.set("turns", 0, "blocks", 2, "text", "Second");
    });
    globalThis.recover = () => setBroken(false);
};`);
    const shown = new Map();
    const errors: string[] = [];
    const native = new Proxy({ log: (line: string) => errors.push(line), emit: (key: string, json: string) => shown.set(key, JSON.parse(json)) }, { get: (o, k) => Reflect.get(o, k) ?? (() => {}) });
    const ctx = createContext({ native, boot: { storage: {}, name: "Phone", locale: "en-US" } });
    runInContext(readFileSync((await buildCore({ entry, outdir: dir, name: "broken.js" })).path, "utf8"), ctx);
    await ctx.start();
    const initial = shown.get("v");
    expect(initial.rows.at(-1).detail).toBe("First");
    ctx.breakTool();
    expect(shown.get("other")).toBe(true);
    expect(shown.get("v")).toBe(initial);
    expect(errors.join()).toContain("unreadable path");
    ctx.recover();
    expect(shown.get("v").rows.at(-1).detail).toBe("Second");
    expect(shown.get("v").rows[0].title).toBe("Read 2 files");
});

test("a sub-agent follows the current call, input changes, thinking and waiting, then drops its live row", async () => {
    const entry = join(dir, "agent.ts");
    const from = (p: string) => JSON.stringify(join(root, p));
    writeFileSync(entry, `import ${from("mobile/core/src/shims.ts")};
import ${from("mobile/core/src/views/session.ts")};
import { createSignal } from ${from("gui/node_modules/solid-js/dist/solid.js")};
import { openView } from ${from("mobile/core/src/view.ts")};
import { openSession, rpc, setApp } from ${from("gui/src/state/app.ts")};
const [description, setDescription] = createSignal("first.ts");
const id = "s";
rpc.call = async (method) => method === "session.open" ? { state: { id, cwd: "/p", busy: true, interactions: [] }, turns: [] } : undefined;
setApp({ conn: "open", activeId: id });
globalThis.start = async () => {
    const h = await openSession(id);
    const call = { t: "tool", id: "a", name: "Monitor", title: "Monitor", startedAt: 20, status: "streaming",
        input: { get description() { const name = description(); if (!name) throw Error("bad live description"); return name; } } };
    h.set("agents", [{ id: "one", status: "running", description: "Check", startedAt: 10, blocks: [call] }]);
    openView("job", "agent", JSON.stringify({ id, agent: "one" }));
    // Keep patched blocks in the store’s own JS realm so Solid can track them.
    globalThis.patch = (...args) => h.set("agents", 0, ...JSON.parse(JSON.stringify(args)));
    globalThis.describe = setDescription;
};`);
    let row: any, rows: any[];
    const byId = (id: string) => rows.find((r) => r.id === id);
    const errors: string[] = [];
    const native = new Proxy({ log: (line: string) => errors.push(line), emit: (_key: string, json: string) => { rows = JSON.parse(json).rows; row = rows?.find((r) => r.k === "live"); } }, { get: (o, k) => Reflect.get(o, k) ?? (() => {}) });
    const ctx = createContext({ native, boot: { storage: {}, name: "Phone", locale: "en-US" } });
    runInContext(readFileSync((await buildCore({ entry, outdir: dir, name: "agent.js" })).path, "utf8"), ctx);
    await ctx.start();
    expect(row).toMatchObject({ toolId: "a", key: "tool:a:streaming" });
    ctx.patch("blocks", 0, "status", "running");
    expect(row).toMatchObject({ key: "tool:a:running", detail: "first.ts" });
    ctx.describe("next.ts");
    expect(row.detail).toBe("next.ts");
    ctx.patch("blocks", 1, { t: "tool", id: "b", name: "Read", title: "Read", input: { file_path: "second.ts" }, status: "running", startedAt: 30 });
    expect(row.toolId).toBe("b");
    ctx.patch("blocks", 1, "status", "ok");
    expect(row.toolId).toBe("a");
    ctx.describe("");
    expect(errors.join()).toContain("bad live description");
    expect(row.detail).toBe("next.ts");
    ctx.describe("correct.ts");
    expect(row.detail).toBe("correct.ts");
    ctx.patch("blocks", 0, "status", "ok");
    ctx.patch("blocks", 2, { t: "thinking", id: "idea", text: "One" });
    expect(row.detail).toBe("One");
    ctx.patch("blocks", 2, "text", "Two");
    expect(row.detail).toBe("Two");
    expect(row.step).toBe("idea");
    expect(byId("idea")).toBeUndefined();
    ctx.patch("status", "waiting");
    expect(row.label).toBe("Waiting for you");
    ctx.patch("status", "running");
    expect(row.detail).toBe("Two");
    ctx.patch("blocks", 2, "durationMs", 0);
    ctx.patch("blocks", 3, { t: "text", id: "reply", text: "Answer" });
    expect(byId("reply").writing).toBe(true);
    ctx.patch("status", "waiting");
    expect(row.label).toBe("Waiting for you");
    expect(byId("reply").writing).toBeUndefined();
    ctx.patch("blocks", 4, { t: "notice", id: "note", level: "info", text: "After the answer" });
    ctx.patch("report", " Answer ");
    ctx.patch("status", "done");
    expect(row).toBeUndefined();
    expect(byId("reply")).toBeDefined();
    expect(byId("report")).toBeUndefined();
    ctx.patch("turnAfter", "note");
    ctx.patch("status", "running");
    expect(byId("reply").writing).toBeUndefined();
    ctx.patch("status", "done");
    // The same words in the next turn are a separate result.
    expect(byId("report").k).toBe("text");
});

test("the saved phone copy trims only finished agents before a gap", async () => {
    const entry = join(dir, "saved-agents.ts");
    const from = (p: string) => JSON.stringify(join(root, p));
    writeFileSync(entry, `import ${from("mobile/core/src/shims.ts")};
import { snapshotOf } from ${from("mobile/core/src/saved.ts")};
const agent = (status, turnId = "early") => ({
    id: status, status, turnId, parentId: "parent", taskId: "task-1", tokens: 9, startedAt: 123,
    blocks: [{ t: "text", text: "step" }], prompt: "instructions", report: "report"
});
const agents = [agent("failed"), agent("running"), agent("waiting"), agent("done", "latest")];
const view = { turns: [{ id: "early" }, { id: "latest" }, { id: "sending-temp" }], earlier: 2, gap: { after: "early", count: 7 }, agents };
const saved = snapshotOf({ view, epoch: "start", seq: 1, queue: [] });
globalThis.result = JSON.stringify({ saved, agents });`);
    const native = new Proxy({}, { get: () => () => {} });
    const ctx = createContext({ native, boot: { storage: {}, name: "Phone" }, console });
    runInContext(readFileSync((await buildCore({ entry, outdir: dir, name: "saved-agents.js" })).path, "utf8"), ctx);
    const { agents, saved } = JSON.parse(ctx.result);
    expect(saved.turns).toEqual([{ id: "latest" }]);
    expect(saved.earlier).toBe(10);
    expect(saved.agents[0]).toEqual({
        id: "failed", status: "failed", turnId: "early", parentId: "parent", taskId: "task-1", tokens: 9, startedAt: 123, partial: true, blocks: [],
    });
    expect(agents[0].report).toBe("report");
    expect(saved.agents.slice(1)).toEqual(agents.slice(1));
});
