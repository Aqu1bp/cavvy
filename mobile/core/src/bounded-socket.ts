// Stands in for src/servers/bounded-socket.ts when the core is bundled: the same socket over the phone's own, whose
// size limit Swift keeps (mobile/app/App/Core.swift).

import { listSocket } from "../../../src/server/socket-wire";
import type { BoundedSocket, Closed, openBoundedSocket as Open } from "../../../src/servers/bounded-socket";
export type { BoundedSocket, Closed };

export const openBoundedSocket: typeof Open = (o) => {
    let bytesIn = 0;
    let over = false;
    // Asked in the address too: the answer comes with the connection, a round trip sooner. A Cavvy that doesn't read it
    // there answers it once it's sent, and one that does passes over that.
    const ws: WebSocket & { waiting?: () => boolean } = new WebSocket(listSocket(o.port, o.path, o.first), o.protocols);
    ws.waiting = o.waiting;
    const end = (why: Closed) => {
        if (over) return;
        over = true;
        o.onClose(why);
    };
    let opened = false;
    ws.onopen = () => {
        opened = true;
        o.onOpen();
    };
    ws.onmessage = (m) => {
        const text = String(m.data);
        bytesIn += text.length;
        if (text.length > o.maxMessage) {
            ws.close();
            return end("too-much");
        }
        o.onMessage(text);
    };
    ws.onclose = () => end(opened ? "closed" : "failed");
    return {
        send: (t) => ws.readyState === WebSocket.OPEN && ws.send(t),
        close: () => {
            ws.close();
            queueMicrotask(() => end("closed"));
        },
        get open() {
            return ws.readyState === WebSocket.OPEN;
        },
        get bytesIn() {
            return bytesIn;
        },
    };
};
