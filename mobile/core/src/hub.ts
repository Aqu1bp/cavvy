// The phone as a machine: what the window's own connection talks to. It has no sessions, projects or models of its
// own; what it has is the user's machines, which it lists and connects to as the Mac's Cavvy does its servers
// (src/servers/manager.ts), with the same code watching each (src/servers/watch.ts). So a window's code finds here
// what it finds on a Mac: "servers", their sessions, and where each one's Cavvy is.

import { createSignal } from "solid-js";
import { linkOf } from "../../../gui/src/lib/machine-links";
import type { ConnectResult, GuiSettings, HelloResult, MachineCardInfo, MachineOverview, ServerEvent, SessionSearchResult, UsageDays, UsageSummary } from "@shared/protocol";
import { searchServers, suggestionsOnServers, trashOnServers, withServers } from "../../../src/server/far-search";
import { machineSummary, withMachines } from "../../../src/server/usage-machines";
import { relayedCall } from "../../../src/servers/relay";
import { MachineWatch } from "../../../src/servers/watch";
import { quickRetry } from "../../../src/util/quick-retry";
import { ask, AskError, own } from "./shims";
import { ofItsMachine } from "./whose";

/** One of the user's machines, as the phone keeps it. */
export interface Machine {
    /** What it's called everywhere in the code, unique here: its name as it was added. Its sessions say it. */
    key: string;
    /** What the user calls it. */
    name: string;
    /** Its public key. */
    id: string;
    relay?: string;
    platform: string;
    /** What it calls itself, or the one that brought it calls it: the user may have named it otherwise here. */
    as?: string;
    /** The machine that brought it (its id): it goes when that one no longer has it. */
    via?: string;
    /** Others that brought it too, and what each calls it: it stays while one of them has it. */
    also?: Record<string, string>;
    /** It said this phone isn't let in any more. */
    removed?: true;
    /** Its own Mac says its Cavvy is from before phones. */
    old?: true;
    /** It takes a sign-in this phone makes itself (src/link/link.ts `brings`): connecting asks for none first. */
    brings?: true;
}

const KEY = "phone.machines";
const SETTINGS = "phone.settings";
/** Servers the user removed here, by id, with the machine that keeps bringing them: they come back by pairing with it again. */
const DECLINED = "phone.declined";

const read = <T>(key: string, none: T): T => {
    try {
        return (JSON.parse(localStorage.getItem(key) ?? "null") as T) ?? none;
    } catch {
        return none;
    }
};

let machines: Machine[] = read(KEY, []);
const watches = new Map<string, MachineWatch>();
document.addEventListener("visibilitychange", () => {
    if (document.hidden) for (const w of watches.values()) w.keepNow();
});
const listeners = new Set<() => void>();
/** The connected windows (there's one), and the number each change to a list carries. */
const windows = new Set<(ev: ServerEvent) => void>();
let seq = 0;
/** What else is kept under a machine's key (a new session's draft), to go with it: the key may be another's next. */
export const forgets = new Set<(key: string) => void>();
let declined: Record<string, string> = read(DECLINED, {});
const decline = (next: typeof declined) => localStorage.setItem(DECLINED, JSON.stringify((declined = next)));

export const machineList = () => machines;
export const machineOfKey = (key: string | undefined) => machines.find((m) => m.key === key);
export function onMachines(fn: () => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}
export const overviewOf = (key: string): MachineOverview["state"] | undefined => watches.get(key)?.connectionState;
export const moreComing = (key: string) => watches.get(key)?.moreComing;
export const finishList = (key: string) => watches.get(key)?.finishList();
/** A notification without a row doesn't yet say which machine needs to be reached. */
export function retryLists() {
    for (const m of machines) if (!m.old && !m.removed && overviewOf(m.key) === "unreachable") watches.get(m.key)?.poke();
}

/** The machines (ids) whose connection isn't answered just now, and whether nothing at all answers this phone: iOS's word, and iroh's (Link.swift `pulse`). */
let quiet: readonly string[] = [], none = false;
const [told, tell] = createSignal(0);
/** Off the screen nobody looks at the line, so nothing's said of it: what was last seen would stand for good. */
let seen = true;
export function lineSeen(on: boolean) {
    if (!(seen = on)) (quiet = []), (none = false);
    tell((n) => n + 1);
    for (const fn of listeners) fn();
}
/** Not there because this phone has no line, or none to it yet: nothing's known of the machine itself. */
export const cutOff = (key: string | undefined) => { told(); const m = machineOfKey(key); return Boolean(seen && m && (quiet.includes(m.id) || (none && overviewOf(m.key) !== "connected"))); };
/** Told as it changes. Whether there's a line again, to one of them at least. */
export function line(now: string[], nothing: boolean): boolean {
    const back = !nothing && (none || quiet.some((id) => !now.includes(id)));
    (quiet = now), (none = nothing);
    tell((n) => n + 1);
    for (const fn of listeners) fn();
    return seen && back;
}

function keep(next: Machine[]) {
    machines = next;
    localStorage.setItem(KEY, JSON.stringify(next));
    for (const fn of listeners) fn();
}
const say = (ev: ServerEvent) => {
    for (const w of windows) w(ev);
};
const numbered = <T extends ServerEvent>(ev: T): T => ({ ...ev, seq: ++seq });

/** Its key is its name, for what the window's code says of a machine is its key ("Its worktree stays on …"). */
const KEYS = "phone.keys";
/** Every key there has been, and whose: what's still on its way for a machine that's gone never reaches another by its name. */
const keys: Record<string, string> = read(KEYS, Object.fromEntries(machines.map((m) => [m.key, m.id])));
localStorage.setItem(KEYS, JSON.stringify(keys));
function keyFor(card: MachineCardInfo): string {
    const base = card.name.replace(/\s+/g, " ").trim().slice(0, 40) || "Machine";
    for (let n = 1; ; n++) {
        const key = n === 1 ? base : `${base} ${n}`;
        if ((keys[key] ?? card.id) !== card.id) continue;
        keys[key] = card.id;
        localStorage.setItem(KEYS, JSON.stringify(keys));
        return key;
    }
}

/** A machine that lets this phone in: added, or known already and where it is now. */
export function addMachine(card: MachineCardInfo, via?: string): Machine {
    // Paired with: it's wanted here, and so is what it brings.
    if (!via) decline(Object.fromEntries(Object.entries(declined).filter(([id, by]) => id !== card.id && by !== card.id)));
    const had = machines.find((m) => m.id === card.id);
    if (had) {
        // Named by who brings it, or itself, until the user names it.
        const named = had.name !== (had.as ?? had.name) || (via && via !== had.via);
        const now: Machine = { ...had, ...(named ? {} : { name: card.name }), ...(via && via !== had.via ? {} : { as: card.name }), ...(via && had.via && via !== had.via ? { also: { ...had.also, [via]: card.name } } : {}), ...(card.relay ? { relay: card.relay } : {}), platform: card.platform, removed: undefined, old: undefined, ...(via ? {} : { via: undefined, also: undefined }) };
        if (JSON.stringify(now) !== JSON.stringify(had)) keep(machines.map((m) => (m === had ? now : m)));
        watch(now);
        watches.get(now.key)?.poke();
        return now;
    }
    const made: Machine = { key: keyFor(card), name: card.name, as: card.name, id: card.id, ...(card.relay ? { relay: card.relay } : {}), platform: card.platform, ...(via ? { via } : {}) };
    keep([...machines, made]);
    watch(made);
    changedCount();
    return made;
}

/** `mine`: the user removed it. */
export function removeMachine(key: string, mine = false) {
    const m = machineOfKey(key);
    if (!m) return;
    if (mine && m.via) decline({ ...declined, [m.id]: m.via });
    for (const fn of forgets) fn(key);
    const w = watches.get(key);
    w?.stop();
    w?.forget();
    watches.delete(key);
    signingIn.delete(m.id);
    asked.delete(key);
    askLater(m, false);
    waitingOn.delete(m.id);
    localStorage.removeItem(`phone.kept.${key}`);
    localStorage.removeItem(`phone.pending.${key}`);
    // Those only it brought go with it: nothing else would say when they're no longer the user's.
    keep(machines.filter((x) => x !== m));
    say(numbered({ type: "servers.overview", machine: { name: key, state: "removed", sessions: [] } }));
    void ask("disconnect", { id: m.id }).catch(() => undefined);
    for (const x of machines.filter((x) => x.via === m.id || x.also?.[m.id] !== undefined)) noLonger(x, m.id);
    changedCount();
}
/** `via` doesn't bring `m` any more: it goes, unless another does. */
function noLonger(m: Machine, via: string) {
    const { [via]: _gone, ...also } = m.also ?? {};
    if (m.via !== via) return keep(machines.map((x) => (x === m ? { ...m, also } : x)));
    const next = Object.keys(also)[0];
    if (next === undefined) return removeMachine(m.key);
    const { [next]: as, ...rest } = also;
    keep(machines.map((x) => (x === m ? { ...m, ...(m.name === m.as ? { name: as! } : {}), via: next, also: rest, as } : x)));
}
const changedCount = () => say({ type: "servers.changed", count: Math.max(1, machines.length) });

export function renameMachine(key: string, name: string) {
    keep(machines.map((m) => (m.key === key ? { ...m, name: name.trim().slice(0, 60) || m.name } : m)));
}

// The list and the window can start together. A sign-in is good for both, but only share
// the request in flight: the machine may have restarted by the next try.
const signingIn = new Map<string, Promise<ConnectResult>>();
function connect(key: string): Promise<ConnectResult> {
    const m = machineOfKey(key);
    if (!m) return Promise.resolve({ status: "failed", problem: { message: "That machine was removed." } });
    const pending = signingIn.get(m.id);
    if (pending) return pending;
    const now = signIn(m).finally(() => { if (signingIn.get(m.id) === now) signingIn.delete(m.id); });
    signingIn.set(m.id, now);
    return now;
}

async function signIn(m: Machine): Promise<ConnectResult> {
    const key = m.key;
    try {
        const r = await ask<{ port: number; token: string; brings?: boolean; machine?: MachineCardInfo }>("connect", { id: m.id, relay: m.relay, brings: m.brings });
        if (machineOfKey(key)?.id !== m.id) return { status: "failed", problem: { message: "That machine was removed." } };
        if (r.machine) met(key, r);
        // Nothing was asked of it on the way in: where it is now is, behind what's waited for.
        else if (Date.now() - (asked.get(key) ?? 0) > ASK_CARD_MS) asked.set(key, Date.now()), void ask<{ brings?: boolean; machine?: MachineCardInfo }>("card", { id: m.id, relay: m.relay }).then((c) => met(key, c)).catch((e) => lost(key, e));
        return { status: "connected", url: `ws://127.0.0.1:${r.port}/ws`, token: r.token };
    } catch (e) {
        if (machineOfKey(key)?.id === m.id) lost(key, e);
        return { status: "failed", problem: { message: (e as Error).message } };
    }
}

/** It couldn't be asked: said of it when that's because this phone isn't let in there any more. */
function lost(key: string, e: unknown) {
    if (e instanceof AskError && e.code === "removed" && !machineOfKey(key)?.removed) keep(machines.map((x) => (x.key === key ? { ...x, removed: true as const } : x)));
}
/** When each was last asked where it is, connected to without asking. */
const asked = new Map<string, number>();
const ASK_CARD_MS = 10 * 60_000;
/** What a machine said of itself: kept, when it's news. */
function met(key: string, r: { brings?: boolean; machine?: MachineCardInfo }) {
    const m = machineOfKey(key);
    if (!m) return;
    const now: Machine = { ...m, relay: r.machine?.relay ?? m.relay, removed: undefined, brings: r.brings ? true : undefined };
    if (JSON.stringify(now) !== JSON.stringify(m)) keep(machines.map((x) => (x.key === key ? now : x)));
}

/** Where a second connection to one goes, for what's large (lane.ts): what it's sent there gives way to the rest. */
export async function laneTo(key: string): Promise<{ url: string; token: string }> {
    const m = machineOfKey(key);
    if (!m) throw new Error("That machine was removed.");
    const r = await ask<{ port: number; token: string }>("lane", { id: m.id, relay: m.relay, brings: m.brings }).catch((e) => { lost(key, e); throw e; });
    // Only answered there: what happens is told on the first.
    return { url: `ws://127.0.0.1:${r.port}/ws?answers`, token: r.token };
}

/** What the machine `by` calls `m`, when it brings it. */
const calledBy = (m: Machine, by: string) => (m.via === by ? (m.as ?? m.name) : m.also?.[by]);
/** What a machine brings: the user's servers it introduces this phone to, and which of those it brought it no longer has. */
async function introductions(from: Machine) {
    const r = await ask<{ machines: MachineCardInfo[]; names: string[]; waiting: { name: string; why: "away" | "old" }[] }>("machines", { id: from.id });
    // Removed here meanwhile, and what it brings with it.
    if (!machines.some((m) => m.id === from.id)) return;
    for (const c of r.machines) if (!declined[c.id]) addMachine(c, from.id);
    // By what that machine calls it, not what it's been named here. One that isn't answering it is only named.
    const calls = (m: Machine) => calledBy(m, from.id);
    // Another by its name now is where it was.
    for (const m of machines) if (calls(m) !== undefined && (!r.names.includes(calls(m)!) || r.machines.some((c) => c.name === calls(m))) && !r.machines.some((c) => c.id === m.id)) noLonger(m, from.id);
    waitingOn.set(from.id, r.waiting);
    askLater(from, r.waiting.some((w) => w.why === "away"));
    for (const fn of listeners) fn();
}
/** Servers it couldn't reach just then (it had only started, or they had) are asked about again, less and less often. */
const ASK_AGAIN_MS = [3000, 10_000, 30_000, 300_000];
const later = new Map<string, { tries: number; timer: ReturnType<typeof setTimeout> }>();
function askLater(m: Machine, away: boolean) {
    const had = later.get(m.id);
    clearTimeout(had?.timer);
    later.delete(m.id);
    if (!away) return;
    const tries = had?.tries ?? 0;
    later.set(m.id, { tries: tries + 1, timer: setTimeout(() => machineOfKey(m.key) && overviewOf(m.key) === "connected" && void askAgain(m), ASK_AGAIN_MS[Math.min(tries, ASK_AGAIN_MS.length - 1)]) });
}
/** Servers of a machine's that haven't let this phone in yet, by the machine's id, and why. */
const waitingOn = new Map<string, { name: string; why: "away" | "old" }[]>();
/** Not those this phone has already: it reaches them itself, whether that machine does or not. */
export const waitingAt = (id: string) => (waitingOn.get(id) ?? []).filter((w) => !machines.some((m) => calledBy(m, id) === w.name));
const asking = new Map<string, Promise<void>>();
export function askAgain(m: Machine): Promise<void> {
    let now = asking.get(m.id);
    // It went away meanwhile: asked again when it's back.
    if (!now) asking.set(m.id, (now = introductions(m).catch(() => undefined).finally(() => asking.delete(m.id))));
    return now;
}

// Older servers send the entire list on every connection. While a conversation is
// on screen, or warming up beside a saved list on launch, let its window send
// session.open before that download can get ahead of it. Don't wait indefinitely
// for a stuck window. A list with a version always resumes in parallel.
function beforeFullList(name: string, rows: number) {
    if (rows <= 80 || document.hidden) return;
    const link = linkOf(name);
    if (!link || link.state === "open" || (link.state !== "connecting" && !link.resume?.())) return;
    return new Promise<void>((resolve) => {
        const stop = link.onState((state) => { if (state === "open" || state === "unavailable") done(); });
        // At 650 ms RTT and 64 kbps the upgrade alone took over 700 ms. A
        // stalled window still mustn't hold the whole list past this point.
        const timer = setTimeout(done, 1500);
        function done() {
            clearTimeout(timer);
            stop();
            resolve();
        }
    });
}

function watch(m: Machine) {
    if (watches.has(m.key) || m.old) return;
    const name = m.key;
    let was: MachineOverview["state"] | undefined;
    const w = new MachineWatch(name, {
        reach: () => connect(name),
        viaLocalPort: true,
        changed: () => {
            const o = w.overview();
            say(numbered({ type: "servers.overview", machine: o }));
            if (o.state === "connected" && was !== "connected" && !m.via) later.delete(m.id), void askAgain(machineOfKey(name) ?? m);
            was = o.state;
            // The hub socket delivers that overview in a microtask. Let the
            // window take its rows before announcing that the list is complete.
            queueMicrotask(() => { for (const fn of listeners) fn(); });
        },
        session: (change, seq) => {
            say(numbered({ type: "servers.session", name, ...change }));
            // A reply on the list can reveal a stalled chat while the person is just reading.
            if ("session" in change && !document.hidden) {
                const link = linkOf(name);
                if (link?.resume?.()?.id === change.session.id) link.checkAfterIdle(seq);
            }
        },
        notice: (n) => say({ type: "servers.notify", name, ...n }),
        // One added or removed on it: known here at once. What's being asked now may be from before.
        servers: () => { const now = machineOfKey(name); if (now && !now.via) void (asking.get(now.id) ?? Promise.resolve()).then(() => askAgain(now)); },
        kept: {
            read: () => read(`phone.kept.${name}`, []),
            write: (rows, base) => localStorage.setItem(`phone.kept.${name}`, JSON.stringify(base ? { ...base, rows } : rows)),
        },
        pending: { read: () => read(`phone.pending.${name}`, []), write: (v) => localStorage.setItem(`phone.pending.${name}`, JSON.stringify(v)) },
        // Someone holding a phone is waiting: sooner than a Mac tries its servers.
        retryMs: [1000, 2000, 5000, 10_000],
        retryDropped: quickRetry(),
        resumeLists: { front: () => !document.hidden, beforeFull: (rows) => beforeFullList(name, rows) },
    });
    watches.set(name, w);
    w.start();
}

const wakes = new Set<() => void>();
export const onWake = (fn: () => void) => void wakes.add(fn);
/** The app came back to the front: connections iOS dropped meanwhile are made again now. */
export function wake() {
    for (const fn of wakes) fn();
    for (const w of watches.values()) w.poke();
    // One added on the Mac since is there too.
    for (const m of machines) if (!m.via && overviewOf(m.key) === "connected") void askAgain(m);
}

/** Every machine that can be reached (or `only` one) has said how things are now, or `ms` is over: what was known of one may be from before the phone slept. */
export async function heard(ms: number, only?: string) {
    wake();
    const end = Date.now() + ms;
    const pause = (n: number) => new Promise((r) => setTimeout(r, n));
    const one = async (m: Machine) => {
        while (Date.now() < end) {
            const asked = Date.now();
            await watches.get(m.key)?.ask("peers.list", {}, 3000).catch(() => undefined);
            // Answered, be it by refusing: all it said before that has come.
            if (overviewOf(m.key) === "connected" && Date.now() - asked < 3000) break;
            await pause(250);
        }
        // What it brings may be new here.
        if (!m.via && overviewOf(m.key) === "connected") await Promise.race([askAgain(m), pause(Math.max(0, end - Date.now()))]);
    };
    const been = new Set<string>();
    while (Date.now() < end) {
        const next = machines.filter((m) => !m.removed && !m.old && !been.has(m.key) && (only === undefined || m.key === only));
        if (!next.length) return;
        for (const m of next) been.add(m.key);
        await Promise.all(next.map(one));
    }
}

const connected = () => new Map([...watches].filter(([, w]) => w.connectionState === "connected"));

/** Usage across the machines: each asked for its own alone, as a Mac would add its servers' in. */
async function usage(days: UsageDays, p: Record<string, unknown>): Promise<UsageSummary> {
    const up = connected();
    const said = await Promise.all(
        machines.map(async (m) => ({ name: m.name, summary: machineSummary(await up.get(m.key)?.ask("usage.summary", { ...p, days, first: undefined, alone: true }, 60_000).catch(() => undefined), days) })),
    );
    const first = said.find((x) => x.summary);
    if (!first) throw new Error(machines.length ? "None of your machines answered." : "Connect a machine first.");
    return withMachines(first.summary!, said.filter((x) => x !== first));
}

async function handle(method: string, p: Record<string, unknown>): Promise<unknown> {
    switch (method) {
        case "hello":
            return { version: "phone", protocol: 1, home: "/", platform: "ios", homeDir: "", user: "", host: boot.name, servers: Math.max(1, machines.length) } satisfies HelloResult;
        case "sessions.lists":
            return { sessions: [], archived: [], seq };
        case "sessions.list":
        case "projects.recent":
        case "providers.list":
        case "models.list":
        case "limits.get":
        case "served.get":
        case "themes.list":
        case "terminal.list":
            return [];
        case "keybindings.get":
            return { path: "" };
        case "settings.get":
            return read<GuiSettings>(SETTINGS, {});
        case "settings.update": {
            const now = { ...read<GuiSettings>(SETTINGS, {}), ...(p.patch as GuiSettings) };
            localStorage.setItem(SETTINGS, JSON.stringify(now));
            return now;
        }
        case "app.update.get":
        case "app.update.check":
            return { unavailable: "phone", available: false, changes: [], behind: 0, checking: false };
        case "servers.list":
            return { servers: machines.map((m) => ({ name: m.key, destination: "", connected: overviewOf(m.key) === "connected" })) };
        case "servers.overview":
            return { machines: [...watches.values()].map((w) => w.overview()), seq };
        case "servers.connect":
            return connect(String(p.name));
        case "servers.relay": {
            const w = watches.get(String(p.name));
            if (!w) throw new Error("That machine was removed.");
            const params = (p.params ?? {}) as Record<string, unknown>;
            // Asked about its worktree here: no window there would (state/actions.ts archive).
            if (p.method === "session.archive" || p.method === "session.archiveOffer") return w.ask(p.method, params);
            return relayedCall(String(p.method), params.id, params)((m, q) => w.call(m, q));
        }
        case "sessions.search": {
            const limit = Math.max(1, Math.min(Number(p.limit) || 50, 200));
            const up = connected();
            const missing = machines.some((m) => !m.removed && !m.old && !up.has(m.key));
            const none: SessionSearchResult = { hits: [], partial: false, unavailable: missing };
            const there = await searchServers(up, { query: String(p.query ?? ""), limit, alone: true, ...(typeof p.archived === "boolean" ? { archived: p.archived } : {}) });
            // Each asked for its own. One from before that has its servers' too: each session once, from the machine it's on.
            const all = withServers(none, there, limit * 4);
            const at = new Map([...watches].flatMap(([k, w]) => w.overview().sessions.map((s) => [s.id, k] as const)));
            const seen = new Set<string>();
            const hits = all.hits.filter((h) => {
                const one = `${h.id}:${h.seg}:${h.index}:${h.role}`;
                return !seen.has(one) && Boolean(seen.add(one));
            });
            return { ...all, hits: hits.map((h) => ({ ...h, machine: at.get(h.id) ?? h.machine })).slice(0, limit) };
        }
        case "sessions.searchWarm":
            for (const w of connected().values()) void w.ask("sessions.searchWarm", {}).catch(() => undefined);
            return null;
        case "sessions.trash":
            if (!p.servers) return [];
            const up = connected();
            return trashOnServers(up).then((r) => ({ ...r, silent: [...r.silent, ...machines.filter((m) => !up.has(m.key)).map((m) => m.key)].sort() }));
        case "suggestions.list": {
            const up = connected();
            const r = await suggestionsOnServers(up);
            // One still being connected to isn't away: what it has comes once it's there.
            const away = machines.filter((m) => !up.has(m.key) && !m.removed && !m.old && overviewOf(m.key) !== "connecting").map((m) => m.key);
            const listed = () => [...watches].flatMap(([k, w]) => w.overview().sessions.map((s) => [s.id, k] as const));
            return { rows: ofItsMachine(r.rows, listed()), sorting: ofItsMachine(r.sorting ?? [], listed()), silent: [...r.silent, ...away].sort() };
        }
        case "usage.summary":
            return usage(p.days as UsageDays, p);
        // A sign-in's page calls back on the machine it's for: that port, on this phone, while the card asks.
        case "servers.forward": {
            const m = machineOfKey(String(p.name));
            if (!m) throw new Error("That machine was removed.");
            await ask("forward", { id: m.id, relay: m.relay, port: p.port, local: p.port });
            return null;
        }
        // An MCP server's sign-in: its page ends by calling a port its machine listens on, which this phone's own is for a while.
        case "servers.mcpCallback": {
            const m = machineOfKey(String(p.name));
            const port = Number(new URL(new URL(String(p.url)).searchParams.get("redirect_uri") ?? "").port);
            if (!m || !port) throw new Error("This sign-in can't finish on this phone.");
            await ask("forward", { id: m.id, relay: m.relay, port, local: port });
            setTimeout(() => void ask("unforward", { id: m.id, port }).catch(() => undefined), 5 * 60_000);
            return null;
        }
        case "servers.unforward":
            return ask("unforward", { id: machineOfKey(String(p.name))?.id, port: p.port });
        case "session.shown":
        case "themes.showing":
        case "themes.report":
        case "problem.report":
        case "limits.refresh":
        case "projects.browserMove":
            return null;
        default: {
            // A session's own call: it comes here while its machine is out of reach.
            const on = p.id !== undefined && [...watches].find(([, w]) => w.overview().sessions.some((s) => s.id === p.id))?.[0];
            throw Object.assign(new Error(on ? `Can't reach ${machineOfKey(on)?.name ?? on}.` : "Can't reach that machine."), { code: "unsupported" });
        }
    }
}

own.open = (out) => {
    const send = (ev: ServerEvent) => out(JSON.stringify({ event: ev }));
    windows.add(send);
    for (const m of machines) watch(m);
    return {
        message(text) {
            const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> };
            void handle(method, params ?? {}).then(
                (result) => out(JSON.stringify({ id, result: result ?? null })),
                (e: Error & { code?: string; folder?: string }) => out(JSON.stringify({ id, error: { message: e.message, code: e.code, folder: e.folder } })),
            );
        },
        closed: () => windows.delete(send),
    };
};
