// One Cavvy session's use of its project's browser (pool.ts): the tabs it opened, which one is current, and who is
// driving each. The agent's tools work through it, and so does the GUI's Browser pane, which watches the current tab
// as a stream of frames and sends a person's clicks and keys back. It needs no GUI: the TUI and headless runs use
// it as the tools do, and the server only subscribes to what it announces.

import { redact } from "../util/redact";
import type { BrowserInput, BrowserState, BrowserTabInfo } from "../server/protocol";
import { browserSettings, type Settings } from "../config/settings";
import { cachedChrome } from "./chrome";
import { desktopHost } from "./host";
import type { Owner } from "./control";
import { FrameFeed } from "./feed";
import { Pace, type Weight } from "./pace";
import { forward, parseInput, typingIn, usesTab } from "./interact";
import { findInPage, type FindResult } from "./find";
import { AGENT_VIEWPORT, BrowserError, loadFailure, MAX_SIDE, MIN_SIDE, type Frame, type Page, type PageHooks, type Viewport } from "./page";
import { acquirePool, lostBrowser, releasePool, type BrowserPool, type PoolClient, type PoolOptions } from "./pool";
import type { BrowserProxy } from "../servers/socks";
import { addressToUrl, checkUrl, hostOf, type BrowserApproval, displayUrl } from "./url-policy";

/** A session's tabs at most: each is a page in the browser's memory. */
export const MAX_TABS = 8;

/** What the window shows of the current tab, with the tab it came from. */
export type TabFrame = Frame & { tab: number };

const TURNED_OFF = "The browser is turned off: browser.enabled is false in the settings.";

/** The most state announcements are sent: the changes of a busy page arrive in bursts. */
const ANNOUNCE_MS = 40;

export interface SessionOptions {
    root: string;
    settings: () => Settings;
    /** Explicit profile key (for a lent server browser, derived from the server's name on the Mac). */
    profile?: string;
    /** Whether file: URLs inside `root` may open (false for a lent server browser). */
    allowFile?: boolean;
    /** SOCKS5 proxy for a lent server browser. */
    proxy?: BrowserProxy;
    /** Called when the desktop app reports a tab of this session is on screen or used (keeps guest sessions alive). */
    onInUse?: () => void;
    /** Why the permission rules (deny rules) keep a page from being at this address, if they do. */
    refuse?: (url: string, approved?: BrowserApproval) => string | undefined;
    /** Its pane is watched over a network (a session on a server): the pictures are lighter while a page moves (Page.startScreencast). */
    far?: boolean;
    /** Tests: shorter idle and startup times. */
    pool?: Pick<PoolOptions, "idleMs" | "startupMs">;
}

/**
 * Pictures on their way at once to a pane that's watched over a network: with one, each waited out a round trip for
 * the last one's acknowledgement (measured to a server 35 ms away: 17 a second with one, 25 with two).
 */
const FAR_AT_ONCE = 2;

export class BrowserSession implements PoolClient {
    private pool?: BrowserPool;
    private tabs = new Map<number, Page>();
    private ids = new WeakMap<Page, number>();
    private seq = 0;
    private feed: FrameFeed<TabFrame>;
    private listeners = new Set<() => void>();
    private announcing?: ReturnType<typeof setTimeout>;
    /** The pane's size while a window watches: tabs follow it. */
    private view?: Viewport;
    private streaming: Promise<void> = Promise.resolve();
    private crashed = false;
    /** Tabs being opened (a slot each until they are tabs). */
    private opening = 0;
    /** Calls in progress (run). */
    private calls = 0;
    private agentAt?: number;
    /** Why the tabs are gone, told with the next call that asks for one. */
    private lostNote?: string;
    disposed = false;
    /** The current tab. */
    active?: number;

    constructor(private o: SessionOptions) {
        this.feed = new FrameFeed(o.far ? FAR_AT_ONCE : 1);
    }

    get root(): string {
        return this.o.root;
    }

    // -----------------------------------------------------------------------
    // What the window shows

    state(): BrowserState {
        return { ...this.standing(), ...(this.agentAt ? { agentAt: this.agentAt } : {}) };
    }

    private standing(): BrowserState {
        const tabs = this.tabInfo();
        if (this.pool?.running || this.pool?.launching) return { status: this.pool.running ? "ready" : "starting", tabs, active: this.active };
        if (this.crashed) return { status: "crashed", error: "The browser stopped unexpectedly. Open a page to start it again.", tabs, active: this.active };
        const s = browserSettings(this.o.settings());
        if (!s.enabled) return { status: "unavailable", error: TURNED_OFF, tabs, active: this.active };
        if (desktopHost()) return { status: "idle", tabs, active: this.active };
        const found = cachedChrome(s.executable);
        return found.ok ? { status: "idle", tabs, active: this.active } : { status: "unavailable", error: found.error, tabs, active: this.active };
    }

    private tabInfo(): BrowserTabInfo[] {
        return [...this.tabs].map(([id, p]) => ({
            id,
            title: p.title,
            url: p.address,
            loading: p.loading,
            owner: p.control.owner,
            canGoBack: p.canGoBack,
            canGoForward: p.canGoForward,
            crashed: p.crashed,
            targetId: p.targetId,
            ...(p.crashed ? { failed: "This page crashed" } : p.failed ? { failed: loadFailure(p.failed.url, p.failed.error) } : {}),
            ...(p.download ? { download: p.download } : {}),
            ...(p.dialog ? { dialog: p.dialog } : {}),
            ...(p.choice ? { choice: p.choice } : {}),
        }));
    }

    /** Calls `fn` after the browser's tabs or state change (soon, and once for a burst). Returns how to stop. */
    onChange(fn: () => void): () => void {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    private announce() {
        if (this.announcing || this.disposed) return;
        this.announcing = setTimeout(() => {
            this.announcing = undefined;
            for (const fn of [...this.listeners]) {
                try {
                    fn();
                } catch (e) {
                    console.error(e);
                }
            }
        }, ANNOUNCE_MS);
        this.announcing.unref?.();
    }

    /**
     * A window starts (or resizes) watching the current tab: `send` gets its frames, one at a time as it acks them.
     * A preview gives no size: it follows the pane, or the agent's own viewport (including a resize by the agent).
     * `adapt`: they're as heavy as its connection takes (pace.ts). `side`: how many pixels it draws their longer side
     * at, for one that draws them small.
     */
    watch(key: object, send: (frame: TabFrame, frameId: string) => void, size?: Viewport, adapt = false, side?: number) {
        this.feed.add(key, send);
        if (adapt && !this.paces.has(key)) this.paces.set(key, new Pace());
        else if (!adapt) this.paces.delete(key);
        if (side) this.sides.set(key, Math.min(Math.max(Math.round(side), MIN_SIDE), MAX_SIDE));
        else this.sides.delete(key);
        const hadSize = this.sizes.delete(key);
        if (size) this.sizes.set(key, size);
        // Even a still page needs to send the new viewer a first picture.
        if (size || hadSize) this.resize();
        else this.syncStream("feed");
        this.pool?.touch();
    }

    private paces = new Map<object, Pace>();
    /** Lighter only while nobody watches who'd rather have them whole. */
    private get weight(): Weight {
        return this.paces.size && this.paces.size === this.feed.size ? (Math.max(...[...this.paces.values()].map((p) => p.weight)) as Weight) : 0;
    }

    private sides = new Map<object, number>();
    /** Smaller only while everybody who watches draws them small. */
    private get side(): number | undefined {
        return this.sides.size && this.sides.size === this.feed.size ? Math.max(...this.sides.values()) : undefined;
    }

    /** Each one's size, the latest to ask last: the page has that one's. */
    private sizes = new Map<object, Viewport>();

    /** The pane's size changed (CSS pixels, and device pixels per CSS pixel). */
    private resize() {
        const size = [...this.sizes.values()].at(-1);
        const clamp = (n: number) => Math.round(Math.min(Math.max(Number.isFinite(n) ? n : MIN_SIDE, MIN_SIDE), MAX_SIDE));
        this.view = size && { width: clamp(size.width), height: clamp(size.height), scale: Math.min(Math.max(Number.isFinite(size.scale) ? size.scale : 1, 1), 3) };
        this.syncStream("resize");
    }

    unwatch(key: object) {
        if (!this.feed.has(key)) return;
        const was = this.weight, side = this.side;
        this.feed.remove(key);
        this.paces.delete(key);
        this.sides.delete(key);
        if (this.sizes.delete(key)) this.resize();
        else if (!this.watching() || this.weight !== was || this.side !== side) this.syncStream("feed");
    }

    /** `trip`: how long a word to that window and back takes, in ms, if it says. */
    ack(key: object, frameId: string, trip = 0) {
        const pace = this.paces.get(key);
        const sent = this.feed.ack(key, frameId);
        if (!pace || !sent) return;
        const was = this.weight;
        pace.took(sent.frame.data.length * 0.75, sent.at, trip);
        this.feed.allow(key, pace.atOnce);
        if (this.weight !== was) this.syncStream("feed");
    }

    watching(): boolean {
        return this.feed.size > 0;
    }

    busy(): boolean {
        return this.calls > 0;
    }

    inUse() {
        this.o.onInUse?.();
    }

    /**
     * Streams the current tab, sized to its pane if it has one. A change to the feed alone (a preview or
     * a different picture quality) leaves every page at its current size. One change at a time.
     */
    private syncStream(change: "tab" | "resize" | "feed") {
        this.streaming = this.streaming.then(async () => {
            const want = this.watching() && !this.disposed ? this.tabs.get(this.active ?? -1) : undefined;
            for (const p of this.tabs.values()) {
                if (p === want) continue;
                try {
                    if (p.screencasting) await p.stopScreencast();
                    if (change === "feed") continue;
                    const v = p.viewport;
                    if (p.sizedAway || v.width !== AGENT_VIEWPORT.width || v.height !== AGENT_VIEWPORT.height || v.scale !== AGENT_VIEWPORT.scale) await p.streamedAt();
                } catch {
                    // the tab closed meanwhile
                }
            }
            if (!want) return;
            try {
                const v = this.view;
                if (change !== "tab" || !want.screencasting) {
                    this.feed.clearWaiting();
                    // Asked again with other limits it goes on with the old ones: it is started over.
                    await want.stopScreencast();
                    if (change === "resize" || (change === "tab" && v)) await want.streamedAt(v && this.drawn(v));
                    await want.startScreencast(this.o.far ? (v ?? want.viewport).scale : undefined, this.weight, this.side);
                }
            } catch {
                // the tab closed meanwhile
            }
        });
    }

    // -----------------------------------------------------------------------
    // PoolClient

    get hooks(): PageHooks {
        return {
            changed: () => this.announce(),
            touched: (page) => this.touched(page),
            frame: (page, frame) => {
                const id = this.ids.get(page);
                if (id !== undefined && id === this.active) this.feed.push({ ...frame, tab: id });
            },
        };
    }

    viewport(): Viewport {
        return this.view ? this.drawn(this.view) : AGENT_VIEWPORT;
    }

    /**
     * The size a page is drawn at for the pane. Watched over a network, at 1x: drawing is most of what a frame costs a
     * server, and the still when it stops is taken at the pane's scale, as sharp as ever (page.ts startScreencast).
     * Measured on a two-core server, a 313 by 794 pane scrolling: 19 to 25 ms of CPU a frame at 1x, 68 to 78 at 2x.
     */
    private drawn(v: Viewport): Viewport {
        return this.o.far ? { ...v, scale: 1 } : v;
    }

    refuse(url: string, approved?: BrowserApproval): string | undefined {
        return this.o.refuse?.(url, approved);
    }

    /** A page a tab opened is a tab of the session; the current one stays where it is (the agent's next call is about the page it was on). */
    adopt(page: Page, opener: Page): boolean {
        // Closing, it takes no new tab; past the limit, the page is closed: popups are no way round it.
        if (this.disposed) return false;
        if (this.tabs.size + this.opening >= MAX_TABS) {
            opener.console.add("error", `A page this one opened was closed: this session already has ${MAX_TABS} tabs.`);
            return false;
        }
        this.add(page);
        page.openedBy(opener);
        // The new page opened in front of the one the agent is working in.
        const current = this.tabs.get(this.active ?? -1);
        if (current) void this.pool?.activate(current);
        return true;
    }

    closed(page: Page) {
        const id = this.ids.get(page);
        if (id !== undefined) this.forget(id);
    }

    lost(crashed: boolean) {
        for (const p of this.tabs.values()) p.dispose();
        this.tabs.clear();
        this.active = undefined;
        this.crashed = crashed;
        this.lostNote = crashed ? "The browser stopped unexpectedly, so its tabs are gone." : "The browser was closed after sitting idle, so its tabs are gone.";
        this.announce();
    }

    // -----------------------------------------------------------------------
    // Tabs

    private add(page: Page): number {
        const id = ++this.seq;
        this.tabs.set(id, page);
        this.ids.set(page, id);
        this.announce();
        return id;
    }

    private forget(id: number) {
        if (!this.tabs.delete(id)) return;
        if (this.active === id) this.setActive([...this.tabs.keys()].at(-1));
        this.announce();
    }

    private setActive(id: number | undefined) {
        this.active = id;
        const page = this.tabs.get(id ?? -1);
        if (page) void this.pool?.activate(page);
        this.syncStream("tab");
        this.announce();
    }

    /** The tab a call would act on, if it's open; never starts a browser (for a call's preview). */
    peek(id?: number): Page | undefined {
        return this.disposed ? undefined : this.tabs.get(id ?? this.active ?? -1);
    }

    /** The tab `id`, or the current one; opens one if there is none (unless the browser just went away: `open` says to start it again). */
    async page(id?: number, o: { open?: boolean } = {}): Promise<Page> {
        if (this.disposed) throw new BrowserError("This session's browser was closed.");
        if (id !== undefined) {
            const page = this.tabs.get(id);
            if (!page) throw this.noTab(id);
            this.pool?.touch();
            return page;
        }
        const current = this.active !== undefined ? this.tabs.get(this.active) : undefined;
        if (current) {
            this.pool?.touch();
            return current;
        }
        if (this.lostNote && !o.open) throw new BrowserError(`${this.lostNote} Open a page again (BrowserNavigate) to start a new browser.`);
        return this.openTab("agent");
    }

    /** A new blank tab, which becomes the current one. */
    async openTab(owner: Owner = "agent"): Promise<Page> {
        if (this.disposed) throw new BrowserError("This session's browser was closed.");
        if (!browserSettings(this.o.settings()).enabled) throw new BrowserError(TURNED_OFF);
        if (this.tabs.size + this.opening >= MAX_TABS) throw new BrowserError(`This session already has ${MAX_TABS} tabs open. Close one first (BrowserNavigate action=close_tab). ${this.tabsText()}`);
        const pool = (this.pool ??= acquirePool({ root: this.o.root, settings: this.o.settings, profile: this.o.profile, allowFile: this.o.allowFile, proxy: this.o.proxy, ...this.o.pool }, this));
        this.crashed = false;
        this.announce();
        let page: Page;
        this.opening++;
        try {
            page = await pool.openPage(this, owner);
        } catch (e) {
            this.announce();
            throw lostBrowser(e) ?? e;
        } finally {
            this.opening--;
        }
        this.lostNote = undefined;
        if (this.disposed) {
            await pool.closePage(page);
            throw new BrowserError("This session's browser was closed.");
        }
        this.setActive(this.add(page));
        return page;
    }

    async switchTab(id: number) {
        if (!this.tabs.has(id)) throw this.noTab(id);
        this.setActive(id);
        this.pool?.touch();
    }

    async closeTab(id: number) {
        const page = this.tabs.get(id);
        if (!page) throw this.noTab(id);
        this.forget(id);
        await this.pool?.closePage(page);
    }

    /** A tab that isn't there: gone with the browser, or never was. */
    private noTab(id: number): BrowserError {
        return new BrowserError(`${this.lostNote ?? `There is no tab ${id}.`} ${this.tabsText()}`.trim());
    }

    /** The id of a tab, for messages. */
    idOf(page: Page): number | undefined {
        return this.ids.get(page);
    }

    /** The tabs as the agent reads them. */
    tabsText(): string {
        if (!this.tabs.size) return "No tabs are open.";
        return `Tabs:\n${[...this.tabs].map(([id, p]) => `  [${id}] ${p.title ? `${JSON.stringify(p.title)} ` : ""}${displayUrl(p.address || "about:blank")}${p.failed ? " (didn't load)" : ""}${id === this.active ? " (current)" : ""}`).join("\n")}`;
    }

    get tabCount(): number {
        return this.tabs.size;
    }

    /** A browser call that failed because the browser went away says so in words the agent can act on. */
    async run<T>(fn: () => Promise<T>): Promise<T> {
        this.calls++;
        try {
            return await fn();
        } catch (e) {
            throw lostBrowser(e) ?? e;
        } finally {
            this.calls--;
            this.pool?.touch();
        }
    }

    /** The agent is about to change a tab (not just read it): it drives the tab now. */
    agentAct(page: Page) {
        page.control.agentAct();
        this.agentUsed();
    }

    /** The agent did something here that shows: the window is told when. */
    agentUsed() {
        this.agentAt = Date.now();
        this.announce();
    }

    // -----------------------------------------------------------------------
    // A person at the pane

    private tab(id: number | undefined): Page {
        const page = this.tabs.get(id ?? this.active ?? -1);
        if (!page) throw new BrowserError("That tab isn't open.");
        return page;
    }

    /**
     * The person used the tab. The agent keeps it too: its refs still name the same elements (a navigation ends them),
     * and the next time it reads the page it's told the person was there, with what changed since it last looked.
     */
    private touched(page: Page) {
        if (page.control.humanInput()) this.announce();
    }

    /** What the person did in the pane (checked here: it comes off the wire). */
    async input(raw: unknown, tab?: number): Promise<void> {
        const input = parseInput(raw);
        const page = this.tabs.get(tab ?? this.active ?? -1);
        if (!input || !page || page.closed) return;
        if (usesTab(input)) this.touched(page);
        this.pool?.touch();
        // Sent as they come: Chrome merges wheel turns and pointer moves the page hasn't taken yet itself.
        try {
            await (this.given = forward(page, input));
        } catch {
            // a page that has crashed or closed takes no input
        }
    }

    /** The input last given to a page. */
    private given?: Promise<void>;

    /** What a phone's keyboard is for in the tab, once what was last pressed has been given to it (undefined: nothing to type in). */
    async typing(reveal: boolean, tab?: number): Promise<string | undefined> {
        await this.given?.catch(() => undefined);
        const page = this.tabs.get(tab ?? this.active ?? -1);
        return page && !page.closed ? typingIn(page, reveal).catch(() => undefined) : undefined;
    }

    /** What the pane's address bar and tab strip ask for. Opening or navigating a page is the person driving the tab. */
    async command(c: { command: string; url?: string; tab?: number }): Promise<void> {
        switch (c.command) {
            case "new_tab": {
                const page = await this.openTab("human");
                if (c.url) await this.humanGoto(page, c.url);
                return;
            }
            case "switch_tab":
                return this.switchTab(Number(c.tab));
            case "close_tab":
                return this.closeTab(Number(c.tab));
            case "goto": {
                const page = this.tabs.get(c.tab ?? this.active ?? -1) ?? (await this.openTab("human"));
                return this.humanGoto(page, c.url ?? "");
            }
            case "back":
            case "forward":
            case "reload": {
                const page = this.tab(c.tab);
                this.touched(page);
                await this.run(() => (c.command === "reload" ? page.reload() : page.go(c.command === "back" ? -1 : 1)));
                return;
            }
            default:
                throw new BrowserError(`Unknown browser command ${JSON.stringify(c.command)}.`);
        }
    }

    /**
     * Reopens a list of tab addresses in order and selects `activeIndex` (used when moving tabs from a server's
     * Chrome onto this Mac). Refuses before opening anything if any of them may not open here, or they don't all fit.
     */
    async openTabs(urls: string[], activeIndex?: number): Promise<void> {
        const list = urls.slice(0, MAX_TABS);
        if (!list.length) {
            await this.openTab("human");
            return;
        }
        const checked = list.map((raw) => {
            const trimmed = raw.trim();
            if (!trimmed || trimmed === "about:blank") return { kind: "blank" as const };
            const url = addressToUrl(trimmed);
            if (!url) return { kind: "refused" as const, error: `"${redact(trimmed).slice(0, 100)}" isn't an address.` };
            const c = checkUrl(url, this.o.root, { allowFile: this.o.allowFile });
            if (!c.ok) return { kind: "refused" as const, error: c.error };
            const refused = this.refuse(c.url, { host: hostOf(c.url) });
            if (refused) return { kind: "refused" as const, error: `${redact(c.url).slice(0, 100)} can't be opened: ${refused}` };
            return { kind: "url" as const, url: c.url };
        });
        // All of them or none: the caller closes each tab where it was, and one that didn't open here would be lost.
        const refused = checked.find((c) => c.kind === "refused");
        if (refused) throw new BrowserError((refused as { error: string }).error);
        if (this.tabs.size + this.opening + checked.length > MAX_TABS) throw new BrowserError(`This session already has ${this.tabs.size} tabs open here: close some first.`);
        const opened: { id: number; page: Page; url?: string }[] = [];
        for (const item of checked) {
            const page = await this.openTab("human");
            const id = this.idOf(page);
            if (id !== undefined) opened.push({ id, page, url: item.kind === "url" ? item.url : undefined });
        }
        if (!opened.length) return;
        const want = activeIndex !== undefined && activeIndex >= 0 && activeIndex < opened.length ? opened[activeIndex]!.id : opened[0]!.id;
        await this.switchTab(want);
        // Every non-blank tab at once. One that couldn't open (an unreachable address, a certificate refused here) would be
        // lost when the caller closes where it was: then none of them moves, and the caller is told which.
        const loads = opened.filter((t) => t.url);
        const results = await Promise.allSettled(loads.map((t) => this.run(() => t.page.goto(t.url!))));
        const failed = results.findIndex((r) => r.status === "rejected");
        if (failed < 0) return;
        for (const t of opened) await this.closeTab(t.id).catch(() => undefined);
        const why = (results[failed] as PromiseRejectedResult).reason;
        throw new BrowserError(why instanceof Error ? why.message : `${redact(loads[failed]!.url!).slice(0, 100)} didn't open here.`);
    }

    private async humanGoto(page: Page, text: string) {
        const url = addressToUrl(text);
        if (!url) throw new BrowserError(`"${redact(text).slice(0, 100)}" isn't an address. Type a URL like localhost:3000 or https://example.com.`);
        const checked = checkUrl(url, this.o.root, { allowFile: this.o.allowFile });
        if (!checked.ok) throw new BrowserError(checked.error);
        // The person asks for the host themselves: only a deny rule (or the rules for a file) stops them.
        const refused = this.refuse(checked.url, { host: hostOf(checked.url) });
        if (refused) throw new BrowserError(`${redact(checked.url).slice(0, 100)} can't be opened: ${refused}`);
        this.touched(page);
        await this.run(() => page.goto(checked.url, undefined, undefined, true));
    }

    async answerDialog(accept: boolean, promptText?: string, tab?: number) {
        const page = this.tab(tab);
        this.touched(page);
        await page.answerDialog(accept, promptText);
    }

    /** The person picked an option of the dropdown the pane lists (`list`: which list, as their pane had it), or closed the list. */
    async choose(index?: number, tab?: number, list?: number) {
        const page = this.tab(tab);
        this.touched(page);
        await page.choose(index, list);
    }

    /**
     * The pane's find bar: `query` in the tab ("" clears), `step` 0 for a new search, 1 or -1 for the next or previous
     * match. Reading, not using the page: the agent isn't told of it.
     */
    async find(query: string, step: number, tab?: number): Promise<FindResult> {
        const page = this.tab(tab);
        return this.run(() => findInPage(page, query, step));
    }

    // -----------------------------------------------------------------------

    /** The session is over: its tabs close, and with the last session of the project, the browser. */
    async dispose() {
        if (this.disposed) return;
        this.disposed = true;
        clearTimeout(this.announcing);
        this.listeners.clear();
        this.feed = new FrameFeed();
        this.view = undefined;
        await this.streaming.catch(() => undefined);
        for (const p of this.tabs.values()) p.dispose();
        this.tabs.clear();
        const pool = this.pool;
        this.pool = undefined;
        if (pool) await releasePool(pool, this);
    }
}
