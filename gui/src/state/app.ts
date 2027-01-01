// The GUI's state: the connection, the sidebar's sessions, models, providers
// and projects, and every open session's timeline (kept current from the
// server's ops, applied once per frame).

import { batch, createEffect, createMemo, createRoot, createSignal, untrack } from "solid-js";
import { createStore, produce, reconcile, unwrap, type SetStoreFunction } from "solid-js/store";
import { farId, remotePeer } from "../../../src/agent/peer-address";
import { planLimitKey, RELAYED_SESSION_METHODS, type PlanLimits } from "@shared/protocol";
import type { AgentRun, AgentsMore, AppUpdateInfo, GuiSettings, HelloResult, PermissionModeId, ProjectInfo, ProviderInfo, ProviderModels, ServerEvent, SessionOp, SessionResumed, SessionSnapshot, SessionSummary, SessionTurnsPage, WireFile } from "@shared/protocol";
import { agentsAfterDrop, applyOp, fromWireLimits, fromWireState, type SessionView } from "@shared/timeline";
import { readPlanLimits, servedKey } from "../lib/limits";
import { ConnectionLost, Rpc, RpcError, type ConnectionState } from "../lib/rpc";
import { allLinks, dropLink, LinkError, linkProblem, linkTo, opened, type LinkProblem } from "../lib/machine-links";
import { canReveal, credentials, focused, isElectron, isPhone, machine, notify, isDesktop, showWindow, windowKey, serversUi, setupUi, themeEvents } from "../lib/platform";
import { problemsToServer } from "../lib/problems";
import { prefs, setPrefs } from "./prefs";
import { COALESCE_MS, combineEnded, noticeRoute } from "../lib/background";
import { mayCreateFiles } from "../lib/pathcache";
import { listChanges } from "../lib/list-changes";
// filelinks imports rpc from here: used only once events arrive, so the cycle is harmless.
import { paths } from "./filelinks";
import { repeatedToast, ToastLifetime, toastMs, type Toast, type ToastAction } from "../lib/toasts";
export type { Toast } from "../lib/toasts";
import { NO_PROJECT, projectFolder, worktreeRemote } from "../lib/home-project";
import { basename } from "../lib/format";
import { DelayedPending } from "../lib/delayed-pending";
import { safeRenderText } from "../lib/render-error";
import { afterFailedReopen } from "../lib/reopen";
import { jumpTarget, setAgentFocus, setFindOpen, setInspectorPane, setReview, setJumpTarget, setSettingsTab, settingsTab } from "./ui";
import { applyKeybindingsFile, keymap } from "./keybindings";
import { orderSessions } from "../lib/session-order";
import { composerStorage } from "../lib/drafts";
import { pickedPatch, takePicked, type Picked } from "../lib/picked";
import { composerDrafts, composerStashes } from "../lib/composer-draft";
import { onStep } from "../lib/stream-clock";
import { waitedOn } from "../lib/waited-on";
import { placeBefore } from "../../../src/transcript/position";
import { keyedTurn, restoredShown, transcriptPositions, type TurnKey } from "../lib/transcript-scroll";

export { serversUi, setupUi, themeEvents };
/** What's said of a chat from Home that couldn't get a worktree of its own (actions.ts createIn). */
export const unmadeWorktree = () => import("./unmade");
/** Why a window on a server isn't connected, in a few words, for the banner that says it's reconnecting. */
export const [connNote, setConnNote] = createSignal<string>();
export const rpc = new Rpc(machine ? async (stream?: boolean) => (await serversUi()).machineCredentials(stream) : credentials, windowKey);
// In a browser there's no app to keep what goes wrong in the page: the server it came from does.
if (!isElectron) rpc.onState((s) => s === "open" && problemsToServer((p) => rpc.state === "open" && (void rpc.call("problem.report", p).catch(() => undefined), true)));

/**
 * Sessions of another machine opened in this window (activate), by id: the connection to that machine's Cavvy
 * (lib/machine-links.ts) that what's asked of each goes over, and what it says of each comes back on.
 */
const away = new Map<string, Rpc>();
/** And the machine each is on ("" for this computer). */
const awayOn = new Map<string, string>();
const handles = new Map<string, SessionHandle>();
/** Each open under way: one asked for again meanwhile (the other of two side by side, state/split.ts) waits for it. */
const openingNow = new Map<string, Promise<SessionHandle>>();
let ahead: { id: string; connection: number; opened: Promise<SessionHandle> } | undefined;
const aheadFor = (id: string | undefined) => (ahead && ahead.id === id && ahead.connection === connectionVersion ? ahead.opened : undefined);
/** Counts each session recorded in `away`: what reads them (linkedMachine) is run again. */
const [awayCount, setAwayCount] = createSignal(0);
/** The machine `id` is opened here from and the connection to it, once it's recorded (another machine's session). */
export function linkedMachine(id: string): { on: string; link: Rpc } | undefined {
    awayCount();
    const link = away.get(id);
    return link && { on: awayOn.get(id)!, link };
}
rpc.route = (method, params) => {
    // A session's own call names it `id`; one about something of a session's (a path in it), `sessionId`. Others'
    // ids (an account's, a terminal's) aren't sessions', whatever they're called.
    // What this computer lends a server's session (offers.*) is this computer's own, whichever machine that session is
    // on. So are the pages it holds for a new session there (projects.browserMove).
    if (method.startsWith("offers.") || method === "projects.browserMove") return undefined;
    const p = params as { id?: unknown; sessionId?: unknown } | undefined;
    const id = /^(session|browser|simulator)\./.test(method) && typeof p?.id === "string" ? p.id : typeof p?.sessionId === "string" ? p.sessionId : undefined;
    const link = id !== undefined ? away.get(id) : undefined;
    // What a row offers, while that machine can't be reached: through this computer's Cavvy (state/other-machines.ts),
    // which does it at once and sends it there once it's back.
    if (link && link.state !== "open" && RELAYED_SESSION_METHODS.some((m) => m === method)) return undefined;
    return link ? (link.call as (m: string, p: unknown) => Promise<unknown>)(method, params) : undefined;
};
const findRow = (is: (s: SessionSummary) => boolean) => app.sessions.find(is) ?? app.archived.find(is);
/** A session's row in the lists, archived ones included. */
export const rowOf = (id: string | undefined) => findRow((s) => s.id === id);
/** Where the chat belongs. The local computer is undefined, an unknown location is null. */
export function knownMachineOf(id: string): string | undefined | null {
    // A fork opened on another machine can arrive before its row.
    const opened = awayOn.get(id);
    if (opened !== undefined) return opened || undefined;
    // The list can lose a row on refresh. A cached chat or a read already under way on
    // the window's connection still belongs to it, even if a server lists the same id.
    if (!isPhone && (handles.has(id) || openingNow.has(id) || aheadFor(id))) return machine;
    const at = rowOf(id);
    if (at) return at.machine;
    // A saved chat can be read while the list is still arriving.
    const saved = restoredOn.get(id);
    return saved === undefined ? null : saved || undefined;
}
/** Use the window's machine only when we have no information about the chat. */
export function machineOf(id: string): string | undefined {
    const on = knownMachineOf(id);
    return on === null ? machine : on;
}
/**
 * Home in a folder of another machine's (newSession with one of its sessions on screen): what's sent from it makes a
 * session there, as opening one of its sessions opens it here, over the connection to it. The window isn't loaded
 * again for it (0.2-0.5 s, and what was typed meanwhile went astray).
 */
const [homeAway, setHomeAway] = createSignal<{ on: string; cwd: string; link: Rpc }>();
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
/** The other machine Home is on, while it's shown in that machine's folder ("" this computer, in a window on a server). */
export function homeOn(): string | undefined {
    const h = homeAway();
    return h && app.activeId === undefined && app.homeCwd === h.cwd ? h.on : undefined;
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
export function homeOnLink(on: string, cwd: string, link: Rpc, recent?: ProjectInfo[]) {
    batch(() => {
        setHomeAway({ on, cwd, link });
        setApp("homeCwd", cwd);
        setApp("activeId", undefined);
    });
    if (recent) setMachineProjects(on, reconcile(recent, { key: "path" }));
    else machineProjectsAgain(on, link);
    if (isPhone) void machineReady(on, link, true);
    else {
        if (!(on in machineSettings)) machineSettingsAgain(on, link);
        if (!(on in machineModels)) machineModelsAgain(on, link);
    }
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
// Repeated short trips out of the app, or picking a session just as the link opens,
// shouldn't each fetch the whole catalogue. Explicit refreshes and change events still do.
const checked = new WeakMap<Rpc, number>();
/** What Home on `on` names from the start (its settings and models), asked for and in. */
export function machineReady(on: string, link: Rpc, automatic = false): Promise<unknown> {
    if (isPhone) {
        if (link.state !== "open" || (automatic && Date.now() - (checked.get(link) ?? -Infinity) < 30_000)) return Promise.resolve();
        checked.set(link, Date.now());
    }
    return Promise.all([machineSettingsAgain(on, link), machineModelsAgain(on, link)]);
}
/** Home has been on `on` in this window: its settings, models and latest project are known (asked for again behind). */
export function machineKnown(on: string): { cwd: string } | undefined {
    const cwd = machineProjects[on]?.[0]?.path;
    return cwd && on in machineSettings && on in machineModels ? { cwd } : undefined;
}
/** Home back on the window's own machine. */
export function homeHere() {
    setHomeAway(undefined);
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
/**
 * The other machine `sessionId` is opened here from, if it is (a server's name; "" this computer, in a window on a
 * server). No session: Home's, while it's on another machine.
 */
export function awayMachine(sessionId: string | undefined): string | undefined {
    return sessionId !== undefined ? awayOn.get(sessionId) : homeOn();
}
/** Whether what's asked about `sessionId` (none: Home's) crosses a network: it's on a server, or the window is. */
export function overLink(sessionId: string | undefined): boolean {
    const on = awayMachine(sessionId);
    return on !== undefined ? on !== "" : machine !== undefined || app.hello?.far === true;
}
/** An editor can open the files of `sessionId`: not a server's. (From a phone, the Mac's own editor opens the Mac's.) */
export const editorReaches = (sessionId: string | undefined) => isPhone || !(awayMachine(sessionId) ?? machine);
/** What a button that opens a file of it says: with no editor to open it, the Files tab does (openInEditor). */
export const openFileLabel = (sessionId: string | undefined) => (editorReaches(sessionId) ? "Open in editor" : "Open file");
/** A new session from `sessionId` (its project, New session while it's shown) goes on its machine: this is it, when that isn't the window's. */
export function machineFor(sessionId: string | undefined): { machine?: string } | undefined {
    const on = awayMachine(sessionId);
    return on === undefined ? undefined : { machine: on || undefined };
}
/** Another machine's session, by its row, not opened here (its connection still being made, or that machine unreachable). */
export function awayUnopened(id: string | undefined): boolean {
    return id !== undefined && !awayOn.has(id) && machineOf(id) !== machine;
}
/** The folder Home shows once `id`, on screen, is gone: its own, unless it's another machine's (it names nothing on the window's); then the window's latest project. */
export function homeCwdAfter(id: string): string | undefined {
    return awayOn.has(id) || awayUnopened(id) ? (app.projects[0]?.path ?? app.hello?.startCwd) : app.homeCwd;
}
/** Where a panel listing the folders at `link` starts: beside the project in view when that one's there, else beside the latest one here. */
export function foldersFrom(link: Rpc): string {
    const id = app.activeId;
    const beside = !awayUnopened(id) && rpcFor(id) === link ? app.homeCwd : link === rpc ? (app.projects[0]?.path ?? app.hello?.startCwd) : undefined;
    return beside?.replace(/\/[^/]+\/?$/, "") || "~";
}
/** The folder Home goes to from a session: the project it was started from, for one in a worktree Cavvy made it there. */
export function homeFolderOf(id: string, cwd: string): string {
    return rowOf(id)?.from ?? handleFor(id)?.view.state.from ?? cwd;
}
/** A session made on another machine from one of its sessions opened here (a fork, a plan carried out, a side chat): on there too. */
export function sameMachine(from: string, made: string) {
    const link = away.get(from);
    if (!link || away.get(made) === link) return;
    away.set(made, link);
    awayOn.set(made, awayOn.get(from)!);
    setAwayCount((n) => n + 1);
}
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

/** Whether Finder can show `sessionId`'s files: they're on this computer, and so is the window. */
export const revealsIn = (sessionId: string) => canReveal && awayMachine(sessionId) === undefined;
/** The connection to ask about `sessionId` over what isn't named by it (the files in its folder: fs.mentions). */
export function rpcFor(sessionId: string | undefined): Rpc {
    if (sessionId === undefined) return homeOn() !== undefined ? homeAway()!.link : rpc;
    return away.get(sessionId) || rpc;
}
/** Each other machine's models, as its Cavvy lists them: for its sessions opened in this window (modelsFor). */
const [machineModels, setMachineModels] = createStore<Record<string, ProviderModels[]>>({});
/** The models to offer in `sessionId`: its machine's. */
export function modelsFor(sessionId: string | undefined): ProviderModels[] {
    const on = awayMachine(sessionId);
    return on === undefined ? app.models : (machineModels[on] ?? []);
}
/** That machine's models asked for again (`refresh`: from its providers, as Refresh asks). */
function machineModelsAgain(on: string, link: Rpc, refresh = false): Promise<unknown> {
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
    void readPlanLimits(link).then((l) => setMachineLimits(on, reconcile(byAccount(l))), () => undefined);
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
/** Refresh in the model menu of `sessionId`: its machine's list, or this computer's. */
export function refreshModelsFor(sessionId: string | undefined, refresh = false): Promise<void> {
    const on = awayMachine(sessionId);
    if (on === undefined) return refreshModels(refresh);
    machineModelsAgain(on, rpcFor(sessionId), refresh);
    return Promise.resolve();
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
// Opening a chat changes the selection, link and handle in quick succession.
// A new socket needs the full state, then only changes to it.
const lastShown = new WeakMap<Rpc, { id?: string; reading: string[] }>();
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
        const next = { id: on(link), reading };
        const had = lastShown.get(link);
        if (had && had.id === next.id && had.reading.length === reading.length && had.reading.every((x, i) => reading[i] === x)) return;
        lastShown.set(link, next);
        void link.call("session.shown", next).catch(() => {
            if (lastShown.get(link) === next) lastShown.delete(link);
        });
    };
    if (app.conn === "open") tell(rpc);
    for (const link of new Set([...allLinks(), ...away.values()])) if (link.state === "open") tell(link);
}
/** Connections already listened to: what each says of its sessions comes to the window's handling of its own. */
const heard = new WeakSet<Rpc>();

/** Machines whose connection a terminal panel holds (machineLink): kept, though none of their sessions is open here. */
const heldLinks = new Set<string>();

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
        if (isPhone) link.resume = () => {
            const h = app.activeId && handles.get(app.activeId);
            return h && h.epoch && away.get(h.id) === link ? reopening(h) : undefined;
        };
        // Dropped and back: its sessions here have what they missed (session.open's since), as the window's own do.
        link.onState((s) => {
            if (s !== "open") lastShown.delete(link);
            const mine = [...handles.values()].filter((h) => away.get(h.id) === link);
            // Ask for the chat on screen first, before a panel reacting to the connection
            // coming back can get in front of it. It may be last among eight kept open.
            if (isPhone && s === "open") {
                const active = mine.findIndex((h) => h.id === app.activeId);
                if (active >= 0) void reopen(mine.splice(active, 1)[0]!);
            }
            batch(() => {
                setLinkStates(on, s);
                setLinkIssues(on, s === "open" ? undefined : linkProblem(link));
            });
            if (s !== "open") return void mine.forEach((h) => h.setReady(false));
            void Promise.all(mine.map((h) => reopen(h)));
            if (isPhone) {
                if (mine.length || (app.activeId && away.get(app.activeId) === link) || homeOn() === on) void machineReady(on, link);
            } else if (mine.length && on in machineModels) machineModelsAgain(on, link);
            tellShown();
        });
    }
    return link;
}
rpc.retriesCredentials = isDesktop;

// ---------------------------------------------------------------------------
// Toasts
//
// Confirmations and notices drop into the title bar's row (Toasts.tsx), at most two, each for a
// moment. Errors don't: they're cards by the composer (ErrorCards.tsx) and stay until they're
// dismissed, or until the code that raised them clears them. A repeat bumps the count of the one up.

// Two rows fit in the title bar's row.
const MAX_TOASTS = 2;
const MAX_QUEUED_TOASTS = 10;
/** Errors waiting to be dismissed: past this many, the oldest without an action goes. */
const MAX_ERRORS = 20;
let toastId = 0;
export const [toasts, setToasts] = createStore<Toast[]>([]);
const toastTimers = new Map<number, { life: ToastLifetime; duration: number; message: string; timer?: ReturnType<typeof setTimeout> }>();
const toastQueue: (Toast & { duration: number })[] = [];

const isError = (t: Toast) => t.level === "error";
/** The title bar's toasts: all but the errors. */
const notices = () => toasts.filter((t) => !isError(t));

function showQueuedToasts() {
    while (notices().length < MAX_TOASTS && toastQueue.length) {
        const { duration, ...item } = toastQueue.shift()!;
        // Waiting in the queue uses none of the toast's visible lifetime.
        const life = new ToastLifetime(duration, performance.now());
        if (document.hidden) life.pause("hidden", performance.now());
        toastTimers.set(item.id, { life, duration, message: item.message });
        setToasts((t) => [...t, item]);
        scheduleToast(item.id);
    }
}

function scheduleToast(id: number) {
    const entry = toastTimers.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    // An error waits for you.
    if (toasts.find((t) => t.id === id)?.level === "error") return;
    if (!entry.life.paused) entry.timer = setTimeout(() => dismissToast(id), entry.life.remaining(performance.now()));
}

export function pauseToast(id: number, reason: "hover" | "focus" | "hidden", paused: boolean) {
    const entry = toastTimers.get(id);
    if (!entry) return;
    if (paused) entry.life.pause(reason, performance.now());
    else entry.life.resume(reason, performance.now());
    scheduleToast(id);
}

export function toast(message: string, level: Toast["level"] = "info", actionOrActions?: ToastAction | ToastAction[], ms?: number) {
    const [action, ...additionalActions] = Array.isArray(actionOrActions) ? actionOrActions : actionOrActions ? [actionOrActions] : [];
    const existing = repeatedToast(toasts, message, level, action);
    if (existing) {
        const index = toasts.findIndex((t) => t.id === existing.id);
        setToasts(index, "count", existing.count + 1);
        toastTimers.get(existing.id)?.life.restart(toastMs(level, ms, action), performance.now());
        scheduleToast(existing.id);
        return;
    }
    const item: Toast = { id: ++toastId, level, message, count: 1, action, additionalActions: additionalActions.length ? additionalActions : undefined };
    const duration = toastMs(level, ms, action);
    if (level === "error") {
        // An error's action is a fix ("Show", "Try again"), not one operation's Undo: the same error with the same
        // fix is one card, counted, with the latest fix (repeatedToast keeps every Undo apart, so it doesn't merge these).
        const same = action && toasts.find((t) => isError(t) && !t.running && t.message === message && t.action?.label === action.label);
        if (same) {
            setToasts(toasts.indexOf(same), { count: same.count + 1, action, additionalActions: item.additionalActions });
            return;
        }
        // Straight into the error stack, which keeps them (it shows two and counts the rest).
        toastTimers.set(item.id, { life: new ToastLifetime(duration, performance.now()), duration, message });
        setToasts((t) => [...t, item]);
        capErrors(item.id);
        return;
    }
    const waiting = repeatedToast(toastQueue, message, level, action);
    if (waiting) {
        waiting.count++;
        return;
    }
    toastQueue.push({ ...item, duration });
    if (notices().length >= MAX_TOASTS) {
        const idle = notices().find((t) => !t.action && !t.running && !toastTimers.get(t.id)?.life.interacting);
        if (idle) dismissToast(idle.id);
    }
    showQueuedToasts();
    while (toastQueue.length > MAX_QUEUED_TOASTS) {
        const oldest = toastQueue.findIndex((t) => !t.action);
        // Recovery actions take precedence over the queue limit when none can be dropped.
        if (oldest < 0) break;
        toastQueue.splice(oldest, 1);
    }
}

/**
 * Past the cap the oldest errors go: ones without a fix first, then the oldest not running its fix.
 * Never `added`, the error just raised (it's the one you haven't seen yet). While every other error is
 * running its fix, there may be more for a moment: each fix as it ends calls this again (runToastChoice).
 */
function capErrors(added: number) {
    for (;;) {
        const errors = toasts.filter(isError);
        if (errors.length <= MAX_ERRORS) return;
        const others = errors.filter((t) => t.id !== added && !t.running);
        const oldest = others.find((t) => !t.action) ?? others[0];
        if (!oldest) return;
        dismissToast(oldest.id);
    }
}

/** A note that no longer holds (what it offered is done): taken away, shown or still waiting its turn. */
export function withdrawToast(message: string, forItem?: (t: Toast) => boolean) {
    const matches = (t: Toast) => t.message === message && !isError(t) && (!forItem || forItem(t));
    for (let i = toastQueue.length - 1; i >= 0; i--) if (matches(toastQueue[i]!)) toastQueue.splice(i, 1);
    for (const t of toasts.filter(matches)) dismissToast(t.id);
}

export function dismissToast(id: number) {
    clearTimeout(toastTimers.get(id)?.timer);
    toastTimers.delete(id);
    setToasts((t) => t.filter((x) => x.id !== id));
    showQueuedToasts();
}

export function runToastAction(id: number) {
    return runToastChoice(id, 0);
}

export async function runToastChoice(id: number, index: number) {
    const item = toasts.find((t) => t.id === id);
    const entry = toastTimers.get(id);
    const action = index === 0 ? item?.action : item?.additionalActions?.[index - 1];
    if (!action || item?.running || !entry) return;
    setToasts((t) => t.id === id, "running", true);
    entry.life.pause("action", performance.now());
    scheduleToast(id);
    try {
        if ((await action.run()) !== false) {
            dismissToast(id);
            return;
        }
        throw new RpcError("Action failed. Try again.");
    } catch (e) {
        if (!toasts.some((t) => t.id === id)) {
            reportError(e);
            return;
        }
        // The toast itself becomes the error card, keeping its action for an explicit retry (a separate
        // error would leave the failed Undo to time out). Its place in the title bar frees.
        const message = e instanceof Error ? e.message : String(e);
        setToasts((t) => t.id === id, { level: "error", message: `${entry.message}: ${message}` });
        showQueuedToasts();
    } finally {
        // A failed action gets its full lifetime again (an error's has no end), never an automatic retry.
        entry.life.restart(entry.duration, performance.now());
        entry.life.resume("action", performance.now());
        setToasts((t) => t.id === id, "running", false);
        scheduleToast(id);
        // Running, it couldn't go to keep the cap; now it, or another, can (this one's kept if it failed again).
        capErrors(id);
    }
}

export function reportError(e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    toast(msg, "error");
}

// ---------------------------------------------------------------------------
// App store

export interface AppState {
    conn: ConnectionState;
    slowRequest: boolean;
    hello?: HelloResult;
    sessions: SessionSummary[];
    archived: SessionSummary[];
    sessionsLoaded: boolean;
    /** The recent projects have been asked for and answered: with no folder then, there's none to start in. */
    projectsLoaded: boolean;
    sessionsError: boolean;
    models: ProviderModels[];
    modelsLoading: boolean;
    /** Models have been listed at least once (so "none" means none). */
    modelsLoaded: boolean;
    providers: ProviderInfo[];
    projects: ProjectInfo[];
    settings: GuiSettings;
    /** The session in the main view; none for the home screen. */
    activeId?: string;
    opening?: { id: string; visible: boolean; error?: string; waitingFor?: "machine" | "connection" };
    /** The project new sessions start in. */
    homeCwd?: string;
    /** The mode picked on the home screen, which new sessions start in; the saved default until then. */
    homeMode?: PermissionModeId;
    seen: Record<string, number>;
    /** The agent CLIs' plan limits, by provider and account: the account's, shared by its sessions. */
    limits: Record<string, PlanLimits>;
    /** The model each alias was last served as, by servedKey (provider, account, alias): which model limits cover it. */
    served: Record<string, string>;
    /** The desktop app's updates from main (Settings → About, and the rail's Update button while there's one). */
    update?: AppUpdateInfo;
}

const SEEN_KEY = "cavvy.seen";
const NAVIGATION_KEY = "cavvy.navigation";

/**
 * The session the window was showing as it loaded, and the machine it's on ("" this computer), when that isn't the
 * window's: it's opened from there again (machineOf), its row maybe not listed yet.
 */
const restoredOn = new Map<string, string>();
/** `id` is on machine `on` though its row may not be listed: shown from there before the reload (a split's other pane, state/split.ts), or found there by search. */
export function restoredFrom(id: string, on: string) {
    restoredOn.set(id, on);
}

/** Resolve a quoted sender on tap. A listed or already open copy on another machine must not take its place. */
export function senderSession(from: string, here: string, resolve: (name: string) => string | undefined): string | undefined {
    const at = remotePeer(from);
    const id = at?.id ?? from;
    if (!id || farId(id)) return;
    const on = at ? resolve(at.on) : here;
    if (on === undefined) return;
    const known = knownMachineOf(id);
    if (known !== null && (known ?? "") !== on) return;
    if (known === null) restoredFrom(id, on);
    return id;
}

/** The folder Home is restored in stands for "No project". */
let restoredNone: true | undefined;

/** Per webview/tab, separate from device-wide preferences and auth links. */
function loadNavigation(): Pick<AppState, "activeId" | "homeCwd"> {
    try {
        const saved = JSON.parse(sessionStorage.getItem(NAVIGATION_KEY) ?? "null");
        if (typeof saved?.activeId === "string" && typeof saved?.on === "string") restoredOn.set(saved.activeId, saved.on);
        restoredNone = saved?.homeCwd && saved.none;
        const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
        return { activeId: text(saved?.activeId), homeCwd: text(saved?.homeCwd) };
    } catch {
        return {};
    }
}

function loadSeen(): Record<string, number> {
    try {
        return JSON.parse(localStorage.getItem(SEEN_KEY) ?? "null") ?? {};
    } catch {
        return {};
    }
}

export const [app, setApp] = createStore<AppState>({
    conn: "connecting",
    slowRequest: false,
    sessions: [],
    archived: [],
    sessionsLoaded: false,
    projectsLoaded: false,
    sessionsError: false,
    models: [],
    modelsLoading: false,
    modelsLoaded: false,
    providers: [],
    projects: [],
    settings: {},
    seen: loadSeen(),
    limits: {},
    served: {},
    ...loadNavigation(),
});

/** The window's own machine (undefined) isn't this computer in a window on a server (""): one's mode isn't shown for the other's folder. */
export const homeKey = (path: string, on: string | undefined) => `${on === undefined ? "" : `@${on}`}\n${path}`;
/**
 * Home's folder, on its machine (homeKey), as Home last inspected it: whether its server offers a new session there a
 * worktree of its own, what one starts from when that isn't the folder's commit, the mode one starts in with none
 * picked, the project a worktree belongs to (an older one says none of them), and whether it stands for "No project"
 * (kept over a reload, so its folder is never named meanwhile).
 */
export const [homeInspected, setHomeInspected] = createSignal<{ key: string } & Partial<ProjectInfo> | undefined>(restoredNone && { key: homeKey(app.homeCwd!, undefined), none: true });
export function rememberHomeInspection(key: string, info: ProjectInfo) {
    setHomeInspected({ ...info, key });
}
/** What Home last inspected, if it's `cwd` on `on`. */
const inspectedAt = (cwd: string | undefined, on: string | undefined) => {
    const i = homeInspected();
    return cwd && i?.key === homeKey(cwd, on) ? i : undefined;
};
/** And of its folder now, on the machine it's on. */
const homeInfo = (cwd = app.homeCwd) => inspectedAt(cwd, homeOn());
/** How many sessions are listed. The lists change as replies stream; this, only as sessions come and go. */
const rowCount = createRoot(() => createMemo(() => app.sessions.length + app.archived.length));
/**
 * `cwd` (Home's) is where sessions without a project go (projects.none), not a project: as its server says it of the folder,
 * else of the recent ones, else by the sessions started there. Those are gone through only for a folder neither knows, and
 * again only as sessions come and go (whether one has a project never changes): navigation's saving, below, always follows this.
 */
export function isNoProject(cwd = app.homeCwd): boolean {
    // Optional: a stand-in server may answer null for the projects (Cavvy's own always lists them).
    const p = homeInfo(cwd) ?? homeProjects()?.find((p) => p.path === cwd);
    return !!(p ? p.none : (rowCount(), untrack(() => findRow((s) => s.from === cwd && s.projectName === NO_PROJECT))));
}
/** What the project in `cwd` is called. */
export const projectLabel = (cwd: string) => (isNoProject(cwd) ? NO_PROJECT : basename(cwd));

/** Nothing connected: the model lists are in and none has a model. Kept while they load again (opening the model
 *  picker does that), so what depends on it doesn't go and come back. */
export const noModel = () => Boolean(app.modelsLoaded && app.models.every((g) => !g.models.length));

// Observe the store so all navigation paths (Home, send, import, deletion and
// sidebar activation) persist together, including direct setApp callers.
createRoot(() => {
    // Apart: what it's worked out from (the project list, the sessions) changes without navigation. Nothing is saved then, unless this changes.
    const none = createMemo(() => isNoProject());
    createEffect(() => {
        const id = app.activeId;
        // Another machine's: which, to open it from there again after a reload (machineOf). Read once as it's picked.
        const on = id !== undefined ? untrack(() => machineOf(id)) : undefined;
        // Home's folder on another machine isn't one here: a reload starts in this machine's latest.
        const homeCwd = homeOn() === undefined ? app.homeCwd : undefined;
        const saved = JSON.stringify({ activeId: id, homeCwd, none: (homeCwd && none()) || undefined, on: on !== machine ? (on ?? "") : undefined });
        try {
            sessionStorage.setItem(NAVIGATION_KEY, saved);
        } catch {
            // Storage can be disabled; navigation still works in memory.
        }
    });
});

function saveSeen() {
    try {
        localStorage.setItem(SEEN_KEY, JSON.stringify(app.seen));
    } catch {
        // fine
    }
}

export function markSeen(id: string, at = Date.now()) {
    setApp("seen", id, at);
    saveSeen();
}

/**
 * Sessions new to this window (another machine's, just heard of): seen as they are, so none starts unread. And
 * `unlisted`: those of another machine that are no longer listed here, of which nothing is kept.
 */
export function markSeenAll(list: SessionSummary[], unlisted: string[] = []) {
    batch(() => {
        for (const s of list) setApp("seen", s.id, s.updatedAt);
        for (const id of unlisted) setApp("seen", id, undefined!);
    });
    saveSeen();
}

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

export function isUnread(s: SessionSummary, active = s.id === app.activeId): boolean {
    if (active || s.status === "running") return false;
    // As its machine says (every window shows it the same), else as this window last saw it (a Cavvy before seenAt).
    const seen = s.seenAt ?? app.seen[s.id];
    return seen !== undefined ? s.updatedAt > seen + 1500 : false;
}

// ---------------------------------------------------------------------------
// Open sessions

/** What the server hands back to the input box. */
export interface Draft {
    text: string;
    images?: { mediaType: string; data: string }[];
    files?: WireFile[];
    /** After what's typed in the box (a steer handed back), not before it. */
    after?: boolean;
}

export interface SessionHandle {
    id: string;
    /** Reads can resume only after this handle's session has been opened on the server. */
    ready: () => boolean;
    setReady: (ready: boolean) => void;
    view: SessionView;
    set: SetStoreFunction<SessionView>;
    seq: number;
    /** Whose `seq` it is (SessionSnapshot.epoch): a reconnect asks for what it missed since, from it. */
    epoch?: string;
    /** Changes when turn and block ids may have been assigned anew, even on older servers without epochs. */
    turnGeneration?: number;
    queue: SessionOp[];
    scheduled: boolean;
    draft: () => Draft | undefined;
    setDraft: (d: Draft | undefined) => void;
    /** Hand back a draft, added to one no input box has taken yet. */
    addDraft: (d: Draft) => void;
    lastUsed: number;
}

/**
 * A session opens with its last this many turns at most, and no more than fit OPEN_BYTES (its first screens: with their
 * work folded, 7 to 17 of a long session's turns, against 100 that were 2.4 MB). The rest of its first page comes after
 * its first frame (Transcript), and the rest as they're asked for (loadEarlier).
 */
export const OPEN_TURNS = 100;
export const OPEN_BYTES = 64 * 1024;
/** Each handle's fetch of earlier turns under way: one at a time, so a page is never put in twice. */
const loadingEarlier = new Map<string, Promise<boolean>>();
/** One page on the way up to Show earlier. No change to what's being read until
 * the button is pressed. A rewind, an edit or another runtime invalidates it. */
const earlierPage = isPhone ? new WeakMap<SessionHandle, {
    first: string; epoch: string; fold: boolean; page: Promise<SessionTurnsPage | null>;
}>() : undefined;

export function prepareEarlier(h: SessionHandle) {
    if (!earlierPage || earlierPage.has(h) || loadingEarlier.has(h.id) || !h.ready() || !h.epoch
        || !h.view.earlier || h.view.gap || h.view.state.busy || h.id !== app.activeId) return;
    const first = h.view.turns[0]?.id, fold = !prefs.expandActivity;
    if (!first) return;
    const page = rpc.call("session.turnsAhead", { id: h.id, before: first, fold }).catch(() => null);
    earlierPage.set(h, { first, epoch: h.epoch, fold, page });
}
export const [handleVersion, setHandleVersion] = createSignal(0);
const KEEP_OPEN = 8;
/** Sessions on screen besides the one in view (two side by side, state/split.ts sets it): kept open, as that one is. */
export const onScreen: { beside: () => readonly string[] } = { beside: () => [] };
/**
 * What a session is opened with, the first time and again (a reconnect, a reload, one let go of and picked again): its
 * last turns, as fit its first screens. Not every turn the window had of it: after "Show earlier" or Find had them all,
 * that was the whole session again each time. The place read comes back with them (Transcript: loadEarlierTo).
 */
/**
 * How a window opens a session: its last turns, as many as fit OPEN_BYTES; finished ones with their work folded (what
 * only an opened row shows comes as the work is shown: loadTurn), unless work is shown expanded.
 */
// The phone lays out every turn it receives. Start with a few screens and leave
// the rest to Show earlier. Keep the usual larger allowance for offline reading.
const firstPage = () => ({ last: OPEN_TURNS, budget: isPhone ? 16 * 1024 : OPEN_BYTES, fold: !prefs.expandActivity, historyCounts: true });
const opening = (id: string) => ({ id, ...firstPage() });
/** Opened afresh: its snapshot (asked without `since`, that's what comes). */
const openFresh = (id: string) => rpc.call("session.open", opening(id)) as Promise<SessionSnapshot>;

export function handleFor(id: string | undefined): SessionHandle | undefined {
    handleVersion();
    return id ? handles.get(id) : undefined;
}

function adopt(snap: SessionSnapshot): SessionHandle {
    const id = snap.state.id;
    // Its unset fields come as null (an unset goal would be read as one).
    const state = fromWireState(snap.state);
    // Ops missed while it wasn't open (or the connection was down) may have created files.
    paths.sawSnapshot(id);
    // There after all (brought back while this window was away).
    sessionPresent(id);
    const existing = handles.get(id);
    if (existing) {
        const fresh = existing.epoch !== snap.epoch || !snap.epoch;
        existing.seq = snap.seq;
        existing.epoch = snap.epoch;
        existing.queue = [];
        const after = [...(renewing.get(id) ?? [])].map((fn) => fn());
        // A message shown as sent stays until its turn comes, unless the snapshot has it (working, or queued).
        const shown = sending.get(id);
        // (A fork shown before it was made, that is: what it had shown was this window's own.)
        const kept = shown && forksMaking.has(id) && !state.busy && !state.queued?.length ? existing.view.turns.find((t) => t.id === shown) : undefined;
        if (shown && !kept) sending.delete(id);
        batch(() => {
            if (fresh) {
                // session.shown also warms snapshots on the replacement runtime.
                const link = away.get(id) ?? rpc;
                if (lastShown.get(link)?.id === id) lastShown.delete(link);
                existing.turnGeneration = (existing.turnGeneration ?? 0) + 1;
                setHandleVersion((v) => v + 1);
            }
            existing.set(reconcile({ state, turns: kept ? [...snap.turns, { ...unwrap(kept) }] : snap.turns, agents: snap.agents ?? [], earlier: snap.earlier ?? 0, agentsMore: snap.agentsMore }, { key: "id", merge: false }));
            existing.setReady(true);
        });
        for (const fn of after) fn?.();
        return existing;
    }
    const h = createRoot(() => {
        const [view, set] = createStore<SessionView>({ state, turns: snap.turns, agents: snap.agents ?? [], earlier: snap.earlier ?? 0, agentsMore: snap.agentsMore });
        const [draft, setDraft] = createSignal<Draft | undefined>();
        const [ready, setReady] = createSignal(true);
        // While no input box has taken it (the session isn't shown), another draft adds to it rather than replacing it.
        const addDraft = (d: Draft) => setDraft((prev) => (prev ? { text: [prev.text, d.text].filter((t) => t).join("\n"), images: [...(prev.images ?? []), ...(d.images ?? [])], files: [...(prev.files ?? []), ...(d.files ?? [])], after: prev.after || d.after } : d));
        return { id, ready, setReady, view, set, seq: snap.seq, epoch: snap.epoch, queue: [] as SessionOp[], scheduled: false, draft, setDraft, addDraft, lastUsed: Date.now() };
    });
    handles.set(id, h);
    for (const d of draftsFor.get(id) ?? []) h.addDraft(d);
    draftsFor.delete(id);
    trim(id);
    setHandleVersion((v) => v + 1);
    return h;
}

/**
 * Return text and attachments to the session they came from, even after a switch. Keep the
 * latest few sessions' drafts until first opened or reopened after eviction.
 */
const draftsFor = new Map<string, Draft[]>();
export function receiveDraft(id: string, d: Draft) {
    const h = handles.get(id);
    if (h) h.addDraft(d);
    else keepDraft(id, d);
}
function keepDraft(id: string, d: Draft) {
    draftsFor.set(id, [...(draftsFor.get(id) ?? []), d]);
    if (draftsFor.size > 20) draftsFor.delete(draftsFor.keys().next().value!);
}

/** Drafts each other machine said for a session before it was linked here: taken only once madeOn links it over that connection. */
const earlyDrafts = new WeakMap<Rpc, Map<string, Draft[]>>();
function earlyDraft(id: string, link: Rpc, d: Draft) {
    const of = earlyDrafts.get(link) ?? new Map<string, Draft[]>();
    earlyDrafts.set(link, of);
    of.set(id, [...(of.get(id) ?? []), d]);
    if (of.size > 20) of.delete(of.keys().next().value!);
}

/** A session this window had open, asked for again after its connection was back: what it missed, or a snapshot. */
const reopening = (h: SessionHandle) => ({ ...opening(h.id), ...(h.epoch ? { since: { epoch: h.epoch, seq: h.seq } } : {}) });
function reopen(h: SessionHandle): Promise<unknown> {
    return rpc.call("session.open", reopening(h))
        .then((r) => ("resumed" in r ? caughtUp(h, r) : adopt(r)), (e) => reopenFailed(h.id, e));
}

/**
 * A session this window had open, back after its connection dropped with only what it missed (SessionResumed): those
 * ops, after any still waiting, on the view as it is; where it was read, the turns it had paged in, all kept.
 */
function caughtUp(h: SessionHandle, r: SessionResumed): SessionHandle {
    const after = [...(renewing.get(h.id) ?? [])].map((fn) => fn());
    h.queue.push(...r.ops);
    h.seq = r.seq;
    flush(h);
    // Ops missed may have created files.
    if (mayCreateFiles(r.ops)) paths.forgetMissing(h.id);
    sessionPresent(h.id);
    h.setReady(true);
    for (const fn of after) fn?.();
    return h;
}

/** What's shown of each session, told when it comes again (adopt): read with the turns it had, it returns what to do with those it has now. */
const renewing = new Map<string, Set<() => (() => void) | void>>();

/**
 * `fn` runs as `h` comes again from the server (a reconnect, a reload), with its turns as they were; what it returns,
 * with them as they are now. They may be numbered anew: the server may have read the session in again meanwhile.
 * Returns what stops it.
 */
export function onRenew(h: SessionHandle, fn: () => (() => void) | void): () => void {
    let set = renewing.get(h.id);
    if (!set) renewing.set(h.id, (set = new Set()));
    set.add(fn);
    return () => {
        set.delete(fn);
        if (!set.size && renewing.get(h.id) === set) renewing.delete(h.id);
    };
}

/** What's shown of each session, told when its turns are replaced (a rewind's reset) after they're applied. */
const resetting = new Map<string, Set<() => void>>();

/** `fn` runs once `h`'s turns have been replaced by the server's (a reset op). Returns what stops it. */
export function onReset(h: SessionHandle, fn: () => void): () => void {
    let set = resetting.get(h.id);
    if (!set) resetting.set(h.id, (set = new Set()));
    set.add(fn);
    return () => {
        set.delete(fn);
        if (!set.size && resetting.get(h.id) === set) resetting.delete(h.id);
    };
}

/** No longer open here. */
function letGo(h: SessionHandle) {
    handles.delete(h.id);
}

/**
 * Few sessions stay subscribed; the rest are closed (the server keeps running them). Those working or waiting on the
 * user stay, and aren't counted: KEEP_OPEN is of the others. Counted, twelve waiting on plans had every other session
 * closed, the one just left too, each opened afresh on the way back (another machine's: 119-137 ms, against 14-19).
 * Not one holding a message handed back that no box has taken yet: it'd be lost. Nor `opened`, just made or opened to
 * be shown (not yet the one in view): with the others all working or waiting on the user, it was the one closed, and
 * what was typed into it went nowhere. Nor one with a side chat open, which closing it would throw away.
 */
function trim(opened: string) {
    const kept = (h: SessionHandle) => h.view.state.busy || h.draft() !== undefined || h.view.state.sideChat !== undefined;
    let idle = 0;
    for (const h of handles.values()) if (!kept(h)) idle++;
    if (idle <= KEEP_OPEN) return;
    const shown = onScreen.beside();
    const old = [...handles.values()].filter((h) => h.id !== opened && h.id !== app.activeId && !shown.includes(h.id) && !kept(h)).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const h of old.slice(0, idle - KEEP_OPEN)) {
        letGo(h);
        void rpc.call("session.close", { id: h.id }).catch(() => undefined);
    }
}

/**
 * A message shown as sent before the server has it (showSending): its turn, by session, until the server's own comes.
 * Shown only once the server's turn came, the prompt was on screen a round trip after Enter (13-16 ms here; a remote
 * link's round trip there).
 */
const sending = new Map<string, string>();
let sendingIds = 0;

/** `text`, sent to session `id` that isn't working, shown at once as its turn: undone by what's returned. */
export function showSending(id: string, text: string): (taken: boolean) => void {
    const h = handles.get(id);
    if (!h) return () => undefined;
    const turnId = `sending-${++sendingIds}`;
    // One still shown (taken, its turn not here yet) gives way: two at once would leave the first for good.
    const was = sending.get(id);
    if (was) dropSending(h, was);
    sending.set(id, turnId);
    h.set(produce((v) => {
        v.turns.push({ id: turnId, status: "running", prompt: { text }, blocks: [], startedAt: Date.now() });
    }));
    // Answered: what came before the answer (its turn, as a rule) is applied first, so no frame has neither. Taken but
    // its turn not here yet (a session still starting answers first): it stays until its turn or its place in the
    // queue comes (flush), for a moment at most.
    return (taken) => {
        if (h.queue.length) flush(h);
        if (!taken) return dropSending(h, turnId);
        if (sending.get(h.id) === turnId) setTimeout(() => dropSending(h, turnId), SENDING_WAIT_MS);
    };
}

/** How long a message shown as sent waits for its turn after the server took it. */
const SENDING_WAIT_MS = 15_000;

function dropSending(h: SessionHandle, turnId: string) {
    if (sending.get(h.id) !== turnId) return;
    sending.delete(h.id);
    h.set(produce((v) => {
        const i = v.turns.findIndex((t) => t.id === turnId);
        if (i >= 0) v.turns.splice(i, 1);
    }));
}

function flush(h: SessionHandle) {
    h.scheduled = false;
    if (!h.queue.length) return;
    const ops = h.queue;
    h.queue = [];
    // The server's turn for a message shown as sent takes its place, in the same update.
    const shown = sending.get(h.id);
    if (shown && ops.some((op) => op.op === "turn" || op.op === "reset" || (op.op === "state" && "queued" in op.patch))) batch(() => dropSending(h, shown));
    batch(() =>
        h.set(
            produce((v) => {
                for (const op of ops) applyOp(v, op);
            }),
        ),
    );
    if (ops.some((op) => op.op === "reset")) for (const fn of resetting.get(h.id) ?? []) fn();
    if (ops.some((op) => op.op === "turn")) letGoOutOfSight(h);
}

/**
 * A session open but out of sight keeps only the turns it shows when it's back; those before go, and come back as "Show
 * earlier" or scrolling up brings them, as for one opened anew. Left at its end (or never shown): what opening it anew
 * takes (openedKeeps), one turn at least. Left being read higher up: the pages down from there (restoredShown). Only the
 * one on screen let go of them (back at its end, nothing running): one working out of sight kept every turn it did, with
 * each step's input and output, about 190 KB a turn of sub-agent work (a real run, 8 sessions, 30 minutes: 48 MB of
 * window heap and climbing).
 * Measured only when the session has another turn (or its view has just gone): a step streaming in changes none before it.
 * Not one whose view is in the window: the one shown just before, which Panes keeps built out of sight (parked) to be
 * shown again as it was left, or one held on the stage while another opens. It's let go of once its view goes, after
 * that's kept where it was read (transcriptMounted).
 */
function letGoOutOfSight(h: SessionHandle, left = false) {
    if (h.id === app.activeId || onScreen.beside().includes(h.id) || handles.get(h.id) !== h) return;
    if (mountedViews.get(h.id)) return;
    const turns = h.view.turns;
    if (!left && trimmedAt.get(h) === turns.length) return;
    const saved = transcriptPositions.get(h.id);
    const reading = saved && !saved.bottom && saved.anchor;
    forgetEarlier(h, reading ? restoredShown(turns.map((t) => t.id), saved) : openedKeeps(turns));
    trimmedAt.set(h, h.view.turns.length);
}

/** How many transcript views each session has in the window (Panes: shown, parked, or held while another opens). */
const mountedViews = new Map<string, number>();

/**
 * A session's transcript view put in the window, or taken out (after it's kept where it was read): taken out, the
 * session is out of sight, and keeps only what opening it anew takes.
 */
export function transcriptMounted(h: SessionHandle, mounted: boolean) {
    const n = (mountedViews.get(h.id) ?? 0) + (mounted ? 1 : -1);
    if (n > 0) return void mountedViews.set(h.id, n);
    mountedViews.delete(h.id);
    if (!mounted) setTimeout(() => letGoOutOfSight(h, true), 0);
}

/** Each session's count of turns when letGoOutOfSight last looked. */
const trimmedAt = new WeakMap<SessionHandle, number>();

/**
 * How many of the latest turns a session opened anew is sent: as many as fit OPEN_BYTES back from the latest, one at
 * least, measured as the server measures them (Runtime.snapshot: each as JSON). What's here can be more than what's sent
 * (a step's whole output, not folded), so this keeps no more than an open would.
 */
export function openedKeeps(turns: readonly unknown[]): number {
    let size = 0;
    for (let i = turns.length - 1; i > 0; i--) {
        size += JSON.stringify(unwrap(turns[i])).length;
        if (size >= OPEN_BYTES) return turns.length - i;
    }
    return turns.length;
}

function schedule(h: SessionHandle) {
    if (h.scheduled) return;
    h.scheduled = true;
    // Frames don't run in a hidden window; don't let updates wait for it to come back.
    if (document.visibilityState !== "visible") setTimeout(() => flush(h), 200);
    // On screen: in step with the frames. Not on screen: at once, asking for no frame (10 streaming out of sight drew
    // 20 frames a second that showed nothing).
    else if (h.id === app.activeId || onScreen.beside().includes(h.id)) onStep(() => flush(h));
    else setTimeout(() => flush(h), 0);
}

/** At the next frame, with whatever came before it (in order). */
function flushSoon(h: SessionHandle) {
    if (document.visibilityState !== "visible") return schedule(h);
    requestAnimationFrame(() => flush(h));
}

/** The server closed the session (archived with its worktree): this window no longer has it open. */
export function dropHandle(id: string) {
    if (!handles.delete(id)) return;
    setHandleVersion((v) => v + 1);
}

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
function openAhead() {
    ahead = undefined;
    const id = app.activeId;
    // Another machine's is opened over a connection of its own (activate).
    if (!id || handles.has(id) || machineOf(id) !== machine) return;
    const opened = openFresh(id).then(adopt);
    // Its failure is restoreActiveSession's to show.
    opened.catch(() => undefined);
    ahead = { id, connection: connectionVersion, opened };
}

/**
 * Turns before those the window has (it opened with its last OPEN_TURNS), put in before them: `count` more, back to
 * the turn holding message `through`, or `all` of them. False when they couldn't be had (the session's turns were
 * replaced meanwhile, as by a rewind: then it has them all already) or the server didn't answer.
 */
export function loadEarlier(h: SessionHandle, how: { count?: number; through?: { seg: number; index: number }; all?: boolean; upTo?: number } = {}): Promise<boolean> {
    const going = loadingEarlier.get(h.id);
    // One at a time: the next asks from where that one left off.
    const run = (going ?? Promise.resolve(true)).then(async () => {
        // A page far up asked for while one is here already (with its gap): that one goes back into the gap first.
        if (how.upTo !== undefined && h.view.gap) dropPage(h);
        if (!h.view.earlier) return true;
        const first = h.view.turns[0]?.id;
        if (!first) return false;
        const fold = !prefs.expandActivity;
        const ahead = earlierPage?.get(h);
        earlierPage?.delete(h);
        const ready = ahead && ahead.first === first && ahead.fold === fold && !Object.keys(how).length ? await ahead.page : null;
        const page = ready && ahead?.epoch === h.epoch && ready.seq === h.seq
            ? ready : await rpc.call("session.turns", { id: h.id, before: first, fold, ...how });
        // Ops sent before this answer are in it: those still queued go first, to the turns already here.
        flush(h);
        if (h.view.turns[0]?.id !== first) return false;
        batch(() => h.set(produce((v) => {
            v.turns.unshift(...page.turns);
            v.earlier = page.earlier;
            if (page.skipped && page.turns.length) v.gap = { after: page.turns.at(-1)!.id, count: page.skipped };
            // Their sub-agents whole: the window had only what its list shows of them (AgentRun.partial), or only
            // counted them (agentsMore).
            for (const a of page.agents ?? []) {
                const i = v.agents.findIndex((x) => x.id === a.id);
                // (One listed, of a turn sent folded, doesn't take the place of one whole.)
                if (i >= 0) {
                    if (!a.partial || v.agents[i]!.partial) v.agents[i] = a;
                } else {
                    v.agents.push(a);
                    if (v.agentsMore) v.agentsMore = lessAgents(v.agentsMore, a);
                }
            }
        })));
        return true;
    });
    const settled = run.catch(() => false);
    loadingEarlier.set(h.id, settled);
    void settled.finally(() => { if (loadingEarlier.get(h.id) === settled) loadingEarlier.delete(h.id); });
    return settled;
}

/** The page before a gap let go of: its turns are the gap's (earlier than them, `earlier`'s), and no gap is left. */
function dropPage(h: SessionHandle) {
    const gap = h.view.gap;
    if (!gap) return;
    const at = h.view.turns.findIndex((t) => t.id === gap.after);
    batch(() => h.set(produce((v) => {
        v.turns.splice(0, at + 1);
        v.earlier = (v.earlier ?? 0) + at + 1 + gap.count;
        v.gap = undefined;
    })));
}

/** The gap's next page (those after the page fetched far up), in one request: false when it couldn't be had, "moved" when the gap changed meanwhile. */
const fillingGap = new Map<string, Promise<boolean | "moved">>();
/** `put`: told, in the same update, how many turns went in (a view counting what it shows from the end shows them too). */
export function fillGap(h: SessionHandle, count = 40, put?: (n: number) => void): Promise<boolean | "moved"> {
    const going = fillingGap.get(h.id);
    if (going) return going;
    const run = (async () => {
        const gap = h.view.gap;
        if (!gap) return true;
        const at = h.view.turns.findIndex((t) => t.id === gap.after);
        const next = h.view.turns[at + 1]?.id;
        if (at < 0 || !next) return "moved";
        const page = await rpc.call("session.turns", { id: h.id, before: next, after: gap.after, count, fold: !prefs.expandActivity });
        flush(h);
        const now = h.view.gap;
        if (!now || now.after !== gap.after || h.view.turns[at + 1]?.id !== next) return "moved";
        batch(() => {
            put?.(page.turns.length);
            h.set(produce((v) => {
            v.turns.splice(at + 1, 0, ...page.turns);
            v.gap = page.skipped && page.turns.length ? { after: page.turns.at(-1)!.id, count: page.skipped } : undefined;
            for (const a of page.agents ?? []) {
                const i = v.agents.findIndex((x) => x.id === a.id);
                if (i >= 0) {
                    if (!a.partial || v.agents[i]!.partial) v.agents[i] = a;
                } else {
                    v.agents.push(a);
                    if (v.agentsMore) v.agentsMore = lessAgents(v.agentsMore, a);
                }
            }
            }));
        });
        return true;
    })().catch(() => false);
    fillingGap.set(h.id, run);
    void run.finally(() => { if (fillingGap.get(h.id) === run) fillingGap.delete(h.id); });
    return run;
}

/** Whole before its view opens (a sub-agent of a turn the window doesn't have): the view's first frame is all of it. */
export function agentReady(agentId: string): Promise<void> {
    for (const h of handles.values()) {
        const a = h.view.agents.find((x) => x.id === agentId);
        if (a) return a.partial ? loadAgent(h, agentId) : Promise.resolve();
    }
    return Promise.resolve();
}

/**
 * The window keeps only the last `keep` of a session's turns (the reader's back at its end after reading far up): the
 * rest are as the session opened without them (`earlier`, session.turns has them), and their sub-agents as their list
 * shows them. What it holds stays what's on screen, not all it was ever scrolled through.
 */
export function forgetEarlier(h: SessionHandle, keep: number) {
    const drop = h.view.turns.length - keep;
    // Not while a page of them is coming: it's put in before the first it has.
    if (drop <= 0 || loadingEarlier.has(h.id)) return;
    batch(() => h.set(produce((v) => {
        // Past a gap: what's let go of before it, and the gap with it, are earlier ones now.
        const gapAt = v.gap ? v.turns.findIndex((t) => t.id === v.gap!.after) : -1;
        const gone = new Set(v.turns.splice(0, drop).map((t) => t.id));
        v.earlier = (v.earlier ?? 0) + drop;
        if (v.gap && gapAt >= 0 && drop > gapAt) {
            v.earlier += v.gap.count;
            v.gap = undefined;
        }
        v.agents = agentsAfterDrop(v.agents, gone);
    })));
}

/** A count of sub-agents not sent, less one that has come (with its turn). */
function lessAgents(more: AgentsMore, a: AgentRun): AgentsMore | undefined {
    const count = more.count - 1;
    return count > 0 ? { count, failed: Math.max(0, more.failed - (a.status === "failed" ? 1 : 0)) } : undefined;
}

/** Each session's fetch of its sub-agents' list under way (loadAgentList). */
const loadingAgentList = new Map<string, Promise<void>>();

/**
 * The sub-agents a session's window was only told the number of (agentsMore: finished, of turns it hasn't been sent),
 * as their rows show them: for its Agents list's Finished fold, as that's shown.
 */
export function loadAgentList(h: SessionHandle): Promise<void> {
    const going = loadingAgentList.get(h.id);
    if (going) return going;
    const run = rpc.call("session.agentList", { id: h.id }).then((list) => {
        h.set(produce((v) => {
            const have = new Set(v.agents.map((a) => a.id));
            // In the server's order (as they started), those the window has kept where they are.
            for (const a of list) if (!have.has(a.id)) v.agents.push(a);
            v.agentsMore = undefined;
        }));
    }, () => undefined).finally(() => loadingAgentList.delete(h.id));
    loadingAgentList.set(h.id, run);
    return run;
}

/** Each turn's fetch under way (loadTurn). */
const loadingTurn = new Map<string, Promise<void>>();

/**
 * A turn whole, and its sub-agents, for one sent with its work folded (Turn.folded), put in its place: as its work is
 * about to be shown (opened, found in), which waits for it.
 */
export function loadTurn(h: SessionHandle | undefined, turnId: string): Promise<void> {
    if (!h || !h.view.turns.some((t) => t.id === turnId && t.folded)) return Promise.resolve();
    const key = `${h.id}:${turnId}`;
    const going = loadingTurn.get(key);
    if (going) return going;
    const run = rpc.call("session.turn", { id: h.id, turnId }).then((r) => {
        if (!r) return;
        // Ops sent before this answer are in it: those still queued go first.
        flush(h);
        batch(() => h.set(produce((v) => {
            // Filled in where it is (the same turn: its view isn't made again).
            const t = v.turns.find((x) => x.id === turnId);
            if (t?.folded) {
                Object.assign(t, r.turn);
                delete t.folded;
            }
            for (const a of r.agents) {
                const j = v.agents.findIndex((x) => x.id === a.id);
                if (j < 0) v.agents.push(a);
                else if (v.agents[j]!.partial) v.agents[j] = a;
            }
        })));
    }, () => undefined).finally(() => loadingTurn.delete(key));
    loadingTurn.set(key, run);
    return run;
}

/** Each block's fetch under way (loadBlock). */
const loadingBlock = new Map<string, Promise<void>>();

/**
 * A block of a turn the window has whole, for one sent without all of itself (a finished turn's thought, without its
 * text: ThinkingBlock.omitted), put in its place.
 */
export function loadBlock(sessionId: string, blockId: string): Promise<void> {
    const h = handles.get(sessionId);
    // Only one still without its text: a whole one has nothing more to bring.
    const turn = h?.view.turns.findLast((t) => t.blocks.some((b) => b.id === blockId && b.t === "thinking" && b.omitted));
    if (!h || !turn) return Promise.resolve();
    const key = `${sessionId}:${blockId}`;
    const going = loadingBlock.get(key);
    if (going) return going;
    const turnId = turn.id;
    const run = rpc.call("session.block", { id: sessionId, turnId, blockId }).then((b) => {
        if (!b) return;
        h.set(produce((v) => {
            const t = v.turns.findLast((x) => x.id === turnId);
            const i = t ? t.blocks.findIndex((x) => x.id === blockId) : -1;
            // Still without it (not sent again whole since).
            const was = t?.blocks[i];
            if (was?.t === "thinking" && was.omitted) t!.blocks[i] = b;
        }));
    }, () => undefined).finally(() => loadingBlock.delete(key));
    loadingBlock.set(key, run);
    return run;
}

/** Each sub-agent's fetch under way (loadAgent): one at a time. */
const loadingAgent = new Map<string, Promise<void>>();

/**
 * A sub-agent whole, for one the window has only what its list shows of (AgentRun.partial: its turn wasn't sent): its
 * steps, instructions and report, put in its place. Nothing when it's whole already or the server no longer has it.
 */
export function loadAgent(h: SessionHandle, agentId: string): Promise<void> {
    const key = `${h.id}:${agentId}`;
    const going = loadingAgent.get(key);
    if (going) return going;
    const run = rpc.call("session.agent", { id: h.id, agentId }).then((a) => {
        if (!a) return;
        h.set(produce((v) => {
            const i = v.agents.findIndex((x) => x.id === agentId);
            // Whole by now (its turn came, or it ran again): that's the latest.
            if (i >= 0 && v.agents[i]!.partial) v.agents[i] = a;
        }));
    }, () => undefined).finally(() => loadingAgent.delete(key));
    loadingAgent.set(key, run);
    return run;
}

/** The fetch of earlier turns under way for this session, if one is (one fetched ahead, say): done when it is. */
export function earlierArriving(h: SessionHandle): Promise<boolean> {
    return loadingEarlier.get(h.id) ?? Promise.resolve(true);
}

/**
 * The turns back to `key`'s, in one request: where the session was being read, opened again with fewer turns than that
 * (new ones pushed it out). Undefined, with nothing asked, when it's here already or would be here if it still were.
 */
export function loadEarlierTo(h: SessionHandle, key: TurnKey): Promise<boolean> | undefined {
    const near = key.near;
    if (!near || !h.view.earlier || keyedTurn(h.view.turns, key)) return undefined;
    const first = h.view.turns.find((t) => t.pos)?.pos;
    if (first && !placeBefore(near, first)) return undefined;
    return loadEarlier(h, { through: near, count: 1, upTo: 40 });
}

/** A Claude Code or Codex session of this folder, as a Cavvy session (a new one, or the one that already holds it). */
export async function importCliSession(cwd: string, source: string, id: string, there: HomeAt["there"], current: () => boolean) {
    const link = there?.link ?? rpc;
    const snap = await link.call("cliSessions.import", { cwd, source, id, ...firstPage() });
    const key = snap.state.id;
    const held = handles.get(key);
    if (!current()) {
        // The import subscribed this connection. Don't leave it watching
        // a session the user never opened, or close one they opened meanwhile.
        if (!held && app.activeId !== key) void link.call("session.close", { id: key }).catch(() => undefined);
        return;
    }
    // An import in another window can beat this one to the same session.
    if (held && rpcFor(key) === link && held.ready()) return held;
    if (there) linked(key, there.on, link);
    return adopt(snap);
}

/** Where a session made from Home now would be made: its machine's connection and mode (`there` unset: this window's). */
export type HomeAt = { there?: { on: string; link: Rpc }; mode?: PermissionModeId };
export function homeAt(): HomeAt {
    const h = homeOn() !== undefined ? homeAway() : undefined;
    return { there: h && { on: h.on, link: h.link }, mode: homeModeOf() };
}

/**
 * Home's folder, on its machine, that the user picked in the Branch menu to work in as it is: the next session there
 * gets no worktree of its own. A key (homeKey), so the same path on another machine isn't it.
 */
export const [homeDirect, setHomeDirect] = createSignal<string>();
/** The branch (its full name) picked on Home for the next session's own worktree to start from, by folder and machine (homeKey). */
const [homeStarts, setHomeStarts] = createSignal<Readonly<Record<string, string>>>({});
/** The one picked for `cwd` on `on`; none: what its server starts one from. */
export const startPicked = (cwd: string | undefined, on: string | undefined) => (cwd ? homeStarts()[homeKey(cwd, on)] : undefined);
export function pickStart(cwd: string, on: string | undefined, ref?: string) {
    const key = homeKey(cwd, on);
    const { [key]: _, ...rest } = homeStarts();
    setHomeStarts(ref ? { ...rest, [key]: ref } : rest);
    // What was said of the one picked before (startGone) is dealt with. Said of another folder's too, it's one card.
    const said = goneSaid.get(key);
    goneSaid.delete(key);
    if (said && ![...goneSaid.values()].includes(said)) for (const t of toasts.filter((t) => isError(t) && t.message === said)) dismissToast(t.id);
}
const goneSaid = new Map<string, string>();
/** The branch picked is gone, as its server says: a card, until another is picked for that folder. */
export function startGone(cwd: string, on: string | undefined, message: string) {
    goneSaid.set(homeKey(cwd, on), message);
    toast(message, "error");
}
/**
 * A session was made from `cwd` on `on`, as `sent`: the next one from Home is in a worktree of its own again, from the
 * usual place, unless something else was picked meanwhile.
 */
export function clearHomeChoice(cwd: string, on: string | undefined, sent: { own?: boolean; start?: string }) {
    if (sent.own === false && homeDirect() === homeKey(cwd, on)) setHomeDirect(undefined);
    if (startPicked(cwd, on) === sent.start) pickStart(cwd, on);
}
/** A worktree of its own being made for the session sent from Home. */
export const [homeMaking, setHomeMaking] = createSignal(false);
/** Home's folder offers its next session a worktree of its own. */
export const homeOwnOffered = () => Boolean(homeInfo()?.ownWorktree);
/** The project Home's folder is in: the folder, or the main checkout it's a worktree of. */
export const homeProject = () => app.homeCwd && projectFolder(app.homeCwd, homeInfo()?.project);
/** The mode a session sent from Home starts in with none picked, as its server said of the folder: the project's own default counts there. */
export const homeStartMode = () => homeInfo()?.startMode;
/**
 * The mode Home's composer names: the one picked there, else its folder's. A message sent from Home asks for it
 * (actions.ts send), as a Compare run does, so the session starts in what was shown whatever has changed since.
 * Neither (the folder not heard of yet, or an older server): the composer names the settings' default and the send
 * asks for none, as before, so the machine's own default decides.
 */
export const homeShownMode = () => homeModeOf() ?? homeStartMode();
/**
 * A session sent from `cwd` on `on` asks for a worktree of its own unless the user picked the folder itself, or none was
 * offered when Home looked (a repository with no commits yet, say): it works where Home says. In a folder not inspected
 * yet it asks, and its server makes one where it can (an older one ignores the ask). With no project it always asks:
 * the session's folder is named from its message.
 */
export const asksOwnWorktree = (cwd: string, on: string | undefined) => {
    const i = inspectedAt(cwd, on);
    return homeDirect() !== homeKey(cwd, on) && (!i || Boolean(i.ownWorktree || i.none));
};
/** A session sent from Home gets a worktree of its own: offered, and the user hasn't picked the folder itself. */
export const homeOwnWorktree = () => homeOwnOffered() && asksOwnWorktree(app.homeCwd!, homeOn());
/** The branch (its full name) Home says a worktree of its own starts from, when it isn't the folder's commit: a Compare run's start there too. */
export function homeStartsFrom(): string | undefined {
    if (!homeOwnWorktree()) return undefined;
    const usual = homeInfo()?.worktreeFrom;
    return startPicked(app.homeCwd, homeOn()) ?? worktreeRemote(usual);
}

/**
 * Make a session in `cwd`, on Home's machine as it was when `at` was taken (the user may have moved on since).
 * `own`: in a worktree of its own there, named from what it's about (its first message), from the branch `from`.
 * `project`: the project it's listed under, when `cwd` is a pull request's worktree.
 */
export async function createSession(cwd: string, at: HomeAt = homeAt(), own?: { about: string; from?: string }, project?: string): Promise<SessionHandle> {
    // From Home on another machine: made there, and opened here as one of its sessions is.
    const { there, mode } = at;
    const before = prefs.effortBefore.new;
    const snap = await (there ? there.link : rpc).call("session.create", { cwd, mode, ...(own ? { worktree: own } : {}), project });
    if (there) {
        away.set(snap.state.id, there.link);
        awayOn.set(snap.state.id, there.on);
        setAwayCount((n) => n + 1);
    }
    // Begun with persistent on: turned off in it, it's at the level new ones had until then.
    if (snap.state.effort === "persistent") setPrefs("effortBefore", snap.state.id, before);
    return adopt(snap);
}

let openingVersion = 0;
let connectionVersion = 0;
let openingConnection = 0;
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
    const o = snap.making ? rowOf(id) : undefined;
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

/** Forks shown before they're made (forkSession), by the session each is a fork of: a message sent to one that fails goes back there. */
const forksMaking = new Map<string, string>();

/** The session `id` is a fork of, while that fork is being made. */
export function forkMakingOf(id: string): string | undefined {
    return forksMaking.get(id);
}

/** The connections with a reply overdue (Rpc.onSlow): the window's own, and those to other machines its sessions are on. */
const slowConns = new Set<Rpc>();
function slowOn(conn: Rpc, slow: boolean) {
    if (slow) slowConns.add(conn);
    else slowConns.delete(conn);
    setApp("slowRequest", slowConns.size > 0);
}

/** `id`, a session of machine `on`'s, is opened here over `link` from now on. */
function linked(id: string, on: string | undefined, link: Rpc) {
    away.set(id, link);
    awayOn.set(id, on ?? "");
    setAwayCount((n) => n + 1);
    // Let session.open go first on the phone. The model picker can fill in behind it.
    if (isPhone) queueMicrotask(() => void machineReady(on ?? "", link, true));
    else {
        if (!((on ?? "") in machineModels)) machineModelsAgain(on ?? "", link);
        // And its settings: Home on it (a new session from this one) starts with them.
        if (!((on ?? "") in machineSettings)) machineSettingsAgain(on ?? "", link);
    }
    tellShown();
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

/**
 * A session of machine `on`'s as it was kept when it was last open, in the window before that machine is asked: what
 * came since follows, as it does after its connection dropped (reopen), as soon as there is one. Not `ready` until then.
 */
export async function showKept(snap: SessionSnapshot, on: string): Promise<void> {
    const id = snap.state.id;
    const link = await linkMade(on);
    // Open, or being opened (that answer is newer).
    if (handles.has(id) || openingNow.has(id)) return;
    batch(() => {
        linked(id, on, link);
        const h = adopt(snap);
        // Before anyone sees it: what it says may be long over.
        h.setReady(false);
        if (link.state === "open") void reopen(h);
    });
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
    // A notification can beat the phone's first list. It has no sessions of its
    // own to open. The session view picks this up when the machine is known.
    const locating = isPhone && on === undefined;
    batch(() => {
        setApp("activeId", id);
        setApp("opening", id ? { id, visible: false, error: undefined, ...(isPhone ? { waitingFor: locating ? "machine" : undefined } : {}) } : undefined);
        const row = rowOf(id);
        const where = row?.from ?? row?.cwd ?? cwd;
        if (where) setApp("homeCwd", where);
    });
    if (!id || locating) return;
    const project = app.homeCwd;
    const current = () => version === openingVersion && connection === connectionVersion && app.activeId === id && app.homeCwd === project;
    // The phone draws its own progress. Waiting out a desktop spinner would also
    // hold its read receipt and recovery from an interrupted open.
    if (!isPhone) pending.start();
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
        setApp("opening", {
            id, visible: true, error: error || "Opening failed. Try again.",
            ...(isPhone ? { waitingFor: e instanceof LinkError || e instanceof ConnectionLost ? "connection" : undefined } : {}),
        });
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

// Trust prompts are shown by the App component; this hands them over.
/**
 * MCP approval upgrades existing session trust, and an agent CLI that runs the folder's own hooks (`reason` says so)
 * needs it: declining either must not change that session.
 */
/** `link`: the connection to the machine the folder is on (another machine's session, or Home on one: rpcFor). */
export const [trustRequest, setTrustRequest] = createSignal<{ path: string; then: () => void; purpose?: "mcp-approval" | "agent"; reason?: string; link?: Rpc; on?: string } | undefined>();
/** `link`, `on`: the machine the folder is on, when it isn't the window's own: its connection, and its name ("" this computer, in a window on a server). */
export function requestTrust(path: string, then: () => void, purpose?: "mcp-approval" | "agent", reason?: string, link?: Rpc, on?: string) {
    setTrustRequest({ path, then, purpose, reason, link, on });
}

// ---------------------------------------------------------------------------
// Lists

/**
 * The sessions on the user's other machines, where this Cavvy has servers: listed with this machine's own, each
 * with the machine it's on (`list`: state/other-machines.ts keeps them, and adds and removes one as it
 * changes). And `shown`: one of the window's own as its row shows it, when more is known of it than the machine
 * it's on says (lib/lent.ts, in a window on a server).
 */
export const others: { list?: () => SessionSummary[]; shown?: (s: SessionSummary) => SessionSummary } = {};
/** A session of the window's own machine, as the list holds it: with that machine, when it's a server. */
const own = (s: SessionSummary): SessionSummary => {
    const row = machine ? { ...s, machine } : s;
    return others.shown?.(row) ?? row;
};

/** Changes to the window's own sessions heard while their lists are on their way (refreshSessions). */
const ownChanges = listChanges<Extract<ServerEvent, { type: "sessions.upsert" | "sessions.remove" }>>();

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
    const active = rowOf(app.activeId);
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

/** `after`: what the list waits for before it's taken in, once it has come (at startup, the providers: Home's "connect a model" card reads both, and says the wrong thing with the models alone). */
export async function refreshModels(refresh = false, after?: Promise<unknown>) {
    setApp("modelsLoading", true);
    try {
        const models = await rpc.call("models.list", { refresh });
        await after?.catch(() => undefined);
        setApp("models", reconcile(models, { key: "provider" }));
        setApp("modelsLoaded", true);
        usePicked();
    } finally {
        setApp("modelsLoading", false);
    }
}

export async function refreshProviders() {
    setApp("providers", reconcile(await rpc.call("providers.list", {}), { key: "id" }));
}

export async function refreshProjects() {
    const projects = await rpc.call("projects.recent", {});
    setApp("projects", reconcile(projects, { key: "path" }));
    if (!app.homeCwd) {
        const start = app.hello?.startCwd ?? projects[0]?.path ?? (await setupUi().then((m) => m.firstFolder()).catch(() => undefined));
        setApp("homeCwd", start);
    }
    setApp("projectsLoaded", true);
}

let watchingEditor = false;

/**
 * Asks where plans stand now (limits.refresh), for `sessionId`'s machine: when their usage is opened (the rail's
 * card, Settings → Usage). The answers come as `limits` events; a check that fails leaves what's shown. The server
 * skips an account reported or checked a moment ago, unless `force` (Refresh) asks anyway.
 */
export function checkLimits(sessionId?: string, plans?: { provider: string; accountId?: string }[], force = false): Promise<void> {
    return rpcFor(sessionId).call("limits.refresh", { ...(plans ? { plans } : {}), ...(force ? { force } : {}) }).then(() => undefined, () => undefined);
}

function byAccount(limits: PlanLimits[]) {
    return Object.fromEntries(limits.map((l) => [planLimitKey(l.provider, l.accountId), l]));
}

export async function refreshLimits() {
    setApp("limits", reconcile(byAccount(await readPlanLimits(rpc))));
    // A server from before served.get has none to say: aliases are then told by their listing alone.
    const served = await rpc.call("served.get", {}).catch(() => []);
    setApp("served", reconcile(Object.fromEntries(served.map((s) => [servedKey(s.provider, s.accountId, s.model), s.served]))));
}

export async function refreshUpdate() {
    setApp("update", reconcile(await rpc.call("app.update.get", {})));
}

/** How old the last check may be when the window comes to the front before main is looked at again. */
const UPDATE_STALE_MS = 10 * 60_000;

/**
 * Coming back to the window, or to the server: main may have moved since the last check (the server's own are half an
 * hour apart). None before the server's first, which comes a few seconds after it starts.
 */
function recheckUpdate() {
    const u = app.update;
    if (document.visibilityState !== "visible" || app.conn !== "open" || !u?.checkedAt || u.unavailable || u.updating || u.checking) return;
    rpc.call("app.update.check", { maxAgeMs: UPDATE_STALE_MS }).then((info) => setApp("update", reconcile(info)), () => undefined);
}

let keybindingsLoaded = false;
export async function refreshKeybindings() {
    const { fatal } = applyKeybindingsFile(await rpc.call("keybindings.get", {}));
    // Problems in the file are told once a window opens; reconnects stay quiet.
    if (keybindingsLoaded) return;
    keybindingsLoaded = true;
    const issues = keymap().issues;
    if (fatal || issues.length) toast(`Your keybindings file has ${issues.length === 1 ? "a problem" : `${issues.length} problems`}`, issues.some((i) => i.level === "error") ? "error" : "warn", { label: "Show", run: () => void setSettingsTab("shortcuts") });
}

/** A save of the keybindings file: applied at once, and a word on how it went. */
function keybindingsChanged(next: Parameters<typeof applyKeybindingsFile>[0]) {
    const { fatal } = applyKeybindingsFile(next);
    const show = { label: "Show", run: () => void setSettingsTab("shortcuts") };
    if (fatal) return toast(`Keybindings not reloaded: ${fatal}`, "error", show);
    const issues = keymap().issues;
    if (issues.length) {
        const errors = issues.filter((i) => i.level === "error").length;
        return toast(`Keybindings reloaded with ${issues.length} problem${issues.length === 1 ? "" : "s"}`, errors ? "error" : "warn", show);
    }
    toast(next.text === undefined ? "Keybindings file removed: default shortcuts" : "Keybindings reloaded", "info");
}

/**
 * What the user had picked for a new session on the machine the window came from (lib/picked.ts): taken up here
 * once this machine's settings and models are both in, when it has that model. Then it's this machine's too.
 */
let picked = takePicked(() => sessionStorage);
/** Still to be taken up: a window that leaves before then takes it on (lib/machines.ts). */
export const pendingPicked = () => picked;
/** How long the first screen waits for the models when a pick came with the window: after that it's let go, so the composer doesn't change once it's shown. */
const PICKED_WAIT_MS = 400;
let settingsIn = false;
function usePicked() {
    if (!picked || !settingsIn || !app.modelsLoaded) return;
    const patch = pickedPatch(picked, app.settings, app.models.flatMap((g) => g.models));
    picked = undefined;
    if (!patch) return;
    // Shown at once; what the machine then says it has is what stays.
    setApp("settings", { ...app.settings, ...patch });
    void rpc.call("settings.update", { patch }).then((s) => setApp("settings", s), (e) => (reportError(e), refreshSettings()));
}

export async function refreshSettings() {
    setApp("settings", await rpc.call("settings.get", {}));
    settingsIn = true;
    usePicked();
    // Observe the first settings immediately: other startup refreshes may still be pending when the editor changes.
    if (!watchingEditor) {
        watchingEditor = true;
        // Editor changes here or seen from another window on refresh need fresh answers about which paths are links.
        createRoot(() => createEffect(() => paths.editorIs(app.settings.editor)));
    }
}

/** Unsent text and images per session (the input box keeps them here), so switching sessions doesn't lose them. */
export { composerDrafts } from "../lib/composer-draft";
/** Deleted sessions (until they're brought back): an input box going away doesn't keep their draft. */
const deleted = new Map<string, symbol>();
/** Invalidate search answers when a deletion or its restoration is observed. */
const [sessionPresenceVersion, setSessionPresenceVersion] = createSignal(0);
export { sessionPresenceVersion };
export const wasDeleted = (id: string) => { sessionPresenceVersion(); return deleted.has(id); };
function sessionPresent(id: string) {
    if (deleted.delete(id)) setSessionPresenceVersion((v) => v + 1);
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
    if (handles.delete(id)) setHandleVersion((v) => v + 1);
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

/** Opening it again failed: deleted meanwhile, kept while disconnected (the reconnect reopens it), or dropped. */
function reopenFailed(id: string, e: unknown) {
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
const upsertsDue = new Map<string, SessionSummary>();
let upsertFrame: number | undefined;
let upsertTimer: ReturnType<typeof setTimeout> | undefined;
rpc.beforeAnswer = () => upsertsDue.size && upsertsFirst();
function upsertSoon(s: SessionSummary) {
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

// ---------------------------------------------------------------------------
// Events

function onEvent(ev: ServerEvent) {
    switch (ev.type) {
        case "session.ops": {
            const h = handles.get(ev.sessionId);
            if (!h || ev.seq <= h.seq) return;
            h.seq = ev.seq;
            h.queue.push(...ev.ops);
            if (waitedOn(ev.ops)) flushSoon(h);
            else schedule(h);
            // A file named before it existed becomes a link once it may (an edit landed, or the turn ended).
            if (mayCreateFiles(ev.ops)) paths.forgetMissing(ev.sessionId);
            return;
        }
        case "sessions.upsert":
            ownChanges.heard(ev);
            upsertSoon(own(ev.session));
            return;
        case "sessions.remove":
            ownChanges.heard(ev);
            forgetSession(ev.id);
            return;
        case "session.reload":
            // A delete that failed closed it: a fresh snapshot into the same handle, so the view and draft stay.
            if (handles.has(ev.sessionId)) void openFresh(ev.sessionId).then(adopt, (e) => reopenFailed(ev.sessionId, e));
            return;
        case "draft": {
            receiveDraft(ev.sessionId, { text: ev.text, images: ev.images, files: ev.files, after: ev.after });
            return;
        }
        case "toast":
            toast(ev.message, ev.level);
            return;
        case "limits":
            setApp("limits", planLimitKey(ev.limits.provider, ev.limits.accountId), reconcile(fromWireLimits(ev.limits)));
            return;
        case "served":
            setApp("served", servedKey(ev.served.provider, ev.served.accountId, ev.served.model), ev.served.served);
            return;
        case "keybindings.changed":
            keybindingsChanged(ev.keybindings);
            return;
        case "themes.changed":
        case "theme.apply":
            // A window on a server hears this computer's themes on its connection here (lib/machines.ts), not the server's.
            if (!machine) void themeEvents().then((m) => m.onThemeEvent(ev));
            return;
        case "app.update":
            // In a window on a server, this computer's Cavvy says (lib/machines.ts): the server's has no app to update.
            if (!machine) setApp("update", reconcile(ev.info));
            return;
        case "providers.signIn":
            // A sign-in the setup screen started: its own code hears how it goes.
            void setupUi().then((m) => m.onCliSignIn(ev));
            return;
        case "models.changed":
            void refreshProviders().catch(() => undefined);
            // A provider removed resets the defaults that named it, and changes what Automatic picks.
            void refreshSettings().catch(() => undefined);
            // A fetch in flight gets the new list anyway.
            if (!app.modelsLoading) void refreshModels().catch(() => undefined);
            return;
        case "servers.changed":
            // An agent added or removed a server: the first one changes what this window shows (its sessions, where a new one runs).
            if (app.hello) setApp("hello", "servers", ev.count);
            if (ev.count) void serversUi().then((m) => m.connected());
            return;
        case "notify": {
            if (ev.kind === "background") return backgroundEnded(ev);
            if (!prefs.notifications) return;
            if (focused() && app.activeId === ev.sessionId) return;
            if (ev.kind === "done" && focused()) return;
            // In a window on a server the machine is named, as it is for sessions on machines no window is on.
            void notify(machine ? `${machine}: ${ev.title}` : ev.title, ev.body, () => void activate(ev.sessionId), isPhone ? { id: ev.sessionId } : undefined);
            return;
        }
    }
}

/** Background tasks whose end was told here (a toast or a notification), by tag: once each. */
const toldEnded = new Set<string>();

/** A background task ended on its own: a desktop notification, unless its session is the one in view. */
function backgroundEnded(ev: Extract<ServerEvent, { type: "notify" }>) {
    const tag = ev.tag ?? `${ev.sessionId}:${ev.body}`;
    const route = noticeRoute({ focused: focused(), active: app.activeId === ev.sessionId, notifications: prefs.notifications, seen: toldEnded.has(tag) });
    if (route === "none") return;
    toldEnded.add(tag);
    const reveal = () => {
        void activate(ev.sessionId);
        revealBackground(ev.sessionId);
    };
    desktopEnded(ev.sessionId, ev.title, ev.body, tag, reveal);
}

/** A session's task endings waiting a moment to go out as one desktop notification. */
const gathering = new Map<string, { title: string; bodies: string[]; tags: string[] }>();

/** A desktop notification for task endings: those close together (a burst) go as one, so they don't pile up. */
function desktopEnded(sessionId: string, title: string, body: string, tag: string, reveal: () => void) {
    let g = gathering.get(sessionId);
    if (!g) {
        const batch = (g = { title, bodies: [], tags: [] });
        gathering.set(sessionId, batch);
        setTimeout(() => {
            gathering.delete(sessionId);
            void notify(batch.title, combineEnded(batch.bodies), reveal, { tag: batch.tags.length === 1 ? batch.tags[0] : `background:${sessionId}`, ...(isPhone ? { id: sessionId } : {}) });
        }, COALESCE_MS);
    }
    g.bodies.push(body);
    g.tags.push(tag);
}

/** Counts each time the list is asked for: all of it shows again, whatever was filtered (TasksPane). */
export const [backgroundAsked, setBackgroundAsked] = createSignal(0);

/** Notifications, /tasks and the composer open the same combined list. */
export function revealBackground(sessionId = app.activeId) {
    if (!sessionId) return;
    batch(() => {
        setBackgroundAsked((n) => n + 1);
        setAgentFocus(undefined);
        setReview(undefined);
        setInspectorPane("tasks");
        setPrefs("panel", true);
    });
}

/** How long the window waits for the first screen before it shows what there is (the splash, while the server starts). */
const SHOW_WINDOW_MS = 1000;

export function start() {
    setTimeout(showWindow, SHOW_WINDOW_MS);
    document.addEventListener("visibilitychange", () => {
        for (const t of toasts) pauseToast(t.id, "hidden", document.hidden);
        recheckUpdate();
    });
    window.addEventListener("focus", recheckUpdate);
    rpc.onSlow((slow) => slowOn(rpc, slow));
    rpc.onEvent(onEvent);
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
    rpc.onState((s) => {
        if (s === "open") connectionVersion++;
        else lastShown.delete(rpc);
        batch(() => {
            if (s !== "open") for (const h of handles.values()) if (!away.has(h.id)) h.setReady(false);
            setApp("conn", s);
        });
        // A screen that won't change by itself (a link that needs the terminal, a server that's gone) shows at once.
        if (s === "unauthorized" || s === "unavailable") showWindow();
        if (s !== "open") return;
        void (async () => {
            try {
                // To a server's Cavvy this window is a page like any other: what the desktop app lends its own Cavvy
                // (its browser, its folders) is this computer's, not the server's.
                setApp("hello", await rpc.call("hello", { client: isDesktop && !machine ? "desktop" : "browser" }));
                // After a reconnect, the sessions it had open, all at once, with the lists: each with only what it
                // missed while the connection was down when the server still has that (a round trip and those bytes),
                // else from a fresh snapshot. (Another machine's, opened here, are on a connection of their own.)
                const reopened = Promise.all([...handles.values()].filter((h) => !h.ready() && !away.has(h.id)).map(reopen));
                if (machine || app.hello?.servers) void serversUi().then((m) => m.connected());
                // The phone starts on its list. An early tap or notification is
                // already opening its chat, possibly from a saved copy offline.
                if (!isPhone) openAhead();
                const providers = refreshProviders();
                const lists = Promise.all([refreshSessions(), refreshProjects(), refreshSettings(), providers, refreshKeybindings().catch(() => undefined), prefs.themeId && themeEvents().then((m) => m.refreshThemes(), () => undefined)]);
                // The models are asked for with the lists (the composer names its model from them, offers its efforts,
                // and a pick brought from another machine is checked against them), but after them, and not waited
                // for: the machine answers in the order it's asked, and the first screen waits for the lists (asked
                // for first, the models put 60 ms on a switch to a server).
                const models = refreshModels(false, providers).catch(() => undefined);
                await lists;
                // That pick is in the composer from the first screen, or not at all: the models are waited for, a moment.
                if (picked) await Promise.race([models, new Promise((r) => setTimeout(r, PICKED_WAIT_MS))]);
                picked = undefined;
                void refreshLimits().catch(() => undefined);
                // A server from before app.update.get has nothing to say: no update state, no button.
                void refreshUpdate().then(recheckUpdate, () => undefined);
                await reopened;
                if (!isPhone) await restoreActiveSession();
                // Path lookups that failed while it was down are asked again.
                paths.retryFailed();
            } catch (e) {
                // The start failed before the session asked for ahead was shown: the next try asks again.
                ahead = undefined;
                reportError(e);
            }
            // The first run's screen is a picture: drawn too, or SHOW_WINDOW_MS is up.
            if (!isPhone && !machine && !app.homeCwd) await setupUi().then((m) => m.drawn, () => undefined);
            // The first screen is drawn, with what it shows: the window comes up on it.
            showWindow();
        })();
    });
    void rpc.connect();
}

/** Sessions waiting on the user, for the window title. */
export function attentionCount(): number {
    return app.sessions.filter((s) => s.status === "waiting").length;
}

/** What a suggested task's card reads and does of the window's machines and sessions (state/suggestions.ts, loaded with it). */
export const machinesInside = { away, handles, machineModels, machineSettings, machineProviders, machineLimits, earlyDrafts, linked, keepDraft, machineReady, machineModelsAgain };
