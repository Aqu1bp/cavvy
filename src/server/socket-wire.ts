// The server's WebSockets, also at the local end of a tunnel. The token
// and the window key go in the upgrade, never in the address.
export const SUBPROTOCOL = "cavvy.v1";
export const RPC_PATH = "/ws";
export const HOST_PATH = "/browser-host";
export const STREAM_PATH = "/browser-stream";
const AUTH = "auth.";
const WINDOW = "window.";

export interface SocketAddress {
    port: number;
    token: string;
}

export interface Credentials {
    url: string;
    token: string;
}

export function loopbackSocket(port: number, path: string = RPC_PATH): string {
    return `ws://127.0.0.1:${port}${path}`;
}

export function localCredentials({ port, token }: SocketAddress, answers = false): Credentials {
    return { url: loopbackSocket(port) + (answers ? "?answers" : ""), token };
}

export function socketProtocols(token: string, window?: string): string[] {
    const protocols = [SUBPROTOCOL, AUTH + token];
    if (window) protocols.push(WINDOW + window);
    return protocols;
}

export function validWindowKey(key: string): boolean {
    return /^[0-9a-f]{32}$/.test(key);
}

/** Read the first of each kind, including an empty field. The server checks each value before use. */
export function socketOffer(header: string | null) {
    const protocols = (header ?? "").split(",").map((s) => s.trim());
    return {
        compatible: protocols.includes(SUBPROTOCOL),
        auth: protocols.find((p) => p.startsWith(AUTH))?.slice(AUTH.length) ?? "",
        window: protocols.find((p) => p.startsWith(WINDOW))?.slice(WINDOW.length),
        resume: protocols.find((p) => p.startsWith("resume.")),
    };
}

/** Only the machine list, a read, may be requested alongside the upgrade. */
export function isListAsk(text: string): boolean {
    try {
        return (JSON.parse(text) as { method?: unknown }).method === "sessions.lists";
    } catch {
        return false;
    }
}

export function listSocket(port: number, path: string, first?: string): string {
    return loopbackSocket(port, listPath(path, first));
}

export function listPath(path: string, first?: string): string {
    return first && isListAsk(first) ? path + "?first=" + encodeURIComponent(first) : path;
}
