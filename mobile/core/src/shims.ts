// What a page has and JavaScriptCore alone doesn't, as much of it as the window's state code uses. Loaded first.
// What needs the phone itself (timers, sockets, storage, random bytes) is asked of Swift through `native`
// (mobile/app/App/Core.swift).

import { toJson } from "./json";

/** What Swift gives this code to call. Strings and numbers only: nothing here holds an object of the other side's. */
export interface Native {
    log(text: string): void;
    /** Calls `phone.fire(id)` in `ms`. */
    timer(id: number, ms: number): void;
    clearTimer(id: number): void;
    wsOpen(id: number, url: string, protocols: string): void;
    wsSend(id: number, text: string): void;
    wsPing(id: number): void;
    wsClose(id: number, code: number): void;
    /** Kept for the next run (null: forgotten). */
    store(key: string, value: string | null): void;
    /** `n` random bytes, as hex. */
    random(n: number): string;
    /** A view's value now, as JSON. */
    emit(view: string, json: string): void;
    /** A call Swift made is answered. */
    done(id: number, ok: boolean, json: string): void;
    /** Asks Swift to do something: `phone.answer(id, ok, json)` once it's done. */
    ask(id: number, op: string, json: string): void;
}

declare global {
    // eslint-disable-next-line no-var
    var native: Native;
    // eslint-disable-next-line no-var
    var boot: { storage: Record<string, string>; name: string; locale?: string; background?: boolean };
}

const g = globalThis as unknown as Record<string, unknown>;

// ---------------------------------------------------------------------------
// Timers.

const timers = new Map<number, { fn: (...a: unknown[]) => void; args: unknown[]; every?: number }>();
let nextTimer = 1;
const add = (fn: (...a: unknown[]) => void, ms: unknown, args: unknown[], every: boolean) => {
    const id = nextTimer++;
    const wait = Math.max(0, Number(ms) || 0);
    timers.set(id, { fn, args, ...(every ? { every: Math.max(1, wait) } : {}) });
    native.timer(id, wait);
    return id;
};
const drop = (id: unknown) => {
    if (typeof id === "number" && timers.delete(id)) native.clearTimer(id);
};
export function fire(id: number) {
    const t = timers.get(id);
    if (!t) return;
    if (t.every) native.timer(id, t.every);
    else timers.delete(id);
    t.fn(...t.args);
}
g.setTimeout = (fn: never, ms: unknown, ...args: unknown[]) => add(fn, ms, args, false);
g.setInterval = (fn: never, ms: unknown, ...args: unknown[]) => add(fn, ms, args, true);
g.clearTimeout = g.clearInterval = drop;
const started = Date.now();
g.performance ??= { now: () => Date.now() - started, timeOrigin: started, mark: () => {}, measure: () => {} };
/** A frame: what's put off to one is shown together, as on a page. */
g.requestAnimationFrame = (fn: (t: number) => void) => add(() => fn(performance.now()), 16, [], false);
g.cancelAnimationFrame = drop;
g.queueMicrotask ??= (fn: () => void) => void Promise.resolve().then(fn);
g.requestIdleCallback = (fn: (d: { timeRemaining: () => number; didTimeout: boolean }) => void) => add(() => fn({ timeRemaining: () => 10, didTimeout: false }), 50, [], false);
g.cancelIdleCallback = drop;

// ---------------------------------------------------------------------------
// Console, storage, random.

const line = (a: unknown[]) => a.map((x) => (x instanceof Error ? `${x.message}\n${x.stack ?? ""}` : typeof x === "string" ? x : JSON.stringify(x))).join(" ");
g.console = Object.fromEntries(["log", "info", "warn", "error", "debug"].map((k) => [k, (...a: unknown[]) => native.log(`${k === "log" ? "" : `${k}: `}${line(a)}`)]));

class Store {
    private m: Map<string, string>;
    constructor(
        from: Record<string, string>,
        private keep: boolean,
    ) {
        this.m = new Map(Object.entries(from));
    }
    getItem(k: string) {
        return this.m.get(String(k)) ?? null;
    }
    setItem(k: string, v: string) {
        v = String(v);
        if (this.m.get(k) === v) return;
        this.m.set(k, v);
        if (this.keep) native.store(k, v);
    }
    removeItem(k: string) {
        if (this.m.delete(k) && this.keep) native.store(k, null);
    }
    clear() {
        for (const k of [...this.m.keys()]) this.removeItem(k);
    }
    key(i: number) {
        return [...this.m.keys()][i] ?? null;
    }
    get length() {
        return this.m.size;
    }
}
// The app has one window for as long as it's installed: what a tab keeps for its own life is kept too.
g.localStorage = g.sessionStorage = new Store(boot.storage, true);
// But for where the window was: the app opens on the list, and a session nobody's looking at isn't read.
localStorage.removeItem("cavvy.navigation");

const bytes = (n: number) => {
    const hex = native.random(n);
    return Uint8Array.from({ length: n }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
};
g.crypto = {
    getRandomValues<T extends ArrayBufferView>(a: T): T {
        new Uint8Array(a.buffer, a.byteOffset, a.byteLength).set(bytes(a.byteLength));
        return a;
    },
    randomUUID() {
        const b = bytes(16);
        b[6] = (b[6]! & 15) | 64;
        b[8] = (b[8]! & 63) | 128;
        const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    },
};

// ---------------------------------------------------------------------------
// Text, URLs.

class Encoder {
    encode(s = "") {
        const out: number[] = [];
        for (const ch of s) {
            const c = ch.codePointAt(0)!;
            if (c < 0x80) out.push(c);
            else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
            else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
            else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        }
        return Uint8Array.from(out);
    }
}
/** UTF-8 only. What isn't, throws when `fatal` (that's how a file is told from text), else is U+FFFD. */
class Decoder {
    private fatal: boolean;
    constructor(_label?: string, o?: { fatal?: boolean }) {
        this.fatal = Boolean(o?.fatal);
    }
    decode(v?: ArrayBufferView | ArrayBuffer) {
        if (!v) return "";
        const b = v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
        const parts: string[] = [];
        let out: number[] = [];
        let i = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
        while (i < b.length) {
            const c = b[i++]!;
            if (c < 0x80) out.push(c);
            else {
                // How many bytes follow, and the least its first may be (an overlong form, a surrogate or past the last is none).
                const n = c >= 0xc2 && c < 0xe0 ? 1 : c >= 0xe0 && c < 0xf0 ? 2 : c >= 0xf0 && c < 0xf5 ? 3 : 0;
                const low = c === 0xe0 ? 0xa0 : c === 0xf0 ? 0x90 : 0x80;
                const high = c === 0xed ? 0x9f : c === 0xf4 ? 0x8f : 0xbf;
                let code = n === 1 ? c & 31 : n === 2 ? c & 15 : c & 7;
                let k = 0;
                for (; k < n; k++) {
                    const x = b[i + k];
                    if (x === undefined || x < (k ? 0x80 : low) || x > (k ? 0xbf : high)) break;
                    code = (code << 6) | (x & 63);
                }
                i += k;
                if (!n || k < n) {
                    if (this.fatal) throw new TypeError("The encoded data was not valid utf-8");
                    out.push(0xfffd);
                } else if (code < 0x10000) out.push(code);
                else out.push(0xd800 + ((code - 0x10000) >> 10), 0xdc00 + ((code - 0x10000) & 1023));
            }
            if (out.length > 8000) {
                parts.push(String.fromCharCode(...out));
                out = [];
            }
        }
        parts.push(String.fromCharCode(...out));
        return parts.join("");
    }
}

/** Bytes held here: as much of a Blob and a File as a picked one needs. */
class Bytes {
    readonly type: string;
    readonly size: number;
    private b: Uint8Array;
    constructor(parts: (Uint8Array | ArrayBuffer | string | Bytes)[] = [], o?: { type?: string }) {
        const all = parts.map((x) => (typeof x === "string" ? new Encoder().encode(x) : x instanceof Bytes ? x.b : x instanceof ArrayBuffer ? new Uint8Array(x) : x));
        this.size = all.reduce((n, x) => n + x.length, 0);
        this.b = all.length === 1 ? all[0]! : new Uint8Array(this.size);
        if (all.length > 1) all.reduce((at, x) => (this.b.set(x, at), at + x.length), 0);
        this.type = o?.type ?? "";
    }
    arrayBuffer = async () => this.b.slice().buffer;
    text = async () => new Decoder().decode(this.b);
}
class Picked extends Bytes {
    constructor(
        parts: (Uint8Array | ArrayBuffer | string | Bytes)[],
        readonly name: string,
        o?: { type?: string },
    ) {
        super(parts, o);
    }
}
g.Blob ??= Bytes;
g.File ??= Picked;
g.TextEncoder ??= Encoder;
g.TextDecoder ??= Decoder;

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
g.btoa ??= (s: string) => {
    let out = "";
    for (let i = 0; i < s.length; i += 3) {
        const [a, b, c] = [s.charCodeAt(i), s.charCodeAt(i + 1), s.charCodeAt(i + 2)];
        out += B64[a >> 2]! + B64[((a & 3) << 4) | (b >> 4 || 0)]! + (i + 1 < s.length ? B64[((b & 15) << 2) | (c >> 6 || 0)]! : "=") + (i + 2 < s.length ? B64[c & 63]! : "=");
    }
    return out;
};
g.atob ??= (s: string) => {
    let out = "";
    let bits = 0;
    let n = 0;
    for (const ch of s.replace(/[=\s]/g, "")) {
        bits = (bits << 6) | B64.indexOf(ch);
        n += 6;
        if (n >= 8) out += String.fromCharCode((bits >> (n -= 8)) & 255);
    }
    return out;
};

class Params {
    private l: [string, string][];
    constructor(q: string | Record<string, string> | [string, string][] = "") {
        const un = (s: string) => {
            try {
                return decodeURIComponent(s.replace(/\+/g, " "));
            } catch {
                return s;
            }
        };
        this.l = typeof q === "string" ? q.replace(/^\?/, "").split("&").filter(Boolean).map((p) => { const i = p.indexOf("="); return i < 0 ? [un(p), ""] : [un(p.slice(0, i)), un(p.slice(i + 1))]; }) : Array.isArray(q) ? q : Object.entries(q);
    }
    get(k: string) {
        return this.l.find((x) => x[0] === k)?.[1] ?? null;
    }
    has(k: string) {
        return this.l.some((x) => x[0] === k);
    }
    set(k: string, v: string) {
        this.l = [...this.l.filter((x) => x[0] !== k), [k, String(v)]];
    }
    delete(k: string) {
        this.l = this.l.filter((x) => x[0] !== k);
    }
    [Symbol.iterator]() {
        return this.l[Symbol.iterator]();
    }
    toString() {
        return this.l.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    }
}
/** Enough of URL for addresses with a host, taken apart and put together. */
class Url {
    protocol: string;
    username = "";
    password = "";
    hostname: string;
    port: string;
    pathname: string;
    hash: string;
    searchParams: Params;
    constructor(s: string, base?: string | Url) {
        let m = /^([a-z][a-z0-9+.-]*:)\/\/(?:([^/?#@]*)@)?(\[[^\]]*\]|[^/?#:]*)(?::(\d+))?([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(String(s).trim());
        if (!m && base !== undefined) {
            const b = new Url(String(base));
            const path = String(s);
            m = /^([a-z][a-z0-9+.-]*:)\/\/(?:([^/?#@]*)@)?(\[[^\]]*\]|[^/?#:]*)(?::(\d+))?([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(path.startsWith("/") ? `${b.origin}${path}` : `${b.origin}${b.pathname.replace(/[^/]*$/, "")}${path}`);
        }
        if (!m) {
            const other = /^([a-z][a-z0-9+.-]*:)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(String(s).trim());
            if (!other || /^(https?|wss?):$/i.test(other[1]!)) throw new TypeError(`Invalid URL: ${s}`);
            this.protocol = other[1]!.toLowerCase();
            this.hostname = this.port = "";
            this.pathname = other[2]!;
            this.searchParams = new Params(other[3] ?? "");
            this.hash = other[4] ?? "";
            return;
        }
        this.protocol = m[1]!.toLowerCase();
        [this.username = "", this.password = ""] = (m[2] ?? "").split(":");
        this.hostname = m[3]!.toLowerCase();
        const usual: Record<string, string> = { "http:": "80", "https:": "443", "ws:": "80", "wss:": "443" };
        this.port = m[4] === usual[this.protocol] ? "" : (m[4] ?? "");
        this.pathname = m[5] || "/";
        this.searchParams = new Params(m[6] ?? "");
        this.hash = m[7] ?? "";
    }
    get host() {
        return this.hostname + (this.port ? `:${this.port}` : "");
    }
    get origin() {
        return `${this.protocol}//${this.host}`;
    }
    get search() {
        const q = this.searchParams.toString();
        return q ? `?${q}` : "";
    }
    set search(v: string) {
        this.searchParams = new Params(v);
    }
    get href() {
        return this.toString();
    }
    toString() {
        const who = this.username ? `${this.username}${this.password ? `:${this.password}` : ""}@` : "";
        return `${this.protocol}${this.hostname ? `//${who}${this.host}` : ""}${this.pathname}${this.search}${this.hash}`;
    }
    toJSON() {
        return this.toString();
    }
    static createObjectURL() {
        return "";
    }
    static revokeObjectURL() {}
    static canParse(s: string, b?: string) {
        try {
            new Url(s, b);
            return true;
        } catch {
            return false;
        }
    }
}
g.URL ??= Url;
g.URLSearchParams ??= Params;
g.structuredClone ??= (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// ---------------------------------------------------------------------------
// The page: there's none, and what asks finds nothing.

class Target {
    private l = new Map<string, Set<(e: unknown) => void>>();
    addEventListener = (t: string, fn: ((e: unknown) => void) | { handleEvent(e: unknown): void }) => {
        const f = typeof fn === "function" ? fn : (fn.handleEvent.bind(fn) as (e: unknown) => void);
        (this.l.get(t) ?? this.l.set(t, new Set()).get(t)!).add(f);
    };
    removeEventListener = (t: string, fn: (e: unknown) => void) => void this.l.get(t)?.delete(fn);
    dispatchEvent = (e: { type: string }) => {
        for (const fn of [...(this.l.get(e.type) ?? [])]) fn(e);
        return true;
    };
}
g.EventTarget ??= Target;
g.Event ??= class {
    constructor(
        readonly type: string,
        readonly init: Record<string, unknown> = {},
    ) {}
};
if (typeof g.AbortController === "undefined") {
    g.AbortController = class {
        signal = Object.assign(new Target(), { aborted: false, reason: undefined as unknown, throwIfAborted() {} });
        abort(reason?: unknown) {
            if (this.signal.aborted) return;
            this.signal.aborted = true;
            this.signal.reason = reason;
            this.signal.dispatchEvent({ type: "abort" });
        }
    };
}
const nothing = () => {};
const element = () => ({ style: { setProperty: nothing, removeProperty: nothing }, dataset: {}, classList: { add: nothing, remove: nothing, toggle: nothing, contains: () => false }, setAttribute: nothing, removeAttribute: nothing, getAttribute: () => null, append: nothing, appendChild: nothing, remove: nothing, querySelector: () => null, querySelectorAll: () => [], addEventListener: nothing, removeEventListener: nothing, getBoundingClientRect: () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) });
const page = Object.assign(new Target(), { hidden: !!boot.background, visibilityState: boot.background ? "hidden" : "visible", activeElement: null, documentElement: element(), head: element(), body: element(), createElement: element, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, hasFocus: () => !page.hidden, execCommand: () => false }) as Target & { hidden: boolean; visibilityState: string };
g.document = page;
g.window = g.self = globalThis;
const win = new Target();
g.addEventListener = win.addEventListener;
g.removeEventListener = win.removeEventListener;
g.dispatchEvent = win.dispatchEvent;
g.navigator = { platform: "iPhone", userAgent: "Cavvy iPhone", language: boot.locale ?? "en-US", languages: [boot.locale ?? "en-US"], onLine: true, clipboard: { writeText: (t: string) => ask("copy", { text: t }) } };
g.location = { hash: "", search: "", pathname: "/", href: "phone://cavvy/", host: "cavvy", protocol: "phone:", origin: "phone://cavvy", reload: nothing };
g.history = { replaceState: nothing, pushState: nothing, state: null };
g.matchMedia = () => ({ matches: false, addEventListener: nothing, removeEventListener: nothing, addListener: nothing, removeListener: nothing });
g.getComputedStyle = () => ({ getPropertyValue: () => "" });
g.ResizeObserver = g.MutationObserver = g.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
        return [];
    }
};
g.fetch = () => Promise.reject(new Error("no network of its own"));
g.innerWidth = 390;
g.innerHeight = 844;
g.devicePixelRatio = 3;
// src/servers/watch.ts waits with it.
g.Bun = { sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)) };
g.process = { env: {}, platform: "ios", cwd: () => "/", on: nothing };

/** The app came to the front, or left it. */
export function shown(on: boolean) {
    if (page.hidden === !on) return;
    page.hidden = !on;
    page.visibilityState = on ? "visible" : "hidden";
    for (const s of sockets.values()) on ? s.check() : s.rest();
    page.dispatchEvent({ type: "visibilitychange" });
    win.dispatchEvent({ type: on ? "focus" : "blur" });
    if (on) win.dispatchEvent({ type: "online" });
}
/** There's a network again. */
export function online() {
    for (const s of sockets.values()) s.check();
    win.dispatchEvent({ type: "online" });
}

// ---------------------------------------------------------------------------
// Asking Swift.

const asked = new Map<number, { yes: (v: unknown) => void; no: (e: Error) => void }>();
let nextAsk = 1;
export class AskError extends Error {
    constructor(
        message: string,
        readonly code?: string,
    ) {
        super(message);
    }
}
export function ask<T = unknown>(op: string, params: unknown = {}): Promise<T> {
    const id = nextAsk++;
    return new Promise<T>((yes, no) => {
        asked.set(id, { yes: yes as (v: unknown) => void, no });
        native.ask(id, op, toJson(params));
    });
}
export function answer(id: number, ok: boolean, json: string) {
    const a = asked.get(id);
    if (!a) return;
    asked.delete(id);
    const v = json ? JSON.parse(json) : null;
    if (ok) a.yes(v);
    else a.no(new AskError(String(v?.message ?? "It didn't work."), typeof v?.code === "string" ? v.code : undefined));
}

// ---------------------------------------------------------------------------
// Sockets: a machine's through Swift, and the phone's own (hub.ts), which is here.

export interface OwnSocket {
    message(text: string): void;
    closed(): void;
}
/** Answers "phone://hub": set by hub.ts. */
export const own: { open?: (say: (text: string) => void) => OwnSocket } = {};
const sockets = new Map<number, Socket>();
let nextSocket = 1;
type SocketEvent = "open" | "message" | "pong" | "close";
// A connection can outlive one of the streams on it. Check the actual sockets once on return
// and the first time the chat is used after an idle spell. Never hold up a request for the check.
const SILENT_MS = 4_000;
const ONE_SILENT_MS = 2_000;
const HANDSHAKE_MS = 12_000;
const FIRST_BYTE_MS = 1_200;
export const IDLE_MS = 15_000;
type Traffic = { list: number; window: number; sent: number; heard: number };

export class Socket extends Target {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;
    readyState = 0;
    binaryType = "blob";
    bufferedAmount = 0;
    onopen: ((e: unknown) => void) | null = null;
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    /** Any requests still waiting, even if an unrelated message has arrived. */
    waiting?: () => boolean;
    private id = nextSocket++;
    private hub?: OwnSocket;
    private last = 0;
    private checking?: ReturnType<typeof setTimeout>;
    private quiet?: ReturnType<typeof setTimeout>;
    private replyDelay = FIRST_BYTE_MS;
    private uploads = 0;
    constructor(
        readonly url: string,
        protocols: string | string[] = [],
    ) {
        super();
        if (url.startsWith("phone:")) {
            queueMicrotask(() => {
                this.hub = own.open!((t) => queueMicrotask(() => this.readyState === 1 && this.heard("message", t)));
                this.heard("open", "");
            });
            return;
        }
        sockets.set(this.id, this);
        native.wsOpen(this.id, url, JSON.stringify([protocols].flat()));
        this.check();
    }
    send(text: string) {
        if (this.readyState !== 1) throw new Error("not open");
        if (this.hub) this.hub.message(text);
        else {
            this.checkAfterIdle();
            native.wsSend(this.id, text);
            if (this.waiting ? this.waiting() : !this.checking) this.expectReply();
        }
    }
    // A title can arrive before the chat itself. One timer for the whole burst,
    // even while events stream in. A quiet spell starts a ping, never a retry.
    private expectReply(delay = FIRST_BYTE_MS, expectChange = false) {
        // A new request or actual message ends the backoff for a slow operation.
        if (this.quiet && delay < this.replyDelay) this.answered();
        if (this.quiet || this.hub || this.readyState !== 1 || page.hidden || this.url.includes("?answers")) return;
        this.replyDelay = delay;
        const check = () => {
            if (!expectChange && this.waiting && !this.waiting()) return this.answered();
            const left = this.last + delay - Date.now();
            if (this.waiting && left > 0 && left <= delay) {
                this.quiet = setTimeout(check, left);
                return;
            }
            this.quiet = undefined;
            this.check(true);
        };
        this.quiet = setTimeout(check, delay);
    }
    uploading<T>(answer: Promise<T>) {
        this.uploads++;
        return answer.finally(() => { this.uploads--; });
    }
    checkAfterIdle(expectChange = false) {
        if (Date.now() - this.last > IDLE_MS) this.check(true);
        // The list has already seen a change to this chat. Even a recently
        // active socket can stall. Give its own copy time to arrive first.
        else if (expectChange && !this.checking) this.expectReply(FIRST_BYTE_MS, true);
    }
    check(afterIdle = false) {
        // A large picture can occupy its own connection for a long time. A handshake
        // interrupted by sleep gets time to finish, and can't take a ping yet.
        if (page.hidden || this.readyState >= 2 || this.checking || this.url.includes("?answers")) return;
        const port = Number(new URL(this.url).port), list = this.url.includes("?first=");
        const start = Date.now();
        const peer = this.readyState === 1 && [...sockets.values()].find((s) => s.readyState === 1 &&
            s.url.includes("?first=") !== list && !s.url.includes("?answers") && Number(new URL(s.url).port) === port);
        const lastPeerAnswer = peer && peer.last;
        const received = (ifQuiet?: number) => ask<Traffic>("received", { port, ifQuiet }).catch(() => ({ list: 0, window: 0, sent: 0, heard: 0 }));
        let before = received();
        const wait = (ms: number, early = false, silentStart = false) => {
            const timer = this.checking = setTimeout(async () => {
                // A complete message (and the pong behind it) can take many seconds.
                const a = await before;
                if (this.checking !== timer) return;
                // Only a final deadline with no traffic can wait for the native
                // connection check. A first sample or early check never does.
                const after = received(early ? undefined : a.heard), b = await after;
                if (this.checking !== timer) return;
                const mine = list ? b.list - a.list : b.window - a.window;
                const other = list ? b.window - a.window : b.list - a.list;
                // The end of an upload can be in flight for several seconds after
                // the last packet left the phone. Count a stream of acknowledgements
                // too, not a lone keepalive or retransmissions on a dead link.
                const heard = b.heard - a.heard;
                const uploading = (this.uploads || (peer && peer.uploads))
                    && heard > 0 && (b.sent - a.sent >= 1024 || (other === 0 && heard >= 128));
                // Both pongs can be queued behind one large transfer. Once the other
                // socket has answered, traffic on it can't hide a stalled socket here.
                if (mine > 0 || uploading || (other > 0 && [...sockets.values()].some((s) => s !== this && s.checking && Number(new URL(s.url).port) === port))) {
                    before = after;
                    return wait(SILENT_MS);
                }
                // Only shorten the wait if the other socket on this link answered
                // in less than a quarter of it. Give a slow link the whole time.
                if (early && !(peer && peer.readyState === 1 && peer.last !== lastPeerAnswer && peer.last >= start && peer.last - start < ONE_SILENT_MS / 4))
                    return wait(SILENT_MS - ms, false, heard === 0);
                // The link only came back in the second half of the wait. Give both
                // replies one chance to arrive behind the first returning packets.
                if (silentStart && heard > 0 && mine === 0 && other === 0 && peer && peer.checking) {
                    before = after;
                    return wait(FIRST_BYTE_MS);
                }
                // Don't wait for the broken connection to acknowledge the close. Its late events
                // belong to this socket only, and the next connection gets a new number.
                this.close(1006);
                this.heard("close", "1006");
            }, ms);
        };
        if (peer) wait(ONE_SILENT_MS, true);
        else wait(this.readyState === 0 ? HANDSHAKE_MS : SILENT_MS);
        if (this.readyState === 1) native.wsPing(this.id);
        if (afterIdle && peer) peer.check();
    }
    private answered() {
        if (this.quiet) clearTimeout(this.quiet);
        this.quiet = undefined;
        this.replyDelay = FIRST_BYTE_MS;
    }
    rest(keepReply = false) {
        if (this.checking) clearTimeout(this.checking);
        this.checking = undefined;
        if (!keepReply) this.answered();
    }
    close(code = 1000) {
        if (this.readyState >= 2) return;
        this.rest();
        this.readyState = 2;
        if (this.hub) {
            this.hub.closed();
            queueMicrotask(() => this.heard("close", "1000"));
        } else native.wsClose(this.id, code);
    }
    heard(kind: SocketEvent, data: string) {
        if (this.readyState === 3 || (this.readyState === 2 && kind !== "close")) return;
        this.last = Date.now();
        this.rest(!!this.waiting && (kind === "message" || kind === "pong"));
        if (kind === "pong") {
            // A pong can beat a slow session.open. The socket can still go
            // silent before the reply. Space checks out until the call ends.
            if (this.waiting?.()) this.expectReply(Math.min(IDLE_MS, this.replyDelay * 2));
            else this.answered();
            return;
        }
        if (kind === "open") {
            this.readyState = 1;
            this.onopen?.({ type: "open" });
            this.dispatchEvent({ type: "open" });
        } else if (kind === "message") {
            const e = { type: "message", data };
            this.onmessage?.(e);
            this.dispatchEvent(e);
            if (this.waiting?.()) this.expectReply();
            else if (this.waiting) this.answered();
        } else {
            this.readyState = 3;
            sockets.delete(this.id);
            const e = { type: "close", code: Number(data) || 1006, reason: "" };
            this.onclose?.(e);
            this.dispatchEvent(e);
        }
    }
}
g.WebSocket = Socket;
export const socketHeard = (id: number, kind: SocketEvent, data: string) => sockets.get(id)?.heard(kind, data);
