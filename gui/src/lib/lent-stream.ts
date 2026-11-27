// The Simulator pane's connection for a session on a server that uses this computer's Simulator (lib/lent.ts): a
// connection to this computer's Cavvy, which knows that session by the id of its own session for it. The pane goes
// on speaking of the session it shows; ids are changed on the way out and back.

import type { BrowserState, SimulatorState } from "@shared/protocol";
import type { BrStream } from "../state/browser";
import type { SimStream } from "../state/simulator";
import type { Rpc } from "./rpc";

export function lentStream(
    s: SimStream,
    o: {
        /** The session the pane shows (on the server). */
        session: () => string;
        /** This computer's session for it, once there is one. */
        guest: () => string | undefined;
        /** Has this computer make one (the user started or chose a device before the session's agent used the simulator); undefined: it lends none now. */
        open: (session: string) => Promise<string | undefined>;
        /** Where the session's simulator would stand, while this computer has none for it. */
        outlook: (session: string) => Promise<SimulatorState>;
        /** There's none to be had: what the pane shows instead. */
        none: (session: string, state: SimulatorState) => void;
    },
): SimStream {
    return {
        get state() {
            return s.state;
        },
        connect: () => s.connect(),
        close: () => s.close(),
        onState: (fn) => s.onState(fn),
        // The state comes over the window's own connection to this computer, as it does for a session here.
        onEvent: () => () => {},
        onSimulatorFrame: (fn) => s.onSimulatorFrame((f) => (f.sessionId === o.guest() ? fn({ ...f, sessionId: o.session() }) : undefined)),
        notify: (method, params) => {
            const id = o.guest();
            if (id) s.notify(method, { ...params, id } as never);
        },
        call: (async (method: string, params: object) => {
            const at = o.session();
            let id = o.guest();
            if (!id) {
                // Nothing is made on this computer for a session that's only looked at: the pane shows what could be
                // started, and there's one once the user starts or chooses a device (or the session's agent uses one).
                if (method === "simulator.watch") return o.outlook(at);
                if (method !== "simulator.command") return null;
                const none = (error: string): SimulatorState => {
                    const state: SimulatorState = { status: "unavailable", error, devices: [] };
                    o.none(at, state);
                    return state;
                };
                try {
                    id = await o.open(at);
                } catch (e) {
                    none((e as Error).message);
                    throw e;
                }
                if (!id) return none("This Mac's Simulator isn't available now.");
            }
            return (s.call as (m: string, p: object) => Promise<unknown>)(method, { ...params, id });
        }) as SimStream["call"],
    };
}

/**
 * The Browser pane's connection for a server session on this Mac: while its pages run on this Mac (`native()`),
 * commands go straight to this Mac's Cavvy for its guest session (opening one on the user's first command) and
 * no picture stream is opened to the server. When the session has pages in the server's Chrome (`!native()`),
 * calls and frames go to the server's own stream as usual.
 */
export function lentBrowserStream(
    server: BrStream,
    mac: Pick<Rpc, "state" | "onState" | "call">,
    o: {
        session: () => string;
        native: () => boolean;
        guest: () => string | undefined;
        open: (session: string) => Promise<string | undefined>;
        none: (session: string, state: BrowserState) => void;
        /** Settles once it's known whether this computer lends the session its browser. */
        known?: (session: string) => Promise<void> | undefined;
    },
): BrStream {
    let connectedServer = false;
    return {
        get state() {
            return o.native() ? mac.state : server.state;
        },
        connect: () => {
            if (o.native()) return Promise.resolve();
            connectedServer = true;
            return server.connect();
        },
        close: () => {
            if (connectedServer) {
                connectedServer = false;
                server.close();
            }
        },
        onState: (fn) => {
            const a = mac.onState((_s, n) => fn(o.native() ? mac.state : server.state, n));
            const b = server.onState((_s, n) => fn(o.native() ? mac.state : server.state, n));
            return () => (a(), b());
        },
        onEvent: (fn) => server.onEvent((e) => (!o.native() ? fn(e) : undefined)),
        onFrame: (fn) => server.onFrame((f) => (!o.native() ? fn(f) : undefined)),
        notify: (method, params) => {
            if (!o.native()) server.notify(method, params);
        },
        call: (async (method: string, params: object) => {
            if (method === "browser.unwatch") return connectedServer ? (server.call as (m: string, p: object) => Promise<unknown>)(method, params) : null;
            // An address typed before it's known where the session's pages go would open on the server, and they'd stay there.
            if (method === "browser.command") await o.known?.(o.session());
            if (!o.native()) {
                if (!connectedServer) {
                    connectedServer = true;
                    void server.connect();
                }
                return (server.call as (m: string, p: object) => Promise<unknown>)(method, params);
            }
            if (method === "browser.watch") return { status: "idle", tabs: [] };
            const at = o.session();
            let id = o.guest();
            if (!id) {
                if (method !== "browser.command") return null;
                try {
                    id = await o.open(at);
                } catch (e) {
                    o.none(at, { status: "unavailable", error: (e as Error).message, tabs: [] });
                    throw e;
                }
                if (!id) {
                    const state: BrowserState = { status: "unavailable", error: "This Mac's browser isn't available now.", tabs: [] };
                    o.none(at, state);
                    return state;
                }
            }
            return (mac.call as (m: string, p: object) => Promise<unknown>)(method, { ...params, id });
        }) as BrStream["call"],
    };
}
