// One tab: what it shows and says (URL, title, console, requests, dialogs), and the commands that read or move it.
// A Page is attached to a browser target through the shared CDP connection (cdp.ts). Acting on a page by ref or
// coordinates is in interact.ts; who drove it last, in control.ts.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ImagePart } from "../providers/types";
import { redact } from "../util/redact";
import { domFacts, outlineOf, SNAPSHOT_CHARS, type AxNode } from "./ax";
import { CdpClient, COMMAND_TIMEOUT_MS } from "./cdp";
import { BROWSER_SCALE, type ChromeIdentity } from "./chrome";
import { TabControl, type Owner } from "./control";
import { ConsoleLog, NetworkLog, type ConsoleLevel } from "./logs";
import { RefTable } from "./refs";
import { allowedPage, checkUrl, displayUrl, hostOf, type BrowserApproval } from "./url-policy";
import { FarStream } from "./far-stream";
import type { Weight } from "./pace";
import { frameSize, pictureSize } from "./frame-size";

/** A failure the agent can act on: its message says what to do. */
export class BrowserError extends Error {}

export interface Viewport {
    /** CSS pixels. */
    width: number;
    height: number;
    /** Device pixels per CSS pixel. */
    scale: number;
}

/** The size agents see, so their screenshots are the same from one session to the next. */
export const AGENT_VIEWPORT: Viewport = { width: 1280, height: 800, scale: 1 };
export const MIN_SIDE = 200;
export const MAX_SIDE = 4000;

/** A frame of what the page shows, for the pane. `width` and `height`: the page's size in CSS pixels. */
export interface Frame {
    data: string;
    width: number;
    height: number;
}

export interface PageHooks {
    /** Something a viewer shows changed: address, title, loading, dialog, who drove it last. */
    changed(page: Page): void;
    frame(page: Page, frame: Frame): void;
    /** The person used the page directly, in the desktop app's own view of it (host.ts): they drive the tab now. */
    touched?(page: Page): void;
}

export interface PendingDialog {
    type: string;
    message: string;
    defaultPrompt?: string;
}

/**
 * A dropdown (a <select> that opens a list) the person clicked in the pane: its options, for the pane to show. The
 * list Chrome opens for it is a window of its own, which takes no click sent to the page (and on macOS isn't in the
 * page's picture at all), so it's never opened: the pane lists the options and the choice is made in the page.
 */
export interface PendingChoice {
    /** Which list this is, of those the tab has shown: a pick says which one it was made in (Page.choose). */
    id: number;
    label: string;
    options: { label: string; disabled?: boolean }[];
    selected: number;
}

/** The time a page gets to finish loading before a call goes on without it. */
export const LOAD_TIMEOUT_MS = 30_000;
/** How long without a request in flight counts as the page having settled, and the most a call waits for it. */
const QUIET_MS = 300;
const SETTLE_MAX_MS = 3000;
/** The pane's stream: its JPEG quality, and how long without a frame counts as the page having stopped changing. */
const STREAM_QUALITY = 90;
/**
 * The stream's quality for a pane that's watched over a network (a session on a server): its pictures are under
 * half the bytes while the page moves, and the still that follows when it stops is as sharp as ever
 * (far-stream.ts). At a screen's double density the two look the same. Measured to a two-core server 35 ms away,
 * a page scrolling in a 549 by 642 pane at scale 2: 25 pictures a second of 146 KB, where it had been 13 of 334 KB.
 */
const FAR_QUALITY = 45;
/**
 * Lighter pictures, for a phone on a slow connection (pace.ts): the stream's quality, drawn at the page's own pixels
 * (half the browser's each way), and the still's, as WebP. A phone's page of text, measured with Chrome 158: 122 to
 * 275 KB as it is for a window here; 22 to 51 and 51 to 130 at the first weight, 18 to 41 and 34 to 91 at the second.
 */
const LIGHT = { 1: { moving: FAR_QUALITY, still: 80 }, 2: { moving: 30, still: 40 } };
/** A picture made this size, in pixels. */
async function shrunk(data: string, width: number, height: number, quality: number): Promise<string> {
    return Buffer.from(await new Bun.Image(Buffer.from(data, "base64")).resize(width, height, { fit: "fill" }).webp({ quality }).bytes()).toString("base64");
}
const SETTLE_MS = 200;
/** How long after a still a frame may still be the repaint that taking it caused. */
const STILL_ECHO_MS = 60;
const EVAL_MAX_CHARS = 10_000;
const SCREENSHOT_MAX_BASE64 = 4 * 1024 * 1024;
/**
 * The most a new size waits for screenshots under way (setViewport): one held up longer (a page busy, or held by a
 * dialog) has the size set again once it's taken.
 */
const CAPTURE_WAIT_MS = 1500;
const FULL_PAGE_MAX_HEIGHT = 8000;

/** An object as JSON, with what JSON can't say named: elements, functions, big integers, a second visit to an object. */
const SERIALIZE = `function () {
    const seen = new WeakSet();
    return JSON.stringify(this, (key, value) => {
        if (typeof value === "bigint") return value + "n";
        if (typeof value === "function") return "[function " + value.name + "]";
        if (typeof value === "symbol") return value.toString();
        if (value instanceof Node) return "<" + value.nodeName.toLowerCase() + (value.id ? "#" + value.id : "") + ">";
        if (value instanceof Window) return "[window]";
        if (value && typeof value === "object") {
            if (seen.has(value)) return "[repeated]";
            seen.add(value);
        }
        return value;
    }, 2);
}`;

const LEVELS: Record<string, ConsoleLevel> = { log: "log", info: "info", debug: "debug", verbose: "debug", warning: "warn", warn: "warn", error: "error", assert: "error", trace: "debug" };

interface RemoteObject {
    objectId?: string;
    type: string;
    subtype?: string;
    value?: unknown;
    unserializableValue?: string;
    description?: string;
    preview?: { properties?: { name: string; value?: string }[]; overflow?: boolean };
}

/** A console argument as it reads in a log. */
function shown(o: RemoteObject): string {
    if (o.type === "string") return String(o.value ?? "");
    if (o.value !== undefined) return typeof o.value === "object" ? JSON.stringify(o.value) : String(o.value);
    if (o.unserializableValue) return o.unserializableValue;
    if (o.preview?.properties?.length && o.subtype !== "error") {
        const props = o.preview.properties.map((p) => `${p.name}: ${p.value}`).join(", ");
        return o.subtype === "array" ? `[${o.preview.properties.map((p) => p.value).join(", ")}${o.preview.overflow ? ", …" : ""}]` : `${o.description ?? "Object"} {${props}${o.preview.overflow ? ", …" : ""}}`;
    }
    return o.description ?? o.type;
}

/** The browser's own error page and a blank tab aren't places. */
function nowhere(url: string): boolean {
    return url === "" || url === "about:blank" || url.startsWith("chrome-error:");
}

function originOf(url: string): string | undefined {
    try {
        return new URL(url).origin;
    } catch {
        return undefined;
    }
}

/** Why a navigation failed, for the agent: with what to do about it. */
function navigationFailure(url: string, error: string): string {
    const where = displayUrl(url);
    if (/ERR_CONNECTION_REFUSED/.test(error)) return `Couldn't load ${where}: nothing is listening there (${error}). If it's a dev server, start it first (Bash with run_in_background) and wait for it to be ready.`;
    if (/ERR_PROXY_CONNECTION_FAILED/.test(error)) return `Couldn't load ${where}: the browser tunnel to the server is temporarily down (${error}). It reconnects automatically; try again in a moment.`;
    if (/ERR_NAME_NOT_RESOLVED/.test(error)) return `Couldn't load ${where}: the host name doesn't resolve (${error}).`;
    if (/ERR_ABORTED/.test(error)) return `Couldn't load ${where}: the load was aborted (${error}). It may be a download (downloads are blocked here), or a page that redirected itself elsewhere.`;
    if (/ERR_BLOCKED_BY_CLIENT/.test(error)) return `Couldn't load ${where}: the browser here doesn't open that kind of address.`;
    return `Couldn't load ${where}: ${error}`;
}

/** Why a page didn't load, for the person at the pane, which says it where the page would be. `error`: Chrome's (net::ERR_…), when it gave one. */
export function loadFailure(url: string, error = ""): string {
    const where = placeOf(url);
    const code = /ERR_[A-Z0-9_]+/.exec(error)?.[0] ?? "";
    if (code === "ERR_CONNECTION_REFUSED") return `Nothing is running at ${where}`;
    if (code === "ERR_PROXY_CONNECTION_FAILED") return "Can't reach the server right now";
    if (code === "ERR_NAME_NOT_RESOLVED") return `There's no site at ${where}`;
    if (code === "ERR_INTERNET_DISCONNECTED") return "No internet connection";
    if (code === "ERR_BLOCKED_BY_CLIENT") return `${where} can't be opened here`;
    if (/TIMED_OUT$/.test(code)) return `${where} didn't answer`;
    if (/^ERR_CERT_/.test(code)) return `${where}'s certificate isn't trusted (${code})`;
    return `${where} didn't load${code ? ` (${code})` : ""}`;
}

/** The host of an address, with its port, or the address where it has none (a file). */
function placeOf(url: string): string {
    try {
        return new URL(url).host || displayUrl(url);
    } catch {
        return displayUrl(url);
    }
}

/** The objects kept in a page for the dropdown the pane shows: let go when the list closes. */
export const CHOICE_OBJECTS = "cavvy-choice";
/** The longest a dropdown's name or an option of it is, as listed. */
export const MAX_LABEL = 200;
/** An option as the pane lists it (run in the page): its group's name before its own, in a line. */
export const OPTION_LINE = `(o) => {
    const group = o.parentElement && o.parentElement.tagName === "OPTGROUP" ? o.parentElement : null;
    return String((group && group.label ? group.label + ": " : "") + (o.label || o.text)).replace(/\\s+/g, " ").trim().slice(0, ${MAX_LABEL});
}`;
/**
 * Picks an option as a person does: the page hears `input` and `change`, unless it's the one already chosen. Only
 * the option that was listed there: a page that changed its options meanwhile gets no pick.
 */
const PICK_OPTION = `function (i, label) {
    const o = this.options[i];
    if (!this.isConnected || this.disabled || !o || o.disabled || (${OPTION_LINE})(o) !== label) return;
    if (this.selectedIndex === i) return;
    this.selectedIndex = i;
    this.dispatchEvent(new Event("input", { bubbles: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
}`;
export interface PageOptions {
    /** The project: file: URLs must be inside it. */
    root: string;
    /** Whether file: URLs inside `root` may open (false for a lent browser on another machine). */
    allowFile?: boolean;
    /** Why the permission rules refuse a page to be at this address (a deny rule, an ask rule for its host), if they do. Asked of every document and file the page loads. */
    refuse?: (url: string, approved?: BrowserApproval) => string | undefined;
    viewport: Viewport;
    owner: Owner;
    hooks: PageHooks;
    /** Who the page says it is to sites (chromeIdentity), set before it loads anything. */
    identity?: ChromeIdentity;
    /** A view in the desktop app's window (host.ts): its size is the view's, which the app reports, never emulated. */
    hosted?: boolean;
}

/** A request held for checking (Fetch). */
interface Paused {
    requestId: string;
    request: { url: string };
    networkId?: string;
    frameId?: string;
    resourceType?: string;
}

/** What a page and its frames hold for checking before it goes out: documents (pages and frames) and files. */
const CHECKED_REQUESTS = [{ resourceType: "Document", requestStage: "Request" }, { urlPattern: "file:*", requestStage: "Request" }];
/**
 * Frames from other sites, attached as they start and held until they're checked like the page (Page.watchFrame).
 * Chrome holds a page's dedicated workers with them, and without a word when the filter leaves workers out: so they're
 * attached too, to be let go (Page.watchWorker). Shared and service workers aren't a page's own, and are never held.
 */
const CHILD_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "iframe" }, { type: "worker" }, { exclude: true }] };
/** Only request events are read, never a response's body: Chrome would otherwise keep up to 200 MB of them per page. */
const NETWORK_EVENTS = { maxTotalBufferSize: 0, maxResourceBufferSize: 0 };
/** The longest a page's load waits to hear which service workers are saved, and for one of them to start (wakeWorker). */
const SAVED_WAIT_MS = 500;
const WAKE_WAIT_MS = 1000;
/** How long a shared worker has to answer each time it's asked and then to tell of its script, and to go, if it failed, once it's let go of (sharedScript). */
const SHARED_ASK_MS = 1000;
const SHARED_GO_MS = 50;
/** A page that hasn't answered for this long as it's about to be left is hung (endIfHung). */
const HUNG_MS = 2000;
/** A person's address waits for as long as the site takes: they can go elsewhere meanwhile. */
const PERSON_LOAD_MS = 10 * 60_000;
/** How long the error page of a load that failed has to show. */
const ERROR_PAGE_MS = 2000;
/** A shared worker's script is asked for right after the worker is made known: one known for longer than this is another tab's. */
const SHARED_NEW_MS = 1000;

export class Page {
    readonly refs = new RefTable();
    readonly console = new ConsoleLog();
    readonly network = new NetworkLog();
    readonly control: TabControl;
    url = "";
    title = "";
    loading = false;
    crashed = false;
    /** The page that didn't load, while the browser's error page is in its place (`url` is that one's), and Chrome's reason. */
    failed?: { url: string; error?: string; loaderId?: string };
    /** The last document that failed to load, by its load: told before the error page is. */
    private lastFailure?: { loaderId: string; error: string };
    /** The last download of the person's refused in this tab, counted. */
    download?: { id: number; name: string };
    /** Its page is being ended for the next one (endIfHung), then has been, until there is one: no crash to tell of. */
    private ending?: "asked" | "ended";
    /** It, the page that opened it and the ones it opened (openedBy), while they're open. */
    private kin = new Set<Page>([this]);
    dialog?: PendingDialog;
    choice?: PendingChoice;
    /** The dropdown `choice` is about, held in the page; and the press that opened it, whose release isn't the page's either. */
    private choiceOf?: string;
    private choices = 0;
    choicePress = false;
    /** A press on its way to the page (it's finding out what's under it first): what follows it waits for it. */
    pressing?: Promise<unknown>;
    /**
     * The world of its own in this page where a dropdown is looked at (src/browser/interact.ts), by the id that is
     * that world's alone: one from the page before names nothing in the next. A new page has none yet.
     */
    choiceWorld?: string;
    canGoBack = false;
    canGoForward = false;
    viewport: Viewport;
    /** The last outline given for this page, for what changed since. */
    lastOutline?: { generation: number; text: string };
    /** The HTTP status of the document the page shows. */
    documentStatus?: number;
    /** The latest main-frame document response, by the load it belongs to. */
    private document?: { loaderId: string; status: number };
    closed = false;
    /** Main-frame navigations so far: a call that causes one waits for this to move. */
    private navigations = 0;
    /** Of those, the ones to a new document (not a same-document change: an anchor, history.pushState). */
    private documents = 0;
    /** Which document the tab shows, counted: a new one for every page loaded in it. */
    get loaded(): number {
        return this.documents;
    }
    /** Where the tab is, for whoever reads it: the address that didn't load, not the browser's error page. */
    get address(): string {
        return this.failed?.url ?? this.url;
    }
    /** Approved navigations under way (gotoApproved). */
    private approving = 0;
    private waiters = new Set<() => void>();
    private unlisten: (() => void)[] = [];
    /** The sessions of its frames from other sites (watchFrame), each with its frame. */
    private frames = new Map<string, string>();
    /** The requests in flight for its frames' documents, each with its frame: one from another site hears on its own session how it ended. */
    private frameDocuments = new Map<string, string>();
    /** The sessions of its dedicated workers, and theirs (watchWorker), each with the session it was started from. */
    private workers = new Map<string, string>();
    /** The requests in flight that a worker's session tells of, with that session. */
    private workerRequests = new Map<string, string>();
    /** The shared workers whose script is still to be asked for, by target, with its address and when it was made known; and the sessions asking one how its script loaded (sharedScript). */
    private sharedWorkers = new Map<string, { url: string; at: number }>();
    private sharedSessions = new Set<string>();
    /** The scopes of the service workers saved in the profile, by registration; and when they're first known (wakeWorker). */
    private savedWorkers = new Map<string, string>();
    private savedKnown!: Promise<unknown>;
    private onSaved?: () => void;
    /** Those of them that are starting or running, and who waits for one to (wakeWorker). */
    private awakeWorkers = new Set<string>();
    private onAwake = new Set<() => void>();
    /** The navigations sent round once more for a service worker: the scopes, and whether that hop is still to come (wakeWorker). */
    private sentRound = new Map<string, { scopes: Set<string>; hopDue: boolean }>();
    private lock: Promise<unknown> = Promise.resolve();
    private streaming = false;
    private streamEpoch = 0;
    /** Frames so far: a still is only for a picture nothing newer replaced. */
    private fullFrames = 0;
    private settleTimer?: ReturnType<typeof setTimeout>;
    /** Taking a still can itself repaint a frame of the same picture; frames until then don't call for another. */
    private stillUntil = 0;
    /** How many pixels the longer side of the stream's pictures is drawn at, when nobody needs more (a chat's preview). */
    private side?: number;
    private approvedFile?: string;
    /** The host the agent was let open in this tab, or a person went to: its ask rules don't stop the page moving about on it. */
    private approvedHost?: string;
    private evaluation = 0;
    /**
     * Screenshots under way. Chrome sizes a page for one and, once it's taken, puts back the size the page had when it
     * began: a size set meanwhile was undone, and the page stayed at the old one (measured with Chrome 157 on Linux:
     * every time a size came during one). So a size waits for them (setViewport).
     */
    private captures = new Set<Promise<unknown>>();
    /** A size was set while a screenshot was still under way: it's set again once they're all taken. */
    private resizeAfterCapture = false;

    private constructor(
        readonly cdp: CdpClient,
        readonly sessionId: string,
        readonly targetId: string,
        private o: PageOptions,
    ) {
        this.control = new TabControl(o.owner);
        this.viewport = o.viewport;
    }

    /**
     * Attaches to a target and sets it up: events on, requests to documents checked against the URL policy, the page
     * sized. The target may still be waiting for the debugger (Target.setAutoAttach): the caller resumes it.
     */
    static async attach(cdp: CdpClient, sessionId: string, targetId: string, o: PageOptions): Promise<Page> {
        const page = new Page(cdp, sessionId, targetId, o);
        page.listen();
        page.savedKnown = Promise.race([new Promise<void>((resolve) => (page.onSaved = resolve)), Bun.sleep(SAVED_WAIT_MS)]);
        // Neither is worth losing the tab over: without them a page's calls may wait longer, and its saved service worker sleep.
        page.send("ServiceWorker.enable").catch(() => page.onSaved?.());
        page.send("Target.setDiscoverTargets", { discover: true, filter: [{ type: "shared_worker" }, { exclude: true }] }).then(
            // Those already there have their scripts.
            () => page.sharedWorkers.clear(),
            () => undefined,
        );
        try {
            await Promise.all([
                page.send("Page.enable"),
                page.send("Page.setLifecycleEventsEnabled", { enabled: true }),
                page.send("Runtime.enable"),
                page.send("Network.enable", NETWORK_EVENTS),
                // What a service worker keeps comes from it without a request to check: it isn't used (watchFrame too).
                page.send("Network.setBypassServiceWorker", { bypass: true }),
                page.send("Log.enable"),
                // Pages that load from somewhere the policy refuses never start loading; nor does anything a page reads from a file.
                page.send("Fetch.enable", { patterns: CHECKED_REQUESTS }),
                // Nor do frames from other sites, which run apart from the page (watchFrame).
                page.send("Target.setAutoAttach", CHILD_ATTACH),
                // A page nobody is looking at in a headless browser still behaves as focused: focus styles, blur handlers.
                page.send("Emulation.setFocusEmulationEnabled", { enabled: true }),
                ...(o.identity ? [page.send("Emulation.setUserAgentOverride", { ...o.identity })] : []),
                page.setViewport(o.viewport),
            ]);
        } catch (e) {
            page.dispose();
            throw e;
        }
        return page;
    }

    get inflight(): number {
        return this.network.inflight;
    }

    /** Runs a CDP command on this page. */
    send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
        if (this.closed) return Promise.reject(new BrowserError("This tab was closed."));
        return this.cdp.send<T>(method, params, this.sessionId, timeoutMs);
    }

    /**
     * An input event (a click, a key). A page that opens a dialog while handling it holds the command until the dialog
     * is answered, and the answer may only come from a later call: so a dialog opening ends the wait too.
     */
    async input(method: string, params: Record<string, unknown>) {
        const stop = new AbortController();
        const sent = this.send(method, params);
        const dialog = this.waitUntil(() => this.dialog !== undefined, COMMAND_TIMEOUT_MS, stop.signal).then(
            () => undefined,
            () => undefined,
        );
        try {
            await Promise.race([sent, dialog]);
        } finally {
            stop.abort();
            sent.catch(() => undefined);
        }
    }

    /** One command on the page at a time: calls that arrive together (parallel tool calls) take turns. */
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.lock.then(fn);
        this.lock = run.catch(() => undefined);
        return run;
    }

    /** An input the agent sends: refused once the call is cancelled, so a click queued behind a long wait doesn't land after the user stopped it. */
    agentInput(method: string, params: Record<string, unknown>, signal?: AbortSignal) {
        this.stillAgent(signal);
        return this.input(method, params);
    }

    /** The start of an action by the agent: the tab is up to it (ready), and the call wasn't cancelled. */
    actable(signal?: AbortSignal) {
        this.ready();
        this.stillAgent(signal);
    }

    /** Throws if the agent's call was cancelled. Otherwise the agent drives the tab from this step: a person's input just before doesn't lend it their approval. */
    stillAgent(signal?: AbortSignal) {
        if (signal?.aborted) throw new BrowserError("Interrupted by user.");
        if (this.control.agentAct()) this.changed();
    }

    /** Fails a call that can't run now: the tab crashed, or a dialog is holding the page. */
    ready() {
        if (this.closed) throw new BrowserError("This tab was closed.");
        if (this.crashed) throw new BrowserError("This tab's page crashed. Reload it (BrowserNavigate action=reload) or open the address again.");
        if (this.dialog) throw new BrowserError(`A JavaScript ${this.dialog.type} dialog is open ("${redact(this.dialog.message).slice(0, 200)}"). Answer it with BrowserAct action=dialog (accept true or false) before anything else.`);
    }

    // -----------------------------------------------------------------------
    // Events

    private on(event: string, fn: (params: any) => void) {
        this.unlisten.push(this.cdp.on(event, (params, sessionId) => sessionId === this.sessionId && fn(params)));
    }

    private wake() {
        for (const w of [...this.waiters]) w();
    }

    /** Something a viewer shows changed (and anything waiting may go on). */
    private changed() {
        this.wake();
        if (!this.closed) this.o.hooks.changed(this);
    }

    private listen() {
        const mainFrame = (p: { frameId?: string }) => p.frameId === this.targetId;
        this.on("Page.frameStartedLoading", (p) => {
            if (!mainFrame(p)) return;
            this.loading = true;
            this.changed();
        });
        this.on("Page.frameStoppedLoading", (p) => {
            if (!mainFrame(p)) return;
            this.loading = false;
            this.changed();
            void this.refreshHistory();
            // The browser's report of the title can come late or not at all: the pane's tab strip reads it from the page.
            void this.readTitle();
        });
        // The pane's own world in this page's main frame, as Chrome says it's made; gone with the page it was in.
        this.on("Runtime.executionContextCreated", (p: { context: { uniqueId?: string; name?: string; auxData?: { frameId?: string } } }) => {
            if (p.context.name === CHOICE_OBJECTS && p.context.auxData?.frameId === this.targetId && p.context.uniqueId) this.choiceWorld = p.context.uniqueId;
        });
        this.on("Runtime.executionContextsCleared", () => {
            this.choiceWorld = undefined;
        });
        this.on("Page.frameNavigated", (p: { frame: { id: string; parentId?: string; url: string; loaderId?: string; unreachableUrl?: string } }) => {
            if (p.frame.parentId) return;
            // Its dropdown, and the world it was looked at in, went with the page before.
            this.setChoice(undefined);
            this.choiceWorld = undefined;
            this.navigations++;
            this.documents++;
            this.url = p.frame.url;
            this.title = "";
            this.crashed = false;
            this.ending = undefined;
            const { unreachableUrl, loaderId } = p.frame;
            this.failed = unreachableUrl ? { url: unreachableUrl, loaderId, ...(this.lastFailure?.loaderId === loaderId ? { error: this.lastFailure?.error } : {}) } : undefined;
            this.refs.invalidate();
            this.network.forgetInflight();
            this.frameDocuments.clear();
            this.sentRound.clear();
            this.lastOutline = undefined;
            this.documentStatus = this.document && this.document.loaderId === p.frame.loaderId ? this.document.status : undefined;
            // Where a person goes (the tab's last driver) is theirs to go; otherwise a yes holds only while the tab stays on the host it was for. The
            // browser's error page for a load refused just before can land while the next yes is on its way, and is no leaving
            // (no other page can script it; a blank page another opened, it could).
            const late = this.approving > 0 && this.url.startsWith("chrome-error:");
            if (this.control.owner === "human") this.approvedHost = hostOf(this.url);
            else if (this.approvedHost !== undefined && !late && hostOf(this.url) !== this.approvedHost) this.approvedHost = undefined;
            const why = this.refusal(this.url);
            if (why) void this.block(this.url, why);
            this.changed();
            // Now, not only once it has loaded: a page that never does is one to go back from.
            void this.refreshHistory();
        });
        this.on("Page.navigatedWithinDocument", (p: { frameId: string; url: string }) => {
            if (!mainFrame(p)) return;
            this.navigations++;
            this.url = p.url;
            // Its dropdown went with the page it was on.
            this.setChoice(undefined);
            this.changed();
            void this.refreshHistory();
        });
        this.on("Page.javascriptDialogOpening", (p: { type: string; message: string; defaultPrompt?: string }) => {
            // An alert or a leave-the-page prompt has one answer worth giving; only a question needs someone to choose.
            if (p.type === "alert" || p.type === "beforeunload") {
                this.console.add("dialog", `${p.type}: ${p.message}`);
                void this.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined);
                return;
            }
            this.dialog = { type: p.type, message: p.message, ...(p.defaultPrompt ? { defaultPrompt: p.defaultPrompt } : {}) };
            this.console.add("dialog", `${p.type}: ${p.message}`);
            this.changed();
        });
        this.on("Page.javascriptDialogClosed", () => {
            this.dialog = undefined;
            this.changed();
        });
        this.on("Inspector.targetCrashed", () => {
            this.setChoice(undefined);
            this.choiceWorld = undefined;
            if (this.ending) this.ending = "ended";
            else this.crashed = true;
            this.loading = false;
            this.changed();
        });
        this.on("Fetch.requestPaused", (p: Paused) => this.paused(p, this.sessionId));
        this.on("ServiceWorker.workerRegistrationUpdated", (p: { registrations: { registrationId: string; scopeURL: string; isDeleted: boolean }[] }) => {
            for (const w of p.registrations) w.isDeleted ? this.savedWorkers.delete(w.registrationId) : this.savedWorkers.set(w.registrationId, w.scopeURL);
            this.onSaved?.();
        });
        this.on("ServiceWorker.workerVersionUpdated", (p: { versions: { registrationId: string; runningStatus: string }[] }) => {
            for (const v of p.versions) {
                if (v.runningStatus === "starting" || v.runningStatus === "running") this.awakeWorkers.add(v.registrationId);
                else this.awakeWorkers.delete(v.registrationId);
            }
            for (const look of [...this.onAwake]) look();
        });
        this.on("Target.targetCreated", (p: { targetInfo: { targetId: string; type: string; url: string } }) => {
            if (p.targetInfo.type === "shared_worker") this.sharedWorkers.set(p.targetInfo.targetId, { url: p.targetInfo.url, at: Date.now() });
        });
        this.on("Target.targetDestroyed", (p: { targetId: string }) => this.sharedWorkers.delete(p.targetId));
        // Frames from other sites, and theirs in turn: their loads are checked as the page's are.
        const ours = (sessionId: string | undefined) => sessionId === this.sessionId || (sessionId !== undefined && (this.frames.has(sessionId) || this.workers.has(sessionId)));
        this.unlisten.push(
            this.cdp.on("Target.attachedToTarget", (p: { sessionId: string; targetInfo: { targetId: string; type: string } }, sessionId) => {
                if (!ours(sessionId)) return;
                if (p.targetInfo.type === "iframe") void this.watchFrame(p.sessionId, p.targetInfo.targetId);
                else if (p.targetInfo.type === "worker") void this.watchWorker(p.sessionId, sessionId!);
            }),
            this.cdp.on("Target.detachedFromTarget", (p: { sessionId: string }, sessionId) => {
                if (!ours(sessionId)) return;
                // A frame gone before its document came whole says nothing more of it.
                const frame = this.frames.get(p.sessionId);
                this.frames.delete(p.sessionId);
                for (const [id, of] of this.frameDocuments) {
                    if (of !== frame) continue;
                    this.frameDocuments.delete(id);
                    this.network.fail(id, "", true);
                    this.wake();
                }
                this.workerEnded(p.sessionId);
            }),
            this.cdp.on("Fetch.requestPaused", (p: Paused, sessionId) => {
                if (sessionId !== undefined && this.frames.has(sessionId)) this.paused(p, sessionId);
            }),
        );
        this.on("Runtime.consoleAPICalled", (p: { type: string; args: RemoteObject[] }) => {
            this.console.add(LEVELS[p.type] ?? "log", p.args.map(shown).join(" "));
            for (const arg of p.args) if (arg.objectId) void this.send("Runtime.releaseObject", { objectId: arg.objectId }).catch(() => undefined);
            this.wake();
        });
        this.on("Runtime.exceptionThrown", (p: { exceptionDetails: { text: string; url?: string; lineNumber?: number; exception?: { description?: string; objectId?: string } } }) => {
            const d = p.exceptionDetails;
            if (d.exception?.objectId) void this.send("Runtime.releaseObject", { objectId: d.exception.objectId }).catch(() => undefined);
            this.console.add("exception", `${d.exception?.description ?? d.text}${d.url ? ` (${displayUrl(d.url)}:${(d.lineNumber ?? 0) + 1})` : ""}`);
            this.wake();
        });
        this.on("Log.entryAdded", (p: { entry: { level: string; text: string; url?: string } }) => {
            // The browser's hints to developers ("inputs should have autocomplete") and every site's missing favicon aren't news.
            if (p.entry.level === "verbose" || p.entry.url?.endsWith("/favicon.ico")) return;
            this.console.add(LEVELS[p.entry.level] ?? "log", `${p.entry.text}${p.entry.url ? ` (${displayUrl(p.entry.url)})` : ""}`);
            this.wake();
        });
        // A worker's requests are in the page's log, and so is its script, whose answer only the worker's session tells.
        // Of a frame from another site, and a shared worker, only how the request the page saw start ended: the log
        // knows no other of theirs.
        const network = (event: string, fn: (params: any, worker?: string) => void) =>
            this.unlisten.push(
                this.cdp.on(event, (params, sessionId) => {
                    if (sessionId === this.sessionId) fn(params);
                    else if (sessionId === undefined) return;
                    else if (this.workers.has(sessionId)) fn(params, sessionId);
                    else if (event !== "Network.requestWillBeSent" && (this.frames.has(sessionId) || this.sharedSessions.has(sessionId))) fn(params);
                }),
            );
        network("Network.requestWillBeSent", (p: { requestId: string; loaderId?: string; frameId?: string; type?: string; request: { method: string; url: string }; redirectResponse?: { status: number } }, worker) => {
            // The page's own request, sent round by wakeWorker: the same one still, not a redirect of the site's.
            const round = this.sentRound.get(p.requestId);
            if (round?.hopDue && p.redirectResponse) {
                round.hopDue = false;
                return;
            }
            if (worker) this.workerRequests.set(p.requestId, worker);
            else if (p.type === "Document" && p.frameId && !mainFrame(p)) this.frameDocuments.set(p.requestId, p.frameId);
            this.network.start(p.requestId, p.request.method, p.request.url, p.type, p.redirectResponse);
            this.wake();
            // A worker's script is no document's request. A shared worker is made known just before its script is asked for.
            const shared = !worker && p.type === "Script" && !p.loaderId ? [...this.sharedWorkers].findLast(([, w]) => w.url.split("#")[0] === p.request.url && Date.now() - w.at < SHARED_NEW_MS) : undefined;
            if (!shared) return;
            // Its one request: a later one for the same script is a dedicated worker's.
            this.sharedWorkers.delete(shared[0]);
            void this.sharedScript(p.requestId, shared[0]);
        });
        network("Network.responseReceived", (p: { requestId: string; loaderId?: string; type?: string; frameId?: string; response: { status: number } }, worker) => {
            this.network.response(p.requestId, p.response.status);
            // Its script, asked for by what started it, is the worker's from here.
            if (worker) this.workerRequests.set(p.requestId, worker);
            // The page's own response comes before the navigation it commits: kept until then.
            if (!worker && p.type === "Document" && mainFrame(p) && p.loaderId) this.document = { loaderId: p.loaderId, status: p.response.status };
        });
        network("Network.loadingFinished", (p: { requestId: string }) => {
            this.requestEnded(p.requestId);
            this.network.finish(p.requestId);
            this.wake();
        });
        network("Network.loadingFailed", (p: { requestId: string; errorText: string; canceled?: boolean }) => {
            this.requestEnded(p.requestId);
            this.network.fail(p.requestId, p.errorText, Boolean(p.canceled));
            this.wake();
        });
        this.on("Network.loadingFailed", (p: { requestId: string; type?: string; errorText: string }) => {
            if (p.type !== "Document") return;
            this.lastFailure = { loaderId: p.requestId, error: p.errorText };
            if (this.failed && !this.failed.error && this.failed.loaderId === p.requestId) {
                this.failed.error = p.errorText;
                this.changed();
            }
        });
        // Only from the desktop app's view of the page (host.ts): its real size, and the person using it directly.
        this.on("Cavvy.viewSize", (p: { width: number; height: number; scale: number }) => {
            if (this.o.hosted && p.width > 0 && p.height > 0) this.viewport = { width: p.width, height: p.height, scale: p.scale > 0 ? p.scale : 1 };
        });
        this.on("Cavvy.humanInput", () => {
            if (this.o.hosted && !this.closed) this.o.hooks.touched?.(this);
        });
        this.on("Page.screencastFrame", (p: { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } }) => {
            // Acknowledged at once: Chrome sends the next frame when the page changes; the pane's own pace is the feed's (feed.ts).
            this.send("Page.screencastFrameAck", { sessionId: p.sessionId }).catch(() => undefined);
            if (!this.streaming) return;
            this.fullFrames++;
            // The frame's CSS dimensions: its own label, right for a frame already in flight during a resize, unless its
            // picture is the current stream's size, which Chrome sometimes mislabels (frame-size.ts).
            const frame = { data: p.data, ...frameSize(p.metadata, this.viewport, () => pictureSize(p.data)) };
            // Watched over a network: which frames are shown, and when the still is, is another matter (far-stream.ts).
            if (this.far) return this.far.frame(frame, Bun.hash(p.data));
            this.o.hooks.frame(this, frame);
            this.paced(Date.now());
        });
    }

    /** A document or file request held for checking (Fetch), of the page or one of its frames (`sessionId`): let go, or failed. */
    private paused(p: Paused, sessionId: string) {
        const why = this.refusal(p.request.url);
        // The page's own document, or a frame's of the same site (another's workers are kept apart).
        const ours = p.frameId === this.targetId || originOf(p.request.url) === originOf(this.url);
        if (!why && sessionId === this.sessionId && ours && p.networkId && p.resourceType === "Document" && hostOf(p.request.url)) return void this.wakeWorker(p, p.networkId);
        if (why) this.console.add("error", `Blocked a load of ${displayUrl(p.request.url)}: ${why}`);
        const command = why ? this.cdp.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }, sessionId) : this.cdp.send("Fetch.continueRequest", { requestId: p.requestId }, sessionId);
        command.catch(() => undefined);
    }

    /**
     * The page's document, on its way to an address a saved service worker may be for. Chrome matches a page to its
     * worker as the page's load begins, but, with service workers bypassed, only if the worker is loaded by then:
     * navigator.serviceWorker.ready never came on the first visit after the browser started. So the worker is started
     * and the request sent round once more, to begin again (307: the same method and body). The site sees it once.
     */
    private async wakeWorker(p: Paused, networkId: string) {
        const go = (method: string) => this.send(method, { requestId: p.requestId }).catch(() => undefined);
        const url = p.request.url;
        await this.savedKnown;
        const scope = this.savedScope(url);
        // Once for each worker. And the page already has it loaded, if it's that page's too.
        if (!scope || scope === this.savedScope(this.url) || this.sentRound.get(networkId)?.scopes.has(scope)) return go("Fetch.continueRequest");
        // The command answers before the worker is loaded: that it's starting says it is. Several can have the scope: a
        // frame's on another site is saved apart, and the command starts only the site's own.
        const awake = await new Promise<boolean>((resolve) => {
            const look = () => [...this.awakeWorkers].some((id) => this.savedWorkers.get(id) === scope) && done(true);
            const done = (is: boolean) => {
                clearTimeout(timer);
                this.onAwake.delete(look);
                resolve(is);
            };
            const timer = setTimeout(() => done(false), WAKE_WAIT_MS);
            this.onAwake.add(look);
            this.send("ServiceWorker.startWorker", { scopeURL: scope }).then(look, () => done(false));
        });
        if (!awake) {
            // None is the site's own: not to be waited for again.
            for (const [id, s] of this.savedWorkers) if (s === scope) this.savedWorkers.delete(id);
            return go("Fetch.continueRequest");
        }
        const scopes = this.sentRound.get(networkId)?.scopes ?? new Set();
        this.sentRound.set(networkId, { scopes: scopes.add(scope), hopDue: true });
        // Refused when the request was given up meanwhile.
        await this.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 307, responseHeaders: [{ name: "Location", value: url }] }).catch(() => this.sentRound.delete(networkId));
    }

    /** The scope of the saved service worker for an address, as Chrome picks it: the longest. */
    private savedScope(url: string): string | undefined {
        let best: string | undefined;
        for (const scope of this.savedWorkers.values()) if (url.startsWith(scope) && scope.length > (best?.length ?? 0)) best = scope;
        return best;
    }

    /** A request is over: nothing more is kept of it but its line in the log. */
    private requestEnded(id: string) {
        this.workerRequests.delete(id);
        this.frameDocuments.delete(id);
        this.sentRound.delete(id);
    }

    /**
     * Says in the log how a shared worker's script loaded, which the page's session never hears. The worker is asked on
     * a session of its own, which tells of it once it runs. One that failed is gone, but only when nothing is attached
     * to it, so it's let go of between askings.
     */
    private async sharedScript(requestId: string, targetId: string) {
        for (;;) {
            const session = await this.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true }).catch(() => undefined);
            if (!session) {
                if (this.network.pending(requestId)) this.network.fail(requestId, "the worker didn't start", false);
                return this.wake();
            }
            this.sharedSessions.add(session.sessionId);
            const runs = await this.cdp.send("Network.enable", NETWORK_EVENTS, session.sessionId, SHARED_ASK_MS).then(
                () => true,
                () => false,
            );
            const open = () => !this.closed && this.network.pending(requestId);
            // Its word comes right behind the answer, unless the script came while nobody was attached.
            for (const end = Date.now() + SHARED_ASK_MS; runs && open() && Date.now() < end; ) await Bun.sleep(5);
            if (runs && open()) {
                this.network.finish(requestId);
                this.wake();
            }
            await this.send("Target.detachFromTarget", { sessionId: session.sessionId }).catch(() => undefined);
            this.sharedSessions.delete(session.sessionId);
            if (!open()) return;
            await Bun.sleep(SHARED_GO_MS);
        }
    }

    /**
     * A frame from another site, which Chrome runs in a process of its own: the page's request checks don't reach what it
     * loads after its first page (where it navigates itself, its own frames). It waits, attached, until it is checked the
     * same way; one that can't be checked never starts.
     */
    private async watchFrame(sessionId: string, frameId: string) {
        if (this.closed) return;
        this.frames.set(sessionId, frameId);
        try {
            await Promise.all([
                this.cdp.send("Fetch.enable", { patterns: CHECKED_REQUESTS }, sessionId),
                this.cdp.send("Network.enable", NETWORK_EVENTS, sessionId),
                this.cdp.send("Network.setBypassServiceWorker", { bypass: true }, sessionId),
                this.cdp.send("Target.setAutoAttach", CHILD_ATTACH, sessionId),
            ]);
        } catch {
            return;
        }
        await this.cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => undefined);
    }

    /**
     * A dedicated worker of the page's, one of its workers', or one of a frame's (`parent`: the session it was started
     * from), held as it starts: let go, whatever its session answers. The files it reads are checked where its page's or
     * frame's are, not on its own session.
     */
    private async watchWorker(sessionId: string, parent: string) {
        if (this.closed) return;
        // A frame's requests aren't in the page's log, nor are its workers'.
        if (!this.frames.has(parent)) {
            this.workers.set(sessionId, parent);
            // Its own workers are attached too: only their sessions say how their scripts loaded.
            await Promise.allSettled([this.cdp.send("Network.enable", NETWORK_EVENTS, sessionId), this.cdp.send("Target.setAutoAttach", CHILD_ATTACH, sessionId)]);
        }
        await this.cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => undefined);
    }

    /** A worker that ended, and those it started with it, say nothing more of what they were loading. */
    private workerEnded(sessionId: string) {
        if (!this.workers.delete(sessionId)) return;
        for (const [child, parent] of this.workers) if (parent === sessionId) this.workerEnded(child);
        for (const [id, worker] of this.workerRequests) {
            if (worker !== sessionId) continue;
            this.workerRequests.delete(id);
            this.network.fail(id, "", true);
        }
        this.wake();
    }

    /** Why a page may not be at (or load) this address, if it may not: the URL policy, then the permission rules' deny rules. */
    private refusal(url: string): string | undefined {
        const policy = { allowFile: this.o.allowFile };
        if (!allowedPage(url, this.o.root, policy)) return (checkUrl(url, this.o.root, policy) as { error: string }).error;
        if (nowhere(url)) return undefined;
        const approved: BrowserApproval = { file: this.approvedFile, host: this.control.owner === "human" ? hostOf(url) : this.approvedHost };
        return this.o.refuse?.(url, approved);
    }

    /** The address changed to somewhere that isn't allowed (a script, a link): back to a blank page. */
    private async block(url: string, why: string) {
        this.console.add("error", `Navigation to ${displayUrl(url)} was blocked: ${why}`);
        await this.send("Page.navigate", { url: "about:blank" }).catch(() => undefined);
    }

    private async refreshHistory() {
        try {
            const h = await this.send<{ currentIndex: number; entries: unknown[] }>("Page.getNavigationHistory");
            const back = h.currentIndex > 0;
            const forward = h.currentIndex < h.entries.length - 1;
            if (back !== this.canGoBack || forward !== this.canGoForward) {
                this.canGoBack = back;
                this.canGoForward = forward;
                this.changed();
            }
        } catch {
            // closed meanwhile
        }
    }

    /** A download it started was refused: the agent reads it in the log, the person is told by the pane. */
    downloadRefused(name: string) {
        this.console.add("download", `A download was blocked: ${name}. Downloads aren't saved.`);
        if (this.control.owner !== "human") return;
        this.download = { id: (this.download?.id ?? 0) + 1, name };
        this.changed();
    }

    /** Called with what the browser knows of the target, when it changes. */
    targetChanged(info: { title?: string; url?: string }) {
        if (info.title !== undefined && info.title !== this.title) {
            this.title = info.title;
            this.changed();
        }
    }

    /**
     * Waits until `done()` holds, for at most `ms`: true if it did. Re-checked at every event from the page. Rejects when
     * `signal` aborts or the tab closes.
     */
    waitUntil(done: () => boolean, ms: number, signal?: AbortSignal): Promise<boolean> {
        return new Promise((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = (outcome: boolean | Error) => {
                clearTimeout(timer);
                this.waiters.delete(check);
                signal?.removeEventListener("abort", abort);
                if (outcome instanceof Error) reject(outcome);
                else resolve(outcome);
            };
            const check = () => {
                if (this.closed) finish(new BrowserError("This tab was closed."));
                else if (done()) finish(true);
            };
            const abort = () => finish(new BrowserError("Interrupted by user."));
            if (signal?.aborted) return abort();
            this.waiters.add(check);
            signal?.addEventListener("abort", abort, { once: true });
            timer = setTimeout(() => finish(false), Math.max(0, ms));
            check();
        });
    }

    /** Waits for the page to go quiet: loaded, and no request in flight for a moment. Never longer than `maxMs`. */
    async settle(signal?: AbortSignal, maxMs = SETTLE_MAX_MS) {
        const deadline = Date.now() + maxMs;
        for (;;) {
            const left = deadline - Date.now();
            if (left <= 0) return;
            if (this.loading || this.inflight > 0) {
                await this.waitUntil(() => !this.loading && this.inflight === 0, left, signal);
                continue;
            }
            if (!(await this.waitUntil(() => this.loading || this.inflight > 0, Math.min(QUIET_MS, left), signal))) return;
        }
    }

    // -----------------------------------------------------------------------
    // Navigation

    /**
     * Runs `start`, which makes the page navigate, and waits for the new page to load. False if it hadn't within
     * `timeoutMs`. `start` answers false when there is no new page to wait for.
     */
    private async navigate(start: () => Promise<void | false>, signal: AbortSignal | undefined, timeoutMs: number): Promise<boolean> {
        const before = this.navigations;
        const deadline = Date.now() + timeoutMs;
        if ((await start()) === false) return true;
        // A navigation that changes nothing (the same fragment) or is refused leaves the count where it was: not waited for long.
        if (!(await this.waitUntil(() => this.navigations > before, Math.min(timeoutMs, 5000), signal))) return true;
        const loaded = await this.waitUntil(() => !this.loading, deadline - Date.now(), signal);
        if (loaded) await this.settle(signal);
        return loaded;
    }

    /**
     * Before the tab goes elsewhere: a page that hangs (an endless loop) never lets go of it, so one that doesn't
     * answer is ended. Asked before, not after: Chrome neither asks nor ends a page that is on its way somewhere, so
     * a load under way is stopped first.
     */
    private async endIfHung(signal: AbortSignal | undefined) {
        if (signal) this.stillAgent(signal);
        // One holding a dialog answers nothing either, and isn't hung. The page that opened it, or one it opened, would
        // end with it (they share a process), and what was typed there: then it's left as it is.
        if (this.crashed || this.ending || this.dialog || this.kin.size > 1) return;
        let answered = false;
        const answer = () => {
            answered = true;
            this.wake();
        };
        if (this.loading) this.send("Page.stopLoading").catch(() => undefined);
        this.send("Runtime.evaluate", { expression: "0" }).then(answer, answer);
        if ((await this.waitUntil(() => answered || this.dialog !== undefined, HUNG_MS, signal)) || this.kin.size > 1) return;
        this.ending = "asked";
        // Not waited for: the page is gone before it could answer.
        this.send("Page.crash").catch(() => undefined);
        try {
            await this.waitUntil(() => this.ending === "ended", HUNG_MS, signal);
        } finally {
            if (this.ending === "asked") this.ending = undefined;
        }
    }

    /** Opened by `opener`, a tab of the same browser. */
    openedBy(opener: Page) {
        this.kin = opener.kin;
        this.kin.add(this);
    }

    /**
     * Opens `url` (already checked by the URL policy) and waits for the load. False if it was still loading after
     * `timeoutMs`. `person`: asked for at the pane, not by the agent: the pane says itself that a page didn't load
     * (`failed`) or was a download, so neither is an error.
     */
    goto(url: string, signal?: AbortSignal, timeoutMs = LOAD_TIMEOUT_MS, person = false): Promise<boolean> {
        this.ready();
        return this.navigate(async () => {
            await this.endIfHung(signal);
            if (signal) this.stillAgent(signal);
            const before = this.documents;
            const r = await (person ? this.sentByPerson(url) : this.send<{ errorText?: string }>("Page.navigate", { url }));
            if (!r.errorText) return;
            if (!person) throw new BrowserError(navigationFailure(url, r.errorText));
            // Left for another page before it came, a download, or an answer with no page: the tab stays where it is.
            if (/ERR_ABORTED/.test(r.errorText)) return false;
            if (!(await this.waitUntil(() => this.documents > before, ERROR_PAGE_MS, signal))) throw new BrowserError(`${loadFailure(url, r.errorText)}.`);
        }, signal, timeoutMs);
    }

    /** Page.navigate, answered once the site has: however long it takes, or as the tab is closed. */
    private async sentByPerson(url: string): Promise<{ errorText?: string }> {
        const over = new AbortController();
        const left = { errorText: "net::ERR_ABORTED" };
        try {
            return await Promise.race([this.send<{ errorText?: string }>("Page.navigate", { url }, 2 * PERSON_LOAD_MS), this.waitUntil(() => false, PERSON_LOAD_MS, over.signal).then(() => left, () => left)]);
        } finally {
            over.abort();
        }
    }

    /**
     * Only called after BrowserNavigate authorization: the exact canonical file is allowed for this load, and the host for
     * as long as the tab stays on it.
     */
    async gotoApproved(url: string, signal?: AbortSignal): Promise<boolean> {
        this.stillAgent(signal);
        if (url.startsWith("file:")) {
            const checked = checkUrl(url, this.o.root, { allowFile: this.o.allowFile });
            if (!checked.ok) throw new BrowserError(checked.error);
            this.approvedFile = realpathSync(fileURLToPath(url));
        }
        const before = this.approvedHost;
        const documents = this.documents;
        this.approvedHost = hostOf(url);
        this.approving++;
        try {
            return await this.goto(url, signal);
        } finally {
            this.approving--;
            this.approvedFile = undefined;
            // A load that never became a page (a 204, a download, one stopped) left the tab where it was, with what it was let
            // do there; one that went anywhere (an error page too) holds only on the host it was let open on.
            if (this.documents === documents) this.approvedHost = before;
            else if (hostOf(this.url) !== this.approvedHost) this.approvedHost = undefined;
        }
    }

    async go(delta: -1 | 1, signal?: AbortSignal, timeoutMs = LOAD_TIMEOUT_MS): Promise<boolean> {
        this.ready();
        return this.navigate(async () => {
            const h = await this.send<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory");
            const entry = h.entries[h.currentIndex + delta];
            if (!entry) throw new BrowserError(delta < 0 ? "This tab has no earlier page to go back to." : "This tab has no later page to go forward to.");
            await this.endIfHung(signal);
            if (signal) this.stillAgent(signal);
            await this.send("Page.navigateToHistoryEntry", { entryId: entry.id });
        }, signal, timeoutMs);
    }

    reload(signal?: AbortSignal, timeoutMs = LOAD_TIMEOUT_MS): Promise<boolean> {
        if (this.closed) return Promise.reject(new BrowserError("This tab was closed."));
        return this.navigate(async () => {
            // A crashed tab and one holding a dialog are what a reload is for.
            await this.endIfHung(signal);
            if (signal) this.stillAgent(signal);
            if (this.dialog) await this.send("Page.handleJavaScriptDialog", { accept: false }).catch(() => undefined);
            if (signal) this.stillAgent(signal);
            await this.send("Page.reload");
        }, signal, timeoutMs);
    }

    async setViewport(v: Viewport) {
        // A view in the desktop app is the size the window gives it (Cavvy.viewSize says what that is).
        if (this.o.hosted) return;
        this.viewport = v;
        // After any screenshot under way, which would put the old size back (`captures`).
        if (this.captures.size) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([Promise.allSettled([...this.captures]), new Promise((r) => (timer = setTimeout(r, CAPTURE_WAIT_MS)))]);
            clearTimeout(timer);
        }
        await this.applyViewport();
    }

    /**
     * The size it's streamed at (undefined: the agent's again). One in the desktop app takes it while its window doesn't
     * show it; one it shows keeps the window's.
     */
    async streamedAt(v?: Viewport) {
        if (!this.o.hosted) return this.setViewport(v ?? AGENT_VIEWPORT);
        if (!v && !this.sizedAway) return;
        this.sizedAway = v !== undefined;
        // An app from before this keeps the size it has.
        await this.send("Cavvy.setSize", v ? { width: v.width, height: v.height } : {}).catch(() => undefined);
    }
    /** In the desktop app, it was asked to take such a size. */
    sizedAway = false;

    /** The page's size as Chrome lays it out: the latest one set, which another call may have set while this one waited. */
    private applyViewport() {
        const v = this.viewport;
        // One still being taken (held up past the wait, or begun since) would put the old size back: set again after.
        if (this.captures.size) this.resizeAfterCapture = true;
        return this.send("Emulation.setDeviceMetricsOverride", { width: v.width, height: v.height, deviceScaleFactor: v.scale, mobile: false });
    }

    /** A screenshot of the page (Page.captureScreenshot), counted while it's taken (`captures`). */
    private capture(params: Record<string, unknown>): Promise<{ data: string }> {
        const shot = this.send<{ data: string }>("Page.captureScreenshot", params);
        this.captures.add(shot);
        const done = () => {
            this.captures.delete(shot);
            if (this.captures.size || !this.resizeAfterCapture) return;
            this.resizeAfterCapture = false;
            if (!this.closed && !this.o.hosted) void this.applyViewport().catch(() => undefined);
        };
        shot.then(done, done);
        return shot;
    }

    // -----------------------------------------------------------------------
    // Reading

    /** The page's outline, with a ref for each element to act on. */
    async outline(): Promise<{ text: string; lines: number; shown: number }> {
        if (!allowedPage(this.url, this.o.root, { allowFile: this.o.allowFile })) throw new BrowserError(`This tab is at ${displayUrl(this.url)}, which the browser here doesn't show.`);
        const [tree, dom] = await Promise.all([this.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree"), this.send("DOMSnapshot.captureSnapshot", { computedStyles: [] })]);
        const outline = outlineOf(tree.nodes, { refs: this.refs, dom: domFacts(dom), maxChars: SNAPSHOT_CHARS });
        this.refs.replace(outline.entries);
        return outline;
    }

    /** The document's title, from the page itself (the target's own can be a step behind). */
    async readTitle(): Promise<string> {
        // A page held by a dialog (or crashed) answers nothing.
        if (this.dialog || this.crashed) return this.title;
        try {
            const r = await this.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression: "document.title", returnByValue: true });
            if (typeof r.result.value === "string" && r.result.value !== this.title) {
                this.title = r.result.value;
                this.changed();
            }
        } catch {
            // keeps what it knew
        }
        return this.title;
    }

    /**
     * A screenshot: the viewport, the whole page (up to a height), or `clip`, a box in the viewport's CSS pixels. Its size
     * is in CSS pixels whatever the device scale, so it doesn't depend on who is watching.
     */
    async screenshot(o: { fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number } } = {}): Promise<ImagePart & { width: number; height: number }> {
        this.ready();
        const m = await this.send<{ cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number }; cssContentSize: { width: number; height: number } }>("Page.getLayoutMetrics");
        const v = m.cssVisualViewport;
        const region = o.fullPage ? { x: 0, y: 0, width: Math.ceil(m.cssContentSize.width), height: Math.min(Math.ceil(m.cssContentSize.height), FULL_PAGE_MAX_HEIGHT) } : o.clip ? { ...o.clip, x: o.clip.x + v.pageX, y: o.clip.y + v.pageY } : { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight };
        const shoot = async (format: "png" | "jpeg") => {
            const r = await this.capture({ format, ...(format === "jpeg" ? { quality: 80 } : {}), clip: { ...region, scale: 1 / this.viewport.scale }, captureBeyondViewport: o.fullPage === true });
            return r.data;
        };
        let data = await shoot("png");
        let mediaType = "image/png";
        // A busy page's PNG can be several megabytes; the same view as a JPEG is a fraction.
        if (data.length > SCREENSHOT_MAX_BASE64) {
            data = await shoot("jpeg");
            mediaType = "image/jpeg";
        }
        return { type: "image", mediaType, data, width: Math.round(region.width), height: Math.round(region.height) };
    }

    /** Evaluates JavaScript in the page; its value as JSON (a description of what JSON can't carry), redacted and capped. */
    async evaluate(expression: string, signal?: AbortSignal): Promise<string> {
        this.ready();
        const group = `cavvy-eval-${++this.evaluation}`;
        let finished = false;
        const release = () => this.send("Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => undefined);
        try {
            if (signal) this.stillAgent(signal);
            const pending = this.send<{ result: RemoteObject & { objectId?: string }; exceptionDetails?: { text: string; exception?: { description?: string } } }>("Runtime.evaluate", { expression, awaitPromise: true, userGesture: true, allowUnsafeEvalBlockedByCSP: true, timeout: 15_000, objectGroup: group }, 20_000);
            void pending.then(() => { if (finished) void release(); }, () => { if (finished) void release(); });
            const r = await raceAbort(pending, signal);
            if (r.exceptionDetails) throw new BrowserError(`The expression threw: ${redact(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).slice(0, 2000)}`);
            const o = r.result;
            let text: string | undefined;
            if (o.type === "undefined") text = "undefined";
            else if (o.objectId && o.type === "object" && o.subtype !== "null") {
                // Reading the value runs the page's getters: the agent's step, though the user may have used the tab meanwhile.
                if (signal) this.stillAgent(signal);
                const s = await this.send<{ result: { value?: string } }>("Runtime.callFunctionOn", { objectId: o.objectId, functionDeclaration: SERIALIZE, returnByValue: true });
                text = s.result.value;
            } else text = o.value !== undefined ? (JSON.stringify(o.value, null, 2) ?? String(o.value)) : (o.unserializableValue ?? o.description ?? o.type);
            const safe = redact(text ?? o.description ?? o.type);
            return safe.length > EVAL_MAX_CHARS ? `${safe.slice(0, EVAL_MAX_CHARS)}\n… (${safe.length - EVAL_MAX_CHARS} more characters)` : safe;
        } finally {
            finished = true;
            void release();
        }
    }

    /** The dropdown whose options the pane shows (`object`: it, in the page), or none any more. */
    setChoice(choice: Omit<PendingChoice, "id"> | undefined, object?: string) {
        if (!choice && !this.choice) return;
        this.choice = choice && { ...choice, id: ++this.choices };
        this.choiceOf = choice ? object : undefined;
        if (!choice) void this.send("Runtime.releaseObjectGroup", { objectGroup: CHOICE_OBJECTS }).catch(() => undefined);
        this.changed();
    }

    /**
     * The person picked an option of the dropdown the pane shows (by its place in the list), or closed the list.
     * `list` is the list they did it in (PendingChoice.id): when that's no longer the one that's open (another was
     * opened since their pane last heard), nothing is picked and the open one stays.
     */
    async choose(index?: number, list?: number) {
        const object = this.choiceOf;
        const choice = this.choice;
        if (list !== undefined && choice && choice.id !== list) return;
        if (!choice || !object) throw new BrowserError("No list is open in this tab.");
        try {
            const option = index !== undefined && Number.isInteger(index) ? choice.options[index] : undefined;
            if (option && !option.disabled) await this.send("Runtime.callFunctionOn", { objectId: object, functionDeclaration: PICK_OPTION, arguments: [{ value: index }, { value: option.label }] });
        } finally {
            if (this.choiceOf === object) this.setChoice(undefined);
        }
    }

    /** Answers the dialog the page is showing. */
    async answerDialog(accept: boolean, promptText?: string) {
        if (!this.dialog) throw new BrowserError("No JavaScript dialog is open in this tab.");
        await this.send("Page.handleJavaScriptDialog", { accept, ...(promptText !== undefined ? { promptText } : {}) });
    }

    // -----------------------------------------------------------------------
    // Streaming

    /** The pace of the pictures of a pane that's watched over a network, while it is. */
    private far?: FarStream<{ data: string; width: number; height: number }>;

    /**
     * Frames of the page go to the hooks, at the page's size and scale. `stillScale`: its pane is watched over a
     * network, so they're lighter while the page moves (FAR_QUALITY, and the page drawn at 1x: BrowserSession.drawn),
     * and the still when it stops is the sharp one, drawn again at the pane's scale, or the browser's if that's more
     * (still). `weight`: lighter ones still (LIGHT). `side`: how many pixels its longer side is drawn at, where that's less.
     */
    async startScreencast(stillScale?: number, weight: Weight = 0, side?: number) {
        const light = weight ? LIGHT[weight] : undefined;
        if (light) stillScale ??= this.viewport.scale;
        const far = stillScale !== undefined;
        const drawn = light ? 1 : this.viewport.scale;
        // Whatever shape the page has: the agent may give it another while this runs.
        const [width, height] = side ? [side, side] : [this.viewport.width * drawn, this.viewport.height * drawn];
        this.side = side;
        this.streaming = true;
        this.streamEpoch++;
        this.fullFrames = 0;
        this.far?.stop();
        this.far = far
            ? new FarStream({
                  ...(weight === 2 ? { stoppedMs: 400 } : {}),
                  show: (frame) => this.streaming && !this.closed && this.o.hooks.frame(this, frame),
                  still: async () => {
                      if (!this.streaming || this.closed) return undefined;
                      const { width, height } = this.viewport;
                      const data = await this.still(stillScale!, light?.still);
                      return { frame: { data, width, height }, key: Bun.hash(data) };
                  },
              })
            : undefined;
        // Started before the page has drawn at the size it was just given, its first frame is the old picture labelled with
        // the new size: it starts once the page has drawn twice, or a moment has passed (a page stuck in a dialog draws nothing).
        await this.send("Runtime.evaluate", { expression: "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))", awaitPromise: true }, 1000).catch(() => undefined);
        // One size and quality throughout: a stream that changed them while scrolling (restarting it each time) saved a
        // few milliseconds and cost a blur, a stall and a pop on every gesture.
        await this.send("Page.startScreencast", { format: "jpeg", quality: light?.moving ?? (far ? FAR_QUALITY : STREAM_QUALITY), maxWidth: Math.round(width), maxHeight: Math.round(height), everyNthFrame: 1 });
        // An idle page doesn't repaint for a new stream: it starts from a still unless a frame beats it.
        if (this.far) this.far.start();
        else this.settleLater();
    }

    /** A frame arrived: once frames stop, the page has settled. */
    private paced(now: number) {
        if (now >= this.stillUntil) this.settleLater();
    }

    private settleLater() {
        clearTimeout(this.settleTimer);
        this.settleTimer = setTimeout(() => void this.settleStream(), SETTLE_MS);
    }

    /**
     * The page has stopped changing: a still, unless a frame comes meanwhile. Chrome doesn't repaint for a new stream,
     * and can drop the last frame of a burst. The still never holds up frames: one that arrives while it's taken is
     * newer, and the still is dropped.
     */
    private async settleStream() {
        clearTimeout(this.settleTimer);
        const epoch = this.streamEpoch;
        if (!this.streaming || this.closed) return;
        const seen = this.fullFrames;
        this.stillUntil = Infinity;
        try {
            const data = await this.still(this.viewport.scale);
            if (this.streaming && !this.closed && epoch === this.streamEpoch && this.fullFrames === seen) {
                this.o.hooks.frame(this, { data, width: this.viewport.width, height: this.viewport.height });
            }
        } catch {
            // A closing/crashed page needs no final picture.
        } finally {
            this.stillUntil = Date.now() + STILL_ECHO_MS;
        }
    }

    /**
     * The still of the pane's stream, drawn at `scale` (the pane's), or at the browser's own (chrome.ts BROWSER_SCALE)
     * when that's more. Taken at a scale below the browser's, Chrome sent no frame of the stream for what the page drew
     * a moment after, and the pane kept the old picture until the page changed again (#126): changed the moment a
     * still came back, the page sent none for 24 changes of 32 at scale 1 and at 1.5 (Chrome 158 on Linux); drawn at
     * the browser's scale, none of 32 was lost. The pane draws a picture at the page's size, whatever its pixels.
     */
    private async still(scale: number, webp?: number): Promise<string> {
        const at = Math.max(scale, BROWSER_SCALE);
        const { width, height, scale: drawn } = this.viewport;
        // Drawn again at another scale: a clip, which is in the page's coordinates, so where it's scrolled to.
        let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
        if (at !== drawn) {
            const { cssVisualViewport: v } = await this.send<{ cssVisualViewport: { pageX: number; pageY: number } }>("Page.getLayoutMetrics");
            clip = { x: v.pageX, y: v.pageY, width, height, scale: at / drawn };
        }
        const k = this.side ? this.side / (Math.max(width, height) * at) : 1;
        const { data } = await this.capture({ format: webp && k >= 1 ? "webp" : "jpeg", quality: (k >= 1 && webp) || STREAM_QUALITY, captureBeyondViewport: false, ...(clip ? { clip } : {}) });
        // Made smaller here: taken smaller, frames after it go missing (above).
        return k < 1 ? await shrunk(data, Math.max(1, Math.round(width * at * k)), Math.max(1, Math.round(height * at * k)), webp ?? 80).catch(() => data) : data;
    }

    async stopScreencast() {
        if (!this.streaming) return;
        this.streaming = false;
        this.streamEpoch++;
        clearTimeout(this.settleTimer);
        this.far?.stop();
        await this.send("Page.stopScreencast").catch(() => undefined);
    }

    get screencasting(): boolean {
        return this.streaming;
    }

    /** The tab is gone: nothing waits for it any more, and it hears nothing more. */
    dispose() {
        if (this.closed) return;
        this.closed = true;
        this.kin.delete(this);
        this.streaming = false;
        this.streamEpoch++;
        clearTimeout(this.settleTimer);
        this.far?.stop();
        for (const off of this.unlisten) off();
        this.unlisten = [];
        this.wake();
        this.waiters.clear();
    }
}

/** `promise`, or a rejection as soon as `signal` aborts (the work it started goes on, bounded by its own limit). */
export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(new BrowserError("Interrupted by user."));
        promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
    });
}
