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

import { randomBytes, timingSafeEqual } from "crypto";
import { existsSync, statSync } from "fs";
import { extname, join, normalize, resolve, sep } from "path";
import type { ServerWebSocket } from "bun";
import { Engine, RpcError, type EngineClient, type EngineOptions } from "./engine";
import { parseInput } from "../browser/interact";
import type { BrowserInput, ClientMessage, Method, ServerEvent, ServerMessage } from "./protocol";
import { noRoom } from "../util/files";
import { redact, registerSecret } from "../util/redact";
import { errorProblem } from "../util/problems";
import { encodeBrowserFrame, encodeSimulatorFrame } from "./browser-wire";
import { attachDesktopHost, detachDesktopHost, type DesktopHost } from "../browser/host";
import { wireReplacer } from "./timeline";
import { resumePosition, resumeProtocol } from "./resume-wire";
import type { PhoneLink } from "../link/link";
import { orderedSender, streamCoalescer, type OrderedSender } from "./ws-send";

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

export interface SignIns {
    /** A pairing code's sign-in, once: the token its machine connects with from then on. */
    redeem(code: string): string | undefined;
    /** Who a token signs in, while it's good: the machine, and which of its connections made the sign-in. */
    check(token: string): { machine: string; client?: string } | undefined;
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

/** The desktop app's webview origins: Tauri's (macOS/Linux, Windows), and the Electron shell's (desktop-electron). */
const APP_ORIGINS = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "cavvy://app"];
const SUBPROTOCOL = "cavvy.v1";
const CODE_TTL_MS = 120_000;
/**
 * How long a window on another machine's streamed text is held to go with what follows, and how much of it goes as soon
 * as it's there (ws-send.ts streamCoalescer). Over an ssh tunnel a message costs about 62 bytes whatever it holds (its
 * frame, the ssh packet, the TCP acknowledgement back), and the text about 0.64 a character compressed (a Mac, through
 * a VPS's tunnel): 1.2 bytes a character at 600 characters a second needs a message about every 190 ms. The window
 * shows a stream that comes in bursts at an even pace, as far behind as they're apart (lib/reveal.ts MAX_LAG_MS 300).
 */
const STREAM_HOLD_MS = 250;
const STREAM_HOLD_CHARS = 2000;

const TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".wasm": "application/wasm",
    ".txt": "text/plain; charset=utf-8",
    ".webmanifest": "application/manifest+json",
};

function sameSecret(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}

interface Conn {
    browser: boolean;
    /** Only answered, and told nothing: a phone's second connection. */
    answers?: boolean;
    /** What was asked in the socket's address, answered as it opens: the same message sent after it isn't done twice. */
    first?: string;
    /** An authenticated phone's window, rejoining one live session. Never dispatched as an RPC. */
    resume?: string;
    /** The machine it signed in as (with `signIns`), and which of that machine's clients made the sign-in. */
    machine?: string;
    signedInBy?: string;
    /** The desktop app's browser (browser/host.ts), on /browser-host: not a window, and no RPC. */
    desktop?: { host?: DesktopHost };
    held: Map<string, { id: string; tab?: number; input: BrowserInput }>;
    client: EngineClient;
    /** Everything this socket sends, in order and none dropped (ws-send.ts). */
    out?: OrderedSender;
    /** A window on another machine: what it's sent is compressed (permessage-deflate), streamed text held a moment. */
    compress?: boolean;
    /** What's held of a stream for it (compress): sent before anything else is. */
    flushHeld?: () => void;
}

/** What may be asked in a socket's address ("/ws?first="): a machine's list, which changes nothing. */
function isListAsk(text: string): boolean {
    try {
        return (JSON.parse(text) as { method?: unknown }).method === "sessions.lists";
    } catch {
        return false;
    }
}

export async function startServer(o: ServeOptions = {}): Promise<RunningServer> {
    const host = o.host ?? "127.0.0.1";
    const token = o.token ?? randomBytes(32).toString("hex");
    // Kept out of transcripts, tool output and the environment of the commands it runs.
    registerSecret(token, "gui-token");
    const codes = new Map<string, number>();
    const log = o.log ?? (() => {});
    const engine = new Engine(o);
    await engine.start();
    const staticDir = o.staticDir && existsSync(join(o.staticDir, "index.html")) ? resolve(o.staticDir) : undefined;

    let port = 0;
    let phones: PhoneLink | undefined;
    const signIns = o.signIns;
    const sockets = new Set<ServerWebSocket<Conn>>();
    /** A loopback name with any port: what a tunnel's other end is called on the machine that made it. */
    const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/;
    const hostOk = (h: string | null): boolean => {
        if (!h) return false;
        // A page that rebinds a DNS name to this address still sends its own name, which isn't one of these.
        if (signIns) return LOOPBACK.test(h.toLowerCase());
        const allowed = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
        if (host !== "127.0.0.1" && host !== "localhost") allowed.push(`${host}:${port}`);
        return allowed.includes(h.toLowerCase());
    };
    const originOk = (origin: string | null, via?: string | null): boolean => {
        if (origin === null) return true; // not a browser: the token decides
        // Through a tunnel, this server's own pages come from wherever the tunnel starts: the address the request names.
        if (signIns && via && LOOPBACK.test(via.toLowerCase()) && origin === `http://${via.toLowerCase()}`) return true;
        const own = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`];
        if (host !== "127.0.0.1" && host !== "localhost") own.push(`http://${host}:${port}`);
        return [...own, ...APP_ORIGINS, ...(o.origins ?? [])].includes(origin);
    };
    const securityHeaders = {
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Resource-Policy": "same-origin",
    };
    const csp = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self' ws://127.0.0.1:* ws://localhost:*",
        "worker-src 'self' blob:",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "object-src 'none'",
    ].join("; ");

    const serveFile = (pathname: string): Response => {
        if (!staticDir) return new Response("The GUI isn't built. Run: bun run gui:build", { status: 404, headers: securityHeaders });
        let rel: string;
        try {
            rel = normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, "");
        } catch {
            return new Response("Bad path", { status: 400 });
        }
        let file = resolve(staticDir, rel);
        if (file !== staticDir && !file.startsWith(staticDir + sep)) return new Response("Not found", { status: 404 });
        let isFile = false;
        try {
            isFile = statSync(file).isFile();
        } catch {
            isFile = false;
        }
        // The GUI routes in the browser: unknown paths get the app.
        if (!isFile) file = join(staticDir, "index.html");
        const type = TYPES[extname(file)] ?? "application/octet-stream";
        const immutable = /[/\\]assets[/\\]/.test(file);
        const headers: Record<string, string> = { ...securityHeaders, "Content-Type": type, "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache" };
        if (type.startsWith("text/html")) headers["Content-Security-Policy"] = csp;
        return new Response(Bun.file(file), { headers });
    };

    // CAVVY_GUI_DEBUG=1: say why requests are turned away (never logs tokens).
    const debug = process.env.CAVVY_GUI_DEBUG ? log : () => {};
    /** One message from a window: done, and answered. */
    const answer = async (ws: ServerWebSocket<Conn>, raw: string | Buffer): Promise<void> => {
        if (ws.data.desktop) {
            ws.data.desktop.host?.receive(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf-8"));
            return;
        }
        let msg: ClientMessage;
        try {
            msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf-8"));
        } catch {
            return;
        }
        if (ws.data.resume) {
            const first = ws.data.resume;
            ws.data.resume = undefined;
            // A phone sends its normal first request too, for older servers.
            if (msg?.id === 0 && msg.method === "session.open" && first === resumeProtocol(msg.params)) return;
        }
        if (typeof msg?.method !== "string") return;
        if (ws.data.browser && !msg.method.startsWith("browser.") && !msg.method.startsWith("simulator.")) { ws.close(1008, "Browser methods only"); return; }
        // High-rate inputs and acknowledgements don't need a response or pending-RPC bookkeeping.
        const notification = ws.data.browser && msg.id === undefined && (msg.method === "browser.input" || msg.method === "browser.ack" || msg.method === "simulator.input" || msg.method === "simulator.ack");
        if (!notification && typeof msg.id !== "number") return;
        if (ws.data.browser && msg.method === "browser.input") {
            const p = msg.params as { id?: unknown; tab?: unknown; input?: unknown };
            const input = parseInput(p?.input);
            if (typeof p?.id === "string" && input && (input.kind === "key" || input.kind === "mouse")) {
                const tab = typeof p.tab === "number" ? p.tab : undefined;
                const key = `${p.id}:${tab}:${input.kind}:${input.kind === "key" ? input.code || input.key : input.button}`;
                if (input.type === "up") ws.data.held.delete(key);
                else if (input.type === "down" && ws.data.held.size < 128) ws.data.held.set(key, {
                    id: p.id, tab, input: { ...input, type: "up", ...(input.kind === "mouse" ? { buttons: 0 } : { modifiers: 0 }) },
                });
            }
        }
        let reply: ServerMessage;
        try {
            const result = await engine.handle(ws.data.client, msg.method as Method, msg.params);
            reply = { id: msg.id, result: result ?? null };
        } catch (e) {
            const err = e as Error;
            // Not something it meant to say to the window: a fault of its own.
            if (!(e instanceof RpcError)) {
                log(`error in ${msg.method}: ${redact(err?.stack ?? String(e))}`);
                o.problem?.(errorProblem(e, msg.method));
            }
            const full = noRoom(e);
            const message = full ? `${full[0]!.toUpperCase()}${full.slice(1)}. Free some space, then try again.` : redact(err?.message ?? String(e));
            reply = { id: msg.id, error: { message, code: e instanceof RpcError ? e.code : undefined, folder: e instanceof RpcError ? e.folder : undefined } };
        }
        if (!notification && ws.readyState === 1) {
            ws.data.flushHeld?.();
            ws.data.out!.send(JSON.stringify(reply, wireReplacer));
        }
    };

    const server = Bun.serve<Conn>({
        hostname: host,
        port: o.port ?? 0,
        idleTimeout: 60,
        async fetch(req, srv) {
            const url = new URL(req.url);
            // A phone's connection comes in through this machine's own loopback (src/link), naming the port it has on the
            // phone. Only one with a sign-in this server made for a phone is let past the name: a page has none.
            const offered = url.pathname === "/ws" || url.pathname === "/browser-stream" ? /(?:^|[\s,])auth\.([0-9a-f]{64})(?=$|[\s,])/.exec(req.headers.get("sec-websocket-protocol") ?? "")?.[1] : undefined;
            const phone = offered && req.headers.get("origin") === null ? phones?.check(offered) : undefined;
            if (!hostOk(req.headers.get("host")) && !(phone && LOOPBACK.test((req.headers.get("host") ?? "").toLowerCase()))) {
                debug(`refused host ${req.headers.get("host")}`);
                return new Response("Forbidden host", { status: 403 });
            }
            if (url.pathname === "/ws" || url.pathname === "/browser-stream" || url.pathname === "/browser-host") {
                // The desktop app's main process, never a page: a page always sends its origin.
                if (url.pathname === "/browser-host" && req.headers.get("origin") !== null) {
                    debug(`refused browser host from origin ${req.headers.get("origin")}`);
                    return new Response("Forbidden origin", { status: 403 });
                }
                // The desktop app's own pages are on the machine it runs on, not on one it reaches through a tunnel.
                if (url.pathname === "/browser-host" && signIns) return new Response("Not found", { status: 404 });
                if (!originOk(req.headers.get("origin"), req.headers.get("host"))) {
                    debug(`refused WebSocket from origin ${req.headers.get("origin")}`);
                    return new Response("Forbidden origin", { status: 403 });
                }
                const protocols = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim());
                const auth = protocols.find((p) => p.startsWith("auth."))?.slice(5) ?? "";
                const who: { machine: string; client?: string } | undefined = phone ?? signIns?.check(auth);
                if (!protocols.includes(SUBPROTOCOL) || (!phone && (signIns ? who === undefined : !sameSecret(auth, token)))) {
                    debug(`refused WebSocket without the token (origin ${req.headers.get("origin")})`);
                    return new Response("Unauthorized", { status: 401 });
                }
                // The window's key (kept by the window across reloads), which its terminals belong to. Never logged.
                const window = protocols.find((p) => p.startsWith("window."))?.slice(7);
                if (window !== undefined && !/^[0-9a-f]{32}$/.test(window)) {
                    debug("refused WebSocket with a malformed window key");
                    return new Response("Bad window key", { status: 400 });
                }
                debug(`WebSocket from ${req.headers.get("origin") ?? "no origin"}`);
                // A window on another machine (signed in through a tunnel, or reaching an address that isn't loopback):
                // its messages compressed. A reply streamed at a model's pace was 5.1 bytes a character as message text,
                // 0.78 on the wire (measured; test/ws-compress.test.ts). This machine's own windows aren't: no link to save.
                const remote = url.pathname === "/ws" && (who !== undefined || (host !== "127.0.0.1" && host !== "localhost" && req.headers.get("host")?.toLowerCase() === `${host}:${port}`));
                // "/ws?answers": a phone's second connection, for what's large. It's only answered: what happens is told on the first.
                const conn: Conn = { browser: url.pathname === "/browser-stream", ...(url.searchParams.has("answers") ? { answers: true } : {}), ...(url.searchParams.has("first") ? { first: url.searchParams.get("first")! } : {}), machine: who?.machine, signedInBy: who?.client, held: new Map(), client: { subs: new Set(), send: () => {}, window, ...(who && !phone ? { signedInAs: who.machine } : {}), ...(remote ? { far: true } : {}) }, ...(url.pathname === "/browser-host" ? { desktop: {} } : {}), ...(remote ? { compress: true } : {}) };
                if (phone) conn.client.phone = phone.machine;
                if (phone && window && url.pathname === "/ws" && !conn.answers && conn.first === undefined) {
                    conn.resume = protocols.find((p) => p.startsWith("resume."));
                }
                // Compression is offered to the windows on another machine only: one on this machine would compress what
                // it sends, and the server take it apart on its one thread (a 12 MB send held every session 62 ms, against 11; Linux, Chrome).
                if (!remote) req.headers.delete("sec-websocket-extensions");
                if (srv.upgrade(req, { data: conn, headers: { "Sec-WebSocket-Protocol": SUBPROTOCOL } })) return undefined;
                return new Response("Upgrade failed", { status: 400 });
            }
            if (url.pathname === "/auth/exchange") {
                // The page trades the link's one-time code for the token.
                if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
                const origin = req.headers.get("origin");
                // A machine's own Cavvy trades its code too, and it's no page: it sends no origin.
                if (signIns ? !originOk(origin, req.headers.get("host")) : !origin || !originOk(origin)) return new Response("Forbidden origin", { status: 403 });
                let code = "";
                try {
                    code = String(((await req.json()) as { code?: unknown }).code ?? "");
                } catch {
                    return new Response("Bad request", { status: 400 });
                }
                if (signIns) {
                    const signedIn = signIns.redeem(code);
                    if (!signedIn) return Response.json({ error: "This link has expired. Connect to the server again for a new one." }, { status: 401, headers: securityHeaders });
                    return Response.json({ token: signedIn }, { headers: { ...securityHeaders, "Cache-Control": "no-store" } });
                }
                const now = Date.now();
                for (const [c, exp] of codes) if (exp < now) codes.delete(c);
                const match = [...codes.keys()].find((c) => sameSecret(c, code));
                if (!match) return Response.json({ error: "This link has expired. Run cavvy gui again, or use the link it printed most recently." }, { status: 401, headers: securityHeaders });
                codes.delete(match);
                return Response.json({ token }, { headers: { ...securityHeaders, "Cache-Control": "no-store" } });
            }
            if (url.pathname === "/healthz") return new Response(o.run ? `ok ${o.run}` : "ok", { headers: securityHeaders });
            if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
            return serveFile(url.pathname);
        },
        websocket: {
            maxPayloadLength: 48 * 1024 * 1024,
            // Offered only to windows on another machine (Conn.compress; fetch above). A context of its own per connection
            // (64 KB): each message's frame and keys are then nearly free (a shared one: 4.2 bytes a character).
            perMessageDeflate: { compress: "64KB", decompress: false },
            idleTimeout: 120,
            sendPings: true,
            open(ws: ServerWebSocket<Conn>) {
                sockets.add(ws);
                const out = (ws.data.out = orderedSender(ws, undefined, ws.data.compress));
                if (ws.data.desktop) {
                    ws.data.desktop.host = attachDesktopHost({ send: (t) => out.send(t), close: (code, reason) => ws.close(code, reason) });
                    log("the desktop app's browser connected");
                    return;
                }
                const c = ws.data.client;
                const sendNow = (ev: ServerEvent) => {
                    if (ws.readyState !== 1) return;
                    // A stalled transport is disconnected, never allowed to queue megabytes of pictures.
                    if ((ev.type === "browser.frame" || ev.type === "simulator.frame") && ws.getBufferedAmount() + out.queued > 1024 * 1024) {
                        ws.close(1013, "Browser viewer is too slow; reconnect");
                        return;
                    }
                    if (ws.data.browser && ev.type === "browser.frame") {
                        const { sessionId, frameId, tab, width, height, data } = ev;
                        out.send(encodeBrowserFrame({ sessionId, frameId, tab, width, height }, Buffer.from(data, "base64")));
                    } else if (ws.data.browser && ev.type === "simulator.frame") {
                        // Binary as the helper made it: no base64 on the way.
                        const { sessionId, frameId, width, height, data, video } = ev;
                        out.send(encodeSimulatorFrame({ sessionId, frameId, width, height, ...(video ? { video } : {}) }, typeof data === "string" ? Buffer.from(data, "base64") : data));
                    } else if (ev.type === "simulator.frame" && typeof ev.data !== "string") out.send(JSON.stringify({ event: { ...ev, data: Buffer.from(ev.data).toString("base64") } } satisfies ServerMessage, wireReplacer));
                    else out.send(JSON.stringify({ event: ev } satisfies ServerMessage, wireReplacer));
                };
                if (ws.data.compress) {
                    const held = streamCoalescer((ev) => sendNow(ev as ServerEvent), STREAM_HOLD_MS, STREAM_HOLD_CHARS);
                    ws.data.flushHeld = held.flush;
                    c.send = (ev) => held.send(ev);
                } else c.send = sendNow;
                if (!ws.data.answers) engine.clients.add(c);
                if (ws.data.first !== undefined) {
                    if (isListAsk(ws.data.first)) void answer(ws, ws.data.first);
                    else ws.data.first = undefined;
                } else if (ws.data.resume) {
                    const r = resumePosition(ws.data.resume);
                    const result = r && engine.resumeWindow(c, r.id, r.epoch, r.seq);
                    if (result) out.send(JSON.stringify({ id: 0, result } satisfies ServerMessage, wireReplacer));
                    else ws.data.resume = undefined;
                }
            },
            message(ws: ServerWebSocket<Conn>, raw) {
                if (ws.data.first !== undefined) {
                    const again = ws.data.first === raw;
                    ws.data.first = undefined;
                    if (again) return;
                }
                return answer(ws, raw);
            },
            drain(ws: ServerWebSocket<Conn>) {
                ws.data.out?.drain();
            },
            close(ws: ServerWebSocket<Conn>) {
                sockets.delete(ws);
                if (ws.data.desktop) {
                    if (ws.data.desktop.host) detachDesktopHost(ws.data.desktop.host);
                    return;
                }
                // A connection can disappear while a key/button is down. Release only its held inputs.
                for (const held of ws.data.held.values()) void engine.handle(ws.data.client, "browser.input", held).catch(() => undefined);
                ws.data.held.clear();
                engine.dropClient(ws.data.client);
            },
        },
    });
    port = server.port ?? 0;
    const shownHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
    const url = `http://${shownHost}:${port}`;
    log(`listening on ${url}`);

    /** Closes what a machine (or a phone) has open here. */
    const dropMachine = (id: string, client?: string) => {
        let n = 0;
        for (const ws of [...sockets]) {
            if (ws.data.machine !== id || (client !== undefined && ws.data.signedInBy !== client)) continue;
            ws.close(4001, "Signed out");
            n++;
        }
        return n;
    };
    if (o.phones) {
        const [{ PhoneLink }, { machineName }] = await Promise.all([import("../link/link"), import("../link/name")]);
        const name = process.env.CAVVY_SIMULATOR_SMOKE === "1" ? async () => process.env.CAVVY_SIMULATOR_EMPTY === "yes" ? "Cabin" : "Demo" : machineName();
        phones = new PhoneLink({
            port: () => process.env.CAVVY_SIMULATOR_SMOKE === "1" ? Number(process.env.CAVVY_SIMULATOR_PROXY) || port : port,
            ...(host === "0.0.0.0" || host === "::" ? {} : { address: host }),
            name,
            introduce: (p) => engine.introducePhone(p),
            dropped: (id) => void dropMachine(id),
            changed: () => phones && engine.broadcast({ type: "phones.changed", state: phones.state() }),
            log,
        }, o.phones === true ? {} : o.phones);
        engine.phones = phones;
        // Not waited for: a machine with no network still starts.
        void phones.start();
    }

    return {
        engine,
        url,
        port,
        token,
        loginUrl() {
            const code = randomBytes(18).toString("base64url");
            codes.set(code, Date.now() + CODE_TTL_MS);
            return `${url}/#code=${code}`;
        },
        dropMachine,
        machines() {
            const out = new Map<string, number>();
            for (const ws of sockets) if (ws.data.machine !== undefined) out.set(ws.data.machine, (out.get(ws.data.machine) ?? 0) + 1);
            return out;
        },
        async stop() {
            await phones?.stop().catch(() => undefined);
            await engine.stop();
            server.stop(true);
        },
    };
}
