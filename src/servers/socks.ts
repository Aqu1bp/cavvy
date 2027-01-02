// A SOCKS5 forward on this machine's loopback through one of the user's servers (`ssh -N -D 127.0.0.1:<port>`).
// Started when that server's first lent browser tab is needed, restarted on the same port if ssh drops (so pages
// fail closed with ERR_PROXY_CONNECTION_FAILED while it's down and reload cleanly once it's back), and stopped as
// soon as that server has no lent tabs.

import { connect } from "net";
import { childEnv } from "../util/env";
import { freePort } from "./connect";
import { hostOf, prepareSsh, sshFailure, SshError, sshSocksArgv } from "./ssh";
import type { ServerEntry } from "./store";

const STDERR_TAIL = 8000;
const OPEN_MS = 30_000;
const RETRY_MS = [1000, 3000, 10_000, 30_000];

/** Lease on a server's SOCKS5 proxy, held while the server has lent browser tabs. */
export interface ProxyLease {
    url: string;
    /** Called if ssh had to rebind to a different local port after a drop. */
    onUrl(fn: (url: string) => void): () => void;
    /** Drops this lease; stops the forward when no leases remain. */
    release(): void;
}

/** Provider passed to BrowserPool for a server's lent browser. */
export interface BrowserProxy {
    acquire(): Promise<ProxyLease>;
}

/** Checks that a SOCKS5 listener on 127.0.0.1:<port> answers a no-auth greeting (RFC 1928: 05 01 00 -> 05 00). */
function socksReady(port: number, timeoutMs = 1000): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = connect(port, "127.0.0.1");
        let done = false;
        const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(ok);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        socket.on("connect", () => socket.write(Buffer.from([0x05, 0x01, 0x00])));
        const chunks: Buffer[] = [];
        socket.on("data", (d: Buffer) => {
            chunks.push(d);
            const buf = Buffer.concat(chunks);
            if (buf.length >= 2) finish(buf[0] === 0x05 && buf[1] === 0x00);
        });
        socket.on("error", () => finish(false));
        socket.on("close", () => finish(false));
    });
}

/**
 * Manages one server's SOCKS5 forward. While any lease is held, keeps `ssh -N -D 127.0.0.1:<port>` alive and
 * restarts it on the same port if it drops. Stops immediately when the last lease is released.
 */
export class SocksForward implements BrowserProxy {
    private proc?: Bun.Subprocess<"ignore", "ignore", "pipe">;
    private err = "";
    private localPort?: number;
    private refs = 0;
    private starting?: Promise<number>;
    private retryTimer?: ReturnType<typeof setTimeout>;
    private tries = 0;
    private stopped = false;
    private urlListeners = new Set<(url: string) => void>();

    constructor(
        private entry: () => ServerEntry,
        private o: { retryMs?: number[]; openMs?: number } = {},
    ) {}

    /** Current proxy URL while running (or bound); undefined when idle. */
    get url(): string | undefined {
        return this.localPort ? `socks5://127.0.0.1:${this.localPort}` : undefined;
    }

    /** Whether an ssh process is currently running. */
    get running(): boolean {
        return this.proc !== undefined && this.proc.exitCode === null;
    }

    async acquire(): Promise<ProxyLease> {
        if (this.stopped) throw new SshError("other", "The browser forward is stopped.");
        this.refs++;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            this.refs = Math.max(0, this.refs - 1);
            if (this.refs === 0) this.teardown();
        };
        try {
            const port = await this.ensureUp();
            if (released || this.stopped) {
                release();
                throw new SshError("other", "Stopped.");
            }
            const url = `socks5://127.0.0.1:${port}`;
            return {
                url,
                onUrl: (fn) => {
                    this.urlListeners.add(fn);
                    return () => this.urlListeners.delete(fn);
                },
                release,
            };
        } catch (e) {
            release();
            throw e;
        }
    }

    /** Stops the forward and cancels any pending restart. */
    stop() {
        this.stopped = true;
        this.refs = 0;
        this.teardown();
    }

    private teardown() {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        this.tries = 0;
        const proc = this.proc;
        this.proc = undefined;
        this.localPort = undefined;
        if (proc && proc.exitCode === null) proc.kill();
    }

    private ensureUp(): Promise<number> {
        if (this.proc && this.proc.exitCode === null && this.localPort) return Promise.resolve(this.localPort);
        return (this.starting ??= this.open(this.localPort).finally(() => {
            this.starting = undefined;
        }));
    }

    private async open(preferredPort?: number): Promise<number> {
        const entry = await prepareSsh(this.entry());
        for (let attempt = 0; ; attempt++) {
            if (this.stopped || this.refs === 0) throw new SshError("other", "Stopped.");
            const port = attempt === 0 && preferredPort ? preferredPort : await freePort();
            let err = "";
            const proc = Bun.spawn(sshSocksArgv(entry, port), { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: childEnv() });
            void (async () => {
                const d = new TextDecoder();
                try {
                    for await (const chunk of proc.stderr) err = (err + d.decode(chunk, { stream: true })).slice(-STDERR_TAIL);
                } catch {
                    // gone
                }
            })();
            const exited = proc.exited.then(async () => {
                await Bun.sleep(50);
                return sshFailure(err || "Connection closed by remote host", entry);
            });
            const up = await Promise.race([this.waitReady(port, proc), exited]);
            if (up === true) {
                if (this.stopped || this.refs === 0) {
                    proc.kill();
                    throw new SshError("other", "Stopped.");
                }
                const changed = this.localPort !== undefined && this.localPort !== port;
                this.proc = proc;
                this.err = err;
                this.localPort = port;
                this.tries = 0;
                if (changed) {
                    const nextUrl = `socks5://127.0.0.1:${port}`;
                    for (const fn of [...this.urlListeners]) fn(nextUrl);
                }
                void proc.exited.then(() => this.dropped(proc));
                return port;
            }
            if (proc.exitCode === null) proc.kill();
            const portBusy = /Address already in use|cannot listen to port|Could not request local forwarding/i.test(err);
            if (portBusy && attempt < 3) continue;
            throw up instanceof SshError ? up : new SshError("unreachable", `${hostOf(entry)} didn't answer in time.`);
        }
    }

    private async waitReady(port: number, proc: Bun.Subprocess<"ignore", "ignore", "pipe">): Promise<boolean> {
        const deadline = Date.now() + (this.o.openMs ?? OPEN_MS);
        while (Date.now() < deadline && !this.stopped && this.refs > 0 && proc.exitCode === null) {
            if (await socksReady(port)) return true;
            await Bun.sleep(100);
        }
        return false;
    }

    private dropped(proc: Bun.Subprocess<"ignore", "ignore", "pipe">) {
        if (this.proc !== proc) return;
        this.proc = undefined;
        if (this.stopped || this.refs === 0) return;
        this.scheduleRestart();
    }

    private scheduleRestart() {
        if (this.stopped || this.refs === 0 || this.retryTimer) return;
        const waits = this.o.retryMs ?? RETRY_MS;
        const ms = waits[Math.min(this.tries++, waits.length - 1)]!;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            if (this.stopped || this.refs === 0) return;
            void this.ensureUp().catch(() => this.scheduleRestart());
        }, ms);
        (this.retryTimer as { unref?: () => void }).unref?.();
    }
}
