// Tools one of the user's machines lends another. A server has no iOS simulators and no desktop window; the user's
// Mac has both. While the Mac's Cavvy is connected to a server's (src/servers/watch.ts), it can lend its simulator
// and browser tools: sessions on the server then have them, and each call runs on the Mac, through the Mac's own
// checks (its permission mode, its rules, its user), in a session of the Mac's that shows what was done (Engine.lend).
//
// Here: what can be lent, and whether this process has been lent it. How a call travels is the engine's.

import type { PermissionMode } from "../permissions/modes";
import { simulatorsLikely } from "../simulator/simctl";
import type { ToolResult, ToolState } from "./types";

/** What a machine can lend, by kind. */
export const LENDABLE = ["simulator", "browser"] as const;
export type Lendable = (typeof LENDABLE)[number];

/** Which lendable kind `tool` belongs to, if any. */
export function lendKind(tool: string): Lendable | undefined {
    if (/^Simulator/.test(tool)) return "simulator";
    if (/^Browser/.test(tool)) return "browser";
    return undefined;
}

/** A session's way to the machine that lends (ToolState.lends): one call of one of its tools. */
export interface Lends {
    /** `decided`: the lender's mode the call was decided under here (lentAs), sent with it; none, it isn't sent. */
    call(tool: string, input: Record<string, unknown>, signal: AbortSignal, decided?: PermissionMode): Promise<ToolResult>;
    /** Which machine a call of `kind` goes to now, to compare: one that left and came back is another. */
    lender(kind: Lendable): unknown;
}

let lentNow: ReadonlySet<Lendable> = new Set();
let lenderModeByKind: Partial<Record<Lendable, PermissionMode>> = {};
/** As the lender said it, per kind. */
let lenderSaidByKind: Partial<Record<Lendable, PermissionMode>> = {};
let defaultLenderSaid: PermissionMode = "default";

const effectiveMode = (mode: PermissionMode): PermissionMode => (mode === "plan" ? "default" : mode);

/**
 * What's lent to this machine now (none: nothing is, or the lender went away), and the lender's own default mode.
 * `modeByKind`: when different machines lend different kinds, each kind keeps its own lender's mode.
 */
export function setLent(kinds: Iterable<Lendable>, mode: PermissionMode = "default", modeByKind?: Partial<Record<Lendable, PermissionMode>>) {
    lentNow = new Set(kinds);
    defaultLenderSaid = mode;
    lenderModeByKind = {};
    lenderSaidByKind = {};
    for (const k of lentNow) {
        const said = modeByKind?.[k] ?? mode;
        // Plan there would refuse every call: it holds them as Manual does.
        lenderModeByKind[k] = effectiveMode(said);
        lenderSaidByKind[k] = said;
    }
}

/**
 * The lender's mode as it said it, for a call decided now: sent with the call, so the lender turns away one decided
 * under a mode it has left since (while the reviewer or the user was answering).
 */
export function lentAs(tool?: string): PermissionMode {
    const kind = tool ? lendKind(tool) : undefined;
    return (kind ? lenderSaidByKind[kind] : undefined) ?? defaultLenderSaid;
}

/**
 * A call of `tool` here runs on the lending machine (the user's Mac): the mode it's held to there, its user's default.
 * A session's call of it is decided under the stricter of that and its own (Agent.prepare): Bypass on a server is
 * for the server. A Mac server runs simulator calls on its own simulators (none); a session with tabs already open
 * in the server's own Chrome keeps browser calls there (none).
 */
export function lentMode(tool: string, state?: Pick<ToolState, "browser">): PermissionMode | undefined {
    const kind = lendKind(tool);
    if (!kind || !lentNow.has(kind)) return undefined;
    if (kind === "simulator") return simulatorsLikely() ? undefined : lenderModeByKind.simulator;
    if (kind === "browser") return state?.browser && state.browser.tabCount > 0 ? undefined : lenderModeByKind.browser;
    return undefined;
}

export function lent(kind: Lendable): boolean {
    return lentNow.has(kind);
}
