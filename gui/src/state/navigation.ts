import { batch, createEffect, createRoot } from "solid-js";
import { RpcError } from "../lib/rpc";
import { dropLink, LinkError } from "../lib/machine-links";
import { machine } from "../lib/platform";
import { DelayedPending } from "../lib/delayed-pending";
import { safeRenderText } from "../lib/render-error";
import { jumpTarget, setFindOpen, setJumpTarget } from "./ui";
import { serversUi, rpc, away, awayOn, rowOf, machineOf, awayMachine, overLink, sameMachine, rpcFor, app, setApp, markSeen, opening, openFresh, requestTrust, type SessionHandle } from "./app";
import { reportError } from "./toasts";
import { homeFolderOf, handles, adopt, dropHandle, forksMaking, wasDeleted } from "./handles";
import { forgetSession, upsertSession, upsertsDue, upsertsFirst } from "./sessions";
import { heldLinks, linkFor, linked } from "./machines";

/** The last row the pointer came to (warmFor): coming to it again asks nothing more. */
let warmed: string | undefined;
let warmTimer: ReturnType<typeof setTimeout> | undefined;
/** How long the pointer rests on a row before its session is fetched: longer than passing over it on the way elsewhere. */
const WARM_OPEN_MS = 120;
/**
 * The pointer is on a session's row: one of another machine's, its machine is connected to now, so a click opens it
 * without waiting for that too (an address and a sign-in, then the connection: rounds trips before its own). Across a
 * network, the session itself is fetched too once the pointer rests there: the click shows it at once, where it waited
 * a round trip and its turns (on a phone's link, a second and more).
 */
export function warmFor(id: string) {
    if (id === warmed) return;
    warmed = id;
    clearTimeout(warmTimer);
    if (handles.has(id) || openingNow.has(id)) return;
    const at = app.sessions.find((s) => s.id === id);
    if (!at) return;
    const elsewhere = at.machine !== machine;
    const on = at.machine;
    const reached =
        elsewhere && !away.has(id)
            ? linkFor(on).then(
                  () => true,
                  () => {
                      // Not reached: it isn't kept trying for a row only pointed at. A click tries again, and says why.
                      if (![...awayOn.values()].includes(on ?? "") && !heldLinks.has(on ?? "")) dropLink(on);
                      return false;
                  },
              )
            : Promise.resolve(true);
    // This window's own, on this computer: opened as quickly when it's clicked.
    if (!elsewhere && !overLink(id)) return;
    warmTimer = setTimeout(
        () =>
            void reached.then((ok) => {
                if (!ok || warmed !== id || handles.has(id)) return;
                // Failing here says nothing: the click asks again, and says why.
                void (elsewhere ? openBeside(id) : openSession(id)).catch(() => undefined);
            }),
        WARM_OPEN_MS,
    );
}

/** Each open under way: one asked for again meanwhile (the other of two side by side, state/split.ts) waits for it. */
const openingNow = new Map<string, Promise<SessionHandle>>();

export function openSession(id: string): Promise<SessionHandle> {
    const h = handles.get(id);
    if (h) {
        h.lastUsed = Date.now();
        return Promise.resolve(h);
    }
    const going = openingNow.get(id);
    if (going) return going;
    const opened = openNow(id);
    openingNow.set(id, opened);
    const done = () => { if (openingNow.get(id) === opened) openingNow.delete(id); };
    opened.then(done, done);
    return opened;
}

async function openNow(id: string): Promise<SessionHandle> {
    // Asked for already, with the lists (openAhead): that answer, whatever it was.
    const early = aheadFor(id);
    if (early) {
        ahead = undefined;
        const taken = await early;
        // Let go since (the server had it opened again, and that was refused): it's asked for anew.
        if (handles.get(id) === taken) return taken;
    }
    return adopt(await openFresh(id));
}

/**
 * The session a window loads on, asked for while its lists load, not after them: over a network that's a wait
 * less before it shows (measured on a server 40 ms away: 99 ms of 342). It's taken in as it arrives, so nothing it
 * streams meanwhile is missed, and its conversation is in the window from then on. What opening it also does
 * (it's marked seen, its folder becomes the window's, a failure is shown) waits for the lists, as before
 * (restoreActiveSession).
 *
 * The answer belongs to the connection that asked: one from before a reconnect, or left over from a start that
 * failed, is nobody's.
 */
let ahead: { id: string; connection: number; opened: Promise<SessionHandle> } | undefined;
const aheadFor = (id: string | undefined) => (ahead && ahead.id === id && ahead.connection === connectionVersion ? ahead.opened : undefined);
export function openAhead() {
    ahead = undefined;
    const id = app.activeId;
    // Another machine's is opened over a connection of its own (activate).
    if (!id || handles.has(id) || machineOf(id) !== machine) return;
    const opened = openFresh(id).then(adopt);
    // Its failure is restoreActiveSession's to show.
    opened.catch(() => undefined);
    ahead = { id, connection: connectionVersion, opened };
}

let openingVersion = 0;
let connectionVersion = 0;
let openingConnection = 0;

export function connectionOpened() {
    connectionVersion++;
}

export function cancelAhead() {
    ahead = undefined;
}

const pending = new DelayedPending(() => {
    if (app.opening) setApp("opening", "visible", true);
});
// Home, imports, deletion and other direct navigation also invalidate an open.
createRoot(() => createEffect(() => {
    if (app.opening && app.opening.id !== app.activeId) {
        openingVersion++;
        pending.cancel();
        setApp("opening", undefined);
    }
}));

/** Fork a session at the end of the turn `turn` of its prompt `index` (shown as `text`), and show the fork. */
export async function forkSession(id: string, at: { index: number; text: string; turn: string }): Promise<SessionHandle> {
    const snap = await rpc.call("session.fork", { ...opening(id), id, ...at, soon: true });
    sameMachine(id, snap.state.id);
    const h = adopt(snap);
    // Its row too, selected as it's shown, until the server lists it: the original's, as the fork starts.
    const o = snap.making ? [...app.sessions, ...app.archived].find((s) => s.id === id) : undefined;
    if (o && !upsertsDue.has(h.id) && !app.sessions.some((s) => s.id === h.id)) {
        const { run: _r, waitingKind: _w, turnStartedAt: _t, ...kept } = o;
        upsertSession({ ...kept, id: h.id, title: snap.state.title ?? o.title, createdAt: snap.state.createdAt, updatedAt: Date.now(), status: "idle", pinned: false, archived: false, settled: false, live: true, making: true });
    }
    await activate(h.id);
    if (!snap.making) return h;
    // Shown as it will be while it's made; opened (watched) once it is, its turns taking the place of those shown.
    // Returns then, so what says it's forked says so once it is. Failing, the window goes back to the original.
    forksMaking.set(h.id, id);
    try {
        const made = await openFresh(h.id);
        if (handles.get(h.id) === h) adopt(made);
        // The server's row takes its place as it's listed; one not listed yet is no longer being made.
        upsertsFirst();
        setApp("sessions", (s) => s.id === h.id && !!s.making, "making", undefined);
        return h;
    } catch (e) {
        upsertsFirst();
        setApp("sessions", (l) => (l.some((s) => s.id === h.id && s.making) ? l.filter((s) => !(s.id === h.id && s.making)) : l));
        if (handles.get(h.id) === h) {
            dropHandle(h.id);
            if (app.activeId === h.id) void activate(id);
        }
        throw e;
    } finally {
        forksMaking.delete(h.id);
    }
}

/**
 * Opens a session without showing it in the main view (the one beside it in a split, Panes): one of another
 * machine's over the connection to it, made first if it isn't.
 */
export async function openBeside(id: string): Promise<SessionHandle> {
    const on = machineOf(id);
    if (on !== machine && !away.has(id)) linked(id, on, await linkFor(on));
    return openSession(id);
}

/** Show a session in the main view. Select immediately; only the newest request may finish navigation. */
export async function activate(id: string | undefined, cwd?: string) {
    // One on another machine: opened here, over a connection to that machine's Cavvy (linkFor), as one of the window's
    // own is. (The window went there instead, loading again: 0.5-0.8 s each way, its sessions opened afresh each time.)
    const on = id ? machineOf(id) : machine;
    const elsewhere = id !== undefined && on !== machine && !away.has(id);
    if (jumpTarget() && jumpTarget()!.sessionId !== id) setJumpTarget(undefined);
    if (id !== app.activeId) setFindOpen(false);
    pending.cancel();
    const version = ++openingVersion;
    const cached = id ? handles.get(id) : undefined;
    if (cached) {
        // Preserve the mounted view (pagination, scroll, drafts) when picking it again.
        // Cached navigation never needs a loading screen, even for another session.
        cached.lastUsed = Date.now();
        batch(() => {
            setApp("activeId", id);
            setApp("opening", undefined);
            if (cached.view.state.cwd) setApp("homeCwd", homeFolderOf(cached.id, cached.view.state.cwd));
            markSeen(cached.id);
        });
        return;
    }
    const connection = openingConnection = connectionVersion;
    // A pick that turns out to be gone (a stale search hit) goes back to where you were.
    const prior = app.activeId && app.activeId !== id ? { id: app.activeId, cwd: app.homeCwd } : undefined;
    // Restoring the selection after a reload is silent; a pick says why it went nowhere.
    const picked = app.activeId !== id;
    batch(() => {
        setApp("activeId", id);
        setApp("opening", id ? { id, visible: false, error: undefined } : undefined);
        const row = rowOf(id);
        const where = row?.from ?? row?.cwd ?? cwd;
        if (where) setApp("homeCwd", where);
    });
    if (!id) return;
    const project = app.homeCwd;
    const current = () => version === openingVersion && connection === connectionVersion && app.activeId === id && app.homeCwd === project;
    pending.start();
    try {
        if (elsewhere) {
            const link = await linkFor(on);
            if (!current()) return;
            linked(id, on, link);
        }
        const h = await openSession(id);
        if (!current()) return;
        await pending.finish();
        if (!current()) return;
        batch(() => {
            setApp("opening", undefined);
            if (h.view.state.cwd) setApp("homeCwd", homeFolderOf(id, h.view.state.cwd));
            markSeen(id);
        });
    } catch (e) {
        if (!current()) return;
        await pending.finish();
        if (!current()) return;
        if (e instanceof RpcError && e.code === "not_found") {
            forgetSession(id);
            if (picked) reportError(e);
            if (prior && handles.has(prior.id)) batch(() => {
                setApp("activeId", prior.id);
                if (prior.cwd) setApp("homeCwd", prior.cwd);
            });
            else if (prior && !wasDeleted(prior.id)) void activate(prior.id, prior.cwd);
            return;
        }
        // That machine needs the user's word first (its host key, an update, starting its Cavvy): the window goes
        // there, where it's asked (lib/machines.ts), and opens the session once it's given.
        if (e instanceof LinkError && e.problem && e.problem.status !== "failed") {
            setApp("opening", undefined);
            return void serversUi().then((m) => m.switchMachine(on, id), reportError);
        }
        const error = safeRenderText(e instanceof Error ? e.message : String(e));
        setApp("opening", { id, visible: true, error: error || "Opening failed. Try again." });
        if (e instanceof RpcError && e.code === "needs_trust" && project) {
            // The folder the server names (the repository, for its worktree made again): only trusting it lets Git go on.
            // Else the folder it works in, which may not be Home's (a worktree of its own outside the project).
            const own = rowOf(id)?.cwd;
            requestTrust(e.folder ?? own ?? project, () => { if (current()) void activate(id, project); }, e.folder ? "agent" : undefined, e.folder ? e.message : undefined, rpcFor(id), awayMachine(id));
        }
        if (jumpTarget()?.sessionId === id) setJumpTarget(undefined);
    }
}

/** Restore only after bootstrap. Lists are capped, so absence is not deletion. */
export async function restoreActiveSession() {
    const id = app.activeId;
    // One asked for ahead is here already, and still to be shown as opened.
    const early = Boolean(aheadFor(id));
    if (!early || handles.has(id!)) ahead = undefined;
    if (!id || (handles.has(id) && !app.opening && !early)) return;
    // A request from a previous connection may still be waiting out its spinner.
    // Supersede it rather than letting its disconnected result win after bootstrap.
    if (app.opening?.id === id && !app.opening.error && openingConnection === connectionVersion) return;
    await activate(id, app.homeCwd);
}
