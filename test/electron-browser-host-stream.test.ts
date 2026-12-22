// A page streamed from the desktop app's browser (desktop-electron/src/browser-host.ts) that paints no background gets
// its canvas's colour as one: it's see-through there, which a JPEG shows as black. Electron itself is stood in for.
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
    /** The canvas of a page with no background of its own; "" for one with. */
    bare = "";
    /** The styles in it. */
    styles = new Map<string, string>();
    n = 0;
    executeJavaScriptInIsolatedWorld = async () => this.bare;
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

test("a streamed page with no background gets its canvas's colour, on each page it goes to, until the stream ends", async () => {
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
    const goes = async (bare: string) => {
        page.bare = bare;
        page.styles.clear();
        page.emit("did-navigate");
        page.emit("dom-ready");
        await Bun.sleep(1);
        return [...page.styles.values()];
    };
    const stream = async (method: string) => {
        page.debugger.sent = [];
        await host.command(channel, { id: 2, method, params: {}, sessionId });
        return page.debugger.sent;
    };
    const white = ":where(html) { background-color: rgb(255, 255, 255); }";

    // Nobody watches: the page is left as it is.
    expect(await goes("rgb(255, 255, 255)")).toEqual([]);
    // There before the first picture.
    expect(await stream("Page.startScreencast")).toEqual(["css", "Page.startScreencast"]);
    expect([...page.styles.values()]).toEqual([white]);
    expect(await goes("rgb(18, 18, 18)")).toEqual([":where(html) { background-color: rgb(18, 18, 18); }"]);
    // It has its own.
    expect(await goes("")).toEqual([]);
    expect(await goes("rgb(255, 255, 255)")).toEqual([white]);
    await stream("Page.stopScreencast");
    expect([...page.styles.values()]).toEqual([]);
    expect(await goes("rgb(255, 255, 255)")).toEqual([]);

    // Held by a dialog, it answers nothing: the stream starts all the same.
    page.executeJavaScriptInIsolatedWorld = () => new Promise(() => {});
    expect(await stream("Page.startScreencast")).toEqual(["Page.startScreencast"]);
});
