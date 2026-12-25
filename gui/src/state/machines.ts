import { batch, createEffect, createRoot, createSignal, untrack } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { planLimitKey, type PlanLimits, type GuiSettings, type PermissionModeId, type ProjectInfo, type ProviderInfo, type ProviderModels, type ServerEvent } from "@shared/protocol";
import { fromWireLimits } from "@shared/timeline";
import type { Rpc, ConnectionState } from "../lib/rpc";
import { allLinks, linkProblem, linkTo, opened, type LinkProblem } from "../lib/machine-links";
import { machine } from "../lib/platform";
import { settingsTab } from "./ui";
import { pickedPatch, type Picked } from "../lib/picked";
import { rpc, away, awayOn, setAwayCount, machineOf, homeAway, setHomeAway, homeOn, awayMachine, restoredOn, app, setApp, type Draft } from "./app";
import { reportError } from "./toasts";
import { handles, handleVersion, onScreen, keepDraft } from "./handles";
import { reopen } from "./sessions";

/** The permission mode picked on Home on each other machine, for the window's life (app.homeMode is this computer's). */
const [awayModes, setAwayModes] = createStore<Record<string, PermissionModeId>>({});
/** Each other machine's recent projects, for Home's project menu while it's on that machine. */
const [machineProjects, setMachineProjects] = createStore<Record<string, ProjectInfo[]>>({});
export function machineProjectsAgain(on: string, link: Rpc): Promise<unknown> {
    return link.call("projects.recent", {}).then((p) => setMachineProjects(on, reconcile(p, { key: "path" })), () => undefined);
}
/** Each other machine's settings, for Home on it: the model, effort and permission mode a session made there starts with. */
const [machineSettings, setMachineSettings] = createStore<Record<string, GuiSettings>>({});
function machineSettingsAgain(on: string, link: Rpc): Promise<unknown> {
    return link.call("settings.get", {}).then((s) => setMachineSettings(on, reconcile(s)), () => undefined);
}

/**
 * Home in `cwd` on `on`, over the connection a session of it opened here has. False (and nothing changed) when none
 * of its sessions is: it isn't connected to here.
 */
export function homeOnMachine(on: string, cwd: string): boolean {
    const id = [...awayOn].find(([k, m]) => m === on && away.has(k))?.[0];
    // Or Home's own, when it's there already (another of its projects picked on Home).
    const link = id !== undefined ? away.get(id) : homeAway()?.on === on ? homeAway()!.link : undefined;
    if (!link) return false;
    homeOnLink(on, cwd, link);
    return true;
}
/** Home in `cwd` on `on`, over `link` (linkFor's): what it shows of that machine is asked for again behind it. */
export function homeOnLink(on: string, cwd: string, link: Rpc) {
    batch(() => {
        setHomeAway({ on, cwd, link });
        setApp("homeCwd", cwd);
        setApp("activeId", undefined);
    });
    if (!(on in machineSettings)) machineSettingsAgain(on, link);
    machineProjectsAgain(on, link);
    if (!(on in machineModels)) machineModelsAgain(on, link);
}
/**
 * `pick` taken up on machine `on` (undefined: the window's own), over `link`, once its settings and models are in:
 * where it has that model, a new session there starts as picked here (lib/picked.ts), as when the window goes there.
 */
export function carryPick(pick: Picked, on: string | undefined, link: Rpc) {
    const settings = on === undefined ? app.settings : machineSettings[on];
    const models = (on === undefined ? app.models : (machineModels[on] ?? [])).flatMap((g) => g.models);
    const patch = settings && pickedPatch(pick, settings, models);
    if (!patch) return;
    // Shown at once; what the machine then says it has is what stays.
    if (on === undefined) setApp("settings", { ...app.settings, ...patch });
    else setMachineSettings(on, patch);
    void link.call("settings.update", { patch }).then(
        (s) => (on === undefined ? setApp("settings", s) : setMachineSettings(on, reconcile(s))),
        reportError,
    );
}
/** What Home on `on` names from the start (its settings and models), asked for and in. */
export function machineReady(on: string, link: Rpc): Promise<unknown> {
    return Promise.all([machineSettingsAgain(on, link), machineModelsAgain(on, link)]);
}
/** Home has been on `on` in this window: its settings, models and latest project are known (asked for again behind). */
export function machineKnown(on: string): { cwd: string } | undefined {
    const cwd = machineProjects[on]?.[0]?.path;
    return cwd && on in machineSettings && on in machineModels ? { cwd } : undefined;
}

/** The settings Home starts a session with: its machine's. */
export function homeSettings(): GuiSettings {
    const on = homeOn();
    return (on !== undefined && machineSettings[on]) || app.settings;
}
/** The permission mode picked on Home: its machine's own (a server's is Bypass; this computer's is never set by a server's). */
export function homeModeOf(): PermissionModeId | undefined {
    const on = homeOn();
    const picked = on !== undefined ? awayModes[on] : app.homeMode;
    // Bypass picked, then turned off in Settings: a session wouldn't start in it, so it's no longer the pick.
    return picked === "bypassPermissions" && !homeSettings().allowBypass ? undefined : picked;
}
/** Picked on Home on another machine: kept for it while the window's open, as app.homeMode is here. False on the window's own. */
export function setHomeAwayMode(mode: PermissionModeId): boolean {
    const on = homeOn();
    if (on === undefined) return false;
    setAwayModes(on, mode);
    return true;
}
/** The recent projects Home's menu offers: those of the machine it's on. */
export function homeProjects(): ProjectInfo[] {
    const on = homeOn();
    return on !== undefined ? (machineProjects[on] ?? []) : app.projects;
}
/** Home's draft: one for each machine, so what's typed for one isn't sent on another. */
export const homeDraftKey = () => (homeOn() === undefined ? "home" : `home@${homeOn()}`);

/** A setting picked on Home on another machine: saved there. Undefined on the window's own. */
export function updateHomeSettings(patch: Partial<GuiSettings>): Promise<GuiSettings> | undefined {
    const on = homeOn();
    if (on === undefined) return undefined;
    const link = homeAway()!.link;
    if (machineSettings[on]) setMachineSettings(on, patch);
    return link.call("settings.update", { patch } as never).then((s: GuiSettings) => (setMachineSettings(on, reconcile(s)), s));
}

/** Each other machine's models, as its Cavvy lists them: for its sessions opened in this window (modelsFor). */
const [machineModels, setMachineModels] = createStore<Record<string, ProviderModels[]>>({});
/** The models to offer in `sessionId`: its machine's. */
export function modelsFor(sessionId: string | undefined): ProviderModels[] {
    const on = awayMachine(sessionId);
    return on === undefined ? app.models : (machineModels[on] ?? []);
}
/** That machine's models asked for again (`refresh`: from its providers, as Refresh asks). */
export function machineModelsAgain(on: string, link: Rpc, refresh = false): Promise<unknown> {
    return Promise.all([link.call("models.list", { refresh }).then((m) => setMachineModels(on, reconcile(m, { key: "provider" })), () => undefined), machineProvidersAgain(on, link)]);
}
/** Each other machine's providers, as its Cavvy lists them: its CLIs' accounts, for its sessions opened in this window (providersFor). */
const [machineProviders, setMachineProviders] = createStore<Record<string, ProviderInfo[]>>({});
/** The providers of `sessionId`'s machine: whose accounts its model menu offers. */
export function providersFor(sessionId: string | undefined): ProviderInfo[] {
    const on = awayMachine(sessionId);
    return on === undefined ? app.providers : (machineProviders[on] ?? []);
}
function machineProvidersAgain(on: string, link: Rpc): Promise<unknown> {
    const listed = link.call("providers.list", {}).then((p) => setMachineProviders(on, reconcile(p, { key: "id" })), () => undefined);
    void link.call("limits.get", {}).then((l) => Array.isArray(l) && setMachineLimits(on, reconcile(Object.fromEntries(l.map((x) => [planLimitKey(x.provider, x.accountId), fromWireLimits(x)])))), () => undefined);
    return listed;
}
/** Each other machine's plan limits, as its Cavvy knows them: its accounts are its own ("Default" there isn't this computer's). */
const [machineLimits, setMachineLimits] = createStore<Record<string, Record<string, PlanLimits>>>({});
/** The aliases' served models of `sessionId`'s machine's accounts: this computer's only (another machine's aren't known here). */
export function servedFor(sessionId: string | undefined): Record<string, string> {
    return awayMachine(sessionId) === undefined ? app.served : {};
}
/** The plan limits of `sessionId`'s machine's accounts. */
export function limitsFor(sessionId: string | undefined): Record<string, PlanLimits> {
    const on = awayMachine(sessionId);
    return on === undefined ? app.limits : (machineLimits[on] ?? {});
}

/** Each other machine's connection, as it is now: for its sessions opened here (connFor). */
const [linkStates, setLinkStates] = createStore<Record<string, ConnectionState>>({});
/** Why each other machine's connection is down, while it is: for the banner of its session on screen (problemFor). */
const [linkIssues, setLinkIssues] = createStore<Record<string, LinkProblem | undefined>>({});
/** Why the connection `sessionId` is shown over (another machine's) is down, if it is and that's known. */
export function problemFor(sessionId: string | undefined): (LinkProblem & { machine: string }) | undefined {
    const on = awayMachine(sessionId);
    const issue = on !== undefined && connFor(sessionId) !== "open" ? linkIssues[on] : undefined;
    return issue && { ...issue, machine: on! };
}
/** The state of the connection `sessionId` is shown over: its machine's, or the window's own. */
export function connFor(sessionId: string | undefined): ConnectionState {
    return connOn(awayMachine(sessionId));
}
/** The state of the connection to machine `on` (awayMachine's names; undefined: the window's own). */
export function connOn(on: string | undefined): ConnectionState {
    return on === undefined ? app.conn : (linkStates[on] ?? "connecting");
}
/**
 * What another machine says that's for this window: what's said of its sessions opened here. Not its lists, its
 * toasts, its settings: those are the window's own machine's. Nor its notifications but a background task's end
 * (said in its session's view): this computer's Cavvy says them, for that machine's sessions opened here or not.
 */
function forUs(e: ServerEvent): boolean {
    if (e.type === "notify") return e.kind === "background";
    // Its browser's and simulator's state: what the agent opened there is said here (its pictures aren't: the panes offer
    // a window on that machine for them, RightPanel).
    return e.type === "session.ops" || e.type === "session.reload" || e.type === "draft" || e.type === "browser.state" || e.type === "simulator.state";
}
/** The session on screen (start), undefined while the window is hidden. */
let shownNow: () => string | undefined = () => undefined;
/**
 * Each machine's Cavvy is told which of its sessions is on screen, and the others that none of theirs is: so each
 * wakes this window less for what isn't (a session left on another machine streams at the hidden pace there).
 */
function tellShown() {
    const id = shownNow();
    // In a split, the other pane too, to its machine when the focused one isn't on it.
    const shown = id === undefined ? [] : [id, ...onScreen.beside().filter((x) => x !== id)];
    // One not linked yet is the window's only if it's on the window's machine.
    const mine = (x: string, link: Rpc) => (away.get(x) ?? ((machineOf(x) ?? "") === (machine ?? "") ? rpc : undefined)) === link;
    const on = (link: Rpc) => shown.find((x) => mine(x, link));
    // And those of its on screen that can be read: not under Settings, their transcripts in and shown (not still
    // opening). Only those are seen, for every window.
    const tell = (link: Rpc) => {
        const reading = settingsTab() ? [] : shown.filter((x) => mine(x, link) && app.opening?.id !== x && handles.get(x)?.ready() === true);
        void link.call("session.shown", { id: on(link), reading }).catch(() => undefined);
    };
    if (app.conn === "open") tell(rpc);
    for (const link of new Set([...allLinks(), ...away.values()])) if (link.state === "open") tell(link);
}
/** Connections already listened to: what each says of its sessions comes to the window's handling of its own. */

export function watchShown() {
    // The server's told what's on screen, so it can wake this window less for what isn't.
    const [hidden, setHidden] = createSignal(document.hidden);
    document.addEventListener("visibilitychange", () => setHidden(document.hidden));
    shownNow = () => (hidden() ? undefined : app.activeId);
    createRoot(() => createEffect(() => {
        const id = shownNow();
        // Whether each on screen can be read changes as Settings covers it and as its transcript comes and shows.
        settingsTab();
        handleVersion();
        void app.opening?.id;
        if (id) for (const x of [id, ...onScreen.beside()]) handles.get(x)?.ready();
        onScreen.beside();
        // Each connection that's open hears it, the window's own or not (tellShown checks each). Only on these changes:
        // not each time a row it looks a machine up in changes.
        void app.conn;
        untrack(tellShown);
    }));
}

const heard = new WeakSet<Rpc>();

/** Machines whose connection a terminal panel holds (machineLink): kept, though none of their sessions is open here. */
export const heldLinks = new Set<string>();

/**
 * The connection to machine `on` (awayMachine's names: "" this computer, in a window on a server), made if it isn't,
 * and kept: not waited on, so one that can't be reached yet keeps trying by itself (a terminal panel waits for it).
 */
export function machineLink(on: string): Promise<Rpc> {
    heldLinks.add(on);
    return linkMade(on || undefined);
}

/** The connection to `name`'s Cavvy started now, not waited on: about to be picked from the list of machines. */
export function warmLink(name: string | undefined) {
    void linkMade(name).catch(() => undefined);
}

/** Connected to `name`'s Cavvy (undefined: this computer's), to open a session of it in this window. */
export async function linkFor(name: string | undefined): Promise<Rpc> {
    const link = await linkMade(name);
    await opened(link, name);
    return link;
}

/** The connection to `name`'s Cavvy, made and listened to if it isn't: not waited on. */
async function linkMade(name: string | undefined): Promise<Rpc> {
    // This computer's Cavvy says where a server's is. In a window on a server it's another connection of the window's.
    const home = machine ? (await import("../lib/machines")).home : undefined;
    const on = name ?? "";
    const theirs = (e: ServerEvent, from: Rpc) => {
        const sessionId = (e as { sessionId?: unknown }).sessionId;
        // As if heard on the window's own connection: what listens there (onEvent, the browser's state) has it.
        if (typeof sessionId === "string" && away.get(sessionId) === from && forUs(e)) rpc.hear(e);
        // Its models changed (a key added there): asked for again, if they were asked for.
        else if (e.type === "models.changed" && on in machineModels) machineModelsAgain(on, from);
        // A draft for a session it's making for this window, said before it's linked here (madeOn takes it then).
        else if (e.type === "draft" && typeof sessionId === "string" && !away.has(sessionId)) earlyDraft(sessionId, from, { text: e.text, images: e.images, files: e.files, after: e.after });
        // Its accounts' limits, as they move: for the meter of its sessions here.
        else if (e.type === "limits" && on in machineLimits) setMachineLimits(on, planLimitKey(e.limits.provider, e.limits.accountId), reconcile(fromWireLimits(e.limits)));
    };
    const link = linkTo(name, home ?? rpc, home, theirs);
    if (!heard.has(link)) {
        heard.add(link);
        // A reply overdue on it is said as one on the window's own is.
        link.onSlow((slow) => slowOn(link, slow));
        // This window's own, if it's this computer's connection in a window on a server: heard there by the servers code too.
        if (link === home) link.onEvent((e) => theirs(e, link));
        setLinkStates(on, link.state);
        // Dropped and back: its sessions here have what they missed (session.open's since), as the window's own do.
        link.onState((s) => {
            batch(() => {
                setLinkStates(on, s);
                setLinkIssues(on, s === "open" ? undefined : linkProblem(link));
            });
            const mine = [...handles.values()].filter((h) => away.get(h.id) === link);
            if (s !== "open") return void mine.forEach((h) => h.setReady(false));
            void Promise.all(mine.map((h) => reopen(h)));
            if (mine.length && on in machineModels) machineModelsAgain(on, link);
            tellShown();
        });
    }
    return link;
}

/** Drafts each other machine said for a session before it was linked here: taken only once madeOn links it over that connection. */
const earlyDrafts = new WeakMap<Rpc, Map<string, Draft[]>>();
function earlyDraft(id: string, link: Rpc, d: Draft) {
    const of = earlyDrafts.get(link) ?? new Map<string, Draft[]>();
    earlyDrafts.set(link, of);
    of.set(id, [...(of.get(id) ?? []), d]);
    if (of.size > 20) of.delete(of.keys().next().value!);
}

/** The connections with a reply overdue (Rpc.onSlow): the window's own, and those to other machines its sessions are on. */
const slowConns = new Set<Rpc>();
export function slowOn(conn: Rpc, slow: boolean) {
    if (slow) slowConns.add(conn);
    else slowConns.delete(conn);
    setApp("slowRequest", slowConns.size > 0);
}

/** `id`, a session of machine `on`'s, is opened here over `link` from now on. */
export function linked(id: string, on: string | undefined, link: Rpc) {
    away.set(id, link);
    awayOn.set(id, on ?? "");
    setAwayCount((n) => n + 1);
    if (!((on ?? "") in machineModels)) machineModelsAgain(on ?? "", link);
    // And its settings: Home on it (a new session from this one) starts with them.
    if (!((on ?? "") in machineSettings)) machineSettingsAgain(on ?? "", link);
    tellShown();
}

/** What a suggested task's card reads and does of the window's machines and sessions (state/suggestions.ts, loaded with it). */
export const machinesInside = { away, awayOn, restoredOn, handles, machineModels, machineSettings, machineProviders, machineLimits, earlyDrafts, linked, keepDraft, machineReady, machineModelsAgain };
