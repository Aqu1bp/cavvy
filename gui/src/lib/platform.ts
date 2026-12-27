// Where the GUI runs: the desktop app (Electron, or the Tauri one it replaces) or a browser tab opened by
// `cavvy gui`. Everything that differs between the two lives here.

import type { Credentials } from "./rpc";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface QuitAsk {
    id: number;
    title: string;
    detail: string;
    /** Put it up (the app says so once the page has said it has it, and only then). Without: just say it has it. */
    show?: boolean;
}

/** The Electron desktop app's bridge (desktop-electron/src/preload.ts). */
export interface ElectronBridge {
    sidecarInfo(): Promise<{ port: number; token: string }>;
    windowReady(): void;
    /** Loads the window again with its picture kept on screen until the new page is ready (going to another machine). */
    reloadHeld?(): void;
    /** Whether the desktop can show through this window (Settings → Window): made so, it can't become so later. */
    seeThrough?: boolean;
    /** Quits, asking first as ⌘Q does, and opens again. */
    restart?(): void;
    /** Shows and focuses the window (a notification clicked). */
    focusWindow(): void;
    openExternal(url: string): Promise<void>;
    revealPath(path: string): Promise<void>;
    setTheme(scheme: "light" | "dark"): void;
    /**
     * The app's browser tabs to keep as webviews (components/BrowserHostLayer.tsx), and who has the keyboard in one
     * (lib/page-focus.ts): `focused` when a tab's page holds the window's keyboard after something the agent did to
     * it, `person` when the person presses (`press`), types or scrolls in one. Returns how to stop.
     */
    onBrowser(fn: (e: { type: "create"; key: string; partition: string } | { type: "ready"; key: string; targetId: string } | { type: "destroy"; key: string } | { type: "sleep"; key: string; asleep: boolean } | { type: "canvas"; key: string; color: string } | { type: "size"; key: string; size?: { width: number; height: number } } | { type: "focused"; key: string } | { type: "person"; key: string; press: boolean; seq?: number } | { type: "framed"; key: string; framed: boolean } | { type: "left"; key: string } | { type: "refocus"; key: string } | { type: "find"; key: string } | { type: "reload"; key: string }) => void): () => void;
    /** Opens a tab's page's DevTools, in a window of their own placed clear of `pane` (the Browser pane's box) where it can be. */
    browserDevTools?(key: string, pane?: { x: number; y: number; width: number; height: number }): void;
    /** The person is back in the window (a press or focus of theirs there): no page is theirs any more. */
    browserBack(seen: number): void;
    /** These tabs are on screen now (a pane, the floating view): the app keeps them awake (never frozen). */
    /** Whether the window can be seen (not minimized or hidden) and has the focus, each time either changes. */
    onWindowState?(fn: (s: { seen: boolean; focused: boolean }) => void): () => void;
    /** The app asks whether to quit (sessions working, work unsaved): components/QuitDialog.tsx shows it when told to. `end`: drop it. */
    onQuitAsk?(fn: (q: QuitAsk | { id: number; end: true }) => void): () => void;
    /** The page has the question ("asked", at once), then its answer, or "unable": it couldn't put it up. */
    quitReply?(id: number, answer: "asked" | "quit" | "cancel" | "unable"): void;
    /** How many files have unsaved edits in the Files tab (state/file-panel.ts): the app asks before quitting while any do. */
    fileEdits?(n: number): void;
    /** Something went wrong in the window's code: the app keeps it (src/util/problems.ts). */
    problem?(p: { message: string; session?: string }): void;
    /** The window tells the app of what nothing caught from now on (lib/problems.ts). */
    problemsWatched?(): void;
    browserShown(keys: string[]): void;
    /** A tab's webview has this size now: its page's real viewport. */
    browserSized(key: string, size: { width: number; height: number; scale: number }): void;
    /** Resolves once a tab's page has laid itself out at its webview's size and drawn at it (false: not within a moment). */
    browserPainted?(key: string, size: { width: number; height: number }): Promise<boolean>;
    /** Where the person was in the tab's page, kept as its find bar opens and gone back to as it closes. */
    browserPageFocus?(key: string, what: "keep" | "restore"): void;
}

export const electron: ElectronBridge | undefined = typeof window !== "undefined" ? (window as unknown as { cavvyDesktop?: ElectronBridge }).cavvyDesktop : undefined;
export const isElectron = electron !== undefined;
/** The phone's app (mobile/), whose sessions are all another machine's. A constant: the window's build leaves out what's only for it. */
export const isPhone = false;

// The window loads these screens with their state on first use. The phone
// provides the same actions without loading any desktop views.
export const serversUi = () => import("../components/Servers");
export const setupUi = () => import("../components/Setup");
export const themeEvents = () => import("../components/ThemeBackdrop");


export const MACHINE_KEY = "cavvy.machine";
/**
 * The server this window works on (lib/machines.ts); undefined: this computer. Only the desktop app's windows can
 * be on a server. It's fixed for the page's life: switching reloads the window.
 */
export const machine: string | undefined = (() => {
    if (!isElectron) return undefined;
    try {
        return sessionStorage.getItem(MACHINE_KEY) || undefined;
    } catch {
        return undefined;
    }
})();

/** The desktop app, either shell: a window of its own, the server beside it, native dialogs. */
export const isDesktop = isTauri || isElectron;

export type Os = "macos" | "windows" | "linux" | "other";
export const os: Os = (() => {
    const p = `${navigator.platform} ${navigator.userAgent}`.toLowerCase();
    if (p.includes("mac")) return "macos";
    if (p.includes("win")) return "windows";
    if (p.includes("linux") || p.includes("x11")) return "linux";
    return "other";
})();

export const mod = os === "macos" ? "⌘" : "Ctrl";
export const isMod = (e: KeyboardEvent | MouseEvent) => (os === "macos" ? e.metaKey : e.ctrlKey);

const TOKEN_KEY = "cavvy.token";
const WINDOW_KEY = "cavvy.window";

let memoryWindow: string | undefined;
/**
 * This window's secret key (128 random bits): its terminals belong to it.
 * Kept in sessionStorage, like the token, so a reload keeps it and a new
 * window gets its own (a duplicated tab gets a copy, which the server handles).
 */
export function windowKey(): string {
    if (memoryWindow) return memoryWindow;
    let key: string | null | undefined;
    try {
        key = sessionStorage.getItem(WINDOW_KEY);
    } catch {
        key = memoryWindow;
    }
    if (key && /^[0-9a-f]{32}$/.test(key)) return memoryWindow = key;
    key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    try {
        sessionStorage.setItem(WINDOW_KEY, key);
    } catch {
        memoryWindow = key;
    }
    return memoryWindow = key;
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<T>(cmd, args);
}

/**
 * Runs a window command at once, inside the event that asks for it: moving the window needs the
 * press still current, so it can't wait for the API module to load (tauriInvoke's import).
 */
export function windowCommand(cmd: string): Promise<unknown> {
    return (window as unknown as { __TAURI_INTERNALS__: { invoke(cmd: string): Promise<unknown> } }).__TAURI_INTERNALS__.invoke(cmd);
}

let windowShown = !isDesktop;
/**
 * The desktop window is created hidden, so its glass never shows only the desktop behind it:
 * the app shows it once the first screen is drawn (or after a while, whatever there is).
 */
export function showWindow() {
    if (windowShown) return;
    windowShown = true;
    if (electron) return electron.windowReady();
    void tauriInvoke("window_ready").catch(() => undefined);
}

/** Whether the window is on screen yet (in a browser, it always is). */
export const isWindowShown = () => windowShown;

/** How to reach the server: ask the desktop app, use the dev server's settings, or trade the link's code. */
export async function credentials(): Promise<Credentials | undefined> {
    if (electron) {
        const info = await electron.sidecarInfo();
        return { url: `ws://127.0.0.1:${info.port}/ws`, token: info.token };
    }
    if (isTauri) {
        const info = await tauriInvoke<{ port: number; token: string }>("sidecar_info");
        return { url: `ws://127.0.0.1:${info.port}/ws`, token: info.token };
    }
    const devUrl = import.meta.env.VITE_CAVVY_URL as string | undefined;
    const devToken = import.meta.env.VITE_CAVVY_TOKEN as string | undefined;
    if (devUrl && devToken) return { url: devUrl, token: devToken };

    const hash = new URLSearchParams(location.hash.slice(1));
    const code = hash.get("code");
    const direct = hash.get("token");
    if (code || direct) history.replaceState(null, "", location.pathname + location.search);
    if (direct) storeToken(direct);
    if (code) {
        const res = await fetch("./auth/exchange", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
        const body = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
        if (body.token) storeToken(body.token);
        else throw new Error(body.error ?? "This link has expired.");
    }
    const token = readToken();
    if (!token) return undefined;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return { url: `${proto}//${location.host}/ws`, token };
}

function storeToken(t: string) {
    try {
        sessionStorage.setItem(TOKEN_KEY, t);
    } catch {
        memoryToken = t;
    }
}

let memoryToken: string | undefined;
function readToken(): string | undefined {
    try {
        return sessionStorage.getItem(TOKEN_KEY) ?? memoryToken;
    } catch {
        return memoryToken;
    }
}

export function forgetToken() {
    try {
        sessionStorage.removeItem(TOKEN_KEY);
    } catch {
        memoryToken = undefined;
    }
}

export async function openExternal(url: string) {
    if (!/^(https?:|mailto:)/i.test(url)) return;
    if (electron) return electron.openExternal(url);
    if (isTauri) {
        const { openUrl } = await import("@tauri-apps/plugin-opener");
        await openUrl(url);
    } else window.open(url, "_blank", "noopener,noreferrer");
}

export async function revealPath(path: string) {
    if (electron) return electron.revealPath(path);
    if (!isTauri) return;
    const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
    await revealItemInDir(path);
}

export const canReveal = isDesktop && !machine;

export async function copyText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        return ok;
    }
}

let notifyAllowed: boolean | undefined;

/** A system notification, if the user allows them. */
/**
 * A desktop notification. `tag` names what it's about: a browser replaces an earlier one with the same tag
 * rather than adding another. The desktop app passes it on as the notification's id and thread, which only
 * Linux uses (tauri-plugin-notification 2.7 ignores both on macOS and Windows): callers gather bursts instead.
 * `id`: the session it is about, for the phone, whose notifications outlive the app.
 */
export async function notify(title: string, body: string, onClick?: () => void, opts: { tag?: string; id?: string } = {}) {
    if (isTauri) {
        try {
            const n = await import("@tauri-apps/plugin-notification");
            if (notifyAllowed === undefined) notifyAllowed = (await n.isPermissionGranted()) || (await n.requestPermission()) === "granted";
            if (notifyAllowed) n.sendNotification({ title, body, ...(opts.tag ? { id: tagId(opts.tag), group: opts.tag } : {}) });
        } catch {
            // notifications unavailable
        }
        return;
    }
    if (typeof Notification === "undefined") return;
    if (Notification.permission === "default") await Notification.requestPermission().catch(() => undefined);
    if (Notification.permission !== "granted") return;
    const note = new Notification(title, { body, silent: false, ...(opts.tag ? { tag: opts.tag } : {}) });
    note.onclick = () => {
        // The page alone can't bring the desktop app's window forward.
        if (electron) electron.focusWindow();
        else window.focus();
        onClick?.();
        note.close();
    };
}

/** A tag as a notification id (a 32-bit integer). */
export function tagId(tag: string): number {
    let h = 0;
    for (let i = 0; i < tag.length; i++) h = (Math.imul(h, 31) + tag.charCodeAt(i)) | 0;
    return h;
}

/** Match the native window chrome (title bar, traffic lights) to the app's light or dark theme. */
export async function setNativeTheme(scheme: "light" | "dark") {
    if (electron) return electron.setTheme(scheme);
    if (!isTauri) return;
    try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        await getCurrentWindow().setTheme(scheme);
    } catch {
        // older webviews or a missing permission: the chrome keeps the system theme
    }
}

/** The app window has focus (for deciding whether to notify). */
export function focused(): boolean {
    return document.visibilityState === "visible" && document.hasFocus();
}
