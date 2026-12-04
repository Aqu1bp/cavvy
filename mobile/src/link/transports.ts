// How the phone reaches each kind of machine. Both end as a port on the
// phone's loopback (CavvyLink), so the WebSocket that follows is the same:
//
// - The Mac: TLS to Cavvy there, taking only the certificate it was paired
//   with, and signed in with the token pairing gave this phone. Over the Wi-Fi
//   when they share one; otherwise through one of the user's servers, where the
//   Mac keeps a tunnel back to itself (src/servers/phone-relay.ts) and the
//   phone, already signed in there over SSH, forwards to it.
// - A server: SSH with the phone's own key (the Mac put it there, able to reach
//   Cavvy and nothing else), which makes a one-time code on the server; the code
//   is traded through the tunnel for a sign-in, as a computer's Cavvy does.

import { PROTOCOL_VERSION } from "@shared/protocol";
import { errorCode, Link } from "../../modules/cavvy-link";
import { LinkError, type Transport } from "../state/machine";
import { readPairing } from "./codes";
import { secrets } from "../state/persist";
import type { MacConfig, ServerConfig } from "../state/registry";

const CONNECT_MS = 12_000;

function linkProblem(e: unknown, name: string): LinkError {
    switch (errorCode(e)) {
        case "refused-key":
            return new LinkError(`${name} doesn't know this phone.`, false, "refused-key", "Try again");
        case "host-key-changed":
            return new LinkError(`${name}'s identity changed.`, false, "host-key-changed");
        case "wrong-certificate":
            return new LinkError(`Something else answered as ${name}.`, false, "wrong-certificate", "Try again");
        case "timeout":
        case "unreachable":
        case "closed":
        default:
            return new LinkError(`Can't reach ${name}.`, true, "unreachable");
    }
}

/** One SSH connection per server, whoever asks for it first: a second connect for the same id would replace the first, and its forwards. */
const connecting = new Map<string, Promise<void>>();
function sshUp(c: ServerConfig): Promise<void> {
    const had = connecting.get(c.id);
    if (had) return had;
    const p = Link.sshConnect(c.id, c.host, c.port, c.user, c.hostKeys, CONNECT_MS).finally(() => connecting.delete(c.id));
    connecting.set(c.id, p);
    return p;
}

/** How long the Wi-Fi has to answer before the phone also tries through a server. */
const LAN_FIRST_MS = 1200;
/** Development only: never the Wi-Fi, to try the way through a server from a simulator. */
const RELAY_ONLY = process.env.EXPO_PUBLIC_RELAY_ONLY === "1";

/** The Mac through `s`: the port its tunnel holds there (phone.sh's `door`), forwarded, with the Mac's TLS inside. */
async function throughServer(c: MacConfig, s: ServerConfig, id: string): Promise<number> {
    await sshUp(s);
    const r = await Link.sshExec(s.id, "door", 10_000);
    const port = r.code === 0 ? Number(r.stdout.trim()) : NaN;
    if (!Number.isInteger(port) || port <= 0 || port >= 65536) throw new LinkError(`Can't reach ${c.name}.`, true, "unreachable");
    const fwd = await Link.sshForward(s.id, "127.0.0.1", port);
    return Link.tlsForward(id, ["127.0.0.1"], fwd, c.pin, 8_000);
}

/** `known`: the machines the phone knows now, for the servers this Mac told it about. */
export function macTransport(c: MacConfig, known: () => readonly { kind: string }[]): Transport {
    let local: number | undefined;
    /** The id of the TLS forward in use: the Mac's own on the Wi-Fi, `<mac>@<server>` through a server. */
    let using: string | undefined;
    let via: string | undefined;
    const closeAll = () => {
        local = undefined;
        via = undefined;
        using = undefined;
        void Link.tlsClose(c.id).catch(() => undefined);
        for (const s of servers()) void Link.tlsClose(`${c.id}@${s.id}`).catch(() => undefined);
    };
    /**
     * The servers this Mac told the phone about that may let it in: ready, or being set up again (a Mac with a newer
     * phone.sh puts it there afresh, and the phone may not have heard it's done when it's away from that Mac).
     */
    const servers = () => known().filter((x): x is ServerConfig => x.kind === "server" && (x as ServerConfig).mac === c.id && ((x as ServerConfig).state === "ready" || (x as ServerConfig).state === "adding"));
    return {
        async open() {
            const token = await secrets.get(`token-${c.id}`);
            if (!token) throw new LinkError("This phone was signed out.", false, "unpaired", "Pair again");
            if (local === undefined) {
                const ways: { id: string; via?: string; go: () => Promise<number> }[] = [];
                if (!RELAY_ONLY) ways.push({ id: c.id, go: () => Link.tlsForward(c.id, c.hosts, c.port, c.pin, CONNECT_MS) });
                for (const s of servers()) {
                    const id = `${c.id}@${s.id}`;
                    ways.push({ id, via: s.name, go: () => new Promise((r) => setTimeout(r, RELAY_ONLY ? 0 : LAN_FIRST_MS)).then(() => (local === undefined && !using ? throughServer(c, s, id) : Promise.reject(new Error("not needed")))) });
                }
                const won = await firstOf(ways.map((w) => w.go().then((port) => ({ port, w }))));
                if (!won.ok) {
                    // The Wi-Fi's answer says the most (a certificate that isn't the Mac's, the local network not allowed).
                    throw linkProblem(won.errors[0], c.name);
                }
                local = won.value.port;
                using = won.value.w.id;
                via = won.value.w.via;
                for (const w of ways) if (w.id !== using) void Link.tlsClose(w.id).catch(() => undefined);
            }
            return { url: `ws://127.0.0.1:${local}/ws`, protocols: ["cavvy.v1", `auth.${token}`], via };
        },
        dropped: closeAll,
        close: closeAll,
    };
}

/** The first of these to work, or every reason none did (in their order). Those still going when one works are left to finish. */
function firstOf<T>(all: Promise<T>[]): Promise<{ ok: true; value: T } | { ok: false; errors: unknown[] }> {
    return new Promise((resolve) => {
        if (!all.length) return resolve({ ok: false, errors: [new LinkError("Nothing to try.", true, "unreachable")] });
        const errors: unknown[] = new Array(all.length);
        let left = all.length;
        let done = false;
        all.forEach((p, i) =>
            p.then(
                (value) => {
                    if (done) return;
                    done = true;
                    resolve({ ok: true, value });
                },
                (e) => {
                    errors[i] = e;
                    if (--left === 0 && !done) resolve({ ok: false, errors });
                },
            ),
        );
    });
}

export function serverTransport(c: ServerConfig): Transport {
    let local: number | undefined;
    let token: string | undefined;
    let opened = false;
    const reset = () => {
        local = undefined;
        token = undefined;
        void Link.sshClose(c.id).catch(() => undefined);
    };
    return {
        async open() {
            if (local !== undefined && token !== undefined) return { url: `ws://127.0.0.1:${local}/ws`, protocols: ["cavvy.v1", `auth.${token}`] };
            try {
                await sshUp(c);
            } catch (e) {
                throw linkProblem(e, c.name);
            }
            // A connection coming back by itself doesn't start a Cavvy that was stopped there on purpose.
            const r = await Link.sshExec(c.id, opened ? "pair resume" : "pair start", 90_000).catch((e) => {
                reset();
                throw linkProblem(e, c.name);
            });
            if (r.code === 46) {
                reset();
                throw new LinkError(`Cavvy isn't set up on ${c.name}.`, false, "not-set-up");
            }
            if (r.code === 47) {
                reset();
                opened = false;
                throw new LinkError(`Cavvy on ${c.name} was stopped.`, false, "stopped", "Start");
            }
            const p = r.code === 0 ? readPairing(r.stdout) : undefined;
            if (!p) {
                reset();
                throw new LinkError(`Cavvy didn't start on ${c.name}.`, true, "failed");
            }
            if (p.protocol !== undefined && p.protocol !== PROTOCOL_VERSION) {
                reset();
                throw new LinkError(`${c.name} runs another version of Cavvy.`, false, "other-version");
            }
            try {
                local = await Link.sshForward(c.id, "127.0.0.1", p.port);
                const res = await fetch(`http://127.0.0.1:${local}/auth/exchange`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: p.code }) });
                const body = (await res.json()) as { token?: string; error?: string };
                if (!res.ok || !body.token) throw new Error(body.error ?? `sign-in refused (${res.status})`);
                token = body.token;
            } catch (e) {
                reset();
                throw new LinkError(`Couldn't sign in to ${c.name}.`, true, "failed");
            }
            opened = true;
            return { url: `ws://127.0.0.1:${local}/ws`, protocols: ["cavvy.v1", `auth.${token}`] };
        },
        dropped: reset,
        close: reset,
    };
}
