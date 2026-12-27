// The sessions, as the list shows them: each with how it stands, in the window's words and order, and the machines.

import { catchError, createEffect, createMemo, createRoot, createSelector, createSignal, onCleanup } from "solid-js";
import type { SessionSummary } from "@shared/protocol";
import { AWAY_WORDS, away, branchOf, modelOf, rowStatus, usualBranch } from "../../../../gui/src/state/session-row";
import { asking } from "../../../../gui/src/lib/rail";
import { compareSessions, dayOf, isSnoozed } from "../../../../gui/src/lib/session-order";
import { wakeTime } from "../../../../gui/src/lib/format";
import { snoozeChoices } from "../../../../gui/src/lib/snooze";
import { app, connFor, connOn, isUnread, problemFor } from "../../../../gui/src/state/app";
import { cutOff, finishList, machineList, machineOfKey, moreComing, onMachines, overviewOf, waitingAt } from "../hub";
import { prefs } from "../../../../gui/src/state/prefs";
import { act } from "../act";
import { isLive, shortName, standingOrder, wordOf } from "../standing";
import { view } from "../view";
import { fresh } from "../suggest";

const [rev, setRev] = createSignal(0);
onMachines(() => setRev((n) => n + 1));

/** The day, so Today turns to Yesterday at midnight without a clock running: iOS says when it does. */
const [today, setToday] = createSignal(new Date().toDateString());
export const dayTurned = () => setToday(new Date().toDateString());

export const nameOn = (key: string | undefined) => (rev(), machineOfKey(key)?.name ?? key);
/** Whether machine `key` answers now. */
export const reachable = (key: string | undefined) => (rev(), key !== undefined && overviewOf(key) === "connected");
/** It was tried and isn't there; not while it's still being connected to. */
export const isAway = (key: string | undefined) => { rev(); const s = key === undefined ? undefined : overviewOf(key); return s === undefined ? !machineList().some((m) => m.key === key) : s !== "connected" && s !== "connecting"; };
/** Why a session isn't being heard from, as its screens say it (undefined: it is, or it's too soon to say). */
export function awayLine(id: string): string | undefined {
    const machine = (app.sessions.find((s) => s.id === id) ?? app.archived.find((s) => s.id === id))?.machine;
    if (rev(), cutOff(machine) && !machineOfKey(machine)?.removed) return "Waiting for connection";
    // Its machine's, whether or not it could be opened there.
    const conn = machine === undefined ? connFor(id) : connOn(machine);
    if (conn === "open") return undefined;
    // This phone was removed on it: no use waiting.
    if (machineOfKey(machine)?.removed) return "Removed from there";
    const there = machine === undefined ? undefined : (rev(), overviewOf(machine));
    return problemFor(id) || conn === "unavailable" || (there !== undefined && there !== "connected" && there !== "connecting") ? `Can't reach ${nameOn(machine) ?? "it"}` : conn === "reconnecting" ? "Reconnecting" : undefined;
}

/** A machine hasn't answered yet, so what its sessions are doing isn't known. */
export const early = () => (rev(), machineList().some((m) => !m.removed && !m.old && (overviewOf(m.key) ?? "connecting") === "connecting"));

/** What a machine is, for its symbol: the user's computer, or a server. */
const kindOf = (platform: string) => (platform === "darwin" || platform === "macos" ? "mac" : "server");

export function machineRows() {
    rev();
    return machineList().map((m) => {
        const state = m.removed ? "removed" : m.old ? "old" : overviewOf(m.key), cut = !m.removed && !m.old && cutOff(m.key);
        return {
            key: m.key, name: m.name, kind: kindOf(m.platform), up: state === "connected" && !cut, cut: cut || undefined, via: m.via && machineList().find((x) => x.id === m.via)?.name,
            partial: moreComing(m.key) || undefined,
            note: cut ? "No connection" : state === "connected" ? undefined : state === "removed" ? "Removed" : state === "old" ? "Needs an update" : state === "connecting" || state === undefined ? "Connecting" : "Offline",
            waiting: waitingAt(m.id).map((w) => ({ name: w.name, why: w.why })),
        };
    });
}

const names = createMemo<Map<string, { name: string; short: string }>>((last) => {
    rev();
    const machines = machineList();
    if (last && last.size === machines.length && machines.every((m) => last.get(m.key)?.name === m.name)) return last;
    const all = machines.map((m) => m.name);
    return new Map(machines.map((m) => [m.key, { name: m.name, short: shortName(m.name, all) }]));
});

export const sessionRow = (s: SessionSummary) => rowFor(s, s.id === app.activeId);
function rowFor(s: SessionSummary, active: boolean) {
    const unread = isUnread(s, active);
    const off = away(s);
    const status = rowStatus(s, unread, off);
    const branch = branchOf(s, active);
    const model = modelOf(s);
    const label = s.machine && names().get(s.machine);
    const name = label ? label.name : s.machine;
    return {
        id: s.id, title: s.title, project: s.projectName, machine: s.machine, on: name, short: label ? label.short : name && shortName(name, machineList().map((m) => m.name)), branch: usualBranch(branch) ? undefined : branch,
        status, off: off && AWAY_WORDS[off], ask: status === "needs" ? asking(s) : undefined, allows: (status === "needs" && s.waitingKind === "permission") || undefined,
        word: wordOf(s, status, unread), live: isLive(s, status, unread) || undefined,
        fresh: unread || undefined, provider: model?.split(":")[0], model, pinned: s.pinned || undefined, settled: s.settled || undefined, neverSettle: s.neverSettle || undefined, making: s.making || undefined,
        at: status === "working" && s.turnStartedAt ? s.turnStartedAt : s.updatedAt, snoozed: isSnoozed(s) ? wakeTime(s.snoozedUntil!, Date.now()) : undefined, run: s.run && { id: s.run.id, model: s.run.modelName, label: s.run.label },
    };
}

/** Left while a session works, the app stays running to hear that it's needed: iOS shows a banner as long. This phone's own. */
const STAYS = "phone.stays";
const [stays, setStays] = createSignal(localStorage.getItem(STAYS) !== "0");
export { stays };
act({ "phone.stays": (p) => (localStorage.setItem(STAYS, p.on ? "1" : "0"), void setStays(!!p.on)) });

/** Where each stood in the list (standing.ts). */
const stood = new Map<string, number>();

/** Each summary has one derivation, whether the list, the Lock Screen or
 * both are showing. Reconciliation can change a summary in place. */
function createRows(end: () => void) {
    const active = createSelector(() => app.activeId);
    // Each row owns only its summary. With mapArray, keeping a single
    // row alive could retain the entire store array it was created from.
    const watch = (s: SessionSummary) => createRoot((dispose) => {
        const read = createMemo(() => {
            today();
            return { s, row: { ...rowFor(s, active(s.id)), day: dayOf(s, Date.now()) } };
        });
        return { read, dispose };
    });
    type Entries = Map<SessionSummary, ReturnType<typeof watch>>;
    const entries = createMemo((previous: Entries) => {
        const next: Entries = new Map();
        for (const s of app.sessions) next.set(s, previous.get(s) ?? watch(s));
        for (const [s, entry] of previous) if (!next.has(s)) entry.dispose();
        return next;
    }, new Map());
    onCleanup(() => {
        for (const entry of entries().values()) entry.dispose();
    });
    const rows = createMemo(() => Array.from(entries().values(), (entry) => entry.read()));
    return { end, rows, users: 0 };
}
let held: ReturnType<typeof createRows> | undefined;
export function useRows() {
    const list = held ??= createRoot((end) => catchError(() => createRows(end), (e) => console.error("sessions:", e))!, null);
    list.users++;
    onCleanup(() => {
        if (--list.users) return;
        list.end();
        held = undefined;
    });
    return list.rows;
}

view("sessions", () => {
    const list = useRows();
    const groups = createMemo(() => {
        const sorted = [...list()].sort((a, b) => compareSessions(a.s, b.s));
        const shown: typeof sorted = [];
        const settled: ReturnType<typeof sessionRow>[] = [], snoozed: typeof settled = [];
        for (const entry of sorted) {
            const asleep = isSnoozed(entry.s);
            if (asleep || entry.s.settled) {
                const { day, ...row } = entry.row;
                (asleep ? snoozed : settled).push(row);
            } else shown.push(entry);
        }
        return { rows: standingOrder(shown, stood), settled, snoozed };
    });
    return () => {
        const { rows, settled, snoozed } = groups();
        const machines = machineRows();
        // While the list is empty or all its rows are from last time, let iOS keep showing
        // the previous list. A live row needn't wait for every other machine to answer.
        const hold = early() && !(app.sessionsLoaded && machines.some((m) => m.up && rows.some((r) => r.machine === m.key && !r.off)));
        const loaded = app.sessionsLoaded && (rows.length > 0 || !listProgress());
        return {
            conn: app.conn, loaded, early: hold || undefined, suggested: fresh() || undefined, quiet: !prefs.notifications || undefined, stays: (prefs.notifications && stays()) || undefined, machines, rows,
            settled, snoozed, archived: app.archived.length,
        };
    };
});
/** A notification or the archive may be opened before even the first screen.
 * As soon as it arrives, ask for the rest without waiting for a tap. */
export function requestAllRows() {
    rev();
    for (const m of machineList()) finishList(m.key);
}
/** A missing row is conclusive only once every available machine has answered. */
export function listProgress() {
    if (!app.sessionsLoaded || early()) return "loading";
    const machines = machineList().filter((m) => !m.old && !m.removed);
    if (machines.some((m) => moreComing(m.key) && reachable(m.key) && !cutOff(m.key))) return "loading";
    if (machines.some((m) => cutOff(m.key) || !reachable(m.key))) return "offline";
}
view("archived", () => {
    createEffect(requestAllRows);
    return () => {
        const progress = listProgress();
        const loading = progress === "loading" ? "Loading…" : progress === "offline" ? "Waiting for connection" : undefined;
        return { loading, rows: app.archived.map((s) => ({ ...sessionRow(s), day: dayOf(s, Date.now()) })) };
    };
});
view("snooze", () => () => ({ choices: snoozeChoices(Date.now()) }));
