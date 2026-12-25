// A lent server browser's plain-http requests, sent on to the server many at once.
//
// A page lent to a server (src/servers/socks.ts) reaches the server through `ssh -D`. Chromium opens at most 6
// connections to one host, so a dev server's few hundred module files took about 50 round trips to the server: 3.5 s
// at a 61 ms ping where the server's own Chrome took 0.14 s. Here Chromium sends plain http to an HTTP/2 proxy on this
// machine instead, all of a page's requests on one connection, and the proxy sends them on through the same SOCKS
// forward at once (0.3 s, measured with a probe on the same link). Cookies, cache and security stay Chromium's: only the
// transport changes. https keeps going to the SOCKS forward directly; CONNECT is answered too, for whatever Chromium
// tunnels through this proxy. Nothing here ever connects other than through the SOCKS forward: a failure is an error
// page, never this machine's own network.

import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import http, { type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import http2, { type Http2SecureServer, type ServerHttp2Stream } from "node:http2";
import net from "node:net";
import type { Duplex } from "node:stream";

/**
 * At most this many connections to one host on the server, as a page's requests come in together. 32 queued a 300-file
 * page about 10 deep once its connections were kept (about 600 ms at 61 ms ping); 128 kept it near 200 ms, 256 no faster
 * (measured with a probe through a real SSH forward).
 */
const SOCKETS_PER_HOST = 128;
/** A SOCKS answer that doesn't come in this long is a failure. */
const SOCKS_MS = 15_000;
/** Headers that belong to one hop, not passed on (RFC 9110 7.6.1, and HTTP/2's own). */
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "transfer-encoding", "upgrade", "te", "trailer", "host", "http2-settings"]);

// -----------------------------------------------------------------------------
// The proxy's certificate: self-signed, made once per run, trusted only by the lent sessions and only for 127.0.0.1.

function derLength(n: number): Buffer {
    if (n < 0x80) return Buffer.from([n]);
    const bytes: number[] = [];
    for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const der = (tag: number, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};
const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const oid = (dotted: string) => {
    const [a, b, ...rest] = dotted.split(".").map(Number) as [number, number, ...number[]];
    const out = [40 * a + b];
    for (const n of rest) {
        const chunk = [n & 0x7f];
        for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 0x7f) | 0x80);
        out.push(...chunk);
    }
    return der(0x06, Buffer.from(out));
};
const utcTime = (d: Date) => der(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, "")}Z`));

export interface FrontCert {
    /** The private key, PEM. */
    key: string;
    pem: string;
}

/** A self-signed P-256 certificate for 127.0.0.1, valid from a day ago for a year. */
export function makeCert(now = new Date()): FrontCert {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const ecdsaSha256 = seq(oid("1.2.840.10045.4.3.2"));
    const name = seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, Buffer.from("127.0.0.1")))));
    const serial = randomBytes(16);
    // Positive, and with no zero byte in front: OpenSSL refuses a certificate whose number is padded.
    serial[0] = (serial[0]! & 0x7f) | 0x40;
    const day = 24 * 3600 * 1000;
    const tbs = seq(
        der(0xa0, der(0x02, Buffer.from([2]))),
        der(0x02, serial),
        ecdsaSha256,
        name,
        seq(utcTime(new Date(now.getTime() - day)), utcTime(new Date(now.getTime() + 365 * day))),
        name,
        publicKey.export({ type: "spki", format: "der" }),
        // subjectAltName: IP 127.0.0.1.
        der(0xa3, seq(seq(oid("2.5.29.17"), der(0x04, seq(der(0x87, Buffer.from([127, 0, 0, 1]))))))),
    );
    const signature = createSign("SHA256").update(tbs).sign(privateKey);
    const cert = seq(tbs, ecdsaSha256, der(0x03, Buffer.from([0]), signature));
    const b64 = cert.toString("base64").replace(/.{1,64}/g, "$&\n");
    return { key: privateKey.export({ type: "pkcs8", format: "pem" }) as string, pem: `-----BEGIN CERTIFICATE-----\n${b64}-----END CERTIFICATE-----\n` };
}

let cert: FrontCert | undefined;
const theCert = () => (cert ??= makeCert());

/** Whether `pem`, as Chromium shows a certificate it's checking, is this run's proxy certificate. */
export function isFrontCert(pem: string): boolean {
    if (!cert) return false;
    const body = (s: string) => s.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    return body(pem) === body(cert.pem);
}

// -----------------------------------------------------------------------------
// Through the SOCKS5 forward (RFC 1928, no authentication: ssh -D's).

/** Why a SOCKS connection failed, as SOCKS5 replies say it. */
export class SocksError extends Error {
    constructor(
        message: string,
        /** The reply code, if the forward answered (5: refused there). */
        readonly reply?: number,
    ) {
        super(message);
    }
}

/** A connection to `host:port` as the server sees them, through the SOCKS5 forward on 127.0.0.1:`socksPort`. */
export function socksConnect(socksPort: number, host: string, port: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const socket = net.connect(socksPort, "127.0.0.1");
        let buf = Buffer.alloc(0);
        let step: "greeting" | "reply" = "greeting";
        const timer = setTimeout(() => fail(new SocksError("The browser's way to the server didn't answer.")), SOCKS_MS);
        const fail = (e: Error) => {
            clearTimeout(timer);
            socket.destroy();
            reject(e);
        };
        socket.on("connect", () => socket.write(Buffer.from([0x05, 0x01, 0x00])));
        socket.on("error", (e) => fail(new SocksError(`The browser's way to the server is down (${e.message}).`)));
        // Closed once the server was asked for the address: ssh -D says nothing more when it can't connect there.
        socket.on("close", () => fail(step === "reply" ? new SocksError(`The server couldn't connect to ${host}:${port}.`, 5) : new SocksError("The browser's way to the server closed.")));
        const onData = (d: Buffer) => {
            buf = Buffer.concat([buf, d]);
            if (step === "greeting") {
                if (buf.length < 2) return;
                if (buf[0] !== 0x05 || buf[1] !== 0x00) return fail(new SocksError("The browser's way to the server refused this machine."));
                buf = buf.subarray(2);
                step = "reply";
                const name = Buffer.from(host);
                socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, name.length]), name, Buffer.from([port >> 8, port & 0xff])]));
            }
            if (step === "reply") {
                if (buf.length < 5) return;
                const size = buf[3] === 0x01 ? 10 : buf[3] === 0x04 ? 22 : buf[3] === 0x03 ? 7 + buf[4]! : -1;
                if (size < 0) return fail(new SocksError("The browser's way to the server answered in a way this doesn't know."));
                if (buf.length < size) return;
                if (buf[1] !== 0x00) return fail(new SocksError(`The server couldn't connect to ${host}:${port}.`, buf[1]));
                clearTimeout(timer);
                socket.off("data", onData);
                socket.removeAllListeners("close");
                socket.removeAllListeners("error");
                const rest = buf.subarray(size);
                if (rest.length) socket.unshift(rest);
                resolve(socket);
            }
        };
        socket.on("data", onData);
    });
}

/** An agent whose connections go through the SOCKS5 forward: kept alive, many to one host. */
class SocksAgent extends http.Agent {
    constructor(private socksPort: number) {
        super({ keepAlive: true, maxSockets: SOCKETS_PER_HOST, maxFreeSockets: SOCKETS_PER_HOST, timeout: 60_000 });
    }
    override createConnection(o: http.ClientRequestArgs, done?: (e: Error | null, s: Duplex) => void): undefined {
        socksConnect(this.socksPort, String(o.host ?? "localhost"), Number(o.port ?? 80)).then(
            (s) => done?.(null, s),
            (e: Error) => done?.(e, undefined as unknown as Duplex),
        );
        return undefined;
    }
}

// -----------------------------------------------------------------------------
// The proxy

/** Where a request asked for goes: `host:port`, the port 80 if none. */
export function targetOf(authority: string, defaultPort = 80): { host: string; port: number } | undefined {
    const m = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._~%-]+)(?::(\d{1,5}))?$/.exec(authority);
    if (!m) return undefined;
    const port = m[2] ? Number(m[2]) : defaultPort;
    if (!(port > 0 && port < 65536)) return undefined;
    return { host: m[1]!.replace(/^\[|\]$/g, ""), port };
}

/** The headers passed on: the request's own, without the hop's. */
export function passedOn(headers: IncomingHttpHeaders | http2.IncomingHttpHeaders): OutgoingHttpHeaders {
    const out: OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(headers)) if (!k.startsWith(":") && !HOP.has(k.toLowerCase()) && v !== undefined) out[k] = v;
    return out;
}

/** An error page for a request that couldn't be sent on: plain words, for the person at the pane and the agent alike. */
function failed(stream: ServerHttp2Stream, authority: string, e: unknown) {
    if (stream.destroyed || stream.closed) return;
    if (stream.headersSent) return void stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
    const refused = e instanceof SocksError && e.reply === 5;
    const text = refused
        ? `Nothing is running at ${authority} on the server, or the server can't reach it. If it's a dev server, start it first.`
        : e instanceof SocksError
          ? `${e.message} Try again in a moment.`
          : `Couldn't reach ${authority} through the server (${(e as Error).message ?? String(e)}).`;
    stream.respond({ ":status": 502, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    stream.end(text);
}

/** One SOCKS forward's HTTP/2 proxy. */
class Front {
    users = 0;
    readonly ready: Promise<number>;
    private server: Http2SecureServer;
    private agent: SocksAgent;

    constructor(readonly socksPort: number) {
        // Node's http client takes the connection SocksAgent makes; Bun's ignores it and connects straight to the site,
        // which here would be this machine's own network. Not run anywhere else: the channel stays on the forward.
        if (process.versions.bun) throw new Error("The lent browser's proxy runs in Node (Electron) only.");
        const c = theCert();
        this.agent = new SocksAgent(socksPort);
        this.server = http2.createSecureServer({ key: c.key, cert: c.pem, allowHTTP1: false, settings: { maxConcurrentStreams: 1000 } });
        this.server.on("stream", (stream, headers) => this.stream(stream, headers));
        // A connection that isn't the browser's (nothing else is given the port) or one it dropped: nothing to keep.
        this.server.on("sessionError", () => undefined);
        this.server.on("tlsClientError", () => undefined);
        this.ready = new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(0, "127.0.0.1", () => resolve((this.server.address() as net.AddressInfo).port));
        });
    }

    close() {
        this.server.close();
        this.agent.destroy();
    }

    private stream(stream: ServerHttp2Stream, headers: http2.IncomingHttpHeaders) {
        stream.on("error", () => undefined);
        const method = String(headers[":method"] ?? "GET");
        const authority = String(headers[":authority"] ?? "");
        if (method === "CONNECT") return this.tunnel(stream, authority);
        const target = targetOf(authority);
        if (headers[":scheme"] !== "http" || !target) {
            stream.respond({ ":status": 400 });
            return void stream.end();
        }
        const req = http.request({ host: target.host, port: target.port, method, path: String(headers[":path"] ?? "/"), headers: { ...passedOn(headers), host: authority }, agent: this.agent }, (res) => {
            const out: http2.OutgoingHttpHeaders = { ":status": res.statusCode ?? 502 };
            for (const [k, v] of Object.entries(res.headers)) if (!HOP.has(k) && v !== undefined) out[k] = v;
            if (stream.destroyed) return void res.destroy();
            try {
                stream.respond(out);
            } catch (e) {
                // What HTTP/1 lets a server say and HTTP/2 doesn't (a status past 599, a header it forbids): an error page.
                res.destroy();
                return failed(stream, authority, e);
            }
            res.pipe(stream);
            res.on("error", () => stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR));
        });
        req.on("error", (e) => failed(stream, authority, e));
        stream.on("close", () => req.destroy());
        stream.pipe(req);
    }

    /** A tunnel Chromium asks for (a WebSocket's, say): one connection there, both ways. */
    private tunnel(stream: ServerHttp2Stream, authority: string) {
        const target = targetOf(authority, 443);
        if (!target) {
            stream.respond({ ":status": 400 });
            return void stream.end();
        }
        socksConnect(this.socksPort, target.host, target.port).then(
            (socket) => {
                if (stream.destroyed) return void socket.destroy();
                stream.respond({ ":status": 200 });
                socket.pipe(stream).on("error", () => undefined);
                stream.pipe(socket).on("error", () => undefined);
                socket.on("error", () => stream.close(http2.constants.NGHTTP2_CONNECT_ERROR));
                socket.on("close", () => stream.end());
                stream.on("close", () => socket.destroy());
            },
            (e) => failed(stream, authority, e),
        );
    }
}

const fronts = new Map<number, Front>();

/** Held while a lent channel uses a SOCKS forward. */
export interface FrontLease {
    /** Chromium's proxy rules for the channel: plain http to the front, the rest to the SOCKS forward. */
    rules: string;
    release(): void;
}

/** The proxy rules for a SOCKS forward (`socks5://127.0.0.1:<port>`), with a front for its plain http. */
export async function frontFor(socks: string): Promise<FrontLease> {
    const socksPort = Number(/:(\d+)$/.exec(socks)?.[1]);
    const front = fronts.get(socksPort) ?? new Front(socksPort);
    fronts.set(socksPort, front);
    front.users++;
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        if (--front.users > 0) return;
        front.close();
        if (fronts.get(socksPort) === front) fronts.delete(socksPort);
    };
    try {
        const port = await front.ready;
        // `socks=` is Chromium's way to say "everything else": a bare proxy after a scheme's rule isn't, and https
        // then went out through this machine's own network (seen with a probe).
        return { rules: `http=https://127.0.0.1:${port};socks=${socks}`, release };
    } catch (e) {
        release();
        throw e;
    }
}
