// A page's workers in the desktop app's browser (desktop-electron/src/browser-host.ts): Chrome holds each as it starts
// until the pool lets it go on the worker's own session (src/browser/page.ts watchWorker), so the host passes on what
// comes from and goes to that session, as it does for frames from other sites. Electron itself is stood in for.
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
    sent: { method: string; sessionId?: string }[] = [];
    attach() {}
    detach() {}
    isAttached = () => true;
    async sendCommand(method: string, _params?: unknown, sessionId?: string) {
        this.sent.push({ method, sessionId });
        return method === "Target.getTargetInfo" ? { targetInfo: { targetId: "T1" } } : {};
    }
}
class Page extends EventEmitter {
    readonly debugger = new Debugger();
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

test("a worker's session, and its worker's, reach the pool and are let go; they end with it", async () => {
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
    const events: { method: string; sessionId: string }[] = [];
    host.event = (_channel: unknown, method: string, _params: unknown, sessionId: string) => events.push({ method, sessionId });
    const says = (method: string, params: object, from = "") => page.debugger.emit("message", {}, method, params, from);
    const resume = async (sessionId: string) => {
        page.debugger.sent = [];
        await host.command(channel, { id: 2, method: "Runtime.runIfWaitingForDebugger", sessionId });
        return page.debugger.sent;
    };

    says("Target.attachedToTarget", { sessionId: "W1", targetInfo: { type: "worker" }, waitingForDebugger: true });
    says("Target.attachedToTarget", { sessionId: "W2", targetInfo: { type: "worker" }, waitingForDebugger: true }, "W1");
    says("Network.responseReceived", { requestId: "R" }, "W2");
    expect(events.map((e) => [e.method, e.sessionId])).toEqual([
        ["Target.attachedToTarget", "desktop-1"],
        ["Target.attachedToTarget", "W1"],
        ["Network.responseReceived", "W2"],
    ]);
    // A shared worker the pool asks how its script loaded (page.ts sharedScript).
    says("Target.attachedToTarget", { sessionId: "S1", targetInfo: { type: "shared_worker" }, waitingForDebugger: false });
    expect(await resume("S1")).toHaveLength(1);
    for (const id of ["W1", "W2"]) expect(await resume(id)).toEqual([{ method: "Runtime.runIfWaitingForDebugger", sessionId: id }]);

    says("Target.detachedFromTarget", { sessionId: "W1" });
    for (const id of ["W1", "W2"]) expect(await resume(id)).toEqual([]);
});
