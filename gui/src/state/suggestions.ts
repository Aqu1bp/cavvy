// Suggested tasks (an agent's SuggestTask call): what the card starts with, and starting one. The window does it, as
// the user: it claims the suggestion on the suggesting session's machine, starts the task on the machine picked on
// the card (its own connection, or one to that machine), then says on the suggesting session how that went. Loaded
// with the card (components/blocks/SuggestCard.tsx), not with the window.
//
// Machines are named as session rows name them (SessionSummary.machine): undefined, this computer; a server's name.

import type { GuiSettings, ModelSummary, ProviderModels, SuggestionStarted } from "@shared/protocol";
import { activate, app, linkFor, machineOf, machinesInside, refreshModels, reportError, requestTrust, restoredFrom, rpc } from "./app";
import { createStore } from "solid-js/store";
import { machine, os } from "../lib/platform";
import type { Rpc } from "../lib/rpc";
import { startProblem as problemOf, startSuggestion as startWith, type StartCalls, type StartOutcome, type StartPick } from "../lib/suggestions";

export { chooseEffort, chooseModel, START_LIMITS, visible, whyLine, type StartCalls, type StartOutcome, type StartPick, type StartNames } from "../lib/suggestions";

/** What this computer is called among the machines (as Servers.tsx's HERE, without loading it). */
export const HERE = os === "macos" ? "This Mac" : "This computer";

/** A machine's name for the user. */
export const boxName = (on: string | undefined) => on ?? HERE;

/** What a server can be called (src/servers/store.ts): anything else names this computer. */
const SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Machine `on` as a suggestion's record names it: this computer by its name for the user, which no server can have (an empty one isn't kept). */
const recordName = (on: string | undefined) => on ?? HERE;
/** Machine `on` as the machine a task starts on calls it (src/server/far-peers.ts HOME_NAME: the user's computer is "mac" on its servers). */
const peerName = (on: string | undefined) => on ?? (os === "macos" ? "mac" : "desktop");
/** Back from a record's name: a server's, or this computer. */
const fromRecord = (name: string) => (SERVER_NAME.test(name) ? name : undefined);

/** Machine `on` as app.ts's per-machine lists key it (awayMachine's names): undefined, the window's own; "" this computer from a window on a server. */
export const awayKey = (on: string | undefined): string | undefined => (on === machine ? undefined : (on ?? ""));

/** The connection to machine `on`: the window's own, or one made to it. */
export const linkOn = (on: string | undefined): Promise<Rpc> => (on === machine ? Promise.resolve(rpc) : linkFor(on));

/** The machine `id` is on, if the window knows (opened here from it, or its row listed); null if it doesn't. */
export function knownMachineOf(id: string): string | undefined | null {
    const { awayOn, restoredOn } = machinesInside;
    if (awayOn.has(id)) return awayOn.get(id) || undefined;
    const at = [...app.sessions, ...app.archived].find((s) => s.id === id);
    if (at) return at.machine;
    return restoredOn.has(id) ? restoredOn.get(id) || undefined : null;
}
/** Machine `k`'s models (awayMachine's names; undefined: the window's own). Another's are there once asked for (loadMachine). */
export const modelsOn = (k: string | undefined): ProviderModels[] => (k === undefined ? app.models : (machinesInside.machineModels[k] ?? []));
/** The machines whose models are being asked for here. */
const [machinesLoading, setMachinesLoading] = createStore<Record<string, boolean>>({});
/**
 * Machine `k`'s models, accounts and settings: asked for over a connection to it, made if it isn't. Once: kept up to
 * date from then on (app.ts linkMade). Fails as linkFor does when it can't be reached.
 */
export async function loadMachine(k: string): Promise<void> {
    const { machineModels, machineSettings, machineReady } = machinesInside;
    if (k in machineModels && k in machineSettings) return;
    setMachinesLoading(k, true);
    try {
        await machineReady(k, await linkFor(k || undefined));
        // Its answer didn't come (it's let go of there): said, so what waits for the list isn't left waiting.
        if (!(k in machineModels)) throw new Error(`Couldn't list the models of ${k || "this computer"}`);
    } finally {
        setMachinesLoading(k, false);
    }
}
/** Machine `k`'s lists, for a model picker of a card that starts something there (ModelPicker's PickTarget). */
export function listsOn(k: string | undefined) {
    const { machineModels, machineProviders, machineLimits, machineModelsAgain } = machinesInside;
    return {
        models: () => modelsOn(k),
        providers: () => (k === undefined ? app.providers : (machineProviders[k] ?? [])),
        limits: () => (k === undefined ? app.limits : (machineLimits[k] ?? {})),
        served: () => (k === undefined ? app.served : {}),
        loading: () => (k === undefined ? app.modelsLoading : Boolean(machinesLoading[k])),
        refresh: async (again = false) => {
            if (k === undefined) return refreshModels(again).catch(() => undefined);
            if (!(k in machineModels)) return loadMachine(k).catch(() => undefined);
            setMachinesLoading(k, true);
            try {
                await machineModelsAgain(k, await linkFor(k || undefined), again);
            } catch {
                // Not reached: its list stays as it was.
            } finally {
                setMachinesLoading(k, false);
            }
        },
    };
}
/** Machine `k`'s settings (awayMachine's names): the model and effort a session made there starts with. Another's once asked for (loadMachine). */
const settingsOn = (k: string | undefined): GuiSettings | undefined => (k === undefined ? app.settings : machinesInside.machineSettings[k]);
/** Machine `k`'s models have been listed here (none may be what it has). */
export const modelsKnownOn = (k: string | undefined) => (k === undefined ? app.modelsLoaded : k in machinesInside.machineModels);
/** Whether `id`, as machine `on` named the session it made, is one this window doesn't know elsewhere: else it isn't taken. */
export function newOn(id: string, on: string | undefined): boolean {
    if (machinesInside.handles.has(id)) return false;
    const known = knownMachineOf(id);
    return known === null || known === on;
}
/**
 * Session `id`, just made on machine `on` over `link` from this window: opened from that machine from now on, and
 * what it said for this window before it was linked here (its draft) kept for it.
 */
function madeOn(id: string, on: string | undefined, link: Rpc) {
    const { away, earlyDrafts, linked, keepDraft } = machinesInside;
    if (on === machine || away.has(id)) return;
    linked(id, on, link);
    const of = earlyDrafts.get(link);
    for (const d of of?.get(id) ?? []) keepDraft(id, d);
    of?.delete(id);
}

/** The models listed for machine `on`. */
export const modelsOf = (on: string | undefined): ModelSummary[] => modelsOn(awayKey(on)).flatMap((g) => g.models.filter((m) => !m.deprecated));
/** Machine `on`'s default model and effort, once its settings are known here. */
export const defaultsOf = (on: string | undefined) => settingsOn(awayKey(on));

/** The window's calls; `again`: Start once more, after the trust dialog it brought up is answered. */
export const windowCalls = (again: () => void = () => undefined): StartCalls => ({
    suggestion: (params) => rpc.call("session.suggestion", params as never),
    link: linkOn,
    trust: (folder, then, link, on) => requestTrust(folder, then, undefined, undefined, link as Rpc, on ?? ""),
    again,
    fresh: newOn,
    made: (id, link, on) => madeOn(id, on, link as Rpc),
});

/**
 * Start a suggested task: claim it (refused if it isn't pending any more, or a terminal holds the session), start it
 * on the target machine, and say how it went on the suggesting session (lib/suggestions.ts startSuggestion), with
 * this window's calls and machines.
 */
export function startSuggestion(pick: StartPick, calls: StartCalls = windowCalls()): Promise<StartOutcome> {
    return startWith(pick, calls, { models: modelsOf, box: boxName, record: recordName, peer: peerName });
}

/** What a failed tasks.start says on the card (lib/suggestions.ts startProblem), the machine named as the window names it. */
export function startProblem(e: unknown, pick: Pick<StartPick, "on" | "cwd" | "model" | "effort">, models: ModelSummary[] = []): { message: string; retry?: boolean } {
    return problemOf(e, pick, models, boxName(pick.on));
}

/** The machine a started task runs on (the suggesting session's, unless it says another). */
export function startedOn(sessionId: string, started: SuggestionStarted): string | undefined {
    // Where the window knows it is, first; else as the record says.
    const known = knownMachineOf(started.sessionId);
    if (known !== null) return known;
    return started.machine === undefined ? machineOf(sessionId) : fromRecord(started.machine);
}

/** Open the session a suggestion started, on whichever machine it's on. */
export function openStarted(sessionId: string, started: SuggestionStarted) {
    const on = startedOn(sessionId, started);
    if (on !== machineOf(started.sessionId)) restoredFrom(started.sessionId, on ?? "");
    void activate(started.sessionId);
}

/** Dismiss it (Restore puts it back): said on the suggesting session. */
export function setSuggestion(sessionId: string, suggestionId: string, action: "dismissed" | "pending"): Promise<boolean> {
    return rpc.call("session.suggestion", { id: sessionId, suggestionId, action }).then(
        () => true,
        (e) => {
            reportError(e);
            return false;
        },
    );
}

// ---------------------------------------------------------------------------
// The servers to pick from

export interface MachineChoice {
    name: string;
    /** Not connected to from this Cavvy now. */
    offline: boolean;
}

/** This computer's servers, as its Cavvy lists them (asked when the machine menu opens). */
export async function listServers(): Promise<MachineChoice[]> {
    const home = machine ? (await import("../lib/machines")).home : rpc;
    if (!home) return [];
    const r = await home.call("servers.list", {}).catch(() => ({ servers: [] }));
    return r.servers.map((s) => ({ name: s.name, offline: !s.connected }));
}
