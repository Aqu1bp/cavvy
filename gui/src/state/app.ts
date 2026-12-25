// The GUI's state: the connection, the sidebar's sessions, models, providers
// and projects, and every open session's timeline (kept current from the
// server's ops, applied once per frame).

import { batch, createEffect, createRoot, createSignal, untrack } from "solid-js";
import { createStore, type SetStoreFunction } from "solid-js/store";
import { RELAYED_SESSION_METHODS, type PlanLimits, type AppUpdateInfo, type GuiSettings, type HelloResult, type PermissionModeId, type ProjectInfo, type ProviderInfo, type ProviderModels, type SessionOp, type SessionSnapshot, type SessionSummary, type WireFile } from "@shared/protocol";
import type { SessionView } from "@shared/timeline";
import { Rpc, type ConnectionState } from "../lib/rpc";
import { canReveal, credentials, isElectron, isPhone, machine, isDesktop, windowKey } from "../lib/platform";
import { problemsToServer } from "../lib/problems";
import { prefs } from "./prefs";

// On a server, the window talks to the Cavvy there; this computer's own Cavvy says where that is (lib/machines.ts).
export const serversUi = () => import("../components/Servers");
/** Setting up (a model, a first project), in place of Home's card: fetched when it's first needed. */
export const setupUi = () => import("../components/Setup");
/** What's said of a chat from Home that couldn't get a worktree of its own (actions.ts createIn). */
export const unmadeWorktree = () => import("./unmade");
/** Why a window on a server isn't connected, in a few words, for the banner that says it's reconnecting. */
export const [connNote, setConnNote] = createSignal<string>();
export const rpc = new Rpc(machine ? async (stream?: boolean) => (await serversUi()).machineCredentials(stream) : credentials, windowKey);
// In a browser there's no app to keep what goes wrong in the page: the server it came from does.
if (!isElectron) rpc.onState((s) => s === "open" && problemsToServer((p) => rpc.state === "open" && (void rpc.call("problem.report", p).catch(() => undefined), true)));

/**
 * Sessions of another machine opened in this window (activate), by id: the connection to that machine's Cavvy
 * (lib/machine-links.ts) that what's asked of each goes over, and what it says of each comes back on.
 */
export const away = new Map<string, Rpc>();
/** And the machine each is on ("" for this computer). */
export const awayOn = new Map<string, string>();
/** Counts each session recorded in `away`: what reads them (linkedMachine) is run again. */
export const [awayCount, setAwayCount] = createSignal(0);
/** The machine `id` is opened here from and the connection to it, once it's recorded (another machine's session). */
export function linkedMachine(id: string): { on: string; link: Rpc } | undefined {
    awayCount();
    const link = away.get(id);
    return link && { on: awayOn.get(id)!, link };
}
rpc.route = (method, params) => {
    // A session's own call names it `id`; one about something of a session's (a path in it), `sessionId`. Others'
    // ids (an account's, a terminal's) aren't sessions', whatever they're called.
    // What this computer lends a server's session (offers.*) is this computer's own, whichever machine that session is
    // on. So are the pages it holds for a new session there (projects.browserMove).
    if (method.startsWith("offers.") || method === "projects.browserMove") return undefined;
    const p = params as { id?: unknown; sessionId?: unknown } | undefined;
    const id = /^(session|browser|simulator)\./.test(method) && typeof p?.id === "string" ? p.id : typeof p?.sessionId === "string" ? p.sessionId : undefined;
    const link = id !== undefined ? away.get(id) : undefined;
    // What a row offers, while that machine can't be reached: through this computer's Cavvy (OtherMachines.tsx),
    // which does it at once and sends it there once it's back.
    if (link && link.state !== "open" && RELAYED_SESSION_METHODS.some((m) => m === method)) return undefined;
    return link ? (link.call as (m: string, p: unknown) => Promise<unknown>)(method, params) : undefined;
};
/** A session's row in the lists, archived ones included. */
export const rowOf = (id: string | undefined) => app.sessions.find((s) => s.id === id) ?? app.archived.find((s) => s.id === id);
/**
 * What machine `id` is on: its row's, or (its row not listed yet, after a reload) the one the window was showing it
 * from (cavvy.navigation's `on`); else the window's own.
 */
export function machineOf(id: string): string | undefined {
    // Opened here from another machine (a fork made there may not be listed yet).
    if (awayOn.has(id)) return awayOn.get(id) || undefined;
    const at = rowOf(id);
    if (at) return at.machine;
    if (restoredOn.has(id)) return restoredOn.get(id) || undefined;
    return machine;
}
/**
 * Home in a folder of another machine's (newSession with one of its sessions on screen): what's sent from it makes a
 * session there, as opening one of its sessions opens it here, over the connection to it. The window isn't loaded
 * again for it (0.2-0.5 s, and what was typed meanwhile went astray).
 */
export const [homeAway, setHomeAway] = createSignal<{ on: string; cwd: string; link: Rpc }>();

/** The other machine Home is on, while it's shown in that machine's folder ("" this computer, in a window on a server). */
export function homeOn(): string | undefined {
    const h = homeAway();
    return h && app.activeId === undefined && app.homeCwd === h.cwd ? h.on : undefined;
}

/** Home back on the window's own machine. */
export function homeHere() {
    setHomeAway(undefined);
}

/**
 * The other machine `sessionId` is opened here from, if it is (a server's name; "" this computer, in a window on a
 * server). No session: Home's, while it's on another machine.
 */
export function awayMachine(sessionId: string | undefined): string | undefined {
    return sessionId !== undefined ? awayOn.get(sessionId) : homeOn();
}
/** Whether what's asked about `sessionId` (none: Home's) crosses a network: it's on a server, or the window is. */
export function overLink(sessionId: string | undefined): boolean {
    const on = awayMachine(sessionId);
    return on !== undefined ? on !== "" : machine !== undefined || app.hello?.far === true;
}
/** An editor can open the files of `sessionId`: not a server's. (From a phone, the Mac's own editor opens the Mac's.) */
export const editorReaches = (sessionId: string | undefined) => isPhone || !(awayMachine(sessionId) ?? machine);
/** What a button that opens a file of it says: with no editor to open it, the Files tab does (openInEditor). */
export const openFileLabel = (sessionId: string | undefined) => (editorReaches(sessionId) ? "Open in editor" : "Open file");
/** A new session from `sessionId` (its project, New session while it's shown) goes on its machine: this is it, when that isn't the window's. */
export function machineFor(sessionId: string | undefined): { machine?: string } | undefined {
    const on = awayMachine(sessionId);
    return on === undefined ? undefined : { machine: on || undefined };
}
/** Another machine's session, by its row, not opened here (its connection still being made, or that machine unreachable). */
export function awayUnopened(id: string | undefined): boolean {
    return id !== undefined && !awayOn.has(id) && machineOf(id) !== machine;
}
/** The folder Home shows once `id`, on screen, is gone: its own, unless it's another machine's (it names nothing on the window's); then the window's latest project. */
export function homeCwdAfter(id: string): string | undefined {
    return awayOn.has(id) || awayUnopened(id) ? (app.projects[0]?.path ?? app.hello?.startCwd) : app.homeCwd;
}
/** A session made on another machine from one of its sessions opened here (a fork, a plan carried out, a side chat): on there too. */
export function sameMachine(from: string, made: string) {
    const link = away.get(from);
    if (!link || away.get(made) === link) return;
    away.set(made, link);
    awayOn.set(made, awayOn.get(from)!);
    setAwayCount((n) => n + 1);
}

/** Whether Finder can show `sessionId`'s files: they're on this computer, and so is the window. */
export const revealsIn = (sessionId: string) => canReveal && awayMachine(sessionId) === undefined;
/** The connection to ask about `sessionId` over what isn't named by it (the files in its folder: fs.mentions). */
export function rpcFor(sessionId: string | undefined): Rpc {
    if (sessionId === undefined) return homeOn() !== undefined ? homeAway()!.link : rpc;
    return away.get(sessionId) || rpc;
}

rpc.retriesCredentials = isDesktop;

// ---------------------------------------------------------------------------
// App store

export interface AppState {
    conn: ConnectionState;
    slowRequest: boolean;
    hello?: HelloResult;
    sessions: SessionSummary[];
    archived: SessionSummary[];
    sessionsLoaded: boolean;
    /** The recent projects have been asked for and answered: with no folder then, there's none to start in. */
    projectsLoaded: boolean;
    sessionsError: boolean;
    models: ProviderModels[];
    modelsLoading: boolean;
    /** Models have been listed at least once (so "none" means none). */
    modelsLoaded: boolean;
    providers: ProviderInfo[];
    projects: ProjectInfo[];
    settings: GuiSettings;
    /** The session in the main view; none for the home screen. */
    activeId?: string;
    opening?: { id: string; visible: boolean; error?: string };
    /** The project new sessions start in. */
    homeCwd?: string;
    /** The mode picked on the home screen, which new sessions start in; the saved default until then. */
    homeMode?: PermissionModeId;
    seen: Record<string, number>;
    /** The agent CLIs' plan limits, by provider and account: the account's, shared by its sessions. */
    limits: Record<string, PlanLimits>;
    /** The model each alias was last served as, by servedKey (provider, account, alias): which model limits cover it. */
    served: Record<string, string>;
    /** The desktop app's updates from main (Settings → About, and the rail's Update button while there's one). */
    update?: AppUpdateInfo;
}

const SEEN_KEY = "cavvy.seen";
const NAVIGATION_KEY = "cavvy.navigation";

/**
 * The session the window was showing as it loaded, and the machine it's on ("" this computer), when that isn't the
 * window's: it's opened from there again (machineOf), its row maybe not listed yet.
 */
export const restoredOn = new Map<string, string>();
/** `id` is on machine `on` though its row may not be listed: shown from there before the reload (a split's other pane, state/split.ts), or found there by search. */
export function restoredFrom(id: string, on: string) {
    restoredOn.set(id, on);
}
/** Per webview/tab, separate from device-wide preferences and auth links. */
function loadNavigation(): Pick<AppState, "activeId" | "homeCwd"> {
    try {
        const saved = JSON.parse(sessionStorage.getItem(NAVIGATION_KEY) ?? "null");
        if (typeof saved?.activeId === "string" && typeof saved?.on === "string") restoredOn.set(saved.activeId, saved.on);
        return {
            activeId: typeof saved?.activeId === "string" && saved.activeId ? saved.activeId : undefined,
            homeCwd: typeof saved?.homeCwd === "string" && saved.homeCwd ? saved.homeCwd : undefined,
        };
    } catch {
        return {};
    }
}

function loadSeen(): Record<string, number> {
    try {
        return JSON.parse(localStorage.getItem(SEEN_KEY) ?? "null") ?? {};
    } catch {
        return {};
    }
}

export const [app, setApp] = createStore<AppState>({
    conn: "connecting",
    slowRequest: false,
    sessions: [],
    archived: [],
    sessionsLoaded: false,
    projectsLoaded: false,
    sessionsError: false,
    models: [],
    modelsLoading: false,
    modelsLoaded: false,
    providers: [],
    projects: [],
    settings: {},
    seen: loadSeen(),
    limits: {},
    served: {},
    ...loadNavigation(),
});

/** Nothing connected: the model lists are in and none has a model. Kept while they load again (opening the model
 *  picker does that), so what depends on it doesn't go and come back. */
export const noModel = () => Boolean(app.modelsLoaded && app.models.every((g) => !g.models.length));

// Observe the store so all navigation paths (Home, send, import, deletion and
// sidebar activation) persist together, including direct setApp callers.
createRoot(() => createEffect(() => {
    const id = app.activeId;
    // Another machine's: which, to open it from there again after a reload (machineOf). Read once as it's picked.
    const on = id !== undefined ? untrack(() => machineOf(id)) : undefined;
    // Home's folder on another machine isn't one here: a reload starts in this machine's latest.
    const saved = JSON.stringify({ activeId: id, homeCwd: homeOn() === undefined ? app.homeCwd : undefined, ...(on !== machine ? { on: on ?? "" } : {}) });
    try {
        sessionStorage.setItem(NAVIGATION_KEY, saved);
    } catch {
        // Storage can be disabled; navigation still works in memory.
    }
}));

export function saveSeen() {
    try {
        localStorage.setItem(SEEN_KEY, JSON.stringify(app.seen));
    } catch {
        // fine
    }
}

export function markSeen(id: string, at = Date.now()) {
    setApp("seen", id, at);
    saveSeen();
}

/**
 * Sessions new to this window (another machine's, just heard of): seen as they are, so none starts unread. And
 * `unlisted`: those of another machine that are no longer listed here, of which nothing is kept.
 */
export function markSeenAll(list: SessionSummary[], unlisted: string[] = []) {
    batch(() => {
        for (const s of list) setApp("seen", s.id, s.updatedAt);
        for (const id of unlisted) setApp("seen", id, undefined!);
    });
    saveSeen();
}

// ---------------------------------------------------------------------------
// Open sessions

/** What the server hands back to the input box. */
export interface Draft {
    text: string;
    images?: { mediaType: string; data: string }[];
    files?: WireFile[];
    /** After what's typed in the box (a steer handed back), not before it. */
    after?: boolean;
}

export interface SessionHandle {
    id: string;
    /** Reads can resume only after this handle's session has been opened on the server. */
    ready: () => boolean;
    setReady: (ready: boolean) => void;
    view: SessionView;
    set: SetStoreFunction<SessionView>;
    seq: number;
    /** Whose `seq` it is (SessionSnapshot.epoch): a reconnect asks for what it missed since, from it. */
    epoch?: string;
    queue: SessionOp[];
    scheduled: boolean;
    draft: () => Draft | undefined;
    setDraft: (d: Draft | undefined) => void;
    /** Hand back a draft, added to one no input box has taken yet. */
    addDraft: (d: Draft) => void;
    lastUsed: number;
}

/**
 * A session opens with its last this many turns at most, and no more than fit OPEN_BYTES (its first screens: with their
 * work folded, 7 to 17 of a long session's turns, against 100 that were 2.4 MB). The rest of its first page comes after
 * its first frame (Transcript), and the rest as they're asked for (loadEarlier).
 */
export const OPEN_TURNS = 100;
export const OPEN_BYTES = 64 * 1024;

/**
 * What a session is opened with, the first time and again (a reconnect, a reload, one let go of and picked again): its
 * last turns, as fit its first screens. Not every turn the window had of it: after "Show earlier" or Find had them all,
 * that was the whole session again each time. The place read comes back with them (Transcript: loadEarlierTo).
 */
/**
 * How a window opens a session: its last turns, as many as fit OPEN_BYTES; finished ones with their work folded (what
 * only an opened row shows comes as the work is shown: loadTurn), unless work is shown expanded.
 */
export const opening = (id: string) => ({ id, last: OPEN_TURNS, budget: OPEN_BYTES, fold: !prefs.expandActivity });
/** Opened afresh: its snapshot (asked without `since`, that's what comes). */
export const openFresh = (id: string) => rpc.call("session.open", opening(id)) as Promise<SessionSnapshot>;

// Trust prompts are shown by the App component; this hands them over.
/**
 * MCP approval upgrades existing session trust, and an agent CLI that runs the folder's own hooks (`reason` says so)
 * needs it: declining either must not change that session.
 */
/** `link`: the connection to the machine the folder is on (another machine's session, or Home on one: rpcFor). */
export const [trustRequest, setTrustRequest] = createSignal<{ path: string; then: () => void; purpose?: "mcp-approval" | "agent"; reason?: string; link?: Rpc; on?: string } | undefined>();
/** `link`, `on`: the machine the folder is on, when it isn't the window's own: its connection, and its name ("" this computer, in a window on a server). */
export function requestTrust(path: string, then: () => void, purpose?: "mcp-approval" | "agent", reason?: string, link?: Rpc, on?: string) {
    setTrustRequest({ path, then, purpose, reason, link, on });
}
