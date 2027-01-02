// OpenSSH ProxyCommand. Choose a path using only the server greeting.
// Exactly one path receives any of ssh's bytes. A login, host-key check or
// remote command can never be replayed by a transport retry.
import { connect } from "net";
import { once } from "events";
import { closeSync } from "fs";
import { within } from "../link/transport";
import { readRelay, type RelayProfile } from "./relay-profile";
import { RelayDenied, relayStream } from "./ssh-transport";

interface Pipe {
    read(): Promise<Uint8Array>;
    write(data: Uint8Array): Promise<void>;
    end(): Promise<void>;
    close?(): Promise<void>;
}

interface Target { host: string; port: number }

function tcp(target: Target, signal: AbortSignal): Pipe {
    const socket = connect({ ...target, signal, noDelay: true });
    const input = socket[Symbol.asyncIterator]();
    return {
        async read() { return (await input.next()).value ?? new Uint8Array(); },
        async write(d) { if (!socket.write(d)) await once(socket, "drain"); },
        async end() { socket.end(); },
    };
}

async function forwarded(p: RelayProfile | undefined, signal: AbortSignal): Promise<Pipe> {
    if (!p) throw new RelayDenied();
    const { stream, rest, stop } = await relayStream(p.route, p.machine, p.token, signal);
    let first = rest;
    return {
        read() {
            if (!first.length) return stream.recv.read(64 * 1024);
            const bytes = first;
            first = new Uint8Array();
            return Promise.resolve(bytes);
        },
        write: (d) => stream.send.writeAll(d),
        end: () => stream.send.finish(),
        close: stop,
    };
}

async function greeting(pipe: Pipe) {
    // sshd can print a few lines first. Keep the original bytes, including
    // anything after the version, for OpenSSH's own protocol checks.
    let bytes = Buffer.alloc(0);
    while (bytes.length < 8192) {
        const data = await pipe.read();
        if (!data.length) break;
        bytes = Buffer.concat([bytes, data]);
        if (/^SSH-(?:2\.0|1\.99)-[^\r\n]+\r?\n/m.test(bytes.toString("latin1"))) return { pipe, bytes };
    }
    throw new Error("Missing SSH greeting.");
}

/** Enrolment must work without the direct path, including the last hop
 * from the listener to a loopback sshd. Don't send login bytes here. */
export async function checkSshRelay(profile: RelayProfile) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 9000);
    try {
        await greeting(await forwarded(profile, ctl.signal));
    } finally {
        clearTimeout(timer);
        ctl.abort();
    }
}

export async function chooseSshRoute(ref: string, target: Target) {
    const direct = new AbortController(), relay = new AbortController();
    const start = Promise.withResolvers<void>();
    const delay = setTimeout(start.resolve, 250);
    const stop = () => { direct.abort(); relay.abort(); };
    const timer = setTimeout(stop, 9000);
    const primary = greeting(tcp(target, direct.signal)).catch((e) => { start.resolve(); throw e; });
    const alternate = start.promise.then(async () => {
        relay.signal.throwIfAborted();
        // Even a revoked relay says nothing about the direct route.
        return greeting(await forwarded(readRelay(ref), relay.signal));
    });
    try {
        const won = await Promise.any([
            primary.then((r) => ({ ...r, viaRelay: false })),
            alternate.then((r) => ({ ...r, viaRelay: true })),
        ]);
        if (won.viaRelay) direct.abort();
        else relay.abort();
        return { ...won, stop };
    } catch (e) {
        stop();
        if (e instanceof AggregateError && e.errors.some((x) => x instanceof RelayDenied)) throw new RelayDenied();
        throw e;
    } finally {
        clearTimeout(timer);
        clearTimeout(delay);
    }
}

export async function sshProxy([ref, encoded]: string[]): Promise<number> {
    try {
        if (!ref || !encoded || !/^[a-f0-9]{32}$/.test(ref)) return 1;
        const target: Target = JSON.parse(Buffer.from(encoded, "base64url").toString());
        if (typeof target.host !== "string" || !target.host || !Number.isInteger(target.port) || target.port < 1 || target.port > 65535) return 1;
        const { pipe, bytes, stop } = await chooseSshRoute(ref, { host: target.host, port: target.port });
        // OpenSSH sends SIGHUP when it's done with its ProxyCommand. Give
        // iroh a chance to send the close before this process exits, or
        // sshd and the listener stay busy until the connection times out.
        const hangup = Promise.withResolvers<void>();
        if (pipe.close) process.on("SIGHUP", hangup.resolve);
        try {
            const out = Bun.stdout.writer();
            const download = async () => {
                for (let d: Uint8Array = bytes; d.length; d = await pipe.read()) {
                    await out.write(d);
                    await out.flush();
                }
            };
            const upload = async () => {
                for await (const chunk of Bun.stdin.stream()) await pipe.write(chunk);
                await pipe.end();
            };
            // ssh closed its pipes or the far end went away.
            await Promise.race([download(), upload(), hangup.promise]);
            // This helper inherited ssh's stderr. Cavvy reads it to EOF,
            // so release our copy before waiting for iroh to shut down.
            if (pipe.close) {
                try { closeSync(2); } catch { /* already closed */ }
            }
            return 0;
        } finally {
            stop();
            if (pipe.close) {
                await within(pipe.close(), 500).catch(() => undefined);
                process.off("SIGHUP", hangup.resolve);
            }
        }
    } catch (e) {
        process.stderr.write(e instanceof RelayDenied ? "cavvy: SSH relay revoked\n" : "cavvy: SSH connection failed\n");
        return 1;
    }
}
