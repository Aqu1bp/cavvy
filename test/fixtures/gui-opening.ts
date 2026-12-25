import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Socket } from "../helpers/gui-socket";
import { all, component, node, renderer, text, noSplit, singlePane, noTerminal } from "../helpers/gui-render";
import { boundary } from "../helpers/render-boundary";
import { columnSteps, COLUMN_NARROW, COLUMN_SHORT } from "../../gui/src/lib/layout";

Object.assign(globalThis, {
    window: new EventTarget(),
    document: Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", documentElement: { dataset: {}, style: { setProperty() {} } } }),
    sessionStorage: { getItem() { return null; }, setItem() {} },
    location: { hash: "", search: "", pathname: "/" },
});
let answerImmediately = false;
const requests: { id: string; answer: (error?: string) => void }[] = [];
class ServerSocket extends Socket {
    send(raw: string) {
        super.send(raw);
        const { id, method, params } = JSON.parse(raw);
        if (method !== "session.open") {
            const result = method === "hello" ? {} : method === "settings.get" ? {} : method === "sessions.lists" ? { sessions: [], archived: [], seq: 0 } : [];
            queueMicrotask(() => this.message({ id, result }));
            return;
        }
        requests.push({ id: params.id, answer: (error) => queueMicrotask(() => this.message(error
            ? { id, error: { code: "in_use", message: error } }
            : { id, result: { seq: 0, state: { id: params.id, cwd: "/" + params.id, busy: false, interactions: [] }, turns: [], agents: [] } })) });
        if (answerImmediately) requests.at(-1)!.answer();
    }
}
globalThis.WebSocket = ServerSocket as unknown as typeof WebSocket;
const settle = () => new Promise<void>((r) => setImmediate(r));
const { app, setApp, rpc } = await import("../../gui/src/state/app");
const opening = () => app.opening;
const { activate, restoreActiveSession } = await import("../../gui/src/state/navigation");
const { handleFor } = await import("../../gui/src/state/handles");
const { start } = await import("../../gui/src/state/events");
const { toasts } = await import("../../gui/src/state/toasts");
Object.assign(rpc, { credentials: async () => ({ url: "ws://test", token: "test" }) });
start();
await settle();
Socket.instances.at(-1)!.open();
await settle();
await settle();
const source = readFileSync(new URL("../../gui/src/App.tsx", import.meta.url), "utf8");
// Every component App renders, except Solid's control flow and the boundary under test, is a stub.
const builtins = new Set(["Show", "For", "Index", "Switch", "Match", "Dynamic", "Portal", "ErrorBoundary", "Suspense", "RenderBoundary"]);
const widgets = [...new Set([...source.matchAll(/<([A-Z][A-Za-z0-9]*)[\s/>]/g)].map((m) => m[1]!))].filter((tag) => !builtins.has(tag));
/** How many times the stage's panes were made: made again, what they held (the session left, kept) is gone. */
let panesMade = 0;
const App = component(source.slice(source.indexOf("export function App")), "App", {
    ...noTerminal,
    app, activate, handleFor, restoreActiveSession, RenderBoundary: boundary(), prefs: { sidebar: true, panel: true }, isTauri: false, isDesktop: false, isElectron: false, machine: undefined, connNote: () => undefined, serversUi: () => new Promise(() => {}), setEnterSends() {}, actionOf: () => undefined, skipCovered() {},
    gitDialog: () => undefined,
    railDrag: () => undefined, welcome: () => false, railYields: () => false, inspectorDocking: () => false, tracksSliding: () => false, following: () => false, columnSteps, COLUMN_NARROW, COLUMN_SHORT, shellLayout: () => ({ railMode: "dock", railShown: true, sheet: { w: 1100, h: 860 }, column: { w: 1100, h: 860 }, inspector: { open: false, mode: "dock", width: 360, short: false, bottom: 8 }, terminal: { shown: false, height: 0, maximized: false, most: 560 } }), settingsTab: () => undefined, agentFocus: () => undefined, review: () => undefined, mcpOpen: () => undefined, planDialog: () => undefined, commitRequest: () => undefined, rewindOpen: () => false, archiveRequest: () => undefined, folderPickerOpen: () => undefined, viewedImage: () => undefined,
    deletedOpen: () => false,
    attentionCount: () => 0, setAgentFocus() {}, setReview() {}, panelFull: () => false, setPanelFull() {}, onMount() {},
    ...Object.fromEntries(widgets.map((tag) => [tag, () => node(tag)])),
    ...noSplit, Panes: (p: { single?: unknown }) => { panesMade++; return singlePane()(p); },
});
const root = node("root");
const dispose = renderer.render(App, root);
/** The inspector's column (the side panel's): "on" when it takes room beside the conversation. */
const panelColumn = () => all(root).find((n) => /^app /.test(n.props.class ?? ""))?.props["data-insp"];
try {
    const a = activate("a");
    assert.equal(app.activeId, "a", "sidebar selection changes synchronously");
    assert.equal(app.opening?.visible, false);
    assert.ok(!text(root).includes("Opening session"), "no initial loading flash");
    await settle();
    const b = activate("b");
    await settle();
    requests.find((r) => r.id === "b")!.answer();
    await b;
    requests.find((r) => r.id === "a")!.answer();
    await a;
    assert.equal(app.activeId, "b", "older success cannot steal selection");
    assert.equal(app.homeCwd, "/b");
    assert.equal(app.opening, undefined);

    const mounted = all(root).find((n) => n.tag === "SessionView")!;
    mounted.props.shownTurns = 80;
    mounted.props.scrollTop = 1234;
    const same = activate("b");
    assert.equal(app.opening, undefined, "an already loaded selection never enters opening");
    assert.equal(all(root).find((n) => n.tag === "SessionView"), mounted, "same selection preserves the mounted view synchronously");
    await same;
    assert.equal(all(root).find((n) => n.tag === "SessionView"), mounted);
    assert.equal(mounted.props.shownTurns, 80);
    assert.equal(mounted.props.scrollTop, 1234);
    const cached = activate("a");
    assert.equal(app.opening, undefined, "switching to another cached handle also skips opening");
    assert.ok(all(root).some((n) => n.tag === "SessionView"));
    await cached;
    await activate("b");

    // A session not open here yet: until it comes (or "Opening session…" would show), the last one stays, inert,
    // rather than an empty stage for the moment it takes.
    const before = all(root).find((n) => n.tag === "SessionView")!;
    const inert = () => all(root).some((n) => n.props.class === "keep" && n.props.inert);
    const held = activate("held");
    await settle();
    assert.equal(app.activeId, "held", "the sidebar selection still changes at once");
    assert.equal(all(root).find((n) => n.tag === "SessionView"), before, "the last session stays on the stage while the next opens");
    assert.ok(!text(root).includes("Opening session"));
    assert.ok(inert(), "held, it can't be typed into or clicked");
    const made = panesMade;
    requests.find((r) => r.id === "held")!.answer();
    await held;
    assert.notEqual(all(root).find((n) => n.tag === "SessionView"), before, "the session that came takes its place");
    assert.equal(panesMade, made, "the stage isn't let go of and made again as it comes (Opening session… never showed)");
    assert.ok(!inert());
    await activate("b");

    const old = activate("old");
    await settle();
    await activate("b");
    requests.find((r) => r.id === "old")!.answer("stale failure");
    await old;
    assert.equal(app.activeId, "b");
    assert.equal(app.opening, undefined, "older failure cannot replace newer content");
    assert.equal(toasts.length, 0);

    const slow = activate("slow");
    await settle();
    await Bun.sleep(420);
    assert.equal(opening()?.visible, true);
    assert.ok(text(root).includes("Opening session"));
    assert.ok(all(root).some((n) => n.tag === "Sidebar"));
    assert.equal(panelColumn(), "on", "the side panel's column stays open while the session it's for opens");
    requests.find((r) => r.id === "slow")!.answer();
    await settle();
    assert.ok(text(root).includes("Opening session"), "cached handle must not bypass minimum visible time");
    await slow;
    assert.equal(app.opening, undefined);
    assert.ok(all(root).some((n) => n.tag === "SessionView"));

    const failure = activate("failure");
    await settle();
    const secret = "sk-proj-" + "x".repeat(30);
    requests.find((r) => r.id === "failure")!.answer(`bad ${secret}`);
    await failure;
    assert.ok(text(root).includes("Couldn't open this session"));
    assert.ok(!text(root).includes(secret));
    const retry = all(root).find((n) => n.tag === "button" && text(n) === "Retry opening session")!;
    retry.props.onClick();
    assert.equal(opening()?.error, undefined, "retry clears the previous error despite Solid store merging");
    assert.ok(!text(root).includes("Couldn't open this session"));
    await settle();
    requests.at(-1)!.answer();
    await settle();
    assert.equal(app.opening, undefined);
    assert.equal(app.activeId, "failure");

    // Also cover a snapshot adopted just before disconnect, while its spinner is
    // still visible: reconnect reopens that handle and must release the old screen.
    for (const adopted of [false, true]) {
        const id = adopted ? "reconnect-adopted" : "reconnect-pending";
        const reconnecting = activate(id);
        await settle();
        await Bun.sleep(420);
        assert.equal(opening()?.visible, true);
        if (adopted) {
            requests.at(-1)!.answer();
            await settle();
            assert.ok(handleFor(id)?.ready());
            assert.equal(opening()?.visible, true);
        }
        Socket.instances.at(-1)!.close();
        await settle(); // The old success/catch is waiting out the minimum spinner time.
        assert.equal(opening()?.error, undefined);
        answerImmediately = true;
        rpc.reconnectNow(); // Same action as the banner's Reconnect now button.
        await settle();
        Socket.instances.at(-1)!.open();
        await settle();
        await settle();
        assert.equal(requests.filter((r) => r.id === id).length, 2, "bootstrap supersedes the previous connection's opening request");
        await reconnecting;
        await Bun.sleep(420); // Let the superseded request's original deadline pass too.
        assert.equal(app.activeId, id);
        assert.ok(handleFor(id)?.ready());
        assert.equal(app.opening, undefined, "an old result cannot replace restored content");
        assert.ok(all(root).some((n) => n.tag === "SessionView"));
        answerImmediately = false;
    }

    const home = activate("home-race");
    await settle();
    setApp("activeId", undefined); // newSession uses direct navigation too.
    setApp("homeCwd", "/chosen-project");
    requests.at(-1)!.answer();
    await home;
    assert.equal(app.activeId, undefined);
    assert.equal(app.homeCwd, "/chosen-project");
    assert.equal(app.opening, undefined);
    assert.ok(all(root).some((n) => n.tag === "Home"));
    // A chosen project keeps its tools available before the first message.
    assert.equal(panelColumn(), "on");
    assert.ok(all(root).some((n) => n.tag === "ProjectPanel"));
    setApp("homeCwd", undefined);
    assert.equal(panelColumn(), "off", "no empty side panel without a project");
} finally { dispose(); rpc.close(); }
