// A WebSocket client that takes in no more than it was told to. The system's own client hands over a message only
// once it has all of it, however big (measured with Bun 1.3: a 200 MB message from the other end grew this process
// by over a gigabyte before any size check of ours could run). For a connection to a machine that may not be doing
// what its user wants (src/servers/watch.ts), the size of a message is read from its frame's first bytes, and one
// over the limit ends the connection there, before its body is read.
//
// Only what that connection needs: text messages, to and from a server on this machine's own loopback (the end of an
// SSH tunnel). No extensions (so nothing is compressed), no binary messages.

import { createHash, randomBytes } from "crypto";

export interface BoundedSocket {
    send(text: string): void;
    close(): void;
    readonly open: boolean;
    /** Bytes taken in so far, the handshake included. */
    readonly bytesIn: number;
}

export type Closed = "closed" | "too-much" | "failed";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/**
 * What each piece of a message counts for beside its bytes: a message sent as endless empty pieces would otherwise
 * never reach the limit, and each piece costs this end memory of its own (measured before this: 65 MB of two-byte
 * frames grew the process by 3 GB).
 */
const PIECE_COST = 64;
/** What may wait to go out when the other end is slow to take it, unless told otherwise: this end says little. */
const MAX_UNSENT = 64 * 1024;
/**
 * A frame whose body hasn't all come yet is gathered in a buffer of its own size from this size up, so each new
 * piece of it costs its own bytes, not a copy of everything so far (measured before this: a 4 MB frame finished a
 * byte at a time kept a core busy).
 */
const GATHER_FROM = 16 * 1024;
/** The answer to the handshake is a few hundred bytes. */
const MAX_HEAD = 16 * 1024;

interface BoundedSocketOptions {
    port: number;
    path: string;
    protocols: string[];
    /** The most one message may hold, in bytes. */
    maxMessage: number;
    /** The most that may wait to go out to an end that isn't reading (MAX_UNSENT): past it the connection ends. */
    maxUnsent?: number;
    /** The most that may come in within any minute, when given: past it the connection ends as for a message too big. */
    maxPerMinute?: number;
    onOpen(): void;
    onMessage(text: string): void;
    /** Once, however it ends: by either side ("closed"), for a message over the limit ("too-much"), or never opened or broken ("failed"). */
    onClose(why: Closed): void;
}

/** Loopback WebSocket connection enforcing per-frame, per-minute, and outbound-queue byte limits. */
class BoundedWebSocket {
    private socket: import("bun").Socket<undefined> | undefined;
    private buffered: Buffer = Buffer.alloc(0);
    private state: "connecting" | "open" | "closed" = "connecting";
    private _bytesIn = 0;
    /** A message that came in pieces: the pieces so far. */
    private parts: Buffer[] = [];
    private partsSize = 0;
    /** A frame whose header has been read and whose body is still coming (GATHER_FROM). */
    private gathering: { first: number; opcode: number; body: Buffer; filled: number } | undefined;
    /** The last ping of what was just read: answered once, after all of it is read. */
    private pong: Buffer | undefined;
    /** What came in since `minuteFrom` (maxPerMinute). */
    private minuteFrom = 0;
    private minuteBytes = 0;
    /** What hasn't gone out yet, in order: the other end was slow to take it. Only so much (maxUnsent). */
    private unsent: Buffer[] = [];
    private unsentBytes = 0;
    private readonly key = randomBytes(16).toString("base64");

    constructor(private readonly o: BoundedSocketOptions) {}

    get open(): boolean {
        return this.state === "open";
    }

    get bytesIn(): number {
        return this._bytesIn;
    }

    send(text: string): void {
        if (this.state === "open") this.frame(0x1, Buffer.from(text, "utf-8"));
    }

    close(): void {
        if (this.state === "open") this.frame(0x8, Buffer.alloc(0));
        this.end("closed");
    }

    /** Opens the underlying TCP loopback socket and sends the HTTP Upgrade request once connected. */
    connect(): void {
        void Bun.connect({
            hostname: "127.0.0.1",
            port: this.o.port,
            socket: {
                open: (s) => {
                    this.socket = s;
                    if (this.state === "closed") return void s.terminate();
                    this.write(Buffer.from(`GET ${this.o.path} HTTP/1.1\r\nHost: 127.0.0.1:${this.o.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${this.key}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: ${this.o.protocols.join(", ")}\r\n\r\n`, "latin1"));
                },
                data: (_s, chunk) => {
                    if (this.state === "closed") return;
                    this._bytesIn += chunk.length;
                    this.read(chunk);
                },
                drain: (s) => this.drainUnsent(s),
                close: () => this.end(this.state === "open" ? "closed" : "failed"),
                error: () => this.end("failed"),
                connectError: () => this.end("failed"),
                timeout: () => this.end("failed"),
            },
        }).catch(() => this.end("failed"));
    }

    /** Transitions to closed, clears all buffered state, terminates the socket, and notifies onClose once. */
    private end(why: Closed): void {
        if (this.state === "closed") return;
        this.state = "closed";
        this.buffered = Buffer.alloc(0);
        this.parts = [];
        this.gathering = undefined;
        this.pong = undefined;
        this.unsent = [];
        this.unsentBytes = 0;
        try {
            this.socket?.terminate();
        } catch {
            // gone already
        }
        this.o.onClose(why);
    }

    /** Queues unsent outbound bytes until the socket drains, closing if the queue grows past maxUnsent. */
    private hold(data: Buffer): void {
        this.unsent.push(data);
        this.unsentBytes += data.length;
        // An end that takes nothing in while this one keeps answering it isn't one to stay connected to.
        if (this.unsentBytes > (this.o.maxUnsent ?? MAX_UNSENT)) this.end("failed");
    }

    private write(data: Buffer): void {
        if (!this.socket || this.state === "closed") return;
        if (this.unsent.length) return this.hold(data);
        const n = this.socket.write(data);
        if (n < 0) return this.end("failed");
        if (n < data.length) this.hold(data.subarray(n));
    }

    /** Flushes queued outbound buffers in order when the socket becomes writable again. */
    private drainUnsent(s: import("bun").Socket<undefined>): void {
        while (this.unsent.length && this.state !== "closed") {
            const next = this.unsent[0]!;
            const n = s.write(next);
            if (n < 0) return this.end("failed");
            this.unsentBytes -= n;
            if (n < next.length) {
                this.unsent[0] = next.subarray(n);
                return;
            }
            this.unsent.shift();
        }
    }

    /** One frame from this end: masked, as a client's must be. */
    private frame(opcode: number, payload: Buffer): void {
        const n = payload.length;
        const head = n < 126 ? Buffer.from([0x80 | opcode, 0x80 | n]) : n < 65536 ? Buffer.from([0x80 | opcode, 0x80 | 126, n >> 8, n & 0xff]) : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127]), bigLength(n)]);
        const mask = randomBytes(4);
        const body = Buffer.from(payload);
        for (let i = 0; i < n; i++) body[i]! ^= mask[i & 3]!;
        this.write(Buffer.concat([head, mask, body]));
    }

    /** Validates the HTTP 101 WebSocket upgrade response and transitions to open. */
    private handshake(): boolean {
        const at = this.buffered.indexOf("\r\n\r\n");
        if (at < 0) {
            if (this.buffered.length > MAX_HEAD) this.end("failed");
            return false;
        }
        const head = this.buffered.subarray(0, at).toString("latin1");
        this.buffered = this.buffered.subarray(at + 4);
        const accept = /^sec-websocket-accept:\s*(\S+)\s*$/im.exec(head)?.[1];
        const wanted = createHash("sha1")
            .update(this.key + GUID)
            .digest("base64");
        if (!/^HTTP\/1\.1 101\b/.test(head) || accept !== wanted) {
            this.end("failed");
            return false;
        }
        this.state = "open";
        this.o.onOpen();
        return true;
    }

    /** One whole frame. False when it ended the connection. */
    private took(first: number, opcode: number, payload: Buffer): boolean {
        if (opcode === 0x8) {
            this.frame(0x8, Buffer.alloc(0));
            return (this.end("closed"), false);
        }
        if (opcode === 0x9) {
            // Answered once per read, the latest (as the protocol allows): a run of pings costs one answer, not one each.
            this.pong = Buffer.from(payload);
            return true;
        }
        if (opcode === 0xa) return true;
        if (opcode !== 0x1 && opcode !== 0x0) return (this.end("failed"), false);
        // A piece with nothing before it, or a new message inside another: not how messages are sent.
        if ((opcode === 0x0) !== this.parts.length > 0) return (this.end("failed"), false);
        this.parts.push(payload);
        this.partsSize += payload.length + (first & 0x80 && this.parts.length === 1 ? 0 : PIECE_COST);
        if (!(first & 0x80)) return true;
        const text = (this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts)).toString("utf-8");
        this.parts = [];
        this.partsSize = 0;
        this.o.onMessage(text);
        return this.state === "open";
    }

    /** Takes whole frames off the front of what's come in. False when it ended the connection. */
    private frames(): boolean {
        for (;;) {
            if (this.buffered.length < 2) return true;
            const first = this.buffered[0]!;
            const second = this.buffered[1]!;
            const opcode = first & 0x0f;
            let length = second & 0x7f;
            let at = 2;
            if (length === 126) {
                if (this.buffered.length < 4) return true;
                length = this.buffered.readUInt16BE(2);
                at = 4;
            } else if (length === 127) {
                if (this.buffered.length < 10) return true;
                const big = this.buffered.readBigUInt64BE(2);
                // Said before a byte of it is read: the connection ends here.
                if (big > BigInt(this.o.maxMessage)) return (this.end("too-much"), false);
                length = Number(big);
                at = 10;
            }
            // A server's frames aren't masked, extensions weren't asked for, and nothing here is binary.
            if (second & 0x80 || first & 0x70) return (this.end("failed"), false);
            const control = opcode >= 0x8;
            if (control ? length > 125 || !(first & 0x80) : this.partsSize + length > this.o.maxMessage) return (this.end(control ? "failed" : "too-much"), false);
            if (this.buffered.length < at + length) {
                if (length < GATHER_FROM) return true;
                // The rest of it is gathered as it comes (data), each byte copied once.
                const body = Buffer.allocUnsafe(length);
                const filled = this.buffered.copy(body, 0, at);
                this.gathering = { first, opcode, body, filled };
                this.buffered = Buffer.alloc(0);
                return true;
            }
            const payload = Buffer.from(this.buffered.subarray(at, at + length));
            this.buffered = this.buffered.subarray(at + length);
            if (!this.took(first, opcode, payload)) return false;
        }
    }

    /** Enforces the per-minute inbound byte limit when configured. False when it ended the connection. */
    private checkMinuteLimit(chunkLength: number): boolean {
        if (this.o.maxPerMinute === undefined) return true;
        const now = Date.now();
        if (now - this.minuteFrom >= 60_000) {
            this.minuteFrom = now;
            this.minuteBytes = 0;
        }
        this.minuteBytes += chunkLength;
        // More than this connection ever has reason to carry: whatever it's made of, it isn't listened to.
        if (this.minuteBytes > this.o.maxPerMinute) {
            this.end("too-much");
            return false;
        }
        return true;
    }

    /** What just came in. */
    private read(chunk: Buffer): void {
        if (!this.checkMinuteLimit(chunk.length)) return;
        let rest = chunk;
        if (this.gathering) {
            const g = this.gathering;
            const n = rest.copy(g.body, g.filled, 0, Math.min(rest.length, g.body.length - g.filled));
            g.filled += n;
            if (g.filled < g.body.length) return;
            this.gathering = undefined;
            rest = rest.subarray(n);
            if (!this.took(g.first, g.opcode, g.body)) return;
        }
        this.buffered = this.buffered.length ? Buffer.concat([this.buffered, rest]) : Buffer.from(rest);
        if (this.state === "connecting" && !this.handshake()) return;
        if (!this.frames()) return;
        if (this.pong && this.state === "open") {
            // Not while what was said before hasn't gone out yet: answers don't pile up for an end that isn't reading.
            if (!this.unsent.length) this.frame(0xa, this.pong);
            this.pong = undefined;
        }
    }
}

export function openBoundedSocket(o: BoundedSocketOptions): BoundedSocket {
    const conn = new BoundedWebSocket(o);
    conn.connect();
    return {
        send(text) {
            conn.send(text);
        },
        close() {
            conn.close();
        },
        get open() {
            return conn.open;
        },
        get bytesIn() {
            return conn.bytesIn;
        },
    };
}

function bigLength(n: number): Buffer {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(n));
    return b;
}
