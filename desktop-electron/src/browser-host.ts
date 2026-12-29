// The agent's browser, hosted by this app: each tab is a <webview> in the GUI's page (gui/src/components/
// BrowserHostLayer.tsx), a real Chromium page in the window. The Browser pane lays the current tab over its page box,
// so the person uses the page itself; the agent drives the same tabs. The server's pool opens a channel per project on /browser-host (src/browser/host.ts) and
// speaks the DevTools protocol on it, as it would to a Chrome it started:
//   - a tab's own commands go to its webContents.debugger, and its events come back tagged with its session;
//   - the few browser-wide ones the pool uses are answered here: making a tab (Target.createTarget), closing and
//     fronting one, the browser's version, and what the pool turns on (auto-attach, discovery, downloads);
//   - Cavvy.viewSize tells a page its real size and scale (it is never emulated), Cavvy.humanInput that the person
//     used it directly (as a click in the streamed pane does: the agent is told, not kept out);
//   - Cavvy.setSize asks for the size a page is streamed at, for a phone: it gets it while the window doesn't show it.
// No DevTools port is opened: only the server, with its token, reaches these pages.
//
// A popup the person opens (a page's sign-in window, say: window.open asking for a window, within moments of their
// click) is a small window of its own, with window.opener, so the page it reports back to gets the answer. Like Chrome's.
// It goes only to web pages, and closes with its tab. One the agent opens is a tab, which it drives as any other.
//
// A tab nobody can see and nobody has used for a while is frozen: its timers, animations and scripts stop (it costs no
// CPU) and it's told to give back what memory it can. One playing sound is only hidden, so it goes on playing without
// being drawn (tab-rest.ts). Any command for it, or a pane showing it, wakes it first, so the agent never finds it
// different. Not one still loading.

import { HOST_PATH, loopbackSocket, socketProtocols, type SocketAddress } from "../../src/server/socket-wire";
import { app, BrowserWindow, nativeTheme, screen, session, type BrowserWindowConstructorOptions, type Input, type KeyboardInputEvent, type Session, type WebContents } from "electron";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEVTOOLS_MIN, LINUX_FRAME, NO_FRAME, devToolsBounds, devToolsTitle } from "./devtools-place";
import type { Rect } from "./window-state";
import { sendToTab, strayKeyEvents, strayTarget, tabbedIn } from "./guest-input";
import { nextRest } from "./tab-rest";
import { problem } from "./problems";
import { frontFor, isFrontCert, type FrontLease } from "./lent-front";

/** Chrome's canvas for a page that asks for a dark colour scheme. */
const DARK_CANVAS = "rgb(18, 18, 18)";
/**
 * The colour a browser paints a page's canvas: its root's background, else its body's, else the canvas of the colour
 * scheme it asks for (Chrome's dark one, or white). Read in a world of its own, so the page neither sees nor changes it.
 */
const CANVAS_JS = `(() => {
    const seen = (c) => c && c !== "transparent" && !/^rgba\\(.*,\\s*0\\)$/.test(c);
    const root = getComputedStyle(document.documentElement);
    if (seen(root.backgroundColor)) return root.backgroundColor;
    const body = document.body && getComputedStyle(document.body).backgroundColor;
    if (seen(body)) return body;
    const asks = (root.colorScheme + " " + (document.querySelector('meta[name="color-scheme"]')?.content ?? "")).toLowerCase();
    const dark = asks.includes("dark") && (!asks.includes("light") || matchMedia("(prefers-color-scheme: dark)").matches);
    return dark ? "${DARK_CANVAS}" : "rgb(255, 255, 255)";
})()`;
/**
 * A streamed page's canvas, behind everything in it: a page here is see-through where it paints nothing (the window
 * paints its colour behind it), which a JPEG shows as black. Blended so that it shows only there, whatever background
 * the page has or is given later: white darkens nothing over it, and Chrome's dark lightens nothing but near-black.
 * On the head, which isn't otherwise drawn and pages don't style.
 */
const underCss = (dark: boolean) =>
    `:where(head) { display: block; position: fixed; inset: 0; z-index: -2147483648; pointer-events: none; ${dark ? `background: ${DARK_CANVAS}; mix-blend-mode: lighten` : "background: rgb(255, 255, 255); mix-blend-mode: darken"}; }`;
/** The world CANVAS_JS runs in: not the page's (0), nor Electron's own (999). */
const CANVAS_WORLD = 1001;
/** The most a stream waits for its page's canvas (`under`). */
const UNDER_WAIT_MS = 500;
/** Chromium draws a webview no larger than this much of the window: asked for more, its picture is cut short. */
const DRAWN = 1.3;
/** The most a page's new size is waited for (Cavvy.setSize). */
const SIZE_WAIT_MS = 500;
/** The most `painted` waits for a page to draw at a new size. */
const PAINT_WAIT_MS = 2000;

/** A size a page is laid out at, and its screen's scale. */
type PageSize = { width: number; height: number; scale: number };

interface Tab {
    targetId: string;
    sid: string;
    /** The GUI's name for its webview. */
    key: string;
    wc: WebContents;
    channel: Channel;
    openerId?: string;
    /** Where it goes once the server has set it up (a page a tab opened). */
    pendingUrl?: string;
    /** Input commands from the agent in flight: input the view sees meanwhile is theirs, not the person's. */
    agentInputs: number;
    closed: boolean;
    /** When the agent, the person or a pane last used it (ms since the epoch). */
    usedAt: number;
    /** When the person last used it directly (ms since the epoch): a popup it opens soon after is theirs. */
    personAt: number;
    /** When the agent last acted in it (its input, its scripts): a popup after that is the agent's, a tab. */
    agentAt: number;
    /** The looks still to come at whether its page holds the window's keyboard (watchHeld). */
    heldChecks?: ReturnType<typeof setTimeout>[];
    /** When its page was last found holding the keyboard for the agent, not the person (ms since the epoch). */
    heldAt?: number;
    /** The person put the keyboard in its page themselves (a press in it), and the page has held it since. */
    theirs?: boolean;
    /** Which of the person's presses (or Tabs) made it theirs: browserBack names the last one the GUI had heard of. */
    theirsSeq?: number;
    /**
     * The keyboard was last found in a frame of its page, not the page itself: looked at after the person's keys and
     * presses there, as Tab takes it into the page, and as the agent acts on another page (frameNow). Given back to the
     * page, the keyboard lands on the page itself, so it isn't.
     */
    framed?: boolean;
    /** Key and text commands from the agent in flight: a key the page sees meanwhile is the agent's. */
    agentKeys?: number;
    /** The person's keys that reached its page while it had the keyboard for the agent, kept for the window (strayKey). */
    stray?: KeyboardInputEvent[];
    strayTimer?: ReturnType<typeof setTimeout>;
    /** The popup windows it opened for the person, and the ones those opened. */
    popups: Set<BrowserWindow>;
    /** The sessions of its frames from other sites and of its workers, each with the session it's in (undefined: the page). */
    children: Map<string, string | undefined>;
    frozen: boolean;
    /** The size the GUI last laid it out at (`sized`), and what waits for the next. */
    size?: PageSize;
    resized?: () => void;
    /** The size it's to be streamed at (Cavvy.setSize). */
    asked?: { width: number; height: number };
    /** The colour of its page's canvas (CANVAS_JS), once read. */
    canvas?: string;
    /** Its page goes out as pictures (Page.startScreencast), to a phone. */
    streamed?: boolean;
    /** The canvas a streamed page was given (`under`): the style, and its key. */
    underlay?: { css: string; key: string };
    /** Reads `canvas` again: its page may ask for another at another size. */
    readCanvas?: () => void;
    /** The changes to that so far, one at a time. */
    laying?: Promise<void>;
    /** Not drawn (frozen, or playing sound and only hidden): the GUI hides its webview. */
    hidden: boolean;
    /** Chromium refused to freeze it once: it isn't tried again. */
    unfreezable?: boolean;
}

interface Channel {
    id: string;
    partition: string;
    session: Session;
    /** SOCKS5 proxy on 127.0.0.1 for a lent server browser (set on the session before any load). */
    proxy?: string;
    /** The HTTP/2 proxy its plain http goes through to that SOCKS forward, while the channel is open (lent-front.ts). */
    front?: FrontLease;
    closed?: boolean;
    /** Refuse file: URLs in this channel (lent server browsers must never read Mac files). */
    noFiles?: boolean;
    /** Resolves once proxy setup has finished; every command awaits it before opening or loading a tab. */
    ready: Promise<void>;
    tabs: Map<string, Tab>;
    /** When the server was last told it's in use (Cavvy.inUse). */
    inUseAt: number;
}

/** Strict format for a lent browser's local SOCKS5 proxy. */
const SOCKS5_LOOPBACK = /^socks5:\/\/127\.0\.0\.1:\d+$/;

/** Webviews the GUI is making: will-attach-webview names them (by src), did-attach-webview hands over their page. */
const WEBVIEW_SRC = /^about:blank#(tab-\d+)$/;
const PERSON_INPUT = new Set(["mouseDown", "keyDown", "mouseWheel"]);
/**
 * A press or a focus() in a page takes the window's keyboard to it, and on macOS nothing in the window shows it. So
 * after each thing the agent does to a page (as it goes to the page, and again once the page has answered), whether
 * the page holds the keyboard is looked at now and this long after: what the page does with it can reach the window
 * late, and taking the keyboard back takes the GUI two steps (gui/src/lib/page-focus.ts).
 */
const HELD_CHECKS_MS = [0, 40, 80, 160, 320];
/**
 * For this long after the agent last acted on a page the person hasn't pressed in, a key that reaches the page is the
 * person's, typed where they were in the window while the page had the keyboard for the agent: it goes to the window.
 */
const STRAY_KEY_MS = 1000;
/** Such keys wait for the window to have the keyboard again, looked at this often, and no longer than this. */
const STRAY_LOOK_MS = 4;
const STRAY_WAIT_MS = 1000;
/** After a key or a press of the person's in a page, it's looked at again this long after for a frame having the keys. */
const FRAME_CHECKS_MS = [30, 120];
/**
 * This long after a press of the person's in a page, the page is looked at for holding the keyboard. A page navigated
 * while their focus was in a frame of it, and the window's elsewhere, takes none on a press: no frame of it has the
 * keyboard, and their keys go nowhere. The window focusing the page's element again gives it back (seen on macOS,
 * Electron 45), and the field they pressed in keeps its focus (gui/src/lib/page-focus.ts).
 */
const PRESS_LOOK_MS = 100;
/** After Tab, each page is looked at this long after for having been given the keyboard (tabKey). */
const TAB_IN_CHECKS_MS = [30, 120];
/** Tab isn't what gave a page the keyboard this soon after the agent acted on it, or it last had the keyboard for the agent. */
const TAB_IN_QUIET_MS = 500;
/** A tab unseen and unused this long sleeps (checks may shorten it with CAVVY_ELECTRON_FREEZE_MS). */
const FREEZE_AFTER_MS = Number(process.env.CAVVY_ELECTRON_FREEZE_MS ?? 30_000);
/** How often, at most, the server hears that a project's browser is in use here (Cavvy.inUse), so it isn't closed as
 *  idle: well within the ten minutes it waits. */
const IN_USE_EVERY_MS = 60_000;
/** How long Chromium takes to take in a webview's visibility changing (a frame or two, with room). */
const VISIBILITY_MS = 100;
/** A popup opened this soon after the person used the page is theirs (a window); later, or by the agent, a tab. */
const PERSON_POPUP_MS = 5000;
/** Where a popup window may go: web pages, and the blank page a script fills in. */
const popupUrl = (url: string) => /^https?:\/\//i.test(url) || url === "about:blank";
/** A popup window: the page's own size (window.open's features), locked down as the tabs are. */
const POPUP: BrowserWindowConstructorOptions = {
    autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true, webSecurity: true, spellcheck: false },
};

/** The longest a DevTools window waits to be shown for DevTools to have loaded in it. */
const DEVTOOLS_SHOW_MS = 1500;

/** Ctrl+F, or ⌘F on a Mac, alone. */
/** F5, or Ctrl+R (⌘R; with Shift too): a browser's reload. */
const reloadKey = (input: Input) => input.type === "keyDown" && !input.alt && ((input.key === "F5" && !input.control && !input.meta) || (input.key.toLowerCase() === "r" && (process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta)));
const findKey = (input: Input) => input.type === "keyDown" && input.key.toLowerCase() === "f" && (process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta) && !input.alt && !input.shift;

export class BrowserHost {
    private ws?: WebSocket;
    private channels = new Map<string, Channel>();
    private configuredSessions = new WeakSet<Session>();
    private noFilesSessions = new WeakSet<Session>();
    private lentSessions = new WeakSet<Session>();
    private tabsBySid = new Map<string, Tab>();
    /** A tab's frames from other sites and its workers, by their sessions. */
    private childOf = new Map<string, Tab>();
    private tabsById = new Map<string, Tab>();
    private tabsByKey = new Map<string, Tab>();
    private seq = 0;
    /** Counts the times a page became the person's (theirs). */
    private personSeq = 0;
    private attaching: string[] = [];
    /** Tabs being made, by key, each with the size the GUI laid it out at meanwhile: it says each size once. */
    private making = new Map<string, PageSize | undefined>();
    private attachWaiters = new Map<string, { partition: string; resolve: (wc: WebContents) => void }>();
    private closing = false;
    /** Each tab's DevTools window, by the GUI's key for the tab. */
    private devToolsWindows = new Map<string, BrowserWindow>();
    /** The tabs a pane or the floating view shows (by the GUI's keys): never frozen. */
    private onScreen = new Set<string>();
    readonly stats = { frozen: 0, woken: 0, refused: 0, resleeps: 0, hideSent: 0, showSent: 0, hiddenPlaying: 0, lastShown: [] as string[] };

    constructor(private window: () => BrowserWindow | undefined) {
        setInterval(() => this.freezeIdle(), 5000).unref();
    }

    /** The server is up: be its browser (again, after a restart). */
    connect(info: SocketAddress) {
        this.dropAll();
        this.ws?.close();
        const ws = new WebSocket(loopbackSocket(info.port, HOST_PATH), socketProtocols(info.token));
        this.ws = ws;
        ws.onopen = () => console.error("[cavvy] browser host connected");
        ws.onmessage = (e) => this.receive(String(e.data));
        ws.onclose = () => {
            if (this.ws === ws) this.ws = undefined;
            this.dropAll();
        };
    }

    close() {
        this.closing = true;
        this.dropAll();
        this.ws?.close();
    }

    /** The window closed: its views went with it. */
    windowGone() {
        this.dropAll();
    }

    // -----------------------------------------------------------------------
    // The GUI's webviews

    /** The GUI's page: only webviews for our tabs, locked down (no preload, no Node), each with a page process of its own. */
    watch(gui: WebContents) {
        gui.on("before-input-event", (_e, input) => this.tabKey(input));
        gui.on("will-attach-webview", (e, prefs, params) => {
            const key = WEBVIEW_SRC.exec(params.src ?? "")?.[1];
            const partition = params.partition ?? "";
            const waiter = key ? this.attachWaiters.get(key) : undefined;
            if (!key || !waiter || waiter.partition !== partition) {
                e.preventDefault();
                return;
            }
            delete prefs.preload;
            prefs.nodeIntegration = false;
            prefs.nodeIntegrationInSubFrames = false;
            prefs.contextIsolation = true;
            prefs.sandbox = true;
            prefs.webSecurity = true;
            prefs.backgroundThrottling = false;
            prefs.spellcheck = false;
            this.attaching.push(key);
        });
        gui.on("did-attach-webview", (_e, wc) => {
            const key = this.attaching.shift();
            const waiter = key ? this.attachWaiters.get(key) : undefined;
            if (key) this.attachWaiters.delete(key);
            if (waiter) waiter.resolve(wc);
            else wc.close();
        });
    }

    /** The GUI shows these tabs now (a pane, the floating view): they're woken, and kept awake. */
    shown(keys: string[]) {
        this.onScreen = new Set(keys);
        this.stats.lastShown = keys;
        const byChannel = new Map<Channel, string[]>();
        for (const key of keys) {
            const tab = this.tabsByKey.get(key);
            if (!tab) continue;
            void this.wake(tab);
            const list = byChannel.get(tab.channel) ?? [];
            list.push(tab.targetId);
            byChannel.set(tab.channel, list);
        }
        // Told at once, whatever was last told of its channel: a tab just shown is its session's first sign of use.
        for (const [channel, targetIds] of byChannel) {
            channel.inUseAt = 0;
            this.inUse(channel, Date.now(), targetIds);
        }
    }

    private freezeIdle() {
        const now = Date.now();
        this.reportInUse(now);
        // CPU of each page process since the last look (percentCPUUsage is since the previous getAppMetrics).
        // Not asked with no tabs: it reads every process of the app, and a new tab isn't frozen before it has been read again.
        const cpu = new Map(this.tabsById.size ? app.getAppMetrics().map((m) => [m.pid, m.cpu.percentCPUUsage]) : []);
        for (const tab of this.tabsById.values()) {
            // Watched on a phone counts too: a page gone still is waited on there as it is here.
            const onScreen = this.onScreen.has(tab.key) || tab.streamed === true;
            if (onScreen) tab.usedAt = now;
            const live = !tab.closed && !tab.wc.isDestroyed();
            const step = nextRest(
                {
                    rest: tab.frozen ? "frozen" : tab.hidden ? "hidden" : "awake",
                    closed: !live,
                    unfreezable: tab.unfreezable === true,
                    onScreen,
                    idleMs: now - tab.usedAt,
                    loading: live && tab.wc.isLoading(),
                    audible: live && tab.wc.isCurrentlyAudible(),
                    cpuPercent: live && tab.frozen ? (cpu.get(tab.wc.getOSProcessId()) ?? 0) : 0,
                },
                FREEZE_AFTER_MS,
            );
            if (step === "freeze") void this.freeze(tab);
            else if (step === "hide") this.hide(tab);
            // Asleep, but its page is busy again (Chromium drawing it once more): put it back to sleep.
            else if (step === "resleep") void this.resleep(tab);
        }
    }

    /** Playing sound: hidden, so Chromium stops drawing it, but not frozen, so the sound goes on (tab-rest.ts). */
    private hide(tab: Tab) {
        tab.hidden = true;
        this.toGui({ type: "sleep", key: tab.key, asleep: true });
        this.stats.hideSent++;
        this.stats.hiddenPlaying++;
    }

    /**
     * The server closes a browser nobody has used for a while; it sees the agent's calls, not a person looking at or using
     * a tab here. A project's browser with a tab on screen, or one the person used lately, is said to be in use: at once
     * when a tab is shown or used, and again while it stays so.
     */
    private reportInUse(now: number) {
        for (const channel of this.channels.values()) {
            const targetIds = [...channel.tabs.values()].filter((t) => !t.closed && (this.onScreen.has(t.key) || now - t.personAt < IN_USE_EVERY_MS)).map((t) => t.targetId);
            if (targetIds.length) this.inUse(channel, now, targetIds);
        }
    }

    private inUse(channel: Channel, now = Date.now(), targetIds?: string[]) {
        if (now - channel.inUseAt < IN_USE_EVERY_MS) return;
        channel.inUseAt = now;
        this.event(channel, "Cavvy.inUse", targetIds ? { targetIds } : {});
    }

    private async resleep(tab: Tab) {
        this.stats.resleeps++;
        this.toGui({ type: "sleep", key: tab.key, asleep: false });
        await new Promise((r) => setTimeout(r, VISIBILITY_MS));
        if (!tab.frozen || tab.closed) return;
        this.toGui({ type: "sleep", key: tab.key, asleep: true });
        await new Promise((r) => setTimeout(r, VISIBILITY_MS));
        await tab.wc.debugger.sendCommand("Page.setWebLifecycleState", { state: "frozen" }).catch(() => undefined);
    }

    /**
     * Asleep: the GUI hides its webview, so Chromium treats it as a background tab (stops drawing it, throttles its timers;
     * Page.setWebLifecycleState alone leaves a page it thinks is visible running), then freezes it, then asks it to give
     * back memory. Measured on a busy page: CPU 1.8% to 0.1%, GPU 1.6% to 0.1%, memory 171 to 114 MB.
     */
    private async freeze(tab: Tab) {
        tab.frozen = true;
        tab.hidden = true;
        try {
            this.toGui({ type: "sleep", key: tab.key, asleep: true });
            this.stats.hideSent++;
            await new Promise((r) => setTimeout(r, VISIBILITY_MS));
            if (!tab.frozen || tab.closed) return;
            await tab.wc.debugger.sendCommand("Page.setWebLifecycleState", { state: "frozen" });
            await tab.wc.debugger.sendCommand("Memory.simulatePressureNotification", { level: "critical" }).catch(() => undefined);
            this.stats.frozen++;
        } catch (e) {
            tab.frozen = false;
            tab.hidden = false;
            tab.unfreezable = true;
            this.toGui({ type: "sleep", key: tab.key, asleep: false });
            this.stats.refused++;
            problem("couldn't freeze a tab", e);
        }
    }

    /** Running and drawn again before anything reaches it. */
    private async wake(tab: Tab) {
        tab.usedAt = Date.now();
        if (tab.closed || !tab.hidden) return;
        tab.hidden = false;
        if (!tab.frozen) {
            // Only hidden (playing sound): drawn again.
            this.toGui({ type: "sleep", key: tab.key, asleep: false });
            this.stats.showSent++;
            await new Promise((r) => setTimeout(r, VISIBILITY_MS));
            return;
        }
        tab.frozen = false;
        this.toGui({ type: "sleep", key: tab.key, asleep: false });
        this.stats.showSent++;
        await tab.wc.debugger.sendCommand("Page.setWebLifecycleState", { state: "active" }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, VISIBILITY_MS));
        this.stats.woken++;
    }

    /** The tabs' page processes (metrics.ts). */
    pids(): number[] {
        return [...this.tabsById.values()].filter((t) => !t.wc.isDestroyed()).map((t) => t.wc.getOSProcessId());
    }

    /**
     * The person is back in the window (the GUI says so): none of the pages is theirs any more. Not one they pressed in
     * after the GUI last heard (`seen`): the word crossed their press on its way.
     */
    back(seen?: number) {
        for (const tab of this.tabsByKey.values()) if (seen === undefined || (tab.theirsSeq ?? 0) <= seen) tab.theirs = false;
    }

    /**
     * The person asked for a tab's DevTools (the Browser pane's menu): Chromium's own, for that page alone, in a window
     * the app makes for them, titled for the page, placed beside the app's window (devtools-place.ts: where it was
     * last while that's on screen and off the Browser pane, else beside the window, else away from the pane, a step off
     * another tab's DevTools; `pane` in the window's CSS pixels) and closed with
     * the tab. Asked again, the one that's open comes to the front. The tab is woken first, so they're never looking at
     * a page that's asleep.
     */
    devTools(key: string, pane?: Rect) {
        const tab = this.tabsByKey.get(key);
        if (!tab || tab.closed || tab.wc.isDestroyed()) return;
        const open = this.devToolsWindows.get(key);
        if (open && !open.isDestroyed()) {
            if (open.isMinimized()) open.restore();
            open.show();
            open.focus();
            return;
        }
        const placed = this.devToolsPlace(pane);
        void this.wake(tab).then(() => {
            if (tab.closed || tab.wc.isDestroyed() || this.devToolsWindows.get(key)?.isDestroyed() === false) return;
            const wc = tab.wc;
            const dt = new BrowserWindow({
                width: placed.width,
                height: placed.height,
                // Placed as it's created where the system honours that; on Linux window managers place a new window by
                // their own rules (and count a place given now twice over its frame), so there it's placed once shown.
                ...(process.platform === "linux" ? {} : { x: placed.x, y: placed.y }),
                minWidth: DEVTOOLS_MIN.width,
                minHeight: DEVTOOLS_MIN.height,
                title: devToolsTitle(wc.getTitle()),
                show: false,
                autoHideMenuBar: true,
                // DevTools' own background, so it doesn't flash white in the dark.
                backgroundColor: nativeTheme.shouldUseDarkColors ? "#282828" : "#ffffff",
                webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
            });
            this.devToolsWindows.set(key, dt);
            // Its own page would title it "DevTools - <address>": the page's title instead, as the person knows it.
            dt.on("page-title-updated", (e) => e.preventDefault());
            const retitle = () => !dt.isDestroyed() && dt.setTitle(devToolsTitle(wc.getTitle()));
            wc.on("page-title-updated", retitle);
            wc.on("did-navigate", retitle);
            // Closed from elsewhere (the page's own DevTools shortcut toggling them off): the window goes too.
            const closed = () => !dt.isDestroyed() && dt.close();
            wc.on("devtools-closed", closed);
            keepDevToolsPlace(dt);
            // Shown once DevTools have drawn, so it doesn't open blank; at the latest a moment after.
            const show = () => {
                if (dt.isDestroyed() || dt.isVisible()) return;
                dt.show();
                dt.setBounds(placed);
            };
            dt.webContents.once("did-finish-load", show);
            setTimeout(show, DEVTOOLS_SHOW_MS);
            dt.once("closed", () => {
                if (this.devToolsWindows.get(key) === dt) this.devToolsWindows.delete(key);
                if (wc.isDestroyed()) return;
                wc.off("page-title-updated", retitle);
                wc.off("did-navigate", retitle);
                wc.off("devtools-closed", closed);
                if (wc.isDevToolsOpened()) wc.closeDevTools();
            });
            try {
                wc.setDevToolsWebContents(dt.webContents);
                wc.openDevTools({ mode: "detach", activate: true });
            } catch (e) {
                problem("couldn't open DevTools", e);
                dt.destroy();
            }
        });
    }

    /** Where a DevTools window opens now (devtools-place.ts), `pane` being the Browser pane in the window's CSS pixels. */
    private devToolsPlace(pane?: Rect): Rect {
        const win = this.window();
        const app = win && !win.isDestroyed() ? win.getBounds() : screen.getPrimaryDisplay().workArea;
        const content = win && !win.isDestroyed() ? win.getContentBounds() : app;
        const zoom = win && !win.isDestroyed() ? win.webContents.getZoomFactor() : 1;
        const onScreen = pane && { x: content.x + pane.x * zoom, y: content.y + pane.y * zoom, width: pane.width * zoom, height: pane.height * zoom };
        const others = [...this.devToolsWindows.values()].filter((w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized()).map((w) => w.getBounds());
        return devToolsBounds({
            app,
            pane: onScreen,
            work: screen.getDisplayMatching(app).workArea,
            displays: screen.getAllDisplays().map((d) => d.workArea),
            saved: readDevToolsPlace(),
            // Linux window managers frame a window outside the bounds it's given: room for the title bar is kept.
            frame: process.platform === "linux" ? LINUX_FRAME : NO_FRAME,
            others,
        });
    }

    /**
     * Whether the tab's page has laid itself out at this size (the webview's, in the window's CSS pixels) and drawn a
     * frame at it, waited for up to PAINT_WAIT_MS. The GUI keeps a page it has just given another size out of sight
     * until then: the window otherwise draws its picture at the old size, stretched or cut, for a frame or more.
     * Looked at in the canvas colour's world, which the page's scripts neither see nor change.
     */
    async painted(key: string, size: { width: number; height: number }): Promise<boolean> {
        const tab = this.tabsByKey.get(key);
        if (!tab || tab.closed || tab.hidden || tab.wc.isDestroyed()) return false;
        const zoom = tab.wc.getZoomFactor();
        const [w, h] = [size.width, size.height].map((n) => Math.round(n));
        const code = `new Promise((done) => {
            const end = performance.now() + ${PAINT_WAIT_MS};
            const look = () => {
                if (Math.abs(innerWidth * ${zoom} - ${w}) <= 2 && Math.abs(innerHeight * ${zoom} - ${h}) <= 2) requestAnimationFrame(() => requestAnimationFrame(() => done(true)));
                else if (performance.now() > end) done(false);
                else requestAnimationFrame(look);
            };
            look();
        })`;
        try {
            return (await tab.wc.executeJavaScriptInIsolatedWorld(CANVAS_WORLD, [{ code }])) === true;
        } catch {
            return false;
        }
    }

    /**
     * Where the person was in a tab's page as its find bar opens (`keep`), and back there as it closes (`restore`), as a
     * browser's find bar does. Searching moves the page's selection to what it found, which takes the focus off the
     * field they were typing in: given the keyboard back, the page had it on nothing and their typing went nowhere.
     * Kept in the canvas colour's world, which the page's scripts neither see nor change.
     */
    pageFocus(key: string, what: "keep" | "restore") {
        const tab = this.tabsByKey.get(key);
        if (!tab || tab.closed || tab.wc.isDestroyed()) return;
        const code =
            what === "keep"
                ? "globalThis.__cavvyFocus = document.activeElement !== document.body ? document.activeElement : null; 0"
                : "(() => { const el = globalThis.__cavvyFocus; globalThis.__cavvyFocus = null; if (el && el.isConnected && document.activeElement !== el) el.focus({ preventScroll: true }); return 0; })()";
        void tab.wc.executeJavaScriptInIsolatedWorld(CANVAS_WORLD, [{ code }]).catch(() => undefined);
    }

    /** The GUI laid a tab's webview out at this size: its page's real viewport. */
    sized(key: string, size: PageSize) {
        const tab = this.tabsByKey.get(key);
        if (this.making.has(key)) this.making.set(key, size);
        if (!tab || tab.closed) return;
        tab.size = size;
        this.event(tab.channel, "Cavvy.viewSize", size, tab.sid);
        tab.resized?.();
    }

    /** As much of a size as the window can draw, in the GUI's own points. */
    private drawn(size: { width: number; height: number }) {
        const win = this.window();
        if (!win) return size;
        const zoom = win.webContents.getZoomFactor();
        const [width, height] = win.getContentSize().map((n) => Math.floor((n / zoom) * DRAWN)) as [number, number];
        return { width: Math.min(size.width, width), height: Math.min(size.height, height) };
    }

    /** The window was resized: what it can draw of a streamed page goes by its size. */
    windowSized() {
        for (const tab of this.tabsByKey.values()) if (tab.asked) this.toGui({ type: "size", key: tab.key, size: this.drawn(tab.asked) });
    }

    /** Asks the GUI for this size while it doesn't show the tab (undefined: the agent's), and waits until it has it. */
    private async setSize(tab: Tab, asked?: { width: number; height: number }) {
        tab.asked = asked;
        const size = asked && this.drawn(asked);
        this.toGui({ type: "size", key: tab.key, size });
        if (!size) return;
        // It has the size it keeps: said again, as the page may take it for the one asked for.
        if (this.onScreen.has(tab.key) || (tab.size?.width === size.width && tab.size.height === size.height)) {
            if (tab.size) this.event(tab.channel, "Cavvy.viewSize", tab.size, tab.sid);
            return;
        }
        await new Promise<void>((r) => {
            tab.resized = r;
            setTimeout(r, SIZE_WAIT_MS);
        });
        tab.resized = undefined;
    }

    /**
     * A key that reached `tab`'s page while it holds the keyboard for the agent, not the person (the agent's press
     * took it, and the GUI hasn't taken it back yet): kept for the window, where the person is typing, and true.
     * The agent's own keys come while a key command of its is in flight, and are the page's.
     */
    private strayKey(tab: Tab, input: Input): boolean {
        if (tab.agentKeys || tab.theirs || Date.now() - tab.agentAt > STRAY_KEY_MS) return false;
        (tab.stray ??= []).push(...strayKeyEvents(input));
        tab.heldAt = Date.now();
        // The GUI is told again that the page has the keyboard, and the keys follow once it doesn't.
        this.watchHeld(tab);
        if (!tab.strayTimer) this.sendStray(tab, Date.now());
        return true;
    }

    /**
     * Sends the keys kept for the window on, in order, once the page has let go of the keyboard: to the page the person
     * was typing in if it has it again (strayTarget), else to the window. Sent while the page has it, they'd go to
     * whatever the window's focus is on meanwhile (the page's own element, on its way back). After STRAY_WAIT_MS they
     * go regardless: where the window's focus is on something of its own, that gets them; where it's on the page's
     * element, the GUI lets them go (gui/src/lib/page-focus.ts).
     */
    private sendStray(tab: Tab, since: number) {
        tab.strayTimer = setTimeout(() => {
            tab.strayTimer = undefined;
            const host = this.window()?.webContents;
            if (tab.closed || !host || host.isDestroyed()) return void (tab.stray = []);
            if (!tab.wc.isDestroyed() && tab.wc.focusedFrame && Date.now() - since < STRAY_WAIT_MS) return this.sendStray(tab, since);
            const others = [...this.tabsByKey.values()].filter((t) => t !== tab && !t.closed && !t.wc.isDestroyed());
            const events = tab.stray?.splice(0) ?? [];
            const to = strayTarget(others.map((t) => ({ page: t.wc, theirs: !!t.theirs, framed: !!t.framed, held: t.wc.focusedFrame === t.wc.mainFrame }))) ?? host;
            for (const event of events) to.sendInputEvent(event);
        }, STRAY_LOOK_MS);
    }

    /**
     * As the agent acts on `tab`: a page of the person's that doesn't hold the keyboard is one they left, so what takes it
     * there now isn't them, and the GUI is told. Not while another page holds it for the agent: they're still typing
     * in this one, and get the keyboard back.
     */
    private left(tab: Tab) {
        if (!tab.theirs || tab.wc.focusedFrame) return;
        const live = [...this.tabsByKey.values()].filter((t) => t !== tab && !t.closed && !t.wc.isDestroyed());
        if (live.some((t) => !t.theirs && t.wc.focusedFrame)) return;
        tab.theirs = false;
        this.toGui({ type: "left", key: tab.key });
    }

    /**
     * After a key or a press of the person's in `tab`'s page: where the keyboard is in it (frameNow), now and a moment
     * later (a press or Tab moves it after the event).
     */
    private lookFrame(tab: Tab) {
        this.frameNow(tab);
        for (const ms of FRAME_CHECKS_MS) setTimeout(() => this.frameNow(tab), ms);
    }

    /**
     * Whether the keyboard is in a frame of `tab`'s page rather than the page itself, told to the GUI when it changes.
     * Looked at after the person's keys and presses there, as they Tab into it, and as the agent acts on another page
     * (the page's own script can move it into a frame with nothing of theirs). Not while the page doesn't hold the
     * keyboard: where it was in the page stands.
     */
    private frameNow(tab: Tab) {
        if (tab.closed || tab.wc.isDestroyed() || !tab.wc.focusedFrame) return;
        const framed = tab.wc.focusedFrame !== tab.wc.mainFrame;
        if (framed === !!tab.framed) return;
        tab.framed = framed;
        this.toGui({ type: "framed", key: tab.key, framed });
    }

    /** The person put the keyboard in `tab`'s page themselves: it keeps it through what the agent does there, and the GUI is told. */
    private theirs(tab: Tab) {
        // The person is in one page at a time: the one they left isn't theirs any more.
        for (const t of this.tabsByKey.values()) if (t !== tab) t.theirs = false;
        tab.theirs = true;
        tab.theirsSeq = ++this.personSeq;
        this.toGui({ type: "person", key: tab.key, press: true, seq: tab.theirsSeq });
    }

    /**
     * A key of the person's, pressed in the window or in a page. Tab can take the keyboard into a page (from the
     * window, or from the page before it in the order), which is the person's doing as a press in the page is:
     * looked for a moment later, once the focus has moved.
     */
    private tabKey(input: { type: string; key: string }) {
        if (input.type !== "keyDown" || input.key !== "Tab") return;
        const keyAt = Date.now();
        const before = [...this.tabsByKey.values()].filter((tab) => !tab.closed && !tab.wc.isDestroyed()).map((tab) => ({ tab, had: !!tab.wc.focusedFrame, busy: tab.agentInputs }));
        for (const ms of TAB_IN_CHECKS_MS) {
            setTimeout(() => {
                for (const { tab, had, busy } of before) {
                    if (tab.closed || tab.wc.isDestroyed()) continue;
                    const agentAt = Math.max(tab.agentAt, tab.heldAt ?? 0);
                    // Said again for a page that was theirs before they left it: the GUI let go of that when they did.
                    if (!tabbedIn({ had, has: !!tab.wc.focusedFrame, agentInputs: busy + tab.agentInputs, agentAt, keyAt, quietMs: TAB_IN_QUIET_MS })) continue;
                    this.frameNow(tab);
                    this.theirs(tab);
                }
            }, ms);
        }
    }

    /** Tells the GUI each time `tab`'s page is found holding the window's keyboard, over the next moments (HELD_CHECKS_MS). */
    private watchHeld(tab: Tab) {
        for (const t of tab.heldChecks ?? []) clearTimeout(t);
        tab.heldChecks = HELD_CHECKS_MS.map((ms) => setTimeout(() => {
            if (tab.closed || tab.wc.isDestroyed() || !tab.wc.focusedFrame) return;
            tab.heldAt = Date.now();
            this.toGui({ type: "focused", key: tab.key });
        }, ms));
    }

    private toGui(msg: unknown) {
        const win = this.window();
        if (win && !win.webContents.isDestroyed()) win.webContents.send("browser", msg);
    }

    // -----------------------------------------------------------------------
    // The server's side

    private write(msg: unknown) {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
    }

    private event(channel: Channel, method: string, params: unknown, sessionId?: string) {
        this.write({ channel: channel.id, data: JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }) });
    }

    private answer(channel: Channel, id: number, result: unknown) {
        this.write({ channel: channel.id, data: JSON.stringify({ id, result }) });
    }

    private fail(channel: Channel, id: number, message: string) {
        this.write({ channel: channel.id, data: JSON.stringify({ id, error: { code: -32000, message } }) });
    }

    private receive(raw: string) {
        let msg: { channel?: string; open?: { profile?: string; proxy?: string; noFiles?: boolean }; proxy?: string; data?: string; close?: boolean };
        try {
            msg = JSON.parse(raw);
        } catch {
            return;
        }
        if (typeof msg.channel !== "string") return;
        if (msg.open) return this.openChannel(msg.channel, msg.open);
        const channel = this.channels.get(msg.channel);
        if (!channel) return;
        if (msg.close) return this.closeChannel(channel, false);
        if (typeof msg.proxy === "string" && SOCKS5_LOOPBACK.test(msg.proxy)) {
            channel.proxy = msg.proxy;
            channel.ready = this.lentProxy(channel, msg.proxy);
            return;
        }
        if (typeof msg.data !== "string") return;
        let cmd: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
        try {
            cmd = JSON.parse(msg.data);
        } catch {
            return;
        }
        if (typeof cmd.id !== "number" || typeof cmd.method !== "string") return;
        void this.command(channel, cmd).catch((e) => this.fail(channel, cmd.id, (e as Error).message ?? String(e)));
    }

    /** A project's (or lent server's) browser: its own cookies and storage, kept between runs (the profile names them). */
    private openChannel(id: string, open: { profile?: string; proxy?: string; noFiles?: boolean }) {
        const profile = String(open.profile ?? "default");
        const proxy = open.proxy !== undefined ? String(open.proxy) : undefined;
        // Fail closed: if a proxy was asked for, it must be a valid loopback SOCKS5 address.
        if (proxy !== undefined && !SOCKS5_LOOPBACK.test(proxy)) {
            this.write({ channel: id, closed: true });
            return;
        }
        const noFiles = open.noFiles === true || proxy !== undefined;
        const hash = createHash("sha256").update(profile).digest("hex").slice(0, 16);
        // Lent server browsers get their own partition namespace, never sharing storage with local projects.
        const partition = proxy ? `persist:server-${hash}` : `persist:browser-${hash}`;
        const ses = session.fromPartition(partition);
        if (!this.configuredSessions.has(ses)) {
            this.configuredSessions.add(ses);
            // As Chrome, not as this app: no Electron or app name for sites to refuse.
            ses.setUserAgent(app.userAgentFallback.replace(/ Electron\/\S+/, "").replace(new RegExp(` ${app.getName()}/\\S+`, "i"), "").replace(/ cavvy-desktop-electron\/\S+/i, ""));
            // A page can't put files on the disk: refused, and told to the tab it came from (as Browser.setDownloadBehavior deny).
            ses.on("will-download", (e, item, wc) => {
                e.preventDefault();
                const tab = this.tabOf(wc);
                if (tab) this.event(tab.channel, "Browser.downloadWillBegin", { frameId: tab.targetId, url: item.getURL(), suggestedFilename: item.getFilename() });
            });
            // No camera, microphone, location or notifications for pages; full screen stays in the view.
            ses.setPermissionRequestHandler((_wc, permission, done) => done(permission === "fullscreen" || permission === "clipboard-sanitized-write"));
        }
        if (proxy && !this.lentSessions.has(ses)) {
            this.lentSessions.add(ses);
            // The proxy its plain http goes through (lent-front.ts) has a certificate of its own, made for this run:
            // trusted for that alone. Every other certificate is Chromium's to judge, as it would be.
            ses.setCertificateVerifyProc((req, done) => done(req.hostname === "127.0.0.1" && isFrontCert(req.certificate.data) ? 0 : -3));
        }
        if (noFiles && !this.noFilesSessions.has(ses)) {
            this.noFilesSessions.add(ses);
            ses.webRequest.onBeforeRequest({ urls: ["file://*"] }, (_details, done) => done({ cancel: true }));
        }
        const channel: Channel = { id, partition, session: ses, proxy, noFiles, ready: Promise.resolve(), tabs: new Map(), inUseAt: 0 };
        // Proxy is set before any tab is created or navigated; <-loopback> sends localhost/127.0.0.1 through the server's SOCKS5 tunnel.
        if (proxy) channel.ready = this.lentProxy(channel, proxy);
        this.channels.set(id, channel);
    }

    /**
     * Points a lent channel's session at the server: plain http through an HTTP/2 proxy here, so a page's many requests
     * go at once (lent-front.ts), the rest straight to the SOCKS forward. Without that proxy, all of it to the forward.
     */
    private async lentProxy(channel: Channel, socks: string): Promise<void> {
        const before = channel.front;
        const lease = await frontFor(socks).catch(() => undefined);
        // Moved on meanwhile (closed, or another forward said since): this one isn't wanted.
        if (channel.closed || channel.proxy !== socks) return lease?.release();
        await channel.session.setProxy({ proxyRules: lease?.rules ?? socks, proxyBypassRules: "<-loopback>" });
        channel.front = lease;
        if (before !== lease) before?.release();
    }

    private closeChannel(channel: Channel, tell: boolean) {
        for (const tab of [...channel.tabs.values()]) this.closeTab(tab, false);
        this.channels.delete(channel.id);
        channel.closed = true;
        channel.front?.release();
        channel.front = undefined;
        if (tell) this.write({ channel: channel.id, closed: true });
    }

    private dropAll() {
        for (const channel of [...this.channels.values()]) this.closeChannel(channel, !this.closing);
    }

    private async command(channel: Channel, cmd: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }) {
        await channel.ready;
        const p = cmd.params ?? {};
        const frameOf = cmd.sessionId ? this.childOf.get(cmd.sessionId) : undefined;
        if (frameOf) {
            // A frame's or a worker's own session: straight to it (it is set up and let go as the pool says).
            if (frameOf.channel !== channel || frameOf.closed) return this.fail(channel, cmd.id, "No such frame or worker");
            return this.answer(channel, cmd.id, (await frameOf.wc.debugger.sendCommand(cmd.method, p, cmd.sessionId)) ?? {});
        }
        if (cmd.sessionId) {
            const tab = this.tabsBySid.get(cmd.sessionId);
            if (!tab || tab.channel !== channel || tab.closed) return this.fail(channel, cmd.id, "No such tab");
            if (cmd.method === "Runtime.runIfWaitingForDebugger") {
                // Set up by the server: a page a tab opened goes where it was asked to now.
                const url = tab.pendingUrl;
                tab.pendingUrl = undefined;
                if (url) void tab.wc.loadURL(url).catch(() => undefined);
                return this.answer(channel, cmd.id, {});
            }
            // A popup window of the person's shares the page's process, and would end with it.
            if (cmd.method === "Page.crash" && tab.popups.size) return this.fail(channel, cmd.id, "A popup of this page is open");
            await this.wake(tab);
            if (cmd.method === "Cavvy.setSize") {
                await this.setSize(tab, p.width && p.height ? { width: Number(p.width), height: Number(p.height) } : undefined);
                return this.answer(channel, cmd.id, {});
            }
            const input = cmd.method.startsWith("Input.");
            if (input) tab.agentInputs++;
            const keys = input && cmd.method !== "Input.dispatchMouseEvent";
            if (keys) tab.agentKeys = (tab.agentKeys ?? 0) + 1;
            // The agent's own script is the one evaluation with a user gesture (BrowserEval); reading the title isn't acting.
            const acting = input || cmd.method === "Runtime.callFunctionOn" || (cmd.method === "Runtime.evaluate" && p.userGesture === true);
            if (acting) {
                tab.agentAt = Date.now();
                // The person's pages still hold the keyboard now, if they do, and this act may take it from them.
                for (const t of this.tabsByKey.values()) if (t !== tab && t.theirs) this.frameNow(t);
                this.left(tab);
            }
            if (cmd.method === "Page.startScreencast" || cmd.method === "Page.stopScreencast") {
                tab.streamed = cmd.method === "Page.startScreencast";
                if (tab.streamed) tab.readCanvas?.();
                // A page held by a dialog takes nothing in: the stream starts all the same.
                await Promise.race([this.under(tab), new Promise((r) => setTimeout(r, UNDER_WAIT_MS))]);
            }
            try {
                // Never through the window's focus into the UI (guest-input.ts).
                const sent = sendToTab(tab.wc, cmd.method, p);
                if (acting) this.watchHeld(tab);
                const result = await sent;
                return this.answer(channel, cmd.id, result ?? {});
            } finally {
                if (input) tab.agentInputs--;
                if (keys) tab.agentKeys = (tab.agentKeys ?? 1) - 1;
                if (acting) this.watchHeld(tab);
            }
        }
        switch (cmd.method) {
            case "Target.setAutoAttach":
            case "Target.setDiscoverTargets":
            case "Browser.setDownloadBehavior":
            case "Target.activateTarget":
                return this.answer(channel, cmd.id, {});
            case "Browser.getVersion":
                return this.answer(channel, cmd.id, { protocolVersion: "1.3", product: `Chrome/${process.versions.chrome}`, userAgent: channel.session.getUserAgent() });
            case "Target.createTarget": {
                const tab = await this.openTab(channel);
                if (typeof p.url === "string" && p.url !== "about:blank") tab.pendingUrl = p.url;
                return this.answer(channel, cmd.id, { targetId: tab.targetId });
            }
            case "Target.closeTarget": {
                const tab = this.tabsById.get(String(p.targetId));
                if (tab && tab.channel === channel) this.closeTab(tab, true);
                return this.answer(channel, cmd.id, { success: tab !== undefined });
            }
            default:
                return this.fail(channel, cmd.id, `${cmd.method} isn't supported by the desktop app's browser`);
        }
    }

    /** Gives a streamed page its canvas (underCss), and takes it away once it isn't streamed. `fresh`: another page loaded. */
    private under(tab: Tab, fresh = false): Promise<void> {
        const lay = async () => {
            const css = tab.streamed ? underCss(tab.canvas === DARK_CANVAS) : undefined;
            const was = tab.underlay;
            if (tab.closed || (was?.css === css && !fresh)) return;
            tab.underlay = undefined;
            // In a fresh page there's nothing by that key, unless it was given as that page came in.
            if (was) await tab.wc.removeInsertedCSS(was.key).catch(() => undefined);
            if (css) tab.underlay = { css, key: await tab.wc.insertCSS(css) };
        };
        // Gone, or between pages: given again as the next one loads.
        return (tab.laying = (tab.laying ?? Promise.resolve()).then(lay).catch(() => undefined));
    }

    // -----------------------------------------------------------------------
    // Tabs

    private tabOf(wc: WebContents | null | undefined): Tab | undefined {
        if (!wc) return;
        for (const tab of this.tabsById.values()) if (tab.wc === wc) return tab;
    }

    private async openTab(channel: Channel, openerId?: string): Promise<Tab> {
        if (!this.window()) throw new Error("The app's window is closed");
        // Numbered before anything is awaited: tabs opened at once get numbers of their own.
        const n = ++this.seq;
        const key = `tab-${n}`;
        this.making.set(key, undefined);
        return this.makeTab(channel, n, key, openerId).finally(() => this.making.delete(key));
    }

    private async makeTab(channel: Channel, n: number, key: string, openerId?: string): Promise<Tab> {
        const wc = await new Promise<WebContents>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.attachWaiters.delete(key);
                reject(new Error("The window didn't make the tab"));
            }, 10_000);
            this.attachWaiters.set(key, {
                partition: channel.partition,
                resolve: (w) => {
                    clearTimeout(timer);
                    resolve(w);
                },
            });
            this.toGui({ type: "create", key, partition: channel.partition });
        });
        if (channel.proxy) wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
        if (channel.noFiles) {
            const blockFile = (e: { preventDefault(): void }, url: string) => {
                if (/^file:/i.test(url)) e.preventDefault();
            };
            wc.on("will-navigate", blockFile);
            wc.on("will-redirect", blockFile);
        }
        // A page process to talk to, as a new Chrome tab has: commands the pool sends while setting it up need one.
        if (wc.isLoading()) await new Promise<void>((r) => wc.once("did-stop-loading", () => r()));
        wc.debugger.attach("1.3");
        const { targetInfo } = (await wc.debugger.sendCommand("Target.getTargetInfo")) as { targetInfo: { targetId: string } };
        const tab: Tab = { targetId: targetInfo.targetId, sid: `desktop-${n}`, key, wc, channel, openerId, agentInputs: 0, closed: false, usedAt: Date.now(), personAt: 0, agentAt: 0, popups: new Set(), children: new Map(), frozen: false, hidden: false, size: this.making.get(key) };
        // Its channel closed while it was being made (its server removed, say): the page goes, not left open unowned.
        if (channel.closed) {
            this.closeTab(tab, false);
            throw new Error("The browser closed while the tab was opening.");
        }
        channel.tabs.set(tab.targetId, tab);
        this.tabsById.set(tab.targetId, tab);
        this.tabsBySid.set(tab.sid, tab);
        this.tabsByKey.set(key, tab);

        wc.debugger.on("message", (_e, method, params, childSession) => {
            // The page's own events go out under the tab's session; its frames from other sites (the pool attaches them
            // to check what they load, Page.watchFrame) and its workers (Page.watchWorker, sharedScript) under theirs.
            const from = childSession || undefined;
            if (from && !tab.children.has(from)) return;
            const p = params as { sessionId?: string; targetInfo?: { type?: string } };
            if (method === "Target.attachedToTarget" && p.sessionId && ["iframe", "worker", "shared_worker"].includes(p.targetInfo?.type ?? "")) {
                tab.children.set(p.sessionId, from);
                this.childOf.set(p.sessionId, tab);
            } else if (method === "Target.detachedFromTarget" && p.sessionId) this.forgetFrame(tab, p.sessionId);
            this.event(channel, method, params, from ?? tab.sid);
        });
        wc.debugger.on("detach", () => this.closeTab(tab, true));
        wc.once("destroyed", () => this.closeTab(tab, true));
        const changed = () => {
            if (!tab.closed) this.event(channel, "Target.targetInfoChanged", { targetInfo: { targetId: tab.targetId, type: "page", title: wc.getTitle(), url: wc.getURL(), attached: true } });
        };
        wc.on("page-title-updated", changed);
        wc.on("did-navigate", changed);
        wc.on("did-navigate-in-page", changed);
        // What the window paints behind the page (BrowserHostLayer): its canvas's colour, so where the page hasn't drawn
        // yet (a strip as its pane widens, until it draws at the new width) is the page's colour, not a white line.
        const canvas = () => {
            if (tab.closed || wc.isDestroyed()) return;
            void wc.executeJavaScriptInIsolatedWorld(CANVAS_WORLD, [{ code: CANVAS_JS }]).then(
                (color: unknown) => {
                    if (typeof color !== "string" || color === tab.canvas || tab.closed) return;
                    tab.canvas = color;
                    if (tab.streamed) void this.under(tab);
                    this.toGui({ type: "canvas", key, color });
                },
                () => {},
            );
        };
        tab.readCanvas = canvas;
        wc.on("did-navigate", () => (tab.streamed || tab.underlay) && void this.under(tab, true));
        wc.on("dom-ready", canvas);
        wc.on("did-finish-load", canvas);
        wc.on("did-navigate-in-page", canvas);
        // The person's popup is a window (above); otherwise a page opening another opens a tab of the same session, as in
        // Chrome (the pool adopts it by its opener).
        wc.setWindowOpenHandler(({ url, disposition }) => {
            if (disposition === "new-window" && Date.now() - tab.personAt < PERSON_POPUP_MS && tab.personAt > tab.agentAt && popupUrl(url)) return { action: "allow", overrideBrowserWindowOptions: POPUP };
            void this.openTab(channel, tab.targetId).then((child) => {
                child.pendingUrl = url;
                this.announce(child);
            });
            return { action: "deny" };
        });
        // The person using the page directly: the tab is theirs. Input the agent sent meanwhile isn't theirs.
        wc.on("did-create-window", (popup) => this.popup(tab, popup));
        const person = (type: string) => {
            if (tab.agentInputs > 0 || !PERSON_INPUT.has(type)) return;
            tab.usedAt = tab.personAt = Date.now();
            if (type !== "mouseWheel") this.lookFrame(tab);
            if (type === "mouseDown") {
                this.theirs(tab);
                setTimeout(() => {
                    // Not once it's no longer theirs (they're back in the window, in another page, or the agent has acted here since).
                    if (!tab.closed && !wc.isDestroyed() && tab.theirs && !wc.focusedFrame) this.toGui({ type: "refocus", key });
                }, PRESS_LOOK_MS);
            } else this.toGui({ type: "person", key, press: false });
            this.event(channel, "Cavvy.humanInput", { type }, tab.sid);
            this.inUse(channel, Date.now(), [tab.targetId]);
        };
        wc.on("before-input-event", (e, input) => {
            // Typed in the window while the page had the keyboard for the agent: the window's, not the page's.
            if (this.strayKey(tab, input)) return e.preventDefault();
            // Ctrl+F (⌘F) of the person's in the page opens the pane's find bar, as a browser's own find does, rather
            // than reaching the page.
            if (findKey(input) && !tab.agentKeys) return void (e.preventDefault(), this.toGui({ type: "find", key }));
            // So does F5 or Ctrl+R (⌘R): the pane reloads it, as its Reload button does.
            if (reloadKey(input) && !tab.agentKeys) return void (e.preventDefault(), this.toGui({ type: "reload", key }));
            person(input.type);
            if (tab.agentInputs === 0) this.tabKey(input);
        });
        wc.on("before-mouse-event", (_e, mouse) => person(mouse.type));
        // "Leave this page?" is answered yes, as a headless browser's is (Page): unanswered, the tab silently stayed.
        wc.on("will-prevent-unload", (e) => e.preventDefault());
        wc.on("render-process-gone", () => this.event(channel, "Inspector.targetCrashed", {}, tab.sid));
        this.toGui({ type: "ready", key, targetId: tab.targetId });
        if (!openerId) this.announce(tab);
        return tab;
    }

    /** A popup window of the person's: it stays on web pages, its own popups are windows too, and it closes with its tab. */
    private popup(tab: Tab, popup: BrowserWindow) {
        if (tab.closed) return popup.destroy();
        tab.popups.add(popup);
        popup.once("closed", () => tab.popups.delete(popup));
        const wc = popup.webContents;
        if (tab.channel.proxy) wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
        const stay = (e: { preventDefault(): void }, url: string) => {
            if (!popupUrl(url)) e.preventDefault();
        };
        wc.on("will-navigate", stay);
        wc.on("will-redirect", stay);
        wc.setWindowOpenHandler(({ url }) => (popupUrl(url) ? { action: "allow", overrideBrowserWindowOptions: POPUP } : { action: "deny" }));
        wc.on("did-create-window", (child) => this.popup(tab, child));
    }

    /** Tells the pool about a tab, waiting for it to be set up, as Chrome's auto-attach does. */
    private announce(tab: Tab) {
        this.event(tab.channel, "Target.attachedToTarget", {
            sessionId: tab.sid,
            targetInfo: { targetId: tab.targetId, type: "page", title: "", url: "about:blank", attached: true, ...(tab.openerId ? { openerId: tab.openerId } : {}) },
            waitingForDebugger: true,
        });
    }

    /** A frame's or a worker's session that ended, with those inside it, which may not be told of on their own. */
    private forgetFrame(tab: Tab, session: string) {
        for (const [child, parent] of tab.children) if (parent === session) this.forgetFrame(tab, child);
        tab.children.delete(session);
        this.childOf.delete(session);
    }

    private closeTab(tab: Tab, tell: boolean) {
        if (tab.closed) return;
        tab.closed = true;
        for (const t of tab.heldChecks ?? []) clearTimeout(t);
        clearTimeout(tab.strayTimer);
        tab.channel.tabs.delete(tab.targetId);
        this.tabsById.delete(tab.targetId);
        this.tabsBySid.delete(tab.sid);
        this.tabsByKey.delete(tab.key);
        for (const child of tab.children.keys()) this.childOf.delete(child);
        tab.children.clear();
        try {
            if (!tab.wc.isDestroyed() && tab.wc.debugger.isAttached()) tab.wc.debugger.detach();
        } catch {
            // already gone
        }
        for (const popup of tab.popups) if (!popup.isDestroyed()) popup.destroy();
        tab.popups.clear();
        // Its DevTools close with it.
        const devTools = this.devToolsWindows.get(tab.key);
        this.devToolsWindows.delete(tab.key);
        if (devTools && !devTools.isDestroyed()) devTools.destroy();
        // The GUI drops the webview, and its page with it.
        this.toGui({ type: "destroy", key: tab.key });
        if (tell) {
            this.event(tab.channel, "Target.detachedFromTarget", { sessionId: tab.sid, targetId: tab.targetId });
            this.event(tab.channel, "Target.targetDestroyed", { targetId: tab.targetId });
        }
    }
}

// ---------------------------------------------------------------------------
// Where the DevTools windows were last (one place for all of them), kept between launches.

const devToolsFile = () => join(app.getPath("userData"), "devtools-window.json");

function readDevToolsPlace(): unknown {
    try {
        return JSON.parse(readFileSync(devToolsFile(), "utf8"));
    } catch {
        return undefined;
    }
}

/** Saves where a DevTools window is as it's moved or resized (a moment after it stops) and as it closes. */
function keepDevToolsPlace(w: BrowserWindow) {
    let timer: NodeJS.Timeout | undefined;
    const save = () => {
        clearTimeout(timer);
        if (w.isDestroyed() || !w.isVisible() || w.isMinimized() || w.isFullScreen()) return;
        const b = w.getNormalBounds();
        try {
            mkdirSync(dirname(devToolsFile()), { recursive: true });
            const tmp = `${devToolsFile()}.${process.pid}.tmp`;
            writeFileSync(tmp, JSON.stringify({ x: b.x, y: b.y, width: b.width, height: b.height }));
            renameSync(tmp, devToolsFile());
        } catch {
            // Not kept this time: it opens beside the window.
        }
    };
    const later = () => {
        clearTimeout(timer);
        timer = setTimeout(save, 500);
    };
    w.on("resize", later);
    w.on("move", later);
    w.on("close", save);
}
