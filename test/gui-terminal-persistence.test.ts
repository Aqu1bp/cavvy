import { expect, test } from "bun:test";
import { TerminalClosures, parseTabs, restoreTabs, tabLabel, tabScript, tabsKey, type SavedTabs } from "../gui/src/lib/terminal";
import type { Rpc } from "../gui/src/lib/rpc";
import { isTerminalReply } from "../src/server/terminal-reply";

test("script and login tab names keep their meaning without saving the first shell's ticket", () => {
    const script = { id: "dev", name: "Start", command: "start", setup: true };
    const setup = { ticket: "first-shell-only", label: "Setup · example", command: script.command };
    expect(tabScript(script)).toEqual({ id: "dev", name: "Start" });
    expect(tabLabel({ script: tabScript(script) })).toBe("Start");
    const saved = tabScript(script, setup);
    expect(saved).toEqual({ id: "dev", name: "Start", setup: { label: setup.label, command: "start" } });
    expect(tabLabel({ script: saved })).toBe(setup.label);
    const login = { provider: "test", accountId: "default", name: "Example" };
    expect(tabLabel({ login })).toBe("Sign in · Example");
    expect(tabLabel({ login: { ...login, install: true } })).toBe("Example");
    expect(tabLabel({})).toBeUndefined();
    const loaded = (data: unknown) => parseTabs(JSON.stringify({
        tabs: [{ id: "a", cwd: "/project", terminal: "b", number: 1, script: { ...script, setup: data } }],
    })).tabs[0]?.script;
    expect(loaded(setup)).toEqual(saved);
    expect(loaded({ ...setup, command: 0 })).toEqual(tabScript(script));
});

function transport() {
    const calls: string[] = [];
    let fail: string | undefined;
    let failedMethod: string | undefined;
    const client = {
        state: "open",
        async call(method: string, { id }: { id: string }) {
            calls.push(`${method}:${id}`);
            if (fail && (!failedMethod || method === failedMethod)) throw Object.assign(new Error(fail), { code: fail });
            return { id, cwd: "/project" };
        },
    };
    return { calls, client: client as Pick<Rpc, "call" | "state">, fail(code?: string, method?: string) { fail = code; failedMethod = method; } };
}

test("closing offline survives a reload and closes the shell after reconnect", async () => {
    const t = transport();
    t.client.state = "reconnecting";
    let saved: SavedTabs = { tabs: [], next: 2, open: false };
    const closes = new TerminalClosures([], t.client, () => { saved.closed = closes.ids; });
    closes.close("shell");
    expect(t.calls).toEqual([]);
    expect(saved.closed).toEqual(["shell"]);
    const back = parseTabs(JSON.stringify(saved));
    expect(restoreTabs(back, [{ id: "shell", cwd: "/project" }]).tabs).toEqual([]);
    const reloaded = new TerminalClosures(back.closed ?? [], t.client, () => {});
    t.client.state = "open";
    await reloaded.flush();
    expect(t.calls).toEqual(["terminal.close:shell"]);
    expect(reloaded.ids).toEqual([]);
});

test("lost close replies keep close intent for retry, missing shells finish it", async () => {
    const t = transport();
    const closes = new TerminalClosures(["shell"], t.client, () => {});
    t.fail("disconnected", "terminal.close");
    await closes.flush();
    expect(closes.ids).toEqual(["shell"]);
    t.fail("terminal_not_open");
    await closes.flush();
    expect(closes.ids).toEqual([]);
    expect(t.calls.slice(-2)).toEqual(["terminal.close:shell", "terminal.attach:shell"]);
});

for (const initial of ["pending", "old socket"] as const) {
    test(`close cancels ${initial} without losing intent as a script lookup finishes`, async () => {
        let state: string = initial;
        const calls: string[] = [];
        const client = {
            state: "open",
            async call(method: string) {
                calls.push(method);
                if (method === "terminal.attach") {
                    // A lookup can finish after attach found no shell, but before the next RPC.
                    // The old attach-first sequence then drops the intent on close's not-open.
                    if (state === "pending") {
                        state = "old socket";
                        throw Object.assign(new Error("not open"), { code: "terminal_not_open" });
                    }
                    state = "new socket";
                    return {};
                }
                if (state === "old socket") throw Object.assign(new Error("not open"), { code: "terminal_not_open" });
                state = "closed";
                return null;
            },
        };
        const closes = new TerminalClosures(["shell"], client as Pick<Rpc, "call" | "state">, () => {});
        await closes.flush();
        expect(state).toBe("closed");
        expect(closes.ids).toEqual([]);
        expect(calls).toEqual(initial === "pending" ? ["terminal.close"] : ["terminal.close", "terminal.attach", "terminal.close"]);
    });
}

test("saved pending closes are validated and exclude stale tab metadata", () => {
    const saved = parseTabs(JSON.stringify({ tabs: [{ id: "tab", terminal: "shell", number: 1, cwd: "/p" }], closed: ["shell", "shell", "bad id", 3] }));
    expect(saved.closed).toEqual(["shell"]);
    expect(saved.tabs).toEqual([]);
});

test("replay response filtering recognises terminal replies without swallowing keyboard or pasted commands", () => {
    expect(isTerminalReply("\x1b[?1;2c\x1b[12;40R")).toBe(true);
    expect(isTerminalReply("\x1b]11;rgb:0000/0000/0000\x1b\\")).toBe(true);
    for (const data of ["echo test\r", "\x03", "\x1b[A", "\x1b[200~ls\x1b[201~"]) expect(isTerminalReply(data)).toBe(false);
});

test("a window key stays stable when storage reads succeed but writing fails", async () => {
    const old = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    let writes = 0;
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
        getItem() { return null; },
        setItem() { writes++; throw new Error("Storage quota exceeded"); },
    } });
    try {
        // The key is module state, and earlier files in this process may already have set it, so load a copy of the module.
        const { windowKey } = await import("../gui/src/lib/platform?fresh-window-key");
        const key = windowKey();
        expect(key).toMatch(/^[0-9a-f]{32}$/);
        expect(windowKey()).toBe(key);
        expect(writes).toBe(1);
    } finally {
        if (old) Object.defineProperty(globalThis, "sessionStorage", old);
        else Reflect.deleteProperty(globalThis, "sessionStorage");
    }
});

// Compile the real component with Solid's client runtime. The terminal and RPC
// are controllable boundaries; handlers, effects and async ordering stay real.
import { readFileSync } from "node:fs";
import { transformSync } from "../gui/node_modules/@babel/core/lib/index.js";
import solidPreset from "../gui/node_modules/babel-preset-solid/index.js";
import * as solid from "../gui/node_modules/solid-js/dist/solid.js";
import { MAX_TABS, EarlyInput, terminalInputChunks } from "../gui/src/lib/terminal";
import { RpcError } from "../gui/src/lib/rpc";
import { frameDrag } from "../gui/src/lib/drag";
import { terminalFontSize } from "../gui/src/lib/text-size";
import { basename } from "../gui/src/lib/format";
import { fakeFrames } from "./helpers/frames";

function mounted(name: "TerminalPanel" | "TerminalScreen", opts: {
    conn?: string; saved?: SavedTabs; script?: SavedTabs["tabs"][number]["script"]; fresh?: boolean;
    login?: SavedTabs["tabs"][number]["login"]; holdCheck?: boolean; signedIn?: () => void;
    loginActions?: { loginEnded?: (provider: string, accountId: string) => Promise<boolean> | undefined; serverSignedIn?: (name: string) => void };
    cwd?: string; terminalKey?: (e: KeyboardEvent) => string; quitsApp?: (e: KeyboardEvent) => boolean;
    setPrefs?: (key: string, value: unknown) => void; setTerminalDrag?: (h: number | undefined) => void;
    frames?: ReturnType<typeof fakeFrames>; visible?: boolean; session?: string; panelHold?: () => unknown; props?: Record<string, unknown>; open?: boolean;
} = {}) {
    const [conn, setConn] = solid.createSignal(opts.conn ?? "open");
    const [panelOpen, setPanelOpen] = solid.createSignal(opts.open ?? false);
    const calls: { method: string; params: any; resolve: (v: any) => void; reject: (e: any) => void }[] = [];
    const events = new Set<(e: any) => void>();
    const states = new Set<(s: any) => void>();
    const nodes: any[] = [];
    const terminals: Emulator[] = [];
    const closed: string[] = [];
    const saved: SavedTabs[] = [];
    /** The machine each save was kept under (lib/terminal.ts tabsKey's `at`). */
    const savedAt: (string | undefined)[] = [];
    /** What the fit addon fits the screen to (its container's size, in cells), its ResizeObservers, and the frames asked for. */
    const fitted = { cols: 80, rows: 24 };
    const resizes = new Set<() => void>();
    const frameQueue: (() => void)[] = [];
    class Emulator {
        options: any = {}; cols = 80; rows = 24;
        input: (data: string) => void = () => {};
        writes: { data: string; done?: () => void }[] = [];
        constructor() { terminals.push(this); }
        keyHandler?: (e: KeyboardEvent) => boolean;
        loadAddon() {} open() {} focus() {} dispose() {} registerLinkProvider() { return { dispose() {} }; } hasSelection() { return false; } attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean) { this.keyHandler = fn; }
        onData(fn: (data: string) => void) { this.input = fn; return { dispose() {} }; }
        write(data: string, done?: () => void) { this.writes.push({ data, done }); }
        drain() { for (const w of this.writes.splice(0)) { if (w.data.includes("QUERY")) this.input("\x1b[?1;2c"); w.done?.(); } }
    }
    const rpc = {
        get state() { return conn(); },
        call(method: string, params: any) {
            if (conn() !== "open") return Promise.reject(new RpcError("Offline", "disconnected"));
            const pending = Promise.withResolvers<any>();
            calls.push({ method, params, ...pending });
            if (!["terminal.list", "terminal.attach", "terminal.open", "scripts.run", "terminal.close"].includes(method) && !(opts.holdCheck && method === "accounts.list")) pending.resolve(null);
            return pending.promise;
        },
        onEvent(fn: any) { events.add(fn); return () => events.delete(fn); },
        onState(fn: any) { states.add(fn); return () => states.delete(fn); },
    };
    const resolve = (value: any): any => typeof value === "function" ? resolve(value()) : value;
    const renderer = {
        ...solid, effect: solid.createRenderEffect, memo: solid.createMemo,
        createElement(tag: string) { const node = { tag, props: {}, clientHeight: opts.visible ? 200 : 0, querySelector: () => null }; nodes.push(node); return node; },
        createTextNode: () => ({}), insertNode() {},
        setProp(node: any, key: string, value: any) { node.props[key] = value; },
        insert(node: any, value: any) { solid.createRenderEffect(() => { const v = resolve(value); if (typeof v === "string") node.text = v; }); },
    };
    // The panel, its screen (a chunk of its own, lazy there: here as it is) and what they share, as one source.
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    let source = [read("../gui/src/lib/terminal-tabs.ts"), read("../gui/src/lib/terminal-session.ts"), read("../gui/src/components/TerminalScreen.tsx"), read("../gui/src/components/TerminalPanel.tsx")].join("\n");
    source = source.replace(/^import .*;\r?\n/gm, "").replace(/^export default /gm, "").replace(/^export /gm, "").replace(/^const TerminalScreen = lazy\([\s\S]*?^\}\);\r?\n/m, "");
    const compiled = transformSync(source, { filename: "TerminalPanel.tsx", parserOpts: { plugins: ["typescript", "jsx"] }, presets: [[solidPreset, { generate: "universal", moduleName: "test-renderer" }]], configFile: false, babelrc: false })!.code!;
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(compiled).replace(/import \{ ([\w$]+) as ([\w$]+) \} from "test-renderer";/g, "const $2 = renderer.$1;");
    const noop = () => ({});
    const deps = {
        renderer, ...solid, rpc, app: { get conn() { return conn(); }, activeId: opts.session }, projectLabel: (v: string) => v === "/home/me/cavvy-chats" ? "No project" : basename(v), connOn: () => conn(), machine: undefined, setTerminalLogin() {}, RpcError, MAX_TABS, tabLabel, tabScript, EarlyInput, TerminalClosures, terminalInputChunks, isTerminalReply,
        loadTabs: () => opts.saved ?? { tabs: [], next: 1, open: false }, restoreTabs, saveTabs: (value: SavedTabs, at?: string) => (saved.push(value), savedAt.push(at)),
        terminalOpen: panelOpen, setTerminalOpen: setPanelOpen, terminalActions: opts.loginActions ?? {}, prefs: { terminalHeight: 200, fontSize: 14 }, terminalFontSize, setPrefs: opts.setPrefs ?? (() => {}),
        setTerminalDrag: opts.setTerminalDrag ?? (() => {}), frameDrag: (o: Parameters<typeof frameDrag>[0]) => frameDrag({ ...o, frames: opts.frames ?? fakeFrames() }),
        basename, tildify: (v: string) => v, withShortcut: (label: string) => label, terminalKey: opts.terminalKey ?? (() => "shell"), quitsApp: opts.quitsApp ?? (() => false), toast() {}, reportError() {}, refreshProviders() {}, setSettingsTab() {}, setupObscured: () => false, trustRequest: () => undefined,
        Play: noop, Plus: noop, RotateCw: noop, TerminalIcon: noop, X: noop, ChevronDown: noop, PanelBottomClose: noop, KeyRound: noop, Maximize2: noop, Minimize2: noop,
        terminalMax: () => false, setTerminalMax() {}, setTerminalShown() {}, shellLayout: () => ({ terminal: { most: 560 } }), panelHold: opts.panelHold ?? (() => undefined), Terminal: Emulator,
        FitAddon: class { fit() { const t = terminals.at(-1)!; t.cols = fitted.cols; t.rows = fitted.rows; } },
        ResizeObserver: class { constructor(private cb: () => void) {} observe() { resizes.add(this.cb); } disconnect() { resizes.delete(this.cb); } }, MutationObserver: class { observe() {} disconnect() {} },
        getComputedStyle: () => ({ getPropertyValue: () => "#000" }), document: { documentElement: {} },
        requestAnimationFrame: (fn: () => void) => frameQueue.push(fn), cancelAnimationFrame() {}, isMod: () => false, copyText() {},
        // Whose the keyboard is (lib/terminal-keys.ts, tested in gui-terminal-keys.test.ts): here the terminal always takes it.
        terminalAsked() {}, terminalTakesKeys: () => true, terminalUsed() {},
        // Links and the context menu (tested in gui-terminal-links.test.ts): not what's tested here.
        Menu: noop, MessageSquarePlus: noop, Copy: noop, ClipboardPaste: noop, TextSelect: noop, Eraser: noop, linkProvider: () => ({}), isLocalUrl: () => false,
        awayMachine: () => undefined, handleFor: () => undefined, openInEditor() {}, adoptBrowserState() {}, browserState: () => undefined, loadBrowserState: async () => {}, showBrowser() {},
        setComposerAdd() {}, mod: "Ctrl", openExternal() {}, isLongPaste: () => false, pastedText() {},
    };
    const component = new Function(...Object.keys(deps), `${js}; return Object.assign(${name}, { early: terminalOpenedEarly });`)(...Object.values(deps));
    let dispose!: () => void;
    solid.createRoot((d: () => void) => {
        dispose = d;
        // Props as given, getters too (a prop that changes).
        component(name === "TerminalPanel" ? Object.defineProperties({ cwd: opts.cwd ?? "/p" }, Object.getOwnPropertyDescriptors(opts.props ?? {})) : {
            tab: { id: "tab", terminal: "shell", cwd: "/p", number: 1, attach: !opts.fresh, script: opts.script, login: opts.login }, visible: !!opts.visible,
            onClose: (id: string) => closed.push(id), onSignedIn: opts.signedIn,
            onRestart: async (_next: string, previous?: string) => { if (previous) await rpc.call("terminal.close", { id: previous }); },
        });
    });
    return { calls, terminals, nodes, closed, saved, savedAt, dispose, setPanelOpen, fitted, early: component.early as (opened?: boolean) => void,
        /** The screen's container changing size, and the next frame. */
        resized() { for (const fn of resizes) fn(); },
        frame() { for (const fn of frameQueue.splice(0)) fn(); },
        event(e: any) { for (const fn of events) fn(e); },
        connection(state: string) { setConn(state); for (const fn of states) fn(state); },
    };
}
const tick = () => Bun.sleep(0);

test("the terminal is a tab with no separate bottom resize handle", () => {
    const m = mounted("TerminalPanel", { visible: true });
    try {
        const panel = m.nodes.find((n) => n.props.class === "terminal terminal-panel")!;
        expect(panel.props.role).toBe("tabpanel");
        expect(panel.props["aria-label"]).toBe("Terminal");
        expect(m.nodes.some((n) => n.props.class === "terminal-resizer")).toBe(false);
    } finally { m.dispose(); }
});

test("a shell's tab is named as its project is on Home, No project too, and by the folder in a session", async () => {
    for (const [cwd, session, name] of [["/home/me/cavvy-chats", undefined, "No project"], ["/home/me/app", undefined, "app"], ["/home/me/cavvy-chats/sort-photos", "s1", "sort-photos"], ["/home/me/cavvy-chats", "s-on-another-machine", "cavvy-chats"]] as const) {
        const m = mounted("TerminalPanel", { cwd, session, saved: { tabs: [{ id: "t", terminal: "t", cwd, number: 1 }], next: 2, open: false } });
        try {
            await tick();
            m.calls[0]!.resolve([{ id: "t", cwd }]); await tick();
            expect(m.nodes.filter((n) => n.props.class === "truncate").map((n) => n.text)).toEqual([name]);
        } finally { m.dispose(); }
    }
});

test("real panel waits for a connection and retries interrupted reconciliation", async () => {
    const m = mounted("TerminalPanel", { conn: "connecting", saved: { tabs: [], next: 1, open: false } });
    try {
        expect(m.calls).toEqual([]);
        m.connection("open"); await tick();
        expect(m.calls.map((c) => c.method)).toEqual(["terminal.list"]);
        m.connection("reconnecting"); m.calls[0]!.reject(new RpcError("lost", "disconnected")); await tick();
        m.connection("open"); await tick();
        m.calls[1]!.resolve([{ id: "server-shell", cwd: "/p", script: { id: "dev", name: "Dev" } }]); await tick();
        expect(m.calls.map((c) => c.method)).toEqual(["terminal.list", "terminal.list", "terminal.attach"]);
        expect(m.saved.at(-1)?.tabs[0]?.script?.name).toBe("Dev");
    } finally { m.dispose(); }
});

test("another machine's panel opens its shells over that machine's connection and keeps its tabs under it; one not in view opens none", async () => {
    // The connection to the other machine: what's asked of it, answered at once.
    const there: { method: string; params: any }[] = [];
    const link = {
        state: "open",
        call(method: string, params: any) { there.push({ method, params }); return Promise.resolve(method === "terminal.list" ? [] : null); },
        onEvent: () => () => {}, onState: () => () => {},
    };
    const m = mounted("TerminalPanel", { saved: { tabs: [], next: 1, open: false }, props: { on: "box", link, current: true } });
    try {
        await tick(); await tick();
        m.setPanelOpen(true); await tick(); await tick();
        expect(there.map((c) => c.method)).toEqual(["terminal.list", "terminal.open"]);
        expect(there[1]!.params.cwd).toBe("/p");
        // Nothing went to the window's own machine, and the tabs are kept under the other one.
        expect(m.calls).toEqual([]);
        expect(new Set(m.savedAt)).toEqual(new Set(["box"]));
    } finally { m.dispose(); }
    // The same panel while a session of another machine is in view: it lists its own shells, and opens none.
    there.length = 0;
    const hidden = mounted("TerminalPanel", { saved: { tabs: [], next: 1, open: false }, props: { on: "box", link, current: false } });
    try {
        await tick(); await tick();
        hidden.setPanelOpen(true); await tick(); await tick();
        expect(there.map((c) => c.method)).toEqual(["terminal.list"]);
    } finally { hidden.dispose(); }
    // Open already as it loads (this computer's tabs, back after a reload): no shell till the user opens the panel.
    there.length = 0;
    const late = mounted("TerminalPanel", { open: true, saved: { tabs: [], next: 1, open: false }, props: { on: "box", link, current: true } });
    try {
        await tick(); await tick();
        expect(there.map((c) => c.method)).toEqual(["terminal.list"]);
        late.setPanelOpen(false); late.setPanelOpen(true); await tick(); await tick();
        expect(there.map((c) => c.method)).toEqual(["terminal.list", "terminal.open"]);
    } finally { late.dispose(); }
});

test("opened while the session in view is still connecting: its machine's panel starts a shell once it's that one", async () => {
    const there: string[] = [];
    const link = { state: "open", call(method: string) { there.push(method); return Promise.resolve(method === "terminal.list" ? [] : null); }, onEvent: () => () => {}, onState: () => () => {} };
    const [current, setCurrent] = solid.createSignal(false);
    const [hidden, setHidden] = solid.createSignal(true);
    const m = mounted("TerminalPanel", { saved: { tabs: [], next: 1, open: false }, props: { on: "box", link, get current() { return current(); }, get hidden() { return hidden(); } } });
    try {
        await tick(); await tick();
        // As App.tsx does when the terminal opens with no panel current yet.
        m.setPanelOpen(true); m.early(); await tick();
        expect(there).toEqual(["terminal.list"]);
        // Its session opened under Settings: not till Settings is left.
        setCurrent(true); await tick(); await tick();
        expect(there).toEqual(["terminal.list"]);
        setHidden(false); await tick(); await tick();
        expect(there).toEqual(["terminal.list", "terminal.open"]);
    } finally { m.dispose(); }
});

test("the screen tells its shell a new size only when fitting changes it, not on every resize while a panel slides", async () => {
    const m = mounted("TerminalScreen", { visible: true });
    try {
        m.calls.find((c) => c.method === "terminal.attach")!.resolve({ id: "shell", cwd: "/p" }); await tick();
        m.frame();
        const sizes = () => m.calls.filter((c) => c.method === "terminal.resize").map((c) => `${c.params.cols}x${c.params.rows}`);
        // Attaching sends its size (a full-screen program draws itself again), as does showing it.
        expect(sizes().length).toBeGreaterThan(0);
        const sent = sizes().length;
        // Its box resized each frame of a slide, still fitting the same cells: nothing to tell the shell.
        for (let i = 0; i < 8; i++) { m.resized(); m.frame(); }
        expect(sizes().length).toBe(sent);
        m.fitted.cols = 120;
        m.resized(); m.frame(); m.resized(); m.frame();
        expect(sizes().slice(sent)).toEqual(["120x24"]);
    } finally { m.dispose(); }
});

test("a panel slide never forces the previous bottom dock dimensions onto the terminal tab", () => {
    const [held, setHeld] = solid.createSignal<any>();
    const m = mounted("TerminalPanel", { panelHold: held });
    try {
        const panel = m.nodes.find((n) => n.tag === "section")!;
        const style = () => (typeof panel.props.style === "function" ? panel.props.style() : panel.props.style);
        expect([style().width, style().height, !!panel.props.classList?.held]).toEqual([undefined, undefined, false]);
        setHeld({ column: { w: 732, h: 604 }, from: { w: 732, h: 864 }, to: { w: 732, h: 604 }, sheetWidth: 1092, terminal: 260 });
        expect([style().width, style().height, !!panel.props.classList?.held]).toEqual([undefined, undefined, false]);
        setHeld(undefined);
        expect([style().width, style().height]).toEqual([undefined, undefined]);
    } finally { m.dispose(); }
});

test("real screen suppresses replay replies after attach reply but keeps early user input and never rearms scripts", async () => {
    const m = mounted("TerminalScreen", { script: { id: "dev", name: "Dev" } });
    try {
        const term = m.terminals[0]!;
        term.input("typed");
        m.event({ type: "terminal.data", id: "shell", pos: 5, data: "QUERY", reset: true });
        m.calls[0]!.resolve({ id: "shell", cwd: "/p" }); await tick();
        term.drain(); await tick();
        expect(m.calls.filter((c) => c.method === "terminal.write").map((c) => c.params.data)).toEqual(["typed"]);
        expect(m.calls.some((c) => c.method === "terminal.arm" || c.method === "scripts.run")).toBe(false);
        m.event({ type: "terminal.moved", id: "shell" });
        m.connection("reconnecting"); m.connection("open"); await tick();
        expect(m.calls.filter((c) => c.method === "terminal.attach")).toHaveLength(1);
        m.dispose(); expect(m.closed).toEqual([]);
    } finally { m.dispose(); }
});

test("real screen reattaches exited shells and waits for close before restarting at capacity", async () => {
    const m = mounted("TerminalScreen");
    try {
        m.calls[0]!.resolve({ id: "shell", cwd: "/p", exitCode: 3 }); await tick();
        m.connection("reconnecting"); m.connection("open");
        expect(m.calls.filter((c) => c.method === "terminal.attach")).toHaveLength(2);
        m.calls[1]!.resolve({ id: "shell", cwd: "/p", exitCode: 3 }); await tick();
        const restart = m.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm");
        restart.props.onClick(); await tick();
        m.terminals[0]!.drain();
        expect(m.calls.some((c) => c.method === "terminal.open")).toBe(false);
        m.calls.find((c) => c.method === "terminal.close")!.resolve(null); await tick();
        m.terminals[0]!.drain(); await tick();
        expect(m.calls.at(-1)?.method).toBe("terminal.open");
    } finally { m.dispose(); }
});

test("real screen preserves close intent when an opening reply is lost after tab disposal", async () => {
    const m = mounted("TerminalScreen", { fresh: true, script: { id: "dev", name: "Dev" } });
    expect(m.calls[0]!.method).toBe("scripts.run");
    m.dispose();
    m.connection("reconnecting");
    m.calls[0]!.reject(new RpcError("lost", "disconnected")); await tick();
    expect(m.closed).toEqual(["shell", "shell"]);
});


test("restored login tab uses server metadata, is visible without a project, and attaches as exited without opening a new login", async () => {
    const login = { provider: "claude-code", accountId: "work", name: "Work" };
    const saved = parseTabs(JSON.stringify({ tabs: [{ id: "tab", terminal: "login", cwd: "/old", number: 1,
        login: { ...login, accountId: "tampered", env: { SECRET: "never-save" } } }], next: 2, open: true }));
    expect(JSON.stringify(saved)).not.toContain("never-save");
    const m = mounted("TerminalPanel", { saved, cwd: "" });
    try {
        await tick();
        m.calls[0]!.resolve([{ id: "login", cwd: "/server-home", login, exitCode: 7 }]); await tick();
        expect(m.calls.map((c) => c.method)).toEqual(["terminal.list", "terminal.attach"]);
        expect(m.calls[1]!.params).toEqual({ id: "login" });
        expect(m.saved.at(-1)?.tabs[0]).toMatchObject({ cwd: "/server-home", login });
        const panel = m.nodes.find((n) => n.tag === "section");
        expect(panel.props.style.display).toBe("flex");
        m.terminals[0]!.input("sensitive-early-input");
        m.calls[1]!.resolve({ id: "login", cwd: "/server-home", login, exitCode: 7 }); await tick();
        expect(m.calls.some((c) => c.method === "terminal.open" || c.method === "terminal.arm" || c.method === "terminal.write")).toBe(false);
        expect(m.calls.find((c) => c.method === "accounts.list")?.params).toEqual({ provider: "claude-code", refresh: true });
    } finally { m.dispose(); }
    expect(restoreTabs({ tabs: [], open: false, next: 1 }, [{ id: "login", cwd: "/home", login }]).tabs[0]?.login).toEqual(login);
});


test("an exited sign-in is checked once when reattached, including an unsuccessful exit", async () => {
    const login = { provider: "example", accountId: "work", name: "Work" };
    const m = mounted("TerminalScreen", { login, fresh: true });
    try {
        m.calls[0]!.resolve({ id: "shell", cwd: "/p" }); await tick();
        m.event({ type: "terminal.exit", id: "shell", exitCode: 1 });
        await tick();
        m.connection("reconnecting"); m.connection("open");
        m.calls.find((c) => c.method === "terminal.attach")!.resolve({ id: "shell", cwd: "/p", login, exitCode: 1 });
        await tick();
        expect(m.calls.filter((c) => c.method === "accounts.list").map((c) => c.params)).toEqual([{ provider: "example", refresh: true }]);
    } finally { m.dispose(); }
});

test("a failed login check can refresh on reconnect", async () => {
    const login = { provider: "example", accountId: "work", name: "Work" };
    const m = mounted("TerminalScreen", { login, fresh: true, holdCheck: true });
    try {
        m.calls[0]!.resolve({ id: "shell", cwd: "/p" }); await tick();
        m.event({ type: "terminal.exit", id: "shell", exitCode: 0 });
        m.calls.find((c) => c.method === "accounts.list")!.reject(new Error("Disconnected"));
        await tick();
        m.connection("reconnecting"); m.connection("open");
        m.calls.find((c) => c.method === "terminal.attach")!.resolve({ id: "shell", cwd: "/p", login, exitCode: 0 });
        await tick();
        const checks = m.calls.filter((c) => c.method === "accounts.list");
        expect(checks).toHaveLength(2);
        checks[1]!.resolve([]);
        await tick();
    } finally { m.dispose(); }
});

test("setup finishing after Restart never closes a replacement login", async () => {
    const login = { provider: "example", accountId: "work", name: "Work" };
    const first = Promise.withResolvers<boolean>(), calls: string[][] = [];
    let closed = 0;
    const m = mounted("TerminalScreen", {
        login, fresh: true, signedIn: () => { closed++; },
        loginActions: { loginEnded(provider, accountId) {
            calls.push([provider, accountId]);
            return calls.length === 1 ? first.promise : Promise.resolve(true);
        } },
    });
    try {
        m.calls[0]!.resolve({ id: "shell", cwd: "/p" }); await tick();
        m.event({ type: "terminal.exit", id: "shell", exitCode: 0 });
        await tick();
        expect(calls).toEqual([["example", "work"]]);
        m.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm").props.onClick(); await tick();
        m.calls.find((c) => c.method === "terminal.close")!.resolve(null); await tick();
        m.terminals[0]!.drain(); await tick();
        const next = m.calls.filter((c) => c.method === "terminal.open")[1]!;
        expect(next.params.id).not.toBe("shell");
        next.resolve({ id: next.params.id, cwd: "/p" });
        first.resolve(true); await tick();
        expect(closed).toBe(0);
        m.event({ type: "terminal.exit", id: next.params.id, exitCode: 0 });
        await tick();
        expect(closed).toBe(1);
        expect(calls).toEqual([["example", "work"], ["example", "work"]]);
        expect(m.calls.some((c) => c.method === "accounts.list")).toBe(false);
    } finally { first.resolve(false); m.dispose(); }
});

test("a login through a server updates that server alone", async () => {
    const login = { provider: "example", accountId: "work", name: "Work", server: "box" };
    const servers: string[] = [];
    const m = mounted("TerminalScreen", { login, fresh: true, loginActions: { serverSignedIn: (name) => servers.push(name) } });
    try {
        m.calls[0]!.resolve({ id: "shell", cwd: "/p" }); await tick();
        m.event({ type: "terminal.exit", id: "shell", exitCode: 0 });
        await tick();
        expect(servers).toEqual(["box"]);
        expect(m.calls.some((c) => c.method === "accounts.list")).toBe(false);
    } finally { m.dispose(); }
});

test("a running login can explicitly restart for a new prompt after reconnect, closing the original first", async () => {
    const login = { provider: "claude-code", accountId: "work", name: "Work" };
    const m = mounted("TerminalScreen", { login, fresh: true });
    try {
        m.calls[0]!.resolve({ id: "shell", cwd: "/p" }); await tick();
        m.connection("reconnecting"); m.connection("open");
        const attaching = m.calls.find((c) => c.method === "terminal.attach")!;
        expect(attaching.params).toEqual({ id: "shell" });
        attaching.resolve({ id: "shell", cwd: "/p", login }); await tick();
        const restart = m.nodes.find((n) => n.tag === "button" && n.props.class === "btn btn-sm");
        expect(restart).toBeDefined();
        restart.props.onClick(); await tick();
        expect(m.calls.filter((c) => c.method === "terminal.open")).toHaveLength(1);
        m.calls.find((c) => c.method === "terminal.close")!.resolve(null); await tick();
        m.terminals[0]!.drain(); await tick();
        const opens = m.calls.filter((c) => c.method === "terminal.open");
        expect(opens).toHaveLength(2);
        expect(opens[1]!.params.login).toEqual(login);
        expect(opens[1]!.params.id).not.toBe("shell");
    } finally { m.dispose(); }
});


test("a saved setup tab retains only display metadata and reattaches on reload and reconnect without rerunning", async () => {
    const script = { id: "install", name: "Install", setup: { label: "Setup · feature", command: "bun install" } };
    const saved = parseTabs(JSON.stringify({ tabs: [{ id: "tab", terminal: "shell", cwd: "/p", number: 1,
        script: { ...script, setup: { ...script.setup, ticket: "never-save" } }, ticket: "never-save" }], next: 2, open: true }));
    expect(saved.tabs[0]?.script).toEqual(script);
    expect(JSON.stringify(saved)).not.toContain("never-save");
    expect(restoreTabs(saved, []).tabs).toEqual([]);
    const m = mounted("TerminalPanel", { saved });
    try {
        await tick();
        m.calls[0]!.resolve([{ id: "shell", cwd: "/p", script: { id: script.id, name: script.name } }]); await tick();
        expect(m.calls.map((c) => c.method)).toEqual(["terminal.list", "terminal.attach"]);
        expect(m.saved.at(-1)?.tabs[0]?.script).toEqual(script);
        expect(m.nodes.some((n) => n.props.title === `Setup script “Install” in /p: bun install`)).toBe(true);
        m.event({ type: "terminal.data", id: "shell", pos: 12, data: "setup output", reset: true });
        m.calls[1]!.resolve({ id: "shell", cwd: "/p" }); await tick();
        m.terminals[0]!.drain();
        m.connection("reconnecting"); m.connection("open"); await tick();
        const attaches = m.calls.filter((c) => c.method === "terminal.attach");
        expect(attaches).toHaveLength(2);
        expect(attaches[1]!.params).toEqual({ id: "shell", have: 12 });
        attaches[1]!.resolve({ id: "shell", cwd: "/p" }); await tick();
        expect(m.calls.some((c) => ["scripts.run", "terminal.arm", "terminal.open"].includes(c.method))).toBe(false);
        expect(JSON.stringify(m.calls.map((c) => c.params))).not.toContain("ticket");
    } finally { m.dispose(); }
});

test("the terminal holds back the first key of a chord for the terminal toggle, and only that", async () => {
    const kb = await import("../gui/src/state/keybindings");
    const key = (k: string, code: string, extra: Partial<KeyboardEvent> = {}) =>
        ({ type: "keydown", key: k, code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, isComposing: false, keyCode: 0, preventDefault() {}, ...extra }) as unknown as KeyboardEvent;
    kb.applyKeybindingsFile({ path: "/k.json", text: JSON.stringify({ bindings: [{ context: "Global", bindings: { "ctrl+u t": "app:toggleTerminal", "enter t": "app:toggleTerminal", "ctrl+x ctrl+s": "app:settings" } }] }) });
    const m = mounted("TerminalScreen", { terminalKey: kb.terminalKey });
    try {
        const handler = m.terminals[0]!.keyHandler!;
        // true: xterm sends the key to the shell.
        expect(handler(key("u", "KeyU", { ctrlKey: true }))).toBe(false);
        expect(handler(key("t", "KeyT"))).toBe(false);
        expect(handler(key("Enter", "Enter"))).toBe(false);
        expect(handler(key("t", "KeyT"))).toBe(false);
        // A chord whose action doesn't run from the terminal leaves its keys to the shell, and is dropped.
        expect(handler(key("x", "KeyX", { ctrlKey: true }))).toBe(true);
        expect(kb.matchKey(key("s", "KeyS", { ctrlKey: true }), ["Global"]).kind).toBe("none");
        // Typing is the shell's.
        expect(handler(key("a", "KeyA"))).toBe(true);
        expect(handler(key("u", "KeyU"))).toBe(true);
    } finally {
        m.dispose();
        kb.applyKeybindingsFile({ path: "/k.json" });
    }
});

test("the side panel's key is the app's from the terminal, which is one of its tabs; the other shortcuts stay the shell's", async () => {
    const kb = await import("../gui/src/state/keybindings");
    const key = (k: string, code: string, extra: Partial<KeyboardEvent> = {}) =>
        ({ type: "keydown", key: k, code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, isComposing: false, keyCode: 0, preventDefault() {}, ...extra }) as unknown as KeyboardEvent;
    kb.applyKeybindingsFile({ path: "/k.json", text: JSON.stringify({ bindings: [{ context: "Global", bindings: { "ctrl+.": "app:togglePanel", "ctrl+b": "app:toggleSidebar" } }] }) });
    try {
        expect(kb.terminalKey(key(".", "Period", { ctrlKey: true }))).toBe("app");
        expect(kb.terminalKey(key("b", "KeyB", { ctrlKey: true }))).toBe("shell");
    } finally {
        kb.applyKeybindingsFile({ path: "/k.json" });
    }
});

test("Ctrl+Q in the terminal is left to the app where it's the app's Quit (the desktop app on Linux), and is the shell's elsewhere", async () => {
    // The menu's Quit runs only for a key the page leaves alone; xterm took Ctrl+Q for the shell, so it never quit.
    const { quitsApp } = await import("../gui/src/lib/quit-key");
    const key = (k: string, extra: Partial<KeyboardEvent> = {}) =>
        ({ type: "keydown", key: k, code: `Key${k.toUpperCase()}`, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, isComposing: false, keyCode: 0, preventDefault() {}, ...extra }) as unknown as KeyboardEvent;
    const q = key("q", { ctrlKey: true });
    for (const [on, app] of [[{ os: "linux", desktop: true }, true], [{ os: "macos", desktop: true }, false], [{ os: "windows", desktop: true }, false], [{ os: "linux", desktop: false }, false]] as const) {
        const m = mounted("TerminalScreen", { quitsApp: (e) => quitsApp(e, on) });
        try {
            const handler = m.terminals[0]!.keyHandler!;
            // false: xterm leaves it alone, so the window's menu has it.
            expect(handler(q)).toBe(!app);
            // Ctrl+Shift+Q, Ctrl+Alt+Q and other Ctrl keys are the shell's.
            expect(handler(key("Q", { ctrlKey: true, shiftKey: true }))).toBe(true);
            expect(handler(key("q", { ctrlKey: true, altKey: true }))).toBe(true);
            expect(handler(key("w", { ctrlKey: true }))).toBe(true);
            expect(handler(key("q"))).toBe(true);
        } finally { m.dispose(); }
    }
    // Where it runs as a browser tab (not the desktop app), Ctrl+Q stays the shell's.
    expect(quitsApp(q)).toBe(false);
});

test("a window keeps each machine's terminal tabs apart: back from a server, this computer's are the ones it had", () => {
    expect(tabsKey(undefined)).toBe("cavvy.terminals");
    expect(tabsKey("box")).toBe("cavvy.terminals.box");
    expect(tabsKey("box")).not.toBe(tabsKey("lab"));
    // In a window on a server, this computer's tabs ("" there, awayMachine's name for it) are kept under its own name,
    // not the server's.
    expect(tabsKey("")).toBe("cavvy.terminals");
});

test("the machines a window keeps terminal tabs for are read back from where they're kept", async () => {
    const { tabMachines } = await import("../gui/src/lib/terminal");
    const tabs = JSON.stringify({ tabs: [{ id: "t", cwd: "/p", number: 1, terminal: "t" }], next: 2, open: false });
    // A machine visited with no tab left (none kept for it) isn't one.
    const store = new Map<string, string>([["cavvy.terminals", tabs], ["cavvy.terminals.box", tabs], ["cavvy.terminals.lab", JSON.stringify({ tabs: [], next: 1, open: false })], ["cavvy.other", tabs]]);
    const old = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { get length() { return store.size; }, key: (i: number) => [...store.keys()][i] ?? null, getItem: (k: string) => store.get(k) ?? null } });
    try {
        expect(tabMachines().sort()).toEqual(["", "box"]);
    } finally {
        if (old) Object.defineProperty(globalThis, "sessionStorage", old);
        else Reflect.deleteProperty(globalThis, "sessionStorage");
    }
});

test("a late attach cannot reclaim a moved shell or acknowledge its queued output", async () => {
    const m = mounted("TerminalScreen", { visible: true });
    try {
        const term = m.terminals[0]!;
        const attach = m.calls[0]!;
        m.event({ type: "terminal.data", id: "shell", data: "x".repeat(65536), reset: true, pos: 65536 });
        term.input("before move");
        m.event({ type: "terminal.moved", id: "shell" });
        attach.resolve({ id: "shell", cwd: "/p" });
        await tick();
        term.drain();
        term.input("after move");
        m.connection("reconnecting");
        m.connection("open");
        m.frame();
        await tick();
        expect(m.calls.map((c) => c.method)).toEqual(["terminal.attach"]);
    } finally { m.dispose(); }
    expect(m.closed).toEqual([]);
});

test("only the latest attach can flush typing and only its drawing grants more output", async () => {
    const m = mounted("TerminalScreen");
    try {
        const term = m.terminals[0]!;
        m.event({ type: "terminal.data", id: "shell", data: "earlier", pos: 7 });
        term.input("dropped");
        m.connection("reconnecting");
        m.connection("open");
        expect(m.calls[1]!.params).toEqual({ id: "shell", have: 7 });
        const paste = "x".repeat(16_383) + "🎵\r";
        term.input(paste);
        m.calls[0]!.resolve({ id: "shell", cwd: "/p", exitCode: 1 });
        await tick();
        expect(m.calls).toHaveLength(2);
        const chunk = "🌀".repeat(32_768);
        m.event({ type: "terminal.data", id: "shell", data: chunk, pos: 7 + chunk.length });
        m.calls[1]!.resolve({ id: "shell", cwd: "/p" });
        await tick();
        expect(m.calls.slice(2).map((c) => c.params.data)).toEqual([paste.slice(0, 16_383), "🎵\r"]);
        term.drain();
        expect(m.calls[4]).toMatchObject({ method: "terminal.ack", params: { id: "shell", chars: chunk.length } });
        expect(m.calls).toHaveLength(5);
    } finally { m.dispose(); }
});

test("an exit that outruns the open reply stops both early typing and arming", async () => {
    const m = mounted("TerminalScreen", { fresh: true, script: { id: "dev", name: "Dev" } });
    try {
        const term = m.terminals[0]!;
        term.input("before exit");
        m.event({ type: "terminal.exit", id: "shell", exitCode: 1 });
        m.calls[0]!.resolve({ id: "shell", cwd: "/p" });
        await tick();
        term.input("after exit");
        expect(m.calls.map((c) => c.method)).toEqual(["scripts.run"]);
    } finally { m.dispose(); }
});
