// What the window knows of each session's simulator: its device and whether it runs (kept current by the server's
// simulator.state events), and whether the agent used it while the Simulator pane wasn't in view.

import { batch, createSignal } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { SimulatorState } from "@shared/protocol";
import type { Rpc } from "../lib/rpc";
import { AGENT_ACTIVE_MS } from "../lib/simulator";
import { rpc } from "./app";
import { setPrefs } from "./prefs";
import { setInspectorPane, setReview } from "./ui";

const [states, setStates] = createStore<Record<string, SimulatorState | undefined>>({});
/** Sessions whose agent used the simulator while the pane wasn't showing, until it's looked at. */
const [unseen, setUnseen] = createStore<Record<string, boolean | undefined>>({});
const [shown, setShown] = createSignal<ReadonlySet<string>>(new Set());

export const simulatorState = (id: string): SimulatorState | undefined => states[id];
export const simulatorUnseen = (id: string): boolean => unseen[id] === true;
/** The session's Simulator pane is on screen. */
export const simulatorPaneShown = (id: string): boolean => shown().has(id);
/** Whether this Mac has simulators for the session to use (the tab shows only then). */
export const simulatorOffered = (id: string): boolean => {
    const s = states[id];
    return s !== undefined && s.status !== "unavailable";
};

/** The Simulator pane of this session is on screen (or no longer is). */
export function setSimulatorShown(id: string, on: boolean) {
    setShown((s) => {
        const next = new Set(s);
        if (on) next.add(id);
        else next.delete(id);
        return next;
    });
    if (on) setUnseen(id, undefined);
}

export function adoptSimulatorState(id: string, state: SimulatorState) {
    changed(id, state);
}

/** What the Simulator pane uses of its connection. */
export type SimStream = Pick<Rpc, "state" | "connect" | "close" | "onState" | "onEvent" | "onSimulatorFrame" | "notify" | "call">;

/**
 * Where a session's simulator is asked of: the window's own Cavvy. In a window on a server, the servers code puts
 * this computer's in its place (lib/lent.ts), before the window connects.
 */
export const sim = {
    state: (id: string): Promise<SimulatorState> => rpc.call("simulator.state", { id }),
    stream: (_id: () => string): SimStream => rpc.browserStream(),
};

/** Reads where the session's simulator stands. */
export async function loadSimulatorState(id: string): Promise<void> {
    adoptSimulatorState(id, await sim.state(id));
}

/** Shows the Simulator pane: the panel open, on its tab. */
export function showSimulator() {
    // Over the diff reader too, as the Browser pane opens (state/browser.ts).
    batch(() => {
        setReview(undefined);
        setPrefs("panel", true);
        setInspectorPane("simulator");
    });
}

function changed(id: string, state: SimulatorState) {
    // Read before the store takes the new state: its old object then reads the new values.
    const known = states[id] !== undefined;
    const lastAgentAt = states[id]?.agentAt;
    setStates(id, reconcile(state));
    // The agent did something on it since the window last heard, or just now in a session it hadn't heard of.
    const acted = state.agentAt !== undefined && state.agentAt !== lastAgentAt && (known || Date.now() - state.agentAt < AGENT_ACTIVE_MS);
    if (acted && !shown().has(id)) setUnseen(id, true);
}

rpc.onEvent((e) => {
    if (e.type === "simulator.state") changed(e.sessionId, e.state);
});
