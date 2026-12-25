// The server's WebSockets: the windows' RPC and events, the browser stream, and the desktop app's browser.

import type { ServerWebSocket } from "bun";
import { RpcError, type Engine, type EngineClient } from "./engine";
import { parseInput } from "../browser/interact";
import { attachDesktopHost, detachDesktopHost, type DesktopHost } from "../browser/host";
import type { BrowserInput, ClientMessage, Method, ServerEvent, ServerMessage } from "./protocol";
import { noRoom } from "../util/files";
import { errorProblem } from "../util/problems";
import { redact } from "../util/redact";
import type { Admitted } from "./access";
import { encodeBrowserFrame, encodeSimulatorFrame } from "./browser-wire";
import { wireReplacer } from "./timeline";
import { orderedSender, streamCoalescer, type OrderedSender } from "./ws-send";

/**
 * How long a window on another machine's streamed text is held to go with what follows, and how much of it goes as soon
 * as it's there (ws-send.ts streamCoalescer). Over an ssh tunnel a message costs about 62 bytes whatever it holds (its
 * frame, the ssh packet, the TCP acknowledgement back), and the text about 0.64 a character compressed (a Mac, through
 * a VPS's tunnel): 1.2 bytes a character at 600 characters a second needs a message about every 190 ms. The window
 * shows a stream that comes in bursts at an even pace, as far behind as they're apart (lib/reveal.ts MAX_LAG_MS 300).
 */
const STREAM_HOLD_MS = 250;
const STREAM_HOLD_CHARS = 2000;

export interface Conn {
    browser: boolean;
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

/** What a connection let in at `path` starts with. */
export function connection(path: string, a: Admitted): Conn {
    return {
        browser: path === "/browser-stream",
        machine: a.who?.machine,
        signedInBy: a.who?.client,
        held: new Map(),
        client: { subs: new Set(), send: () => {}, window: a.window, ...(a.who && !a.phone ? { signedInAs: a.who.machine } : {}), ...(a.remote ? { far: true } : {}) },
        ...(path === "/browser-host" ? { desktop: {} } : {}),
        // A window on another machine: its messages compressed. A reply streamed at a model's pace was 5.1 bytes a
        // character as message text, 0.78 on the wire (measured; test/ws-compress.test.ts). This machine's own windows
        // aren't: no link to save.
        ...(a.remote ? { compress: true } : {}),
    };
}

export class Sockets {
    private readonly open = new Set<ServerWebSocket<Conn>>();

    constructor(
        private readonly engine: Pick<Engine, "clients" | "handle" | "dropClient">,
        private readonly log: (msg: string) => void,
        private readonly problem: ((p: ReturnType<typeof errorProblem>) => void) | undefined,
    ) {}

    opened(ws: ServerWebSocket<Conn>) {
        this.open.add(ws);
        const out = (ws.data.out = orderedSender(ws, undefined, ws.data.compress));
        if (ws.data.desktop) {
            ws.data.desktop.host = attachDesktopHost({ send: (t) => out.send(t), close: (code, reason) => ws.close(code, reason) });
            this.log("the desktop app's browser connected");
            return;
        }
        const c = ws.data.client;
        const sendNow = (ev: ServerEvent) => sendEvent(ws, out, ev);
        if (ws.data.compress) {
            const held = streamCoalescer((ev) => sendNow(ev as ServerEvent), STREAM_HOLD_MS, STREAM_HOLD_CHARS);
            ws.data.flushHeld = held.flush;
            c.send = (ev) => held.send(ev);
        } else c.send = sendNow;
        this.engine.clients.add(c);
    }

    async received(ws: ServerWebSocket<Conn>, raw: string | Buffer) {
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
        if (typeof msg?.method !== "string") return;
        if (ws.data.browser && !msg.method.startsWith("browser.") && !msg.method.startsWith("simulator.")) {
            ws.close(1008, "Browser methods only");
            return;
        }
        // High-rate inputs and acknowledgements don't need a response or pending-RPC bookkeeping.
        const notification = ws.data.browser && msg.id === undefined && (msg.method === "browser.input" || msg.method === "browser.ack" || msg.method === "simulator.input" || msg.method === "simulator.ack");
        if (!notification && typeof msg.id !== "number") return;
        if (ws.data.browser && msg.method === "browser.input") noteHeld(ws.data.held, msg.params);
        const reply = await this.answer(ws.data.client, msg);
        if (!notification && ws.readyState === 1) {
            ws.data.flushHeld?.();
            ws.data.out!.send(JSON.stringify(reply, wireReplacer));
        }
    }

    private async answer(client: EngineClient, msg: ClientMessage): Promise<ServerMessage> {
        try {
            const result = await this.engine.handle(client, msg.method as Method, msg.params);
            return { id: msg.id, result: result ?? null };
        } catch (e) {
            const err = e as Error;
            // Not something it meant to say to the window: a fault of its own.
            if (!(e instanceof RpcError)) {
                this.log(`error in ${msg.method}: ${redact(err?.stack ?? String(e))}`);
                this.problem?.(errorProblem(e, msg.method));
            }
            const full = noRoom(e);
            const message = full ? `${full[0]!.toUpperCase()}${full.slice(1)}. Free some space, then try again.` : redact(err?.message ?? String(e));
            return { id: msg.id, error: { message, code: e instanceof RpcError ? e.code : undefined, folder: e instanceof RpcError ? e.folder : undefined } };
        }
    }

    closed(ws: ServerWebSocket<Conn>) {
        this.open.delete(ws);
        if (ws.data.desktop) {
            if (ws.data.desktop.host) detachDesktopHost(ws.data.desktop.host);
            return;
        }
        // A connection can disappear while a key/button is down. Release only its held inputs.
        for (const held of ws.data.held.values()) void this.engine.handle(ws.data.client, "browser.input", held).catch(() => undefined);
        ws.data.held.clear();
        this.engine.dropClient(ws.data.client);
    }

    /** Closes what a machine (or a phone) has open here: all of it, or what one of its clients signed in. */
    dropMachine(id: string, client?: string): number {
        let n = 0;
        for (const ws of [...this.open]) {
            if (ws.data.machine !== id || (client !== undefined && ws.data.signedInBy !== client)) continue;
            ws.close(4001, "Signed out");
            n++;
        }
        return n;
    }

    /** Connections open now, by machine. */
    machines(): Map<string, number> {
        const out = new Map<string, number>();
        for (const ws of this.open) if (ws.data.machine !== undefined) out.set(ws.data.machine, (out.get(ws.data.machine) ?? 0) + 1);
        return out;
    }
}

function sendEvent(ws: ServerWebSocket<Conn>, out: OrderedSender, ev: ServerEvent) {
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
}

/** Keeps which keys and buttons a browser viewer holds down, with the event that lets each go. */
function noteHeld(heldInputs: Conn["held"], params: unknown) {
    const p = params as { id?: unknown; tab?: unknown; input?: unknown };
    const input = parseInput(p?.input);
    if (typeof p?.id === "string" && input && (input.kind === "key" || input.kind === "mouse")) {
        const tab = typeof p.tab === "number" ? p.tab : undefined;
        const key = `${p.id}:${tab}:${input.kind}:${input.kind === "key" ? input.code || input.key : input.button}`;
        if (input.type === "up") heldInputs.delete(key);
        else if (input.type === "down" && heldInputs.size < 128) heldInputs.set(key, {
            id: p.id, tab, input: { ...input, type: "up", ...(input.kind === "mouse" ? { buttons: 0 } : { modifiers: 0 }) },
        });
    }
}
