// A session on a server that uses this computer's Simulator: in a window that's on that server, the Simulator pane
// of that session shows it, and what this computer asks before it does something for that session shows in the
// session's own chat. Both are this computer's own Cavvy's (src/server/engine.ts, offers.session): the pane's
// pictures and the user's answers go to it directly, never through the server.
//
// Part of the servers code (loaded with components/Servers.tsx): it puts itself where the window asks for a
// session's simulator (state/simulator.ts) and answers what's asked (state/actions.ts).

import { createEffect, createRoot, on } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { BrowserState, LentSession, SessionSummary, SimulatorState } from "@shared/protocol";
import { lentBrowserStream, lentStream } from "./lent-stream";
import { home } from "./machines";
import { electron, machine } from "./platform";
import type { Rpc } from "./rpc";
import { far } from "../state/actions";
import { app, awayMachine, rpc, rpcFor } from "../state/app";
import { others, upsertSession } from "../state/sessions";
import { adoptBrowserState, br, loadBrowserState } from "../state/browser";
import { adoptSimulatorState, loadSimulatorState, sim } from "../state/simulator";

/** A live change to a session's browser, as the window's own server says one (state/browser.ts), before wireBrowser routes those. */
const liveState = br.onServerState;
/** What this computer has for each session of a server, by the session's id there. */
const [lent, setLent] = createStore<Record<string, LentSession | undefined>>({});
/** How many tabs the server's own Chrome has open for each server session (0: pages run on this Mac when lent). */
const [serverTabs, setServerTabs] = createStore<Record<string, number | undefined>>({});
/** The session there that each session here lends to. */
const sessionOf = new Map<string, string>();
/** The server's sessions have simulators of their own (it's a Mac): this computer's aren't shown for them. */
let ownSimulators = false;

/** The server name a session lives on, or undefined if the session lives on this Mac. */
const serverOf = (session: string): string | undefined => {
    const away = awayMachine(session);
    return away === "" ? undefined : (away ?? machine);
};

/** Whether this session's browser currently runs on this Mac (desktop app, lent browser offered or open, and no tabs in the server's Chrome). */
function isLentBrowser(session: string): boolean {
    if (!electron || !serverOf(session)) return false;
    if ((serverTabs[session] ?? 0) > 0) return false;
    const l = lent[session];
    return Boolean(l && (l.browserOffered || (l.browserState?.tabs.length ?? 0) > 0));
}

function took(session: string, l: LentSession) {
    const before = lent[session]?.id;
    if (before && before !== l.id) sessionOf.delete(before);
    if (l.id) sessionOf.set(l.id, session);
    setLent(session, reconcile(l));
}

/** What this computer (`h`) has for `session`, on server `name` (the window's, in a window on a server). */
function ask(h: Rpc, session: string, open: boolean | "simulator" | "browser" = false, name = machine!): Promise<LentSession> {
    const title = app.sessions.find((s) => s.id === session)?.title;
    return h.call("offers.session", { name, sessionId: session, ...(title ? { title } : {}), ...(open ? { open } : {}) }).then((l) => {
        took(session, l);
        return l;
    });
}

const IDLE_BROWSER: BrowserState = { status: "idle", tabs: [] };
const lentBrowserState = (h: Rpc, l: LentSession): Promise<BrowserState> | BrowserState =>
    l.id ? h.call("browser.state", { id: l.id }) : (l.browserState ?? IDLE_BROWSER);

/** Installs browser lending hooks against this Mac's Cavvy (`macRpc`). Works in both window kinds. */
function wireBrowser(macRpc: Rpc) {
    br.native = (id) => (electron !== undefined ? (!serverOf(id) || isLentBrowser(id)) : false);
    br.state = async (id) => {
        const srv = serverOf(id);
        if (!srv) return rpcFor(id).call("browser.state", { id });
        const [theirs, l] = await Promise.all([
            rpcFor(id).call("browser.state", { id }),
            electron ? ask(macRpc, id, false, srv).catch(() => undefined) : Promise.resolve(undefined),
        ]);
        setServerTabs(id, theirs.tabs.length);
        if (theirs.tabs.length > 0) return theirs;
        if (electron && l && (l.browserOffered || (l.browserState?.tabs.length ?? 0) > 0)) return lentBrowserState(macRpc, l);
        return theirs;
    };
    br.stream = (session) => {
        const id = session();
        const srv = serverOf(id);
        if (!srv || !electron) return rpcFor(id).browserStream();
        return lentBrowserStream(rpcFor(id).browserStream(), macRpc, {
            session,
            native: () => isLentBrowser(session()),
            guest: () => lent[session()]?.id,
            open: async (at) => (await ask(macRpc, at, "browser", serverOf(at)!)).id,
            none: (at, st) => adoptBrowserState(at, st),
            known: (at) => (lent[at] ? undefined : ask(macRpc, at, false, serverOf(at)!).then(() => undefined, () => undefined)),
        });
    };
    br.onServerState = (id, state) => {
        // In a window on This Mac, `rpc` IS `macRpc`, so guest browser.state events also arrive here.
        const guestFor = sessionOf.get(id);
        if (guestFor) {
            if (isLentBrowser(guestFor)) liveState(guestFor, state);
            return;
        }
        const srv = serverOf(id);
        if (!srv) return liveState(id, state);
        setServerTabs(id, state.tabs.length);
        // Never let the server's empty state clobber live tabs running on this Mac.
        if (state.tabs.length > 0 || !isLentBrowser(id)) liveState(id, state);
    };
    br.canMove = (id) => Boolean(electron && serverOf(id) && (serverTabs[id] ?? 0) > 0 && lent[id]?.browserOffered);
    br.move = async (id) => {
        const srv = serverOf(id);
        if (!srv) return;
        const serverRpc = rpcFor(id);
        const theirs = await serverRpc.call("browser.state", { id });
        if (!theirs.tabs.length) return;
        const urls = theirs.tabs.map((t) => t.url);
        const active = Math.max(0, theirs.tabs.findIndex((t) => t.id === theirs.active));
        const title = app.sessions.find((s) => s.id === id)?.title;
        const moved = await macRpc.call("offers.moveBrowser", { name: srv, sessionId: id, ...(title ? { title } : {}), urls, active });
        for (const t of [...theirs.tabs].reverse()) {
            await serverRpc.call("browser.command", { id, command: "close_tab", tab: t.id }).catch(() => undefined);
        }
        // What's left there is asked, not assumed: a tab that wouldn't close keeps the session's pages on the server.
        const left = await serverRpc.call("browser.state", { id });
        setServerTabs(id, left.tabs.length);
        if (left.tabs.length) return adoptBrowserState(id, left);
        took(id, { ...(lent[id] ?? { offered: false, asks: [] }), browserOffered: true, id: moved.id, browserState: moved.state });
        adoptBrowserState(id, moved.state);
    };
}

/** Where the session's simulator stands: the server's own if it has any, else this computer's for that session. */
async function state(h: Rpc, session: string): Promise<SimulatorState> {
    const own = await rpc.call("simulator.state", { id: session });
    // Another machine's session opened in this window (this computer's, say): its own machine answered. Nothing to lend
    // it, and what that machine has says nothing of the server this window is on.
    if (awayMachine(session) !== undefined) return own;
    if (own.status !== "unavailable") {
        ownSimulators = true;
        return own;
    }
    return lentState(h, await ask(h, session), own);
}

const NONE: SimulatorState = { status: "unavailable", devices: [] };
/** The simulator of a session as this computer has it: its own session's for it, else what could be started. */
const lentState = (h: Rpc, l: LentSession, none = NONE): Promise<SimulatorState> | SimulatorState => (!l.offered ? none : l.id ? h.call("simulator.state", { id: l.id }) : (l.state ?? none));

if (home && machine) {
    const h = home;
    wireBrowser(h);
    sim.state = (id) => state(h, id);
    sim.stream = (session) =>
        // Another machine's session opened in this window: its own machine's simulator, over its connection.
        awayMachine(session()) !== undefined
            ? rpcFor(session()).browserStream()
            : ownSimulators
            ? rpc.browserStream()
            : lentStream(h.browserStream(), { session, guest: () => lent[session()]?.id, open: async (at) => (await ask(h, at, true)).id, outlook: async (at) => lentState(h, await ask(h, at)), none: adoptSimulatorState });
    far.rpc = (id) => (sessionOf.has(id) ? h : undefined);
    far.asks = (session) => {
        const l = lent[session];
        return l?.id && l.asks.length ? { id: l.id, items: l.asks } : undefined;
    };
    // A session this computer asks something for waits for the user, though the server it's on doesn't know it: its
    // row says so, over what the server last said of it (kept, for when the asking is over).
    const said = new Map<string, SessionSummary>();
    others.shown = (s) => {
        if (lent[s.id]) said.set(s.id, s);
        return lent[s.id]?.asks.length && s.status !== "waiting" ? { ...s, status: "waiting", waitingKind: "permission" } : s;
    };
    /** Its row in the list, as it stands now. One that's no longer listed (deleted meanwhile) isn't put back. */
    const row = (session: string) => {
        const listed = app.sessions.find((x) => x.id === session) ?? app.archived.find((x) => x.id === session);
        if (!listed) return void said.delete(session);
        upsertSession(others.shown!(said.get(session) ?? listed));
    };
    h.onEvent((e) => {
        if (e.type === "offers.session" && (e.name === machine || awayMachine(e.sessionId) === e.name)) {
            // Read before the new one is taken in: the store's object is the same one after.
            const hadId = lent[e.sessionId]?.id;
            const asked = Boolean(lent[e.sessionId]?.asks.length);
            took(e.sessionId, e.lent);
            if (asked !== Boolean(e.lent.asks.length)) row(e.sessionId);
            // The session's simulator came to be (its agent used it), or is no more: the pane and its tab follow.
            if (e.lent.id !== hadId) void (e.lent.id ? Promise.resolve(e.lent) : ask(h, e.sessionId, false, e.name)).then((l) => lentState(h, l)).then((s) => adoptSimulatorState(e.sessionId, s), () => undefined);
            // Same for its browser on this Mac.
            if (isLentBrowser(e.sessionId) && (e.lent.browserState || e.lent.id !== hadId)) {
                if (e.lent.browserState) liveState(e.sessionId, e.lent.browserState);
                else void Promise.resolve(lentBrowserState(h, e.lent)).then((s) => liveState(e.sessionId, s), () => undefined);
            }
        } else if (e.type === "simulator.state") {
            const session = sessionOf.get(e.sessionId);
            if (session) adoptSimulatorState(session, e.state);
        } else if (e.type === "browser.state") {
            const session = sessionOf.get(e.sessionId);
            if (session && isLentBrowser(session)) liveState(session, e.state);
        }
    });
    // What the session on screen waits for here is asked for when it's opened, and again when this computer's Cavvy
    // comes back: an ask made while the window was away is still there to answer.
    const again = () => {
        const id = app.activeId;
        if (!id || h.state !== "open" || ownSimulators) return;
        void ask(h, id).then(() => row(id), () => undefined);
    };
    /** Every session of this server that this computer asks something for now: their rows say so, whichever is open. */
    const asking = () =>
        void h.call("offers.asking", { name: machine! }).then((list) => {
            const asking = new Set(list.map((a) => a.sessionId));
            // Answered, or given up, while this window wasn't listening: those rows no longer wait.
            for (const session of Object.keys(lent)) {
                if (asking.has(session) || !lent[session]?.asks.length) continue;
                setLent(session, "asks", []);
                row(session);
            }
            for (const a of list) {
                took(a.sessionId, a.lent);
                row(a.sessionId);
            }
        }, () => undefined);
    createRoot(() => createEffect(on(() => app.activeId, again)));
    // And the session on screen's simulator and browser, as this computer has them now.
    h.onState((s) => s === "open" && (again(), asking(), app.activeId && (void loadSimulatorState(app.activeId).catch(() => undefined), void loadBrowserState(app.activeId).catch(() => undefined))));
    if (h.state === "open") asking();
}

// A window on this computer: a server's session opened here (state/app.ts awayMachine) that uses this computer's
// Simulator or browser is shown from this computer's own Cavvy, over the window's own connection, as above with
// the two the other way round. Loaded when such a session is shown (RightPanel).
if (!machine) {
    wireBrowser(rpc);
    const here = { state: sim.state, stream: sim.stream };
    /** Those of the window's sessions whose server has simulators of its own (it's a Mac). */
    const own = new Set<string>();
    const askHere = (session: string, open: boolean | "simulator" | "browser" = false) => ask(rpc, session, open, awayMachine(session)!);
    sim.state = async (id) => {
        if (awayMachine(id) === undefined) return here.state(id);
        const theirs = await rpcFor(id).call("simulator.state", { id });
        if (theirs.status !== "unavailable") {
            own.add(id);
            return theirs;
        }
        own.delete(id);
        return lentState(rpc, await askHere(id), theirs);
    };
    sim.stream = (session) => {
        const id = session();
        if (awayMachine(id) === undefined) return here.stream(session);
        if (own.has(id)) return rpcFor(id).browserStream();
        return lentStream(rpc.browserStream(), { session, guest: () => lent[session()]?.id, open: async (at) => (await askHere(at, true)).id, outlook: async (at) => lentState(rpc, await askHere(at)), none: adoptSimulatorState });
    };
    rpc.onEvent((e) => {
        if (e.type === "offers.session" && awayMachine(e.sessionId) === e.name) {
            const hadId = lent[e.sessionId]?.id;
            took(e.sessionId, e.lent);
            // The session's simulator came to be (its agent used it), or is no more: the pane and its tab follow.
            if (e.lent.id !== hadId) void (e.lent.id ? Promise.resolve(e.lent) : askHere(e.sessionId)).then((l) => lentState(rpc, l)).then((st) => adoptSimulatorState(e.sessionId, st), () => undefined);
            if (isLentBrowser(e.sessionId) && (e.lent.browserState || e.lent.id !== hadId)) {
                if (e.lent.browserState) liveState(e.sessionId, e.lent.browserState);
                else void Promise.resolve(lentBrowserState(rpc, e.lent)).then((st) => liveState(e.sessionId, st), () => undefined);
            }
        } else if (e.type === "simulator.state") {
            const session = sessionOf.get(e.sessionId);
            if (session) adoptSimulatorState(session, e.state);
        }
    });
    // This computer's Cavvy came back (it may be another one, with none of what it had): the session on screen is asked
    // about again, so its pane goes on with what this one has, and this window hears of it.
    rpc.onState((st) => {
        const id = app.activeId;
        if (st !== "open" || !id || awayMachine(id) === undefined) return;
        if (!own.has(id)) void askHere(id).then((l) => lentState(rpc, l)).then((state) => adoptSimulatorState(id, state), () => undefined);
        void loadBrowserState(id).catch(() => undefined);
    });
}
