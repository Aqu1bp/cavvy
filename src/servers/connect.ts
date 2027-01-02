// A connection to a server's Cavvy: an SSH tunnel from a port on this
// machine's loopback to the server's own, and a sign-in made over SSH.
//
// ServerLink keeps one up. When the connection drops it comes back by itself,
// on the same local port, so what was talking through it only has to try
// again. What can't come back without the user (a key refused, a host key
// that changed, Cavvy gone from the server) stops it and is said once; only
// "can't reach it" is tried for as long as it takes, since that's a laptop
// asleep or off the network.

import { createHash, randomBytes } from "crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { connect, createServer, type Server, type Socket } from "net";
import { join } from "path";
import { cavvyHome } from "../config/paths";
import { childEnv } from "../util/env";
import { quickRetry } from "../util/quick-retry";
import { pairForward, type PairForward } from "./pair-forward";
import { NotSetUp, pairOverSsh, readPairing, revokeOverSsh, StoppedThere, type Pairing } from "./service";
import { hostOf, prepareSsh, printable, sshFailure, SshError, sshTunnelArgv } from "./ssh";
import { getServer, ServerError, thisDesktop, type ServerEntry } from "./store";

/** A port on this machine nothing listens on right now. */
export function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const s = createServer();
        s.once("error", reject);
        s.listen(0, "127.0.0.1", () => {
            const a = s.address();
            const port = typeof a === "object" && a ? a.port : 0;
            s.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
        });
    });
}

const NO_ANSWER = "no answer in time";

/**
 * One HTTP request to this machine's own loopback, over a socket of its own.
 * Not `fetch`: with HTTP_PROXY set that would hand the request, sign-in code
 * and all, to the proxy.
 */
function loopback(port: number, method: "GET" | "POST", path: string, body: string | undefined, timeoutMs: number, ready?: Socket): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const socket = ready ?? connect(port, "127.0.0.1");
        const chunks: Buffer[] = [];
        let size = 0;
        const timer = setTimeout(() => socket.destroy(new Error(NO_ANSWER)), timeoutMs);
        const send = () => {
            const payload = body ?? "";
            const about = body === undefined ? "" : `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n`;
            socket.write(`${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${about}\r\n${payload}`);
        };
        if (ready) send();
        else socket.once("connect", send);
        socket.on("data", (d: Buffer) => {
            chunks.push(d);
            size += d.length;
            if (size > 1_000_000) socket.destroy(new Error("too long an answer"));
        });
        socket.on("error", (e) => {
            clearTimeout(timer);
            reject(e);
        });
        socket.on("close", () => {
            clearTimeout(timer);
            const all = Buffer.concat(chunks);
            const end = all.indexOf("\r\n\r\n");
            const head = end < 0 ? "" : all.subarray(0, end).toString("latin1");
            const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1]);
            if (!status) return reject(new Error("not an HTTP answer"));
            let rest = all.subarray(end + 4);
            if (/^transfer-encoding:\s*chunked/im.test(head)) {
                const parts: Buffer[] = [];
                for (;;) {
                    const eol = rest.indexOf("\r\n");
                    const n = eol < 0 ? 0 : parseInt(rest.subarray(0, eol).toString("latin1"), 16);
                    if (!n) break;
                    parts.push(rest.subarray(eol + 2, eol + 2 + n));
                    rest = rest.subarray(eol + 2 + n + 2);
                }
                rest = Buffer.concat(parts);
            }
            resolve({ status, body: rest.toString("utf-8") });
        });
    });
}

/** Where the port the server's Cavvy last listened on is kept: a tunnel to it is made while signing in. */
const portFile = (name: string) => join(cavvyHome(), "servers", `${encodeURIComponent(name)}.port`);

/** The port the server's Cavvy listened on when this machine last signed in there, if it's known. */
export function knownPort(name: string): number | undefined {
    try {
        const n = Number(readFileSync(portFile(name), "utf8").trim());
        return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined;
    } catch {
        return undefined;
    }
}

export function rememberPort(name: string, port: number) {
    if (knownPort(name) === port) return;
    try {
        mkdirSync(join(cavvyHome(), "servers"), { recursive: true });
        writeFileSync(portFile(name), `${port}\n`);
    } catch {
        // Only a head start next time.
    }
}

/** Forgets the port (the server is removed). */
export function forgetPort(name: string) {
    try {
        rmSync(portFile(name), { force: true });
    } catch {
        // Only a head start, and a wrong one is found out.
    }
}

const STDERR_TAIL = 8000;
/** How long ssh has to connect, sign in and open the forward. */
const OPEN_MS = 30_000;
/** Always let an existing tunnel answer for at least this long before swapping. */
const WAKE_GRACE_MS = 600;
type CheckChannel = { socket: Socket; prepared: boolean };

/** `ssh -N -L`: this machine's `localPort` is the server's `remotePort` while it runs. */
export class Tunnel {
    private err = "";
    private readonly drained: Promise<void>;
    private stopped = false;
    private ended?: Promise<SshError | undefined>;
    private ahead = new Map<Socket, () => void>();
    private preparing = false;
    private firstCheck?: Promise<string | undefined>;
    private readonly refused = Promise.withResolvers<SshError>();
    private wakeDelay = WAKE_GRACE_MS;
    /**
     * Settles when ssh is gone: why, unless it was stopped here. Worked out only once it's asked for: a tunnel made
     * ahead (ServerLink.open) that's never used goes without asking ssh what went wrong.
     */
    get closed(): Promise<SshError | undefined> {
        return (this.ended ??= Promise.race([this.refused.promise, this.proc.exited.then(async () => {
            if (this.stopped) return undefined;
            // What it said last may still be on its way.
            await Promise.race([this.drained, Bun.sleep(50)]);
            return sshFailure(this.err || "Connection closed by remote host", this.entry);
        })]));
    }

    private constructor(
        private readonly entry: ServerEntry,
        private readonly proc: Bun.Subprocess<"ignore", "ignore", "pipe">,
        readonly localPort: number,
        readonly remotePort: number,
    ) {
        this.drained = (async () => {
            const d = new TextDecoder();
            try {
                for await (const chunk of proc.stderr) this.err = (this.err + d.decode(chunk, { stream: true })).slice(-STDERR_TAIL);
            } catch {
                // gone
            }
        })();
    }

    /** ssh started, making the tunnel; `ready` says when it's there. */
    static async start(entry: ServerEntry, remotePort: number, localPort?: number, pair?: PairForward): Promise<Tunnel> {
        const port = localPort ?? (await freePort());
        const proc = Bun.spawn(sshTunnelArgv(entry, port, remotePort, pair), { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: childEnv() });
        return new Tunnel(entry, proc, port, remotePort);
    }

    /** `run`: the server run it should lead to (the one just signed in to); what answers as anything else doesn't count. */
    static async open(entry: ServerEntry, remotePort: number, o: { localPort?: number; signal?: AbortSignal; run?: string; started?: Tunnel; ahead?: number } = {}): Promise<Tunnel> {
        for (let attempt = 0; ; attempt++) {
            const tunnel = attempt === 0 && o.started ? o.started : await Tunnel.start(entry, remotePort, o.localPort);
            if (o.signal?.aborted) {
                await tunnel.stop();
                o.signal.throwIfAborted();
            }
            const abort = () => void tunnel.stop();
            o.signal?.addEventListener("abort", abort, { once: true });
            try {
                tunnel.preparing = false;
                if (!tunnel.firstCheck && o.ahead) {
                    const socket = tunnel.take();
                    tunnel.firstCheck = tunnel.health(OPEN_MS, socket && { socket, prepared: true });
                    tunnel.prepare(o.ahead);
                }
                const up = await Promise.race([tunnel.answers(o.run, o.signal), tunnel.closed.then((e) => e ?? new SshError("other", "Stopped."))]);
                if (up === true) return tunnel;
                await tunnel.stop();
                // The port was taken between finding it and ssh binding it: another one, a few times.
                if (up instanceof SshError && /Address already in use|cannot listen to port|Could not request local forwarding/i.test(tunnel.err) && o.localPort === undefined && attempt < 3) continue;
                throw up instanceof SshError ? up : new SshError("unreachable", `${hostOf(entry)} didn't answer in time.`);
            } finally {
                o.signal?.removeEventListener("abort", abort);
            }
        }
    }

    /** An SSH channel takes a round trip to open. Open the expected ones
     * alongside the health check. The window gets them only after a match. */
    private prepare(count: number) {
        for (let i = 0; i < count; i++) this.reserve(connect(this.localPort, "127.0.0.1"));
    }

    /** The Unix forward was bound by this ssh after authentication.
     * Check the service port and ask for a fresh sign-in at the same time. */
    async pairThrough(forward: PairForward, machine: { id: string; client: string; label: string }, token: string, ahead: number, signal: AbortSignal) {
        const bound = await Promise.race([forward.ready, this.closed]);
        if (bound instanceof SshError && bound.kind !== "other") throw bound;
        if (bound !== true || this.over || signal.aborted) return;
        const relayHash = this.entry.sshRelay ? (await import("./relay-profile")).renewal(this.entry.sshRelay, machine.id) : undefined;
        if (this.over || signal.aborted) return;
        const socket = connect({ path: forward.local, signal });
        socket.once("connect", forward.close);
        this.firstCheck = this.health(2000, { socket: connect(this.localPort, "127.0.0.1"), prepared: false });
        this.prepare(ahead);
        const offered = createHash("sha256").update(token).digest("hex");
        const body = JSON.stringify({ machine: machine.id, label: machine.label, client: machine.client, offered, relayHash });
        try {
            const reply = await loopback(this.localPort, "POST", "/pair", body, 2000, socket);
            if (reply.status === 200) return readPairing(JSON.parse(reply.body), token);
        } catch { /* Server stopped or forwarding disallowed. Use the regular command. */ }
    }

    /** A port learned from disk gets an empty channel only. On the port
     * this link was already probing, overlap the same anonymous health
     * request with sign-in. SSH must still confirm both the port and run. */
    prepareCheck(reconnecting = 0) {
        this.preparing = true;
        let tries = 0;
        const attempt = () => {
            if (!this.preparing || this.over || tries++ >= 20) return;
            const s = connect(this.localPort, "127.0.0.1");
            const later = () => setTimeout(attempt, 75).unref();
            s.once("error", later);
            s.once("connect", () => {
                s.off("error", later);
                if (!this.preparing || this.over) return s.destroy();
                if (!reconnecting) return this.reserve(s);
                this.firstCheck = this.health(2000, { socket: s, prepared: false });
                this.prepare(reconnecting);
            });
        };
        setTimeout(attempt, 60).unref();
    }

    private reserve(socket: Socket) {
        const discard = () => {
            this.ahead.delete(socket);
            socket.destroy();
        };
        this.ahead.set(socket, discard);
        socket.once("error", discard).once("end", discard).once("data", discard);
        socket.setTimeout(2000, discard);
    }

    private take() {
        for (const [s, discard] of this.ahead) {
            this.ahead.delete(s);
            if (s.destroyed || s.readableEnded || s.writableEnded) continue;
            s.setTimeout(0);
            s.off("timeout", discard).off("error", discard).off("end", discard).off("data", discard);
            return s;
        }
    }

    private discardAhead() {
        for (const discard of this.ahead.values()) discard();
    }

    channel(): Socket {
        return this.take() ?? connect(this.localPort, "127.0.0.1");
    }

    /** The SSH client may still be exiting when its channels close. Ask
     * only the local listener. On success this is the next window's channel. */
    listening(): Promise<boolean> {
        return new Promise((resolve) => {
            const socket = connect(this.localPort, "127.0.0.1");
            const failed = (e: NodeJS.ErrnoException) => {
                if (e.code === "ECONNREFUSED") {
                    this.refused.resolve(new SshError("unreachable", "The SSH forward closed."));
                    resolve(false);
                } else resolve(!this.over);
            };
            socket.once("error", failed).once("connect", () => {
                socket.off("error", failed);
                if (this.over || this.ahead.size >= 2) socket.destroy();
                else this.reserve(socket);
                resolve(!this.over);
            });
        });
    }

    /** True once the server's Cavvy answers through it (as `run`, when one is expected); false when it hasn't in time. */
    private async answers(run: string | undefined, signal?: AbortSignal): Promise<boolean> {
        const until = Date.now() + OPEN_MS;
        if (this.firstCheck) {
            const early = await this.firstCheck;
            this.firstCheck = undefined;
            if (early !== undefined && (run === undefined || early === run)) return true;
            // A later check may reach a different listener on the same port.
            this.discardAhead();
        }
        while (Date.now() < until && !this.stopped && !signal?.aborted) {
            const now = await this.health(Math.max(2000, until - Date.now()));
            if (now !== undefined && (run === undefined || now === run)) return true;
            await Bun.sleep(150);
        }
        return false;
    }

    /** Which run of the server answers through it now ("" for one that doesn't say): undefined when nothing does. */
    async health(timeoutMs = 2000, ready?: CheckChannel): Promise<string | undefined> {
        const r = await this.probe(timeoutMs, ready);
        return typeof r === "object" ? r.run : undefined;
    }

    /**
     * Asks the server's Cavvy through the tunnel which run it is. `refused`: nothing answered (nothing listens on the
     * port there, or ssh can't carry it), said as soon as that's known. `slow`: no word either way in `timeoutMs`,
     * which on a busy, slow link is only what's ahead of the answer still arriving.
     */
    async probe(timeoutMs: number, ready?: CheckChannel): Promise<{ run: string } | "refused" | "slow"> {
        const start = performance.now();
        try {
            const r = await loopback(this.localPort, "GET", "/healthz", undefined, timeoutMs, ready?.socket);
            if (r.status !== 200) return "refused";
            // A normal probe takes two trips, one to open a channel. A
            // prepared channel may need only one. Allow half again for jitter.
            const elapsed = performance.now() - start;
            this.wakeDelay = Math.min(WAKE_GRACE_MS, Math.max(150, elapsed * (ready?.prepared ? 3 : 1.5)));
            return r.body === "ok" ? { run: "" } : r.body.startsWith("ok ") ? { run: r.body.slice(3) } : "refused";
        } catch (e) {
            return (e as Error).message === NO_ANSWER ? "slow" : "refused";
        }
    }

    /** When to start preparing a replacement, without disconnecting this one. */
    get wakeDelayMs() {
        return this.wakeDelay;
    }

    /** Stopped here, or ssh is gone: nothing goes through it any more. */
    get over(): boolean {
        return this.stopped || this.proc.exitCode !== null;
    }

    async stop(): Promise<void> {
        if (this.stopped) return;
        this.stopped = true;
        this.discardAhead();
        this.proc.kill();
        await Promise.race([this.proc.exited, Bun.sleep(2000)]);
        if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
    }
}

/** Trades a pairing code for the token a client connects with (`auth.<token>` on the WebSocket). */
export async function exchangeCode(localPort: number, code: string): Promise<string> {
    let r: { status: number; body: string };
    try {
        r = await loopback(localPort, "POST", "/auth/exchange", JSON.stringify({ code }), 15_000);
    } catch {
        throw new ServerError("The server didn't answer the sign-in.");
    }
    let body: { token?: unknown; error?: unknown } = {};
    try {
        body = JSON.parse(r.body) as typeof body;
    } catch {
        // said below
    }
    if (r.status !== 200 || typeof body.token !== "string" || !/^[0-9a-f]{64}$/.test(body.token)) throw new ServerError(typeof body.error === "string" ? printable(body.error) : "The server didn't accept the sign-in.");
    return body.token;
}

/** Waits `ms`, or until `signal` aborts, leaving nothing behind either way. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener("abort", done, { once: true });
    });
}

export type LinkState =
    | { state: "connecting" }
    | { state: "connected"; localPort: number; pairing: Pairing }
    /** Lost, and being tried again by itself. */
    | { state: "reconnecting"; error: SshError | ServerError; attempt: number }
    /** Over: stopped here, or it can't come back without the user (`error`). */
    | { state: "stopped"; error?: SshError | ServerError };

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000, 30_000];
/** How often a connection that's up is asked whether the server still answers through it. */
const HEALTH_EVERY_MS = 5000;
/** Checks in a row without an answer before the connection is made again. */
const HEALTH_MISSES = 3;
/**
 * How long a check waits for its answer. Long: on a slow link the answer queues behind whatever the server is
 * sending (a diff, a list of sessions), and a link that's busy isn't one that's gone. A server that restarted is told
 * at once (nothing listens on its port, or another run answers); a link that died is ssh's to notice (ServerAlive).
 */
const HEALTH_WAIT_MS = 30_000;
/** Failures nobody can name are tried this many times in a row, not for ever. */
const UNKNOWN_TRIES = 5;
type Verified = { tunnel: Tunnel; pairing: Pairing };
type WakeCheck = { controller: AbortController; retry?: AbortController };

export class ServerLink {
    private tunnel?: Tunnel;
    private pairSocket?: string;
    private socketSupport?: boolean;
    private port?: number;
    private listener?: Server;
    /** For each channel, the amount sent as of the last answer. */
    private readonly channels = new Map<Socket, number>();
    private checkOnRetry = false;
    private changing?: PromiseWithResolvers<void>;
    private retiring = new Set<Promise<void>>();
    private simultaneous = 1;
    private checking?: WakeCheck;
    private dialing?: AbortController;
    private replacement?: Verified;
    /** This link's sign-ins on the server, by the name each was made under: taken away when it's stopped for good. */
    private readonly client = randomBytes(8).toString("hex");
    /** It has signed in at least once: there may be something on the server to take away. */
    private signedIn = false;
    private stopping = new AbortController();
    private current: LinkState = { state: "connecting" };
    private first?: Promise<void>;

    constructor(
        readonly entry: ServerEntry,
        /** `resume`: its first connection too is one coming back by itself, which leaves a server that was stopped on purpose stopped. */
        private readonly o: { onState?: (s: LinkState) => void; backoffMs?: number[]; healthEveryMs?: number; healthWaitMs?: number; resume?: boolean; desktop?: boolean } = {},
    ) {}

    get state(): LinkState {
        return this.current;
    }

    /** This machine's end of the tunnel, once there's been one. It stays the same across reconnects. */
    get localPort(): number | undefined {
        return this.port;
    }

    private set(s: LinkState) {
        if (s.state === "stopped") {
            this.listener?.close();
            this.listener = undefined;
            for (const socket of this.channels.keys()) socket.destroy();
            void this.replacement?.tunnel.stop();
            this.replacement = undefined;
        }
        this.current = s;
        this.changing?.resolve();
        this.changing = undefined;
        this.o.onState?.(s);
    }

    /** Connects, then keeps it connected. Throws if the first connection fails: nothing is retried until one has worked. */
    start(): Promise<void> {
        return (this.first ??= (async () => {
            try {
                await this.open(this.o.resume);
            } catch (e) {
                this.set({ state: "stopped", error: e as ServerError });
                throw e;
            }
            void this.watch();
        })());
    }

    /**
     * A window can retry the address it has at any time. Hold that port
     * here. Each new ssh gets a different port and can start
     * alongside sign-in. Only a checked tunnel ever sees the window's bytes.
     * The desktop can also see whether a slow link is still carrying traffic.
     */
    private async holdPort(port: number) {
        const server = createServer((client) => {
            const target = this.tunnel;
            if (this.current.state !== "connected" || !target || target.over) return client.destroy();
            const upstream = target.channel();
            this.checkOnRetry = false;
            this.channels.set(upstream, 0);
            this.simultaneous = Math.min(2, Math.max(this.simultaneous, this.channels.size));
            const end = () => {
                if (this.channels.delete(upstream) && this.tunnel === target && !this.channels.size) this.checkOnRetry = true;
                client.destroy();
                upstream.destroy();
            };
            client.on("error", end).on("close", end);
            upstream.on("error", end).on("close", end);
            upstream.on("data", () => this.channels.set(upstream, upstream.bytesWritten));
            client.pipe(upstream).pipe(client);
        });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(port, "127.0.0.1", () => {
                server.off("error", reject);
                resolve();
            });
        });
        const addr = server.address();
        if (this.stopping.signal.aborted || !addr || typeof addr === "string") {
            server.close();
            throw new ServerError("The connection closed.");
        }
        this.listener = server;
        this.port = addr.port;
    }

    /** The CLI can change the relay setting while a window stays open.
     * Never borrow a grant from a different server given the same name. */
    private destination(): ServerEntry {
        const e = this.entry, saved = getServer(e.name);
        const same = saved && saved.destination === e.destination && saved.port === e.port && saved.addedAt === e.addedAt;
        const sshRelay = same ? saved.sshRelay : undefined;
        return e.sshRelay === sshRelay ? e : { ...e, sshRelay };
    }

    /** Don't turn a retry on a closing tunnel into a failed sign-in.
     * Wait for watch() to publish its next state before offering a port. */
    async beforeRetry() {
        const tunnel = this.tunnel;
        if (this.current.state !== "connected" || !tunnel) return;
        if (!tunnel.over && (!this.checkOnRetry || await tunnel.listening())) return;
        if (this.tunnel !== tunnel || this.current.state !== "connected") return;
        await (this.changing ??= Promise.withResolvers<void>()).promise;
    }

    private async dial(resume: boolean, signal: AbortSignal): Promise<Verified> {
        signal.throwIfAborted();
        const entry = await prepareSsh(this.destination());
        signal.throwIfAborted();
        const guess = knownPort(entry.name);
        const again = this.o.desktop && guess !== undefined && this.tunnel?.remotePort === guess;
        const forward = again && this.socketSupport !== false ? pairForward(this.pairSocket) : undefined;
        let early: Tunnel | undefined;
        let pairing: Pairing;
        try {
            early = guess === undefined ? undefined : await Tunnel.start(entry, guess, undefined, forward);
            const machine = { ...thisDesktop(), client: this.client };
            if (early && forward) {
                pairing = await this.resumeThrough(entry, early, forward, machine, signal);
            } else {
                if (this.o.desktop) early?.prepareCheck(again ? this.simultaneous : 0);
                pairing = await pairOverSsh(entry, machine, { signal, resume, desktop: this.o.desktop });
            }
        } catch (e) {
            await early?.stop();
            throw e;
        } finally {
            forward?.close();
        }
        this.signedIn = true;
        rememberPort(this.entry.name, pairing.port);
        const started = early && !early.over && early.remotePort === pairing.port ? early : undefined;
        if (early && !started) await early.stop();
        // At launch the sidebar needs the first channel for the list. A click on
        // that list needs a second one. On reconnect we know how many were used.
        const ahead = this.tunnel ? this.simultaneous : 2;
        const tunnel = await Tunnel.open(entry, pairing.port, { signal, run: pairing.run, started, ahead: this.o.desktop ? ahead : 0 });
        if (signal.aborted) {
            await tunnel.stop();
            signal.throwIfAborted();
        }
        return { tunnel, pairing };
    }

    /** Until the first successful socket forward, run the ordinary command
     * in parallel. Both present one offer. Then use just the tunnel if it
     * worked, or stick with the ordinary command if forwarding was refused. */
    private async resumeThrough(entry: ServerEntry, tunnel: Tunnel, forward: PairForward, machine: { id: string; client: string; label: string }, signal: AbortSignal): Promise<Pairing> {
        const token = randomBytes(32).toString("hex");
        const done = new AbortController();
        const attempt = AbortSignal.any([signal, done.signal]);
        const login = () => pairOverSsh(entry, machine, { signal: attempt, resume: true, desktop: true, token });
        const command = this.socketSupport ? undefined : login();
        const deadline = setTimeout(forward.close, 3000);
        attempt.addEventListener("abort", forward.close, { once: true });
        try {
            const socket = tunnel.pairThrough(forward, machine, token, this.simultaneous, attempt)
                .then((reply) => ({ reply, socket: true }));
            const first = await (command ? Promise.race([socket, command.then((reply) => ({ reply, socket: false }))]) : socket);
            signal.throwIfAborted();
            this.socketSupport = first.socket && !!first.reply;
            return first.reply ?? await (command ?? login());
        } finally {
            clearTimeout(deadline);
            done.abort();
        }
    }

    /** A login started on the old path can sit through ssh's full timeout.
     * Restart only that attempt, with the same client and retry policy. */
    private async dialHere(resume: boolean): Promise<Verified> {
        for (let interrupted = 0; ; interrupted++) {
            const path = this.dialing = new AbortController();
            const stop = this.stopping.signal;
            try {
                return await this.dial(resume, AbortSignal.any([stop, path.signal]));
            } catch (e) {
                if (!path.signal.aborted || stop.aborted) throw e;
                // The first change is immediate. Coalesce a flapping link.
                if (interrupted) await pause(250, stop);
            } finally {
                this.dialing = undefined;
            }
        }
    }

    private async open(resume = false): Promise<void> {
        if (!this.listener && (this.o.desktop || this.port !== undefined)) await this.holdPort(this.port ?? 0);
        const { tunnel, pairing } = this.replacement ?? await this.dialHere(resume);
        this.replacement = undefined;
        if (this.stopping.signal.aborted || tunnel.over) {
            await tunnel.stop();
            throw new SshError("unreachable", `Lost the connection to ${this.entry.name}.`);
        }
        this.tunnel = tunnel;
        this.checkOnRetry = false;
        if (this.pairSocket !== pairing.pairSocket) this.socketSupport = undefined;
        this.pairSocket = pairing.pairSocket;
        this.port ??= this.tunnel.localPort;
        this.set({ state: "connected", localPort: this.port, pairing });
    }

    /** Waking up can leave a half-open TCP connection that takes ssh many seconds to notice. */
    networkReturned() {
        if (this.dialing) return this.dialing.abort();
        if (this.current.state === "reconnecting") return this.tryNow();
        const old = this.tunnel;
        if (this.current.state !== "connected" || !old || old.over) return;
        // Resume often comes before the new network is ready. Coalesce signals
        // during the probe, but interrupt a dial started on the earlier path.
        if (this.checking) return this.checking.retry?.abort();
        const check = this.checking = { controller: new AbortController() };
        void this.checkAfterWake(old, this.current.pairing.run, check).finally(() => {
            if (this.checking === check) this.checking = undefined;
        });
    }

    private async checkAfterWake(old: Tunnel, run: string, check: WakeCheck) {
        // A slow answer can still win while a second connection is being made.
        // A failure to reach the server on a new path mustn't cut off the old one.
        // A write accepted by loopback says nothing about the network. Check
        // incoming bytes, including a big reply on a different channel.
        const { signal } = check.controller;
        const keepUntil = performance.now() + WAKE_GRACE_MS;
        let delay = old.wakeDelayMs;
        const positions = new Map([...this.channels.keys()].map((s) => [s, s.bytesRead]));
        let probing = true;
        const moving = () => {
            let progress = false;
            for (const [s, sent] of this.channels) {
                if (s.bytesRead > (positions.get(s) ?? 0)) progress = true;
                // ssh may have taken an entire upload from loopback. Give the
                // probe queued behind it its normal deadline. Small writes
                // (pings and wake requests) mustn't hold up a dead connection.
                if (probing && (s.writableNeedDrain || s.bytesWritten - sent >= 4096)) progress = true;
                positions.set(s, s.bytesRead);
            }
            return progress;
        };
        void old.probe(HEALTH_WAIT_MS).then((r) => {
            probing = false;
            if (typeof r === "object" && (!r.run || r.run === run)) check.controller.abort();
        });
        for (let attempt = 0; ; ) {
            // Data already in the socket at wake might be the last of it.
            do {
                await pause(delay, signal);
                delay = WAKE_GRACE_MS;
                if (signal.aborted || old.over) return;
            } while (moving());
            const retry = check.retry = new AbortController();
            const path = AbortSignal.any([signal, retry.signal]);
            try {
                const next = await this.dial(true, path);
                const remaining = keepUntil - performance.now();
                if (remaining > 0) await pause(remaining, path);
                if (path.aborted || old.over || next.tunnel.over || moving() || this.tunnel !== old || this.stopping.signal.aborted) {
                    await next.tunnel.stop();
                    if (signal.aborted || old.over || this.stopping.signal.aborted) return;
                    continue;
                }
                this.replacement = next;
                return await old.stop();
            } catch (e) {
                if (signal.aborted || old.over) return;
                if (retry.signal.aborted) continue;
                if (!(e instanceof SshError) || e.kind !== "unreachable" || attempt >= 2) return;
                await pause(BACKOFF_MS[attempt++]!, path);
            } finally {
                check.retry = undefined;
            }
        }
    }

    /**
     * Settles when the server no longer answers through the tunnel as the run this machine signed in to, though
     * ssh itself is still there: Cavvy was restarted (it listens on another port now, and has forgotten every
     * sign-in), or stopped.
     */
    private async unanswered(tunnel: Tunnel, run: string): Promise<SshError> {
        const every = this.o.healthEveryMs ?? HEALTH_EVERY_MS;
        for (let misses = 0; ; ) {
            await Bun.sleep(every);
            // Its end is told another way (Tunnel.closed), and nothing is left to ask.
            if (tunnel.over) return new Promise<SshError>(() => {});
            const now = await tunnel.probe(this.o.healthWaitMs ?? HEALTH_WAIT_MS);
            if (tunnel.over) return new Promise<SshError>(() => {});
            if (typeof now === "object" && (now.run === "" || now.run === run)) misses = 0;
            else if (typeof now === "object") return new SshError("unreachable", `Cavvy on ${this.entry.name} restarted.`);
            else if (++misses >= HEALTH_MISSES) return new SshError("unreachable", now === "slow" ? `${this.entry.name} stopped answering.` : `Cavvy on ${this.entry.name} restarted.`);
        }
    }

    private async watch(): Promise<void> {
        const retryDropped = quickRetry();
        let unknown = 0;
        for (;;) {
            const tunnel = this.tunnel!;
            const run = this.current.state === "connected" ? this.current.pairing.run : "";
            const closed = await Promise.race([tunnel.closed, this.unanswered(tunnel, run)]);
            this.checking?.controller.abort();
            const lost = closed ?? (this.replacement && new SshError("unreachable", "The network changed."));
            if (this.stopping.signal.aborted || !lost) return;
            // A desktop owns the window port. Once there are no channels left,
            // the next forward needn't wait for the old process to exit.
            const stopping = tunnel.stop();
            if (this.o.desktop && !this.channels.size) {
                this.retiring.add(stopping);
                void stopping.finally(() => this.retiring.delete(stopping));
            } else await stopping;
            let error: SshError | ServerError = lost;
            let waits = 0;
            for (let attempt = 1; ; attempt++) {
                const permanent = error instanceof SshError ? error.permanent : error instanceof NotSetUp || error instanceof StoppedThere;
                // Not ssh's "can't reach it": something with no name, which may never get better.
                unknown = !(error instanceof SshError) || error.kind === "other" ? unknown + 1 : 0;
                if (permanent || unknown > UNKNOWN_TRIES) return this.set({ state: "stopped", error });
                this.set({ state: "reconnecting", error, attempt });
                // One immediate reconnect per stable link. A failed try or a flapping
                // server still starts at the first backoff. Explicit schedules win.
                const immediate = attempt === 1 && (this.replacement !== undefined || (!this.o.backoffMs && retryDropped()));
                const backoff = this.o.backoffMs ?? BACKOFF_MS;
                // Until the next try: sooner when someone asks for it now (tryNow).
                if (!immediate) await Promise.race([pause(backoff[Math.min(waits++, backoff.length - 1)]!, this.stopping.signal), new Promise<void>((now) => (this.sooner = now))]);
                this.sooner = undefined;
                if (this.stopping.signal.aborted) return;
                try {
                    await this.open(true);
                    unknown = 0;
                    break;
                } catch (e) {
                    if (this.stopping.signal.aborted) return;
                    error = e instanceof ServerError ? e : new ServerError((e as Error).message);
                }
            }
        }
    }

    private sooner?: () => void;

    /** While it's waiting to try again: tries now (a window asking again, the user pressing Reconnect). */
    tryNow() {
        this.sooner?.();
    }

    /** A new sign-in for one more client (a browser tab, a window), through the tunnel that's up. */
    async pair(): Promise<Pairing> {
        const fresh = await pairOverSsh(this.destination(), { ...thisDesktop(), client: this.client }, { signal: this.stopping.signal, resume: true, desktop: this.o.desktop });
        // The service may have restarted before the tunnel noticed.
        if (this.current.state !== "connected" || this.current.pairing.run !== fresh.run || this.current.pairing.port !== fresh.port) {
            throw new SshError("unreachable", `Cavvy on ${this.entry.name} restarted.`);
        }
        return fresh;
    }

    private ending?: Promise<void>;

    /**
     * Ends it. `signOut`: what it signed in on the server stops working too, so
     * nothing a page still holds is good for whoever next listens on its port.
     * Other connections from this machine keep their own sign-ins. Asked twice,
     * it's the one ending both wait for.
     */
    stop(o: { signOut?: boolean } = {}): Promise<void> {
        return (this.ending ??= (async () => {
            this.stopping.abort();
            this.checking?.controller.abort();
            await this.replacement?.tunnel.stop();
            await this.tunnel?.stop();
            await Promise.all(this.retiring);
            if (this.current.state !== "stopped") this.set({ state: "stopped" });
            // Also when it had already given up: what it signed in earlier is still good on the server. Not held up
            // for long by a server that can't be reached: its sign-ins end by themselves.
            if (o.signOut && this.signedIn) await Promise.race([revokeOverSsh(this.destination(), thisDesktop().id, { client: this.client }).catch(() => undefined), Bun.sleep(6000)]);
        })());
    }
}
