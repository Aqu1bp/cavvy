// The desktop app's own browser. In the Electron app the Browser pane is a real Chromium view in the window, and the
// agent drives those same tabs: the app connects to the server (/browser-host, with the server's token) and speaks the
// DevTools protocol for them. The pool of each project opens a channel on that connection where it would otherwise
// start a headless Chrome, and drives it with the same CdpClient; the app answers the few browser-wide commands the
// pool uses (making, closing and fronting tabs) itself, and passes each tab's commands to that tab's debugger.
//
// Wire: every message is JSON with the channel it's on. Server → app: { channel, open: { profile } } to open one,
// { channel, data } with a DevTools message, { channel, close: true }. App → server: { channel, data } with a
// DevTools answer or event, { channel, closed: true } when the app has dropped it (its window closed, say).

import { CdpClient, type CdpTransport } from "./cdp";
import type { ChromeProcess } from "./chrome";

export interface HostSocket {
    send(text: string): void;
    close(code?: number, reason?: string): void;
}

class Channel implements CdpTransport {
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ended = false;
    private endFns: (() => void)[] = [];

    constructor(
        readonly id: string,
        private host: DesktopHost,
    ) {}

    send(text: string) {
        if (this.ended) throw new Error("The desktop app's browser is closed");
        this.host.write({ channel: this.id, data: text });
    }

    close() {
        if (this.ended) return;
        this.host.write({ channel: this.id, close: true });
        this.end();
    }

    onEnd(fn: () => void) {
        if (this.ended) fn();
        else this.endFns.push(fn);
    }

    end() {
        if (this.ended) return;
        this.ended = true;
        this.host.channels.delete(this.id);
        this.onclose?.();
        for (const fn of this.endFns.splice(0)) fn();
    }
}

export interface OpenChannelOptions {
    /** SOCKS5 proxy on 127.0.0.1 for a lent server browser (set on the Electron session before any load). */
    proxy?: string;
    /** Block file: URLs in the Electron session (lent server browsers must never read Mac files). */
    noFiles?: boolean;
}

export interface HostedChromeProcess extends ChromeProcess {
    /** Updates the channel's proxy if its local SOCKS port changed after a reconnect. */
    setProxy?(proxy: string): void;
}

export class DesktopHost {
    readonly channels = new Map<string, Channel>();

    constructor(private socket: HostSocket) {}

    write(msg: unknown) {
        this.socket.send(JSON.stringify(msg));
    }

    /** A browser for one project (or server): `profile` names its cookies and storage, kept between runs. */
    open(profile: string, opts?: OpenChannelOptions): HostedChromeProcess {
        const channel = new Channel(crypto.randomUUID(), this);
        this.channels.set(channel.id, channel);
        this.write({ channel: channel.id, open: { profile, ...(opts?.proxy ? { proxy: opts.proxy } : {}), ...(opts?.noFiles ? { noFiles: true } : {}) } });
        const exited = new Promise<void>((resolve) => channel.onEnd(resolve));
        return {
            // Not a process of ours: nothing signals it. It ends with its channel.
            pid: 0,
            cdp: CdpClient.over(channel),
            profile,
            exitCode: null,
            exited,
            stop: async () => channel.close(),
            setProxy: (proxy: string) => {
                if (!channel.ended) this.write({ channel: channel.id, proxy });
            },
        };
    }

    receive(raw: string) {
        let msg: { channel?: unknown; data?: unknown; closed?: unknown };
        try {
            msg = JSON.parse(raw);
        } catch {
            return;
        }
        const channel = typeof msg.channel === "string" ? this.channels.get(msg.channel) : undefined;
        if (!channel) return;
        if (msg.closed === true) channel.end();
        else if (typeof msg.data === "string") channel.onmessage?.({ data: msg.data });
    }

    /** The app went away: every browser on it is gone. */
    gone() {
        for (const channel of [...this.channels.values()]) channel.end();
    }
}

let current: DesktopHost | undefined;
const hostListeners = new Set<() => void>();

/** The desktop app's browser, while the app is connected. */
export function desktopHost(): DesktopHost | undefined {
    return current;
}

/** Called when the desktop app's browser host attaches or detaches. Returns how to unsubscribe. */
export function onDesktopHostChange(fn: () => void): () => void {
    hostListeners.add(fn);
    return () => hostListeners.delete(fn);
}

function notifyHostChange() {
    for (const fn of [...hostListeners]) {
        try {
            fn();
        } catch {
            // ignore
        }
    }
}

/** The app connected: it hosts the browsers from now on (a newer connection replaces an older one). */
export function attachDesktopHost(socket: HostSocket): DesktopHost {
    const previous = current;
    current = new DesktopHost(socket);
    previous?.gone();
    notifyHostChange();
    return current;
}

export function detachDesktopHost(host: DesktopHost) {
    host.gone();
    if (current === host) {
        current = undefined;
        notifyHostChange();
    }
}
