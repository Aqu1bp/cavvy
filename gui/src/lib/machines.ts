// A window on a server: how it reaches the Cavvy there. This computer's own Cavvy makes the connection (an SSH
// tunnel, and a sign-in on the server: src/servers/manager.ts) and says where it is; the window then talks to the
// server's Cavvy directly, as it talks to this computer's when it's on none.

import { createSignal } from "solid-js";
import { reconcile } from "solid-js/store";
import type { ServerProblem, SessionSearchResult, UnknownHost } from "@shared/protocol";
import { credentials, electron, machine, MACHINE_KEY, windowKey } from "./platform";
import { Rpc, type Credentials } from "./rpc";
import { app, isNoProject, pendingPicked, rpc, setApp, setConnNote, themeEvents } from "../state/app";
import { PICKED_KEY } from "./picked";
import { pickedOf } from "./picked-leaving";
import { inspectorPane, PANE_KEY } from "../state/ui";

/** Why the window isn't on its server yet, for the cover that says so (components/Servers.tsx). */
export type MachineIssue =
    | { kind: "connecting"; text?: string; percent?: number }
    /** Its key isn't one this computer has seen: shown, and trusted only on the user's word. */
    | { kind: "unknown-host"; unknown: UnknownHost }
    /** The Cavvy there is another version than this one. `problem`: updating it was tried and didn't work. */
    | { kind: "other-version"; problem?: ServerProblem }
    /** Cavvy there was stopped on purpose: started again only when the user says. */
    | { kind: "stopped" }
    | { kind: "failed"; problem: ServerProblem };

const [issue, setIssue] = createSignal<MachineIssue | undefined>(machine ? { kind: "connecting" } : undefined);
export const machineIssue = issue;
/** Says where reaching the server stands. A failure is also said, in short, beside the window's "Reconnecting…". */
export function setMachineIssue(i: MachineIssue | undefined) {
    // Connected: the sign-in it was given works, and what's tried from here on is the connection's own doing.
    if (!i) {
        unproven = false;
        asked = false;
    }
    setIssue(i);
    const why = i?.kind === "failed" ? i.problem.message.replace(/\s+/g, " ").trim() : undefined;
    setConnNote(why && why.length > 70 ? `${why.slice(0, 69)}…` : why);
}

/** This computer's own Cavvy, for a window that's on a server; undefined for one that isn't (it's the window's own). */
/** How long a search in a window on a server waits for this computer's Cavvy. */
export const HOME_SEARCH_MS = 3_000;

export const home: Rpc | undefined = machine ? new Rpc(credentials, windowKey) : undefined;
if (home) {
    home.retriesCredentials = true;
    home.onEvent((e) => {
        if (e.type === "servers.progress" && e.name === machine && machineIssue()?.kind === "connecting") setMachineIssue({ kind: "connecting", text: e.text, percent: e.percent });
        // The app is this computer's: its update is shown in a window on a server too.
        if (e.type === "app.update") setApp("update", reconcile(e.info));
        // This computer's themes: the window shows them, whatever server it's on (state/theme-events.ts).
        if (e.type === "themes.changed" || e.type === "theme.apply") void themeEvents().then((m) => m.onThemeEvent(e));
    });
    // Asked for again whenever this computer's Cavvy is reached: what it said while it wasn't didn't arrive.
    home.onState((s) => s === "open" && void home.call("app.update.get", {}).then((u) => setApp("update", reconcile(u)), () => undefined));
    void home.connect();
    // And asked of it: whichever machine the window is on, what's asked about the update goes to this computer's
    // Cavvy. So does Usage: this computer's adds up every machine's. Set here, loaded before the window's own connection is made (its credentials come through this file).
    const route = rpc.route;
    const ask = (m: string, p: unknown) => (home.call as (m: string, p: unknown) => Promise<unknown>)(m, p);
    /** A call this route makes of the window's own Cavvy isn't routed again. */
    let own = false;
    /**
     * Search: the window's server searches its own sessions, as it always has, and this computer's Cavvy (while it's
     * reached) the rest: this computer's and the other servers'. Its hits are named from this window: this
     * computer's "", another server's by its name. Without it, the server's own stand.
     */
    /** The window's own server's hits: its own, whatever it says of them (one can't be opened on another machine). */
    const ownSearch = (params: unknown): Promise<SessionSearchResult> => {
        own = true;
        const here = rpc.call("sessions.search", params as never).then((r) => (Array.isArray(r.hits) ? { ...r, hits: r.hits.filter((h) => h && typeof h === "object" && typeof h.id === "string" && typeof h.at === "number").map(({ machine: _, ...h }) => h) } : r));
        own = false;
        return here;
    };
    const search = (params: unknown): Promise<SessionSearchResult> => {
        const here = ownSearch(params);
        // Not waited on past a server's own time to answer (far-search.ts FAR_SEARCH_MS): one that's stuck doesn't hold the window's own hits.
        const there = Promise.race([(ask("sessions.search", { ...(params as object), others: machine }) as Promise<SessionSearchResult>).catch(() => undefined), new Promise<undefined>((done) => setTimeout(done, HOME_SEARCH_MS))]);
        return Promise.all([here, there]).then(([a, b]) => {
            if (a.stale || !b || b.stale || !Array.isArray(b.hits)) return a;
            // As many as were asked for, as the Cavvys count them (engine.ts searchSessions).
            const asked = Number((params as { limit?: unknown }).limit);
            const limit = Math.max(1, Math.min(Math.floor(Number.isFinite(asked) ? asked : 50), 200));
            // Only what can be shown and opened; the window's own server's are its own to find.
            const theirs = b.hits.filter((h) => h && typeof h === "object" && typeof h.id === "string" && typeof h.at === "number" && h.machine !== machine).map((h) => ({ ...h, machine: h.machine ?? "" }));
            return { partial: a.partial || b.partial === true, ...(a.pending || b.pending === true ? { pending: true } : {}), hits: [...a.hits, ...theirs].sort((x, y) => y.at - x.at).slice(0, limit) };
        });
    };
    rpc.route = (method, params) => {
        if (method.startsWith("app.update.") || method === "usage.summary") return ask(method, params);
        if (!own && method === "sessions.search") return home.state === "open" ? search(params) : ownSearch(params);
        // Read ahead there too, for the search that follows.
        if (!own && home.state === "open" && method === "sessions.searchWarm") void ask(method, params).catch(() => undefined);
        return route?.(method, params);
    };
}

function homeOpen(): Promise<void> {
    if (!home || home.state === "open") return Promise.resolve();
    return new Promise((resolve) => {
        const off = home.onState((s) => {
            if (s !== "open") return;
            off();
            resolve();
        });
    });
}

/** The user's yes to the key that was shown: sent with the next attempt, once. */
let trusted: string[] | undefined;
export function trustMachine(fingerprints: string[]) {
    trusted = fingerprints;
}

/**
 * Whether the next attempt is the user's asking (opening the server, Try again, Trust, Start) or the connection
 * trying again by itself, which must not start a server that was stopped on purpose.
 */
let asked = true;
/** Connections waiting for the user's answer to what the cover asks (machineCredentials). */
let waiting: (() => void)[] = [];
export function userAsked() {
    asked = true;
    for (const go of waiting.splice(0)) go();
}

/**
 * The window's own connection was handed a sign-in and hasn't connected with it since: handed the same one again it
 * would fail again (it was taken away, or ran out), so the next asking is for a new one. Counted for the window's
 * own connection only: a pictures connection says nothing when it connects, and is given a sign-in that's kept
 * fresh (src/servers/manager.ts).
 */
let unproven = false;

/**
 * Where the server's Cavvy is, and what signs this window in there. Asked again each time a connection is made (the
 * window's own, and the one its Browser pane's pictures come over): after a drop it's the same address while the
 * tunnel held, and a new sign-in when the Cavvy there restarted or the old one ran out.
 * Throws for a failure that may pass (tried again by itself). When getting there needs the user (said in
 * machineIssue, asked by the cover), it waits for their answer and goes on from there, so every connection that was
 * waiting comes back with it.
 */
export async function machineCredentials(stream = false): Promise<Credentials | undefined> {
    if (!home || !machine) return undefined;
    for (;;) {
        await homeOpen();
        const trust = trusted;
        trusted = undefined;
        const retry = !asked;
        asked = false;
        const r = await home.call("servers.connect", { name: machine, ...(trust ? { trust } : {}), ...(retry ? { retry } : {}), ...(unproven && !stream ? { renew: true } : {}) });
        if (r.status === "connected") {
            if (!stream) unproven = true;
            return { url: r.url, token: r.token };
        }
        if (r.status === "failed") {
            setMachineIssue({ kind: "failed", problem: r.problem });
            throw new Error(r.problem.message);
        }
        setMachineIssue(r.status === "unknown-host" ? { kind: "unknown-host", unknown: r.unknown } : { kind: r.status });
        await new Promise<void>((answered) => waiting.push(answered));
    }
}

/** The Rpc that reaches this computer's own Cavvy: for the list of servers and what's done to them. */
export function homeRpc(own: Rpc): Rpc {
    return home ?? own;
}

/**
 * Puts this window on a server, or back on this computer, and loads it again there: on `session`, when one is given,
 * else on a new session (in `folder`, when one is given).
 */
export function switchMachine(name: string | undefined, session?: string, folder?: string) {
    try {
        if (name) sessionStorage.setItem(MACHINE_KEY, name);
        else sessionStorage.removeItem(MACHINE_KEY);
        // Where the window was (its session, its project) is the other machine's: here it would name nothing, or the wrong thing.
        if (session || folder) sessionStorage.setItem("cavvy.navigation", JSON.stringify(session ? { activeId: session } : { homeCwd: folder, none: isNoProject(folder) || undefined }));
        else sessionStorage.removeItem("cavvy.navigation");
        // The side panel stays on the tab it was on: it's the same window to the user.
        sessionStorage.setItem(PANE_KEY, inspectorPane());
        // From one new-session screen to another, so does what was picked for the session (lib/picked.ts): this
        // machine's, or what the window came with and hasn't taken up (it never got on this machine).
        const picked = !session && !app.activeId ? (pickedOf(app.settings, app.models.flatMap((g) => g.models)) ?? pendingPicked()) : undefined;
        if (picked) sessionStorage.setItem(PICKED_KEY, JSON.stringify(picked));
        else sessionStorage.removeItem(PICKED_KEY);
    } catch {
        return;
    }
    // The desktop app keeps the window's picture up meanwhile, so it changes once (desktop-electron/src/preload.ts).
    if (electron?.reloadHeld) electron.reloadHeld();
    else location.reload();
}
