// A server's sessions running their browser on the user's Mac (src/tools/lent.ts, browser-tools.ts,
// src/servers/socks.ts, src/browser/host.ts, src/browser/pool.ts, Engine.borrow / Engine.lend):
// - SOCKS5 forward started on first lent tab, bound to 127.0.0.1, restarted on same port if dropped, stopped when no lent tabs remain
// - DesktopHost receives profile derived from server name, proxy URL, and noFiles: true; fails closed if DesktopHost is gone
// - Tool calls run on the Mac in a guest session under the stricter mode, screenshots are saved on the server, Mac deny rules hold
// - file: URLs (including ~/.cavvy/guests/<name>) are refused with an HTTP server hint
// - Browser rate limits are counted apart from Simulator's and sized for concurrent loops
// - Fallback when Mac goes away: agent is told in plain words (with last address) and next navigate opens locally

import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { fakeSsh } from "./helpers/fake-ssh";

setDefaultTimeout(60_000);

const simulatorWas = process.env.CAVVY_SIMULATOR;
process.env.CAVVY_SIMULATOR = "0";
const iso = isolate();
const fake = fakeSsh();
const A = "aaaaaaaaaaaa-1";

const { startMockLlm } = await import("../scripts/mock-llm");
const { startServer } = await import("../src/server/server");
const { stopRemote } = await import("../src/servers/service");
const { SocksForward } = await import("../src/servers/socks");
const { attachDesktopHost, detachDesktopHost } = await import("../src/browser/host");
import type { DesktopHost } from "../src/browser/host";
const { BrowserPool } = await import("../src/browser/pool");
const { checkUrl, allowedPage, NO_FILE_ON_MAC } = await import("../src/browser/url-policy");
const { browserToLend, keptHereBrowser, BROWSER_TOOLS, macBrowserGoneMessage } = await import("../src/tools/browser-tools");
const { lent, setLent, lentMode } = await import("../src/tools/lent");
import type { BuildSource } from "../src/servers/build";
import type { LentSession, MachineOverview, SessionSnapshot } from "../src/server/protocol";

const mock = startMockLlm({ delayMs: 0 });
const models = {
    providers: JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }),
    settings: JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku", notifyAfterSeconds: 0 }),
};
for (const home of [join(fake.home, ".cavvy"), iso.home]) {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "providers.json"), models.providers);
    writeFileSync(join(home, "settings.json"), models.settings);
}
const source: BuildSource = { id: A, gui: true, build: async () => fake.bundle(A, { gui: true }), compare: (theirs: string) => (theirs === A ? "same" : "older") } as BuildSource;

const ONE_PX_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** Minimal fake Electron DesktopHost answering CDP commands for tabs, recording open messages and navigations. */
function fakeDesktopApp() {
    const opened: { channel: string; open: { profile: string; proxy?: string; noFiles?: boolean } }[] = [];
    const closedChannels: string[] = [];
    const navigated: string[] = [];
    /** How long a tab takes to close, for a session still closing when the next one starts. */
    const slow = { closeMs: 0 };
    let seq = 0;
    const tabs = new Map<string, { channel: string; targetId: string; sid: string; url: string; title: string }>();
    const host = attachDesktopHost({
        send(text) {
            const m = JSON.parse(text);
            if (m.open) {
                opened.push({ channel: m.channel, open: m.open });
                return;
            }
            if (m.close) {
                closedChannels.push(m.channel);
                return;
            }
            if (!m.data) return;
            const cmd = JSON.parse(m.data);
            const reply = (data: unknown) => queueMicrotask(() => host.receive(JSON.stringify({ channel: m.channel, data: JSON.stringify(data) })));
            if (cmd.method === "Browser.getVersion") {
                reply({ id: cmd.id, result: { userAgent: "Mozilla/5.0 Chrome/145.0.0.0 Safari/537.36" } });
            } else if (cmd.method === "Target.createTarget") {
                const n = ++seq;
                const targetId = `T${n}`;
                const sid = `desktop-${n}`;
                tabs.set(sid, { channel: m.channel, targetId, sid, url: "about:blank", title: "" });
                reply({ id: cmd.id, result: { targetId } });
                reply({ method: "Target.attachedToTarget", params: { sessionId: sid, targetInfo: { targetId, type: "page", url: "about:blank" }, waitingForDebugger: true } });
            } else if (cmd.method === "Target.closeTarget") {
                for (const [sid, t] of tabs) if (t.targetId === cmd.params?.targetId) tabs.delete(sid);
                if (slow.closeMs) setTimeout(() => reply({ id: cmd.id, result: { success: true } }), slow.closeMs);
                else reply({ id: cmd.id, result: { success: true } });
            } else if (cmd.method === "Page.navigate" && cmd.sessionId) {
                const tab = tabs.get(cmd.sessionId);
                const frameId = tab?.targetId ?? "F1";
                const url = String(cmd.params?.url ?? "about:blank");
                navigated.push(url);
                // An address that can't be reached from here: the load fails, as Chromium says it.
                if (url.includes("unreachable.invalid")) return reply({ id: cmd.id, result: { frameId, loaderId: `L${++seq}`, errorText: "net::ERR_NAME_NOT_RESOLVED" } });
                if (tab) {
                    tab.url = url;
                    tab.title = "Demo Page";
                }
                reply({ id: cmd.id, result: { frameId, loaderId: `L${++seq}` } });
                reply({ sessionId: cmd.sessionId, method: "Page.frameStartedLoading", params: { frameId } });
                reply({ sessionId: cmd.sessionId, method: "Page.frameNavigated", params: { frame: { id: frameId, url } } });
                reply({ sessionId: cmd.sessionId, method: "Page.loadEventFired", params: {} });
                reply({ sessionId: cmd.sessionId, method: "Page.frameStoppedLoading", params: { frameId } });
            } else if (cmd.method === "Page.getFrameTree") {
                const tab = tabs.get(cmd.sessionId);
                reply({ id: cmd.id, result: { frameTree: { frame: { id: tab?.targetId ?? "F1", url: tab?.url ?? "about:blank" } } } });
            } else if (cmd.method === "Page.getNavigationHistory") {
                reply({ id: cmd.id, result: { currentIndex: 0, entries: [{ id: 1 }] } });
            } else if (cmd.method === "DOMSnapshot.captureSnapshot") {
                reply({ id: cmd.id, result: { documents: [], strings: [] } });
            } else if (cmd.method === "Page.getLayoutMetrics") {
                reply({ id: cmd.id, result: { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 }, cssContentSize: { width: 1280, height: 800 } } });
            } else if (cmd.method === "Accessibility.getFullAXTree") {
                reply({
                    id: cmd.id,
                    result: {
                        nodes: [
                            { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Demo Page" }, childIds: ["2"] },
                            { nodeId: "2", backendDOMNodeId: 42, role: { value: "button" }, name: { value: "Click me" }, childIds: [] },
                        ],
                    },
                });
            } else if (cmd.method === "Runtime.evaluate") {
                const expr = String(cmd.params?.expression ?? "");
                if (expr.includes("document.title")) reply({ id: cmd.id, result: { result: { type: "string", value: "Demo Page" } } });
                else if (expr.includes("location.href")) reply({ id: cmd.id, result: { result: { type: "string", value: tabs.get(cmd.sessionId)?.url ?? "about:blank" } } });
                else reply({ id: cmd.id, result: { result: { type: "string", value: "ok" } } });
            } else if (cmd.method === "DOM.resolveNode") {
                reply({ id: cmd.id, result: { object: { objectId: "obj-42" } } });
            } else if (cmd.method === "DOM.getBoxModel") {
                reply({ id: cmd.id, result: { model: { content: [100, 100, 180, 100, 180, 130, 100, 130] } } });
            } else if (cmd.method === "Runtime.callFunctionOn") {
                reply({ id: cmd.id, result: { result: { type: "object", value: { x: 100, y: 100, width: 80, height: 30, left: 100, top: 100, right: 180, bottom: 130, ok: true } } } });
            } else if (cmd.method === "Page.captureScreenshot") {
                reply({ id: cmd.id, result: { data: ONE_PX_PNG } });
            } else {
                reply({ id: cmd.id, result: {} });
            }
        },
        close() {},
    });
    const inUse = (channel: string, targetIds: string[]) => host.receive(JSON.stringify({ channel, data: JSON.stringify({ method: "Cavvy.inUse", params: { targetIds } }) }));
    return { host, opened, closedChannels, navigated, inUse, slow };
}

class Window {
    ws: WebSocket;
    events: any[] = [];
    private next = 1;
    private waiting = new Map<number, (m: { result?: any; error?: { message: string } }) => void>();
    opened = Promise.withResolvers<boolean>();

    constructor(url: string, token: string) {
        this.ws = new WebSocket(url, ["cavvy.v1", `auth.${token}`]);
        this.ws.onopen = () => this.opened.resolve(true);
        this.ws.onerror = () => this.opened.resolve(false);
        this.ws.onclose = () => this.opened.resolve(false);
        this.ws.onmessage = (m) => {
            const msg = JSON.parse(String(m.data));
            if (typeof msg.id !== "number") return void (msg.event && this.events.push(msg.event));
            const w = this.waiting.get(msg.id);
            this.waiting.delete(msg.id);
            setImmediate(() => w?.(msg));
        };
    }

    async call(method: string, params: unknown = {}): Promise<any> {
        const id = this.next++;
        const reply = new Promise<{ result?: any; error?: { message: string } }>((r) => this.waiting.set(id, r));
        this.ws.send(JSON.stringify({ id, method, params }));
        const m = await reply;
        if (m.error) throw new Error(m.error.message);
        if (method === "servers.overview") for (const machine of m.result.machines) this.events.push({ type: "servers.overview", machine });
        return m.result;
    }

    machine(name: string): MachineOverview | undefined {
        return this.events.findLast((e) => e.type === "servers.overview" && e.machine.name === name)?.machine;
    }
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 12_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await ok()) return;
        await Bun.sleep(50);
    }
    throw new Error(`timed out waiting for ${what}`);
}

const mine = await startServer({ token: "mine", serverBuilds: source, unloadAfterMs: 300, guestIdleMs: 3000 });
const here = new Window(`ws://127.0.0.1:${mine.port}/ws`, "mine");
expect(await here.opened.promise).toBe(true);

let activeHost: DesktopHost | undefined;
afterEach(() => {
    if (activeHost) detachDesktopHost(activeHost);
    activeHost = undefined;
});

afterAll(async () => {
    if (simulatorWas === undefined) delete process.env.CAVVY_SIMULATOR;
    else process.env.CAVVY_SIMULATOR = simulatorWas;
    here.ws.close();
    await mine.stop().catch(() => undefined);
    await stopRemote({ name: "box", destination: "dev@box.example", addedAt: "" }).catch(() => undefined);
    mock.stop();
    fake.cleanup();
    iso.cleanup();
});

test("SocksForward binds 127.0.0.1 with strict SSH options, restarts on the same port if dropped, and stops when released", async () => {
    fake.trust("box.example");
    const entry = { name: "box", destination: "dev@box.example", addedAt: "" };
    const socks = new SocksForward(() => entry, { retryMs: [100, 200] });
    const lease = await socks.acquire();
    expect(lease.url).toMatch(/^socks5:\/\/127\.0\.0\.1:\d+$/);
    expect(socks.running).toBe(true);
    const call = fake.calls().findLast((c) => c.dynamic);
    expect(call?.dynamic).toBe(lease.url.replace("socks5://", ""));
    expect(call?.opts.StrictHostKeyChecking).toBe("yes");
    expect(call?.opts.BatchMode).toBe("yes");
    expect(call?.opts.ExitOnForwardFailure).toBe("yes");
    expect(call?.flags).toContain("-N");
    // Drop ssh: it restarts on the exact same port by itself.
    const beforeCalls = fake.calls().filter((c) => c.dynamic).length;
    expect(fake.dropSocks()).toBe(true);
    await until("SOCKS5 forward to restart", () => fake.calls().filter((c) => c.dynamic).length > beforeCalls && socks.running);
    expect(socks.url).toBe(lease.url);
    // Releasing the last lease stops the forward cleanly.
    lease.release();
    expect(socks.running).toBe(false);
    expect(socks.url).toBeUndefined();
    socks.stop();
});

test("BrowserPool with proxy fails closed when DesktopHost is absent, sends server profile + proxy + noFiles, and stops SOCKS when last tab closes", async () => {
    const entry = { name: "box", destination: "dev@box.example", addedAt: "" };
    const socks = new SocksForward(() => entry);
    const root = tempDir("cavvy-lend-pool-");
    const client = { hooks: { frame() {}, changed() {} }, viewport: () => ({ width: 800, height: 600, scale: 1 }), adopt: () => false, refuse: () => undefined, closed() {}, lost() {}, watching: () => false, busy: () => false } as any;
    const pool = new BrowserPool({ root, settings: () => ({}), profile: "server:box", allowFile: false, proxy: socks });
    pool.clients.add(client);
    // Without DesktopHost, MUST fail closed (never start an unproxied Chrome).
    await expect(pool.openPage(client, "agent")).rejects.toThrow("desktop app's browser isn't connected");
    expect(socks.running).toBe(false);
    // With DesktopHost connected, opens channel with server profile, loopback SOCKS5 proxy, and noFiles.
    const app = fakeDesktopApp();
    activeHost = app.host;
    const page = await pool.openPage(client, "agent");
    expect(socks.running).toBe(true);
    expect(app.opened).toHaveLength(1);
    expect(app.opened[0]!.open).toEqual({ profile: "server:box", proxy: socks.url, noFiles: true });
    // Closing the last tab stops the channel and releases the SOCKS5 forward.
    await pool.closePage(page);
    await until("SOCKS forward to stop after last tab closes", () => !socks.running);
    expect(app.closedChannels).toHaveLength(1);
    await pool.dispose();
    socks.stop();
});

test("file: URLs are refused on a lent browser even inside the guest session's own folder", () => {
    const guestDir = join(iso.home, "guests", "box");
    mkdirSync(guestDir, { recursive: true });
    const fileUrl = `file://${join(guestDir, "secret.txt")}`;
    expect(checkUrl(fileUrl, guestDir, { allowFile: false })).toEqual({ ok: false, error: NO_FILE_ON_MAC });
    expect(allowedPage(fileUrl, guestDir, { allowFile: false })).toBe(false);
    expect(NO_FILE_ON_MAC).toContain("http://localhost:");
    // Normal http(s) and about:blank stay allowed.
    expect(checkUrl("http://localhost:3000/app", guestDir, { allowFile: false })).toEqual({ ok: true, url: "http://localhost:3000/app" });
});

test("end-to-end: server session lends browser tools to the Mac, checks permission once on server, saves screenshot on server, respects Mac deny rules and rate limits", async () => {
    expect(await here.call("servers.add", { name: "box", destination: "dev@box.example" })).toMatchObject({ status: "added" });
    await here.call("servers.overview");
    await until("Mac connected to box", () => here.machine("box")?.state === "connected");

    // Without DesktopHost, Mac does NOT lend browser.
    expect(browserToLend({})).toBe(false);
    expect(((await here.call("offers.session", { name: "box", sessionId: "s0" })) as LentSession).browserOffered).toBe(false);

    // Attach DesktopHost: Mac starts lending browser.
    const app = fakeDesktopApp();
    activeHost = app.host;
    expect(browserToLend({})).toBe(true);
    expect(((await here.call("offers.session", { name: "box", sessionId: "s0" })) as LentSession).browserOffered).toBe(true);
    // Let offers.set reach the pretend server over the watch WebSocket.
    await Bun.sleep(150);

    const there = await here.call("servers.connect", { name: "box" });
    const remote = new Window(there.url, there.token);
    expect(await remote.opened.promise).toBe(true);

    try {
        const id = (await remote.call("session.create", { cwd: tempDir("cavvy-lend-br-") })).state.id as string;
        await remote.call("session.setMode", { id, mode: "bypassPermissions" });
        // Mac default mode is Manual, so server Bypass session still asks ONCE in server's chat for BrowserAct (not BrowserNavigate to localhost, which is local!).
        await remote.call("session.send", { id, text: "check the browser at http://localhost:4321/" });

        // BrowserNavigate to localhost:4321 runs unasked, then mock-llm calls BrowserAct(click), which asks in server's chat.
        let asked: SessionSnapshot["state"]["interactions"][number] | undefined;
        await until("server session to ask for BrowserAct", async () => {
            asked = ((await remote.call("session.open", { id })) as SessionSnapshot).state.interactions[0];
            return Boolean(asked);
        });
        expect(asked!.kind).toBe("permission");
        await remote.call("session.respond", { id, interactionId: asked!.id, response: { kind: "permission", choice: "yes" } });

        await until("turn to finish", async () => {
            const snap = (await remote.call("session.open", { id })) as SessionSnapshot;
            return snap.turns.at(-1)?.status === "done";
        });

        // Ran on Mac's DesktopHost with box's own profile, SOCKS5 proxy, and noFiles: true.
        expect(app.opened.some((o) => o.open.profile?.startsWith("server:box") && /^socks5:\/\/127\.0\.0\.1:\d+$/.test(o.open.proxy ?? "") && o.open.noFiles === true)).toBe(true);
        expect(app.navigated).toContain("http://localhost:4321/");

        // Mac asked nothing of its own, and screenshot was saved on the SERVER (fake.home/.cavvy/screenshots), not on the Mac.
        const lentSess = (await here.call("offers.session", { name: "box", sessionId: id })) as LentSession;
        expect(lentSess.asks).toEqual([]);
        expect(lentSess.id).toBeDefined();
        expect(lentSess.browserState?.tabs.length).toBe(1);

        const snap = (await remote.call("session.open", { id })) as SessionSnapshot;
        const shotBlock = snap.turns.at(-1)!.blocks.find((b) => b.t === "tool" && b.name === "BrowserScreenshot") as { output?: string } | undefined;
        expect(shotBlock?.output).toContain("Saved as ");
        const savedPath = /Saved as (\S+):/.exec(shotBlock!.output!)?.[1];
        expect(savedPath).toBeDefined();
        expect(savedPath!.startsWith(join(fake.home, ".cavvy", "screenshots"))).toBe(true);
        expect(existsSync(savedPath!)).toBe(true);

        // Mac deny rule holds on the Mac for lent browser calls.
        const settingsFile = join(iso.home, "settings.json");
        const was = readFileSync(settingsFile, "utf8");
        writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(was), permissions: { deny: ["WebFetch(domain:blocked.example)"] } }));
        try {
            const denied = await (mine.engine as any).lending.lend("box", { tool: "BrowserNavigate", input: { url: "https://blocked.example/" }, session: { id, title: "test" } }, new AbortController().signal);
            expect(denied.isError).toBe(true);
            expect(app.navigated).not.toContain("https://blocked.example/");
        } finally {
            writeFileSync(settingsFile, was);
        }

        // file: URL refused on Mac directly via Engine.lend.
        const fileRefused = await (mine.engine as any).lending.lend("box", { tool: "BrowserNavigate", input: { url: "file:///etc/hosts" }, session: { id, title: "test" } }, new AbortController().signal);
        expect(fileRefused.isError).toBe(true);
        expect(fileRefused.text).toContain("http://localhost:");

        // Browser rate limits are counted apart from Simulator's and allow >120 reads/min (up to 300).
        (mine.engine as any).lending.lentAt.clear();
        const readCalls = await Promise.all(Array.from({ length: 150 }, () => (mine.engine as any).lending.lend("box", { tool: "BrowserLogs", input: {}, session: { id, title: "test" } }, new AbortController().signal)));
        expect(readCalls.every((r: any) => !r.isError)).toBe(true);
        // Simulator's read bucket is untouched by those 150 browser reads.
        expect((mine.engine as any).lending.lentMay("box", "read")).toBe(true);

        // Cavvy.inUse keeps the guest session alive past guestIdleMs (3000ms in this test).
        const guestId = lentSess.id!;
        const channelId = app.opened.at(-1)!.channel;
        const targetId = lentSess.browserState!.tabs[0]!.targetId!;
        for (let i = 0; i < 4; i++) {
            await Bun.sleep(1000);
            app.inUse(channelId, [targetId]);
        }
        expect(mine.engine.runtimes.has(guestId)).toBe(true);

        // browser.lend: false turns off lending without affecting browser.enabled.
        expect(browserToLend({ browser: { lend: false } })).toBe(false);
        expect(browserToLend({ browser: { enabled: false } })).toBe(false);
    } finally {
        remote.ws.close();
    }
});

test("routing & fallback: tabs in server Chrome stay there, and Mac going away reports plain words with last address before next navigate opens locally", async () => {
    setLent(["browser"], "default");
    try {
        // With no local tabs, lentMode returns Mac's mode; with a local tab, returns undefined.
        expect(lentMode("BrowserAct", { browser: { tabCount: 0 } as any })).toBe("default");
        expect(lentMode("BrowserAct", { browser: { tabCount: 1 } as any })).toBeUndefined();

        const nav = BROWSER_TOOLS.find((t) => t.name === "BrowserNavigate")!;
        const snap = BROWSER_TOOLS.find((t) => t.name === "BrowserSnapshot")!;
        const state: any = {
            cwd: "/tmp",
            projectRoot: "/tmp",
            browser: { tabCount: 0 },
            lends: { call: async () => ({ content: 'Tab [1] "App" http://localhost:3000/dashboard — loaded\n\nheading "Hi"' }) },
        };
        const ctx = { state, settings: {}, signal: new AbortController().signal, lentAs: "default" } as any;
        await nav.run({ url: "http://localhost:3000/dashboard" }, ctx);
        expect(state.lentBrowser).toMatchObject({ active: true, lastUrl: "http://localhost:3000/dashboard" });

        // Mac goes away: next non-navigate call reports plain words naming the last address, does not hang.
        setLent([]);
        const afterGone = await snap.run({}, ctx);
        expect(afterGone.isError).toBe(true);
        expect(afterGone.content).toBe(macBrowserGoneMessage("http://localhost:3000/dashboard"));
        expect(afterGone.content).toContain("http://localhost:3000/dashboard");

        // A Mac that can't take the call (no model set up there) and has nothing of this session's: it opens here.
        setLent(["browser"], "default");
        const local: any = {
            cwd: "/tmp",
            projectRoot: "/tmp",
            browser: { tabCount: 0, run: async () => ({ content: "LOCAL" }) },
            lends: { call: async () => ({ content: "Your Mac's browser isn't available now: Cavvy there has no model set up yet.", isError: true }) },
        };
        expect((await nav.run({ url: "http://localhost:3000/" }, { ...ctx, state: local })).content).toBe("LOCAL");
        expect(local.lentBrowserLost).toBeUndefined();

        // keptHereBrowser saves screenshot locally and preserves viewport chat-size tip.
        const saved = await keptHereBrowser({ content: "Screenshot of the viewport of tab [1] (1280×800 CSS pixels) at http://localhost:3000/.", images: [{ type: "image", mediaType: "image/png", data: ONE_PX_PNG }] }, false);
        expect(saved.content).toContain("Saved as ");
        expect(saved.content).toContain("whole window at about half size");
    } finally {
        setLent([]);
    }
});

test("Case I: file: URLs are refused on validate (goto and new_tab) and via the guest BrowserSession address bar", async () => {
    const { BrowserSession } = await import("../src/browser/session");
    const nav = BROWSER_TOOLS.find((t) => t.name === "BrowserNavigate")!;
    setLent(["browser"], "default");
    try {
        const ctx = { state: { cwd: "/srv/app", projectRoot: "/srv/app", browser: { tabCount: 0 }, lends: { call: async () => ({ content: "" }) } }, settings: {}, signal: new AbortController().signal } as any;
        expect(nav.validate!({ url: "file:///srv/app/index.html" }, ctx)).toBe(NO_FILE_ON_MAC);
        expect(nav.validate!({ action: "new_tab", url: "file:///srv/app/index.html" }, ctx)).toBe(NO_FILE_ON_MAC);
    } finally {
        setLent([]);
    }
    const app = fakeDesktopApp();
    activeHost = app.host;
    const entry = { name: "box", destination: "dev@box.example", addedAt: "" };
    const socks = new SocksForward(() => entry);
    const guestDir = join(iso.home, "guests", "box");
    mkdirSync(guestDir, { recursive: true });
    const session = new BrowserSession({ root: guestDir, settings: () => ({}), allowFile: false, profile: "server:box", proxy: socks });
    try {
        await expect(session.command({ command: "goto", url: `file://${join(guestDir, "secret.txt")}` })).rejects.toThrow("Files on the server can't be opened from the browser on your Mac");
        expect(app.navigated).toEqual([]);
    } finally {
        await session.dispose();
        socks.stop();
    }
});

test("Case H: SOCKS forward rebinds and notifies DesktopHost if its port is taken during a drop", async () => {
    const { createServer } = await import("net");
    const entry = { name: "box", destination: "dev@box.example", addedAt: "" };
    const socks = new SocksForward(() => entry, { retryMs: [300, 300] });
    const proxyUpdates: string[] = [];
    const app = fakeDesktopApp();
    // Wrap host.write to observe { channel, proxy } updates.
    const origWrite = app.host.write.bind(app.host);
    app.host.write = (msg: any) => {
        if (typeof msg?.proxy === "string") proxyUpdates.push(msg.proxy);
        origWrite(msg);
    };
    activeHost = app.host;
    const client = { hooks: { frame() {}, changed() {} }, viewport: () => ({ width: 800, height: 600, scale: 1 }), adopt: () => false, refuse: () => undefined, closed() {}, lost() {}, watching: () => false, busy: () => false } as any;
    const pool = new BrowserPool({ root: tempDir("cavvy-rebind-"), settings: () => ({}), profile: "server:box-rebind", allowFile: false, proxy: socks });
    pool.clients.add(client);
    let blocker: ReturnType<typeof createServer> | undefined;
    try {
        const page = await pool.openPage(client, "agent");
        const firstUrl = socks.url!;
        const firstPort = Number(firstUrl.split(":").pop());
        // Drop ssh, wait for the OS to release its socket, then occupy the old port before SocksForward retries.
        expect(fake.dropSocks()).toBe(true);
        await until("old socks process to exit", () => !socks.running);
        await until("blocker to take old port", async () => {
            const s = createServer();
            const ok = await new Promise<boolean>((resolve) => {
                s.once("error", () => resolve(false));
                s.listen(firstPort, "127.0.0.1", () => resolve(true));
            });
            if (ok) {
                blocker = s;
                return true;
            }
            s.close();
            return false;
        });
        await until("proxy to rebind to a new port", () => proxyUpdates.length > 0 && socks.running);
        expect(proxyUpdates[0]).toMatch(/^socks5:\/\/127\.0\.0\.1:\d+$/);
        expect(proxyUpdates[0]).not.toBe(firstUrl);
        await pool.closePage(page);
    } finally {
        blocker?.close();
        await pool.dispose();
        socks.stop();
    }
});

test("Case F & K: in-flight browser call when Mac leaves names last address; expired guest session tells agent no page is open", async () => {
    const { Engine } = await import("../src/server/engine");
    const engine = new Engine({ away: true });
    const sent: any[] = [];
    const lender = { subs: new Set<string>(), send: (e: any) => void sent.push(e) };
    engine.clients.add(lender as never);
    try {
        await engine.handle(lender as never, "offers.set", { kinds: ["browser"], mode: "default" });
        const rt = { id: "s-drop", title: "t", firstPrompt: () => undefined, ws: { cwd: "/srv/app" }, toolState: { lentBrowser: { active: true, lastUrl: "http://localhost:8080/app" } } } as never;
        const pending = engine.lending.borrow(rt, "BrowserAct", { action: "click", ref: "e1" }, new AbortController().signal, "default");
        expect(sent.map((e) => e.type)).toEqual(["offers.call"]);
        engine.dropClient(lender as never);
        const res = await pending;
        expect(res.isError).toBe(true);
        expect(res.content).toContain("http://localhost:8080/app");
        expect(res.content).toContain("browser on your Mac is gone");
    } finally {
        await engine.stop();
    }

    // Case K: on the Mac, a fresh/recreated guest session with 0 tabs refuses BrowserSnapshot with a clear message.
    const app = fakeDesktopApp();
    activeHost = app.host;
    (mine.engine as any).lending.lentAt.clear();
    const res = await (mine.engine as any).lending.lend("box", { tool: "BrowserSnapshot", input: {}, session: { id: "idle-expired-session", title: "idle" } }, new AbortController().signal);
    expect(res.isError).toBe(true);
    expect(res.text).toContain("No page is open in the browser on your Mac");
});

test("Case G: offers.moveBrowser reopens tabs with same addresses and active tab on the Mac, and refuses file:-only moves", async () => {
    // Without DesktopHost attached, refused cleanly.
    await expect(here.call("offers.moveBrowser", { name: "box", sessionId: "move-s1", urls: ["http://localhost:3000/a"], active: 0 })).rejects.toThrow("isn't available to lend");

    const app = fakeDesktopApp();
    activeHost = app.host;
    // All file: URLs refused without opening tabs.
    await expect(here.call("offers.moveBrowser", { name: "box", sessionId: "move-s1", urls: ["file:///srv/app/index.html"], active: 0 })).rejects.toThrow("Files on the server can't be opened");

    // One that can't open here refuses them all: the caller closes each tab where it was, and that one would be lost.
    await expect(here.call("offers.moveBrowser", { name: "box", sessionId: "move-s3", urls: ["http://localhost:3000/a", "file:///srv/app/index.html"], active: 0 })).rejects.toThrow("Files on the server can't be opened");
    expect(((await here.call("offers.session", { name: "box", sessionId: "move-s3" })) as LentSession).browserState?.tabs).toEqual([]);
    // One that's opened but doesn't load (unreachable, a certificate refused here): none moves, and those opened close.
    await expect(here.call("offers.moveBrowser", { name: "box", sessionId: "move-s4", urls: ["http://localhost:3000/a", "https://unreachable.invalid/"], active: 0 })).rejects.toThrow("doesn't resolve");
    expect(((await here.call("offers.session", { name: "box", sessionId: "move-s4" })) as LentSession).browserState?.tabs).toEqual([]);

    const moved = await here.call("offers.moveBrowser", {
        name: "box",
        sessionId: "move-s2",
        title: "Moved session",
        urls: ["http://localhost:3000/one", "https://example.com/two", "http://localhost:3000/three"],
        active: 1,
    });
    expect(typeof moved.id).toBe("string");
    expect(moved.state.tabs.map((t: any) => t.url)).toEqual(["http://localhost:3000/one", "https://example.com/two", "http://localhost:3000/three"]);
    const activeTab = moved.state.tabs.find((t: any) => t.id === moved.state.active);
    expect(activeTab?.url).toBe("https://example.com/two");
});

test("Case J & L: server reports onMac: true to other viewers while Mac has tabs open, clears on disconnect; browser.lend is user-settings only", async () => {
    const { Engine } = await import("../src/server/engine");
    const { loadSettings, browserSettings } = await import("../src/config/settings");
    const engine = new Engine({ away: true });
    const events: any[] = [];
    const lender = { subs: new Set<string>(), send: () => {} };
    const viewer = { subs: new Set<string>(), send: (e: any) => void events.push(e) };
    engine.clients.add(lender as never);
    engine.clients.add(viewer as never);
    try {
        const created = (await engine.handle(viewer as never, "session.create", { cwd: tempDir("cavvy-onmac-") })) as any;
        const sid = created.state.id as string;
        viewer.subs.add(sid);
        await engine.handle(lender as never, "offers.set", { kinds: ["browser"], mode: "default" });
        await engine.handle(lender as never, "offers.browsing", { sessionId: sid, open: true });
        expect(((await engine.handle(viewer as never, "browser.state", { id: sid })) as any).onMac).toBe(true);
        expect(events.some((e) => e.type === "browser.state" && e.sessionId === sid && e.state.onMac === true)).toBe(true);
        // A page the user opened there (no call of the agent's went to the Mac) is the session's all the same.
        const toolState = (engine as any).runtimes.get(sid).toolState;
        expect(toolState.lentBrowser).toMatchObject({ active: true });
        expect(toolState.lentBrowser.lastUrl).toBeUndefined();
        // When lender leaves, onMac clears and viewer is notified.
        engine.dropClient(lender as never);
        expect(((await engine.handle(viewer as never, "browser.state", { id: sid })) as any).onMac).toBeUndefined();
        // And the agent's next call is told its page is gone, not handed a blank one.
        const told = await BROWSER_TOOLS.find((t) => t.name === "BrowserSnapshot")!.run({}, { state: toolState, settings: {}, signal: new AbortController().signal, lentAs: "default" } as any);
        expect(told).toEqual({ content: macBrowserGoneMessage(), isError: true });
        // A session that isn't open on the server when that Mac leaves is told when it's next opened.
        const again = { subs: new Set<string>(), send: () => {} };
        engine.clients.add(again as never);
        await engine.handle(again as never, "offers.set", { kinds: ["browser"], mode: "default" });
        await engine.handle(again as never, "offers.browsing", { sessionId: "not-open-1", open: true });
        engine.dropClient(again as never);
        expect([engine.browsers.takeMacBrowserLost("not-open-1"), engine.browsers.takeMacBrowserLost("not-open-1")]).toEqual([true, false]);
    } finally {
        await engine.stop();
    }

    // Case L: browser.lend defaults to true, can be turned off in user settings, and a project cannot override it.
    const proj = tempDir("cavvy-lend-settings-");
    mkdirSync(join(proj, ".cavvy"), { recursive: true });
    writeFileSync(join(proj, ".cavvy", "settings.json"), JSON.stringify({ browser: { lend: false } }));
    expect(browserSettings(loadSettings(proj, { trusted: true })).lend).toBe(true);
    const userFile = join(iso.home, "settings.json");
    const was = readFileSync(userFile, "utf8");
    writeFileSync(userFile, JSON.stringify({ ...JSON.parse(was), browser: { lend: false } }));
    try {
        expect(browserSettings(loadSettings(proj, { trusted: true })).lend).toBe(false);
    } finally {
        writeFileSync(userFile, was);
    }
});

test("a server removed closes the sessions its sessions were lent the browser through; after Undo the next call starts afresh", async () => {
    const app = fakeDesktopApp();
    activeHost = app.host;
    const engine = mine.engine as any;
    engine.lending.lentAt.clear();
    const call = () => engine.lending.lend("box", { tool: "BrowserNavigate", input: { url: "http://localhost:4321/" }, session: { id: "removed-s1", title: "removed" } }, new AbortController().signal);
    await call();
    const before = await engine.lending.guests.get("box\0removed-s1");
    expect(before).toBeDefined();
    // An agent's removal whose teardown fails first: the server stays, and so do its sessions here.
    const { getServer, saveServer } = await import("../src/servers/store");
    const entry = getServer("box")!;
    saveServer({ ...entry, cloud: { provider: "Nowhere", teardown: [["echo", "hi"]] } });
    await expect(engine.machines.serverSetup().remove("box", { signal: new AbortController().signal, progress() {}, signIn: async () => false })).rejects.toThrow("Nothing was deleted");
    expect(engine.lending.guests.get("box\0removed-s1")).toBeDefined();
    expect(engine.runtimes.has(before.id)).toBe(true);
    saveServer(entry);
    app.slow.closeMs = 500;
    await here.call("servers.remove", { name: "box" });
    expect(engine.lending.guests.has("box\0removed-s1")).toBe(false);
    // Calls still coming from it (its connection finishing up) are refused, and make no session.
    const late = await engine.lending.lend("box", { tool: "BrowserNavigate", input: { url: "http://localhost:4321/" }, session: { id: "removed-s2", title: "late" } }, new AbortController().signal);
    expect(late.isError).toBe(true);
    expect(late.text).toContain("removed");
    expect(engine.lending.guests.has("box\0removed-s2")).toBe(false);
    // Put back before the old session has finished closing: the next call gets a new one, and its page loads.
    const opened = app.opened.length;
    await here.call("servers.restore", { name: "box" });
    engine.lending.lentAt.clear();
    const again = await call();
    expect(again.isError).toBeFalsy();
    const after = await engine.lending.guests.get("box\0removed-s1");
    expect(after).toBeDefined();
    expect(after.id).not.toBe(before.id);
    // Through a forward of its own, with the same profile as before.
    const now = app.opened.slice(opened);
    expect(now).toHaveLength(1);
    expect(now[0]!.open.profile).toBe(app.opened.find((o) => o.open.profile?.startsWith("server:box:"))!.open.profile);
    await until("the old session to close", () => !engine.runtimes.has(before.id));
    app.slow.closeMs = 0;
});
