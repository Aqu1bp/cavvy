// The GUI server: HTTP for files, authenticated WebSockets for RPC and the dedicated browser stream.
//
// Whoever can talk to this server can run commands as you, so:
//   - it listens on loopback only (127.0.0.1) unless told otherwise;
//   - every WebSocket needs the server's random token, sent as a subprotocol
//     ("auth.<token>") so it never appears in a URL, a log or a Referer;
//   - the browser link carries a one-time code instead (consumed on first use,
//     expires after two minutes), exchanged for the token by the page;
//   - Host and Origin headers are checked, so a web page that rebinds a DNS
//     name to 127.0.0.1 can't reach it even if it guessed the port;
//   - the GUI's files are served with a strict Content-Security-Policy.

import { randomBytes } from "crypto";
import { existsSync } from "fs";
import { join, resolve } from "path";
import type { ServerWebSocket } from "bun";
import type { PhoneLink } from "../link/link";
import { registerSecret } from "../util/redact";
import { Access, SUBPROTOCOL, type SignIns } from "./access";
import { Engine, type EngineOptions } from "./engine";
import { Sockets, connection, type Conn } from "./sockets";
import { securityHeaders, serveFile } from "./static-files";

export interface ServeOptions extends EngineOptions {
    host?: string;
    port?: number;
    /** Fixed token (development); a random one otherwise. */
    token?: string;
    /** The built GUI (gui/dist), served at /. */
    staticDir?: string;
    /** Extra origins allowed to connect (a Vite dev server). */
    origins?: string[];
    /**
     * A server other machines sign in to, each through its own SSH tunnel (src/servers/host.ts). There's no one
     * token then: a machine trades a pairing code made over SSH for a sign-in of its own, which can be taken away.
     * The tunnel's end is some port on that machine's loopback, so any loopback port names this server.
     */
    signIns?: SignIns;
    /**
     * Which run of the server this is, said with every health check (not a secret): a machine connected through a
     * tunnel learns from it that the server restarted behind the tunnel, and that it has to sign in again.
     */
    run?: string;
    log?: (msg: string) => void;
    /** Lets the user's phones connect to this machine from anywhere (src/link). */
    phones?: boolean | import("../link/link").LinkOptions;
}

export interface RunningServer {
    engine: Engine;
    url: string;
    port: number;
    token: string;
    /** A single-use link for a browser. */
    loginUrl(): string;
    /** Closes the connections a machine has (its sign-in was taken away): all of them, or those one of its clients signed in. */
    dropMachine(id: string, client?: string): number;
    /** Connections open now, by machine (with `signIns`). */
    machines(): Map<string, number>;
    stop(): Promise<void>;
}

export async function startServer(o: ServeOptions = {}): Promise<RunningServer> {
    const host = o.host ?? "127.0.0.1";
    const token = o.token ?? randomBytes(32).toString("hex");
    // Kept out of transcripts, tool output and the environment of the commands it runs.
    registerSecret(token, "gui-token");
    const log = o.log ?? (() => {});
    const engine = new Engine(o);
    await engine.start();
    const staticDir = o.staticDir && existsSync(join(o.staticDir, "index.html")) ? resolve(o.staticDir) : undefined;

    let port = 0;
    let phones: PhoneLink | undefined;
    // CAVVY_GUI_DEBUG=1: say why requests are turned away (never logs tokens).
    const debug = process.env.CAVVY_GUI_DEBUG ? log : () => {};
    const access = new Access({ host, port: () => port, token, origins: o.origins, signIns: o.signIns, phones: () => phones, debug });
    const sockets = new Sockets(engine, log, o.problem);
    const server = Bun.serve<Conn>({
        hostname: host,
        port: o.port ?? 0,
        idleTimeout: 60,
        async fetch(req, srv) {
            const path = new URL(req.url).pathname;
            const phone = access.phone(req, path);
            const refused = access.refuseHost(req, phone);
            if (refused) return refused;
            if (path === "/ws" || path === "/browser-stream" || path === "/browser-host") {
                const admitted = access.admit(req, path, phone);
                if (admitted instanceof Response) return admitted;
                // Compression is offered to the windows on another machine only: one on this machine would compress what
                // it sends, and the server take it apart on its one thread (a 12 MB send held every session 62 ms, against 11; Linux, Chrome).
                if (!admitted.remote) req.headers.delete("sec-websocket-extensions");
                if (srv.upgrade(req, { data: connection(path, admitted), headers: { "Sec-WebSocket-Protocol": SUBPROTOCOL } })) return undefined;
                return new Response("Upgrade failed", { status: 400 });
            }
            if (path === "/auth/exchange") return access.exchange(req);
            if (path === "/healthz") return new Response(o.run ? `ok ${o.run}` : "ok", { headers: securityHeaders });
            if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
            return serveFile(staticDir, path);
        },
        websocket: {
            maxPayloadLength: 48 * 1024 * 1024,
            // Offered only to windows on another machine (Conn.compress; fetch above). A context of its own per connection
            // (64 KB): each message's frame and keys are then nearly free (a shared one: 4.2 bytes a character).
            perMessageDeflate: { compress: "64KB", decompress: false },
            idleTimeout: 120,
            sendPings: true,
            open: (ws: ServerWebSocket<Conn>) => sockets.opened(ws),
            message: (ws: ServerWebSocket<Conn>, raw) => sockets.received(ws, raw),
            drain: (ws: ServerWebSocket<Conn>) => ws.data.out?.drain(),
            close: (ws: ServerWebSocket<Conn>) => sockets.closed(ws),
        },
    });
    port = server.port ?? 0;
    const shownHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
    const url = `http://${shownHost}:${port}`;
    log(`listening on ${url}`);

    if (o.phones) {
        const [{ PhoneLink }, { machineName }] = await Promise.all([import("../link/link"), import("../link/name")]);
        const name = machineName();
        phones = new PhoneLink({
            port: () => port,
            ...(host === "0.0.0.0" || host === "::" ? {} : { address: host }),
            name,
            introduce: (p) => engine.machines.introducePhone(p),
            dropped: (id) => void sockets.dropMachine(id),
            changed: () => phones && engine.broadcast({ type: "phones.changed", state: phones.state() }),
            log,
        }, o.phones === true ? {} : o.phones);
        engine.machines.phones = phones;
        // Not waited for: a machine with no network still starts.
        void phones.start();
    }

    return {
        engine,
        url,
        port,
        token,
        loginUrl: () => `${url}/#code=${access.code()}`,
        dropMachine: (id, client) => sockets.dropMachine(id, client),
        machines: () => sockets.machines(),
        async stop() {
            await phones?.stop().catch(() => undefined);
            await engine.stop();
            server.stop(true);
        },
    };
}
