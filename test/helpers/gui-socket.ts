// A controllable transport boundary; requests still go through the real Rpc.
import type { Method } from "../../src/server/protocol";
import { answers } from "../../gui/src/lib/server-answer";

export class Socket {
    static OPEN = 1;
    static instances: Socket[] = [];
    readyState = 0;
    sent: { id: number; method: string }[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { code: number }) => void;
    constructor() {
        Socket.instances.push(this);
    }

    open() {
        this.readyState = 1;
        this.onopen?.();
    }

    send(raw: string) {
        this.sent.push(JSON.parse(raw));
    }

    message(msg: unknown) {
        this.onmessage?.({ data: JSON.stringify(msg) });
    }

    close() {
        this.readyState = 3;
        this.onclose?.({ code: 1006 });
    }
}

/** What a call is answered with when a test doesn't mind: nothing in it, of the kind it's answered with. */
export function blankAnswer(method: string): unknown {
    return [null, [], {}, { status: "idle", tabs: [], devices: [] }, { phones: [], machines: [], asks: [] }].find((a) => answers(method as Method, a));
}
