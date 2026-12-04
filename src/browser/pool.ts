// The browser of one project folder: a single Chrome process, shared by every session open there, with a profile of
// its own that keeps logins between runs. It starts on the first page anyone opens and ends when the last session
// lets go of it, after a while with nobody using it, or when it dies (the next page starts a new one). Sessions own
// the tabs they open (session.ts); this owns the process, the connection and the tabs' plumbing.

import { redact } from "../util/redact";
import { release } from "os";
import { join, resolve } from "path";
import { projectStateDir } from "../config/paths";
import { browserSettings, type Settings } from "../config/settings";
import { CdpClient, CdpError } from "./cdp";
import { cachedChrome, chromeIdentity, launchChrome, type ChromeIdentity, type ChromeProcess } from "./chrome";
import { desktopHost, type HostedChromeProcess } from "./host";
import type { BrowserProxy, ProxyLease } from "../servers/socks";
import type { Owner } from "./control";
import { BrowserError, Page, type PageHooks, type Viewport } from "./page";
import type { BrowserApproval } from "./url-policy";

/** What the pool asks of a session: the tabs it owns. */
export interface PoolClient {
    hooks: PageHooks;
    /** The size a new tab opens at. */
    viewport(): Viewport;
    /** A page one of its tabs (`opener`) opened (window.open): true, now one of its tabs; false, the pool closes it (too many tabs, or the session is ending). */
    adopt(page: Page, opener: Page): boolean;
    /** Why the permission rules keep a page from being at this address, if they do (a page's own navigations aren't asked about). */
    refuse(url: string, approved?: BrowserApproval): string | undefined;
    /** A tab went away on its own (the page closed itself). */
    closed(page: Page): void;
    /** The browser is gone, with every tab. `crashed`: it wasn't meant to end. */
    lost(crashed: boolean): void;
    /** A person is looking at one of its tabs. */
    watching(): boolean;
    /** A call is using the browser now (a long wait, a slow page). */
    busy(): boolean;
    /** The desktop app reports one of this client's tabs is on screen or in use (keeps guest sessions alive). */
    inUse?(): void;
}

export interface PoolOptions {
    root: string;
    settings: () => Settings;
    /** Explicit profile key (for a server's lent browser, derived from the server's name on the Mac). */
    profile?: string;
    /** Whether file: URLs inside `root` may open (false for a lent browser). */
    allowFile?: boolean;
    /** SOCKS5 proxy lease for a lent server browser: acquired on launch, released when no lent tabs remain. */
    proxy?: BrowserProxy;
    /** With nobody using it this long, the browser ends (default 10 minutes). */
    idleMs?: number;
    /** How long the browser has to start (default one minute: a cold first start can be slow). */
    startupMs?: number;
}

const IDLE_MS = 10 * 60_000;
/** Where a page may be attached from: the pool asks to be told of pages, and holds them until the code that made them asks. */
interface Attachment {
    sessionId: string;
    info: { targetId: string; type: string; openerId?: string; url: string };
}

export class BrowserPool {
    /** Sessions using it; it ends when the last lets go. */
    clients = new Set<PoolClient>();
    disposed = false;
    private chrome?: HostedChromeProcess;
    private cdp?: CdpClient;
    private proxyLease?: ProxyLease;
    private unsubProxy?: () => void;
    private opening = 0;
    /** The browser is the desktop app's: its tabs are views in the window, sized by the window, not emulated. */
    hosted = false;
    /** What the pages say they are to sites (chromeIdentity), for the running browser. */
    private identity?: ChromeIdentity;
    private starting?: Promise<CdpClient>;
    private abort = new AbortController();
    private pages = new Map<string, { page: Page; client: PoolClient }>();
    /** Pages the browser attached that no one has taken yet (the one it opens with, or one just made). */
    private attached = new Map<string, Attachment>();
    private attachWaiters = new Map<string, { resolve: (a: Attachment) => void; reject: (e: Error) => void }>();
    private idleTimer?: ReturnType<typeof setTimeout>;

    constructor(readonly o: PoolOptions) {}

    get root(): string {
        return this.o.root;
    }

    /** Whether the browser process is up. */
    get running(): boolean {
        return this.cdp !== undefined && !this.cdp.closed;
    }

    get launching(): boolean {
        return this.starting !== undefined;
    }

    get pid(): number | undefined {
        return this.chrome?.pid;
    }

    /** Pool registry key: explicit profile (server:<name>) or resolved project root. */
    get key(): string {
        return this.o.profile ?? this.o.root;
    }

    /** Opens a tab for `client`, starting the browser if need be. */
    async openPage(client: PoolClient, owner: Owner): Promise<Page> {
        this.opening++;
        try {
            const cdp = await this.connect();
            this.touch();
            // Independent windows stay visible when another session activates its page; cookies/profile are still shared.
            const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", newWindow: true });
            const attachment = await this.attachment(targetId);
            try {
                const page = await this.setUp(cdp, attachment, client, owner);
                await cdp.send("Runtime.runIfWaitingForDebugger", {}, attachment.sessionId);
                return page;
            } catch (e) {
                this.pages.delete(targetId);
                await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
                throw e;
            }
        } finally {
            this.opening--;
            if (this.o.proxy && this.pages.size === 0 && this.opening === 0 && this.running) void this.closeIdleProxy();
        }
    }

    private async setUp(cdp: CdpClient, a: Attachment, client: PoolClient, owner: Owner): Promise<Page> {
        const page = await Page.attach(cdp, a.sessionId, a.info.targetId, { root: this.o.root, allowFile: this.o.allowFile, viewport: client.viewport(), owner, hooks: client.hooks, identity: this.identity, hosted: this.hosted, refuse: (url, approved) => client.refuse(url, approved) });
        this.pages.set(a.info.targetId, { page, client });
        return page;
    }

    /** Closes a tab. */
    async closePage(page: Page) {
        if (!this.pages.delete(page.targetId)) return;
        page.dispose();
        await this.cdp?.send("Target.closeTarget", { targetId: page.targetId }).catch(() => undefined);
        if (this.o.proxy && this.pages.size === 0 && this.opening === 0) await this.closeIdleProxy();
    }

    /** Brings a tab to the front: a tab behind another is hidden, and a hidden page gets no frames, runs timers slowly and has its dialogs suppressed. */
    async activate(page: Page) {
        await this.cdp?.send("Target.activateTarget", { targetId: page.targetId }).catch(() => undefined);
    }

    /** A session is done with its tabs and with the pool; the last one out ends the browser. */
    async release(client: PoolClient) {
        for (const [id, p] of [...this.pages]) {
            if (p.client !== client) continue;
            this.pages.delete(id);
            p.page.dispose();
            await this.cdp?.send("Target.closeTarget", { targetId: id }).catch(() => undefined);
        }
        this.clients.delete(client);
        if (this.o.proxy && this.pages.size === 0 && this.opening === 0) await this.closeIdleProxy();
    }

    /** A proxied server browser with no open tabs left stops its channel and SOCKS forward without marking clients lost. */
    private async closeIdleProxy() {
        const chrome = this.chrome;
        const cdp = this.cdp;
        if (!chrome || !cdp || this.pages.size > 0 || this.opening > 0) return;
        this.chrome = undefined;
        this.cdp = undefined;
        clearTimeout(this.idleTimer);
        this.releaseProxy();
        cdp.close();
        await chrome.stop();
    }

    private releaseProxy() {
        this.unsubProxy?.();
        this.unsubProxy = undefined;
        this.proxyLease?.release();
        this.proxyLease = undefined;
    }

    /** A call is using the browser: it isn't idle. */
    touch() {
        clearTimeout(this.idleTimer);
        if (!this.running || this.disposed) return;
        this.idleTimer = setTimeout(() => {
            if ([...this.clients].some((c) => c.watching() || c.busy())) this.touch();
            else void this.shutdown(false);
        }, this.o.idleMs ?? IDLE_MS);
        this.idleTimer.unref?.();
    }

    // -----------------------------------------------------------------------
    // The process

    private connect(): Promise<CdpClient> {
        if (this.disposed) return Promise.reject(new BrowserError("The browser is shutting down."));
        if (this.cdp && !this.cdp.closed) return Promise.resolve(this.cdp);
        return (this.starting ??= this.launch().finally(() => {
            this.starting = undefined;
        }));
    }

    private async launch(): Promise<CdpClient> {
        const profile = this.o.profile ?? join(projectStateDir(this.o.root), "browser");
        // In the desktop app, its own Chromium: the tabs are views in its window (host.ts).
        const host = desktopHost();
        // A lent server browser MUST run in the desktop app's proxied partition: never fall back to an unproxied Chrome.
        if (!host && this.o.proxy) throw new BrowserError("The desktop app's browser isn't connected on your Mac.");
        let lease: ProxyLease | undefined;
        let chrome: HostedChromeProcess;
        if (host) {
            if (this.o.proxy) {
                try {
                    lease = await this.o.proxy.acquire();
                } catch (e) {
                    throw new BrowserError(`Couldn't open the browser tunnel to the server: ${(e as Error).message}`);
                }
                // Host may have gone away while SSH was opening.
                const nowHost = desktopHost();
                if (!nowHost || this.disposed) {
                    lease.release();
                    throw new BrowserError(this.disposed ? "The browser is shutting down." : "The desktop app's browser isn't connected on your Mac.");
                }
                chrome = nowHost.open(profile, { proxy: lease.url, noFiles: this.o.allowFile === false });
            } else {
                chrome = host.open(profile, this.o.allowFile === false ? { noFiles: true } : undefined);
            }
        } else {
            const found = cachedChrome(browserSettings(this.o.settings()).executable);
            if (!found.ok) throw new BrowserError(found.error);
            try {
                chrome = await launchChrome({ executable: found.path, profile, headless: browserSettings(this.o.settings()).headless, startupMs: this.o.startupMs, signal: this.abort.signal });
            } catch (e) {
                throw new BrowserError(`The browser didn't start: ${(e as Error).message}`);
            }
        }
        this.hosted = host !== undefined;
        const failed = async (e: unknown, cdp?: CdpClient): Promise<never> => {
            cdp?.close();
            lease?.release();
            await chrome.stop();
            throw new BrowserError(`The browser didn't start: ${(e as Error).message}`);
        };
        const cdp = chrome.cdp;
        try {
            this.listen(cdp);
            cdp.onClose(() => void this.lost(chrome, cdp, true));
            // Every new page waits for the pool to set it up (URL policy and the rest) before it loads anything.
            await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }, { exclude: true }] });
            // Titles and addresses of the pages, as they change (for the pane's tab strip).
            await cdp.send("Target.setDiscoverTargets", { discover: true });
            // A page can't put files on the disk: a download is refused, and told to the tab it came from.
            await cdp.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
            const { userAgent } = await cdp.send<{ userAgent: string }>("Browser.getVersion");
            this.identity = chromeIdentity(userAgent ?? "", { platform: process.platform, arch: process.arch, release: release() });
        } catch (e) {
            return failed(e, cdp);
        }
        if (this.disposed) {
            cdp.close();
            lease?.release();
            await chrome.stop();
            throw new BrowserError("The browser is shutting down.");
        }
        this.chrome = chrome;
        this.cdp = cdp;
        if (lease) {
            this.proxyLease = lease;
            this.unsubProxy = lease.onUrl((url) => chrome.setProxy?.(url));
        }
        void chrome.exited.then(() => this.lost(chrome, cdp, true));
        this.touch();
        return cdp;
    }

    private listen(cdp: CdpClient) {
        // The desktop app's: a tab there is on screen, or the person is using it (desktop-electron/src/browser-host.ts).
        cdp.on("Cavvy.inUse", (p?: { targetIds?: unknown }) => {
            this.touch();
            if (Array.isArray(p?.targetIds)) {
                const seen = new Set<PoolClient>();
                for (const id of p.targetIds) {
                    const client = typeof id === "string" ? this.pages.get(id)?.client : undefined;
                    if (client && !seen.has(client)) {
                        seen.add(client);
                        client.inUse?.();
                    }
                }
            } else {
                for (const c of this.clients) c.inUse?.();
            }
        });
        cdp.on("Target.attachedToTarget", (p: { sessionId: string; targetInfo: Attachment["info"] }) => {
            const a: Attachment = { sessionId: p.sessionId, info: p.targetInfo };
            if (a.info.type !== "page") return;
            const opener = a.info.openerId ? this.pages.get(a.info.openerId) : undefined;
            if (opener) void this.adopt(cdp, a, opener);
            else if (this.attachWaiters.has(a.info.targetId)) {
                this.attachWaiters.get(a.info.targetId)!.resolve(a);
                this.attachWaiters.delete(a.info.targetId);
            } else this.attached.set(a.info.targetId, a);
        });
        cdp.on("Target.targetInfoChanged", (p: { targetInfo: { targetId: string; title?: string; url?: string } }) => this.pages.get(p.targetInfo.targetId)?.page.targetChanged(p.targetInfo));
        cdp.on("Target.targetDestroyed", (p: { targetId: string }) => {
            this.attached.delete(p.targetId);
            const gone = this.pages.get(p.targetId);
            if (!gone) return;
            this.pages.delete(p.targetId);
            gone.page.dispose();
            gone.client.closed(gone.page);
            if (this.o.proxy && this.pages.size === 0 && this.opening === 0) void this.closeIdleProxy();
        });
        cdp.on("Browser.downloadWillBegin", (p: { frameId: string; url: string; suggestedFilename?: string }) => {
            this.pages.get(p.frameId)?.page.console.add("download", `A download was blocked: ${redact(p.suggestedFilename || p.url).slice(0, 200)}. Downloads aren't saved.`);
        });
    }

    /** A page one of the tabs opened: the same session's, set up like any other. */
    private async adopt(cdp: CdpClient, a: Attachment, opener: { page: Page; client: PoolClient }) {
        try {
            const page = await this.setUp(cdp, a, opener.client, opener.page.control.owner);
            // The session may have ended while the page was set up, after its tabs were closed: it isn't one of them.
            if (this.clients.has(opener.client) && opener.client.adopt(page, opener.page)) await cdp.send("Runtime.runIfWaitingForDebugger", {}, a.sessionId);
            else await this.closePage(page);
        } catch {
            this.pages.delete(a.info.targetId);
            await cdp.send("Target.closeTarget", { targetId: a.info.targetId }).catch(() => undefined);
        }
    }

    /** The page the browser attached for a target just made: it may have been reported before the answer that names it, or after. */
    private attachment(targetId: string): Promise<Attachment> {
        const have = this.attached.get(targetId);
        if (have) {
            this.attached.delete(targetId);
            return Promise.resolve(have);
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.attachWaiters.delete(targetId);
                reject(new BrowserError("The browser didn't attach to the new tab."));
            }, 10_000);
            this.attachWaiters.set(targetId, {
                resolve: (a) => {
                    clearTimeout(timer);
                    resolve(a);
                },
                reject: (e) => {
                    clearTimeout(timer);
                    reject(e);
                },
            });
        });
    }

    /** The connection or the process ended. */
    private async lost(chrome: ChromeProcess, cdp: CdpClient, crashed: boolean) {
        if (this.chrome !== chrome) return;
        this.chrome = undefined;
        this.cdp = undefined;
        clearTimeout(this.idleTimer);
        this.releaseProxy();
        const gone = [...this.pages.values()];
        this.pages.clear();
        this.attached.clear();
        for (const w of this.attachWaiters.values()) w.reject(new BrowserError("The browser closed while the tab was opening."));
        this.attachWaiters.clear();
        for (const { page } of gone) page.dispose();
        cdp.close();
        for (const c of new Set([...gone.map((g) => g.client), ...this.clients])) c.lost(crashed && !this.disposed);
        await chrome.stop();
    }

    /** Ends the browser (idle, or the end of the last session); the next page starts another. */
    async shutdown(crashed: boolean) {
        const chrome = this.chrome;
        const cdp = this.cdp;
        if (chrome && cdp) await this.lost(chrome, cdp, crashed);
    }

    /** No more use for the pool: ends the browser, and anything starting it. */
    async dispose() {
        if (this.disposed) return;
        this.disposed = true;
        this.abort.abort();
        clearTimeout(this.idleTimer);
        await this.starting?.catch(() => undefined);
        await this.shutdown(false);
    }
}

const pools = new Map<string, BrowserPool>();

/** The pool for a project folder (or a server's lent profile), made on first use; each acquire needs a releasePool. */
export function acquirePool(o: PoolOptions, client: PoolClient): BrowserPool {
    const root = resolve(o.root);
    const key = o.profile ?? root;
    let pool = pools.get(key);
    // A server's forward made anew (removed, then put back) gets a pool of its own: the old one, still closing, keeps
    // the forward that was stopped. They share the profile.
    if (!pool || pool.disposed || pool.o.proxy !== o.proxy) {
        pool = new BrowserPool({ ...o, root });
        pools.set(key, pool);
    }
    pool.clients.add(client);
    return pool;
}

/** `client` is done with the pool: its tabs close, and the last client to leave ends the browser. */
export async function releasePool(pool: BrowserPool, client: PoolClient) {
    await pool.release(client);
    if (pool.clients.size > 0) return;
    if (pools.get(pool.key) === pool) pools.delete(pool.key);
    await pool.dispose();
}

/** Errors from a command that mean the browser went away under it, as the agent should hear them. */
export function lostBrowser(e: unknown): BrowserError | undefined {
    if (e instanceof CdpError && /connection to the browser|browser is closed/i.test(e.message)) return new BrowserError("The browser closed while this ran (it may have crashed), and its tabs are gone. Open a page again (BrowserNavigate) to start a new one.");
    return undefined;
}
