// Shared iroh stream framing and backpressure. Each protocol decides who
// can open a stream and which local service it is allowed to reach.
import type { Socket } from "bun";
import type { BiStream, Iroh } from "./native";

const MAX_LINE = 4096;
const CHUNK = 64 * 1024;
const HIGH_WATER = 1024 * 1024;
const enc = new TextEncoder();
const dec = new TextDecoder();

export function configureRelays(iroh: Iroh, b: ReturnType<Iroh["Endpoint"]["builder"]>) {
    const own = process.env.CAVVY_RELAYS?.split(",").map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u));
    if (own?.length) b.relayMode(iroh.RelayMode.customFromUrls(own));
}

/** The first line of a stream, and the bytes that came with it after. */
export async function firstLine(s: BiStream): Promise<{ line: string; rest: Uint8Array }> {
    let got: Uint8Array = new Uint8Array(0);
    for (;;) {
        const d = await s.recv.read(MAX_LINE);
        if (!d.length) throw new Error("ended early");
        const all: Uint8Array = new Uint8Array(got.length + d.length);
        all.set(got);
        all.set(d, got.length);
        got = all;
        const at = got.indexOf(10);
        if (at >= 0) return { line: dec.decode(got.subarray(0, at)), rest: got.subarray(at + 1) };
        if (got.length >= MAX_LINE) throw new Error("too long a line");
    }
}

export function within<T>(p: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([p, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("no answer in time")), ms)))]).finally(() => clearTimeout(timer));
}

export const say = (s: BiStream, v: unknown) => s.send.writeAll(enc.encode(JSON.stringify(v) + "\n"));

export async function refuse(s: BiStream, why: string) {
    await say(s, { ok: false, why });
    await s.send.finish();
}

/** A stream and a port on this machine's loopback, each the other's bytes until both are done. */
export async function splice(s: BiStream, port: number, first: Uint8Array, addresses: string[], ok: object = { ok: true }, priorityBytes = 0): Promise<void> {
    let over!: () => void;
    const ended = new Promise<void>((r) => (over = r));
    /** Bytes on their way out to the peer, and what's told once the socket takes more. */
    let open!: () => void;
    let out = new Promise<void>((r) => (open = r));
    let queued = 0;
    let drained: (() => void) | undefined;
    const connect = (hostname: string) =>
        Bun.connect({
            hostname,
            port,
            allowHalfOpen: true,
            socket: {
                data(k, d) {
                    const copy = new Uint8Array(d);
                    queued += copy.length;
                    if (queued > HIGH_WATER) k.pause();
                    if (priorityBytes > 0) {
                        priorityBytes -= copy.length;
                        if (priorityBytes <= 0) out = out.then(() => s.send.setPriority(0));
                    }
                    out = out.then(() => s.send.writeAll(copy)).then(
                        () => {
                            queued -= copy.length;
                            if (queued <= HIGH_WATER / 2) k.resume();
                        },
                        () => void k.terminate(),
                    );
                },
                drain: () => drained?.(),
                end: () => void (out = out.then(() => s.send.finish()).catch(() => undefined)),
                close: () => {
                    drained?.();
                    void out.then(() => s.send.finish()).catch(() => undefined).finally(over);
                },
                error: () => undefined,
            },
        });
    let sock: Socket | undefined;
    // A dev server may be on only one of the two.
    for (const at of addresses) if ((sock = await connect(at).catch(() => undefined))) break;
    if (!sock) return refuse(s, `Nothing is listening on port ${port}.`);
    const write = async (d: Uint8Array) => {
        for (let at = 0; at < d.length; ) {
            const n = sock.write(d, at, d.length - at);
            if (n < 0) throw new Error("closed");
            at += n;
            if (at < d.length) await Promise.race([new Promise<void>((r) => (drained = r)), ended]);
        }
    };
    try {
        // A port that speaks first waits for this.
        await say(s, ok).finally(open);
        if (first.length) await write(first);
        for (;;) {
            const d = await s.recv.read(CHUNK);
            if (!d.length) break;
            await write(d);
        }
        sock.end();
    } catch {
        // The peer's connection went, or this machine's end did.
        sock.terminate();
    }
    await ended;
}
