// A page streamed from the desktop app's browser (desktop-electron/src/browser-host.ts) is given the canvas a browser
// would: it's see-through where it paints nothing, which a JPEG shows as black. Electron itself is stood in for.
import { afterEach, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";

mock.module("electron", () => ({
    BrowserWindow: class {},
    nativeTheme: { shouldUseDarkColors: false },
    screen: {},
    app: { getAppMetrics: () => [], userAgentFallback: "Chrome/140", getName: () => "Cavvy" },
    session: { fromPartition: () => ({ setUserAgent() {}, getUserAgent: () => "Chrome/140", on() {}, setPermissionRequestHandler() {} }) },
}));
const { BrowserHost } = await import("../desktop-electron/src/browser-host");

class Debugger extends EventEmitter {
    attach() {}
    detach() {}
    isAttached = () => true;
    sent: string[] = [];
    async sendCommand(method: string) {
        this.sent.push(method);
        return method === "Target.getTargetInfo" ? { targetInfo: { targetId: "T1" } } : {};
    }
}
class Page extends EventEmitter {
    readonly debugger = new Debugger();
    canvas = "";
    /** The styles in it. */
    styles = new Map<string, string>();
    n = 0;
    executeJavaScriptInIsolatedWorld = async () => this.canvas;
    insertCSS = async (css: string) => (this.styles.set(`k${++this.n}`, css), this.debugger.sent.push("css"), `k${this.n}`);
    removeInsertedCSS = async (key: string) => void this.styles.delete(key);
    isLoading = () => false;
    isDestroyed = () => false;
    isCurrentlyAudible = () => false;
    getOSProcessId = () => 1;
    getTitle = () => "";
    getURL = () => "";
    setWindowOpenHandler() {}
}

let host: any;
afterEach(() => host?.close());

test("a streamed page is given its canvas, on each page it goes to, until the stream ends", async () => {
    const gui = new EventEmitter();
    const page = new Page();
    const win = {
        webContents: {
            isDestroyed: () => false,
            send: (_channel: string, msg: { type: string; key: string; partition: string }) => {
                if (msg.type !== "create") return;
                gui.emit("will-attach-webview", { preventDefault() {} }, {}, { src: `about:blank#${msg.key}`, partition: msg.partition });
                gui.emit("did-attach-webview", {}, page);
            },
        },
    };
    host = new BrowserHost(() => win as any) as any;
    host.watch(gui);
    host.receive(JSON.stringify({ channel: "c", open: { profile: "p" } }));
    const channel = host.channels.get("c");
    await host.command(channel, { id: 1, method: "Target.createTarget", params: { url: "about:blank" } });
    const [sessionId] = host.tabsBySid.keys();
    const kinds = () => [...page.styles.values()].map((css) => (css.includes("rgb(18, 18, 18); mix-blend-mode: lighten") ? "dark" : css.includes("rgb(255, 255, 255); mix-blend-mode: darken") ? "white" : css));
    const goes = async (canvas: string) => {
        page.canvas = canvas;
        page.styles.clear();
        page.emit("did-navigate");
        page.emit("dom-ready");
        await Bun.sleep(1);
        return kinds();
    };
    const stream = async (method: string) => {
        page.debugger.sent = [];
        await host.command(channel, { id: 2, method, params: {}, sessionId });
        return page.debugger.sent;
    };
    const [white, dark] = ["rgb(255, 255, 255)", "rgb(18, 18, 18)"];

    // Nobody watches: the page is left as it is.
    expect(await goes(white)).toEqual([]);
    // There before the first picture.
    expect(await stream("Page.startScreencast")).toEqual(["css", "Page.startScreencast"]);
    expect(kinds()).toEqual(["white"]);
    expect(await goes(dark)).toEqual(["dark"]);
    expect(await goes(dark)).toEqual(["dark"]);
    // One with a background of its own covers it.
    expect(await goes("rgb(0, 0, 128)")).toEqual(["white"]);
    await stream("Page.stopScreencast");
    expect(kinds()).toEqual([]);
    expect(await goes(white)).toEqual([]);

    // It asks for another at the size it's streamed at.
    page.canvas = dark;
    await stream("Page.startScreencast");
    await Bun.sleep(1);
    expect(kinds()).toEqual(["dark"]);
    await stream("Page.stopScreencast");
    page.canvas = white;

    // Given to a page just as it came in: it's still taken away again.
    await stream("Page.startScreencast");
    page.emit("did-navigate");
    await stream("Page.stopScreencast");
    expect(kinds()).toEqual([]);

    // Held by a dialog, it answers nothing: the stream starts all the same.
    page.insertCSS = () => new Promise(() => {});
    expect(await stream("Page.startScreencast")).toEqual(["Page.startScreencast"]);
});

test("it takes the size it's streamed at while the window doesn't show it, and the agent's again after", async () => {
    const gui = new EventEmitter();
    const page = new Page();
    const asked: unknown[] = [];
    let lays = true;
    let content = [1200, 900];
    const win = {
        getContentSize: () => content,
        webContents: {
            getZoomFactor: () => 1.5,
            isDestroyed: () => false,
            send: (_channel: string, msg: { type: string; key: string; partition: string; size?: { width: number; height: number } }) => {
                if (msg.type === "size") {
                    asked.push(msg.size);
                    if (lays) setTimeout(() => host.sized(msg.key, { ...(msg.size ?? { width: 1280, height: 800 }), scale: 2 }), 5);
                }
                if (msg.type !== "create") return;
                gui.emit("will-attach-webview", { preventDefault() {} }, {}, { src: `about:blank#${msg.key}`, partition: msg.partition });
                gui.emit("did-attach-webview", {}, page);
            },
        },
    };
    host = new BrowserHost(() => win as any) as any;
    host.watch(gui);
    host.receive(JSON.stringify({ channel: "c", open: { profile: "p" } }));
    const channel = host.channels.get("c");
    await host.command(channel, { id: 1, method: "Target.createTarget", params: { url: "about:blank" } });
    const [sessionId] = host.tabsBySid.keys();
    const [key] = host.tabsByKey.keys();
    const heard: string[] = [];
    host.event = (_channel: unknown, method: string, p: { width: number }) => heard.push(`${method} ${p.width}`);
    host.answer = () => heard.push("answered");
    const size = (params: object) => host.command(channel, { id: 2, method: "Cavvy.setSize", params, sessionId });

    // Answered once the page has it, so the stream starts at that size.
    await size({ width: 402, height: 664 });
    expect(heard.splice(0)).toEqual(["Cavvy.viewSize 402", "answered"]);
    await size({});
    expect(asked).toEqual([{ width: 402, height: 664 }, undefined]);

    // The window shows it: it isn't waited for.
    await Bun.sleep(10);
    lays = false;
    host.shown([key]);
    heard.length = 0;
    const from = performance.now();
    await size({ width: 402, height: 664 });
    // What it has is said again.
    expect(heard).toEqual(["Cavvy.viewSize 1280", "answered"]);
    expect(performance.now() - from).toBeLessThan(200);

    // No larger than the window can draw, and by its size as that changes.
    lays = true;
    host.shown([]);
    asked.length = 0;
    await size({ width: 1100, height: 2000 });
    expect(asked).toEqual([{ width: 1040, height: 780 }]);
    content = [900, 900];
    host.windowSized();
    expect(asked[1]).toEqual({ width: 780, height: 780 });
    await size({});
    host.windowSized();
    expect(asked.slice(2)).toEqual([undefined]);
});

test("a size it's given while it's being made is known: a stream at that size starts at once, with the page told", async () => {
    const gui = new EventEmitter();
    const page = new Page();
    const win = {
        getContentSize: () => [1200, 900],
        webContents: {
            getZoomFactor: () => 1.5,
            isDestroyed: () => false,
            send: (_channel: string, msg: { type: string; key: string; partition: string }) => {
                if (msg.type !== "create") return;
                gui.emit("will-attach-webview", { preventDefault() {} }, {}, { src: `about:blank#${msg.key}`, partition: msg.partition });
                // Said once, before the tab is one.
                host.sized(msg.key, { width: 1040, height: 780, scale: 2 });
                gui.emit("did-attach-webview", {}, page);
            },
        },
    };
    host = new BrowserHost(() => win as any) as any;
    host.watch(gui);
    host.receive(JSON.stringify({ channel: "c", open: { profile: "p" } }));
    const channel = host.channels.get("c");
    await host.command(channel, { id: 1, method: "Target.createTarget", params: { url: "about:blank" } });
    const [sessionId] = host.tabsBySid.keys();
    const heard: string[] = [];
    host.event = (_channel: unknown, method: string, p: { width: number }) => heard.push(`${method} ${p.width}`);
    host.answer = () => heard.push("answered");
    const from = performance.now();
    await host.command(channel, { id: 2, method: "Cavvy.setSize", params: { width: 1100, height: 2000 }, sessionId });
    expect(heard).toEqual(["Cavvy.viewSize 1040", "answered"]);
    expect(performance.now() - from).toBeLessThan(200);
});
