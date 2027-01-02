// One server's sessions, as this computer's Cavvy sees them: a connection of its own to the Cavvy there (through the
// tunnel the windows use, with the same sign-in), which lists the sessions, hears each change and each thing a
// session there has to tell its user. It's what lets a window show the other machines' sessions beside its own,
// and a notification come from a machine no window is on (manager.ts keeps one of these per server).
//
// It never starts or sets up anything there: a server that's stopped, or that needs the user's word, is left as it
// is and said to be so.

import { isSnoozeTime, snoozeBlocked, snoozeRequestProblem } from "../server/snooze-rules";
import { RPC_PATH, socketProtocols } from "../server/socket-wire";
import type { ConnectResult, MachineOverview, RELAYED_ARCHIVE_OFFER, RELAYED_SESSION_METHODS, ServerEvent, ServerSyncStatus, SessionLists, SessionSummary } from "../server/protocol";
import { SUGGEST_LIMITS } from "../agent/suggest-limits";
import { lendKind, type Lendable } from "../tools/lent";
import { failureFields } from "../server/rpc-error";
import { openBoundedSocket, type BoundedSocket } from "./bounded-socket";
import type { SyncRunResult } from "./sync-state";

/** What a session's row offers that can be done here while the server can't be reached, and sent to it once it's back. */
const QUEUED = ["session.rename", "session.pin", "session.settle", "session.archive", "session.neverSettle", "session.snooze", "session.delete"] as const;
/** A change to a session there, made here while the server couldn't be reached: sent to it, in order, once it's back. */
export interface PendingChange {
    /** Or, for a delete that was sent and not answered, then undone: a restore. */
    method: (typeof QUEUED)[number] | "session.restore";
    params: Record<string, unknown> & { id: string };
    /** Sent once without an answer: the server may have it. */
    tried?: true;
}
/** Changes waiting for a server that's away: only so many (past that, another isn't taken). */
const MAX_PENDING = 1000;
/** A change the server didn't take for a reason of this machine's (busy, slow): tried again this soon. */
const PENDING_RETRY_MS = 5000;

/** A pending change as written down, checked as it's read back. */
function pendingChange(v: unknown): PendingChange | undefined {
    const o = (v && typeof v === "object" ? v : {}) as { method?: unknown; params?: unknown };
    const method = [...QUEUED, "session.restore" as const].find((m) => m === o.method);
    const params = o.params && typeof o.params === "object" && !Array.isArray(o.params) ? (o.params as Record<string, unknown>) : undefined;
    if (!method || typeof params?.id !== "string" || !/^[\w.-]{1,120}$/.test(params.id)) return undefined;
    if (method === "session.snooze" && snoozeRequestProblem(params.until)) return undefined;
    return { method, params: params as PendingChange["params"], ...((o as { tried?: unknown }).tried === true ? { tried: true as const } : {}) };
}

/** A session with a pending change made to it, as it will be once the server has it. */
function changed(s: SessionSummary, c: PendingChange): SessionSummary {
    const p = c.params;
    switch (c.method) {
        case "session.rename":
            // As the server stores it (cleanTitle, server/runtime.ts).
            return typeof p.title === "string" && p.title.trim() ? { ...s, title: p.title.replace(/\s+/g, " ").trim().slice(0, 120) } : s;
        case "session.pin":
            return { ...s, pinned: p.pinned === true };
        case "session.settle":
            return { ...s, settled: p.settled === true };
        case "session.archive":
            // Archived, a snooze has nothing left to bring back (engine.ts setFlag).
            return p.archived === true ? { ...s, archived: true, snoozedUntil: undefined, woke: undefined } : { ...s, archived: false };
        case "session.neverSettle":
            return p.on === true ? { ...s, neverSettle: true } : { ...s, neverSettle: undefined };
        case "session.snooze":
            if (p.until === null) return { ...s, snoozedUntil: undefined };
            return isSnoozeTime(p.until) && !snoozeBlocked(s.status, s.archived) ? { ...s, snoozedUntil: p.until, woke: undefined } : s;
        case "session.delete":
        case "session.restore":
            return s;
    }
}

/** A call of a tool this machine lends, as the server sent it. */
export interface LentCall {
    tool: string;
    input: Record<string, unknown>;
    /** The session on the server that asked. */
    session: { id: string; title: string };
}

/** What this machine answers one with. */
export interface LentResult {
    text: string;
    isError?: boolean;
    images?: { type: "image"; mediaType: string; data: string }[];
}

/** What a session on another machine has to tell its user. */
export type MachineNotice = Pick<Extract<ServerEvent, { type: "servers.notify" }>, "sessionId" | "kind" | "title" | "body">;

/** How long until the next try at a server that couldn't be reached, by tries in a row. */
const RETRY_MS = [5000, 15_000, 30_000, 60_000];
/** A server that's stopped, or waits for the user's word, is asked about again this often, in case that changed elsewhere. */
const IDLE_RETRY_MS = 300_000;
/** What a reply is waited for. */
const REPLY_MS = 20_000;
/**
 * The first one, the list of its sessions, which comes behind whatever else the link is busy with (a window's diff,
 * on a slow link half a minute): not given up on, and the server signed in to again, while it's on its way.
 */
const FIRST_REPLY_MS = 60_000;
/** What's sent is given this long on top, a byte at a time at a slow phone link's pace (16 KB a second). */
const SLOW_BYTES_PER_MS = 16;
/**
 * A server's own words are its to choose: only so much of each is kept, and only so many sessions heard of (this
 * many in play, as many archived: what a window lists of its own machine).
 */
const HEARD = 300;
const listVersion = (v: unknown): v is string => typeof v === "string" && /^[\w-]{1,64}$/.test(v);
/** How soon after its sessions change they're written down (kept). */
export const KEEP_MS = 2000;
/** How long the archived list is waited for before the sessions in play are told without it. */
const ARCHIVED_MS = 3000;
/** One session's change is told by itself this many times a second at most: past that, the whole list, now and then. */
const CHANGES_PER_SECOND = 20;
/** What a window asked of a session there: only so many at once, and an answer no bigger than this. */
const MAX_CALLS = 16;
const MAX_ANSWER = 64 * 1024;
/** A server's record of the skills and commands it was given: a path and a hash for each of at most 3000 files. */
const SYNC_ANSWER = 1024 * 1024;
/** What a server says of its sessions to another machine's agent (src/server/far-peers.ts): a session's last turns, as text. */
const PEERS_ANSWER = 1024 * 1024;
/** At most this many of a server's requests about sessions elsewhere are answered at once. */
const PEERS_AT_ONCE = 4;
const MAX_MESSAGE = 4 * 1024 * 1024;
/** And all it sends within a minute: a list and its changes are kilobytes. Past this it isn't listened to for a while. */
const MAX_PER_MINUTE = 32 * 1024 * 1024;
/**
 * What a server's sessions have to say is passed on at most this often, turns ending and sessions asking counted
 * apart: a server gone wrong can't bury the user in it, and a busy one can't have its asking go unsaid.
 */
const DONE_PER_MINUTE = 6;
const ASKS_PER_MINUTE = 12;
const KINDS = ["done", "permission", "question", "plan", "error"] as const;
/** What a call is answered when this machine isn't lending that kind of tool now. */
const NOT_LENT: Record<Lendable, LentResult> = {
    simulator: { text: "Your Mac's Simulator isn't available now: it's turned off in Cavvy's settings there, or Xcode isn't set up.", isError: true },
    browser: { text: "Your Mac's browser isn't available now: the desktop app isn't open, or browser lending is turned off in Cavvy's settings there.", isError: true },
};
/** Calls of each lent kind that one server may have running here at once (browser sized for several concurrent agent loops). */
const LENT_AT_ONCE: Record<Lendable, number> = { simulator: 4, browser: 16 };
/** What one call's input may hold, as text: a device's name, a tap, a few lines to type, a script to evaluate. */
const LENT_INPUT = 16 * 1024;
/** Answers to those that may wait to go out to a server that's slow to take them: a few screenshots' worth. */
const LENT_UNSENT = 32 * 1024 * 1024;

const cut = (v: unknown, max: number): string => (typeof v === "string" ? (v.length > max ? `${v.slice(0, max - 1)}…` : v) : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * A session as a server described it, taken apart and put together again: only what the list shows, in the shapes
 * and sizes it expects. Undefined for what isn't one. What a server sends is never passed on as it came.
 */
export function heardSession(v: unknown, kept = false): SessionSummary | undefined {
    const s = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    if (typeof s.id !== "string" || !/^[\w.-]{1,120}$/.test(s.id)) return undefined;
    const status = s.status === "running" || s.status === "waiting" || s.status === "error" ? s.status : "idle";
    return {
        id: s.id,
        cwd: cut(s.cwd, 400),
        projectName: cut(s.projectName, 100),
        ...(typeof s.from === "string" && s.from ? { from: cut(s.from, 400) } : {}),
        title: cut(s.title, 200),
        createdAt: num(s.createdAt),
        updatedAt: num(s.updatedAt),
        messages: num(s.messages),
        status,
        pinned: s.pinned === true,
        archived: s.archived === true,
        settled: s.settled === true,
        live: s.live === true,
        ...(isSnoozeTime(s.snoozedUntil) ? { snoozedUntil: s.snoozedUntil } : {}),
        ...(s.woke === true ? { woke: true as const } : {}),
        // As kept here (MachineWatch.resting), read back: not a server's to say.
        ...(kept && (s.away === "reconnecting" || s.away === "offline") ? { away: s.away } : {}),
        ...(s.neverSettle === true ? { neverSettle: true as const } : {}),
        ...(status === "idle" && s.stopped === true ? { stopped: true as const } : {}),
        ...(typeof s.model === "string" && s.model ? { model: cut(s.model, 100) } : {}),
        ...(status === "waiting" && (s.waitingKind === "permission" || s.waitingKind === "question" || s.waitingKind === "plan" || s.waitingKind === "secret" || s.waitingKind === "signin" || s.waitingKind === "confirm") ? { waitingKind: s.waitingKind } : {}),
        ...(typeof s.turnStartedAt === "number" && Number.isFinite(s.turnStartedAt) ? { turnStartedAt: s.turnStartedAt } : {}),
        ...(typeof s.seenAt === "number" && Number.isFinite(s.seenAt) ? { seenAt: s.seenAt } : {}),
        // Suggested tasks waiting: no more than a session may hold.
        ...(Number.isInteger(s.suggested) && (s.suggested as number) > 0 ? { suggested: Math.min(s.suggested as number, SUGGEST_LIMITS.pending) } : {}),
    };
}

/**
 * One change to a server's sessions: a session as it is now, the id of one that's gone from the server (`remove`),
 * of one that's still there and no longer among those kept here (`unlisted`: the list is only so long), or of one
 * deleted here while the server was away (`hidden`: not gone there yet, so what's kept of it, a draft, stays).
 */
export type SessionChange = { session: SessionSummary } | { remove: string } | { unlisted: string } | { hidden: string };


/** While a server installs a CLI (sync-install.ts), how often it's synced again to see it done. */
const INSTALL_RECHECK_MS = 20_000;

export class MachineWatch {
    private ws?: BoundedSocket;
    private sessions = new Map<string, SessionSummary>();
    /** The last lists before later events and local edits. Only the map is copied:
     * rows are replaced, never modified. Recheck rows edited before a restart. */
    private listBase?: { version: string; rows: Map<string, SessionSummary>; refresh?: string[] };
    private partial = false;
    private afterFront?: () => void;
    private state: MachineOverview["state"] = "connecting";
    private stopped = false;
    private tries = 0;
    private timer?: ReturnType<typeof setTimeout>;
    /** A try is under way: another isn't begun beside it. */
    private trying = false;

    constructor(
        readonly name: string,
        private o: {
            /** Where the server's Cavvy is and the sign-in for it, without starting anything there. `renew`: the last sign-in opened nothing. */
            /** It only ever waits for a connection that's coming back by itself: it doesn't hurry it. */
            reach: (renew: boolean) => Promise<ConnectResult | { status: "disconnected" }>;
            /** How it's reached changed, or its sessions were listed anew. */
            changed: () => void;
            /** One of its sessions changed, or went. */
            session?: (change: SessionChange, seq?: number) => void;
            notice: (n: MachineNotice) => void;
            /** What this machine lends the server's sessions (src/tools/lent.ts), said once the connection is up. */
            lends?: () => string[];
            /** This machine's own default permission mode: what its lent tools are held to there (tools/lent.ts lentMode). */
            lendMode?: () => string;
            /** The server's sessions whose pages are open in this machine's browser now. */
            browsing?: () => string[];
            /** Brings the server level with this machine's files and state (sync.ts, sync-state.ts). */
            sync?: (ask: (method: string, params: Record<string, unknown>) => Promise<unknown>) => Promise<SyncRunResult | void>;
            /**
             * Answers what a session on the server asks about the user's other machines' sessions (far-peers.ts
             * answerPeers): this one says so on connecting.
             */
            peers?: (op: string, params: Record<string, unknown>) => Promise<unknown>;
            /** Its own list of servers changed. */
            servers?: () => void;
            /** Runs a call of one of those, through this machine's own checks. */
            lend?: (call: LentCall, signal: AbortSignal) => Promise<LentResult>;
            retryMs?: number[];
            /** Reaching a local forwarder doesn't establish that the remote machine is available. */
            viaLocalPort?: boolean;
            /** Try again at once after losing a connection that had its list. */
            retryDropped?: () => boolean;
            /** Accept changes to the last list. On a first load, whether to ask for the first screen ahead. */
            resumeLists?: {
                front: () => boolean;
                /** With no version to ask from, let an open chat go first on a slow link. */
                beforeFull?: (knownRows: number) => Promise<void> | undefined;
            };
            idleRetryMs?: number;
            /**
             * Its sessions as last heard, kept from one run to the next: listed (none at work) while it can't be
             * reached, though it couldn't be from the start.
             */
            kept?: { read: () => unknown; write: (sessions: SessionSummary[], base?: { version: string; refresh: string[] }) => void };
            /** The changes made here while it couldn't be reached and not sent yet, kept from one run to the next. */
            pending?: { read: () => unknown; write: (changes: PendingChange[]) => void };
        },
    ) {}

    start() {
        if (this.o.pending && !this.pending.length) {
            const rows = this.o.pending.read();
            for (const v of Array.isArray(rows) ? rows.slice(-MAX_PENDING) : []) {
                const c = pendingChange(v);
                if (c) this.pending.push(c);
            }
        }
        if (this.o.kept && !this.sessions.size) {
            const saved = this.o.kept.read();
            const base = this.o.resumeLists && saved && typeof saved === "object" && !Array.isArray(saved)
                ? saved as { rows?: unknown; version?: unknown; refresh?: unknown } : undefined;
            const rows = base ? base.rows : saved;
            for (const v of Array.isArray(rows) ? rows.slice(0, 2 * HEARD) : []) {
                const s = heardSession(v, true);
                // shown() presents these as offline until the machine has answered.
                if (s) this.sessions.set(s.id, base ? s : this.resting(s));
            }
            if (base && Array.isArray(rows) && rows.length === this.sessions.size && listVersion(base.version)
                && Array.isArray(base.refresh) && base.refresh.length <= 32
                && base.refresh.every((id) => typeof id === "string" && /^[\w.-]{1,120}$/.test(id))) {
                const same = new Map(this.sessions);
                for (const id of base.refresh) same.delete(id);
                this.listBase = { version: base.version, rows: same, refresh: base.refresh };
            }
        }
        void this.attempt(false);
    }

    /**
     * A session as kept: none at work (what it was doing isn't known until the server says), and one that was, or
     * waited on the user, `away`: the server is being reached again, or not.
     */
    private resting(s: SessionSummary, away: NonNullable<SessionSummary["away"]> = "offline"): SessionSummary {
        const was = s.status === "running" || s.status === "waiting" || s.away !== undefined;
        if (s.status === "idle" && !s.live && s.away === (was ? away : undefined)) return s;
        const { away: _was, ...rest } = s;
        return { ...rest, status: "idle", live: false, waitingKind: undefined, turnStartedAt: undefined, ...(was ? { away } : {}) };
    }

    private keepList() {
        if (this.forgotten || !this.o.kept) return;
        const rows = [...this.sessions.values()], base = this.listBase;
        if (base && !this.partial) {
            // Keep one copy, including live status, and the ids that no longer match
            // the server's version. Even an edit undone meanwhile must be read back.
            const refresh = new Set(base.refresh);
            for (const s of rows) if (base.rows.get(s.id) !== s) refresh.add(s.id);
            for (const id of base.rows.keys()) if (!this.sessions.has(id)) refresh.add(id);
            // Bound the next upgrade. A busy list can always start again in full.
            if (refresh.size <= 32) return this.o.kept.write(rows, { version: base.version, refresh: [...refresh] });
        }
        this.o.kept.write(rows.map((s) => this.resting(s)));
    }

    /** Its sessions written down a moment after they change: one write for a burst of changes. */
    private keepTimer?: ReturnType<typeof setTimeout>;
    private keepSoon() {
        if (!this.o.kept || this.keepTimer || this.forgotten) return;
        this.keepTimer = setTimeout(() => {
            this.keepTimer = undefined;
            this.keepList();
        }, KEEP_MS);
        (this.keepTimer as { unref?: () => void }).unref?.();
    }

    /** The app's leaving the screen. It might not run the pending write. */
    keepNow() {
        if (!this.keepTimer) return;
        clearTimeout(this.keepTimer);
        this.keepTimer = undefined;
        this.keepList();
    }

    /** Something changed for this server (a window connected to it, it came back): tried now, not when the wait is over. */
    poke() {
        // Connected, or a connection is being opened: that one stands.
        if (this.stopped || this.ws) return;
        this.tries = 0;
        if (this.o.viaLocalPort && this.state === "unreachable") this.set("connecting");
        void this.attempt(false);
    }

    private isConnected(): boolean {
        return this.state === "connected";
    }

    /** Ensures the watch's WebSocket is connected (triggering a fresh attempt if needed) before returning. */
    async connectNow(timeoutMs = 15_000): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;
        const left = () => Math.max(0, deadline - Date.now());
        if (this.isConnected()) return true;
        if (this.stopped) return false;
        // Up to two passes: initial connect + optional one-time token renew on early close.
        for (let pass = 0; pass < 2 && left() > 0; pass++) {
            if (this.isConnected()) return true;
            if (this.stopped) return false;
            if (!this.ws) {
                if (!this.trying) {
                    this.tries = 0;
                    clearTimeout(this.timer);
                    void this.attempt(false);
                }
                if (this.attemptDone) await Promise.race([this.attemptDone, Bun.sleep(left())]);
            }
            if (this.isConnected()) return true;
            if (this.ws && this.wsReady && left() > 0) {
                await Promise.race([this.wsReady, Bun.sleep(left())]);
            }
            if (this.isConnected()) return true;
            if (!this.trying && !this.ws) break;
        }
        return this.isConnected();
    }

    /** Reading the connection alone doesn't have to prepare and sort the list. */
    get connectionState(): MachineOverview["state"] {
        return this.state;
    }
    get moreComing(): boolean { return this.partial; }

    /** The phone asked for a chat or went to the archive. The rest of the list can follow now. */
    finishList() { this.afterFront?.(); }

    /** Its sessions as last heard, archived ones among them, the most recent first. */
    overview(): MachineOverview {
        return { name: this.name, state: this.state, ...(this.partial && { partial: true }), sessions: [...this.sessions.values()].filter((s) => !this.deleting(s.id)).map((s) => this.shown(s)).sort((a, b) => b.updatedAt - a.updatedAt) };
    }

    /** Changes made here while the server couldn't be reached, oldest first: sent once it's back. */
    private pending: PendingChange[] = [];
    /** The one of those being sent now. */
    private sending?: PendingChange;
    private pendingTimer?: ReturnType<typeof setTimeout>;

    /** Deleted here, and not yet there. */
    private deleting(id: string): boolean {
        return this.pending.some((c) => c.method === "session.delete" && c.params.id === id);
    }

    private savePending() {
        if (!this.forgotten) this.o.pending?.write(this.pending);
    }

    /** Removed from this Cavvy: nothing waits for it, and nothing of it is written down again. */
    private forgotten = false;
    forget() {
        this.forgotten = true;
        this.listBase = undefined;
        this.pending = [];
        clearTimeout(this.pendingTimer);
        clearTimeout(this.keepTimer);
        this.keepTimer = undefined;
    }

    /** A session's row as it is now said again: hidden while it's being deleted. */
    private reshow(id: string) {
        const s = this.sessions.get(id);
        if (!s) return;
        this.say(this.deleting(id) ? { hidden: id } : { session: this.shown(s) }, true);
    }

    /** Done here at once, and sent to the server once it's back (or now, after those before it), in the order they were made. */
    private queue(c: PendingChange) {
        this.pending.push(c);
        this.savePending();
        this.reshow(c.params.id);
        void this.flush();
    }

    /** The changes made while the server was away, sent in order: until one can't be, for a reason of this machine's. */
    private async flush() {
        if (this.sending || !this.isConnected()) return;
        clearTimeout(this.pendingTimer);
        while (this.pending.length && this.isConnected() && !this.stopped) {
            const c = (this.sending = this.pending[0]!);
            // Once on its way, the server may have it whatever happens next (an answer lost, this app quit): an Undo
            // then brings it back there.
            if (c.method === "session.delete" && !c.tried) {
                c.tried = true;
                this.savePending();
            }
            let took: boolean;
            /** Refused because the server has no such session. */
            let missing = false;
            try {
                await this.request(c.method, c.params, MAX_ANSWER);
                took = true;
            } catch (e) {
                // Not now (it went away, it's busy): tried again later, in the same order.
                if (!(e as { theirs?: boolean }).theirs) {
                    this.sending = undefined;
                    if (this.isConnected() && !this.stopped) {
                        this.pendingTimer = setTimeout(() => void this.flush(), PENDING_RETRY_MS);
                        (this.pendingTimer as { unref?: () => void }).unref?.();
                    }
                    return;
                }
                // Refused there: the row shows what the server has.
                took = false;
                missing = (e as { code?: string }).code === "not_found";
            }
            this.sending = undefined;
            const id = c.params.id;
            const s = this.sessions.get(id);
            // A delete done there, or of a session it doesn't have.
            const gone = c.method === "session.delete" && (took || missing);
            if (took || gone) {
                // What it is there now, without waiting to hear it: the row doesn't go back and forth. Written down
                // before the change is let go, so a restart in between can't bring back what was.
                if (s && gone) this.sessions.delete(id);
                else if (s) this.sessions.set(id, changed(s, c));
                this.keepList();
            }
            this.pending = this.pending.filter((x) => x !== c);
            this.savePending();
            // Gone for good (said again if the server said so first, or of one not listed here), so a window forgets
            // what it kept of it, its draft. Else the row as it is (a delete refused for another reason: its draft stays).
            if (gone) this.say({ remove: id }, true);
            else this.reshow(id);
        }
    }

    /** The sessions there that wait for the user's answer on this machine (it lends them a tool, and asks first). */
    private asking = new Set<string>();

    /** A session as the list shows it now. */
    private shown(heard: SessionSummary): SessionSummary {
        // With the changes made here that the server doesn't have yet.
        let s = heard;
        for (const c of this.pending) if (c.params.id === s.id) s = changed(s, c);
        // While it isn't heard from, what it last said of a session at work would be a ring for news that isn't coming:
        // the row says it's away. Being reached again (or for the first time since this Cavvy started): "reconnecting".
        if (this.state !== "connected") return this.resting(s, this.state === "connecting" ? "reconnecting" : "offline");
        // Waiting, though the server doesn't know it: it's this machine that asks.
        return this.asking.has(s.id) && s.status !== "waiting" ? { ...s, status: "waiting", waitingKind: "permission" } : s;
    }

    /** This machine asks its user something for a session there (or no longer does): its row says it waits. */
    setAsking(id: string, on: boolean) {
        if (this.asking.has(id) === on) return;
        if (on) this.asking.add(id);
        else this.asking.delete(id);
        const s = this.sessions.get(id);
        if (s) this.say({ session: this.shown(s) });
    }

    /** Session changes told in this second (CHANGES_PER_SECOND). */
    private burst = { from: 0, told: 0 };

    /**
     * Tells one change, unless there are more in a second than a server's sessions ever change: then the list is told
     * anew, which is only so often (manager.ts). `own`: one of this machine's own changes (made here while the server
     * was away, or its outcome), always told by itself: the list alone wouldn't say a row was hidden or is gone for good.
     */
    private say(change: SessionChange, own = false, seq?: number) {
        // Removed from this Cavvy (and only kept open a moment to sign out there): its sessions aren't listed any more.
        if (this.forgotten) return;
        if (own) return this.o.session?.(change);
        const now = Date.now();
        if (now - this.burst.from >= 1000) this.burst = { from: now, told: 0 };
        if (++this.burst.told > CHANGES_PER_SECOND) return this.o.changed();
        this.o.session?.(change, seq);
    }

    /**
     * Makes room when a server has more sessions than are kept: those least recently at work go, the ones in play
     * and the archived alike. `told`: each is said to be out of the list (it isn't gone from the server).
     */
    private bound(told: boolean) {
        const over = this.sessions.size - 2 * HEARD;
        if (over <= 0) return;
        for (const s of [...this.sessions.values()].sort((a, b) => a.updatedAt - b.updatedAt).slice(0, over)) {
            this.sessions.delete(s.id);
            if (told) this.say({ unlisted: s.id });
        }
    }

    /** Calls waiting for the server's answer (call), by the id they were sent with. */
    private calls = new Map<number, { done: (r: { result?: unknown; error?: unknown }) => void; gone: () => void; timer: ReturnType<typeof setTimeout> }>();
    private nextId = 10;

    /**
     * Asks the server's Cavvy for one of the things a session's row offers (RELAYED_SESSION_METHODS), for a window that isn't on
     * that server. Its answer is passed on only if it's small; what went wrong, in a few of its words.
     */
    call(method: (typeof RELAYED_SESSION_METHODS)[number] | typeof RELAYED_ARCHIVE_OFFER, params: Record<string, unknown>): Promise<unknown> {
        const id = typeof params.id === "string" ? params.id : "";
        if (method === "session.snooze") {
            const problem = snoozeRequestProblem(params.until);
            if (problem) return Promise.reject(new Error(problem));
        }
        // Deleted here while the server was away, and brought back (Undo) before it was sent: it never goes.
        const undone = method === "session.restore" ? this.pending.find((c) => c !== this.sending && c.method === "session.delete" && c.params.id === id) : undefined;
        if (undone) {
            // Sent before without an answer, it may be done there: brought back there too, once it's reached.
            this.pending = this.pending.flatMap((c) => (c !== undone ? [c] : undone.tried ? [{ method: "session.restore" as const, params: { id } }] : []));
            this.savePending();
            this.reshow(id);
            return Promise.resolve(null);
        }
        // A session listed here, while the server can't be reached (or there are changes before it still to send):
        // done here now, and there once it's back. Archiving from here never removes a worktree, so there's nothing to ask first.
        const queued = QUEUED.find((m) => m === method);
        if ((queued || method === "session.archiveOffer") && this.sessions.has(id) && (!this.isConnected() || this.pending.length)) {
            if (queued === "session.snooze" && params.until !== null) {
                const row = this.shown(this.sessions.get(id)!);
                const problem = snoozeBlocked(row.status, row.archived);
                if (problem) return Promise.reject(new Error(problem));
            }
            if (queued && this.pending.length >= MAX_PENDING) return Promise.reject(new Error(`${this.name} isn't connected.`));
            if (queued) this.queue({ method: queued, params: { ...params, id } });
            return Promise.resolve(null);
        }
        // A title is a model's answer there: it can take a CLI's start and a reply.
        return this.request(method, params, MAX_ANSWER, method === "session.regenerateTitle" ? 75_000 : undefined);
    }

    /** Asks the server's Cavvy about its sessions, for an agent on another of the user's machines (src/server/far-peers.ts), or for a search here. */
    ask(method: "session.archive" | "session.archiveOffer" | "peers.list" | "peers.read" | "peers.send" | "peers.start" | "sessions.search" | "sessions.searchWarm" | "usage.summary" | "mcp.callback" | "sessions.trash" | "suggestions.list" | "phones.allow" | "phones.remove" | "phones.leave" | "team.place" | "team.repo" | "team.start" | "team.sync", params: Record<string, unknown>, ms?: number): Promise<unknown> {
        return this.request(method, params, PEERS_ANSWER, ms);
    }

    /** `ms`: how long it waits for the answer before it gives up (and the call's place is free again). */
    private request(method: string, params: Record<string, unknown>, maxAnswer: number, ms = REPLY_MS): Promise<unknown> {
        const ws = this.ws;
        if (!ws?.open || this.state !== "connected") return Promise.reject(new Error(`${this.name} isn't connected.`));
        if (this.calls.size >= MAX_CALLS) return Promise.reject(new Error(`${this.name} is still busy. Try again.`));
        const id = this.nextId++;
        const message = JSON.stringify({ id, method, params });
        return new Promise((resolve, reject) => {
            // A large one (files synced, 4 MB at a time) takes a while to send before there's any answer.
            const timer = setTimeout(() => {
                this.calls.delete(id);
                reject(new Error(`${this.name} didn't answer.`));
            }, ms + message.length / SLOW_BYTES_PER_MS);
            (timer as { unref?: () => void }).unref?.();
            this.calls.set(id, {
                timer,
                gone: () => reject(new Error(`${this.name} went away before it answered.`)),
                done: (r) => {
                    // Why, in a few of its words on one line (marked as its words, so they're shown as that server's),
                    // and its kind when it names one (a window treats some apart).
                    if ("error" in r) {
                        const error = failureFields(r.error);
                        const message = cut(error.message, 300).replace(/\s+/g, " ").trim() || "It didn't work.";
                        const code = typeof error.code === "string" && /^[a-z_]{1,40}$/.test(error.code) ? error.code : undefined;
                        // The phone can archive a session before opening it. Trust needs the exact folder
                        // the server asked for, which can differ from the worktree. Never shorten a path.
                        const folder = method === "session.archive" && code === "needs_trust" ? error.folder ?? undefined : undefined;
                        if (folder !== undefined && (typeof folder !== "string" || !folder || folder.includes("\0") || folder.length > MAX_ANSWER)) {
                            return reject(Object.assign(new Error("The folder to trust couldn't be read."), { theirs: true }));
                        }
                        return reject(Object.assign(new Error(message), { theirs: true }, code && { code }, folder && { folder }));
                    }
                    const result = r.result ?? null;
                    if (JSON.stringify(result).length > maxAnswer) return reject(new Error(`${this.name} answered with more than was asked for.`));
                    resolve(result);
                },
            });
            ws.send(message);
        });
    }

    /** A sync under way, and whether another was asked for meanwhile (it runs once this one ends). */
    private syncing?: Promise<SyncRunResult | undefined>;
    private syncAgain = false;
    private syncInfo: ServerSyncStatus = { state: "idle" };

    /** Latest sync status for this server. */
    syncStatus(): ServerSyncStatus {
        return this.syncInfo;
    }

    /** Timeout per sync RPC: state sync may clone a plugin repository on the server. */
    private syncAsk = (method: string, params: Record<string, unknown>) => this.request(method, params, SYNC_ANSWER, method === "sync.applyState" ? 90_000 : REPLY_MS);

    /** Set while the server installs a CLI: it's synced again then, to turn the CLI on once it's there. */
    private installTimer?: ReturnType<typeof setTimeout>;

    private recordSyncResult(r: SyncRunResult | void) {
        const state = r && typeof r === "object" ? r.state : undefined;
        clearTimeout(this.installTimer);
        this.installTimer = undefined;
        if (state?.installing?.length && !this.stopped) {
            this.installTimer = setTimeout(() => {
                this.installTimer = undefined;
                this.resync();
            }, INSTALL_RECHECK_MS);
            (this.installTimer as { unref?: () => void }).unref?.();
        }
        const st = state?.result;
        const missingClis = state?.missingClis ?? st?.missingClis;
        const needsSignIn = state?.needsSignIn ?? st?.needsSignIn;
        const warn = state?.unsupported ? `${this.name} runs an older Cavvy; update it to sync settings and providers.` : st?.warnings?.[0];
        this.syncInfo = {
            state: warn ? "error" : "synced",
            at: Date.now(),
            ...(warn ? { error: cut(warn, 200) } : {}),
            ...(missingClis?.length ? { missingClis } : {}),
            ...(needsSignIn?.length ? { needsSignIn } : {}),
        };
    }

    /**
     * Brings the server level with this machine (sync.ts, sync-state.ts): when the connection opens,
     * and when local files/settings/providers change. One at a time; asked for meanwhile, runs once more after.
     */
    resync() {
        if (!this.o.sync || this.state !== "connected") return;
        if (this.syncing) return void (this.syncAgain = true);
        this.syncInfo = { ...this.syncInfo, state: "syncing", error: undefined };
        this.syncing = this.o
            .sync(this.syncAsk)
            .then((r) => {
                this.recordSyncResult(r);
                return r ?? undefined;
            })
            .catch((e) => {
                this.syncInfo = { state: "error", at: Date.now(), error: cut((e as Error)?.message ?? String(e), 200) };
                return undefined;
            })
            .finally(() => {
                this.syncing = undefined;
                if (this.syncAgain) {
                    this.syncAgain = false;
                    this.resync();
                }
            });
    }

    /** Runs a sync now and resolves with its result (or rejects on error/disconnected). Serializes concurrent callers. */
    async syncNow(run?: (ask: (method: string, params: Record<string, unknown>) => Promise<unknown>) => Promise<SyncRunResult | void>): Promise<SyncRunResult | undefined> {
        const sync = run ?? this.o.sync;
        if (!sync) return undefined;
        if (!this.isConnected()) throw new Error(`${this.name} isn't connected.`);
        while (this.syncing) await this.syncing;
        if (!this.isConnected()) throw new Error(`${this.name} isn't connected.`);
        this.syncInfo = { ...this.syncInfo, state: "syncing", error: undefined };
        const tracked = sync(this.syncAsk).then(
            (r) => {
                this.recordSyncResult(r);
                return r ?? undefined;
            },
            (e) => {
                this.syncInfo = { state: "error", at: Date.now(), error: cut((e as Error)?.message ?? String(e), 200) };
                throw e;
            },
        );
        this.syncing = tracked.catch(() => undefined);
        try {
            return await tracked;
        } finally {
            this.syncing = undefined;
            if (this.syncAgain) {
                this.syncAgain = false;
                this.resync();
            }
        }
    }

    /** What this machine lends changed: said to the server on the connection there is, if any. */
    relend() {
        if (this.ws?.open) this.relendNow?.();
    }
    private relendNow?: () => void;

    /**
     * Said again only if it changed since it was last said: what this machine lends can change without the app hearing
     * of it (settings.json edited by hand). Checked when a window looks at one of the server's sessions.
     */
    relendIfChanged() {
        if (this.ws?.open && this.lentSaid !== `${(this.o.lends?.() ?? []).join()} ${this.o.lendMode?.() ?? "default"}`) this.relendNow?.();
    }
    /** What the server was last told this machine lends, and under which mode. */
    private lentSaid?: string;

    /** Tells the server whether this Mac currently has lent browser tabs open for `sessionId` (for other viewers). */
    setBrowsing(sessionId: string, open: boolean) {
        if (this.ws?.open && this.state === "connected") {
            this.ws.send(JSON.stringify({ id: this.nextId++, method: "offers.browsing", params: { sessionId, open } }));
        }
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.installTimer);
        clearTimeout(this.timer);
        clearTimeout(this.keepTimer);
        clearTimeout(this.pendingTimer);
        this.keepTimer = undefined;
        this.settleWs?.(false);
        this.settleWs = undefined;
        this.ws?.close();
    }

    private set(state: MachineOverview["state"]) {
        if (this.state === state) return;
        this.state = state;
        this.o.changed();
    }

    private attemptDone?: Promise<void>;
    private wsReady?: Promise<boolean>;
    private settleWs?: (ok: boolean) => void;

    private later(ms?: number) {
        if (this.stopped) return;
        const waits = this.o.retryMs ?? RETRY_MS;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.attempt(false), ms ?? waits[Math.min(this.tries, waits.length - 1)]);
        (this.timer as { unref?: () => void }).unref?.();
        if (ms === undefined) this.tries++;
    }

    private attempt(renew: boolean): Promise<void> {
        if (this.stopped || this.trying) return this.attemptDone ?? Promise.resolve();
        this.trying = true;
        clearTimeout(this.timer);
        const run = (async () => {
            try {
                const at = await this.o.reach(renew).catch((): ConnectResult => ({ status: "failed", problem: { message: "" } }));
                if (this.stopped) return;
                // Until the user opens it again, which pokes this.
                if (at.status === "disconnected") return this.set("disconnected");
                if (at.status !== "connected") {
                    // Stopped on purpose, or waiting for the user's word (its key, its version): theirs to change, from a
                    // window. Until then it's asked about again only now and then, in case it changed some other way.
                    this.set(at.status === "stopped" ? "stopped" : at.status === "failed" ? "unreachable" : "needs-you");
                    this.later(at.status === "failed" ? undefined : (this.o.idleRetryMs ?? IDLE_RETRY_MS));
                    return;
                }
                const wait = !this.listBase && this.o.resumeLists?.beforeFull?.(this.sessions.size);
                if (wait) {
                    await wait;
                    if (this.stopped) return;
                }
                this.listen(at.url, at.token, renew);
            } finally {
                this.trying = false;
            }
        })();
        this.attemptDone = run;
        return run;
    }

    /** When the last few notices of each sort were passed on (DONE_PER_MINUTE, ASKS_PER_MINUTE). */
    private said = { done: [] as number[], asks: [] as number[] };
    /** Asks were dropped since one was last passed on: said once, in one notice for them all. */
    private unsaid = false;

    /** Whether one more notice of this sort may be passed on now; counted when it may. */
    private maySay(sort: "done" | "asks"): boolean {
        const now = Date.now();
        const times = (this.said[sort] = this.said[sort].filter((t) => now - t < 60_000));
        if (times.length >= (sort === "done" ? DONE_PER_MINUTE : ASKS_PER_MINUTE)) return false;
        times.push(now);
        return true;
    }

    private listen(url: string, token: string, renewed: boolean) {
        // One connection at a time: an earlier one that's still there is let go, and isn't listened to any more.
        const before = this.ws;
        this.ws = undefined;
        this.afterFront = undefined;
        this.settleWs?.(false);
        this.wsReady = new Promise<boolean>((r) => {
            this.settleWs = r;
        });
        before?.close();
        let listed = false;
        /** Calls of tools this machine lends that are running here, by the server's id for each. */
        const lending = new Map<string, { stop: AbortController; kind: Lendable }>();
        /** The mode this machine last told the server its lent calls are held to (offers.set). */
        let sentMode: string | undefined;
        /** Requests from the server about sessions elsewhere (peers.call) being answered now. */
        let peersBusy = 0;
        /** The lists asked for when the connection opens: those in play, then the archived. */
        let archivedListed = false;
        /**
         * Changes to its sessions heard before its lists came: those after the lists were made go on top of them, as
         * the lists don't have them (every one, from a Cavvy that doesn't number them). Only so many are kept.
         */
        let early: Extract<ServerEvent, { type: "sessions.upsert" | "sessions.remove" }>[] = [];
        const list = (rows: unknown, archived: boolean) => {
            for (const v of Array.isArray(rows) ? rows.slice(0, HEARD) : []) {
                const s = heardSession(v);
                if (s && s.archived === archived) this.sessions.set(s.id, s);
            }
            // Bounded, whatever the server lists.
            this.bound(false);
        };
        /** Both lists are in, or the archived one is slow to come: the list is told. */
        let told: ReturnType<typeof setTimeout> | undefined;
        const answerTo = (callId: string, r: LentResult) => void (ws.open && ws.send(JSON.stringify({ id: this.nextId++, method: "offers.result", params: { callId, ...r } })));
        // What this machine lends changed while connected (Simulator or browser turned off/on, desktop app detached): the
        // server is told now. For any kind turned off, calls of that kind still waiting here are answered and given up.
        this.relendNow = () => {
            if (!listed || !this.o.lend) return;
            const kinds = this.o.lends?.() ?? [];
            for (const [callId, entry] of [...lending]) {
                if (!kinds.includes(entry.kind)) {
                    answerTo(callId, NOT_LENT[entry.kind]);
                    entry.stop.abort();
                    lending.delete(callId);
                }
            }
            if (ws.open) ws.send(JSON.stringify({ id: this.nextId++, method: "offers.set", params: { kinds, mode: (sentMode = (this.o.lendMode?.() ?? "default")) } }));
            this.lentSaid = `${kinds.join()} ${sentMode}`;
        };
        const timeout = setTimeout(() => ws.close(), FIRST_REPLY_MS);
        /** A session there changed, or went. */
        const sessionChanged = (ev: Extract<ServerEvent, { type: "sessions.upsert" | "sessions.remove" }>) => {
            if (ev.type === "sessions.upsert") {
                const s = heardSession(ev.session);
                if (!s) return;
                this.sessions.delete(s.id);
                this.sessions.set(s.id, s);
                if (!this.deleting(s.id)) this.say({ session: this.shown(s) }, false, ev.seq);
                // Bounded, whatever the server sends.
                this.bound(true);
                this.keepSoon();
            } else if (typeof ev.id === "string" && this.sessions.delete(ev.id)) {
                this.say({ remove: ev.id });
                this.keepSoon();
            }
        };
        const heard = (text: string) => {
            if (this.ws !== ws) return;
            let msg: { id?: unknown; result?: unknown; event?: ServerEvent } | null;
            try {
                msg = JSON.parse(text);
            } catch {
                return;
            }
            // Whatever it is, it's a server's to choose: anything that isn't what's expected is passed over.
            if (!msg || typeof msg !== "object") return;
            if (msg.id === 1 || msg.id === 3) {
                if (listed) return;
                // A Cavvy from before sessions.lists: each list asked for (3, then 2), as before.
                if (msg.id === 1 && (msg as { error?: { code?: unknown } }).error?.code === "unknown_method") return void ws.send(JSON.stringify({ id: 3, method: "sessions.list", params: { limit: HEARD } }));
                const both = msg.id === 1 && msg.result && typeof msg.result === "object" ? (msg.result as Partial<SessionLists>) : undefined;
                if (both?.partial && (!front || this.partial || both.changes)) return ws.close();
                const changes = both?.changes;
                if (changes) {
                    const base = this.listBase;
                    if (!base || changes.from !== base.version || !Array.isArray(changes.removed) || changes.removed.length > 2 * HEARD) {
                        // No matching list here. Keep showing what we have and ask in full.
                        this.listBase = undefined;
                        return ws.close();
                    }
                    this.sessions = new Map(base.rows);
                    for (const id of changes.removed) if (typeof id === "string") this.sessions.delete(id);
                } else this.sessions.clear();
                list(both ? both.sessions : msg.result, false);
                if (both) {
                    list(both.archived, true);
                    archivedListed = true;
                }
                this.listBase = this.o.resumeLists && listVersion(both?.version) ? { version: both.version, rows: new Map(this.sessions) } : undefined;
                this.partial = both?.partial === true;
                if (this.partial) {
                    // On a slow link, starting a large download just ahead of a tap
                    // can hold the chat up for seconds. Let a session.open go first,
                    // then follow it at once. If nobody taps, wait at most two first
                    // screen trips (100–750 ms). Keep buffering events meanwhile.
                    this.afterFront = () => {
                        if (this.ws !== ws) return;
                        this.afterFront = undefined;
                        clearTimeout(told);
                        ws.send(request(false));
                    };
                    const delay = Math.min(750, Math.max(100, 2 * (performance.now() - started)));
                    told = setTimeout(this.afterFront, delay);
                    this.set("connected");
                    return;
                }
                this.afterFront = undefined;
                clearTimeout(timeout);
                clearTimeout(told);
                listed = true;
                this.tries = 0;
                this.state = "connected";
                this.settleWs?.(true);
                this.settleWs = undefined;
                const seq = typeof both?.seq === "number" ? both.seq : undefined;
                for (const ev of early) if (seq === undefined || typeof ev.seq !== "number" || ev.seq > seq) sessionChanged(ev);
                early = [];
                if (both) {
                    this.o.changed();
                    this.keepSoon();
                } else {
                    // Told once the archived are in too (they come at once), so a window's archived rows aren't dropped and put back.
                    told = setTimeout(() => this.ws === ws && this.o.changed(), ARCHIVED_MS);
                    (told as { unref?: () => void }).unref?.();
                    ws.send(JSON.stringify({ id: 2, method: "sessions.list", params: { limit: HEARD, archived: true } }));
                }
                const kinds = this.o.lends?.() ?? [];
                if (kinds.length && this.o.lend) ws.send(JSON.stringify({ id: this.nextId++, method: "offers.set", params: { kinds, mode: (sentMode = (this.o.lendMode?.() ?? "default")) } }));
                this.lentSaid = kinds.length && this.o.lend ? `${kinds.join()} ${sentMode}` : ` ${this.o.lendMode?.() ?? "default"}`;
                // And the sessions whose pages are open here still: the server forgot them with the connection before.
                if (kinds.includes("browser") && this.o.lend) for (const sessionId of this.o.browsing?.() ?? []) ws.send(JSON.stringify({ id: this.nextId++, method: "offers.browsing", params: { sessionId, open: true } }));
                this.resync();
                // What was changed here while it was away.
                void this.flush();
                if (this.o.peers) ws.send(JSON.stringify({ id: this.nextId++, method: "peers.hub", params: {} }));
                return;
            }
            if (msg.id === 2) {
                if (!listed || archivedListed) return;
                archivedListed = true;
                list(msg.result, true);
                clearTimeout(told);
                this.o.changed();
                this.keepSoon();
                return;
            }
            if (typeof msg.id === "number") {
                const call = this.calls.get(msg.id);
                if (!call) return;
                this.calls.delete(msg.id);
                clearTimeout(call.timer);
                return call.done(msg as { result?: unknown; error?: unknown });
            }
            const ev = msg.event;
            if (!ev || typeof ev !== "object") return;
            if (!listed) {
                if ((ev.type === "sessions.upsert" || ev.type === "sessions.remove") && early.length < HEARD) early.push(ev);
                return;
            }
            if (ev.type === "sessions.upsert" || ev.type === "sessions.remove") sessionChanged(ev);
            else if (ev.type === "notify") {
                const kind = KINDS.find((k) => k === ev.kind);
                if (!kind || typeof ev.sessionId !== "string" || !/^[\w.-]{1,120}$/.test(ev.sessionId)) return;
                // Turns ending and sessions asking are counted apart: a run of the first can't use up the second,
                // which the user is waited on for.
                const asks = kind === "permission" || kind === "question" || kind === "plan";
                if (this.maySay(asks ? "asks" : "done")) {
                    this.o.notice({ sessionId: ev.sessionId, kind, title: cut(ev.title, 120), body: cut(ev.body, 200) });
                    if (asks) this.unsaid = false;
                } else if (asks && !this.unsaid) {
                    // Past what's passed on one by one: said once that there are more, so none waits unseen.
                    this.unsaid = true;
                    this.o.notice({ sessionId: "", kind: "question", title: "More sessions need you", body: "" });
                }
            } else if (ev.type === "offers.call") {
                // What this machine lends is asked for by a session there. Whatever is wrong with a call, it's
                // answered: nothing there waits on a call that was only dropped here.
                if (!this.o.lend || typeof ev.callId !== "string" || ev.callId.length > 100 || lending.has(ev.callId)) return;
                const callId = ev.callId;
                const answer = (r: LentResult) => answerTo(callId, r);
                // Removed here, its connection only finishing up (keys being taken off it): nothing more runs for it.
                if (this.forgotten) return answer({ text: `${this.name} was removed from the user's Mac, so nothing more runs there.`, isError: true });
                const session = ev.session && typeof ev.session === "object" ? ev.session : ({} as { id?: unknown; title?: unknown });
                if (typeof ev.tool !== "string" || typeof session.id !== "string" || !/^[\w.-]{1,120}$/.test(session.id)) return answer({ text: "That call isn't one your Mac takes.", isError: true });
                const input = ev.input && typeof ev.input === "object" && !Array.isArray(ev.input) ? ev.input : {};
                if (JSON.stringify(input).length > LENT_INPUT) return answer({ text: "That call's input is too long for your Mac to take.", isError: true });
                const toolName = ev.tool.slice(0, 100);
                const kind = lendKind(toolName);
                if (!kind) return answer({ text: `${toolName.slice(0, 40)} isn't something your Mac lends.`, isError: true });
                // Only so many at once per kind: a server gone wrong can't have calls here without end.
                const limit = LENT_AT_ONCE[kind];
                let activeOfKind = 0;
                for (const entry of lending.values()) if (entry.kind === kind) activeOfKind++;
                if (activeOfKind >= limit) return answer({ text: `Your Mac is still on ${limit} other calls from this machine (it may be waiting for the user's answer there). Wait for them, then try again.`, isError: true });
                // What's lent may have changed since the connection was made (turned off or desktop host detached): said,
                // so sessions there stop being offered what can't run.
                const kinds = this.o.lends?.() ?? [];
                if (!kinds.includes(kind)) {
                    // The answer first: saying it's no longer lent ends every call of that kind this machine still has there.
                    answer(NOT_LENT[kind]);
                    ws.send(JSON.stringify({ id: this.nextId++, method: "offers.set", params: { kinds, mode: (sentMode = (this.o.lendMode?.() ?? "default")) } }));
                    return void (this.lentSaid = `${kinds.join()} ${sentMode}`);
                }
                // A server older than the mode it decides lent calls under: it may have let one through that this
                // machine's own mode would ask about.
                if (typeof ev.mode !== "string") return answer({ text: `Cavvy on ${this.name} is too old to run this on the user's Mac. Ask the user to update it from the Cavvy app on their Mac: on a new session, the list of machines has an update button next to ${this.name}.`, isError: true });
                // Decided there under another default mode than this machine's now (changed in the terminal's /config, or
                // the call was on its way when it changed): decided again there, under this one.
                const mode = (this.o.lendMode?.() ?? "default");
                if (ev.mode !== mode) {
                    answer({ text: "Your Mac's permission mode just changed. Call it again.", isError: true });
                    if (mode !== sentMode) {
                        ws.send(JSON.stringify({ id: this.nextId++, method: "offers.set", params: { kinds, mode: (sentMode = mode) } }));
                        this.lentSaid = `${kinds.join()} ${sentMode}`;
                    }
                    return;
                }
                const stop = new AbortController();
                lending.set(callId, { stop, kind });
                const call: LentCall = { tool: toolName, input, session: { id: session.id, title: cut(session.title, 80) } };
                void this.o
                    .lend(call, stop.signal)
                    .catch((e): LentResult => ({ text: `It couldn't be run on your Mac: ${cut((e as Error).message, 300)}`, isError: true }))
                    .then((r) => {
                        lending.delete(callId);
                        // Given up there meanwhile, or the connection is another one now: nobody waits for it.
                        if (!stop.signal.aborted) answer(r);
                    });
            } else if (ev.type === "peers.call") {
                // Answered whatever it asks, so nothing there waits on a request only dropped here.
                const callId = typeof ev.callId === "string" && ev.callId.length <= 100 ? ev.callId : undefined;
                if (!callId || !this.o.peers) return;
                const params = ev.params && typeof ev.params === "object" && !Array.isArray(ev.params) ? (ev.params as Record<string, unknown>) : {};
                const reply = (r: { result: unknown } | { error: string }) => ws.open && ws.send(JSON.stringify({ id: this.nextId++, method: "peers.result", params: { callId, ...r } }));
                // Removed here, its connection only finishing up.
                const gone = `${this.name} was removed from the user's Mac, so it isn't answered there.`;
                if (this.forgotten) return void reply({ error: gone });
                // A few at a time from one server: each may read sessions' history here.
                if (peersBusy >= PEERS_AT_ONCE) return void reply({ error: "Cavvy on your computer is busy with other requests from this server. Try again in a moment." });
                peersBusy++;
                void this.o
                    .peers(typeof ev.op === "string" ? ev.op : "", params)
                    .then(
                        (result) => ({ result: result ?? null }),
                        (e) => ({ error: cut((e as Error).message, 1000) }),
                    )
                    .then((r) => {
                        peersBusy--;
                        reply(this.forgotten ? { error: gone } : r);
                    });
            } else if (ev.type === "servers.changed") {
                this.o.servers?.();
            } else if (ev.type === "offers.cancel") {
                if (typeof ev.callId === "string") lending.get(ev.callId)?.stop.abort();
            }
        };
        const front = !this.sessions.size && !this.listBase && this.o.resumeLists?.front() === true;
        const started = front ? performance.now() : 0;
        const request = (first: boolean) => JSON.stringify({
            id: 1, method: "sessions.lists", params: {
                limit: HEARD,
                ...(this.o.resumeLists && { since: this.listBase?.version ?? "", refresh: this.listBase?.refresh }),
                ...(first && { front: true }),
            },
        });
        const ask = request(front);
        const ws = openBoundedSocket({
            port: Number(new URL(url).port),
            path: RPC_PATH,
            protocols: socketProtocols(token),
            maxMessage: MAX_MESSAGE,
            maxPerMinute: MAX_PER_MINUTE,
            // What this machine lends is answered with what was asked for, a picture of a screen among it: that may
            // wait to go out, where otherwise this end says next to nothing.
            ...(this.o.lend ? { maxUnsent: LENT_UNSENT } : {}),
            first: ask,
            ...(this.o.viaLocalPort && { waiting: () => !listed || this.calls.size > 0 }),
            onOpen: () => ws.send(ask),
            onMessage: (text) => {
                try {
                    heard(text);
                } catch {
                    // Nothing a server sends may bring this machine's Cavvy down.
                }
            },
            onClose: (why) => {
                clearTimeout(timeout);
                clearTimeout(told);
                // Whoever asked can't be answered any more.
                for (const entry of lending.values()) entry.stop.abort();
                lending.clear();
                if (this.ws !== ws) return;
                this.afterFront = undefined;
                // Nor can what a window asked of a session there be answered.
                for (const [id, call] of this.calls) {
                    this.calls.delete(id);
                    clearTimeout(call.timer);
                    call.gone();
                }
                this.ws = undefined;
                this.settleWs?.(false);
                this.settleWs = undefined;
                if (this.stopped) return;
                // On a phone, reaching the local port doesn't mean the machine
                // answered. After the fresh sign-in also fails, stop showing
                // Loading between attempts. Keep retrying in the background.
                const failed = this.o.viaLocalPort && !listed && (renewed || this.state === "unreachable");
                this.set(why === "too-much" || failed ? "unreachable" : "connecting");
                // More than a list of sessions ever is: not read, and this server isn't listened to for a while.
                if (why === "too-much") this.later(this.o.idleRetryMs ?? IDLE_RETRY_MS);
                // Closed before it answered once: the sign-in may be one the server has forgotten. A new one, once.
                else if (!listed && !renewed) void this.attempt(true);
                else if (listed && this.o.retryDropped?.()) this.later(0);
                else this.later();
            },
        });
        this.ws = ws;
    }
}
