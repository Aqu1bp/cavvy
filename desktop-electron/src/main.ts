// The Cavvy desktop app: the GUI (gui/dist) and the server (the Bun program, started with `serve --handshake`) in an
// Electron window, so the Browser pane is a real Chromium page that the person and the agent both use
// (browser-host.ts). Packaged (pack.ts), the server is the one executable beside the app's own
// (Contents/MacOS/cavvy, where the Tauri app kept it); run from the repo (`bun run desktop:dev`), it's the TypeScript
// source with `bun`, so server changes need no rebuild.

import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, powerMonitor, protocol, screen, shell, type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from "electron";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { dictation } from "./dictation";
import { BrowserHost } from "./browser-host";
import { mark, startMetrics } from "./metrics";
import { consoleProblem, problem, problemsReady, record as recordProblem, watchProblems, windowProblem } from "./problems";
import { askInPage, quitQuestion, type PageAsk, type QuitQuestion } from "./quit-ask";
import { broughtBack, groundColor, MIN_SIZE, restorable, seeThroughAtOpen, type WindowState } from "./window-state";

// The app's folder (desktop-electron, or the packaged app's archive), not __dirname: the bundler fixes that to the
// source folder. Packaged, the GUI is a resource and the server sits beside the app's executable; in development, the repo's.
const APP = app.getAppPath();
const REPO = resolve(APP, "..");
const GUI = app.isPackaged ? join(process.resourcesPath, "gui") : join(REPO, "gui/dist");
const SERVER = join(dirname(process.execPath), "cavvy");
/** A server that stops this often (within RESTART_WINDOW_MS) isn't started again, as the Tauri shell did. */
const MAX_STARTS = 5;
const RESTART_WINDOW_MS = 60_000;
const SCHEME = "cavvy";
const ORIGIN = `${SCHEME}://app`;
/** From the repo only: the GUI's Vite dev server, with hot reload (scripts/desktop-dev.ts), in place of gui/dist. */
const DEV_URL = app.isPackaged ? undefined : process.env.CAVVY_ELECTRON_DEV_URL;
/** Where the window's page comes from: the only origin that may use the bridge or navigate the window. */
const PAGE_ORIGIN = DEV_URL ? new URL(DEV_URL).origin : ORIGIN;
/** How long the window may stay hidden waiting for the page (a page that failed to load). */
const SHOW_ANYWAY_MS = 3000;

// The Tauri shell's policy (desktop/src-tauri/tauri.conf.json), for the GUI served from cavvy://app.
const CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws://127.0.0.1:*",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "form-action 'none'",
].join("; ");

// Checks only (scripts drive the window over DevTools, in a data folder of their own so they run beside the app):
// never set in normal use.
if (process.env.CAVVY_ELECTRON_TEST_PORT) app.commandLine.appendSwitch("remote-debugging-port", process.env.CAVVY_ELECTRON_TEST_PORT);
if (process.env.CAVVY_ELECTRON_USER_DATA) app.setPath("userData", process.env.CAVVY_ELECTRON_USER_DATA);

// codeCache: V8 keeps the UI's compiled scripts between launches (with v8CacheOptions below), as for http(s) pages.
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }]);

// ---------------------------------------------------------------------------
// The server

interface SidecarInfo {
    port: number;
    token: string;
}

let server: ChildProcessWithoutNullStreams | undefined;
let info: SidecarInfo | undefined;
let infoWaiters: ((i: SidecarInfo) => void)[] = [];
let quitting = false;
/** The user already chose to quit (the crash dialog's Quit): sessions that are working don't ask again. */
let quitAsked = false;
const starts: number[] = [];
/** How much of what the server last printed is kept, and how many lines of it are said when it stops: all there is to say why. */
const SAID_CHARS = 4000;
const SAID_LINES = 8;
/** The window's page tells the app of what nothing caught in it (gui/src/lib/problems.ts): said by each page as it loads. */
let pageTellsProblems = false;

function startServer() {
    const now = Date.now();
    while (starts.length && now - starts[0]! > RESTART_WINDOW_MS) starts.shift();
    if (starts.length >= MAX_STARTS) {
        problem("the server keeps stopping; not restarting it again");
        return;
    }
    starts.push(now);
    // Started in the home folder: sessions say which project they work in.
    const cwd = process.env.CAVVY_ELECTRON_CWD ?? homedir();
    server = app.isPackaged
        ? spawn(SERVER, ["serve", "--handshake", "--login-env"], { cwd, stdio: "pipe" })
        : spawn(process.env.CAVVY_BUN ?? "bun", ["--no-env-file", `--config=${REPO}/bunfig.toml`, `${REPO}/src/index.ts`, "serve", "--handshake", "--login-env", ...(DEV_URL ? ["--dev-origin", PAGE_ORIGIN] : [])], { cwd, stdio: "pipe" });
    let pending = "";
    let said = "";
    server.stdout.on("data", (chunk: Buffer) => {
        pending += chunk.toString("utf8");
        let i: number;
        while ((i = pending.indexOf("\n")) >= 0) {
            const line = pending.slice(0, i).trim();
            pending = pending.slice(i + 1);
            try {
                const h = JSON.parse(line) as { type?: string; port?: number; token?: string; build?: unknown };
                // A downloaded app's update is ready: quit as the user would, and a helper puts it in place and opens
                // it (src/server/release-update.ts). A cancelled quit is said back, so nothing is applied.
                if (h.type === "quit-for-update") void quitForUpdate();
                if (h.type === "ready" && h.port && h.token) {
                    mark("serverReady");
                    console.error(`[cavvy] server ready on port ${h.port}`);
                    // What the window signs in with never reaches the problems log (a console line that held it), and
                    // what waited for Cavvy's folder is written now that the server has made it.
                    problemsReady(h.token, h.build);
                    info = { port: h.port, token: h.token };
                    for (const w of infoWaiters.splice(0)) w(info);
                    host.connect(info);
                }
            } catch {
                // not the handshake
            }
        }
    });
    server.stderr.on("data", (chunk: Buffer) => {
        process.stderr.write(chunk);
        said = (said + chunk.toString("utf8")).slice(-SAID_CHARS);
    });
    server.on("exit", (code, signal) => {
        info = undefined;
        server = undefined;
        if (quitting) return;
        console.error(`[cavvy] server exited (${signal ?? code}); restarting`);
        // Sessions stop mid-turn when it does: kept, with the last it said (the server can't keep its own death).
        // Whole lines only: the first may be cut where the kept part starts, through something that's taken out whole.
        const last = said.split("\n").slice(said.length < SAID_CHARS ? 0 : 1).filter((l) => l.trim()).slice(-SAID_LINES).join("\n");
        recordProblem({ message: `The server stopped (${signal ?? `exit code ${code}`})`, stack: last || undefined });
        setTimeout(startServer, 600);
    });
}

function sidecarInfo(): Promise<SidecarInfo> {
    if (info) return Promise.resolve(info);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Cavvy server didn't start in time")), 25_000);
        infoWaiters.push((i) => {
            clearTimeout(timer);
            resolve(i);
        });
    });
}

/**
 * What quitting now would cost (server.unsaved): sessions whose work couldn't be saved (a full disk), and this
 * computer's sessions that are working. Nothing when the server can't say within a moment (not started, or stuck):
 * quitting isn't held up for it.
 */
function quitCost(): Promise<{ unsaved: number; working: number }> {
    const none = { unsaved: 0, working: 0 };
    const i = info;
    if (!i) return Promise.resolve(none);
    return new Promise((resolve) => {
        let ws: WebSocket | undefined;
        const done = (cost: { unsaved: number; working: number }) => {
            clearTimeout(timer);
            try {
                ws?.close();
            } catch {
                // already closed
            }
            resolve(cost);
        };
        const timer = setTimeout(() => done(none), 1500);
        try {
            ws = new WebSocket(`ws://127.0.0.1:${i.port}/ws`, ["cavvy.v1", `auth.${i.token}`]);
        } catch {
            return done(none);
        }
        ws.onopen = () => ws!.send(JSON.stringify({ id: 1, method: "server.unsaved", params: {} }));
        ws.onmessage = (m) => {
            try {
                const r = JSON.parse(String(m.data)) as { id?: number; result?: { sessions?: unknown[]; working?: unknown } };
                if (r.id === 1) done({ unsaved: r.result?.sessions?.length ?? 0, working: typeof r.result?.working === "number" ? r.result.working : 0 });
            } catch {
                // not the answer
            }
        };
        ws.onerror = () => done(none);
    });
}

// ---------------------------------------------------------------------------
// Asking before quitting

/**
 * How long the page has to say it has the question before the system's own box asks instead. It says so before loading
 * or drawing anything, so only its current task delays it: under heavy load that was seen to reach 6 s, so a page stuck
 * in a loop is given up on after 10 (sooner if Chromium finds it unresponsive, or as the person asks to quit again).
 */
const PAGE_ACK_MS = 10_000;
/** Asked to quit again this long after the question with no word from the page: the system's box asks at once. */
const PAGE_AGAIN_MS = 2000;
let quitAsks = 0;
/** The question being put to the window, while it is (asked to quit again meanwhile: PageAsk.recheck). */
let pageAsking: PageAsk | undefined;

/** Whether to quit: asked in the window, in Cavvy's own dialog (quit-ask.ts), or in the system's box where the page can't ask. */
async function askToQuit(q: QuitQuestion): Promise<boolean> {
    if (win && !win.isDestroyed()) {
        pageAsking = askInPage(win, q, { ipc: ipcMain, fromPage: fromGui, ackMs: PAGE_ACK_MS, againMs: PAGE_AGAIN_MS, id: ++quitAsks });
        const inPage = await pageAsking.answer;
        pageAsking = undefined;
        if (inPage !== undefined) return inPage;
        problem("the window can't ask before quitting; asking in a message box");
    }
    const w = win && !win.isDestroyed() ? win : undefined;
    const o = { type: "warning" as const, message: q.title, detail: q.detail, buttons: ["Quit", "Cancel"], defaultId: 1, cancelId: 1 };
    const { response } = await (w ? dialog.showMessageBox(w, o) : dialog.showMessageBox(o));
    return response === 0;
}

async function stopServer() {
    const child = server;
    if (!child) return;
    // Asked to stop, it closes its sessions first; killed only if it hasn't exited in 9 seconds.
    const exited = new Promise<void>((r) => child.once("exit", () => r()));
    child.stdin.write("quit\n");
    const timer = setTimeout(() => child.kill("SIGKILL"), 9000);
    await exited;
    clearTimeout(timer);
}

// ---------------------------------------------------------------------------
// The window

let win: BrowserWindow | undefined;
let shown = false;
const goneAt: number[] = [];
/** How the window opened (window-state.ts): maximized or full screen once it's shown, as showing it hidden would show it early. */
let opened: WindowState | undefined;
/** Whether the window was made see-through (window-state.ts seeThroughAtOpen), and whether its page needs it to be: the next one is. */
let seeThrough = true;
let wantsSeeThrough = true;
/** The colour its page is on, as it last said. */
let ground: string | undefined;
/** Saves the window's state in a moment (keepWindowState), once it's shown. */
let saveState: (() => void) | undefined;
const host = new BrowserHost(() => win);

/** Whether the screen is locked, the Mac asleep or another user switched in: nothing of the window can be seen. */
let screenAway = false;
const awayListeners = new Set<() => void>();
let watchingAway = false;
function watchScreenAway() {
    if (watchingAway) return;
    watchingAway = true;
    // Each on its own: waking from sleep doesn't unlock the screen.
    const why = { locked: false, asleep: false, switchedOut: false };
    const set = (k: keyof typeof why, v: boolean) => () => {
        why[k] = v;
        const away = why.locked || why.asleep || why.switchedOut;
        if (screenAway === away) return;
        screenAway = away;
        for (const fn of awayListeners) fn();
    };
    powerMonitor.on("lock-screen", set("locked", true));
    powerMonitor.on("unlock-screen", set("locked", false));
    powerMonitor.on("suspend", set("asleep", true));
    powerMonitor.on("resume", set("asleep", false));
    powerMonitor.on("user-did-resign-active", set("switchedOut", true));
    powerMonitor.on("user-did-become-active", set("switchedOut", false));
}

function createWindow() {
    const saved = readWindowState();
    seeThrough = seeThroughAtOpen(saved);
    wantsSeeThrough = seeThrough;
    ground = groundColor((saved as WindowState | undefined)?.ground);
    const glass = seeThrough ? liquidGlass() : undefined;
    const state = restorable(saved, screen.getAllDisplays().map((d) => d.workArea));
    win = new BrowserWindow({
        width: state.width,
        height: state.height,
        ...(state.x !== undefined && state.y !== undefined ? { x: state.x, y: state.y } : { center: true }),
        minWidth: MIN_SIZE.width,
        minHeight: MIN_SIZE.height,
        show: false,
        title: "Cavvy",
        titleBarStyle: "hidden",
        // The lights' centre on the GUI's --top-line (26px), as the Tauri shell puts them.
        trafficLightPosition: { x: 18, y: 19 },
        transparent: seeThrough,
        // Opaque, it shows at the edges while the window is being made larger: the page says its own colour (window_ground).
        backgroundColor: seeThrough ? "#00000000" : ground ?? (nativeTheme.shouldUseDarkColors ? "#121110" : "#f4f2ee"),
        // Liquid Glass where macOS has it (added below; Electron's vibrancy would cover it), else the sidebar
        // material, as the Tauri shell does.
        ...(glass || !seeThrough ? {} : { vibrancy: "sidebar" as const, visualEffectState: "followWindow" as const }),
        webPreferences: {
            preload: join(APP, "dist/preload.cjs"),
            additionalArguments: seeThrough ? ["--cavvy-see-through"] : [],
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            spellcheck: false,
            // Cache every script on its first run, not only ones run often: the next launch skips compiling them.
            v8CacheOptions: "bypassHeatCheck",
            // The browser tabs (browser-host.ts): <webview>s only it may make, locked down as they attach.
            webviewTag: true,
        },
    });
    host.watch(win.webContents);
    win.on("resize", () => host.windowSized());
    // Whether the window can be seen and has the focus, for the page's looping motion (gui/src/lib/loops.ts): macOS
    // keeps drawing a minimized window, and a window behind a locked screen, still "visible" and focused.
    {
        const w = win;
        const tell = () => {
            if (w.isDestroyed()) return;
            const seen = !screenAway && w.isVisible() && !w.isMinimized();
            w.webContents.send("window_state", { seen, focused: seen && w.isFocused() });
        };
        for (const e of ["minimize", "restore", "hide", "show", "focus", "blur"] as const) w.on(e as "focus", tell);
        w.webContents.on("did-finish-load", tell);
        watchScreenAway();
        awayListeners.add(tell);
        w.on("closed", () => awayListeners.delete(tell));
    }
    opened = state;
    keepWindowState(win);
    if (glass) {
        const w = win;
        w.webContents.once("did-finish-load", () => glass.addView(w.getNativeWindowHandle()));
    }
    console.error(`[cavvy] window material: ${!seeThrough ? "none (opaque)" : glass ? "Liquid Glass" : "sidebar vibrancy"}`);
    win.webContents.on("preload-error", (_e, _path, error) => problem("the window's preload script failed", error));
    win.webContents.on("console-message", (e) => {
        if (e.level !== "error" && e.level !== "warning") return;
        console.error(`[gui ${e.level}] ${e.message}`);
        consoleProblem(e.level, e.message, pageTellsProblems);
    });
    // A new page hasn't said yet that it tells the app of its own problems: until it does, the console's word is kept.
    win.webContents.on("did-start-navigation", (e) => {
        if (e.isMainFrame && !e.isSameDocument) pageTellsProblems = false;
    });
    // The GUI never navigates away from itself, nor opens windows: links go to the system browser.
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (/^(https?:|mailto:)/i.test(url)) void shell.openExternal(url);
        return { action: "deny" };
    });
    win.webContents.on("will-navigate", (e, url) => {
        if (!url.startsWith(`${PAGE_ORIGIN}/`)) e.preventDefault();
    });
    win.webContents.on("render-process-gone", (_e, { reason }) => {
        if (reason === "clean-exit") return void console.error("[cavvy] the window's page is gone (clean-exit)");
        problem(`the window's page is gone (${reason})`);
        void pageGone();
    });
    // Closing it quits (window-all-closed): asked first as ⌘Q is, in the window, which stays until the answer is Quit.
    win.on("close", (e) => {
        if (quitting) return;
        e.preventDefault();
        app.quit();
    });
    win.on("closed", () => {
        win = undefined;
        host.windowGone();
    });
    win.webContents.once("did-finish-load", () => mark("loaded"));
    // Checks only: kept on top, so macOS doesn't stop drawing a test window that other windows cover.
    if (process.env.CAVVY_ELECTRON_TEST_PORT) {
        win.setAlwaysOnTop(true, "floating");
        win.once("show", () => app.focus({ steal: true }));
    }
    void win.loadURL(DEV_URL ?? `${ORIGIN}/index.html`);
    setTimeout(showWindow, SHOW_ANYWAY_MS);
}

/** The page gone, the window stays empty. The server's still working and a reload picks up where the page was; asked first if that keeps happening. */
async function pageGone() {
    const now = Date.now();
    while (goneAt.length && now - goneAt[0]! > RESTART_WINDOW_MS) goneAt.shift();
    goneAt.push(now);
    const w = win;
    if (!w || quitting) return;
    if (goneAt.length >= MAX_STARTS) {
        problem("the window's page keeps crashing; asking");
        const { response } = await dialog.showMessageBox(w, { type: "warning", message: "Reload Cavvy's window?", detail: "It keeps crashing.", buttons: ["Reload", "Quit"], defaultId: 0, cancelId: 0 });
        if (response === 1) {
            // Asked already: quitting doesn't ask again about sessions that are working.
            quitAsked = true;
            app.quit();
            return;
        }
        goneAt.length = 0;
    }
    if (!w.isDestroyed() && !quitting) w.webContents.reload();
}

function showWindow() {
    if (shown || !win) return;
    shown = true;
    mark("shown");
    // Asked to be centred, a first window has still been seen to come up mostly below the screen (why isn't known).
    if (opened && opened.x === undefined) {
        const main = screen.getPrimaryDisplay();
        const back = broughtBack(win.getBounds(), [main, ...screen.getAllDisplays().filter((d) => d.id !== main.id)].map((d) => d.workArea));
        if (back) win.setBounds(back);
    }
    win.show();
    if (opened?.maximized) win.maximize();
    if (opened?.fullscreen) win.setFullScreen(true);
    win.focus();
    // Said before it was shown (window_ground): kept now.
    saveState?.();
}

/** Shows and focuses the window, wherever it is (a second launch, a notification clicked). */
function raiseWindow() {
    if (!win) return;
    if (!shown) return showWindow();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    app.focus({ steal: true });
}

const stateFile = () => join(app.getPath("userData"), "window-state.json");

function readWindowState(): unknown {
    try {
        return JSON.parse(readFileSync(stateFile(), "utf8"));
    } catch {
        return undefined;
    }
}

/** Saves where the window is as it moves (a moment after it stops) and as it closes; maximized and full screen as they are. */
function keepWindowState(w: BrowserWindow) {
    let timer: NodeJS.Timeout | undefined;
    const save = () => {
        clearTimeout(timer);
        // Not before it's shown: hidden, it's at the size it opened at, not the one being kept.
        if (w.isDestroyed() || !shown) return;
        // The size it has when it's neither: what it goes back to.
        const b = w.getNormalBounds();
        const state: WindowState = { x: b.x, y: b.y, width: b.width, height: b.height, maximized: w.isMaximized(), fullscreen: w.isFullScreen(), seeThrough: wantsSeeThrough, ground };
        try {
            mkdirSync(dirname(stateFile()), { recursive: true });
            const tmp = `${stateFile()}.${process.pid}.tmp`;
            writeFileSync(tmp, JSON.stringify(state));
            renameSync(tmp, stateFile());
        } catch {
            // Not kept this time: it opens where it did.
        }
    };
    const later = () => {
        clearTimeout(timer);
        timer = setTimeout(save, 500);
    };
    for (const e of ["resize", "move", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"] as const) w.on(e as "resize", later);
    w.on("close", save);
    saveState = later;
}

/** The menu bar: the app's, editing (so ⌘C and the rest work in the page), and the window's. Developer tools only from the repo. */
function appMenu() {
    const template: MenuItemConstructorOptions[] = [
        { role: "appMenu" },
        { role: "editMenu" },
        { label: "View", submenu: [{ role: "togglefullscreen" }, ...(app.isPackaged ? [] : [{ type: "separator" as const }, { role: "reload" as const }, { role: "toggleDevTools" as const }])] },
        { role: "windowMenu" },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

interface LiquidGlass {
    isGlassSupported(): boolean;
    addView(handle: Buffer, options?: { cornerRadius?: number; tintColor?: string }): number;
}

/** macOS 26's Liquid Glass (Apple's NSGlassEffectView, through electron-liquid-glass), where there is one. */
function liquidGlass(): LiquidGlass | undefined {
    if (process.platform !== "darwin" || process.env.CAVVY_ELECTRON_GLASS === "0") return undefined;
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const glass = require("electron-liquid-glass") as LiquidGlass;
        return glass.isGlassSupported() ? glass : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Checks only (with CAVVY_ELECTRON_METRICS): a line written to <metrics file>.cmd does to the window what a person's
 * use of their desktop does: minimize/restore, hide/show, cover/uncover (another window over it), and quit (as ⌘Q, wherever the window is).
 */
function testWindowCommands() {
    const file = process.env.CAVVY_ELECTRON_METRICS;
    if (!file) return;
    let cover: BrowserWindow | undefined;
    setInterval(() => {
        let cmd = "";
        try {
            cmd = readFileSync(`${file}.cmd`, "utf8").trim();
            rmSync(`${file}.cmd`);
        } catch {
            return;
        }
        if (!win) return;
        if (cmd === "minimize") win.minimize();
        else if (cmd === "restore") win.restore();
        else if (cmd === "hide") win.hide();
        else if (cmd === "show") win.show();
        else if (cmd === "quit") app.quit();
        else if (cmd === "cover") {
            cover = new BrowserWindow({ ...win.getBounds(), backgroundColor: "#202020", show: true, focusable: true });
            cover.focus();
        } else if (cmd === "uncover") {
            cover?.close();
            cover = undefined;
            win.focus();
        }
    }, 200).unref();
}

// ---------------------------------------------------------------------------
// The GUI's bridge (preload.ts). Only the main window's page may use it.

/** The window's picture from just before it loaded again, and how long it's worth showing. */
let held: { picture: string; at: number } | undefined;
/** Counts pictures asked for and given: one that's ready only after the page it was for has asked is nobody's. */
let holding = 0;
const HELD_MS = 5000;

const fromGui = (e: IpcMainEvent | IpcMainInvokeEvent) => win !== undefined && e.sender === win.webContents && e.senderFrame?.url.startsWith(`${PAGE_ORIGIN}/`) === true;

function bridge() {
    const voice = dictation(join(app.isPackaged ? process.resourcesPath : APP, "voice"), app.getPath("userData"));
    app.on("will-quit", voice.dispose);
    ipcMain.handle("dictation", (e, action: string, data?: Uint8Array) => {
        if (!fromGui(e) || e.senderFrame !== e.sender.mainFrame || process.platform !== "darwin" || process.arch !== "arm64") throw new Error("refused");
        switch (action) {
            case "installed": return voice.installed();
            case "install": return voice.install();
            case "warm": return voice.warm();
            case "stop": return voice.stop();
            case "transcribe": if (data) return voice.transcribe(data);
        }
        throw new Error("Unknown dictation request");
    });
    ipcMain.handle("sidecar_info", (e) => (fromGui(e) ? sidecarInfo() : Promise.reject(new Error("refused"))));
    ipcMain.on("window_ready", (e) => fromGui(e) && showWindow());
    ipcMain.on("problem", (e, p: unknown) => fromGui(e) && windowProblem(p));
    ipcMain.on("file_edits", (e, n: unknown) => {
        if (fromGui(e)) fileEdits = typeof n === "number" && n > 0 ? n : 0;
    });
    ipcMain.on("problems_watched", (e) => {
        if (fromGui(e)) pageTellsProblems = true;
    });
    // The window is about to load again to show another machine (preload.ts reloadHeld): its picture as it is, for
    // the page that comes to keep on screen until its own is ready. Kept a few seconds, given once.
    ipcMain.handle("hold_frame", async (e) => {
        if (!fromGui(e) || !win) return;
        held = undefined;
        const mine = ++holding;
        const shot = await win.webContents.capturePage();
        if (mine === holding && !shot.isEmpty()) held = { picture: shot.toDataURL(), at: Date.now() };
    });
    // Asked by the preload of the page that's loading. The picture never leaves the preload.
    ipcMain.on("held_frame", (e) => {
        e.returnValue = fromGui(e) && held && Date.now() - held.at < HELD_MS ? held.picture : null;
        held = undefined;
        holding++;
    });
    ipcMain.on("focus_window", (e) => fromGui(e) && raiseWindow());
    ipcMain.handle("open_external", (e, url: string) => {
        if (fromGui(e) && typeof url === "string" && /^(https?:|mailto:)/i.test(url)) return shell.openExternal(url);
    });
    ipcMain.handle("reveal_path", (e, path: string) => {
        if (fromGui(e) && typeof path === "string" && existsSync(path)) shell.showItemInFolder(path);
    });
    // A photo the page can't draw (HEIC, TIFF) as JPEG, for the composer to attach as an image: macOS's sips opens them
    // (Electron 45's nativeImage doesn't, measured).
    ipcMain.handle("convert_image", async (e, bytes: unknown) => {
        if (process.platform !== "darwin" || !fromGui(e) || !(bytes instanceof Uint8Array) || bytes.length > 20 * 1024 * 1024) return undefined;
        const head = Buffer.from(bytes.subarray(0, 12));
        const ext = head.subarray(4, 8).toString("latin1") === "ftyp" ? "heic" : /^(II\*\0|MM\0\*)/.test(head.subarray(0, 4).toString("latin1")) ? "tiff" : undefined;
        if (!ext) return undefined;
        const dir = mkdtempSync(join(tmpdir(), "cavvy-image-"));
        try {
            const from = join(dir, `image.${ext}`);
            const to = join(dir, "image.jpg");
            writeFileSync(from, bytes);
            const sips = (args: string[]) =>
                new Promise<{ ok: boolean; out: string }>((done) => {
                    const p = spawn("/usr/bin/sips", args, { stdio: ["ignore", "pipe", "ignore"] });
                    let out = "";
                    p.stdout.on("data", (d: Buffer) => (out += d.toString()));
                    const timer = setTimeout(() => p.kill(), 20_000);
                    p.on("error", () => (clearTimeout(timer), done({ ok: false, out })));
                    p.on("exit", (code) => (clearTimeout(timer), done({ ok: code === 0, out })));
                });
            let ok = (await sips(["-s", "format", "jpeg", "-s", "formatOptions", "88", from, "--out", to])).ok;
            // Its longest side at most 4096 (about the most a model takes in; a 48-megapixel photo stays under the image
            // cap), never made larger: -Z alone scales a small one up.
            const size = ok ? (await sips(["-g", "pixelWidth", "-g", "pixelHeight", to])).out : "";
            const longest = Math.max(...[...size.matchAll(/pixel(?:Width|Height): (\d+)/g)].map((m) => Number(m[1])));
            if (ok && longest > 4096) ok = (await sips(["-Z", "4096", to])).ok;
            return ok && existsSync(to) ? new Uint8Array(readFileSync(to)) : undefined;
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
    ipcMain.on("set_theme", (e, scheme: string) => {
        if (fromGui(e) && (scheme === "light" || scheme === "dark")) nativeTheme.themeSource = scheme;
    });
    // Whether the desktop shows through the page, and the colour it's painted on (preload.ts).
    ipcMain.on("window_ground", (e, through: unknown, color: unknown) => {
        if (!fromGui(e) || typeof through !== "boolean") return;
        const c = groundColor(color);
        if (!seeThrough && c) win!.setBackgroundColor(c);
        if (through === wantsSeeThrough && c === ground) return;
        wantsSeeThrough = through;
        ground = c;
        saveState?.();
    });
    // Settings → Window: Glass asked of an opaque window. Asked first as any quit is.
    ipcMain.on("restart", (e) => {
        if (fromGui(e)) void confirmQuit().then((yes) => (reopens = yes));
    });
    ipcMain.on("browser_shown", (e, keys: unknown) => {
        if (fromGui(e) && Array.isArray(keys)) host.shown(keys.filter((k): k is string => typeof k === "string"));
    });
    ipcMain.on("browser_back", (e, seen: unknown) => {
        if (fromGui(e)) host.back(typeof seen === "number" ? seen : undefined);
    });
    ipcMain.on("browser_devtools", (e, key: unknown, pane: unknown) => {
        const p = pane as Partial<Record<"x" | "y" | "width" | "height", unknown>> | undefined;
        const rect = p && [p.x, p.y, p.width, p.height].every((n) => typeof n === "number" && Number.isFinite(n)) ? (p as { x: number; y: number; width: number; height: number }) : undefined;
        if (fromGui(e) && typeof key === "string") host.devTools(key, rect);
    });
    ipcMain.handle("browser_painted", (e, key: unknown, size: { width: number; height: number }) => {
        if (!fromGui(e) || typeof key !== "string" || !size || ![size.width, size.height].every((n) => Number.isFinite(n) && n > 0)) return false;
        return host.painted(key, size);
    });
    ipcMain.on("browser_page_focus", (e, key: unknown, what: unknown) => {
        if (fromGui(e) && typeof key === "string" && (what === "keep" || what === "restore")) host.pageFocus(key, what);
    });
    ipcMain.on("browser_sized", (e, key: string, size: { width: number; height: number; scale: number }) => {
        if (fromGui(e) && typeof key === "string" && size && [size.width, size.height, size.scale].every((n) => Number.isFinite(n) && n > 0)) host.sized(key, size);
    });
}

/** The quit being decided (its cost being read, or a question up): a second quit gets its answer. */
let asking: Promise<boolean> | undefined;
/**
 * Files with unsaved edits in the window's Files tab, as its page last said (preload.ts fileEdits). Kept while the
 * window loads again: the edits come over the reload (gui/src/state/file-panel.ts), and the page that comes says how
 * many once it has them.
 */
let fileEdits = 0;

/**
 * Quits, closing the sessions first; asked first only when work would be lost: a session whose latest work couldn't
 * be saved (a full disk), or sessions on this computer that are working (a server's carry on without the app). An
 * update's restart asked about working sessions before it began (UpdateAction), so it asks only about unsaved work.
 * Whether it's quitting.
 */
function confirmQuit(forUpdate = false): Promise<boolean> {
    if (quitting) return Promise.resolve(true);
    // Asked already (a second ⌘Q, the window closed meanwhile): the question that's up is the one answered, as long
    // as the window still answers.
    if (asking) {
        if (win && !win.isDestroyed()) raiseWindow();
        pageAsking?.recheck();
        return asking;
    }
    return (asking = decideQuit(forUpdate).finally(() => (asking = undefined)));
}

async function decideQuit(forUpdate: boolean): Promise<boolean> {
    const question = quitQuestion({ ...(await quitCost()), edits: fileEdits, asked: quitAsked, forUpdate });
    if (question && !(await askToQuit(question))) {
        // Its last window closed to quit: it comes back, so the work can still be saved, or watched (shown once its
        // page is ready, as at launch).
        if (!win || win.isDestroyed()) {
            shown = false;
            createWindow();
        }
        return false;
    }
    quitting = true;
    host.close();
    void stopServer().finally(() => app.quit());
    return true;
}

/** Quitting to open again (Settings → Window's Restart). */
let reopens = false;
/**
 * When a quit for an update was last asked for: what puts it in place opens Cavvy again itself, and the old build opened
 * meanwhile would be in its way. It waits ten minutes for the quit (release-update.ts), and the question can be up longer.
 */
let updateAsked = -Infinity;
const UPDATE_WAITS_MS = 10 * 60_000;

async function quitForUpdate() {
    const child = server;
    updateAsked = performance.now();
    if (await confirmQuit(true)) return;
    updateAsked = -Infinity;
    child?.stdin.write("restart-cancelled\n");
}

// ---------------------------------------------------------------------------

watchProblems(app.getVersion());
if (!app.requestSingleInstanceLock()) app.quit();
else {
    // A second launch focuses the window that's already open, even before the page has asked (it may never).
    app.on("second-instance", () => raiseWindow());
    // Started now, not once Electron is ready: the window waits on it first, and it doesn't need Electron.
    startServer();
    app.whenReady().then(() => {
        mark("ready");
        testWindowCommands();
        startMetrics({ ui: () => (win && !win.webContents.isDestroyed() ? win.webContents.getOSProcessId() : undefined), tabs: () => host.pids(), server: () => ({ pid: server?.pid, port: info?.port, token: info?.token }), extra: () => ({ tabs: host.stats, mainHeapMB: Math.round(process.memoryUsage().heapUsed / 1048576), mainRssMB: Math.round(process.memoryUsage().rss / 1048576) }) });
        protocol.handle(SCHEME, async (req) => {
            const url = new URL(req.url);
            const file = normalize(join(GUI, decodeURIComponent(url.pathname)));
            if (url.host !== "app" || !file.startsWith(GUI + sep) || !existsSync(file)) return new Response("Not found", { status: 404 });
            const res = await net.fetch(pathToFileURL(file).toString());
            const headers = new Headers(res.headers);
            headers.set("Content-Security-Policy", CSP);
            return new Response(res.body, { status: res.status, headers });
        });
        app.setAboutPanelOptions({ applicationName: "Cavvy", applicationVersion: app.getVersion(), copyright: "MIT License", website: "https://cavvy.dev" });
        appMenu();
        bridge();
        createWindow();
    });
    app.on("window-all-closed", () => app.quit());
    app.on("will-quit", () => reopens && performance.now() - updateAsked > UPDATE_WAITS_MS && app.relaunch());
    app.on("before-quit", (e) => {
        if (quitting) return;
        e.preventDefault();
        void confirmQuit();
    });
}
