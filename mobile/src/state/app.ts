// The phone's picture of every machine it reaches: their connections, one list
// of their sessions, and the sessions open on screen (kept up to date by the
// machine's ops, applied with the same applyOp the server and the GUI use).

import { AppState } from "react-native";
import { produce, setAutoFreeze } from "immer";
import type { Interaction, ServerEvent, SessionOp, SessionSnapshot, SessionResumed, SessionSummary, GuiSettings, ProviderModels } from "@shared/protocol";
import { applyOp, fromWireState, type SessionView } from "@shared/timeline";
import { orderSessions } from "../../../gui/src/lib/session-order";
import { toastMs, type ToastAction } from "../../../gui/src/lib/toasts";
import { Machine, type MachineKind, type Transport } from "./machine";
import { readJson, writeJson } from "./persist";
import { Store } from "./store";
import { lookingAt, noteStopped, seeNew } from "./seen";
import { keepDraft } from "../composer/drafts";
import { arriving, keepsDrafts, mergeBack, onlyHere, type DraftBack } from "../composer/draft-back";
import { router } from "expo-router";

// applyOp writes into what it's given: immer hands it a draft and gives back a new object for each thing changed.
setAutoFreeze(false);

export interface MachineEntry {
    machine: Machine;
    kind: MachineKind;
}

/** A session as the list shows it: which machine it's on, and its key (machine id, then session id). */
export interface Row extends SessionSummary {
    key: string;
    machineId: string;
}

export const keyOf = (machineId: string, sessionId: string) => `${machineId}|${sessionId}`;
export const splitKey = (key: string) => {
    const i = key.indexOf("|");
    return { machineId: key.slice(0, i), sessionId: key.slice(i + 1) };
};

export const machines = new Store<MachineEntry[]>([]);
/** Each machine's sessions, as last heard (kept for the next launch). */
export const lists = new Store<Record<string, SessionSummary[]>>(readJson("lists", {}));
/** The machine's settings that the phone follows (what a message sent mid-turn does), by machine id. */
export const settings = new Store<Record<string, GuiSettings>>({});
export const models = new Store<Record<string, ProviderModels[]>>({});
/** A message for a moment, at the top: "Couldn't send". */
export interface Toast {
    text: string;
    tone: "info" | "error";
    at: number;
    /** Something to do about it (Undo), for as long as it shows. */
    action?: ToastAction;
    ms: number;
}

export const toast = new Store<Toast | undefined>(undefined);

/** A word for a moment (under eight). With an action, it stays as long as the desktop's does. */
export function say(text: string, tone: "info" | "error" = "info", action?: ToastAction, ms?: number) {
    toast.set({ text, tone, at: Date.now(), action, ms: toastMs(tone, ms, action) });
}

export function machineById(id: string): Machine | undefined {
    return machines.get().find((m) => m.machine.id === id)?.machine;
}

lists.subscribe(() => {
    const all = lists.get();
    writeJson("lists", all);
    for (const [id, list] of Object.entries(all)) seeNew(list, list.map((x) => keyOf(id, x.id)));
});
// What was listed at the last launch is seen as it was then.
for (const [id, list] of Object.entries(lists.get())) seeNew(list, list.map((x) => keyOf(id, x.id)));

function setList(id: string, f: (list: SessionSummary[]) => SessionSummary[]) {
    lists.set((all) => ({ ...all, [id]: f(all[id] ?? []) }));
}

/** The machine announces no change to its settings: read when it connects, when the app comes back to the front, and before a new session (a model picked in a session becomes the default). */
export function readSettings(machine: Machine) {
    machine
        .call("settings.get", {})
        .then((s) => settings.set((all) => ({ ...all, [machine.id]: s })))
        .catch(() => undefined);
}

/** Adds a machine and keeps its sessions in the list while it's connected. */
export function addMachine(id: string, name: string, kind: MachineKind, transport: Transport): Machine {
    const old = machineById(id);
    if (old) old.stop();
    const machine = new Machine(id, name, kind, transport);
    machine.onOpen(() => {
        machine
            .call("sessions.list", { limit: 200 })
            .then((list) => {
                noteStopped(lists.get()[id] ?? [], list, list.map((x) => keyOf(id, x.id)));
                setList(id, () => list);
            })
            .catch(() => undefined);
        readSettings(machine);
        // A new connection is taken for one showing every session it has open: it's told which one is.
        told.delete(machine);
        tellShown(machine);
        // Sessions open on screen catch up on what they missed while the connection was down.
        for (const s of open.values()) if (s.machine === machine) void s.load();
        for (const s of warm.values()) if (s.machine === machine && !open.has(s.key)) void s.load();
    });
    machine.on((ev) => onEvent(machine, ev));
    machines.set((all) => [...all.filter((m) => m.machine.id !== id), { machine, kind }]);
    machine.start();
    return machine;
}

export function removeMachine(id: string) {
    machineById(id)?.stop();
    machines.set((all) => all.filter((m) => m.machine.id !== id));
    lists.set((all) => {
        const { [id]: _gone, ...rest } = all;
        return rest;
    });
}

function onEvent(machine: Machine, ev: ServerEvent) {
    switch (ev.type) {
        case "sessions.upsert":
            noteStopped(lists.get()[machine.id] ?? [], [ev.session], [keyOf(machine.id, ev.session.id)]);
            setList(machine.id, (list) => {
                const i = list.findIndex((s) => s.id === ev.session.id);
                if (i < 0) return [ev.session, ...list];
                const next = list.slice();
                next[i] = ev.session;
                return next;
            });
            return;
        case "sessions.remove":
            setList(machine.id, (list) => list.filter((s) => s.id !== ev.id));
            // Deleted: what was written in it goes too, as on the desktop.
            keepDraft(keyOf(machine.id, ev.id), "");
            return;
        case "session.ops": {
            const s = warm.get(keyOf(machine.id, ev.sessionId));
            s?.ops(ev.seq, ev.ops);
            return;
        }
        case "session.reload": {
            const s = warm.get(keyOf(machine.id, ev.sessionId));
            if (s) void s.load(true);
            return;
        }
        case "draft": {
            const s = warm.get(keyOf(machine.id, ev.sessionId));
            if (!s) return;
            const what = arriving(ev.draftId, s.draftBack.get(), (id) => took.has(id));
            if (what === "retell") return tellTaken(machine, ev.sessionId, ev.draftId!);
            if (what === "ignore") return;
            const back: DraftBack = { text: ev.text, images: ev.images, files: ev.files, after: ev.after === true, at: Date.now(), ...(ev.draftId ? { ids: [ev.draftId] } : {}) };
            // Two before the box takes either (each kept one sent again as the session opens): both go in.
            s.draftBack.set((prev) => mergeBack(prev, back));
            return;
        }
        case "toast":
            say(ev.message, ev.level === "error" ? "error" : "info");
            return;
        case "notify": {
            // A session elsewhere finished or needs you: said here, with the way to it. Not the one on screen, which shows it.
            if (ev.kind === "background") return;
            const key = keyOf(machine.id, ev.sessionId);
            if (lookingAt() === key) return;
            const what = ev.kind === "done" ? "Done" : ev.kind === "error" ? "Stopped" : "Needs you";
            say(`${what}: ${ev.title}`, ev.kind === "error" ? "error" : "info", { label: "Open", run: () => router.push(`/session/${encodeURIComponent(key)}`) });
            return;
        }
        case "models.changed":
            models.set((all) => {
                const { [machine.id]: _old, ...rest } = all;
                return rest;
            });
            return;
    }
}

// A session that didn't change keeps its row object, so its row in the list isn't drawn again.
const rowOf = new WeakMap<SessionSummary, Row>();

/** Every machine's sessions, in one list: who needs you first, then pinned, then what's working, then the latest. */
export function allRows(all: Record<string, SessionSummary[]>): Row[] {
    const rows: Row[] = [];
    for (const [machineId, list] of Object.entries(all)) {
        if (!machineById(machineId)) continue;
        for (const s of list) {
            if (s.archived) continue;
            let r = rowOf.get(s);
            if (!r || r.machineId !== machineId) rowOf.set(s, (r = { ...s, key: keyOf(machineId, s.id), machineId }));
            rows.push(r);
        }
    }
    return orderSessions(rows) as Row[];
}

export function rowByKey(key: string): Row | undefined {
    const { machineId, sessionId } = splitKey(key);
    const s = lists.get()[machineId]?.find((x) => x.id === sessionId);
    return s ? { ...s, key, machineId } : undefined;
}

// ---------------------------------------------------------------------------
// Open sessions

export interface LiveSession {
    view?: SessionView;
    /** Why it couldn't be opened. */
    error?: string;
    /** The machine's code for it ("needs_trust": its folder must be trusted, or opened without its configuration). */
    errorCode?: string;
    /** With "needs_trust": the folder, when the machine says which. */
    folder?: string;
    loading: boolean;
}

const TURNS_FIRST = 12;

export type { DraftBack };

/** Kept drafts put in a box here (their ids, the latest 200): one sent again isn't put in twice. */
const tookIds: string[] = readJson<string[]>("drafts-taken", []);
const took = new Set(tookIds);

function tellTaken(machine: Machine, sessionId: string, draftId: string) {
    void machine.call("session.draftTaken", { id: sessionId, draftId }).catch(() => undefined);
}

/** What the machine kept for the session's box is in it now: it isn't sent again. */
export function draftsTaken(s: OpenSession, ids: string[]) {
    for (const id of ids) {
        if (!took.has(id)) (took.add(id), tookIds.push(id));
        tellTaken(s.machine, s.id, id);
    }
    for (const id of tookIds.splice(0, Math.max(0, tookIds.length - 200))) took.delete(id);
    // At once: the box's text is kept across launches (drafts.ts), so this must be too, or it'd go in twice.
    writeJson("drafts-taken", tookIds, true);
}

export class OpenSession {
    readonly store = new Store<LiveSession>({ loading: true });
    /** Text the server hands back for the box (unsent messages after a stop, a steer the turn never took). */
    readonly draftBack = new Store<DraftBack | undefined>(undefined);
    private seq = -1;
    private epoch?: string;
    private loadingNow?: Promise<void>;
    refs = 0;
    closeTimer?: ReturnType<typeof setTimeout>;

    constructor(
        readonly key: string,
        readonly machine: Machine,
        readonly id: string,
    ) {}

    load(fresh = false): Promise<void> {
        if (this.loadingNow) return this.loadingNow;
        const since = !fresh && this.epoch !== undefined && this.seq >= 0 ? { epoch: this.epoch, seq: this.seq } : undefined;
        const p = this.machine
            .call("session.open", { id: this.id, last: TURNS_FIRST, fold: true, ...(since ? { since } : {}) })
            .then((r) => this.opened(r))
            .catch((e: Error) => {
                // Not connected yet: it opens when the machine does (addMachine's onOpen).
                if ((e as { code?: string }).code === "disconnected") return;
                this.store.set((s) => ({ ...s, loading: false, error: e.message, errorCode: (e as { code?: string }).code, folder: (e as { folder?: string }).folder }));
            })
            .finally(() => {
                if (this.loadingNow === p) this.loadingNow = undefined;
            });
        this.loadingNow = p;
        return p;
    }

    private opened(r: SessionSnapshot | SessionResumed) {
        if ("resumed" in r) {
            this.seq = r.seq;
            this.apply(r.ops);
            this.store.set((s) => ({ ...s, loading: false, error: undefined, errorCode: undefined }));
            return;
        }
        this.seq = r.seq;
        this.epoch = r.epoch;
        const view: SessionView = { state: fromWireState(r.state), turns: r.turns, agents: r.agents, earlier: r.earlier, agentsMore: r.agentsMore };
        this.store.set({ view, loading: false });
    }

    seed(snap: SessionSnapshot) {
        this.opened(snap);
    }

    ops(seq: number, ops: SessionOp[]) {
        // Ops that come before the snapshot was taken are in it already.
        if (seq <= this.seq) return;
        this.seq = seq;
        this.apply(ops);
    }

    private apply(ops: SessionOp[]) {
        const cur = this.store.get().view;
        if (!cur) return;
        const next = produce(cur, (d) => {
            for (const op of ops) applyOp(d as SessionView, op);
        });
        this.store.set((s) => ({ ...s, view: next }));
    }

    /** Turns before the first one shown. */
    async more(): Promise<void> {
        const view = this.store.get().view;
        const first = view?.turns[0];
        if (!view || !first || !view.earlier) return;
        const page = await this.machine.call("session.turns", { id: this.id, before: first.id, count: 20, fold: true });
        this.store.set((s) => {
            // Earlier turns came in meanwhile (another page, Find bringing in a match's): these would be there twice.
            if (!s.view || s.view.turns[0]?.id !== first.id) return s;
            return { ...s, view: { ...s.view, turns: [...page.turns, ...s.view.turns], earlier: page.earlier, agents: [...(page.agents ?? []), ...s.view.agents] } };
        });
    }

    close() {
        void this.machine.call("session.close", { id: this.id }).catch(() => undefined);
    }
}

/** A session just made (session.create): its snapshot is the first one, so opening it asks for nothing. */
export function seedSession(machine: Machine, snap: SessionSnapshot): string {
    const key = keyOf(machine.id, snap.state.id);
    let s = warm.get(key);
    if (!s) {
        s = new OpenSession(key, machine, snap.state.id);
        warm.set(key, s);
    }
    s.seed(snap);
    return key;
}

/** Sessions the phone has open now (on screen), and those kept a while after (going back and forth is instant). */
const open = new Map<string, OpenSession>();
const warm = new Map<string, OpenSession>();
const KEEP_WARM = 4;

export function openSession(key: string): OpenSession | undefined {
    const { machineId, sessionId } = splitKey(key);
    let s = warm.get(key);
    if (!s) {
        const machine = machineById(machineId);
        if (!machine) return undefined;
        s = new OpenSession(key, machine, sessionId);
        warm.set(key, s);
        void s.load();
    }
    return s;
}

/** The machine closed it (to remove its worktree as it was archived): forgotten here, not closed again; opened again, it starts over. */
export function letGo(key: string) {
    warm.delete(key);
    open.delete(key);
}

/** A session the phone already has (on screen, or kept from a moment ago), without asking the machine for it. */
export const peekSession = (key: string): OpenSession | undefined => warm.get(key);

export function holdSession(s: OpenSession): () => void {
    s.refs++;
    clearTimeout(s.closeTimer);
    open.set(s.key, s);
    // Moved to the end: the most recently shown is the last to go.
    warm.delete(s.key);
    warm.set(s.key, s);
    return () => {
        s.refs--;
        if (s.refs > 0) return;
        open.delete(s.key);
        trimWarm();
    };
}

/**
 * Sessions off screen are let go past KEEP_WARM, the longest unseen first. Not one holding text for its box that only
 * the phone has: it'd be lost. On a machine that doesn't keep drafts (an older one), not one at work either: what's
 * handed back as it stops would reach no box (as the desktop's trim keeps both, gui/src/state/app.ts).
 */
function trimWarm() {
    const held = (s: OpenSession) => onlyHere(s.draftBack.get()) || (!keepsDrafts(s.machine.hello) && !!s.store.get().view?.state.busy);
    const idle = [...warm.values()].filter((s) => !open.has(s.key) && !held(s));
    for (const s of idle.slice(0, Math.max(0, idle.length - KEEP_WARM))) {
        warm.delete(s.key);
        s.close();
    }
}

/** The first thing a session waits on you for, wherever it is. */
export const firstAsk = (v?: SessionView): Interaction | undefined => v?.state.interactions[0];

// ---------------------------------------------------------------------------
// On screen

/** Session screens mounted, the one in front last (going back shows the one under it again). */
const shownStack: string[] = [];
/** In the background, nothing is on screen. */
let inFront = AppState.currentState !== "background";
/** What each machine was last told is on screen (null: none of its sessions). */
const told = new WeakMap<Machine, string | null>();

/** The session of `machine` on screen, if one is. */
function shownOn(machine: Machine): string | null {
    const key = inFront ? shownStack[shownStack.length - 1] : undefined;
    if (!key) return null;
    const { machineId, sessionId } = splitKey(key);
    return machineId === machine.id ? sessionId : null;
}

/** Tells `machine` which of its sessions is on screen, so it wakes the phone less for the others (session.shown). */
function tellShown(machine: Machine) {
    if (!machine.open) return;
    const id = shownOn(machine);
    if (told.get(machine) === id) return;
    told.set(machine, id);
    void machine.call("session.shown", id ? { id } : {}).catch(() => told.delete(machine));
}

const tellAllShown = () => machines.get().forEach(({ machine }) => tellShown(machine));

/** A session screen, shown: its machine is told, and told again when it goes. */
export function showOnScreen(key: string): () => void {
    shownStack.push(key);
    tellAllShown();
    return () => {
        const i = shownStack.lastIndexOf(key);
        if (i >= 0) shownStack.splice(i, 1);
        tellAllShown();
    };
}

AppState.addEventListener("change", (s) => {
    const front = s !== "background";
    if (front === inFront) return;
    inFront = front;
    tellAllShown();
});

// The phone stops the app's sockets in the background: come back at once when it's in front again.
AppState.addEventListener("change", (s) => {
    if (s !== "active") return;
    for (const { machine } of machines.get()) {
        if (machine.open) readSettings(machine);
        else machine.retry();
    }
});
