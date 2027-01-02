// Audio never goes over the normal phone link. It exchanges the public keys
// of two fresh endpoints. Neither endpoint has a relay or a discovery service.
import { isIPv4 } from "node:net";
import { SpeechKit } from "../agent/speech-kit";
import { recognize } from "../agent/speech-runner";
import { speechOptions } from "../transcript/speech";
import type { BiStream, Connection, Endpoint, Iroh } from "./native";

export const SPEECH_ALPN = "cavvy/speech/1";
type Offer = { ok: true; id: string; addresses: string[] } | { ok: false; why: "network" | "unavailable" };
type Decoder = (stream: BiStream, folder: string, control: AbortController) => Promise<void>;
let kit: SpeechKit | undefined;

export function speechAddress(value: string, local = false) {
    const [host, port, extra] = value.split(":");
    if (extra !== undefined || !host || !isIPv4(host) || !port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return false;
    if (local) return host === "127.0.0.1";
    return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host);
}

interface Session {
    iroh: Iroh;
    peer: string;
    folder: string;
    offer: (value: Offer) => Promise<void>;
    stop: AbortController;
    local?: boolean;
    decode?: Decoder;
}

/** One direct connection per request. The caller cancels it if either the
 * phone's authenticated connection or permission on the Mac goes away. */
export async function directSpeech(job: Session) {
    const { stop, iroh, peer, folder } = job;
    const { signal } = stop;
    const builder = iroh.Endpoint.builder();
    iroh.presetMinimal(builder);
    builder.relayMode(iroh.RelayMode.disabled());
    builder.alpns([Buffer.from(SPEECH_ALPN)]);
    if (job.local) builder.bindAddr("127.0.0.1:0");
    let ep: Endpoint | undefined, connection: Connection | undefined;
    let offered = false;
    const cancel = () => stop.abort();
    const opening = setTimeout(cancel, 20_000);
    function close() {
        try { connection?.close(0n, new Uint8Array()); } catch { /* Already gone. */ }
        const current = ep;
        ep = undefined;
        void current?.close().catch(() => {});
    }
    try {
        signal.throwIfAborted();
        ep = await builder.bind();
        signal.addEventListener("abort", close, { once: true });
        signal.throwIfAborted();
        const addr = ep.addr();
        const addresses = addr.directAddresses().filter((a) => speechAddress(a, job.local)).slice(0, 16);
        if (addr.relayUrl() || !addresses.length) {
            offered = true;
            return await job.offer({ ok: false, why: "network" });
        }
        offered = true;
        await job.offer({ ok: true, id: ep.id().toString(), addresses });
        const incoming = await ep.acceptNext();
        if (!incoming || signal.aborted) return;
        connection = await (await incoming.accept()).connect();
        signal.throwIfAborted();
        if (connection.remoteId().toString() !== peer) return;
        connection.setMaxConcurrentBiStreams(1n);
        void connection.closed().then(cancel, cancel);
        const stream = await connection.acceptBi();
        clearTimeout(opening);
        signal.throwIfAborted();
        await (job.decode ?? transcribeStream)(stream, folder, stop);
    } catch {
        if (!offered) await job.offer({ ok: false, why: "unavailable" });
    } finally {
        clearTimeout(opening);
        signal.removeEventListener("abort", close);
        close();
        stop.abort();
    }
}

/** A bounded length prefix, little-endian byte count. A zero count ends the
 * samples, leaving the input open until the phone has the last line. */
export async function speechFrame(stream: BiStream, max: number) {
    async function exact(length: number) {
        const data = Buffer.allocUnsafe(length);
        for (let at = 0; at < length;) {
            const block = await stream.recv.read(Math.min(length - at, 65536));
            if (!block.length || block.length > length - at) throw new Error("Incomplete recording");
            data.set(block, at);
            at += block.length;
        }
        return data;
    }
    const size = (await exact(4)).readUInt32LE();
    if (size > max) throw new Error("Oversized recording window");
    return exact(size);
}

async function transcribeStream(stream: BiStream, folder: string, control: AbortController) {
    const stop = () => control.abort();
    const idle = setTimeout(stop, 90_000);
    const send = (value: object) => stream.send.writeAll(Buffer.from(JSON.stringify(value) + "\n"));
    try {
        const request = JSON.parse((await speechFrame(stream, 256)).toString("utf8"));
        const opts = speechOptions(request);
        if (!opts || opts.compact) return;
        const checked = await (kit ??= new SpeechKit()).verify(folder, control.signal).catch(() => undefined);
        control.signal.throwIfAborted();
        if (!checked) {
            await send({ ready: false });
            await stream.send.finish();
            await stream.recv.read(1);
            return;
        }
        let pending = Promise.resolve(), queued = 0;
        const recording = recognize(checked.executable, opts, undefined, control.signal, (part) => {
            if (++queued > 32) return stop();
            pending = pending.then(() => send(part)).then(() => { queued--; }).catch(stop);
        }, request.live === true);
        void recording.done.then((result) => { if (result === "failed") stop(); });
        await send({ ready: true });
        for (;;) {
            idle.refresh();
            const data = await speechFrame(stream, 25 * 32000);
            if (!data.length) break;
            if (!await recording.write(data)) return;
            await pending;
        }
        recording.finish();
        const result = await recording.done;
        await pending;
        if (control.signal.aborted || result === "failed" || result === "cancelled") return;
        await send({ done: true, omitted: result === "incomplete" });
        await stream.send.finish();
        await stream.recv.read(1);
    } finally {
        clearTimeout(idle);
    }
}
