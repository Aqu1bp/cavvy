// A separate iroh endpoint for SSH. This protocol cannot open a Cavvy
// window or choose a forwarding address. The SSH client and sshd still
// perform their usual host and user authentication over the byte stream.
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { loadIroh, type BiStream, type Connection, type Endpoint, type Incoming } from "../link/native";
import { configureRelays, firstLine, refuse, splice, within } from "../link/transport";

const ALPN = Buffer.from("cavvy/ssh/1");
const MACHINE = /^[a-f0-9]{32}$/;
const SECRET = /^[a-f0-9]{64}$/;
const HANDSHAKE_MS = 5000;
export const relayDigest = (token: string) => createHash("sha256").update(token).digest("hex");

export interface SshRoute {
    id: string;
    relay?: string;
    /** Only for loopback tests, without a relay or discovery. */
    local?: string;
}

export interface SshGrant {
    machine: string;
    digest: string;
    port: number;
}

export function validGrant(g: SshGrant) {
    return typeof g?.machine === "string" && MACHINE.test(g.machine) && typeof g.digest === "string" && SECRET.test(g.digest) && Number.isInteger(g.port) && g.port >= 1 && g.port <= 65535;
}

async function bind(key: Uint8Array, local: boolean, listen: boolean) {
    const native = loadIroh(), b = native.Endpoint.builder();
    if (local) {
        native.presetN0DisableRelay(b);
        b.bindAddr("127.0.0.1:0");
    } else {
        native.presetN0(b);
        configureRelays(native, b);
    }
    b.secretKey(key);
    if (listen) b.alpns([ALPN]);
    return b.bind();
}

function close(c: Connection) {
    try { c.close(0n, Buffer.from("closed")); } catch { /* already gone */ }
}

/** One listener, independent of the Cavvy service that SSH installs and restarts. */
export class SshListener {
    private accepting = 0;
    private readonly streams = new Map<Connection, SshGrant>();
    private stopped = false;

    private constructor(private ep: Endpoint, private grant: (machine: string) => SshGrant | undefined, private local: boolean) {}

    static async start(key: Uint8Array, grant: (machine: string) => SshGrant | undefined, local = false) {
        const s = new SshListener(await bind(key, local, true), grant, local);
        void s.accept();
        return s;
    }

    async address(): Promise<SshRoute> {
        const id = this.ep.id().toString();
        if (this.local) {
            const local = this.ep.addr().directAddresses().find((a) => a.startsWith("127.0.0.1:"));
            if (!local) throw new Error("No local test address.");
            return { id, local };
        }
        if (!this.ep.addr().relayUrl()) await within(this.ep.online(), HANDSHAKE_MS);
        const relay = this.ep.addr().relayUrl();
        if (!relay) throw new Error("No relay is available.");
        return { id, relay };
    }

    private async accept() {
        while (!this.stopped) {
            const incoming = await this.ep.acceptNext().catch(async () => {
                if (!this.stopped) await Bun.sleep(250);
                return undefined;
            });
            if (incoming === undefined) continue;
            if (!incoming) return;
            if (this.accepting >= 16 || this.accepting + this.streams.size >= 64) {
                void incoming.refuse().catch(() => undefined);
                continue;
            }
            this.accepting++;
            void this.serve(incoming).catch(() => undefined);
        }
    }

    private async serve(incoming: Incoming) {
        let conn: Connection | undefined;
        try {
            conn = await within<Connection>(incoming.accept().then((a) => a.connect()), HANDSHAKE_MS);
            if (this.stopped || !ALPN.equals(conn.alpn())) return;
            conn.setMaxConcurrentBiStreams(1n);
            const stream = await within(conn.acceptBi(), HANDSHAKE_MS);
            const { line, rest } = await within(firstLine(stream), HANDSHAKE_MS);
            const match = /^([a-f0-9]{32}) ([a-f0-9]{64})$/.exec(line);
            const grant = match && this.grant(match[1]!);
            if (!match || !grant || !validGrant(grant) || grant.machine !== match[1] ||
                !timingSafeEqual(Buffer.from(grant.digest), Buffer.from(relayDigest(match[2]!)))) {
                await refuse(stream, "revoked");
                await within(conn.closed(), 1000).catch(() => undefined);
                return;
            }
            this.streams.set(conn, grant);
            this.accepting--;
            await splice(stream, grant.port, rest, ["127.0.0.1", "::1"]);
        } finally {
            if (!conn || !this.streams.delete(conn)) this.accepting--;
            if (conn) close(conn);
        }
    }

    /** No new streams can use a revoked grant. Allow its own SSH command
     * a moment to return the receipt before closing existing connections. */
    recheck() {
        for (const [c, g] of this.streams) {
            if (this.grant(g.machine)?.digest !== g.digest) setTimeout(() => close(c), 1500).unref();
        }
    }

    get busy() {
        return this.accepting > 0 || this.streams.size > 0;
    }

    async stop() {
        this.stopped = true;
        for (const c of this.streams.keys()) close(c);
        await this.ep.close();
    }
}

export class RelayDenied extends Error {}

/** Every ssh process has an endpoint of its own. Concurrent forwards mustn't
 * take each other's packets. The far end's identity was pinned over SSH. */
export async function relayStream(route: SshRoute, machine: string, token: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const native = loadIroh();
    const addr = new native.EndpointAddr(native.EndpointId.fromString(route.id), route.relay, route.local ? [route.local] : []);
    const ep = await bind(randomBytes(32), !!route.local, false);
    let conn: Connection | undefined;
    let closing: Promise<void> | undefined;
    const stop = () => {
        if (closing) return closing;
        signal.removeEventListener("abort", stop);
        if (conn) close(conn);
        closing = ep.close().catch(() => undefined);
        return closing;
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
        signal.throwIfAborted();
        conn = await ep.connect(addr, ALPN);
        if (signal.aborted) close(conn);
        signal.throwIfAborted();
        const stream: BiStream = await conn.openBi();
        await stream.send.writeAll(Buffer.from(`${machine} ${token}\n`));
        const { line, rest } = await firstLine(stream);
        const answer = JSON.parse(line);
        if (answer?.why === "revoked") throw new RelayDenied();
        if (answer?.ok !== true) throw new Error("SSH is unavailable over this relay.");
        return { stream, rest, stop };
    } catch (e) {
        stop();
        throw e;
    }
}
