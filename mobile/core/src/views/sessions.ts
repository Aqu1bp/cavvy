// The sessions, as the list shows them: each with how it stands, in the window's words and order, and the machines.

import { createSignal } from "solid-js";
import type { SessionSummary } from "@shared/protocol";
import { AWAY_WORDS, away, branchOf, modelOf, rowStatus, suggestedLabel, usualBranch } from "../../../../gui/src/components/Sidebar";
import { asking } from "../../../../gui/src/lib/rail";
import { DAYS, dayOf, isSnoozed, orderSessions } from "../../../../gui/src/lib/session-order";
import { wakeTime } from "../../../../gui/src/lib/format";
import { snoozeChoices } from "../../../../gui/src/lib/snooze";
import { app, connFor, connOn, isUnread, problemFor } from "../../../../gui/src/state/app";
import { machineList, machineOfKey, onMachines, overviewOf, waitingOn } from "../hub";
import { prefs } from "../../../../gui/src/state/prefs";
import { act } from "../act";
import { view } from "../view";

const [rev, setRev] = createSignal(0);
onMachines(() => setRev((n) => n + 1));

/** The day, so Today turns to Yesterday at midnight without a clock running. */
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
    // Its machine's, whether or not it could be opened there.
    const conn = machine === undefined ? connFor(id) : connOn(machine);
    if (conn === "open") return undefined;
    // This phone was removed on it: no use waiting.
    if (machineOfKey(machine)?.removed) return "Removed from there";
    const there = machine === undefined ? undefined : (rev(), overviewOf(machine));
    return problemFor(id) || conn === "unavailable" || (there !== undefined && there !== "connected" && there !== "connecting") ? `Can't reach ${nameOn(machine) ?? "it"}` : conn === "reconnecting" ? "Reconnecting" : undefined;
}

/** A machine hasn't answered yet, so what its sessions are doing isn't known. */
const early = () => (rev(), machineList().some((m) => !m.removed && (overviewOf(m.key) ?? "connecting") === "connecting"));

/** What a machine is, for its symbol: the user's computer, or a server. */
const kindOf = (platform: string) => (platform === "darwin" || platform === "macos" ? "mac" : "server");

export function machineRows() {
    rev();
    return machineList().map((m) => {
        const state = m.removed ? "removed" : m.old ? "old" : overviewOf(m.key);
        return {
            key: m.key, name: m.name, kind: kindOf(m.platform), up: state === "connected", via: m.via && machineList().find((x) => x.id === m.via)?.name,
            note: state === "connected" ? undefined : state === "removed" ? "Removed" : state === "old" ? "Needs an update" : state === "connecting" || state === undefined ? "Connecting" : "Offline",
            waiting: (waitingOn.get(m.id) ?? []).map((w) => ({ name: w.name, why: w.why })),
        };
    });
}

export function sessionRow(s: SessionSummary) {
    const unread = isUnread(s);
    const status = rowStatus(s, unread);
    const off = away(s);
    const branch = branchOf(s);
    return {
        id: s.id, title: s.title, project: s.projectName, machine: s.machine, on: nameOn(s.machine), branch: usualBranch(branch) ? undefined : branch,
        status, off: off && AWAY_WORDS[off], ask: status === "needs" ? asking(s) : undefined, allows: (status === "needs" && s.waitingKind === "permission") || undefined,
        // Which of the list's filters it's under.
        in: status === "needs" ? "needs" : status === "working" ? "working" : unread || status === "failed" ? "done" : undefined,
        fresh: unread || undefined, provider: modelOf(s)?.split(":")[0], model: modelOf(s), pinned: s.pinned || undefined, settled: s.settled || undefined, neverSettle: s.neverSettle || undefined, making: s.making || undefined,
        at: status === "working" && s.turnStartedAt ? s.turnStartedAt : s.updatedAt, suggested: off ? undefined : suggestedLabel(s), snoozed: isSnoozed(s) ? wakeTime(s.snoozedUntil!, Date.now()) : undefined, run: s.run && { id: s.run.id, model: s.run.modelName, label: s.run.label },
    };
}

/** Needs you, then what's working, then the rest by day, each as the window orders them. */
const rank = (r: ReturnType<typeof sessionRow>) => (r.status === "needs" ? 0 : r.status === "working" ? 1 : 2);

/** Left while a session works, the app stays running to hear that it's needed: iOS shows a banner as long. This phone's own. */
const STAYS = "phone.stays";
const [stays, setStays] = createSignal(localStorage.getItem(STAYS) !== "0");
export { stays };
act({ "phone.stays": (p) => (localStorage.setItem(STAYS, p.on ? "1" : "0"), void setStays(!!p.on)) });

view("sessions", () => () => {
    today();
    const now = Date.now();
    const ordered = orderSessions(app.sessions);
    const shown = ordered.filter((s) => !s.settled && !isSnoozed(s));
    const rows = shown.map((s) => ({ ...sessionRow(s), day: dayOf(s, now) })).sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? DAYS.indexOf(a.day) - DAYS.indexOf(b.day) : 0));
    return {
        conn: app.conn, loaded: app.sessionsLoaded, early: early() || undefined, quiet: !prefs.notifications || undefined, stays: (prefs.notifications && stays()) || undefined, machines: machineRows(), rows,
        settled: ordered.filter((s) => s.settled && !isSnoozed(s)).map(sessionRow), snoozed: ordered.filter(isSnoozed).map(sessionRow), archived: app.archived.length,
    };
});
view("archived", () => () => ({ rows: app.archived.map((s) => ({ ...sessionRow(s), day: dayOf(s, Date.now()) })) }));
view("snooze", () => () => ({ choices: snoozeChoices(Date.now()) }));
