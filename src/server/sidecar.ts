// Line protocol between the desktop app and its own `serve --handshake`
// process. The GUI gets the connection details only, over the app bridge.
import type { SocketAddress } from "./socket-wire";

type SidecarMessage =
    | ({ type: "ready"; version?: string; build?: string } & SocketAddress)
    | { type: "speech-active"; busy: boolean }
    | { type: "quit-for-update" };

export function sidecarLine(message: SidecarMessage): string {
    return JSON.stringify(message) + "\n";
}

export const QUIT = "quit\n";
export const CANCEL_RESTART = "restart-cancelled\n";
export const NETWORK_RETURNED = "network-returned\n";

// A pipe can split any line, including in the middle of a character. Only
// the newline commits a message. Each process gets a fresh reader.
function lines(receive: (line: string) => void) {
    const decoder = new TextDecoder();
    let pending = "";
    return (bytes: Uint8Array) => {
        pending += decoder.decode(bytes, { stream: true });
        let i: number;
        while ((i = pending.indexOf("\n")) >= 0) {
            const line = pending.slice(0, i).trim();
            pending = pending.slice(i + 1);
            receive(line);
        }
    };
}

export function readSidecarMessages(receive: (message: SidecarMessage) => void) {
    return lines((line) => {
        let message: Record<string, unknown> | null;
        try {
            message = JSON.parse(line);
        } catch {
            return; // Other output on stdout.
        }
        if (message?.type === "quit-for-update") receive({ type: "quit-for-update" });
        if (message?.type === "speech-active" && typeof message.busy === "boolean") receive({ type: "speech-active", busy: message.busy });
        if (message?.type !== "ready") return;
        const { port, token, version, build } = message;
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== "string" || !token.trim()) return;
        receive({
            type: "ready", port, token,
            version: typeof version === "string" ? version : undefined,
            build: typeof build === "string" ? build : undefined,
        });
    });
}

const SHARE = "share-speech ";
export const shareSpeech = (folder?: string) => SHARE + JSON.stringify(folder ?? null) + "\n";

/** True once asked to quit. Older apps may write any line to stop the server. */
export function readDesktopCommands(cancelRestart: () => void, networkReturned?: () => void, share?: (folder?: string) => void) {
    let quit = false;
    const read = lines((line) => {
        if (line + "\n" === CANCEL_RESTART) cancelRestart();
        else if (line + "\n" === NETWORK_RETURNED) networkReturned?.();
        else if (share && line.startsWith(SHARE) && !quit) {
            let folder: unknown;
            try { folder = JSON.parse(line.slice(SHARE.length)); } catch { /* Disable it. */ }
            share(typeof folder === "string" && folder.startsWith("/") ? folder : undefined);
        } else quit = true;
    });
    return (bytes: Uint8Array) => {
        read(bytes);
        return quit;
    };
}
