// Who may talk to the server (server.ts says why it matters): the Host and Origin of a request, the token or sign-in
// its WebSocket carries, and the one-time code a page trades for the token.

import { randomBytes, timingSafeEqual } from "crypto";
import type { PhoneLink } from "../link/link";
import { securityHeaders } from "./static-files";

export interface SignIns {
    /** A pairing code's sign-in, once: the token its machine connects with from then on. */
    redeem(code: string): string | undefined;
    /** Who a token signs in, while it's good: the machine, and which of its connections made the sign-in. */
    check(token: string): { machine: string; client?: string } | undefined;
}

export interface AccessOptions {
    host: string;
    /** The port it listens on, once it does. */
    port(): number;
    token: string;
    /** Extra origins allowed to connect (a Vite dev server). */
    origins?: string[];
    signIns?: SignIns;
    phones(): PhoneLink | undefined;
    /** Says why a request is turned away (never logs tokens). */
    debug(msg: string): void;
}

/** A WebSocket let in. */
export interface Admitted {
    /** Who signed in: a machine through its tunnel, or a phone. None: this machine's own windows, by the token. */
    who?: { machine: string; client?: string };
    phone: boolean;
    /** The window's key. */
    window?: string;
    /** A window on another machine. */
    remote: boolean;
}

/** The desktop app's webview origins: Tauri's (macOS/Linux, Windows), and the Electron shell's (desktop-electron). */
const APP_ORIGINS = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "cavvy://app"];
export const SUBPROTOCOL = "cavvy.v1";
const CODE_TTL_MS = 120_000;
/** A loopback name with any port: what a tunnel's other end is called on the machine that made it. */
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/;

export class Access {
    /** One-time codes not used yet, with when each expires. */
    private readonly codes = new Map<string, number>();

    constructor(private readonly o: AccessOptions) {}

    /** A one-time code for a browser's link. */
    code(): string {
        const code = randomBytes(18).toString("base64url");
        this.codes.set(code, Date.now() + CODE_TTL_MS);
        return code;
    }

    /**
     * The phone a request comes from. A phone's connection comes in through this machine's own loopback (src/link),
     * naming the port it has on the phone. Only one with a sign-in this server made for a phone is let past the name:
     * a page has none.
     */
    phone(req: Request, path: string): Admitted["who"] {
        const offered = path === "/ws" || path === "/browser-stream" ? /(?:^|[\s,])auth\.([0-9a-f]{64})(?=$|[\s,])/.exec(req.headers.get("sec-websocket-protocol") ?? "")?.[1] : undefined;
        return offered && req.headers.get("origin") === null ? this.o.phones()?.check(offered) : undefined;
    }

    /** Whether a request names this server (or comes from `phone`): its refusal otherwise. */
    refuseHost(req: Request, phone: Admitted["who"]): Response | undefined {
        const host = req.headers.get("host");
        if (this.hostOk(host) || (phone && LOOPBACK.test((host ?? "").toLowerCase()))) return undefined;
        this.o.debug(`refused host ${host}`);
        return new Response("Forbidden host", { status: 403 });
    }

    /** A WebSocket's request: let in, or its refusal. */
    admit(req: Request, path: string, phone: Admitted["who"]): Admitted | Response {
        const { signIns, debug, host } = this.o;
        const origin = req.headers.get("origin");
        // The desktop app's main process, never a page: a page always sends its origin.
        if (path === "/browser-host" && origin !== null) {
            debug(`refused browser host from origin ${origin}`);
            return new Response("Forbidden origin", { status: 403 });
        }
        // The desktop app's own pages are on the machine it runs on, not on one it reaches through a tunnel.
        if (path === "/browser-host" && signIns) return new Response("Not found", { status: 404 });
        if (!this.originOk(origin, req.headers.get("host"))) {
            debug(`refused WebSocket from origin ${origin}`);
            return new Response("Forbidden origin", { status: 403 });
        }
        const protocols = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim());
        const auth = protocols.find((p) => p.startsWith("auth."))?.slice(5) ?? "";
        const who = phone ?? signIns?.check(auth);
        if (!protocols.includes(SUBPROTOCOL) || (!phone && (signIns ? who === undefined : !sameSecret(auth, this.o.token)))) {
            debug(`refused WebSocket without the token (origin ${origin})`);
            return new Response("Unauthorized", { status: 401 });
        }
        // The window's key (kept by the window across reloads), which its terminals belong to. Never logged.
        const window = protocols.find((p) => p.startsWith("window."))?.slice(7);
        if (window !== undefined && !/^[0-9a-f]{32}$/.test(window)) {
            debug("refused WebSocket with a malformed window key");
            return new Response("Bad window key", { status: 400 });
        }
        debug(`WebSocket from ${origin ?? "no origin"}`);
        // Signed in through a tunnel, or reaching an address that isn't loopback.
        const remote = path === "/ws" && (who !== undefined || (host !== "127.0.0.1" && host !== "localhost" && req.headers.get("host")?.toLowerCase() === `${host}:${this.o.port()}`));
        return { who, phone: phone !== undefined, window, remote };
    }

    /** The page trades the link's one-time code for the token; a machine, its pairing code for a sign-in. */
    async exchange(req: Request): Promise<Response> {
        const { signIns } = this.o;
        if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
        const origin = req.headers.get("origin");
        // A machine's own Cavvy trades its code too, and it's no page: it sends no origin.
        if (signIns ? !this.originOk(origin, req.headers.get("host")) : !origin || !this.originOk(origin)) return new Response("Forbidden origin", { status: 403 });
        let code = "";
        try {
            code = String(((await req.json()) as { code?: unknown }).code ?? "");
        } catch {
            return new Response("Bad request", { status: 400 });
        }
        const token = signIns ? signIns.redeem(code) : this.redeem(code);
        if (token) return Response.json({ token }, { headers: { ...securityHeaders, "Cache-Control": "no-store" } });
        const error = signIns ? "This link has expired. Connect to the server again for a new one." : "This link has expired. Run cavvy gui again, or use the link it printed most recently.";
        return Response.json({ error }, { status: 401, headers: securityHeaders });
    }

    /** The token, for a code that hasn't been used or expired: once. */
    private redeem(code: string): string | undefined {
        const now = Date.now();
        for (const [c, exp] of this.codes) if (exp < now) this.codes.delete(c);
        const match = [...this.codes.keys()].find((c) => sameSecret(c, code));
        if (!match) return undefined;
        this.codes.delete(match);
        return this.o.token;
    }

    private hostOk(h: string | null): boolean {
        if (!h) return false;
        // A page that rebinds a DNS name to this address still sends its own name, which isn't one of these.
        if (this.o.signIns) return LOOPBACK.test(h.toLowerCase());
        const { host } = this.o;
        const port = this.o.port();
        const allowed = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
        if (host !== "127.0.0.1" && host !== "localhost") allowed.push(`${host}:${port}`);
        return allowed.includes(h.toLowerCase());
    }

    private originOk(origin: string | null, via?: string | null): boolean {
        if (origin === null) return true; // not a browser: the token decides
        // Through a tunnel, this server's own pages come from wherever the tunnel starts: the address the request names.
        if (this.o.signIns && via && LOOPBACK.test(via.toLowerCase()) && origin === `http://${via.toLowerCase()}`) return true;
        const { host } = this.o;
        const port = this.o.port();
        const own = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`];
        if (host !== "127.0.0.1" && host !== "localhost") own.push(`http://${host}:${port}`);
        return [...own, ...APP_ORIGINS, ...(this.o.origins ?? [])].includes(origin);
    }
}

function sameSecret(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}
