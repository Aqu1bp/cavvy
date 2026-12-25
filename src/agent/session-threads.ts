// The CLI threads a session has, and in which home each one can be resumed.

import { agentCli } from "../backends/defs";
import { historyFolder, type AccountPlace } from "../providers/accounts";

/** A backend line's record of where its native thread lives (AccountPlace). */
export function placeFields(place: AccountPlace | undefined): { folder?: string; history?: string } {
    return place ? { folder: place.folder, ...(place.history ? { history: place.history } : {}) } : {};
}

export function samePlace(a: AccountPlace | undefined, b: AccountPlace | undefined): boolean {
    return a?.folder === b?.folder && a?.history === b?.history;
}

/**
 * Whether a CLI in `place` finds a native thread that lives in `bound`: the same home, or another whose history is
 * the same folder. A place saved before histories were recorded has only its home: that home's history now stands for it.
 */
export function findsIn(provider: string, bound: AccountPlace, place: AccountPlace | undefined): boolean {
    if (!place) return false;
    if (bound.folder === place.folder) return true;
    const history = bound.history ?? historyFolder(provider, bound.folder);
    return Boolean(history && place.history && history === place.history);
}

/**
 * An agent backend's session behind this one, and how much of this session's
 * history it has seen: `synced` messages. Turns other models answered after
 * that are passed to the backend as context on its next turn.
 */
export interface BackendSession {
    id: string;
    synced: number;
    /** Shared with a fork: never continued in place, only forked (the next turn gets a new id). */
    fork?: boolean;
    /** The CLI advertised native forks at startup. Otherwise the provider's static capability applies. */
    canFork?: boolean;
    /**
     * What it wasn't sent of the conversation before its place: a turn its CLI started by itself (adopted, a wake)
     * moved its place past messages it never saw. Goes with its next prompt; never part of the history other models see.
     */
    unsent?: string;
}

/** Without a native copy the original keeps its session and the fork gets the conversation alone. */
export function canShare(provider: string, session: BackendSession): boolean {
    return session.canFork ?? agentCli(provider)?.caps.fork ?? true;
}

/**
 * A native thread the session isn't on now (#413): it switched to an account whose CLI can't find it. Kept for its
 * place, with its own cursor, so a switch back to an account whose CLI finds it again goes on with it, sent only what
 * it missed. One per place: of two that one CLI would find, only the later is kept.
 */
export interface ParkedBackend {
    provider: string;
    place: AccountPlace;
    session: BackendSession;
}
