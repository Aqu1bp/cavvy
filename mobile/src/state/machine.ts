// One machine's Cavvy, as this phone reaches it: the Mac (over the Wi-Fi), a
// server (over SSH, straight from the phone), or a development server. It
// speaks the GUI's own protocol (src/server/protocol.ts) over a WebSocket, and
// comes back by itself after the connection drops. What can't come back
// without the user (a key refused, a host key that changed) stops it and says
// why, once.

import { AppState } from "react-native";
import type { HelloResult, Method, ParamsOf, ResultOf, ServerEvent, ServerMessage } from "@shared/protocol";
import { Store } from "./store";
import { windowKey } from "./window-key";
import { KEPT_DRAFTS } from "../composer/draft-back";

export type Phase = "connecting" | "open" | "retrying" | "needs-you" | "off";

export interface Problem {
    message: string;
    /** What the user can do about it, as a button's verb ("Try again"). */
    fix?: string;
    code?: string;
}

export interface MachineStatus {
    phase: Phase;
    problem?: Problem;
    /** Connection attempts since it was last open. */
    attempt: number;
    /** While open: the server it's reached through, when it isn't reached directly (a Mac away from its network). */
    via?: string;
}

/** Why a transport didn't open. `retry`: worth trying again by itself (unreachable); otherwise it needs the user. */
export class LinkError extends Error {
    constructor(
        message: string,
        readonly retry: boolean,
        readonly code?: string,
        readonly fix?: string,
    ) {
        super(message);
    }
}

export class RpcError extends Error {
    constructor(
        message: string,
        readonly code?: string,
        /** With "needs_trust": the folder to trust, when the machine says. */
        readonly folder?: string,
    ) {
        super(message);
    }
}

/** What a WebSocket to a machine goes through: opened before each connection, closed with the machine. */
export interface Transport {
    open(signal: AbortSignal): Promise<{ url: string; protocols: string[]; via?: string }>;
    /** The socket closed: the next open() starts over (a fresh tunnel, a fresh sign-in). */
    dropped?(): void;
    close(): void;
}

export type MachineKind = "mac" | "server" | "dev";

const BACKOFF_MS = [500, 1500, 3000, 6000, 12000, 30000];
const CALL_TIMEOUT_MS = 30_000;

interface Pending {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

export class Machine {
    readonly status = new Store<MachineStatus>({ phase: "off", attempt: 0 });
    hello?: HelloResult;
    private ws?: WebSocket;
    private nextId = 1;
    private pending = new Map<number, Pending>();
    private listeners = new Set<(e: ServerEvent) => void>();
    private openListeners = new Set<() => void>();
    private retryTimer?: ReturnType<typeof setTimeout>;
    private abort?: AbortController;
    private wanted = false;
    private connecting = false;
    private generation = 0;
    private via?: string;

    constructor(
        /** "mac:<id>", "server:<name>", "dev". */
        readonly id: string,
        readonly name: string,
        readonly kind: MachineKind,
        private transport: Transport,
    ) {}

    get open(): boolean {
        return this.ws?.readyState === WebSocket.OPEN && this.hello !== undefined;
    }

    start() {
        this.wanted = true;
        if (this.status.get().phase === "off" || this.status.get().phase === "needs-you") this.status.set({ phase: "connecting", attempt: 0 });
        void this.connect();
    }

    /** Try now, whatever the backoff says (the app came back to the foreground, the user asked). */
    retry() {
        if (!this.wanted) return this.start();
        if (this.open || this.connecting) return;
        clearTimeout(this.retryTimer);
        this.status.set((s) => ({ ...s, phase: s.attempt ? "retrying" : "connecting", problem: s.phase === "needs-you" ? undefined : s.problem }));
        void this.connect();
    }

    stop() {
        this.wanted = false;
        this.generation++;
        clearTimeout(this.retryTimer);
        this.abort?.abort();
        this.ws?.close();
        this.ws = undefined;
        this.transport.close();
        this.failPending(new RpcError("Disconnected", "disconnected"));
        this.status.set({ phase: "off", attempt: 0 });
    }

    /** Server events, while connected. */
    on(fn: (e: ServerEvent) => void): () => void {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    /** Each time a connection opens (the first, and every one after a drop): what to ask for again. */
    onOpen(fn: () => void): () => void {
        this.openListeners.add(fn);
        if (this.open) fn();
        return () => this.openListeners.delete(fn);
    }

    call<M extends Method>(method: M, params: ParamsOf<M>, timeoutMs = CALL_TIMEOUT_MS): Promise<ResultOf<M>> {
        const ws = this.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new RpcError(`${this.name} isn't connected.`, "disconnected"));
        const id = this.nextId++;
        return new Promise<ResultOf<M>>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new RpcError(`${this.name} didn't answer.`, "timeout"));
            }, timeoutMs);
            this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
            ws.send(JSON.stringify({ id, method, params }));
        });
    }

    private async connect() {
        if (!this.wanted || this.connecting || this.ws) return;
        this.connecting = true;
        const gen = this.generation;
        const abort = (this.abort = new AbortController());
        try {
            const { url, protocols, via } = await this.transport.open(abort.signal);
            if (gen !== this.generation) return;
            this.via = via;
            await this.openSocket(url, protocols, gen);
        } catch (e) {
            if (gen !== this.generation) return;
            this.failed(e as Error);
        } finally {
            if (gen === this.generation) this.connecting = false;
        }
    }

    private openSocket(url: string, protocols: string[], gen: number): Promise<void> {
        return new Promise((resolve, reject) => {
            // The phone's window key: its terminals there wait for it across connections (state/window-key.ts).
            const ws = new WebSocket(url, [...protocols, `window.${windowKey()}`]);
            let opened = false;
            ws.onopen = () => {
                if (gen !== this.generation) return ws.close();
                opened = true;
                this.ws = ws;
                resolve();
                void this.greet(gen);
            };
            ws.onmessage = (m) => this.receive(m.data);
            // React Native follows an error with a close that says why (its reason is the native message).
            ws.onerror = () => {};
            ws.onclose = (ev) => {
                if (!opened) {
                    reject(this.refusal(ev.reason));
                    return;
                }
                if (this.ws === ws) this.dropped();
            };
        });
    }

    /** Why a socket didn't open, from the reason its close gave ("Received bad response code from server: 401."). */
    private refusal(reason: string | undefined): LinkError {
        const status = /\b(401|403)\b/.exec(reason ?? "")?.[1];
        if (status === "401")
            return this.kind === "server"
                ? new LinkError(`Couldn't sign in to ${this.name}.`, true, "unauthorized") // the next try signs in afresh
                : new LinkError(`${this.name} signed this phone out.`, false, "signed-out", this.kind === "mac" ? "Pair again" : undefined);
        if (status === "403") return new LinkError(`${this.name} turned this phone away.`, false, "refused");
        return new LinkError(`Can't reach ${this.name}.`, true, "unreachable");
    }

    private async greet(gen: number) {
        try {
            // Asked for: what's handed back for a session's box is kept there until this phone's box has it (composer/draft-back.ts).
            const hello = await this.call("hello", { features: [KEPT_DRAFTS] }, 15_000);
            if (gen !== this.generation) return;
            this.hello = hello;
            this.status.set({ phase: "open", attempt: 0, ...(this.via ? { via: this.via } : {}) });
            for (const fn of [...this.openListeners]) {
                try {
                    fn();
                } catch {
                    // one listener's trouble isn't the connection's
                }
            }
        } catch (e) {
            if (gen !== this.generation) return;
            this.ws?.close();
        }
    }

    private receive(data: unknown) {
        if (typeof data !== "string") return;
        let msg: ServerMessage;
        try {
            msg = JSON.parse(data);
        } catch {
            return;
        }
        if ("event" in msg) {
            for (const fn of [...this.listeners]) {
                try {
                    fn(msg.event);
                } catch (e) {
                    console.warn("event listener", (e as Error).message);
                }
            }
            return;
        }
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if ("error" in msg) p.reject(new RpcError(msg.error.message, msg.error.code, msg.error.folder));
        else p.resolve(msg.result);
    }

    private dropped() {
        const was = this.status.get();
        this.ws = undefined;
        this.hello = undefined;
        this.transport.dropped?.();
        this.failPending(new RpcError(`Lost the connection to ${this.name}.`, "disconnected"));
        if (!this.wanted) return;
        // Closed before it said hello: a try that failed, so the wait grows, as it does for one that never opened.
        const attempt = was.phase === "open" ? 1 : was.attempt + 1;
        this.status.set({ phase: "retrying", attempt, problem: { message: was.phase === "open" ? "Reconnecting…" : (was.problem?.message ?? `Can't reach ${this.name}.`) } });
        this.schedule(attempt);
    }

    private failed(e: Error) {
        this.ws = undefined;
        this.transport.dropped?.();
        if (e instanceof LinkError && !e.retry) {
            this.status.set({ phase: "needs-you", attempt: 0, problem: { message: e.message, fix: e.fix, code: e.code } });
            return;
        }
        const attempt = this.status.get().attempt + 1;
        this.status.set({ phase: "retrying", attempt, problem: { message: e.message, code: e instanceof LinkError ? e.code : undefined } });
        this.schedule(attempt);
    }

    private schedule(attempt: number) {
        clearTimeout(this.retryTimer);
        // In the background the phone stops the app's sockets anyway: try again when it's back.
        if (AppState.currentState !== "active") return;
        this.retryTimer = setTimeout(() => void this.connect(), BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]);
    }

    private failPending(e: Error) {
        for (const p of this.pending.values()) {
            clearTimeout(p.timer);
            p.reject(e);
        }
        this.pending.clear();
    }
}
