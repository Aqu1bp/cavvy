// Conversations as they were last seen, kept on the phone: one gone back to is there at once, whether its machine
// answers or not, and what came since follows (gui/src/state/app.ts showKept).

import { createEffect, createRoot, createSignal, on, untrack } from "solid-js";
import { unwrap } from "solid-js/store";
import type { SessionSnapshot } from "@shared/protocol";
import { activate, app, handleFor, machineOf, markSeen, markSeenAll, openedKeeps, rpc, showKept, wasDeleted, type SessionHandle } from "../../../gui/src/state/app";
import { forgets, machineList, machineOfKey, onMachines } from "./hub";
import { ask } from "./shims";

/** One whose last turn alone is more than this isn't kept: read and parsed, it would be slower than asking for it. */
const MOST = 2_000_000;
/** What's streaming in is kept once it has rested this long, or as the app leaves the screen. */
const REST_MS = 1500;

/** One thing at a time, in order: what's kept last is what's there. */
let line: Promise<unknown> = Promise.resolve();
const inLine = <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    const run = line.then(fn).catch(() => undefined);
    line = run;
    return run;
};

/** `h` as session.open would have sent it: its last turns, no more than opening it takes. Undefined: not worth keeping now. */
export function snapshotOf(h: SessionHandle): SessionSnapshot | undefined {
    // Heard and not shown yet: it's kept once it is.
    if (!h.epoch || h.queue.length) return undefined;
    const v = unwrap(h.view);
    // One still on its way is the box's to keep (composer.ts SENT).
    const all = v.turns.filter((t) => !t.id.startsWith("sending-"));
    const afterGap = v.gap ? all.findIndex((t) => t.id === v.gap!.after) + 1 : 0;
    const from = Math.max(all.length - openedKeeps(all), afterGap);
    const turns = all.slice(from);
    const gone = new Set(all.slice(0, from).map((t) => t.id));
    const agents = v.agents.map((a) => {
        if (!gone.has(a.turnId) || a.partial || a.status === "running" || a.status === "waiting") return a;
        const { blocks: _b, prompt: _p, report: _r, ...listed } = a;
        return { ...listed, blocks: [], partial: true as const };
    });
    return { state: v.state, turns, agents, seq: h.seq, epoch: h.epoch, earlier: (v.earlier ?? 0) + from + (v.gap && from >= afterGap ? v.gap.count : 0), agentsMore: v.agentsMore };
}

/** What was last kept of each: nothing new isn't written again. */
const last = new Map<string, string>();
/** Whether machine `at` lets this phone keep what it has: one that has removed it doesn't. */
const lets = (at: string | undefined): at is string => { const m = machineOfKey(at); return Boolean(m && !m.removed); };
/** The machine under whose name what's kept of `id` goes, its pictures too (Album.swift). */
export const roomFor = (id: string) => { const at = machineOf(id); return lets(at) && !wasDeleted(id) ? at : undefined; };
function keep(id: string) {
    const h = untrack(() => handleFor(id)), at = machineOf(id);
    if (!h || !lets(at)) return;
    const mark = `${h.epoch}:${h.seq}`;
    if (last.get(id) === mark) return;
    const snap = snapshotOf(h);
    if (!snap) return;
    const text = JSON.stringify(snap);
    if (text.length > MOST) return;
    last.set(id, mark);
    void inLine(() => ask("keep", { in: at, name: id, text }));
}
function drop(id: string, at = machineOf(id)) {
    last.delete(id);
    // Its machine isn't known once it's off the list: looked for under each.
    void inLine(() => ask("forget", { in: at ?? "", name: id }));
}
const dropAll = (key: string) => (last.clear(), void inLine(() => ask("forget", { in: key })));
forgets.add(dropAll);

/** Shown as they were kept, their machine not heard from about them yet: what they were doing then may be long over. */
const [old, setOld] = createSignal<ReadonlySet<string>>(new Set());
export const fromBefore = (id: string) => old().has(id);
const without = (s: ReadonlySet<string>, id: string) => new Set([...s].filter((x) => x !== id));

let going = 0;
/** `id` as it was kept, if it isn't open here: shown before its machine is asked for it. */
export async function show(id: string): Promise<boolean> {
    const mine = ++going, at = machineOf(id);
    if (handleFor(id) || !lets(at)) return true;
    const r = await inLine(() => ask<{ text?: string }>("kept", { in: at, name: id }));
    // Gone elsewhere meanwhile.
    if (mine !== going) return false;
    if (!r?.text || handleFor(id) || wasDeleted(id)) return true;
    try {
        const snap = JSON.parse(r.text) as SessionSnapshot;
        if (snap.state.id !== id) return true;
        const seen = app.seen[id];
        setOld((s) => new Set(s).add(id));
        await showKept(snap, at);
        until(id, seen);
    } catch {
        setOld((s) => without(s, id));
        drop(id, at);
    }
    return mine === going;
}
export const elsewhere = () => void going++;

/** Until its machine has said how it is, what's new there is still new; then it's as any open one is. */
function until(id: string, seen: number | undefined) {
    createRoot((end) => {
        createEffect(() => {
            const h = handleFor(id);
            if (h && !h.ready()) {
                if (app.seen[id] !== seen) untrack(() => (seen === undefined ? markSeenAll([], [id]) : markSeen(id, seen)));
                return;
            }
            setOld((s) => without(s, id));
            if (h && untrack(() => app.activeId === id && document.visibilityState === "visible")) untrack(() => markSeen(id));
            // Its machine wouldn't open it (its folder isn't trusted any more, say): opened as any other, which says why.
            if (!h && !wasDeleted(id)) queueMicrotask(() => app.activeId === id && !handleFor(id) && void activate(id).catch(() => undefined));
            queueMicrotask(end);
        });
    });
}

createRoot(() => {
    /** Those looked at since the app started. */
    const [been, setBeen] = createSignal<readonly string[]>([]);
    createEffect(on(() => app.activeId, (id, was) => {
        if (was) keep(was);
        if (id && !untrack(been).includes(id)) setBeen((l) => [...l, id]);
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    createEffect(() => {
        const id = app.activeId, h = handleFor(id);
        // As it's opened, and as a turn of it begins and ends.
        if (!id || !h?.ready()) return;
        void [h.view.state.busy, h.view.turns.length, h.view.state.interactions.length];
        clearTimeout(timer);
        timer = setTimeout(() => keep(id), REST_MS);
    });
    // Deleted, here or there: nothing of it stays on the phone.
    createEffect(() => { for (const id of been()) if (wasDeleted(id)) untrack(() => drop(id)); });
    /** Machines heard from since their connection was last made. */
    const heard = new Set<string>();
    rpc.onEvent((e) => {
        if (e.type === "servers.session" && e.remove !== undefined) drop(e.remove, e.name);
        if (e.type !== "servers.overview" || e.machine.partial) return;
        const { name, state, sessions } = e.machine;
        if (state !== "connected") return void heard.delete(name);
        if (heard.has(name)) return;
        heard.add(name);
        // Deleted there while this phone wasn't listening: nobody says so, it's only not on the list.
        void inLine(() => ask("only", { in: name, names: sessions.map((s) => s.id) }));
    });
    // One that has removed this phone: what was read there is no longer this phone's to show.
    const told = new Set<string>();
    const look = () => { for (const m of machineList()) if (!m.removed) told.delete(m.key); else if (!told.has(m.key)) told.add(m.key), dropAll(m.key); };
    onMachines(look);
    look();
    document.addEventListener("visibilitychange", () => { if (document.visibilityState !== "visible") for (const id of untrack(been)) keep(id); });
});
