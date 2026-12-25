import { batch } from "solid-js";
import { reconcile } from "solid-js/store";
import type { ServerEvent, SessionSummary } from "@shared/protocol";
import { type Rpc, RpcError } from "../lib/rpc";
import { machine } from "../lib/platform";
import { listChanges } from "../lib/list-changes";
import { paths } from "./filelinks";
import { afterFailedReopen } from "../lib/reopen";
import { jumpTarget, setJumpTarget } from "./ui";
import { orderSessions } from "../lib/session-order";
import { composerStorage } from "../lib/drafts";
import { composerDrafts, composerStashes } from "../lib/composer-draft";
import { rpc, homeCwdAfter, app, setApp, saveSeen, markSeen, opening, type SessionHandle } from "./app";
import { handles, setHandleVersion, adopt, caughtUp, letGo, dropHandle, forksMaking, deleted, setSessionPresenceVersion, sessionPresent } from "./handles";

/**
 * Sessions the list had working that come back stopped (the server was stopped or died while they worked, and was
 * started again): news, as a turn that ended while you were elsewhere is, even when nothing was written since you
 * last looked (the row says "Stopped").
 */
function noteStopped(next: readonly SessionSummary[]) {
    let was: Map<string, SessionSummary> | undefined;
    for (const s of next) {
        if (!s.stopped || s.status !== "idle" || s.id === app.activeId) continue;
        was ??= new Map(app.sessions.map((x) => [x.id, x]));
        const before = was.get(s.id);
        if (before?.status !== "running" && before?.status !== "waiting") continue;
        const seen = app.seen[s.id];
        if (seen === undefined || s.updatedAt <= seen + 1500) markSeen(s.id, s.updatedAt - 1501);
    }
}

export function isUnread(s: SessionSummary): boolean {
    if (s.id === app.activeId || s.status === "running") return false;
    // As its machine says (every window shows it the same), else as this window last saw it (a Cavvy before seenAt).
    const seen = s.seenAt ?? app.seen[s.id];
    return seen !== undefined ? s.updatedAt > seen + 1500 : false;
}

// ---------------------------------------------------------------------------
// Lists

/**
 * The sessions on the user's other machines, where this Cavvy has servers: listed with this machine's own, each
 * with the machine it's on (`list`: components/OtherMachines.tsx keeps them, and adds and removes one as it
 * changes). And `shown`: one of the window's own as its row shows it, when more is known of it than the machine
 * it's on says (lib/lent.ts, in a window on a server).
 */
export const others: { list?: () => SessionSummary[]; shown?: (s: SessionSummary) => SessionSummary } = {};
/** A session of the window's own machine, as the list holds it: with that machine, when it's a server. */
export const own = (s: SessionSummary): SessionSummary => {
    const row = machine ? { ...s, machine } : s;
    return others.shown?.(row) ?? row;
};

/** Changes to the window's own sessions heard while their lists are on their way (refreshSessions). */
export const ownChanges = listChanges<Extract<ServerEvent, { type: "sessions.upsert" | "sessions.remove" }>>();

/**
 * `link`'s sessions and its archived ones, with the last change to them it sent before they were made (undefined
 * from a Cavvy before sessions.lists, which is asked for each list).
 */
export async function listsOf(link: Rpc): Promise<{ sessions: SessionSummary[]; archived: SessionSummary[]; seq?: number }> {
    try {
        return await link.call("sessions.lists", { limit: 300 });
    } catch (e) {
        if (!(e instanceof RpcError) || e.code !== "unknown_method") throw e;
    }
    const [sessions, archived] = await Promise.all([link.call("sessions.list", { limit: 300 }), link.call("sessions.list", { limit: 300, archived: true })]);
    return { sessions, archived };
}

export async function refreshSessions() {
    const markers = new Map(deleted);
    const [lists, after] = await ownChanges.during(() => listsOf(rpc), (l) => l.seq).catch((e) => {
        setApp("sessionsError", true);
        throw e;
    });
    // With rows to check against the session on screen, the check that they agree starts (lib/row-check.ts: once, as it loads).
    void import("../lib/row-check");
    // What changed after the lists were made, each session as it was last heard of: in their place. (One removed
    // meanwhile is out already: it's in `deleted`.)
    const newer = new Map<string, SessionSummary>();
    for (const ev of after) {
        if (ev.type === "sessions.upsert") newer.set(ev.session.id, ev.session);
        else newer.delete(ev.id);
    }
    const heard = [lists.sessions, lists.archived].map((rows) => rows.filter((s) => !newer.has(s.id)));
    for (const s of newer.values()) heard[s.archived ? 1 : 0]!.push(s);
    // A list confirms a missed restore, but cannot undo a deletion that happened
    // while either request was in flight (including a second deletion after Undo).
    const [list, archived] = heard.map((rows) => rows.filter((s) => !deleted.has(s.id) || deleted.get(s.id) === markers.get(s.id)).map(own)) as [SessionSummary[], SessionSummary[]];
    // The other machines' sessions go on being listed: none in the place of one of this machine's own.
    const mine = new Set([...list, ...archived].map((s) => s.id));
    for (const s of others.list?.() ?? []) if (!mine.has(s.id)) (s.archived ? archived : list).push(s);
    // (What came before the list is in it.)
    upsertsFirst();
    // The open search result can be older than the server's list window.
    const active = [...app.sessions, ...app.archived].find((s) => s.id === app.activeId);
    if (active && !deleted.has(active.id) && ![...list, ...archived].some((s) => s.id === active.id)) {
        (active.archived ? archived : list).push(active);
    }
    // A fork being made isn't listed yet: its row stays till it is.
    for (const s of app.sessions) if (s.making && s.id !== active?.id && forksMaking.has(s.id) && !list.some((x) => x.id === s.id)) list.push(s);
    batch(() => {
        for (const s of [...list, ...archived]) sessionPresent(s.id);
    });
    // First run: nothing counts as unread yet.
    if (!Object.keys(app.seen).length) {
        const seen: Record<string, number> = {};
        for (const s of list) seen[s.id] = s.updatedAt;
        setApp("seen", seen);
        saveSeen();
    }
    noteStopped(list);
    batch(() => {
        setApp("sessions", reconcile(orderSessions(list), { key: "id" }));
        setApp("archived", reconcile(orderSessions(archived), { key: "id" }));
        setApp("sessionsLoaded", true);
        setApp("sessionsError", false);
    });
}

/** What this window had seen of deleted sessions, in case they're brought back (Undo). */
const seenBeforeDelete = new Map<string, number>();

/** A session deleted (here, in another window, or while this one was away): out of the lists, its handle and draft dropped, and off the screen. */
export function forgetSession(id: string) {
    // One due to be put in (changed just before) goes in first, so it doesn't come back after.
    upsertsFirst();
    deleted.set(id, Symbol());
    setSessionPresenceVersion((v) => v + 1);
    if (jumpTarget()?.sessionId === id) setJumpTarget(undefined);
    composerDrafts.delete(id);
    composerStashes.delete(id);
    composerStorage.delete(id);
    paths.delete(id);
    setApp("sessions", (l) => l.filter((s) => s.id !== id));
    setApp("archived", (l) => l.filter((s) => s.id !== id));
    dropHandle(id);
    if (app.seen[id] !== undefined) {
        seenBeforeDelete.set(id, app.seen[id]!);
        setApp("seen", id, undefined!);
        saveSeen();
    }
    leaveSession(id);
}

/** The window on `id` goes Home, in its folder: it's gone from the list (deleted). */
export function leaveSession(id: string) {
    if (app.activeId === id) batch(() => {
        setApp("homeCwd", homeCwdAfter(id));
        setApp("activeId", undefined);
    });
}

/** A session this window had open, asked for again after its connection was back: what it missed, or a snapshot. */
export function reopen(h: SessionHandle): Promise<unknown> {
    return rpc.call("session.open", { ...opening(h.id), ...(h.epoch ? { since: { epoch: h.epoch, seq: h.seq } } : {}) })
        .then((r) => ("resumed" in r ? caughtUp(h, r) : adopt(r)), (e) => reopenFailed(h.id, e));
}

/** Opening it again failed: deleted meanwhile, kept while disconnected (the reconnect reopens it), or dropped. */
export function reopenFailed(id: string, e: unknown) {
    const next = afterFailedReopen(e instanceof RpcError ? e.code : undefined);
    if (next === "forget") forgetSession(id);
    else if (next === "drop") {
        const h = handles.get(id);
        if (!h) return;
        letGo(h);
        setHandleVersion((v) => v + 1);
    }
}

export function upsertSession(s: SessionSummary) {
    upsertsDue.delete(s.id);
    upsertsDue.set(s.id, s);
    upsertsFirst();
}

/** Into the lists in one update: the sidebar and the palette are worked out again once, not once each. */
function upsertSessions(all: readonly SessionSummary[]) {
    if (!all.length) return;
    for (const s of all) {
        sessionPresent(s.id);
        const seen = seenBeforeDelete.get(s.id);
        if (seen !== undefined) {
            seenBeforeDelete.delete(s.id);
            if (app.seen[s.id] === undefined) markSeen(s.id, seen);
        }
    }
    const put = (key: "sessions" | "archived", these: readonly SessionSummary[], gone: ReadonlySet<string>) =>
        setApp(key, (list) => {
            const by = new Map(these.map((s) => [s.id, s]));
            if (!by.size && !list.some((x) => gone.has(x.id))) return list;
            const next = list.flatMap((x) => (by.has(x.id) ? [by.get(x.id)!] : gone.has(x.id) ? [] : [x]));
            const have = new Set(list.map((x) => x.id));
            return orderSessions([...these.filter((s) => !have.has(s.id)), ...next]);
        });
    const archived = all.filter((s) => s.archived);
    const live = all.filter((s) => !s.archived);
    noteStopped(live);
    batch(() => {
        put("sessions", live, new Set(archived.map((s) => s.id)));
        put("archived", archived, new Set(live.map((s) => s.id)));
    });
    for (const s of all) if (s.id === app.activeId) markSeen(s.id, s.updatedAt);
}

/**
 * Sessions the server changed, put in at the next frame together (or a moment on, in a hidden window): 30 finishing in
 * the same second each worked the sidebar out again, 6 ms a time (headless), so the last showed done 400-700 ms late.
 */
export const upsertsDue = new Map<string, SessionSummary>();
let upsertFrame: number | undefined;
let upsertTimer: ReturnType<typeof setTimeout> | undefined;
rpc.beforeAnswer = () => upsertsDue.size && upsertsFirst();
export function upsertSoon(s: SessionSummary) {
    // Back, if it was deleted (an Undo): at once, as what's asked of it next goes by that.
    sessionPresent(s.id);
    upsertsDue.delete(s.id);
    upsertsDue.set(s.id, s);
    if (upsertTimer !== undefined) return;
    upsertTimer = setTimeout(upsertsFirst, 100);
    if (typeof requestAnimationFrame === "function") upsertFrame = requestAnimationFrame(upsertsFirst);
}
/** What's due goes in now (first, where what follows reads or changes the lists). */
export function upsertsFirst() {
    if (upsertFrame !== undefined) cancelAnimationFrame(upsertFrame);
    clearTimeout(upsertTimer);
    upsertFrame = upsertTimer = undefined;
    const due = [...upsertsDue.values()];
    upsertsDue.clear();
    upsertSessions(due);
}

/** Sessions waiting on the user, for the window title. */
export function attentionCount(): number {
    return app.sessions.filter((s) => s.status === "waiting").length;
}
