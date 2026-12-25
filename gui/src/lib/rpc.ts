// The WebSocket to Cavvy server: typed requests, server events, and
// reconnecting with backoff (asking for fresh credentials each time, so a
// restarted desktop sidecar with a new port and token is picked up).

import type { Method, ParamsOf, ResultOf, ServerEvent } from "@shared/protocol";
import { decodeBrowserFrame, decodeSimulatorFrame, type BrowserImageFrame, type SimulatorImageFrame } from "../../../src/server/browser-wire";
import { reportProblem } from "./problems";
import { RequestAges } from "./request-age";
import { answered } from "./server-answer";
import { serverMessage } from "./server-message";

export interface Credentials {
    /** ws:// URL of the server's /ws endpoint. */
    url: string;
    token: string;
}

export type ConnectionState = "connecting" | "open" | "reconnecting" | "unauthorized" | "unavailable";

export class RpcError extends Error {
    constructor(
        message: string,
        readonly code?: string,
        /** With "needs_trust": the folder to trust. */
        readonly folder?: string,
    ) {
        super(message);
    }
}

interface Pending {
    method: Method;
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
}

export class Rpc {
    private ws?: WebSocket;
    private frameListeners = new Set<(frame: BrowserImageFrame) => void>();
    private simulatorFrameListeners = new Set<(frame: SimulatorImageFrame) => void>();
    private next = 1;
    private pending = new Map<number, Pending>();
    private listeners = new Set<(e: ServerEvent) => void>();
    private stateListeners = new Set<(s: ConnectionState, attempt: number) => void>();
    private attempt = 0;
    private closed = false;
    private ages = new RequestAges();
    private slowListeners = new Set<(slow: boolean) => void>();
    private noticeTimer?: ReturnType<typeof setTimeout>;
    private retryTimer?: ReturnType<typeof setTimeout>;
    private connecting = false;
    private generation = 0;
    state: ConnectionState = "connecting";

    /** `windowKey`: this window's, presented on every connection; the server's terminals belong to it. */
    /** `credentials(stream)`: `stream` when it's for a pictures connection (browserStream), not the window's own. */
    constructor(private credentials: (stream?: boolean) => Promise<Credentials | undefined>, private windowKey?: () => string) {}

    /** A separate connection with the same credential lifecycle; pictures never queue behind chat. */
    browserStream(): Rpc {
        const stream = new Rpc(async () => {
            const credentials = await this.credentials(true);
            if (!credentials) return;
            const url = new URL(credentials.url);
            url.pathname = "/browser-stream";
            return { ...credentials, url: url.toString() };
        }, this.windowKey);
        stream.retriesCredentials = this.retriesCredentials;
        return stream;
    }

    onFrame(fn: (frame: BrowserImageFrame) => void): () => void {
        this.frameListeners.add(fn);
        return () => this.frameListeners.delete(fn);
    }

    onSimulatorFrame(fn: (frame: SimulatorImageFrame) => void): () => void {
        this.simulatorFrameListeners.add(fn);
        return () => this.simulatorFrameListeners.delete(fn);
    }

    /** Ephemeral input is never replayed after a disconnect. */
    notify<M extends "browser.input" | "browser.ack" | "simulator.input" | "simulator.ack">(method: M, params: ParamsOf<M>): void {
        if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
        try { this.ws.send(JSON.stringify({ method, params })); } catch { /* The transport closed; never replay input. */ }
    }

    onEvent(fn: (e: ServerEvent) => void): () => void {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    /** Something heard over another connection (another machine's, for its session open here), told as if heard here. */
    hear(e: ServerEvent) {
        for (const fn of this.listeners) fn(e);
    }

    onState(fn: (s: ConnectionState, attempt: number) => void): () => void {
        this.stateListeners.add(fn);
        return () => this.stateListeners.delete(fn);
    }

    private setState(s: ConnectionState) {
        this.state = s;
        for (const fn of this.stateListeners) fn(s, this.attempt);
    }

    onSlow(fn: (slow: boolean) => void): () => void {
        this.slowListeners.add(fn);
        return () => this.slowListeners.delete(fn);
    }

    private updateNotice() {
        clearTimeout(this.noticeTimer);
        const now = performance.now();
        for (const fn of this.slowListeners) fn(this.ages.slow(now));
        const delay = this.ages.nextDelay(now);
        if (delay !== undefined) this.noticeTimer = setTimeout(() => this.updateNotice(), delay);
    }

    private rejectPending() {
        for (const p of this.pending.values()) p.reject(new RpcError("Disconnected from Cavvy server", "disconnected"));
        this.pending.clear();
        this.ages.clear();
        this.updateNotice();
    }

    async connect(): Promise<void> {
        if (this.closed || this.connecting || this.ws) return;
        clearTimeout(this.retryTimer);
        this.connecting = true;
        const generation = ++this.generation;
        let creds: Credentials | undefined;
        try {
            creds = await this.credentials();
        } catch {
            if (generation !== this.generation || this.closed) return;
            this.connecting = false;
            // The desktop app's server isn't up yet (a slow first start, a restart): ask again.
            if (this.retriesCredentials) return this.retry();
            creds = undefined;
        }
        if (generation !== this.generation || this.closed) return;
        this.connecting = false;
        if (!creds) {
            this.setState("unauthorized");
            return;
        }
        const key = this.windowKey?.();
        const ws = new WebSocket(creds.url, ["cavvy.v1", `auth.${creds.token}`, ...(key ? [`window.${key}`] : [])]);
        this.ws = ws;
        ws.binaryType = "arraybuffer";
        let opened = false;
        ws.onopen = () => {
            if (this.ws !== ws || this.closed) return;
            opened = true;
            this.attempt = 0;
            this.setState("open");
        };
        ws.onmessage = (m) => {
            if (this.ws !== ws || this.closed) return;
            if (m.data instanceof ArrayBuffer) {
                const picture = decodeSimulatorFrame(m.data);
                if (picture) {
                    for (const fn of this.simulatorFrameListeners) fn(picture);
                    return;
                }
                const frame = decodeBrowserFrame(m.data);
                if (frame) for (const fn of this.frameListeners) fn(frame);
            } else this.receive(String(m.data));
        };
        ws.onclose = (ev) => {
            if (this.ws !== ws) return;
            this.ws = undefined;
            this.rejectPending();
            if (this.closed) return;
            // Refused before opening, more than a few times: a stale token, if the server answers at all. A link
            // that's down is refused the same way (a dropped connection to another machine): it's tried again.
            if (!opened && ev.code === 1006 && this.attempt >= 3 && !this.retriesCredentials) {
                const generation = this.generation;
                void reachable(creds.url).then((up) => {
                    if (this.closed || generation !== this.generation || this.ws) return;
                    if (up) this.setState("unauthorized");
                    else this.retry();
                });
                return;
            }
            this.retry();
        };
    }

    private retry() {
        if (this.closed) return;
        this.listenForReturn();
        clearTimeout(this.retryTimer);
        this.attempt++;
        this.setState(this.attempt > 8 ? "unavailable" : "reconnecting");
        const delay = Math.min(10_000, 250 * 2 ** Math.min(this.attempt, 6)) * (0.8 + Math.random() * 0.4);
        this.retryTimer = setTimeout(() => void this.connect(), delay);
    }

    /** Nothing under way: not asking for its sign-in, no socket open or opening (waiting to try again, say). */
    get idle(): boolean {
        return !this.closed && !this.connecting && !this.ws;
    }

    /** Retry the connection, never a request: a lost reply may still have taken effect. */
    reconnectNow() {
        // A browser login code is single-use; let its credential exchange finish.
        if (this.closed || this.connecting || this.state === "open") return;
        clearTimeout(this.retryTimer);
        this.generation++;
        this.connecting = false;
        const ws = this.ws;
        this.ws = undefined;
        ws?.close();
        this.attempt = 0;
        this.setState("reconnecting");
        void this.connect();
    }

    /** The desktop app asks the sidecar for credentials each time, so a stale token is never the problem there. */
    retriesCredentials = false;

    /** Run before an answer is handed over. */
    beforeAnswer?: () => void;

    private receive(raw: string) {
        const msg = serverMessage(raw);
        if (!msg) return;
        if ("event" in msg) {
            for (const fn of this.listeners) {
                try {
                    fn(msg.event);
                } catch (e) {
                    reportProblem(e, "Server event");
                }
            }
            return;
        }
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        this.ages.remove(msg.id);
        this.updateNotice();
        // Events put off a moment (state/sessions.ts upsertSoon) are in before what an answer is awaited for reads.
        this.beforeAnswer?.();
        // Asked of an older Cavvy (a server's): said as something to act on.
        if ("error" in msg) p.reject(new RpcError(msg.error.code === "unknown_method" ? "The Cavvy there is too old for this. Update it first." : msg.error.message, msg.error.code, msg.error.folder));
        else {
            const got = answered(p.method, msg.result);
            if (got) p.resolve(got.result);
            else p.reject(new RpcError("Something went wrong."));
        }
    }

    /**
     * Where a call goes when it isn't this connection's to answer: one about a session on another machine, in a
     * window that lists every machine's (components/OtherMachines.tsx). Undefined: here.
     */
    route?: (method: string, params: unknown) => Promise<unknown> | undefined;

    /** Never wait for reconnect: an offline action must not run later without the user. */
    async call<M extends Method>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
        const elsewhere = this.route?.(method, params);
        if (elsewhere) return elsewhere as Promise<ResultOf<M>>;
        if (this.closed || this.state !== "open") throw new RpcError("Not connected", "disconnected");
        const ws = this.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN) throw new RpcError("Not connected", "disconnected");
        const id = this.next++;
        return new Promise<ResultOf<M>>((resolve, reject) => {
            this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject });
            this.ages.add(id, method, performance.now());
            this.updateNotice();
            try {
                ws.send(JSON.stringify({ id, method, params }));
            } catch (e) {
                this.pending.delete(id);
                this.ages.remove(id);
                this.updateNotice();
                reject(e);
            }
        });
    }

    /** Back online (the browser says so): tried at once rather than at the backoff's next turn. */
    private returned?: () => void;
    private listenForReturn() {
        if (this.returned || typeof window === "undefined") return;
        this.returned = () => {
            if (this.state === "reconnecting" || this.state === "unavailable") this.reconnectNow();
        };
        window.addEventListener("online", this.returned);
    }

    close() {
        if (this.returned) {
            window.removeEventListener("online", this.returned);
            this.returned = undefined;
        }
        this.closed = true;
        this.generation++;
        clearTimeout(this.retryTimer);
        this.rejectPending();
        this.setState("unavailable");
        this.ws?.close();
    }
}

/** Whether the server at `url` (its socket's) answers at all, within 5 s: what it says doesn't matter. */
function reachable(url: string): Promise<boolean> {
    const u = new URL(url);
    u.protocol = u.protocol === "wss:" ? "https:" : "http:";
    u.pathname = "/healthz";
    u.search = "";
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 5000);
    return fetch(u.toString(), { mode: "no-cors", cache: "no-store", signal: ac.signal }).then(
        () => true,
        () => false,
    ).finally(() => clearTimeout(t));
}
