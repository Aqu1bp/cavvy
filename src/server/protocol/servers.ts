// The user's other machines: servers, syncing with them, and the tools lent between them.
import type { PeerSummary } from "../../agent/peer-info";
import type { BrowserState, SimulatorState } from "./devices";
import type { Interaction } from "./interactions";
import type { SessionSummary } from "./session-list";

// Servers: what the calls below hand back (src/servers/manager.ts makes them).

/**
 * What the user's own machine has for a session on a server that's lent its tools (src/tools/lent.ts). Its windows
 * show it in that session: the simulator there, and what's asked of the user here.
 */
export interface LentSession {
    /** There's something to lend it: this machine has simulators, and lends them. */
    offered: boolean;
    /** This machine lends its desktop app's browser to servers. */
    browserOffered?: boolean;
    /** The session here its calls run in, once there is one: what simulator.* and browser.* are asked of, and session.respond answers. */
    id?: string;
    /** What it waits for the user to allow here. */
    asks: Interaction[];
    /** Where its simulator would stand, while there's no session here for it: what the pane shows until the user or the agent uses one. */
    state?: SimulatorState;
    /** Where its browser stands on this Mac (idle while offered with no session yet, or the guest session's BrowserState). */
    browserState?: BrowserState;
}

/**
 * What a session's row in the list offers, which a window may ask of a session on another machine without being on
 * it (servers.relay). Anything else is done in a window that's on that machine: so is removing a session's worktree
 * as it's archived, which asks about folders on that machine.
 */
export const RELAYED_SESSION_METHODS = ["session.rename", "session.pin", "session.settle", "session.archive", "session.delete", "session.restore", "session.snooze", "session.neverSettle", "session.regenerateTitle"] as const;

/**
 * Asked the same way before a session there is archived, for a yes or no only: whether it works in a worktree, which
 * archiving from here keeps (the user is told so). Nothing of the worktree itself is passed on.
 */
export const RELAYED_ARCHIVE_OFFER = "session.archiveOffer";

/** Latest sync status from this machine to a server (src/servers/watch.ts). */
export interface ServerSyncStatus {
    state: "idle" | "syncing" | "synced" | "error";
    at?: number;
    error?: string;
    missingClis?: string[];
    needsSignIn?: { provider: string; accountId: string; name: string }[];
}

export interface ServerSyncItemResult {
    name: string;
    ok: boolean;
    summary?: string;
    error?: string;
    missingClis?: string[];
    needsSignIn?: { provider: string; accountId: string; name: string }[];
    warnings?: string[];
    /** Providers whose synced key was to leave the server and is still there. */
    keysLeft?: string[];
}

/** A server as a window lists it. */
export interface ServerSummary {
    name: string;
    destination: string;
    /** Connected to from this Cavvy right now. */
    connected: boolean;
    /** The Cavvy there is another build than this one, and not a newer one: updating it is offered. */
    behind?: boolean;
    /** A rented machine's cost, as its user agreed to it ("$12/month"). */
    cost?: string;
    /** An agent created it, and Cavvy knows how to delete it at its provider. */
    rented?: boolean;
    /** Kept in sync with this machine (ServerEntry.sync): on, off, or left out when it hasn't been asked. */
    syncOn?: boolean;
    /** Sync status when an error or pending sign-in needs attention. */
    sync?: ServerSyncStatus;
}

/**
 * Another machine's sessions, as this computer's Cavvy sees them through a connection of its own there
 * (src/servers/watch.ts), for the one list a window shows of every machine's sessions.
 */
export interface MachineOverview {
    name: string;
    /** needs-you: reaching it takes the user's word (its key isn't known, it runs another version). */
    /** disconnected: on the user's word, until they open it again. removed: it's no longer one of this Cavvy's servers. */
    state: "connecting" | "connected" | "unreachable" | "stopped" | "needs-you" | "disconnected" | "removed";
    /** Its sessions as last heard, the archived among them. While it isn't heard from, none of them is shown at work. */
    sessions: SessionSummary[];
    /** Connected, to a Cavvy that's another build than this one and not a newer one: updating it is offered. */
    behind?: boolean;
}

/** Why something on a server didn't happen, in words for the user: what, ssh's own line, and what to do. */
export interface ServerProblem {
    message: string;
    /** It refused this computer's keys, and says it takes a password too (Cavvy signs in with keys only): the command that asks for it once and puts the key there. */
    password?: string;
    detail?: string;
    fix?: string;
}

/** A host key this machine hasn't seen: shown, and saved only if the user says so (`servers.trust`). */
export interface UnknownHost {
    host: string;
    fingerprints: string[];
}

export type ConnectResult =
    /** Where a window reaches the server's Cavvy, and what signs it in there. */
    | { status: "connected"; url: string; token: string }
    | { status: "unknown-host"; unknown: UnknownHost }
    /** The Cavvy there speaks another version of the protocol than this one: `servers.update` brings it level. */
    | { status: "other-version" }
    /** Cavvy there was stopped on purpose, and this was a connection trying again by itself (`retry`): asked for by the user, it's started. */
    | { status: "stopped" }
    | { status: "failed"; problem: ServerProblem };

export type AddResult =
    /** `copy`: what the one-time copy would carry. `left`: what it won't ("2 MCP servers"), said even when there's nothing to copy. */
    | { status: "added"; name: string; note?: string; copy?: { what: string }; left?: string }
    | { status: "unknown-host"; unknown: UnknownHost }
    | { status: "failed"; problem: ServerProblem };

export type UpdateResult =
    | { status: "updated"; note?: string }
    /** Sessions there are working or waiting: updating stops them, so it's asked (`force`). */
    | { status: "busy"; working: number; waiting: number }
    | { status: "unknown-host"; unknown: UnknownHost }
    | { status: "failed"; problem: ServerProblem };

/** What a server has for agents, and what it lacks, as a window shows it. */
export interface ServerCheck {
    running: boolean;
    /** Runs the same build as this Cavvy. */
    current: boolean;
    clis: { id: string; product: string; installed: boolean; signedIn?: boolean; on?: boolean; install: string }[];
    git: boolean;
    gh: { installed: boolean; signedIn?: boolean };
    browser: boolean;
    /**
     * Starts again by itself after the server restarts; when not, the command that makes it so: `bootFix` is run on
     * the server, and `bootHere` says `cavvy servers boot <name>` is run on this computer (a Mac).
     */
    service: boolean;
    bootFix?: string;
    bootHere?: true;
    /** A Mac: how Xcode stands for iOS work there. */
    xcode?: "ready" | "missing" | "unopened" | "no-simulator";
}

export interface LendingMethods {
    // Servers: other machines this Cavvy runs on, reached over SSH (src/servers/manager.ts). Not offered by a
    // server's own Cavvy. A call that needs the user's word says so in its result; `trust` carries the answer to
    // an unknown host's key back: the fingerprints that were shown.
    /**
     * Only a server's own Cavvy takes these, from one of the user's machines connected to it: what that machine
     * lends the server's sessions (kinds: src/tools/lent.ts; none: nothing any more), and the result of a call the
     * server sent it (offers.call).
     */
    "offers.set": { params: { kinds: string[]; mode?: string }; result: null };
    "offers.browsing": { params: { sessionId: string; open: boolean }; result: null };
    "offers.result": { params: { callId: string; text: string; isError?: boolean; images?: { type: "image"; mediaType: string; data: string }[] }; result: null };
    /**
     * Only the user's own machine takes this, from its windows: what it has for a session on one of its servers
     * that's lent its tools. `open`: make a session here for it (`true` or `"simulator"` for the Simulator; `"browser"` for the browser).
     */
    "offers.session": { params: { name: string; sessionId: string; title?: string; open?: boolean | "simulator" | "browser" }; result: LentSession };
    /** The same machine, to the same windows: the sessions on that server it asks its user something for right now. */
    "offers.asking": { params: { name: string }; result: { sessionId: string; lent: LentSession }[] };
    /** Moves a server session's tabs from the server's Chrome to this Mac's desktop browser (same URLs and active tab). */
    "offers.moveBrowser": { params: { name: string; sessionId: string; title?: string; urls: string[]; active?: number }; result: { id: string; state: BrowserState } };
    /**
     * Sessions on the user's other machines (src/server/far-peers.ts). `peers.hub`: the user's own computer, connected
     * to this server, answers for every other machine (`peers.call` events), with `peers.result`. `peers.list`,
     * `peers.read`, `peers.send`: asked of a server by that computer, about the server's own sessions.
     */
    "peers.hub": { params: Record<string, never>; result: null };
    "peers.result": { params: { callId: string; result?: unknown; error?: string }; result: null };
    "peers.list": { params: { query?: string; limit: number }; result: PeerSummary[] };
    /** `before`: the turns before that one, rather than the latest. */
    "peers.read": { params: { id: string; turns?: number; before?: number }; result: { text: string; title: string; turns: number; first?: number } | null };
    "peers.send": { params: { id: string; message: string; from: { id: string; title: string; mode: string } }; result: unknown };
    /** A new session on this server in `cwd`, started by a session on another machine (`from`), with `prompt` as its first message. */
    "peers.start": { params: { cwd: string; prompt: string; title?: string; model?: string; effort?: string; from: { id: string; title: string; mode: string } }; result: unknown };
}

export interface ServersMethods {
    /**
     * Only a server takes these, from the user's own machine (src/servers/sync.ts, sync-state.ts): files
     * (skills, commands, agents, memory, themes, keybindings) and structured state (settings, remote plugins,
     * provider topology, and opt-in Cavvy API keys / MCP secrets).
     */
    /** `digest`: the asking machine's files (filesDigest); null when this server's are the same. */
    "sync.files": { params: { digest?: string }; result: Record<string, string> | null };
    "sync.apply": { params: { files: { path: string; data: string; sha: string; exec?: boolean }[]; remove: string[] }; result: { written: number; removed: number } };
    /** `signIns`: also which CLIs there need signing in (needsSignIn), which takes starting each. */
    "sync.state": { params: { signIns?: boolean }; result: { digest?: string; missingClis: string[]; needsSignIn: { provider: string; accountId: string; name: string }[] } };
    "sync.applyState": { params: { digest: string; payload: unknown; signIns?: boolean }; result: unknown };
    "servers.list": { params: Record<string, never>; result: { servers: ServerSummary[] } };
    /**
     * Each server's sessions, kept up to date from then on (servers.overview events) for the window that asks, which
     * is also told what sessions on machines no window is on have to say (servers.notify). Starts nothing on a server.
     */
    "servers.overview": { params: Record<string, never>; result: { machines: MachineOverview[]; /** Engine.listSeq, as the list was made. */ seq?: number } };
    /**
     * Something a session's row offers (rename, pin, settle, archive, delete, restore: RELAYED_SESSION_METHODS),
     * asked of a session on a server by a window that isn't on it. `params`: that call's own, with the session's id.
     * Nothing of the server's answer is passed on, but whether a session it's about to archive works in a worktree
     * (RELAYED_ARCHIVE_OFFER), and whether a session it deleted was never saved (no Undo).
     */
    "servers.relay": { params: { name: string; method: string; params: Record<string, unknown> }; result: { worktree: true } | { unsaved: true } | { title: string } | null };
    "servers.add": { params: { name: string; destination: string; port?: number; identityFile?: string; trust?: string[]; sync?: boolean }; result: AddResult };
    "servers.copy": { params: { name: string }; result: { took: string; left?: string } };
    "servers.sync": { params: { name?: string }; result: { results: ServerSyncItemResult[] } };
    "servers.setSync": { params: { name: string; on: boolean }; result: null };
    "servers.check": { params: { name: string }; result: ServerCheck };
    /**
     * `retry`: the window's connection trying again by itself. `renew`: the sign-in it was last given opened nothing.
     * `link`: for a connection of the window's own to that server, for one of its sessions opened in this window: the
     * window isn't on that server, so it's still told of that server's other sessions from here.
     */
    "servers.connect": { params: { name: string; trust?: string[]; retry?: boolean; renew?: boolean; link?: boolean }; result: ConnectResult };
    /** `stop`: though sessions there are working or waiting. `force`: that, and though it runs a newer build than this one. */
    "servers.update": { params: { name: string; force?: boolean; stop?: boolean; trust?: string[] }; result: UpdateResult };
    "servers.disconnect": { params: { name: string }; result: null };
    "servers.stop": { params: { name: string }; result: null };
    "servers.remove": { params: { name: string }; result: null };
    /** Undoes a `servers.remove` made since this Cavvy started. */
    "servers.restore": { params: { name: string }; result: null };
    /** Brings a server's port to this machine under the same number, for a sign-in whose page calls it (`target`: the sign-in, which this machine must know with that port); until `servers.unforward` or the window goes. */
    "servers.forward": { params: { name: string; port: number; target: string }; result: null };
    "servers.unforward": { params: { name: string; port: number }; result: null };
    /**
     * An MCP server's sign-in started by a session on server `name`: its page (`url`) ends by calling a port on the
     * machine with the browser, which is this one. This machine answers that call for a while and hands what it
     * was sent to the server's Cavvy (mcp.callback).
     */
    "servers.mcpCallback": { params: { name: string; url: string }; result: null };
}
